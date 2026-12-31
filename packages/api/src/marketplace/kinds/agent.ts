import { z } from 'zod';
import {
  Constants,
  agentParamSettings,
  ResourceType,
  getMarketplaceConfig,
  SkillsScope,
  MemoryAccess,
  actionDelimiter,
  isActionTool,
  ListingErrorCodes,
  validateActionDomain,
  AGENT_TOOLS_CEILING,
  AGENT_ACTIONS_CEILING,
  AGENT_SPEC_CEILING,
  AGENT_INSTRUCTIONS_CEILING,
  AGENT_DEPENDENCIES_CEILING,
  AGENT_PAYLOAD_CEILING,
  resolveAgentSkillsScope,
  validateAndParseOpenAPISpec,
} from 'librechat-data-provider';
import type { ListingCapability } from 'librechat-data-provider';
import type { AgentBounds, Projection, KindResult, KindFailure, MarketplaceKind } from './types';
import type { ServerRequest } from '~/types';
import { extractAgentContent, extractActionContent } from '~/protection/adapters/submissions';
import { validateActionOAuthMetadata } from '~/oauth/validation';
import { NUMERIC_PARAM_KEYS } from '~/agents/parameters';
import { actionOriginWithPort } from '~/actions/domains';
import { isActionDomainAllowed } from '~/auth/domain';
import { mapWithConcurrency } from '~/utils/promise';
import { buildCard, withOrigin } from './types';
import { offDomain } from './mcpServer';

const httpUrl = z
  .string()
  .url()
  .max(2048)
  .refine((value) => /^https?:\/\//i.test(value), 'http(s) only');

/** A reference to a listing the copy depends on, with the version it was published against. */
const referenceSchema = z
  .object({ listingId: z.string().regex(/^[a-f0-9]{24}$/i), minVersion: z.number().int().min(1) })
  .strict();

/**
 * An action as the copy recreates it: the spec, its domain and how it authenticates. Never a key,
 * a client id or secret; the installer brings their own through the action editor.
 */
export type AgentActionPayload = {
  domain: string;
  raw_spec: string;
  /** The operations the author enabled; absent in versions that predate the selection, meaning all. */
  operations?: string[];
  auth: {
    type: 'none' | 'service_http' | 'oauth';
    authorization_type?: 'basic' | 'bearer' | 'custom';
    authorization_url?: string;
    client_url?: string;
    scope?: string;
    /** Non-secret: the header name a custom-header key is sent under. */
    custom_auth_header?: string;
    token_exchange_method?: 'default_post' | 'basic_auth_header';
  };
};

export type AgentPayload = {
  name: string;
  description?: string;
  instructions?: string;
  provider: string;
  model: string;
  model_parameters?: Record<string, unknown>;
  tools: string[];
  conversation_starters?: string[];
  category?: string;
  artifacts?: string;
  recursion_limit?: number;
  hide_sequential_outputs?: boolean;
  end_after_tools?: boolean;
  allow_parameter_overrides?: boolean;
  allow_caller_instructions?: boolean;
  visuals?: boolean;
  custom_visuals?: boolean;
  memory_access?: MemoryAccess;
  /** Marketplace MCP servers the tools use, by the name the author's tool keys carry. */
  mcpServers: Array<{ name: string; listingId: string; minVersion: number }>;
  skills: Array<{ listingId: string; minVersion: number }>;
  actions: AgentActionPayload[];
};

type ParamType = 'number' | 'boolean' | 'string' | 'enum' | 'array';

/**
 * Every model parameter the agent form can set, by key, with its declared type (from the shared
 * parameter settings), plus the numeric keys the runtime coerces and the model name.
 */
const PARAM_TYPES: ReadonlyMap<string, ParamType> = new Map<string, ParamType>([
  ...Object.values(agentParamSettings).flatMap((settings) =>
    (settings ?? []).map((setting) => [setting.key, setting.type] as [string, ParamType]),
  ),
  ...[...NUMERIC_PARAM_KEYS].map((key) => [key, 'number'] as [string, ParamType]),
  ['model', 'string'],
]);

/** Bounds a published string or list entry; parameter values are short identifiers and stop words. */
const PARAM_TEXT_CEILING = 200;
const PARAM_LIST_CEILING = 32;

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= PARAM_TEXT_CEILING;

/** Only known model parameters of their declared type are published: unknown keys and nested objects never leave the source. */
function allowedParameters(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    const type = PARAM_TYPES.get(key);
    const kept =
      (type === 'number' && typeof value === 'number' && Number.isFinite(value)) ||
      (type === 'boolean' && typeof value === 'boolean') ||
      ((type === 'string' || type === 'enum') && isText(value)) ||
      (type === 'array' &&
        Array.isArray(value) &&
        value.length <= PARAM_LIST_CEILING &&
        value.every(isText));
    if (kept) {
      out[key] = value;
    }
  }
  return out;
}

const AGENT_DEFAULTS: AgentBounds = {
  maxTools: 500,
  maxInstructionsLength: 200_000,
  maxActions: 50,
  maxSpecLength: 1_000_000,
  maxDependencies: 100,
  maxPayloadBytes: 5 * 1024 * 1024,
};

/** The payload schema with the configurable counts and lengths bounded. */
export const createAgentSchema = (bounds: AgentBounds = AGENT_DEFAULTS): z.ZodType<AgentPayload> =>
  z
    .object({
      name: z.string().min(1).max(256),
      description: z.string().max(10_000).optional(),
      instructions: z.string().max(bounds.maxInstructionsLength).optional(),
      provider: z.string().min(1).max(256),
      model: z.string().min(1).max(256),
      model_parameters: z.record(z.string(), z.unknown()).optional(),
      tools: z.array(z.string().min(1).max(512)).max(bounds.maxTools),
      conversation_starters: z.array(z.string().max(2000)).max(50).optional(),
      category: z.string().max(64).optional(),
      artifacts: z.string().max(64).optional(),
      recursion_limit: z.number().int().min(1).max(10_000).optional(),
      hide_sequential_outputs: z.boolean().optional(),
      end_after_tools: z.boolean().optional(),
      allow_parameter_overrides: z.boolean().optional(),
      allow_caller_instructions: z.boolean().optional(),
      visuals: z.boolean().optional(),
      custom_visuals: z.boolean().optional(),
      memory_access: z.nativeEnum(MemoryAccess).optional(),
      mcpServers: z
        .array(referenceSchema.extend({ name: z.string().min(1).max(256) }).strict())
        .max(bounds.maxDependencies),
      skills: z.array(referenceSchema).max(bounds.maxDependencies),
      actions: z
        .array(
          z
            .object({
              domain: z.string().min(1).max(2048),
              raw_spec: z.string().min(1).max(bounds.maxSpecLength),
              operations: z.array(z.string().min(1).max(512)).max(bounds.maxTools).optional(),
              auth: z
                .object({
                  type: z.enum(['none', 'service_http', 'oauth']),
                  authorization_type: z.enum(['basic', 'bearer', 'custom']).optional(),
                  authorization_url: httpUrl.optional(),
                  client_url: httpUrl.optional(),
                  scope: z.string().max(1024).optional(),
                  custom_auth_header: z
                    .string()
                    .regex(/^[A-Za-z0-9_-]{1,128}$/)
                    .optional(),
                  token_exchange_method: z.enum(['default_post', 'basic_auth_header']).optional(),
                })
                .strict(),
            })
            .strict(),
        )
        .max(bounds.maxActions),
    })
    .strict();

/** The stored-shape bound: the configurable ceilings, since `load` enforces the configured limits. */
export const agentPayloadSchema: z.ZodType<AgentPayload> = createAgentSchema({
  maxTools: AGENT_TOOLS_CEILING,
  maxInstructionsLength: AGENT_INSTRUCTIONS_CEILING,
  maxActions: AGENT_ACTIONS_CEILING,
  maxSpecLength: AGENT_SPEC_CEILING,
  maxDependencies: AGENT_DEPENDENCIES_CEILING,
  maxPayloadBytes: AGENT_PAYLOAD_CEILING,
});

/** The stored action fields projection reads; secrets are in the type only so they are never read. */
export interface AgentActionDoc {
  action_id?: string;
  metadata?: {
    domain?: string;
    raw_spec?: string;
    auth?: {
      type?: string;
      authorization_type?: string;
      authorization_url?: string;
      client_url?: string;
      scope?: string;
      custom_auth_header?: string;
      token_exchange_method?: string | null;
    };
  };
}

/** The agent document fields projection reads; every other field is dropped by omission. */
export interface AgentDoc {
  id?: string;
  name?: string | null;
  description?: string | null;
  instructions?: string | null;
  instructionsPrompt?: unknown;
  provider?: string;
  model?: string | null;
  model_parameters?: Record<string, unknown>;
  /** Set by a takedown that disabled this copy. */
  author?: { toString(): string } | null;
  marketplace?: { disabled?: boolean; listingId?: { toString(): string } | null };
  tools?: string[];
  /** Action references, `<encoded domain><delimiter><action id>`. */
  actions?: string[];
  skills?: string[];
  skills_enabled?: boolean;
  skills_scope?: string;
  conversation_starters?: string[];
  category?: string;
  artifacts?: string;
  recursion_limit?: number;
  hide_sequential_outputs?: boolean;
  end_after_tools?: boolean;
  allow_parameter_overrides?: boolean | null;
  allow_caller_instructions?: boolean | null;
  visuals?: boolean | null;
  custom_visuals?: boolean | null;
  memory_access?: MemoryAccess | null;
  edges?: unknown[];
  agent_ids?: string[];
  subagents?: {
    enabled?: boolean;
    graphsEnabled?: boolean;
    agent_ids?: unknown[];
    graphs?: unknown[];
  };
}

/** A resolved dependency: the listing a referenced resource is, at the version listed now. */
export interface AgentReference {
  listingId: string;
  minVersion: number;
}

export interface AgentSource {
  agent: AgentDoc;
  actions: AgentActionDoc[];
  /** Per MCP server name the tools use: its listing, or `null` for a server with none. */
  servers: Record<string, AgentReference | null>;
  /** Per skill id the agent references, in order: its listing, or `null`. */
  skills: Array<AgentReference | null>;
}

export interface AgentKindDeps {
  getAgent: (filter: { _id: string }) => Promise<AgentDoc | null>;
  getActions: (query: { agentId: string }) => Promise<AgentActionDoc[]>;
  findMCPServerByServerName: (
    serverName: string,
  ) => Promise<{ _id: { toString(): string }; listingId?: { toString(): string } } | null>;
  getSkillById: (id: string) => Promise<{ marketplace?: { listingId?: unknown } } | null>;
  getListingBySource: (source: {
    type: ResourceType;
    id: string;
  }) => Promise<{ _id: { toString(): string } } | null>;
  getListing: (id: string) => Promise<{ state: string; latestVersion?: number } | null>;
}

const fail = (code: KindFailure['code'], path?: string): { ok: false; error: KindFailure } => ({
  ok: false,
  error: { code, path },
});

/** The server a tool key names; DB server names are slugs, so the last segment is the server. */
export function mcpServerOf(tool: string): string | null {
  if (!tool.includes(Constants.mcp_delimiter) || isActionTool(tool)) {
    return null;
  }
  const parts = tool.split(Constants.mcp_delimiter);
  return parts.length >= 2 ? parts[parts.length - 1] : null;
}

/** The multi-agent graph fields and the linked prompt are refused, never dropped. */
function refuseGraph(agent: AgentDoc): KindFailure | null {
  if (agent.edges?.length) {
    return { code: ListingErrorCodes.FIELD_UNSUPPORTED, path: 'edges' };
  }
  if (agent.agent_ids?.length) {
    return { code: ListingErrorCodes.FIELD_UNSUPPORTED, path: 'agent_ids' };
  }
  const { subagents } = agent;
  if (
    subagents &&
    (subagents.enabled === true ||
      subagents.graphsEnabled === true ||
      subagents.agent_ids?.length ||
      subagents.graphs?.length)
  ) {
    return { code: ListingErrorCodes.FIELD_UNSUPPORTED, path: 'subagents' };
  }
  if (agent.instructionsPrompt != null) {
    return { code: ListingErrorCodes.FIELD_UNSUPPORTED, path: 'instructionsPrompt' };
  }
  return null;
}

const present = <T>(value: T | null | undefined): value is T => value != null && value !== '';

/**
 * Named fields only. Everything else on the document (tool resources, code environments, git
 * identity, support contact, tool kwargs, tool options, memory scope, avatar, SDK binding) is
 * dropped by omission, and nothing is spread. A graph, a linked prompt or a dependency with no
 * listing is refused with its path.
 */
export function projectAgent(source: AgentSource, bounds?: AgentBounds): KindResult<Projection> {
  const { agent } = source;
  const refused = refuseGraph(agent);
  if (refused) {
    return { ok: false, error: refused };
  }
  const tools: string[] = [];
  const mcpServers: AgentPayload['mcpServers'] = [];
  for (const tool of agent.tools ?? []) {
    if (!tool || isActionTool(tool)) {
      continue;
    }
    const name = mcpServerOf(tool);
    if (name != null && name in source.servers) {
      const reference = source.servers[name];
      if (!reference) {
        return fail(ListingErrorCodes.DEPENDENCY_MISSING, `tools.${tool}`);
      }
      if (!mcpServers.some((entry) => entry.name === name)) {
        mcpServers.push({ name, ...reference });
      }
    }
    tools.push(tool);
  }
  const skills: AgentPayload['skills'] = [];
  for (const [index, reference] of source.skills.entries()) {
    if (!reference) {
      return fail(ListingErrorCodes.DEPENDENCY_MISSING, `skills.${index}`);
    }
    if (!skills.some((entry) => entry.listingId === reference.listingId)) {
      skills.push(reference);
    }
  }
  const actions: AgentActionPayload[] = [];
  /** Action tool keys name the encoded domain, which the agent's action references pair with the id. */
  const encoded = new Map<string, string>();
  for (const ref of agent.actions ?? []) {
    const at = ref.indexOf(actionDelimiter);
    if (at > 0) {
      encoded.set(ref.slice(at + actionDelimiter.length), ref.slice(0, at));
    }
  }
  for (const { action_id, metadata } of source.actions) {
    if (!metadata?.domain || !metadata.raw_spec) {
      continue;
    }
    const auth = metadata.auth ?? {};
    const domain = action_id ? encoded.get(action_id) : undefined;
    /** An action the agent does not reference is not one of its tools: publishing it would enable every operation. */
    if (domain === undefined) {
      continue;
    }
    const suffix = `${actionDelimiter}${domain}`;
    actions.push({
      domain: metadata.domain,
      raw_spec: metadata.raw_spec,
      operations: (agent.tools ?? [])
        .filter((tool) => tool.endsWith(suffix))
        .map((tool) => tool.slice(0, -suffix.length)),
      auth: {
        type: (auth.type as AgentActionPayload['auth']['type']) ?? 'none',
        ...(present(auth.authorization_type) && {
          authorization_type: auth.authorization_type as 'basic' | 'bearer' | 'custom',
        }),
        ...(present(auth.authorization_url) && { authorization_url: auth.authorization_url }),
        ...(present(auth.client_url) && { client_url: auth.client_url }),
        ...(present(auth.scope) && { scope: auth.scope }),
        ...(present(auth.custom_auth_header) && { custom_auth_header: auth.custom_auth_header }),
        ...(present(auth.token_exchange_method) && {
          token_exchange_method: auth.token_exchange_method as 'default_post' | 'basic_auth_header',
        }),
      },
    });
  }
  const parsed = createAgentSchema(bounds).safeParse({
    name: agent.name ?? '',
    ...(present(agent.description) && { description: agent.description }),
    ...(present(agent.instructions) && { instructions: agent.instructions }),
    provider: agent.provider,
    model: agent.model ?? '',
    ...(agent.model_parameters && { model_parameters: allowedParameters(agent.model_parameters) }),
    tools,
    ...(agent.conversation_starters?.length
      ? { conversation_starters: agent.conversation_starters }
      : {}),
    ...(present(agent.category) && { category: agent.category }),
    ...(present(agent.artifacts) && { artifacts: agent.artifacts }),
    ...(agent.recursion_limit != null && { recursion_limit: agent.recursion_limit }),
    ...(agent.hide_sequential_outputs != null && {
      hide_sequential_outputs: agent.hide_sequential_outputs,
    }),
    ...(agent.end_after_tools != null && { end_after_tools: agent.end_after_tools }),
    ...(agent.allow_parameter_overrides != null && {
      allow_parameter_overrides: agent.allow_parameter_overrides,
    }),
    ...(agent.allow_caller_instructions != null && {
      allow_caller_instructions: agent.allow_caller_instructions,
    }),
    ...(agent.visuals != null && { visuals: agent.visuals }),
    ...(agent.custom_visuals != null && { custom_visuals: agent.custom_visuals }),
    ...(agent.memory_access != null && { memory_access: agent.memory_access }),
    mcpServers,
    skills,
    actions,
  });
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path.join('.') || 'payload';
    return fail(ListingErrorCodes.INVALID, path);
  }
  return { ok: true, value: { payload: parsed.data, files: [] } };
}

const hostOf = (value?: string): string | null => {
  if (!value) {
    return null;
  }
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`).hostname;
  } catch {
    return null;
  }
};

/** What a payload's actions reach: each domain, each enabled operation and each OAuth endpoint. */
export function agentCapabilities(payload: AgentPayload): ListingCapability[] {
  const capabilities = new Set<ListingCapability>();
  for (const tool of payload.tools) {
    capabilities.add(`tools:${encodeURIComponent(tool)}`);
  }
  for (const skill of payload.skills) {
    capabilities.add(`skills:${encodeURIComponent(skill.listingId)}`);
  }
  /** A new MCP server dependency widens what the agent reaches, so it is reviewed like a new skill. */
  for (const server of payload.mcpServers) {
    capabilities.add(`servers:${encodeURIComponent(server.listingId)}`);
  }
  for (const action of payload.actions) {
    const host = hostOf(action.domain);
    if (host) {
      capabilities.add(`actions:${host.toLowerCase()}`);
      /** Each enabled operation is its own entry, so a new one on an approved host widens the version. */
      for (const operation of action.operations ?? ['*']) {
        capabilities.add(`actions:${host.toLowerCase()}:${encodeURIComponent(operation)}`);
      }
      capabilities.add(`network:${host.toLowerCase()}`);
    }
    for (const url of [action.auth.authorization_url, action.auth.client_url]) {
      const oauth = hostOf(url);
      if (oauth) {
        capabilities.add(`oauth:${oauth.toLowerCase()}`);
        /** An OAuth endpoint off the action's registrable domain needs a moderator, as for an MCP server. */
        if (!host || offDomain(host, oauth)) {
          capabilities.add(`oauthMismatch:${oauth.toLowerCase()}`);
        }
      }
    }
    if (action.auth.type !== 'none') {
      capabilities.add('needsCredentials');
    }
  }
  return [...capabilities].sort();
}

/** The `actions` policy of the resolved app config the request carries. */
export interface ActionPolicy {
  allowedDomains?: string[] | null;
  allowedAddresses?: string[] | null;
}

export const actionPolicyOf = (req: ServerRequest): ActionPolicy =>
  (req as { config?: { actions?: ActionPolicy } }).config?.actions ?? {};

/**
 * Holds every action to the destination policy an action write has: the domain must match the
 * spec's server, and every `servers[].url` and both OAuth endpoints must pass
 * `actions.allowedDomains/allowedAddresses`. Fails closed on the first violation.
 */
export async function checkActions(
  actions: AgentActionPayload[],
  policy: ActionPolicy,
): Promise<KindFailure | null> {
  const { allowedDomains, allowedAddresses } = policy;
  for (const [index, action] of actions.entries()) {
    const at = `actions.${index}`;
    const parsed = validateAndParseOpenAPISpec(action.raw_spec);
    if (!parsed.status || !parsed.serverUrl) {
      return { code: ListingErrorCodes.INVALID, path: `${at}.raw_spec` };
    }
    if (!validateActionDomain(action.domain, parsed.serverUrl).isValid) {
      return { code: ListingErrorCodes.HOST_UNRESOLVED, path: `${at}.domain` };
    }
    const servers = parsed.spec?.servers ?? [];
    for (const [position, { url }] of servers.entries()) {
      if (
        !(await isActionDomainAllowed(actionOriginWithPort(url), allowedDomains, allowedAddresses))
      ) {
        return {
          code: ListingErrorCodes.HOST_UNRESOLVED,
          path: position === 0 ? `${at}.domain` : `${at}.raw_spec.servers.${position}`,
        };
      }
    }
    try {
      await validateActionOAuthMetadata(action.auth, allowedAddresses, allowedDomains);
    } catch {
      return { code: ListingErrorCodes.HOST_UNRESOLVED, path: `${at}.auth` };
    }
  }
  return null;
}

export function createAgentKind(deps: AgentKindDeps): MarketplaceKind {
  /** The listing a resource is, at the version it is listed at now; null when it is not installable. */
  async function reference(
    type: ResourceType,
    id: string,
    copyOf?: unknown,
  ): Promise<AgentReference | null> {
    const listingId = copyOf
      ? String(copyOf)
      : (await deps.getListingBySource({ type, id }))?._id.toString();
    const listing = listingId ? await deps.getListing(listingId) : null;
    if (!listingId || listing?.state !== 'published' || !listing.latestVersion) {
      return null;
    }
    return { listingId, minVersion: listing.latestVersion };
  }

  return {
    kind: 'agent',
    resourceType: ResourceType.AGENT,
    schema: agentPayloadSchema,
    async load({ req, limits }, id) {
      const agent = await deps.getAgent({ _id: id });
      if (!agent?.id || agent.marketplace?.disabled === true) {
        return fail(ListingErrorCodes.SOURCE_UNAVAILABLE);
      }
      const refused = refuseGraph(agent);
      if (refused) {
        return { ok: false, error: refused };
      }
      const names = new Set<string>();
      for (const tool of agent.tools ?? []) {
        const name = mcpServerOf(tool);
        if (name) {
          names.add(name);
        }
      }
      const reads = limits.agents?.dependencyReads ?? getMarketplaceConfig().agents.dependencyReads;
      const cap = (limits.agents ?? AGENT_DEFAULTS).maxDependencies;
      /** Counted before any lookup, so an oversized agent costs no per-dependency reads. */
      if (names.size > cap) {
        return fail(ListingErrorCodes.INVALID, 'mcpServers');
      }
      const servers: AgentSource['servers'] = {};
      /** Servers the deployment configures; every user of the deployment has these. */
      const configured = new Set(Object.keys(req.config?.mcpConfig ?? {}));
      let unresolved: string | undefined;
      await mapWithConcurrency([...names], reads, async (name) => {
        const server = await deps.findMCPServerByServerName(name);
        if (server) {
          servers[name] = await reference(
            ResourceType.MCPSERVER,
            server._id.toString(),
            server.listingId,
          );
        } else if (!configured.has(name)) {
          unresolved ??= name;
        }
      });
      /** A server neither stored nor configured would install as a tool that cannot run. */
      if (unresolved) {
        return fail(ListingErrorCodes.DEPENDENCY_MISSING, `mcpServers.${unresolved}`);
      }
      /** Skills the source has switched off are not part of the agent as its owner runs it. */
      const scope = resolveAgentSkillsScope(
        agent.skills,
        agent.skills_enabled,
        agent.skills_scope as SkillsScope | undefined,
      );
      const skillsOff = scope === SkillsScope.none;
      /** Scope `all` means every skill the owner has; an install would have to grant the installer's own set, so it is not publishable. */
      if (scope === SkillsScope.all) {
        return fail(ListingErrorCodes.INVALID, 'skills_scope');
      }
      const bound = [...new Set(skillsOff ? [] : (agent.skills ?? []))];
      if (bound.length > cap) {
        return fail(ListingErrorCodes.INVALID, 'skills');
      }
      const skills = await mapWithConcurrency(bound, reads, async (skillId) => {
        const skill = await deps.getSkillById(skillId);
        return skill ? reference(ResourceType.SKILL, skillId, skill.marketplace?.listingId) : null;
      });
      const actions = await deps.getActions({ agentId: agent.id });
      /** Every action the agent references must exist whole, or the published copy would lose it. */
      const missing = (agent.actions ?? []).findIndex((ref) => {
        const at = ref.indexOf(actionDelimiter);
        const id = at > 0 ? ref.slice(at + actionDelimiter.length) : ref;
        const found = actions.find((action) => action.action_id === id);
        return !found?.metadata?.domain || !found.metadata.raw_spec;
      });
      if (missing >= 0) {
        return fail(ListingErrorCodes.DEPENDENCY_MISSING, `actions.${missing}`);
      }
      const projected = projectAgent({ agent, actions, servers, skills }, limits.agents);
      if (!projected.ok) {
        return projected;
      }
      const { actions: specs } = projected.value.payload as AgentPayload;
      /** The whole payload is embedded in one version document, which MongoDB caps at 16 MiB. */
      const size = Buffer.byteLength(JSON.stringify(projected.value.payload));
      if (size > (limits.agents ?? AGENT_DEFAULTS).maxPayloadBytes) {
        return fail(ListingErrorCodes.VERSION_TOO_LARGE, 'actions');
      }
      const refusal = await checkActions(specs, actionPolicyOf(req));
      return refusal ? { ok: false, error: refusal } : withOrigin(projected, agent);
    },
    requires({ payload }) {
      const latest = new Map<string, number>();
      for (const { listingId, minVersion } of [
        ...(payload.mcpServers as AgentPayload['mcpServers']),
        ...(payload.skills as AgentPayload['skills']),
      ]) {
        latest.set(listingId, Math.max(latest.get(listingId) ?? 0, minVersion));
      }
      return [...latest].map(([listingId, minVersion]) => ({ listingId, minVersion }));
    },
    capabilities: ({ payload }) => agentCapabilities(payload as AgentPayload),
    card({ payload }, input, base) {
      return buildCard(
        {
          name: String(payload.name),
          summary: typeof payload.description === 'string' ? payload.description : undefined,
          category: typeof payload.category === 'string' ? payload.category : undefined,
        },
        input,
        base,
      );
    },
    cardFragments(card) {
      return extractAgentContent({
        name: card.name,
        category: card.category,
        description: [card.summary, ...card.tags].join(' '),
      });
    },
    fragments({ payload }) {
      const agent = payload as AgentPayload;
      return [
        ...extractAgentContent({
          name: agent.name,
          category: agent.category,
          description: agent.description,
          instructions: agent.instructions,
          conversation_starters: agent.conversation_starters,
          artifacts: agent.artifacts,
          model_parameters: agent.model_parameters,
        }),
        ...agent.actions.flatMap((action) =>
          extractActionContent({ metadata: { domain: action.domain, raw_spec: action.raw_spec } }),
        ),
      ];
    },
  };
}
