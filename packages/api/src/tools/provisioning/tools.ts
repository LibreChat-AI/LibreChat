import { z } from 'zod';
import { tool } from '@librechat/agents/langchain/tools';
import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { PlanStoreMethods, Scope } from '@librechat/data-schemas';
import type { ProvisioningClient, ResourceProvider } from './client';
import { RESOURCE_PROVIDERS } from './client';
import { toToolParameters } from '../schema';

export const ProvisioningToolName = {
  providers: 'get_resource_providers',
  discover: 'discover_resource_options',
  acquire: 'acquire_resource',
  inspect: 'inspect_resource',
  cleanup: 'cleanup_resource',
  acquireProxy: 'acquire_proxy',
  verifyProxy: 'verify_proxy',
  resources: 'get_persona_resources',
} as const;

export const PROVISIONING_TOOL_NAMES: Array<
  (typeof ProvisioningToolName)[keyof typeof ProvisioningToolName]
> = Object.values(ProvisioningToolName);

const id = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._-]+$/);
const text = (max = 200) => z.string().min(1).max(max);
const idempotencyKey = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value.trim() === value && !/[\p{Cc}]/u.test(value));
const resourceProvider = z.enum(RESOURCE_PROVIDERS);
const target = z
  .object({
    subdivision: text(100).optional(),
    city: text(100).optional(),
    zip: text(20).optional(),
    asn: z.number().int().positive().optional(),
  })
  .strict();
const proxySelection = z
  .object({
    provider: text(32).optional(),
    kind: text(64).optional(),
    country: z.union([z.string().length(2), z.literal('')]).optional(),
    target: target.optional(),
    region: text(100).nullable().optional(),
    city: text(100).nullable().optional(),
    protocol: z.enum(['http', 'https', 'socks5']).optional(),
    bandwidth_limit_gb: z.number().nonnegative().nullable().optional(),
    lifetime_seconds: z.number().int().positive().optional(),
  })
  .strict();
const selection = proxySelection
  .extend({
    purpose: z.enum(['esim', 'otp', 'rental']).optional(),
    expectedPrice: z.number().nonnegative().optional(),
    code: text().optional(),
    serviceId: text().optional(),
    countryId: text().optional(),
    service: text().optional(),
    providerId: text().optional(),
    operator: z.string().max(200).optional(),
    term: z.enum(['12h', '1d', '7d', '30d', '180d', '365d']).optional(),
    amount: z.number().int().positive().optional(),
    amount_dollars: z.number().int().positive().optional(),
    card_type: z.enum(['single_use', 'multi_use']).optional(),
    force_new: z.boolean().optional(),
    first_name: text(100).optional(),
    last_name: text(100).optional(),
    date_of_birth: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    email: z.string().max(254).email().optional(),
    phone_number: text(100).optional(),
    card_id: text().optional(),
    address: z.string().max(254).email().optional(),
    control_confirmed: z.literal(true).optional(),
  })
  .strict();

type Selection = z.infer<typeof selection>;
type Acquisition = { resourceProvider: ResourceProvider; selection: Selection };

function issue(ctx: z.RefinementCtx, field: string, message: string) {
  ctx.addIssue({ code: 'custom', path: ['selection', field], message });
}

function only(value: Acquisition, allowed: readonly string[], ctx: z.RefinementCtx) {
  for (const field of Object.keys(value.selection)) {
    if (!allowed.includes(field)) {
      issue(ctx, field, `${field} is not valid for ${value.resourceProvider} acquisition`);
    }
  }
}

function required(value: Acquisition, fields: readonly string[], ctx: z.RefinementCtx) {
  for (const field of fields) {
    const fieldValue = value.selection[field as keyof Selection];
    if (fieldValue === undefined || fieldValue === null || fieldValue === '') {
      issue(ctx, field, `${field} is required for ${value.resourceProvider} acquisition`);
    }
  }
}

function proxy(value: Acquisition, ctx: z.RefinementCtx) {
  const provider = value.resourceProvider;
  if (provider === 'decodo') {
    only(
      value,
      [
        'provider',
        'kind',
        'country',
        'region',
        'city',
        'protocol',
        'bandwidth_limit_gb',
        'lifetime_seconds',
      ],
      ctx,
    );
    required(value, ['country', 'protocol', 'lifetime_seconds'], ctx);
    if (value.selection.kind !== undefined && value.selection.kind !== 'proxy') {
      issue(ctx, 'kind', 'Decodo selection kind must be proxy when present');
    }
    return;
  }

  only(value, ['provider', 'kind', 'country', 'target'], ctx);
  required(value, ['provider', 'kind'], ctx);
  if (provider === 'byteful') {
    required(value, ['country'], ctx);
    return;
  }
  if (value.selection.country === undefined || value.selection.country === '') {
    const keys = Object.keys(value.selection.target ?? {});
    if (value.selection.kind === 'isp' || keys.length !== 1 || keys[0] !== 'asn') {
      issue(
        ctx,
        'country',
        'country may be omitted only for an Oxylabs non-ISP ASN-only selection',
      );
    }
  }
}

function validateAcquisition(value: Acquisition, ctx: z.RefinementCtx) {
  if (
    value.selection.provider !== undefined &&
    value.selection.provider !== value.resourceProvider
  ) {
    issue(ctx, 'provider', `selection provider must be ${value.resourceProvider}`);
  }

  switch (value.resourceProvider) {
    case 'pikasim': {
      const common = ['provider', 'purpose', 'expectedPrice'];
      required(value, ['purpose', 'expectedPrice'], ctx);
      if (value.selection.purpose === 'esim') {
        only(value, [...common, 'code'], ctx);
        required(value, ['code'], ctx);
      } else if (value.selection.purpose === 'otp') {
        only(value, [...common, 'serviceId', 'countryId'], ctx);
        required(value, ['serviceId', 'countryId'], ctx);
      } else {
        only(value, common, ctx);
        issue(ctx, 'purpose', 'PikaSim acquisition purpose must be esim or otp');
      }
      return;
    }
    case 'sms1001': {
      const common = ['provider', 'purpose', 'expectedPrice'];
      required(value, ['purpose', 'expectedPrice'], ctx);
      if (value.selection.purpose === 'otp') {
        only(value, [...common, 'service', 'country', 'providerId', 'operator'], ctx);
        required(value, ['service', 'country', 'providerId'], ctx);
      } else if (value.selection.purpose === 'rental') {
        only(value, [...common, 'country', 'term'], ctx);
        required(value, ['country', 'term'], ctx);
      } else {
        only(value, common, ctx);
        issue(ctx, 'purpose', '1001SMS acquisition purpose must be otp or rental');
      }
      return;
    }
    case 'agentcard':
      only(
        value,
        [
          'provider',
          'amount',
          'amount_dollars',
          'card_type',
          'force_new',
          'first_name',
          'last_name',
          'date_of_birth',
          'email',
          'phone_number',
        ],
        ctx,
      );
      if (value.selection.amount !== undefined && value.selection.amount_dollars !== undefined) {
        issue(ctx, 'amount', 'Use only one of amount or amount_dollars');
      }
      return;
    case 'byoc':
      only(value, ['provider', 'card_id'], ctx);
      required(value, ['card_id'], ctx);
      return;
    case 'manual.email':
      only(value, ['provider', 'address', 'control_confirmed'], ctx);
      required(value, ['address', 'control_confirmed'], ctx);
      return;
    case 'byteful':
    case 'oxylabs':
    case 'decodo':
      proxy(value, ctx);
  }
}

const discoverySelection = z.record(z.string(), z.unknown());
const schemas = {
  get_resource_providers: z.object({}).strict(),
  discover_resource_options: z
    .object({
      resourceProvider,
      personaId: id.optional(),
      field: z
        .string()
        .regex(/^[a-z_]{1,64}$/)
        .optional(),
      selection: discoverySelection.default({}),
      view: z.enum(['progressive', 'candidates']).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      cursor: z
        .string()
        .min(1)
        .max(500)
        .refine((value) => value.trim() === value && !/[\p{Cc}]/u.test(value))
        .optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (
        (value.resourceProvider === 'agentcard' || value.resourceProvider === 'byoc') &&
        value.personaId === undefined
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['personaId'],
          message: `personaId is required for ${value.resourceProvider} discovery`,
        });
      }
      for (const field of ['orgId', 'personaId']) {
        if (value.selection[field] !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['selection', field],
            message: `${field} is server-owned; use the top-level personaId instead`,
          });
        }
      }
      if (
        value.selection.provider !== undefined &&
        value.selection.provider !== value.resourceProvider
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['selection', 'provider'],
          message: `selection provider must be ${value.resourceProvider}`,
        });
      }
      if (value.resourceProvider === 'byoc') {
        for (const field of Object.keys(value.selection)) {
          if (field !== 'provider' && field !== 'card_id') {
            ctx.addIssue({
              code: 'custom',
              path: ['selection', field],
              message: 'BYOC discovery accepts only an existing card_id',
            });
          }
        }
        if (value.selection.card_id !== undefined) {
          const parsed = id.safeParse(value.selection.card_id);
          if (!parsed.success) {
            ctx.addIssue({
              code: 'custom',
              path: ['selection', 'card_id'],
              message: 'card_id must be a valid existing card handle',
            });
          }
        }
      }
      if (value.field !== undefined) {
        for (const field of ['view', 'limit', 'cursor'] as const) {
          if (value[field] !== undefined) {
            ctx.addIssue({
              code: 'custom',
              path: [field],
              message: `${field} requires field-omitted discovery`,
            });
          }
        }
      }
    }),
  acquire_resource: z
    .object({ personaId: id, selection, resourceProvider, idempotencyKey })
    .strict()
    .superRefine(validateAcquisition),
  inspect_resource: z
    .object({
      personaId: id,
      resourceId: id.optional(),
      resourceProvider: resourceProvider.optional(),
      idempotencyKey: idempotencyKey.optional(),
    })
    .strict(),
  cleanup_resource: z
    .object({
      personaId: id,
      resourceId: id,
      idempotencyKey,
      args: z
        .object({
          taskId: text().optional(),
          provider: text(32).optional(),
          kind: text(64).optional(),
          orderId: text().optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  acquire_proxy: z
    .object({
      personaId: id,
      selection: proxySelection,
      resourceProvider: z.enum(['byteful', 'oxylabs', 'decodo']),
      idempotencyKey,
    })
    .strict()
    .superRefine(validateAcquisition),
  verify_proxy: z.object({ personaId: id, resourceId: id, idempotencyKey }).strict(),
  get_persona_resources: z.object({ personaId: id }).strict(),
} as const;

export const provisioningToolDescriptions: Record<string, string> = {
  get_resource_providers:
    'List every configured provisioning provider and its sanitized metadata, products, capabilities, and limitations.',
  discover_resource_options:
    'Discover provider-owned selections without acquiring. AgentCard and BYOC require an authorized top-level personaId; scope fields inside selection are forbidden, and BYOC accepts only provider/card_id. Omit field for progressive discovery. Byteful, Oxylabs, and Decodo accept an empty selection and use resourceProvider as provider identity. For those proxy providers, requirements lists unresolved inputs with required/sensitive flags and next supplies canonical options for a subset of those inputs. Supplied non-sensitive fields are removed from requirements, while sensitive acquisition inputs remain listed. Other providers retain their existing requirement responses. Empty next means no more catalog choices, not that required freeform inputs are complete or acquisition finished. Use view candidates for exact acquisition selections, product metadata, and point-in-time availability, with optional bounded limit/cursor. no_matching_resources retains calculated relaxations with exact alternative candidates when alternatives exist. Legacy field-specific lookups remain supported.',
  acquire_resource:
    'Acquire an exact approved candidate.selection or freeform selection for an authorized Persona Creator card using a stable idempotency key. Supports all listed providers; BYOC accepts only an existing card_id and never raw card secrets. Identical replay returns the same Resource; changed payload conflicts. Discovery never guarantees availability.',
  inspect_resource:
    'Without resourceId, return the authorized persona inventory. With resourceId, perform only the provider-safe read inferred from inventory: phone/manual email status, AgentCard balance, Decodo inspect, or Byteful/Oxylabs verify. BYOC supports inventory only. idempotencyKey is optional and inferred when omitted; a supplied resourceProvider must match inventory. Never retrieves messages or performs arbitrary lifecycle actions.',
  cleanup_resource:
    'Clean up an existing resource owned by the authorized persona through the durable cleanup route with a stable idempotency key and optional exact attribution args. Requires separate native approval.',
  acquire_proxy:
    'Legacy SDK-pilot proxy acquisition for an exact approved Byteful, Oxylabs, or Decodo selection and authorized personaId. Prefer acquire_resource for the native Resource Provisioner. Identical replay returns the same Resource; changed payload conflicts.',
  verify_proxy:
    'Legacy SDK-pilot verification of an existing proxy for the same authorized personaId without acquiring another resource.',
  get_persona_resources:
    'Legacy SDK-pilot inventory read for an authorized Persona Creator card, including organization/persona ownership and public resource metadata.',
};

export const provisioningToolParameters: Record<
  string,
  Record<string, unknown>
> = Object.fromEntries(
  Object.entries(schemas).map(([name, schema]) => [
    name,
    toToolParameters(schema) as Record<string, unknown>,
  ]),
);

type ToolName = keyof typeof schemas;
type Input<T extends ToolName> = z.input<(typeof schemas)[T]>;

function typed<T>(value: unknown): T {
  return value as T;
}

type Ownership = {
  store: PlanStoreMethods;
  scope: Scope;
};

type Definition<T extends ToolName> = {
  name: T;
  description: string;
  schema: (typeof schemas)[T];
  handle: (input: Input<T>, client: ProvisioningClient, ownership: Ownership) => Promise<unknown>;
};

async function owned(
  ownership: Ownership,
  personaId: string,
  action: (canonicalId: string) => Promise<unknown>,
): Promise<unknown> {
  const card = await ownership.store.getPersonaCard(ownership.scope, personaId);
  if (!card.ok) {
    return {
      ok: false,
      error: {
        code: 'persona_not_found',
        message: 'Select an active Persona Creator card owned by the current user.',
      },
    };
  }
  return action(card.value.personaId);
}

function unsupportedInspection() {
  return {
    ok: false as const,
    error: {
      code: 'unsupported_inspection',
      message: 'BYOC supports inventory reads but not individual resource inspection.',
    },
  };
}

function createTool<T extends ToolName>(
  { name, description, schema, handle }: Definition<T>,
  client: ProvisioningClient,
  ownership: Ownership,
): DynamicStructuredTool {
  return tool(
    async (input) => {
      try {
        return JSON.stringify(await handle(input as Input<T>, client, ownership));
      } catch {
        return JSON.stringify({
          ok: false,
          error: {
            code: 'provisioning_unavailable',
            message: 'The provisioning service is unavailable.',
          },
        });
      }
    },
    { name, description, schema },
  );
}

export function createProvisioningTools(
  client: ProvisioningClient,
  ownership: Ownership,
): DynamicStructuredTool[] {
  const definitions: Definition<ToolName>[] = [
    {
      name: ProvisioningToolName.providers,
      description: provisioningToolDescriptions.get_resource_providers,
      schema: schemas.get_resource_providers,
      handle: (_input, current) => current.providers(),
    },
    {
      name: ProvisioningToolName.discover,
      description: provisioningToolDescriptions.discover_resource_options,
      schema: schemas.discover_resource_options,
      handle: (input, current, ownership) => {
        const {
          resourceProvider,
          personaId,
          selection: currentSelection,
          field,
          view,
          limit,
          cursor,
        } = typed<Input<'discover_resource_options'>>(input);
        const discover = (canonicalId?: string) =>
          current.discover({
            resourceProvider,
            personaId: canonicalId,
            selection: currentSelection ?? {},
            field,
            view,
            limit,
            cursor,
          });
        return personaId === undefined
          ? discover()
          : owned(ownership, personaId, (canonicalId) => discover(canonicalId));
      },
    },
    {
      name: ProvisioningToolName.acquire,
      description: provisioningToolDescriptions.acquire_resource,
      schema: schemas.acquire_resource,
      handle: (input, current, ownership) => {
        const { personaId, selection, resourceProvider, idempotencyKey } =
          typed<Input<'acquire_resource'>>(input);
        return owned(ownership, personaId, (canonicalId) =>
          current.acquire(canonicalId, selection, idempotencyKey, resourceProvider),
        );
      },
    },
    {
      name: ProvisioningToolName.inspect,
      description: provisioningToolDescriptions.inspect_resource,
      schema: schemas.inspect_resource,
      handle: async (input, current, ownership) => {
        const { personaId, resourceId, resourceProvider, idempotencyKey } =
          typed<Input<'inspect_resource'>>(input);
        return owned(ownership, personaId, async (canonicalId) => {
          if (resourceId === undefined) {
            return current.resources(canonicalId);
          }
          const inventory = await current.resources(canonicalId);
          if (!inventory.ok) {
            return inventory;
          }
          const resource = (
            inventory.value as { resources?: Array<{ id?: string; provider?: ResourceProvider }> }
          ).resources?.find((candidate) => candidate.id === resourceId);
          if (resource?.provider === undefined) {
            return {
              ok: false,
              error: {
                code: 'resource_not_found',
                message: 'The resource was not found in this persona inventory.',
              },
            };
          }
          const provider = resource.provider;
          if (resourceProvider !== undefined && resourceProvider !== provider) {
            return {
              ok: false,
              error: {
                code: 'resource_provider_mismatch',
                message: 'The supplied provider does not match this persona inventory resource.',
              },
            };
          }
          if (provider === 'byoc') {
            return unsupportedInspection();
          }
          return current.inspect(
            canonicalId,
            resourceId,
            provider,
            idempotencyKey ?? `inspect-${resourceId}`,
          );
        });
      },
    },
    {
      name: ProvisioningToolName.cleanup,
      description: provisioningToolDescriptions.cleanup_resource,
      schema: schemas.cleanup_resource,
      handle: (input, current, ownership) => {
        const { personaId, resourceId, idempotencyKey, args } =
          typed<Input<'cleanup_resource'>>(input);
        return owned(ownership, personaId, (canonicalId) =>
          current.cleanup(canonicalId, resourceId, idempotencyKey, args),
        );
      },
    },
    {
      name: ProvisioningToolName.acquireProxy,
      description: provisioningToolDescriptions.acquire_proxy,
      schema: schemas.acquire_proxy,
      handle: (input, current, ownership) => {
        const { personaId, selection, resourceProvider, idempotencyKey } =
          typed<Input<'acquire_proxy'>>(input);
        return owned(ownership, personaId, (canonicalId) =>
          current.acquire(canonicalId, selection, idempotencyKey, resourceProvider),
        );
      },
    },
    {
      name: ProvisioningToolName.verifyProxy,
      description: provisioningToolDescriptions.verify_proxy,
      schema: schemas.verify_proxy,
      handle: (input, current, ownership) => {
        const { personaId, resourceId, idempotencyKey } = typed<Input<'verify_proxy'>>(input);
        return owned(ownership, personaId, (canonicalId) =>
          current.verify(canonicalId, resourceId, idempotencyKey),
        );
      },
    },
    {
      name: ProvisioningToolName.resources,
      description: provisioningToolDescriptions.get_persona_resources,
      schema: schemas.get_persona_resources,
      handle: (input, current, ownership) =>
        owned(ownership, typed<Input<'get_persona_resources'>>(input).personaId, (canonicalId) =>
          current.resources(canonicalId),
        ),
    },
  ];
  return definitions.map((definition) => createTool(definition, client, ownership));
}
