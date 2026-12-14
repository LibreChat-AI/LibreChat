import { z } from 'zod';
import { tool } from '@librechat/agents/langchain/tools';
import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { PlanStoreMethods, Scope } from '@librechat/data-schemas';
import type { ProvisioningClient } from './client';
import { toToolParameters } from '../schema';

export const ProvisioningToolName = {
  providers: 'get_resource_providers',
  discover: 'discover_resource_options',
  acquire: 'acquire_proxy',
  verify: 'verify_proxy',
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
const target = z
  .object({
    subdivision: z.string().min(1).max(100).optional(),
    city: z.string().min(1).max(100).optional(),
    zip: z.string().min(1).max(20).optional(),
    asn: z.number().int().positive().optional(),
  })
  .strict();
const selection = z
  .object({
    provider: z.string().min(1).max(32).optional(),
    kind: z.string().min(1).max(64).optional(),
    country: z.string().length(2).optional(),
    target: target.optional(),
    region: z.string().min(1).max(100).optional(),
    city: z.string().min(1).max(100).optional(),
    protocol: z.enum(['http', 'https', 'socks5']).optional(),
    bandwidth_limit_gb: z.number().nonnegative().optional(),
    lifetime_seconds: z.number().int().positive().optional(),
  })
  .strict();
const resourceProvider = z.enum(['byteful', 'oxylabs', 'decodo']);
const idempotencyKey = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value.trim() === value && !/[\p{Cc}]/u.test(value));

const schemas = {
  get_resource_providers: z.object({}).strict(),
  discover_resource_options: z
    .object({
      resourceProvider,
      field: z.enum(['providers', 'kinds', 'countries', 'cities', 'regions', 'protocols']),
      selection,
    })
    .strict(),
  acquire_proxy: z
    .object({ personaId: id, selection, resourceProvider, idempotencyKey })
    .strict()
    .superRefine((value, ctx) => {
      if (value.resourceProvider === 'decodo') {
        for (const field of ['country', 'protocol', 'lifetime_seconds'] as const) {
          if (value.selection[field] === undefined) {
            ctx.addIssue({
              code: 'custom',
              path: ['selection', field],
              message: `${field} is required for Decodo acquisition`,
            });
          }
        }
        if (value.selection.provider !== undefined && value.selection.provider !== 'decodo') {
          ctx.addIssue({
            code: 'custom',
            path: ['selection', 'provider'],
            message: 'Decodo selection provider must be decodo when present',
          });
        }
        if (value.selection.kind !== undefined && value.selection.kind !== 'proxy') {
          ctx.addIssue({
            code: 'custom',
            path: ['selection', 'kind'],
            message: 'Decodo selection kind must be proxy when present',
          });
        }
      } else {
        for (const field of ['provider', 'kind'] as const) {
          if (value.selection[field] === undefined) {
            ctx.addIssue({
              code: 'custom',
              path: ['selection', field],
              message: `${field} is required for Worker-backed proxy acquisition`,
            });
          }
        }
      }
    }),
  verify_proxy: z.object({ personaId: id, resourceId: id, idempotencyKey }).strict(),
  get_persona_resources: z.object({ personaId: id }).strict(),
} as const;

export const provisioningToolDescriptions: Record<string, string> = {
  get_resource_providers: 'List configured provisioning resource providers and their capabilities.',
  discover_resource_options:
    'Discover canonical values for one field (providers, kinds, countries, cities, regions, or protocols) with explicit selection context. Returns value/label options and product limitations without acquiring or proving availability.',
  acquire_proxy:
    'Acquire the exact approved proxy selection for an authorized Persona Creator card with a unique idempotency key. personaId is mandatory and is checked against the current user before acquisition. The provisioning service completes synchronously and returns a Resource or a sanitized error. Reuse the key only for an identical selection, provider, and persona: an identical replay returns the same Resource, while a changed payload conflicts.',
  verify_proxy:
    'Test a ready proxy resource again for the same authorized personaId without acquiring or mutating supplier state. Confirm the retained connection still works and its observed location matches, without assuming a rotating IP remains unchanged.',
  get_persona_resources:
    'Verify an authorized Persona Creator card’s public resource inventory, including organization/persona ownership and proxy network, addressing, and limitation metadata. Never treat a receipt or supplier response as a substitute for this confirmation.',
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
      handle: (input, current) => {
        const { field, selection, resourceProvider } =
          typed<Input<'discover_resource_options'>>(input);
        return current.discover(field, selection, resourceProvider);
      },
    },
    {
      name: ProvisioningToolName.acquire,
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
      name: ProvisioningToolName.verify,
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
