/**
 * @fileoverview Agent Builder: the tools behind the `agent_builder` capability marker.
 *
 * An agent that carries the marker in `tools` gets the builder tools when the deployment
 * lists `agent_builder` in `endpoints.agents.capabilities`. Every call runs as the user who
 * sent the message, with the same checks as the agent side panel: `list_agents` reads through
 * the panel's listing ACL, and `get_agent` authorizes through `authorizeAgent`. Results send
 * only fixed fields and stable error codes to the model.
 *
 * @module packages/api/src/agents/builder
 */

import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import {
  Permissions,
  PermissionBits,
  PermissionTypes,
  AgentCapabilities,
  AGENT_BUILDER_LIST_MAX_LIMIT,
  AGENT_BUILDER_LIST_DEFAULT_LIMIT,
} from 'librechat-data-provider';
import type {
  FiltersConfig,
  TAgentBuilderConfig,
  AgentInstructionsPrompt,
} from 'librechat-data-provider';
import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import type { IRole } from '@librechat/data-schemas';
import type { AgentAccessRecord, AgentAccessUser, AuthorizeAgentDeps } from './access';
import type { AgentListAccessDeps } from './listing';
import type { ServerRequest } from '~/types';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { isValidInstructionsPromptLink } from './instructions/linked';
import { isContentFilterError } from '~/middleware/contentFilter';
import { AGENT_SORT_CURSOR_ERROR_CODE } from './marketplace';
import { getSafeErrorMetadata } from '~/utils/errors';
import { checkAccess } from '~/middleware/access';
import { toToolParameters } from '~/tools/schema';
import { getAgentListAccess } from './listing';
import { authorizeAgent } from './access';

export const AGENT_BUILDER_MARKER: AgentCapabilities.agent_builder =
  AgentCapabilities.agent_builder;
export const LIST_AGENTS_TOOL_NAME = 'list_agents';
export const GET_AGENT_TOOL_NAME = 'get_agent';

/** Same cap as the side panel's agent search. */
const MAX_SEARCH_LENGTH = 100;

/** Role permissions a read tool needs: the same `AGENTS.USE` the agent routes require. */
const READ_ROLE_PERMISSIONS: Permissions[] = [Permissions.USE];

/**
 * Builder tools are called by the model directly, never from code. Programmatic calls skip
 * the approval hook, so this stays the builder's own rule until `allowed_callers` becomes
 * shared per-tool policy.
 */
const BUILDER_ALLOWED_CALLERS: LCTool['allowed_callers'] = ['direct'];

export type AgentBuilderErrorCode =
  | 'not_found'
  | 'forbidden'
  | 'invalid_cursor'
  | 'blocked_content'
  | 'unavailable';

export type AgentBuilderResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: AgentBuilderErrorCode } };

export interface AgentBuilderUser extends AgentAccessUser {
  tenantId?: string;
  idOnTheSource?: string;
}

/** Stored agent fields the builder reads. `_id` is the ACL resource ID. */
export interface AgentBuilderAgent extends AgentAccessRecord {
  id: string;
  name?: string | null;
  description?: string | null;
  provider?: string | null;
  model?: string | null;
  instructions?: string | null;
  /** Set when the instructions come from a linked prompt. */
  instructionsPrompt?: AgentInstructionsPrompt | null;
  tools?: string[] | null;
}

export interface AgentListPage {
  data: Array<{ id?: unknown; name?: unknown; description?: unknown }>;
  has_more: boolean;
  after: string | null;
}

export interface AgentBuilderDeps<U extends AgentBuilderUser = AgentBuilderUser>
  extends AuthorizeAgentDeps<AgentBuilderAgent, U>,
    AgentListAccessDeps<U> {
  /** The side panel's listing query (`getListAgentsByAccess`). */
  getListAgentsByAccess: (params: {
    accessibleIds: string[] | null;
    tenantId: string | null;
    otherParams?: Record<string, unknown>;
    limit: number;
    after: string | null;
  }) => Promise<AgentListPage>;
}

export interface AgentSummary {
  id: string;
  name: string;
  description: string;
}

/** A listed agent whose name or description the current agent-instructions policy blocks. */
export interface BlockedAgentSummary extends AgentSummary {
  blocked_content: true;
}

export interface AgentList {
  agents: Array<AgentSummary | BlockedAgentSummary>;
  /** Pass back as `cursor` for the next page; absent on the last page. */
  next_cursor?: string;
}

export type InstructionsSource = 'inline' | 'linked';

export interface AgentDetails extends AgentSummary {
  provider: string;
  model: string;
  instructions_source: InstructionsSource;
  instructions?: string;
  tools?: string[];
}

/** Page sizes for `list_agents`, from `endpoints.agents.builder.list`. */
export interface AgentBuilderListLimits {
  defaultLimit: number;
  maxLimit: number;
}

/** Resolves the configured limits. An omitted default page size is capped at `maxLimit`. */
export function resolveAgentBuilderLimits(
  config?: TAgentBuilderConfig | null,
): AgentBuilderListLimits {
  const maxLimit = config?.list?.maxLimit ?? AGENT_BUILDER_LIST_MAX_LIMIT;
  return {
    defaultLimit:
      config?.list?.defaultLimit ?? Math.min(AGENT_BUILDER_LIST_DEFAULT_LIMIT, maxLimit),
    maxLimit,
  };
}

export interface ListAgentsInput {
  search?: string;
  limit?: number;
  cursor?: string;
}

type AgentIncludeField = 'instructions' | 'tools';

export interface GetAgentInput {
  id: string;
  include?: AgentIncludeField[];
}

function createListAgentsSchema(limits: AgentBuilderListLimits): z.ZodType<ListAgentsInput> {
  return z.object({
    search: z
      .string()
      .max(MAX_SEARCH_LENGTH)
      .optional()
      .describe(
        'Text to match, case-insensitively, in agent names and descriptions. Omit to list all agents.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(limits.maxLimit)
      .optional()
      .describe(`Page size, default ${limits.defaultLimit}.`),
    cursor: z.string().optional().describe('`next_cursor` from the previous page.'),
  });
}

const AGENT_INCLUDE_FIELDS: [AgentIncludeField, ...AgentIncludeField[]] = ['instructions', 'tools'];

const getAgentSchema: z.ZodType<GetAgentInput> = z.object({
  id: z.string().min(1).describe('Agent id, as returned by list_agents.'),
  include: z
    .array(z.enum(AGENT_INCLUDE_FIELDS))
    .optional()
    .describe('Large fields to add. Request only what the task needs.'),
});

function toSummary(agent: { id?: unknown; name?: unknown; description?: unknown }): AgentSummary {
  return {
    id: String(agent.id),
    name: typeof agent.name === 'string' ? agent.name : '',
    description: typeof agent.description === 'string' ? agent.description : '',
  };
}

/**
 * Lists the agents the user can view, through the same ACL read and listing query as the
 * side panel. An unreadable cursor is `invalid_cursor`, never a restart from page one.
 * A row whose name or description the current agent-instructions policy blocks keeps its
 * id and is marked `blocked_content`, so one stored agent does not fail the whole page.
 * A search reads the same page as the plain listing and matches only the text the policy
 * lets the model see, so the rows and the cursor never depend on blocked text: a database
 * search would let a short page with a cursor confirm a match in a blocked row. A search
 * page can hold fewer rows than `limit`, or none, and each call is one listing query.
 */
export async function listBuilderAgents<U extends AgentBuilderUser>(
  user: U,
  input: ListAgentsInput,
  deps: AgentBuilderDeps<U>,
  limits: AgentBuilderListLimits = resolveAgentBuilderLimits(),
  filters?: FiltersConfig,
): Promise<AgentBuilderResult<AgentList>> {
  const { accessibleIds } = await getAgentListAccess(user, PermissionBits.VIEW, deps, {
    includeEditable: false,
  });
  const search = input.search?.trim().slice(0, MAX_SEARCH_LENGTH).toLowerCase();
  let page: AgentListPage;
  try {
    page = await deps.getListAgentsByAccess({
      accessibleIds,
      tenantId: user.tenantId ?? null,
      limit: Math.min(input.limit ?? limits.defaultLimit, limits.maxLimit),
      after: input.cursor ?? null,
    });
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === AGENT_SORT_CURSOR_ERROR_CODE) {
      return { ok: false, error: { code: 'invalid_cursor' } };
    }
    throw error;
  }
  const value: AgentList = {
    agents: page.data.flatMap((agent): AgentList['agents'] => {
      const summary = toSummary(agent);
      const blocked = isBlockedAgentContent(summary, filters);
      if (!search) {
        return [
          blocked ? { id: summary.id, name: '', description: '', blocked_content: true } : summary,
        ];
      }
      const match =
        summary.name.toLowerCase().includes(search) ||
        summary.description.toLowerCase().includes(search);
      return !blocked && match ? [summary] : [];
    }),
  };
  if (page.has_more && page.after) {
    value.next_cursor = page.after;
  }
  return { ok: true, value };
}

/** Loads each input at most once, so concurrent authorizations share the same reads. */
function memoizeAccessReads<U extends AgentBuilderUser>(
  deps: AuthorizeAgentDeps<AgentBuilderAgent, U>,
): AuthorizeAgentDeps<AgentBuilderAgent, U> {
  let agent: Promise<AgentBuilderAgent | null> | undefined;
  const capabilities = new Map<Parameters<typeof deps.hasCapability>[1], Promise<boolean>>();
  return {
    getAgent: (agentId) => (agent ??= deps.getAgent(agentId)),
    hasCapability: (user, capability) => {
      let result = capabilities.get(capability);
      if (!result) {
        result = deps.hasCapability(user, capability);
        capabilities.set(capability, result);
      }
      return result;
    },
    checkPermission: deps.checkPermission,
  };
}

function presentForEditor(
  agent: AgentBuilderAgent,
  include: GetAgentInput['include'],
): AgentDetails {
  const instructionsSource: InstructionsSource = isValidInstructionsPromptLink(
    agent.instructionsPrompt,
  )
    ? 'linked'
    : 'inline';
  const details: AgentDetails = {
    ...toSummary(agent),
    provider: agent.provider ?? '',
    model: agent.model ?? '',
    instructions_source: instructionsSource,
  };
  const fields = new Set(include ?? []);
  /** Linked instructions send no text and trigger no prompt lookup. */
  if (fields.has('instructions') && instructionsSource === 'inline') {
    details.instructions = agent.instructions ?? '';
  }
  if (fields.has('tools')) {
    details.tools = agent.tools ?? [];
  }
  return details;
}

/**
 * Whether stored agent fields fail the current `filters.agentInstructions` policy, the
 * check initialization applies to the stored definition before it reaches a model.
 */
function isBlockedAgentContent(
  content: { name: string; description: string; instructions?: string },
  filters?: FiltersConfig,
): boolean {
  try {
    assertModelBoundContent({ filters, agents: [content] });
    return false;
  } catch (error) {
    if (isContentFilterError(error)) {
      return true;
    }
    throw error;
  }
}

/**
 * Reads one agent. EDIT access returns the editor view, with instructions and tools only
 * when `include` names them; VIEW-only access returns the summary, whatever `include` says.
 * A returned name, description or inline instructions that the current agent-instructions
 * policy blocks is `blocked_content`.
 */
export async function getBuilderAgent<U extends AgentBuilderUser>(
  user: U,
  input: GetAgentInput,
  deps: AgentBuilderDeps<U>,
  filters?: FiltersConfig,
): Promise<AgentBuilderResult<AgentSummary | AgentDetails>> {
  const access = memoizeAccessReads(deps);
  const [editable, viewable] = await Promise.all([
    authorizeAgent({ user, agentId: input.id, required: 'EDIT' }, access),
    authorizeAgent({ user, agentId: input.id, required: 'VIEW' }, access),
  ]);
  if (editable.ok) {
    const details = presentForEditor(editable.value.agent, input.include);
    const { name, description, instructions } = details;
    if (isBlockedAgentContent({ name, description, instructions }, filters)) {
      return { ok: false, error: { code: 'blocked_content' } };
    }
    return { ok: true, value: details };
  }
  if (editable.error.code === 'not_found') {
    return { ok: false, error: { code: 'not_found' } };
  }
  if (!viewable.ok) {
    return { ok: false, error: { code: viewable.error.code } };
  }
  const summary = toSummary(viewable.value.agent);
  if (isBlockedAgentContent(summary, filters)) {
    return { ok: false, error: { code: 'blocked_content' } };
  }
  return { ok: true, value: summary };
}

/** Request settings a builder tool runs with. */
export interface AgentBuilderRunContext {
  limits: AgentBuilderListLimits;
  /** The request's `filters`, applied to stored content before it reaches the model. */
  filters?: FiltersConfig;
}

interface AgentBuilderToolSpec<S extends z.ZodTypeAny> {
  name: string;
  description: string;
  schema: (limits: AgentBuilderListLimits) => S;
  rolePermissions: Permissions[];
  /** `read` tools are the only ones a scheduled-run grant of the marker allows. */
  access: 'read' | 'write';
  run: <U extends AgentBuilderUser>(
    user: U,
    input: z.infer<S>,
    deps: AgentBuilderDeps<U>,
    context: AgentBuilderRunContext,
  ) => Promise<AgentBuilderResult<unknown>>;
}

function defineTool<S extends z.ZodTypeAny>(spec: AgentBuilderToolSpec<S>) {
  return spec as unknown as AgentBuilderToolSpec<z.ZodTypeAny>;
}

/** The builder tools in the order the model sees them. */
const AGENT_BUILDER_TOOLS: readonly AgentBuilderToolSpec<z.ZodTypeAny>[] = [
  defineTool({
    name: LIST_AGENTS_TOOL_NAME,
    description:
      'List the agents the user can view, most recently updated first, as ' +
      '`{ id, name, description }`. Use `search` only when the user names or describes an agent. ' +
      'With `search`, each call checks the next `limit` agents in that order and returns ' +
      'those whose name or description contains the text, so a page can hold fewer rows ' +
      'than `limit`, or none. Pass `next_cursor` back as `cursor`, with the same `search`, ' +
      'and keep paging while it is present. Rows with `blocked_content: true` are withheld ' +
      'by content policy and appear only without `search`.',
    schema: createListAgentsSchema,
    rolePermissions: READ_ROLE_PERMISSIONS,
    access: 'read',
    run: (user, input, deps, { limits, filters }) =>
      listBuilderAgents(user, input, deps, limits, filters),
  }),
  defineTool({
    name: GET_AGENT_TOOL_NAME,
    description:
      'Read one agent by id. Agents the user can only view return `{ id, name, description }`. ' +
      'Agents the user can edit also return provider, model and `instructions_source`; ' +
      'add "instructions" or "tools" to `include` only when the task needs them. ' +
      'Linked instructions (`instructions_source: "linked"`) are not returned as text.',
    schema: () => getAgentSchema,
    rolePermissions: READ_ROLE_PERMISSIONS,
    access: 'read',
    run: (user, input, deps, { filters }) => getBuilderAgent(user, input, deps, filters),
  }),
];

const toolSpecs = new Map(AGENT_BUILDER_TOOLS.map((spec) => [spec.name, spec]));

export const AGENT_BUILDER_TOOL_NAMES: readonly string[] = AGENT_BUILDER_TOOLS.map(
  (spec) => spec.name,
);

/**
 * Builder tools that only read. A scheduled-run grant of the `agent_builder` marker allows
 * these and no others, so a later write tool needs its own grant.
 */
export const AGENT_BUILDER_READ_TOOL_NAMES: ReadonlySet<string> = new Set(
  AGENT_BUILDER_TOOLS.filter((spec) => spec.access === 'read').map((spec) => spec.name),
);

export function isAgentBuilderToolName(name: string): boolean {
  return toolSpecs.has(name);
}

/**
 * Whether the registry entry for `name` is the builder's own definition and not another
 * tool's with the same name. Registry entries are copied (deferral, intents), so this
 * compares the fixed description instead of object identity.
 */
function isBuilderRegistryEntry(name: string, toolRegistry?: LCToolRegistry): boolean {
  const spec = toolSpecs.get(name);
  return spec != null && toolRegistry?.get(name)?.description === spec.description;
}

/** LLM-facing definitions for the builder tools. */
export function getAgentBuilderToolDefinitions(
  limits: AgentBuilderListLimits = resolveAgentBuilderLimits(),
): LCTool[] {
  return AGENT_BUILDER_TOOLS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    parameters: toToolParameters(spec.schema(limits)) as LCTool['parameters'],
    allowed_callers: BUILDER_ALLOWED_CALLERS,
  }));
}

/**
 * Expands the `agent_builder` marker into its tool definitions. A name already taken by
 * another registration is left alone. `toolNames` lists the builder tools that were added,
 * so marker-keyed `tool_options` (deferral, intents) resolve onto them and not onto another
 * tool with the same name.
 */
export function registerAgentBuilderTools({
  toolRegistry,
  toolDefinitions,
  config,
}: {
  toolRegistry?: LCToolRegistry;
  toolDefinitions?: LCTool[];
  /** `endpoints.agents.builder` from the request's app config. */
  config?: TAgentBuilderConfig | null;
}): { toolDefinitions: LCTool[]; toolNames: string[] } {
  const inputDefinitions = toolDefinitions ?? [];
  const taken = new Set(inputDefinitions.map((def) => def.name));
  const added: LCTool[] = [];
  for (const def of getAgentBuilderToolDefinitions(resolveAgentBuilderLimits(config))) {
    if (taken.has(def.name) || toolRegistry?.has(def.name) === true) {
      continue;
    }
    toolRegistry?.set(def.name, def);
    added.push(def);
  }
  return {
    toolDefinitions: added.length > 0 ? [...inputDefinitions, ...added] : inputDefinitions,
    toolNames: added.map((def) => def.name),
  };
}

/** Maps a result to the text the model receives: the value, or only the error code. */
export function formatAgentBuilderResult(result: AgentBuilderResult<unknown>): string {
  return JSON.stringify(result.ok ? result.value : { error: { code: result.error.code } });
}

/** Creates the runtime tool for one builder tool name, bound to the calling user. */
export function createAgentBuilderTool<U extends AgentBuilderUser>({
  toolName,
  user,
  deps,
  limits = resolveAgentBuilderLimits(),
  filters,
}: {
  toolName: string;
  user: U;
  deps: AgentBuilderDeps<U>;
  limits?: AgentBuilderListLimits;
  filters?: FiltersConfig;
}): DynamicStructuredTool | null {
  const spec = toolSpecs.get(toolName);
  if (!spec) {
    return null;
  }
  return tool(
    async (input: unknown) => {
      try {
        return formatAgentBuilderResult(await spec.run(user, input, deps, { limits, filters }));
      } catch (error) {
        logger.error(`[agentBuilder] ${toolName} failed`, getSafeErrorMetadata(error));
        return formatAgentBuilderResult({ ok: false, error: { code: 'unavailable' } });
      }
    },
    { name: spec.name, description: spec.description, schema: spec.schema(limits) },
  ) as DynamicStructuredTool;
}

/**
 * Builds a builder tool for the event-driven executor. The run's registry must hold the
 * builder's own definition, which initialization adds only when the agent carries the
 * marker and the loader allowed it. The capability and the role permission are checked
 * again here.
 * Returns null when any check fails.
 */
export async function buildAgentBuilderTool({
  toolName,
  req,
  toolRegistry,
  capabilityEnabled,
  getRoleByName,
  deps,
}: {
  toolName: string;
  req: ServerRequest;
  /** The executing agent's registry from initialization. */
  toolRegistry?: LCToolRegistry;
  /** Whether `agent_builder` is in the run's enabled agent capabilities. */
  capabilityEnabled: () => Promise<boolean>;
  getRoleByName: (roleName: string, fieldsToSelect?: string | string[]) => Promise<IRole | null>;
  deps: AgentBuilderDeps<AgentBuilderUser>;
}): Promise<DynamicStructuredTool | null> {
  const spec = toolSpecs.get(toolName);
  const user = req.user;
  if (!spec || !user?.id || !isBuilderRegistryEntry(toolName, toolRegistry)) {
    return null;
  }
  if (!(await capabilityEnabled())) {
    return null;
  }
  let allowed = false;
  try {
    allowed = await checkAccess({
      user,
      permissionType: PermissionTypes.AGENTS,
      permissions: spec.rolePermissions,
      getRoleByName,
    });
  } catch (error) {
    logger.error('[agentBuilder] Role permission check failed', getSafeErrorMetadata(error));
  }
  if (!allowed) {
    return null;
  }
  const builderUser: AgentBuilderUser = {
    id: user.id,
    role: user.role,
    tenantId: user.tenantId,
    idOnTheSource: user.idOnTheSource,
  };
  const limits = resolveAgentBuilderLimits(req.config?.endpoints?.agents?.builder);
  return createAgentBuilderTool({
    toolName,
    user: builderUser,
    deps,
    limits,
    filters: req.config?.filters,
  });
}

/** Methods the tool loader supplies to build builder tools. */
export interface AgentBuilderLoaderDeps
  extends Omit<AgentBuilderDeps<AgentBuilderUser>, 'getAgent'> {
  /** The agent model's lookup by filter (`getAgent({ id })`). */
  getAgent: (filter: { id: string }) => Promise<AgentBuilderAgent | null>;
  getRoleByName: (roleName: string, fieldsToSelect?: string | string[]) => Promise<IRole | null>;
  /** Whether a capability is in the request's enabled agent capabilities. */
  checkCapability: (req: ServerRequest, capability: AgentCapabilities) => Promise<boolean>;
}

/** A deferred builder-tool constructor, in the shape `loadTools` collects per tool name. */
export type AgentBuilderToolFactory = () => Promise<DynamicStructuredTool | null>;

/**
 * Creates the tool loader's dispatch for builder tool names. The returned function gives
 * a factory when the registry holds the builder's definition for the name and null
 * otherwise, so the loader can fall through to its other constructors.
 */
export function createAgentBuilderToolResolver({
  getAgent,
  getRoleByName,
  checkCapability,
  ...access
}: AgentBuilderLoaderDeps): (params: {
  tool: string;
  req?: ServerRequest;
  toolRegistry?: LCToolRegistry;
}) => AgentBuilderToolFactory | null {
  const deps: AgentBuilderDeps<AgentBuilderUser> = {
    ...access,
    getAgent: (agentId) => getAgent({ id: agentId }),
  };
  return ({ tool: toolName, req, toolRegistry }) => {
    if (!isBuilderRegistryEntry(toolName, toolRegistry)) {
      return null;
    }
    return async () => {
      if (!req) {
        return null;
      }
      return buildAgentBuilderTool({
        toolName,
        req,
        toolRegistry,
        capabilityEnabled: () => checkCapability(req, AGENT_BUILDER_MARKER),
        getRoleByName,
        deps,
      });
    };
  };
}

/** Capability gate for the marker, spread into the tool service's role-gate map. */
export const AGENT_BUILDER_CAPABILITY_GATES: Readonly<Record<string, AgentCapabilities>> = {
  [AGENT_BUILDER_MARKER]: AGENT_BUILDER_MARKER,
};

/**
 * Filters an agent's configured tools for loading. The `agent_builder` marker stays when
 * the capability is enabled and the role may use it; every other tool goes to `filter`.
 * Order is kept. `agentBuilderEnabled` tells initialization to register the builder tools.
 */
export function resolveAgentBuilderTools({
  tools,
  checkCapability,
  canUseTool,
  filter,
}: {
  tools?: string[] | null;
  /** The loader's capability check, which logs a disabled capability. */
  checkCapability: (capability: AgentCapabilities) => boolean;
  /** The resolved role grants (`resolveAgentToolPermissions`). */
  canUseTool: (tool: string) => boolean;
  /** The loader's decision for every tool other than the marker. */
  filter: (tool: string) => boolean;
}): { tools: string[] | undefined; agentBuilderEnabled: boolean } {
  let agentBuilderEnabled = false;
  const kept = tools?.filter((tool) => {
    if (tool !== AGENT_BUILDER_MARKER) {
      return filter(tool);
    }
    const allowed = checkCapability(AGENT_BUILDER_MARKER) && canUseTool(tool);
    agentBuilderEnabled ||= allowed;
    return allowed;
  });
  return { tools: kept, agentBuilderEnabled };
}
