import { logger } from '@librechat/data-schemas';
import {
  ResourceType,
  resolveSubagents,
  resolveEffectiveUseResponsesApi,
  PermissionBits,
  EModelEndpoint,
  MAX_SUBAGENT_DEPTH,
  MAX_SUBAGENT_GRAPH_NODES,
  MAX_SUBAGENT_RUN_CONFIGS,
  AgentCapabilities,
  Tools,
} from 'librechat-data-provider';
import type {
  Agent,
  GraphEdge,
  TEndpointOption,
  ResponsesApiRouting,
  AgentSubagentGraph,
} from 'librechat-data-provider';
import type { CodeWorkspaceSelectionErrorReason } from 'librechat-data-provider';
import type { SubagentResolveContext } from '@librechat/agents';
import type { Response as ServerResponse } from 'express';
import type { AppConfig } from '@librechat/data-schemas';
import type {
  SubagentCodeRouting,
  SubagentCodePlacement,
  SubagentCodeCallContext,
  SubagentCodeFlags,
} from '~/code/targets';
import type {
  InitializedAgent,
  InitializeAgentParams,
  InitializeAgentDbMethods,
} from './initialize';
import type { CodeCapabilityConfigLoader } from '~/code/capabilities';
import type { LazyAgentHistoryResolver } from './lazyHistory';
import type { ValidateAgentModelParams } from './validation';
import type { AgentExecutionContext } from './runtime';
import type { LazySubagentAgent } from './run';
import type { ServerRequest } from '~/types';
import {
  resolveAgentCodeExecution,
  resolveAgentCodeFlags,
  withRuntimeCodeInputs,
} from '~/code/agent';
import { getHandoffModelSpec, isModelSpecAgentId, loadModelSpecHandoff } from './specs';
import { guardRoutableSubagent, createSubagentCodeRouting } from '~/code/targets';
import { validateAgentModel as defaultValidateAgentModel } from './validation';
import { resolveSubagentCodeWorkspaceInheritance } from '~/code/inheritance';
import { resolveCodeExecutionWorkspaceContext } from '~/code/capabilities';
import { initializeAgent as defaultInitializeAgent } from './initialize';
import { resolveCodeExecutionWorkspaceSelections } from './execution';
import { getResponsesApiRouting } from '~/endpoints/config/responses';
import { createEdgeCollector, resolveReachableGraph } from './edges';
import { copyToolApprovalAdmissionMetadata } from './hitl/admission';
import { getAzureModelConfig } from '~/endpoints/openai/parameters';
import { resolveSubagentCodeAvailability } from './lazySubagents';
import { isContentFilterError } from '~/middleware/contentFilter';
import { createRequestAgentExecutionContext } from './runtime';
import { isRunFileSharingRequested } from './files/session';
import { isFatalAgentInitializationError } from './errors';
import { createConcurrencyLimiter } from '~/utils/promise';
import { getLookupConcurrency } from '~/utils/concurrency';
import { getLazySubagentConfigId } from './lazySubagents';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createSequentialChainEdges } from './chain';
import { resolveModelSpecSkillIds } from './skills';
import { detachOnAbort } from '~/utils/promises';
import { getProviderConfig } from '~/endpoints';

const SUBAGENT_GRAPH_LOAD_CONCURRENCY = 4;

/**
 * Callback invoked after a sub-agent is successfully initialized.
 * Used by callers that need to track per-agent tool context (e.g., for
 * the ON_TOOL_EXECUTE event handler closure).
 */
export type OnAgentInitializedCallback = (
  agentId: string,
  agent: Agent,
  config: InitializedAgent,
  routed?: { context: SubagentCodeCallContext; placement: SubagentCodePlacement<Agent> },
) => void;

/**
 * Minimal permission check signature used to verify VIEW access on a
 * candidate sub-agent before it is loaded into the run.
 */
export type CheckAgentPermission = (params: {
  userId: string;
  role?: string;
  resourceType: string;
  resourceId: unknown;
  requiredPermission: number;
}) => Promise<boolean>;

type DiscoveryHost =
  | { req: ServerRequest; res: ServerResponse; runtime?: undefined }
  | {
      runtime: AgentExecutionContext;
      req?: undefined;
      res?: undefined;
      /** A model spec has no remote ACL. A headless run always uses remote-agent grants. */
      resourceType: ResourceType.REMOTE_AGENT;
      assertModelAllowed: (agent: Agent) => Promise<void>;
      narrowTools: NonNullable<InitializeAgentParams['narrowTools']>;
      publishWorkspaceInheritance?: (inheritance: ReadonlyMap<string, string>) => void;
    };

export type DiscoverConnectedAgentsParams = DiscoveryHost & {
  /** Owning run signal used to distinguish cancellation from dependency aborts. */
  signal?: AbortSignal;
  /** The already-initialized primary agent config (starting point for BFS). */
  primaryConfig: InitializedAgent;
  /**
   * Optional legacy chain: agent IDs to append as sequential direct edges.
   * Used by the deprecated Agent Chain feature.
   */
  agent_ids?: string[];
  endpointOption?: Partial<TEndpointOption>;
  allowedProviders: Set<string>;
  /** Each referenced agent's provider is known only once it is loaded, so its models load then. */
  getEndpointModels: ValidateAgentModelParams['getEndpointModels'];
  loadTools: InitializeAgentParams['loadTools'];
  requestFiles?: InitializeAgentParams['requestFiles'];
  conversationId?: string | null;
  parentMessageId?: string | null;
  /** Normalized runtime request metadata forwarded to MCP tool loading. */
  requestBody?: InitializeAgentParams['requestBody'];
  /**
   * ResourceType to check each sub-agent's access against. Defaults to
   * `AGENT` for the in-app chat flow. Callers whose entry-point gates on
   * a different resource type (e.g. the OpenAI-compat controllers gate on
   * `REMOTE_AGENT`) must pass the matching resource type so sub-agents
   * don't bypass the same sharing boundary enforced at the route.
   */
  resourceType?: string;
  /**
   * Optional per-sub-agent skill scoper. When provided, its return value
   * is forwarded to `initializeAgent` as `accessibleSkillIds` so each
   * handoff agent sees only the skills that match its own `skills`
   * allowlist (or the full accessible set when scoping is disabled).
   */
  computeAccessibleSkillIds?: (agent: Agent) => InitializeAgentParams['accessibleSkillIds'];
  /** Optional per-sub-agent skill authoring gate, paired with the scoped skill IDs. */
  computeSkillAuthoringAvailable?: (
    agent: Agent,
    accessibleSkillIds: InitializeAgentParams['accessibleSkillIds'],
  ) => InitializeAgentParams['skillAuthoringAvailable'];
  /** Per-user skill active/inactive state, forwarded to each sub-agent. */
  skillStates?: InitializeAgentParams['skillStates'];
  /** Default active-on-share flag, forwarded to each sub-agent. */
  defaultActiveOnShare?: InitializeAgentParams['defaultActiveOnShare'];
  /**
   * Whether the `execute_code` capability is enabled for the run. Forwarded
   * verbatim to each handoff sub-agent so `registerCodeExecutionTools` can
   * expand `agent.tools: ['execute_code']` into the `bash_tool` + `read_file`
   * pair. Omitted (or `undefined`) → the expansion is skipped, matching the
   * primary-agent gate; callers that already resolved the capability set
   * for the primary SHOULD forward the same value here or sub-agents lose
   * code-execution tooling even though their parent had it.
   */
  codeEnvAvailable?: InitializeAgentParams['codeEnvAvailable'];
  /**
   * Sibling of `codeEnvAvailable` for the other role-gated tool — the
   * `file_search` capability AND the caller's `FILE_SEARCH` grant. Forwarded
   * verbatim so a handoff agent re-hydrates prior-turn search files on exactly
   * the terms its parent did.
   */
  fileSearchAvailable?: InitializeAgentParams['fileSearchAvailable'];
  /**
   * The caller's `WEB_SEARCH` grant resolver, forwarded so a handoff or subagent
   * whose provider config turns native web search on is authorized by the same
   * request-memoized read as its parent.
   */
  resolveWebSearchGrant?: InitializeAgentParams['resolveWebSearchGrant'];
  /**
   * Resolves a handoff/subagent's own `instructionsPrompt` link, forwarded so
   * every discovered agent honors its link the same way the primary does.
   * There is no default resolution path, unlike `resolveWebSearchGrant` —
   * omitting it leaves a linked handoff agent with empty instructions.
   */
  resolveLinkedInstructions?: InitializeAgentParams['resolveLinkedInstructions'];
  /** Forwarded verbatim; the resume path sets this `false` for every discovered agent. */
  recordLinkedPromptUsage?: InitializeAgentParams['recordLinkedPromptUsage'];
  /** Sibling of `codeEnvAvailable` — the `stateful_code_sessions` capability flag, forwarded to every handoff `initializeAgent`. */
  statefulSessionsAvailable?: InitializeAgentParams['statefulSessionsAvailable'];
  /** Deployment policy for stateful workspace scopes, forwarded unchanged to every referenced agent. */
  allowedStatefulCodeEnvironments?: InitializeAgentParams['allowedStatefulCodeEnvironments'];
  memoryAvailable?: InitializeAgentParams['memoryAvailable'];
  /**
   * Explicitly enables the authoritative ChatProject guidance/resources for
   * every discovered handoff and saved graph member. This is intentionally
   * independent of the request marker so remote callers can opt in without
   * broadening unrelated agent initialization.
   */
  useChatProjectContext?: InitializeAgentParams['useChatProjectContext'];
  /**
   * Run-level `run_in_background` capability gate. Forwarded verbatim so a
   * handoff/connected agent's own event-driven tools with
   * `tool_options[tool].run_in_background` (and its background-native code
   * pair) get the injected param + poll tool, matching how the same agent
   * behaves when run as the primary.
   */
  backgroundToolsAvailable?: InitializeAgentParams['backgroundToolsAvailable'];
  /**
   * Run-level `tool_intents` capability gate. Forwarded verbatim so a
   * handoff/connected agent's opted-in tools get the injected `intent` param,
   * matching how the same agent behaves when run as the primary.
   */
  toolIntentsAvailable?: InitializeAgentParams['toolIntentsAvailable'];
};

export interface DiscoverConnectedAgentsDeps {
  /** Fetch an agent by string id from the database. */
  getAgent: (filter: { id: string }) => Promise<Agent | null>;
  /** A versioned read pins a saved child between advertisement and dispatch. */
  codeRouting?: SubagentCodeRouting<unknown>;
  getAppConfig?: CodeCapabilityConfigLoader;
  getVersionedAgent?: DiscoverConnectedAgentsDeps['getAgent'];
  loadToolsForSignal?: (signal: AbortSignal) => InitializeAgentParams['loadTools'];
  getLazyHistory?: LazyAgentHistoryResolver['resolve'];
  checkDescriptorContent?: (agent: Pick<Agent, 'name' | 'description'>) => void;
  prepareSelectedAgent?: (config: InitializedAgent) => Promise<void>;
  /** Permission check (typically a wrapper around PermissionService.checkPermission). */
  checkPermission: CheckAgentPermission;
  /** Violation logger passed through to validateAgentModel. */
  logViolation?: ValidateAgentModelParams['logViolation'];
  /** DB methods consumed by initializeAgent for each sub-agent. */
  db: InitializeAgentDbMethods;
  /** Optional callback invoked after each sub-agent is initialized. */
  onAgentInitialized?: OnAgentInitializedCallback;
  /** Optional callback invoked when an agent id is skipped (missing or no access). */
  onAgentSkipped?: (agentId: string) => void;
  /**
   * Optional override for `initializeAgent`. Exists primarily so JS callers
   * can inject their test doubles via `jest.mock('@librechat/api')` — since
   * this module's own direct import would otherwise bypass that mock.
   */
  initializeAgent?: typeof defaultInitializeAgent;
  /** Optional override for `validateAgentModel` (same DI rationale). */
  validateAgentModel?: typeof defaultValidateAgentModel;
}

export interface DiscoverConnectedAgentsResult {
  /** Map of agentId -> initialized config for every discovered sub-agent. */
  agentConfigs: Map<string, InitializedAgent>;
  /** Deduplicated, orphan-filtered edges across the primary and sub-agents. */
  edges: GraphEdge[];
  /** Agent ids that were requested but could not be loaded (missing or no access). */
  skippedAgentIds: Set<string>;
  /** Merged MCP auth map from the primary and all sub-agents. */
  userMCPAuthMap?: Record<string, Record<string, string>>;
}

export type GraphSubagentHostConfig = InitializedAgent & {
  subagentAgentConfigs?: GraphSubagentHostConfig[];
  lazySubagentConfigs?: LazySubagentAgent[];
  subagentGraphConfigs?: Array<{
    definition: AgentSubagentGraph;
    memberConfigs: InitializedAgent[];
  }>;
};

export type ResolveSubagentGraphsParams = DiscoverConnectedAgentsParams & {
  /** Top-level primary/handoff configs whose saved graph spawn targets should be resolved. */
  rootConfigs: GraphSubagentHostConfig[];
  /** Missing and denied handoff candidates remain excluded for the request. */
  skippedAgentIds?: ReadonlySet<string>;
};

function getRuntime(params: DiscoverConnectedAgentsParams): AgentExecutionContext {
  return params.runtime ?? createRequestAgentExecutionContext(params.req);
}

async function readViewableAgent(
  agentId: string,
  params: DiscoverConnectedAgentsParams,
  deps: DiscoverConnectedAgentsDeps,
): Promise<Agent | null> {
  params.signal?.throwIfAborted();
  const isSpec = isModelSpecAgentId(agentId);
  // Model specs have no REMOTE_AGENT ACL. Remote execution must not inherit app visibility.
  if (
    isSpec &&
    (params.runtime || (params.resourceType && params.resourceType !== ResourceType.AGENT))
  ) {
    logger.warn(`[initializeReferencedAgent] No remote VIEW grant for model spec ${agentId}`);
    deps.onAgentSkipped?.(agentId);
    return null;
  }
  const agent = await detachOnAbort(
    isSpec && params.req
      ? loadModelSpecHandoff(agentId, params.req)
      : deps.getAgent({ id: agentId }),
    params.signal,
  );
  if (!agent) {
    logger.warn(`[initializeReferencedAgent] Agent ${agentId} not found, skipping`);
    deps.onAgentSkipped?.(agentId);
    return null;
  }

  const user = params.runtime ? params.runtime.user : params.req.user;
  const userId = user?.id;
  if (!userId) {
    logger.warn(`[initializeReferencedAgent] No authenticated user, skipping agent ${agentId}`);
    deps.onAgentSkipped?.(agentId);
    return null;
  }

  const hasAccess =
    isSpec ||
    (await detachOnAbort(
      deps.checkPermission({
        userId,
        role: user?.role,
        resourceType: params.runtime
          ? ResourceType.REMOTE_AGENT
          : (params.resourceType ?? ResourceType.AGENT),
        resourceId: agent._id,
        requiredPermission: PermissionBits.VIEW,
      }),
      params.signal,
    ));
  if (!hasAccess) {
    logger.warn(`[initializeReferencedAgent] User ${userId} lacks VIEW access to agent ${agentId}`);
    deps.onAgentSkipped?.(agentId);
    return null;
  }

  return agent;
}

async function initializeReferencedAgent(
  agentId: string,
  params: DiscoverConnectedAgentsParams,
  deps: DiscoverConnectedAgentsDeps,
): Promise<{ agent: Agent; config: InitializedAgent } | null> {
  const agent = await readViewableAgent(agentId, params, deps);
  if (!agent) return null;
  const config = await initializeLoadedAgent(agent, params, deps);
  deps.onAgentInitialized?.(agentId, agent, config);
  return { agent, config };
}

async function initializeLoadedAgent(
  agent: Agent,
  params: DiscoverConnectedAgentsParams,
  deps: DiscoverConnectedAgentsDeps,
): Promise<InitializedAgent> {
  const agentId = agent.id;
  const isSpec = isModelSpecAgentId(agentId);
  const runtime = getRuntime(params);
  if (params.runtime) {
    await detachOnAbort(params.assertModelAllowed(agent), params.signal);
  } else {
    const validateAgentModel = deps.validateAgentModel ?? defaultValidateAgentModel;
    const validation = await detachOnAbort(
      validateAgentModel({
        req: params.req,
        res: params.res,
        agent,
        getEndpointModels: params.getEndpointModels,
        logViolation: deps.logViolation,
      }),
      params.signal,
    );
    if (!validation.isValid) throw new Error(validation.error?.message);
  }

  let scopedSkillIds = params.computeAccessibleSkillIds?.(agent);
  const spec = isSpec
    ? getHandoffModelSpec(agentId, runtime.appConfig?.modelSpecs?.list)
    : undefined;
  if (Array.isArray(spec?.skills)) {
    scopedSkillIds = await detachOnAbort(
      resolveModelSpecSkillIds({
        names: spec.skills,
        accessibleSkillIds: scopedSkillIds ?? [],
        getSkillByName: deps.db.getSkillByName,
        appConfig: runtime.appConfig,
      }),
      params.signal,
    );
    agent.skills = scopedSkillIds.map((id) => id.toString());
  }
  const initializeAgent = deps.initializeAgent ?? defaultInitializeAgent;
  const config = await detachOnAbort(
    initializeAgent(
      {
        ...(params.runtime
          ? { runtime, narrowTools: params.narrowTools }
          : { req: params.req, res: params.res }),
        agent,
        loadTools: params.loadTools,
        requestFiles: params.requestFiles,
        conversationId: params.conversationId,
        parentMessageId: params.parentMessageId,
        requestBody: params.requestBody,
        endpointOption: {
          ...(params.endpointOption ?? {}),
          endpoint: EModelEndpoint.agents,
        },
        modelSpec: spec,
        allowedProviders: params.allowedProviders,
        useChatProjectContext: params.useChatProjectContext,
        accessibleSkillIds: scopedSkillIds,
        skillAuthoringAvailable: params.computeSkillAuthoringAvailable?.(agent, scopedSkillIds),
        skillStates: params.skillStates,
        defaultActiveOnShare: params.defaultActiveOnShare,
        codeEnvAvailable: params.codeEnvAvailable,
        fileSearchAvailable: params.fileSearchAvailable,
        resolveWebSearchGrant: params.resolveWebSearchGrant,
        resolveLinkedInstructions: params.resolveLinkedInstructions,
        recordLinkedPromptUsage: params.recordLinkedPromptUsage,
        backgroundToolsAvailable: params.backgroundToolsAvailable,
        toolIntentsAvailable: params.toolIntentsAvailable,
        statefulSessionsAvailable: params.statefulSessionsAvailable,
        allowedStatefulCodeEnvironments: params.allowedStatefulCodeEnvironments,
        memoryAvailable: params.memoryAvailable,
        signal: params.signal,
      },
      deps.db,
    ),
    params.signal,
  );
  return config;
}

/** Whether an initialized config has saved children that require discovery before the run. */
export function hasSubagentTargets(config: InitializedAgent['subagents']): boolean {
  return config?.enabled === true && Boolean(config.agent_ids?.length || config.graphs?.length);
}

/** Use the admitted conversation and this principal's machines for all placements in a run. */
export function createRemoteSubagentCodeRouting(
  params: DiscoverConnectedAgentsParams,
  getAppConfig: CodeCapabilityConfigLoader,
): SubagentCodeRouting<unknown> {
  const runtime = getRuntime(params);
  const config = runtime.appConfig?.endpoints?.agents;
  return createSubagentCodeRouting({
    codeEnvironmentMode: params.requestBody?.codeEnvironmentMode,
    allowEnvironmentSelection: config?.statefulCodeSessions?.allowEnvironmentSelection,
    persistedSelections: runtime.resolvedConversation?.codeWorkspaces,
    requestedSelections: params.requestBody?.codeWorkspaces,
    environments: config?.statefulCodeSessions?.environments,
    userId: runtime.user?.id,
    conversationId: params.conversationId,
    getAppConfig,
    getInheritedEnvironments: () =>
      params.runtime ? runtime.codeWorkspaceInheritance : params.req.codeWorkspaceInheritance,
    sharedRunFiles: isRunFileSharingRequested({
      policy: config?.fileSharing,
      capabilities: config?.capabilities ?? [],
      agent: params.primaryConfig,
    }),
  });
}

/** Resolve isolated children and graph teams separately from top-level handoff nodes. */
export async function resolveSubagentGraphs(
  params: ResolveSubagentGraphsParams,
  deps: DiscoverConnectedAgentsDeps,
): Promise<Record<string, Record<string, string>> | undefined> {
  const runtime = getRuntime(params);
  const configById = new Map(params.rootConfigs.map((config) => [config.id, config]));
  const attempted = new Set<string>();
  const reserved = new Set<string>();
  function reserve(ids: string[]): boolean {
    const fresh = ids.filter((id) => !reserved.has(id) && !configById.has(id));
    if (reserved.size + fresh.length > MAX_SUBAGENT_GRAPH_NODES) return false;
    fresh.forEach((id) => reserved.add(id));
    return true;
  }
  const load = createConcurrencyLimiter(SUBAGENT_GRAPH_LOAD_CONCURRENCY);
  let userMCPAuthMap: Record<string, Record<string, string>> | undefined;
  const mergeAuth = (config: InitializedAgent) => {
    if (config.userMCPAuthMap) {
      userMCPAuthMap = Object.assign(userMCPAuthMap ?? {}, config.userMCPAuthMap);
    }
  };
  params.rootConfigs.forEach(mergeAuth);

  /** Batches fold in declaration order so tool contexts and merged MCP auth stay deterministic. */
  async function loadMembers(ids: string[]): Promise<GraphSubagentHostConfig[] | null> {
    const fresh = ids.filter(
      (id) => !configById.has(id) && !attempted.has(id) && !params.skippedAgentIds?.has(id),
    );
    if (!reserve(fresh)) return null;
    fresh.forEach((id) => attempted.add(id));
    const outcomes = await Promise.all(
      fresh.map((id) =>
        load(async () => {
          try {
            if (snapshots.has(id)) {
              const agent = await snapshot(id);
              return agent && { agent, config: await initializeLoadedAgent(agent, params, deps) };
            }
            return await initializeReferencedAgent(id, params, {
              ...deps,
              onAgentInitialized: undefined,
            });
          } catch (error) {
            if (isFatalAgentInitializationError(error, { signal: params.signal })) throw error;
            logger.error('[resolveSubagentGraphs] Failed to initialize member', {
              agentId: id,
              ...getSafeErrorMetadata(error),
            });
            deps.onAgentSkipped?.(id);
            return null;
          }
        }),
      ),
    );
    for (const result of outcomes) {
      if (!result) continue;
      const { agent, config } = result;
      configById.set(config.id, config);
      mergeAuth(config);
      deps.onAgentInitialized?.(config.id, agent, config);
    }
    return ids.map((id) => configById.get(id)).filter((config) => config != null);
  }

  const capabilities = runtime.appConfig?.endpoints?.agents?.capabilities;
  const directDeps = { ...deps, getAgent: deps.getVersionedAgent ?? deps.getAgent };
  const snapshots = new Map<string, Promise<Agent | null>>();
  function snapshot(id: string) {
    if (params.skippedAgentIds?.has(id)) return Promise.resolve(null);
    let read = snapshots.get(id);
    if (!read) {
      read = load(async () => {
        try {
          return await readViewableAgent(id, params, directDeps);
        } catch (error) {
          if (
            params.signal?.aborted ||
            isFatalAgentInitializationError(error, { signal: params.signal }) ||
            isContentFilterError(error)
          )
            throw error;
          logger.error('[resolveSubagentGraphs] Failed to read child metadata', {
            agentId: id,
            ...getSafeErrorMetadata(error),
          });
          deps.onAgentSkipped?.(id);
          return null;
        }
      });
      snapshots.set(id, read);
    }
    return read;
  }
  const nativeRouting = new Map<string, ResponsesApiRouting>();
  async function project(agent: Agent) {
    const codeParams = withRuntimeCodeInputs(runtime, {
      agent,
      requestBody: params.requestBody,
      codeExecutionAvailable: params.codeEnvAvailable === true,
      statefulSessionsAvailable: params.statefulSessionsAvailable === true,
      allowedStatefulCodeEnvironments: params.allowedStatefulCodeEnvironments,
      conversationId: params.conversationId,
    });
    const flags = resolveAgentCodeFlags(codeParams);
    const codeFlags = {
      statefulCodeSessions: flags.statefulSessions,
      statefulCodeEnvironment: flags.statefulCodeEnvironment,
    };
    const [availability, choices] = await Promise.all([
      resolveSubagentCodeAvailability({
        agentId: agent.id,
        codeEnvAvailable: flags.codeEnvAvailable,
        statefulCodeSessions: flags.statefulSessions,
        resolveContext: async () =>
          flags.codeEnvAvailable
            ? resolveCodeExecutionWorkspaceContext({
                context: resolveAgentCodeExecution(codeParams).context,
                requestedSelections: params.requestBody?.codeWorkspaces,
                persistedSelections: runtime.resolvedConversation?.codeWorkspaces,
                environments: codeParams.environments,
                getAppConfig: deps.getAppConfig,
              })
            : undefined,
      }),
      deps.codeRouting?.describe(agent, codeFlags, params.signal),
    ]);
    const history = await detachOnAbort(
      deps.getLazyHistory?.({
        agent,
        codeExecutionAvailable: flags.codeEnvAvailable,
        memoryAvailable: params.memoryAvailable === true,
      }) ?? Promise.resolve(undefined),
      params.signal,
    );
    // A removed custom endpoint can still be listed. Its model validation runs on selection.
    const appConfig = runtime.appConfig as AppConfig | undefined;
    let provider = agent.provider;
    let includeReasoningHistory;
    try {
      const configured = getProviderConfig({ provider, appConfig });
      provider = configured.overrideProvider;
      includeReasoningHistory =
        configured.customEndpointConfig?.customParams?.includeReasoningHistory;
    } catch {
      includeReasoningHistory = undefined;
    }
    const endpoint = agent.provider;
    const value = agent.model_parameters?.useResponsesApi;
    const model = agent.model;
    if (
      endpoint === EModelEndpoint.azureOpenAI &&
      getAzureModelConfig(appConfig, endpoint, model ?? undefined).group?.serverless
    ) {
      provider = EModelEndpoint.openAI;
    }
    return copyToolApprovalAdmissionMetadata(
      {
        ...history,
        id: agent.id,
        name: agent.name,
        description: agent.description,
        endpoint,
        provider,
        model,
        model_parameters: {
          model: agent.model_parameters?.model,
          get useResponsesApi() {
            if (
              !appConfig ||
              (endpoint !== EModelEndpoint.azureOpenAI && endpoint !== EModelEndpoint.openAI)
            ) {
              return value;
            }
            // Only build the public route table when a reader needs the file dialect.
            const routing =
              nativeRouting.get(endpoint) ?? getResponsesApiRouting(appConfig, endpoint);
            nativeRouting.set(endpoint, routing);
            return resolveEffectiveUseResponsesApi({ endpoint, model, value, routing });
          },
        },
        includeReasoningHistory,
        recursion_limit: agent.recursion_limit,
        subagents: resolveSubagents(agent.subagents, capabilities),
        memory_scope: agent.memory_scope,
        memoryToolsRegistered:
          params.memoryAvailable === true && agent.tools?.includes(Tools.memory),
        ...availability,
        ...choices,
        codeFlags,
        statefulCodeEnvironment: flags.statefulCodeEnvironment,
        codeSessionKey: availability.codeExecutionContext?.codeSessionKey,
        skillAuthoringAvailable:
          history?.skillAuthoringAvailable ??
          params.computeSkillAuthoringAvailable?.(agent, params.computeAccessibleSkillIds?.(agent)),
        configId: getLazySubagentConfigId(agent),
      },
      agent,
      {
        toolsAvailable: capabilities?.includes(AgentCapabilities.tools),
        skillPrimes: history?.alwaysApplySkillPrimes,
        rawMcpServerNames: history?.historicalMcpServerNames,
      },
    );
  }
  const metadataById = new Map<string, ReturnType<typeof project>>();
  function getMetadata(agent: Agent) {
    let metadata = metadataById.get(agent.id);
    if (!metadata) {
      metadata = project(agent);
      metadataById.set(agent.id, metadata);
    }
    return metadata;
  }
  let expanded = 0;
  function countDescriptor() {
    if (++expanded > MAX_SUBAGENT_RUN_CONFIGS) {
      throw new Error(
        `Subagent run configuration exceeds the maximum of ${MAX_SUBAGENT_RUN_CONFIGS} expanded entries.`,
      );
    }
  }
  async function initializePinned(
    member: {
      id: string;
      configId: string;
      codeFlags: SubagentCodeFlags;
      codeWorkspaceUnavailable?: CodeWorkspaceSelectionErrorReason;
    },
    selected: DiscoverConnectedAgentsParams,
    context: SubagentCodeCallContext,
  ) {
    const agent = await readViewableAgent(member.id, selected, directDeps);
    if (!agent || getLazySubagentConfigId(agent) !== member.configId) {
      throw new Error(`Subagent ${member.id} is no longer available for this run.`);
    }
    const placement = await deps.codeRouting?.place({
      agent,
      flags: member.codeFlags,
      context,
      unavailableReason: member.codeWorkspaceUnavailable,
    });
    selected.signal?.throwIfAborted();
    const placed = placement?.agent ?? agent;
    const initialize = async () => {
      const config = await initializeLoadedAgent(placed, selected, deps);
      await detachOnAbort(
        deps.prepareSelectedAgent?.(config) ?? Promise.resolve(),
        selected.signal,
      );
      selected.signal?.throwIfAborted();
      if (placement) deps.onAgentInitialized?.(placed.id, placed, config, { context, placement });
      return { agent: placed, config: config as GraphSubagentHostConfig };
    };
    return placement && deps.codeRouting
      ? deps.codeRouting.settle(placement, initialize())
      : initialize();
  }

  async function descriptors(host: Pick<Agent, 'id' | 'subagents'>, ancestors: Set<string>) {
    const tree = {
      lazySubagentConfigs: [] as LazySubagentAgent[],
      subagentAgentConfigs: [] as GraphSubagentHostConfig[],
    };
    const subagents = resolveSubagents(host.subagents, capabilities);
    if (!subagents?.enabled) return tree;
    if (subagents.allowSelf !== false) countDescriptor();
    const path = new Set([...ancestors, host.id]);
    const ids = [...new Set(subagents.agent_ids ?? [])].filter(
      (id) => id && !path.has(id) && !params.skippedAgentIds?.has(id),
    );
    if (!ids.length) return tree;
    if (ancestors.size >= MAX_SUBAGENT_DEPTH) {
      throw new Error(`Subagent graph exceeds the maximum depth of ${MAX_SUBAGENT_DEPTH}.`);
    }
    if (!reserve(ids)) {
      throw new Error(
        `Subagent graph exceeds the maximum of ${MAX_SUBAGENT_GRAPH_NODES} unique agents.`,
      );
    }
    // Each handoff config is already authorized and initialized in this request.
    const candidates = await Promise.all(
      ids.map(async (id) => {
        const existing = configById.get(id);
        return existing ? { existing } : { agent: await snapshot(id) };
      }),
    );
    for (const { agent, existing } of candidates) {
      if (existing) {
        countDescriptor();
        await descriptors(existing, path);
        tree.subagentAgentConfigs.push(existing);
        continue;
      }
      if (!agent) continue;
      countDescriptor();
      const metadata = await getMetadata(agent);
      deps.checkDescriptorContent?.({ name: metadata.name, description: metadata.description });
      const nested = await descriptors(agent, path);
      const teams: Array<{
        definition: AgentSubagentGraph;
        members: Awaited<ReturnType<typeof project>>[];
      }> = [];
      for (const definition of metadata.subagents?.graphs ?? []) {
        const memberIds = [...new Set(definition.agent_ids)];
        if (!reserve(memberIds)) continue;
        const members = await Promise.all(memberIds.map(snapshot));
        if (members.some((m) => m == null)) continue;
        teams.push({
          definition,
          members: await Promise.all(members.filter((m) => m != null).map(getMetadata)),
        });
      }
      tree.lazySubagentConfigs.push(
        copyToolApprovalAdmissionMetadata(
          {
            ...metadata,
            ...nested,
            subagentGraphMemberMetadata: teams.flatMap((team) => team.members),
            settle: deps.codeRouting
              ? (context, resolveInputs) =>
                  deps.codeRouting!.settleExecution(context, resolveInputs)
              : undefined,
            ...guardRoutableSubagent({
              description: metadata.description ?? undefined,
              codeWorkspaceUnavailable: metadata.codeWorkspaceUnavailable,
              subagentHostArgs: metadata.subagentHostArgs,
              resolve: async (sdkContext: SubagentResolveContext) => {
                const signal = params.signal
                  ? AbortSignal.any([sdkContext.signal, params.signal])
                  : sdkContext.signal;
                const context = { ...sdkContext, signal };
                signal.throwIfAborted();
                const selected = {
                  ...params,
                  signal,
                  loadTools: deps.loadToolsForSignal?.(signal) ?? params.loadTools,
                };
                const child = await initializePinned(metadata, selected, context);
                const config = Object.assign(child.config, nested);
                config.subagentGraphConfigs = [];
                const loaded = new Map([[config.id, child]]);
                for (const { definition, members } of teams) {
                  const memberConfigs = [];
                  for (const member of members) {
                    let entry = loaded.get(member.id);
                    if (!entry) {
                      entry = await initializePinned(member, selected, {
                        signal,
                        parentRunId: context.executionId,
                        executionId: `${context.executionId}:graph:${member.id}`,
                      });
                      loaded.set(member.id, entry);
                    }
                    memberConfigs.push(entry.config);
                  }
                  config.subagentGraphConfigs.push({ definition, memberConfigs });
                }
                signal.throwIfAborted();
                for (const entry of loaded.values()) {
                  mergeAuth(entry.config);
                  if (!deps.codeRouting)
                    deps.onAgentInitialized?.(entry.config.id, entry.agent, entry.config);
                }
                return config;
              },
            }),
          } satisfies LazySubagentAgent,
          metadata,
        ),
      );
    }
    return tree;
  }
  if (deps.codeRouting) {
    const stateful = runtime.appConfig?.endpoints?.agents?.statefulCodeSessions;
    const inheritance = await resolveSubagentCodeWorkspaceInheritance({
      selections: resolveCodeExecutionWorkspaceSelections({
        conversation: runtime.resolvedConversation,
        request: params.requestBody,
      }),
      roots: params.rootConfigs,
      capabilities,
      loadSubagent: snapshot,
      environments: stateful?.environments,
      allowEnvironmentSelection: stateful?.allowEnvironmentSelection,
      codeExecutionAvailable:
        params.codeEnvAvailable === true && params.statefulSessionsAvailable === true,
    });
    runtime.codeWorkspaceInheritance = inheritance;
    if (params.runtime) params.publishWorkspaceInheritance?.(inheritance);
    else params.req.codeWorkspaceInheritance = inheritance;
    params.signal?.throwIfAborted();
  }
  for (const config of params.rootConfigs) {
    const tree = await descriptors(config, new Set());
    if (tree.lazySubagentConfigs.length) userMCPAuthMap ??= {};
    Object.assign(config, tree);
  }
  for (const config of params.rootConfigs) {
    const resolvedGraphs: NonNullable<GraphSubagentHostConfig['subagentGraphConfigs']> = [];
    for (const definition of resolveSubagents(config.subagents, capabilities)?.graphs ?? []) {
      const ids = [...new Set(definition.agent_ids)];
      const memberConfigs = await loadMembers(ids);
      if (memberConfigs?.length !== ids.length) {
        logger.warn('[resolveSubagentGraphs] Skipping incomplete graph subagent', {
          parentAgentId: config.id,
          graphType: definition.type,
          expectedMemberCount: ids.length,
          resolvedMemberCount: memberConfigs?.length ?? 0,
        });
        continue;
      }
      resolvedGraphs.push({ definition, memberConfigs });
    }
    config.subagentGraphConfigs = resolvedGraphs;
  }
  return userMCPAuthMap;
}

/**
 * Discovers and initializes all agents reachable from `primaryConfig.edges`
 * via BFS. This is the shared graph-topology discovery logic that enables
 * multi-agent handoffs (A -> B -> C) in both the primary chat flow and the
 * OpenAI-compatible / Responses API controllers.
 *
 * Skips agents the caller cannot load (missing from DB or lacking VIEW
 * permission) and filters out orphaned edges so `createRun` never sees an
 * edge pointing at a missing node — which would otherwise trigger a
 * `Found edge ending at unknown node` validation error from StateGraph.
 */
export async function discoverConnectedAgents(
  params: DiscoverConnectedAgentsParams,
  deps: DiscoverConnectedAgentsDeps,
): Promise<DiscoverConnectedAgentsResult> {
  const { primaryConfig, agent_ids } = params;
  const { onAgentSkipped } = deps;

  const agentConfigs = new Map<string, InitializedAgent>();
  const skippedAgentIds = new Set<string>();
  // Shallow-clone so the sub-agent merges below don't silently mutate
  // `primaryConfig.userMCPAuthMap` on the caller's object.
  let userMCPAuthMap: Record<string, Record<string, string>> | undefined =
    primaryConfig.userMCPAuthMap ? { ...primaryConfig.userMCPAuthMap } : undefined;

  const markSkipped = (agentId: string): void => {
    skippedAgentIds.add(agentId);
    onAgentSkipped?.(agentId);
  };

  const loadAgent = (agentId: string): ReturnType<typeof initializeReferencedAgent> =>
    initializeReferencedAgent(agentId, params, {
      ...deps,
      onAgentSkipped: markSkipped,
    });

  /** Side effects are applied in discovery order so merges stay deterministic. */
  const applyLoaded = (
    agentId: string,
    loaded: Awaited<ReturnType<typeof initializeReferencedAgent>>,
  ): Agent | null => {
    if (!loaded) {
      return null;
    }
    const { agent, config } = loaded;

    if (userMCPAuthMap != null) {
      Object.assign(userMCPAuthMap, config.userMCPAuthMap ?? {});
    } else if (config.userMCPAuthMap) {
      // Clone so subsequent sub-agent merges don't mutate the first
      // sub-agent's own `config.userMCPAuthMap` in place — symmetric with
      // the shallow clone applied to the primary's map above.
      userMCPAuthMap = { ...config.userMCPAuthMap };
    }

    agentConfigs.set(agentId, config);
    return agent;
  };

  const processAgent = async (agentId: string): Promise<Agent | null> =>
    applyLoaded(agentId, await loadAgent(agentId));

  const checkAgentInit = (agentId: string): boolean =>
    agentId === primaryConfig.id || agentConfigs.has(agentId);

  const { edgeMap, agentsToProcess, collectEdges } = createEdgeCollector(
    checkAgentInit,
    skippedAgentIds,
  );

  collectEdges(primaryConfig.edges);

  const loadDiscovered = createConcurrencyLimiter(
    getLookupConcurrency(getRuntime(params).appConfig, 'connectedAgentLoads'),
  );
  while (agentsToProcess.size > 0) {
    /** One BFS level: agents already queued are independent, so load them together
     *  and fold results back in queue order. Edges they expose form the next level. */
    const level = [...agentsToProcess];
    agentsToProcess.clear();
    /** Outcomes never reject; a fatal error also rejects `fatal`, so it surfaces as soon
     *  as it happens instead of after earlier, slower siblings finish. */
    let rejectFatal: (error: unknown) => void = () => undefined;
    const fatal = new Promise<never>((_, reject) => {
      rejectFatal = reject;
    });
    fatal.catch(() => undefined);
    const outcomes = level.map((agentId) =>
      loadDiscovered(async () => {
        try {
          return { loaded: await loadAgent(agentId) };
        } catch (error) {
          if (isFatalAgentInitializationError(error, { signal: params.signal })) {
            rejectFatal(error);
          }
          return { error };
        }
      }),
    );
    /** Stage every loaded config before collecting edges, so a sibling referenced by
     *  another member of the level is not queued a second time. */
    const loadedAgents: Array<Agent | null> = [];
    for (let index = 0; index < level.length; index++) {
      const agentId = level[index];
      const outcome = await Promise.race([outcomes[index], fatal]);
      if ('error' in outcome) {
        if (isFatalAgentInitializationError(outcome.error, { signal: params.signal })) {
          throw outcome.error;
        }
        logger.error(`[discoverConnectedAgents] Error processing agent ${agentId}:`, outcome.error);
        markSkipped(agentId);
        continue;
      }
      loadedAgents.push(applyLoaded(agentId, outcome.loaded));
    }
    for (const agent of loadedAgents) {
      if (agent?.edges?.length) {
        collectEdges(agent.edges);
      }
    }
  }

  /** @deprecated Agent Chain — sequential direct-edge fallback */
  if (agent_ids?.length) {
    for (const agentId of agent_ids) {
      if (checkAgentInit(agentId)) {
        continue;
      }
      try {
        await processAgent(agentId);
      } catch (err) {
        if (isFatalAgentInitializationError(err, { signal: params.signal })) {
          throw err;
        }
        logger.error(`[discoverConnectedAgents] Error processing chain agent ${agentId}:`, err);
        markSkipped(agentId);
      }
    }
    /**
     * `createSequentialChainEdges` is typed against `@librechat/agents`'s
     * `GraphEdge` (which uses `BaseMessage` from `@langchain/core`) whereas
     * `collectEdges` uses the `librechat-data-provider` variant (structural
     * `BaseMessage`). The produced chain edges are structurally identical and
     * only carry `edgeType`, `from`, `to`, `prompt`, `excludeResults` —
     * interchangeable for edge collection purposes.
     */
    const chain = await createSequentialChainEdges([primaryConfig.id].concat(agent_ids), '{convo}');
    collectEdges(chain as unknown as GraphEdge[]);
  }

  const preFilterEdges = Array.from(edgeMap.values());
  const { reachable, edges } = resolveReachableGraph(
    [primaryConfig.id],
    agentConfigs.keys(),
    preFilterEdges,
    skippedAgentIds,
  );

  for (const agentId of [...agentConfigs.keys()]) {
    if (!reachable.has(agentId)) {
      agentConfigs.delete(agentId);
    }
  }

  return {
    agentConfigs,
    edges,
    skippedAgentIds,
    userMCPAuthMap,
  };
}
