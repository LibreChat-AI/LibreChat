import { logger } from '@librechat/data-schemas';
import {
  Tools,
  ResourceType,
  PermissionBits,
  EModelEndpoint,
  resolveSubagents,
  AgentCapabilities,
  MAX_SUBAGENT_DEPTH,
  hasSubagentCapability,
  MAX_SUBAGENT_GRAPH_NODES,
  MAX_SUBAGENT_RUN_CONFIGS,
} from 'librechat-data-provider';
import type {
  Agent,
  AgentSubagentsConfig,
  CodeWorkspaceSelectionErrorReason,
} from 'librechat-data-provider';
import type { SubagentResolveContext } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import type {
  ProvisionFiles,
  WorkspaceAttachmentToolContext,
  createWorkspaceAttachmentPrimer,
} from '~/code/attachments';
import type {
  SubagentCodeFlags,
  SubagentCodeRouting,
  SubagentCodeCallContext,
} from '~/code/targets';
import type { InitializeAgentParams, InitializedAgent } from '~/agents/initialize';
import type { CreateLazyAgentHistoryResolverParams } from '~/agents/lazyHistory';
import type { validateAgentModel as validateModel } from '~/agents/validation';
import type { SubagentThreadTaskStore } from '~/agents/subagentThreads';
import type { CodeCapabilityConfigLoader } from '~/code/capabilities';
import type { GraphSubagentHostConfig } from '~/agents/discovery';
import type { LazySubagentAgent } from '~/agents/run';
import type { TurnUsage } from '~/insights/record';
import type { TurnScope } from '~/agents/scope';
import {
  createViewableSubagentLoader,
  createGraphMemberInitializer,
  createRoutedGraphMemberLoader,
  getLazySubagentConfigId,
  resolveSubagentCodeAvailability,
} from '~/agents/lazySubagents';
import {
  resolveAgentCodeFlags,
  withRequestCodeInputs,
  resolveAgentCodeExecution,
} from '~/code/agent';
import { canAuthorSkillFiles, resolveAgentScopedSkillIds } from '~/agents/skills';
import { resolveSubagentCodeWorkspaceInheritance } from '~/code/inheritance';
import { resolveCodeExecutionWorkspaceSelections } from '~/agents/execution';
import { copyToolApprovalAdmissionMetadata } from '~/agents/hitl/admission';
import { resolveCodeExecutionWorkspaceContext } from '~/code/capabilities';
import { buildSubagentThreadTaskConfig } from '~/agents/subagentThreads';
import { scheduleExecution } from '~/schedules/authorization/subject';
import { createLazyAgentHistoryResolver } from '~/agents/lazyHistory';
import { getAuthorizedRunFileSnapshot } from '~/agents/files/session';
import { isFatalAgentInitializationError } from '~/agents/errors';
import { createConcurrencyLimiter } from '~/utils/promise';
import { guardRoutableSubagent } from '~/code/targets';
import { getMCPRequestContext } from '~/mcp/request';
import { checkMCPLoad } from '~/agents/remote/mcp';
import { getProviderConfig } from '~/endpoints';

/** How many subagent reads or initializations one run starts at a time. */
const SUBAGENT_GRAPH_LOAD_CONCURRENCY = 4;

type SubagentTasks = ReturnType<typeof buildSubagentThreadTaskConfig>;

/** A subagent call's context; a graph member initialized outside a call has only a signal. */
type SubagentCall = SubagentCodeCallContext & { signal: AbortSignal };

/** An agent whose explicit subagents are expanded: a loaded config or a child's metadata. */
type SubagentHost = { id: string; subagents?: AgentSubagentsConfig | null };

/** An explicit child: an agent this run already initialized, or a lazy descriptor. */
type SubagentDescriptor = GraphSubagentHostConfig | LazySubagentAgent;

interface LazySubagentInputs {
  agentId: string;
  configId: string;
  context: SubagentCall;
  lazyChildren: LazySubagentAgent[];
  codeFlags?: SubagentCodeFlags;
  codeWorkspaceUnavailable?: CodeWorkspaceSelectionErrorReason;
}

interface LoadedSubagentInputs extends LazySubagentInputs {
  agent: Agent | null;
  viewAccessChecked?: boolean;
}

function isLazyDescriptor(child: SubagentDescriptor): child is LazySubagentAgent {
  return 'configId' in child && Boolean(child.configId);
}

function isEagerDescriptor(child: SubagentDescriptor): child is GraphSubagentHostConfig {
  return !isLazyDescriptor(child);
}

type SharedAgentParams = Pick<
  InitializeAgentParams,
  | 'requestFiles'
  | 'conversationId'
  | 'parentMessageId'
  | 'endpointOption'
  | 'allowedProviders'
  | 'codeEnvAvailable'
  | 'fileSearchAvailable'
  | 'resolveLinkedInstructions'
  | 'recordLinkedPromptUsage'
  | 'toolIntentsAvailable'
  | 'statefulSessionsAvailable'
  | 'allowedStatefulCodeEnvironments'
  | 'skillStates'
  | 'defaultActiveOnShare'
>;

type SkillParams = Pick<
  CreateLazyAgentHistoryResolverParams,
  | 'accessibleSkillIds'
  | 'editableSkillIds'
  | 'skillsCapabilityEnabled'
  | 'ephemeralSkillsToggle'
  | 'deferredToolsAvailable'
  | 'programmaticToolsAvailable'
  | 'listSkillsByAccess'
  | 'listAlwaysApplySkills'
>;

/** What a web chat run has worked out before its subagents are set up. */
export interface SubagentRun<TToolContext extends WorkspaceAttachmentToolContext>
  extends SharedAgentParams,
    SkillParams {
  req: TurnScope;
  signal: AbortSignal;
  appConfig: AppConfig;
  enabledCapabilities: ReadonlySet<string>;
  runtimeRequestBody: InitializeAgentParams['requestBody'];
  requestConversation?: { subagentThread?: { depth?: number } | null } | null;
  admittedConversation?: Parameters<
    typeof resolveCodeExecutionWorkspaceSelections
  >[0]['conversation'];
  runContext?: NonNullable<Parameters<typeof buildSubagentThreadTaskConfig>[2]>['runContext'];
  memoryAvailable: boolean;
  backgroundToolsAvailable: boolean;
  skillCreateAllowed: boolean;
  completionWakeupsEnabled?: boolean;
  primaryConfig: GraphSubagentHostConfig;
  agentConfigs: Map<string, GraphSubagentHostConfig>;
  /** Agents the handoff discovery already failed to load; they are not tried again. */
  discoveredSkippedIds?: Iterable<string>;
  agentToolContexts: Map<string, TToolContext>;
  endpointTokenConfigByAgentId: Map<string, InitializedAgent['endpointTokenConfig']>;
  userMCPAuthMap: Record<string, Record<string, string>>;
  toolExecuteOptions: { subagentTasks?: SubagentTasks; turnUsage?: TurnUsage };
  subagentCodeRouting: SubagentCodeRouting<TToolContext>;
  primeAttachments: ReturnType<typeof createWorkspaceAttachmentPrimer>;
}

/** The app functions subagent setup calls. Setup binds the first three to the run. */
export interface SubagentDeps<TToolContext extends WorkspaceAttachmentToolContext> {
  /** `initializeAgent` with the request and the app's database methods. */
  initializeAgent: (params: Omit<InitializeAgentParams, 'req'>) => Promise<InitializedAgent>;
  /** `validateAgentModel` with the run's config and violation reporter. */
  validateAgentModel: (agent: Agent) => ReturnType<typeof validateModel>;
  /** The run's tool loader for a subagent, which defers its tools. */
  loadTools: (signal: AbortSignal) => InitializeAgentParams['loadTools'];
  loadAgentCopy: (query: { id: string }) => Promise<Agent | null>;
  checkPermission: (params: {
    userId: string;
    role?: string;
    resourceType: ResourceType;
    resourceId: Agent['_id'];
    requiredPermission: PermissionBits;
  }) => Promise<boolean>;
  getAppConfig: CodeCapabilityConfigLoader;
  getAccessibleMcpServerNames: CreateLazyAgentHistoryResolverParams['getAccessibleMcpServerNames'];
  buildAgentToolContext: (input: { agent: Agent; config: InitializedAgent }) => TToolContext;
  createProvisionFilesCallback: (input: {
    req: TurnScope;
    agentToolContexts: Map<string, TToolContext>;
  }) => ProvisionFiles;
  threadStore: SubagentThreadTaskStore;
}

/**
 * Sets up a web chat run's subagents. Explicit children become inert, VIEW-checked
 * descriptors; a child's model, tools, MCP servers, files and skills are initialized only
 * when the SDK selects it, which can be after this returns. Saved agent teams are
 * resolved now. Writes the subagent fields of `primaryConfig` and `agentConfigs`, and
 * `req.codeWorkspaceInheritance`.
 */
export async function prepareSubagents<TToolContext extends WorkspaceAttachmentToolContext>(
  run: SubagentRun<TToolContext>,
  deps: SubagentDeps<TToolContext>,
): Promise<{ subagentTasks?: SubagentTasks }> {
  const {
    req,
    signal,
    appConfig,
    enabledCapabilities,
    runtimeRequestBody,
    requestConversation,
    admittedConversation,
    runContext,
    requestFiles,
    conversationId,
    parentMessageId,
    endpointOption,
    allowedProviders,
    codeEnvAvailable,
    fileSearchAvailable,
    resolveLinkedInstructions,
    recordLinkedPromptUsage,
    backgroundToolsAvailable,
    toolIntentsAvailable,
    statefulSessionsAvailable,
    allowedStatefulCodeEnvironments,
    memoryAvailable,
    skillStates,
    defaultActiveOnShare,
    accessibleSkillIds,
    editableSkillIds,
    skillCreateAllowed,
    skillsCapabilityEnabled,
    ephemeralSkillsToggle,
    deferredToolsAvailable,
    programmaticToolsAvailable,
    completionWakeupsEnabled,
    primaryConfig,
    agentConfigs,
    discoveredSkippedIds,
    agentToolContexts,
    endpointTokenConfigByAgentId,
    userMCPAuthMap,
    toolExecuteOptions,
    subagentCodeRouting,
    primeAttachments,
  } = run;
  const skillDbMethods = {
    listSkillsByAccess: run.listSkillsByAccess,
    listAlwaysApplySkills: run.listAlwaysApplySkills,
  };
  const {
    initializeAgent,
    validateAgentModel,
    loadTools,
    loadAgentCopy,
    checkPermission,
    getAppConfig,
    getAccessibleMcpServerNames,
    buildAgentToolContext,
    createProvisionFilesCallback,
    threadStore: subagentThreadTaskStore,
  } = deps;

  // Subagents run in isolated context windows and are invoked via a dedicated
  // spawn tool, not handoff edges. Explicit children are advertised as inert,
  // VIEW-checked descriptors; model, tool, MCP, file, and skill initialization
  // happens only when the SDK selects one.
  const atSubagentThreadDepthLimit = !subagentThreadTaskStore.canCreateChildThread(
    requestConversation?.subagentThread?.depth ?? 0,
  );
  const subagentsCapabilityEnabled = hasSubagentCapability([...enabledCapabilities]);
  const subagentsAvailableForRun = subagentsCapabilityEnabled && !atSubagentThreadDepthLimit;
  /** Track skipped ids locally so repeated failures short-circuit within
   *  the subagent loading loop. Seeded from the discovery helper's skip
   *  list so agents that already failed handoff loading don't get retried. */
  const skippedAgentIds = new Set(discoveredSkippedIds ?? []);

  const lazyMetadataByAgentId = new Map<string, LazyMetadata>();
  const lazyMetadataLoadsByAgentId = new Map<string, Promise<LazyMetadata | null>>();
  const resolveLazyMetadata = createConcurrencyLimiter(SUBAGENT_GRAPH_LOAD_CONCURRENCY);
  const subagentGraphIds = new Set<string>();
  const expandedSubagentDescriptorState: { configCount: number; rootAgentIds: string[] } = {
    configCount: 0,
    rootAgentIds: [],
  };

  const assertSubagentGraphRoom = (agentId: string): void => {
    if (subagentGraphIds.has(agentId)) {
      return;
    }
    if (subagentGraphIds.size >= MAX_SUBAGENT_GRAPH_NODES) {
      logger.warn('[initializeClient] Subagent graph node limit exceeded', {
        agentId,
        primaryAgentId: primaryConfig.id,
        loadedSubagentCount: subagentGraphIds.size,
        maxSubagentGraphNodes: MAX_SUBAGENT_GRAPH_NODES,
      });
      throw new Error(
        `Subagent graph exceeds the maximum of ${MAX_SUBAGENT_GRAPH_NODES} unique agents.`,
      );
    }
  };

  const countExpandedSubagentDescriptor = (agentId: string): void => {
    expandedSubagentDescriptorState.configCount += 1;
    if (expandedSubagentDescriptorState.configCount <= MAX_SUBAGENT_RUN_CONFIGS) {
      return;
    }
    logger.warn('[initializeClient] Subagent run configuration limit exceeded', {
      agentId,
      expandedConfigCount: expandedSubagentDescriptorState.configCount,
      maxSubagentRunConfigs: MAX_SUBAGENT_RUN_CONFIGS,
      rootAgentIds: expandedSubagentDescriptorState.rootAgentIds,
    });
    throw new Error(
      `Subagent run configuration exceeds the maximum of ${MAX_SUBAGENT_RUN_CONFIGS} expanded entries.`,
    );
  };

  const userId = req.user?.id;
  const userRole = req.user?.role;

  const throwIfAborted = (abortSignal?: AbortSignal): void => {
    if (!abortSignal?.aborted) return;
    throw abortSignal.reason instanceof Error
      ? abortSignal.reason
      : new Error('Subagent resolution was aborted.');
  };

  const waitForAbort = <T>(promise: Promise<T>, abortSignal?: AbortSignal): Promise<T> => {
    throwIfAborted(abortSignal);
    if (!abortSignal) return promise;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(
          abortSignal.reason instanceof Error
            ? abortSignal.reason
            : new Error('Subagent resolution was aborted.'),
        );
      };
      abortSignal.addEventListener('abort', onAbort, { once: true });
      if (abortSignal.aborted) {
        onAbort();
      }
      promise.then(resolve, reject).finally(() => {
        abortSignal.removeEventListener('abort', onAbort);
      });
    });
  };

  const hasSubagentViewAccess = async (
    agent: Agent,
    agentId: string,
    abortSignal?: AbortSignal,
  ): Promise<boolean> => {
    throwIfAborted(abortSignal);
    if (!userId) return false;
    const hasAccess = await waitForAbort(
      checkPermission({
        userId,
        role: userRole,
        resourceType: ResourceType.AGENT,
        resourceId: agent._id,
        requiredPermission: PermissionBits.VIEW,
      }),
      abortSignal,
    );
    throwIfAborted(abortSignal);
    if (!hasAccess) {
      logger.warn(
        `[processAgent] User ${userId} lacks VIEW access to subagent ${agentId}, skipping`,
      );
    }
    return hasAccess;
  };

  const getIncludeReasoningHistory = (agent: Agent): boolean | undefined => {
    if (!agent.provider) return undefined;
    try {
      return getProviderConfig({ provider: agent.provider, appConfig }).customEndpointConfig
        ?.customParams?.includeReasoningHistory;
    } catch {
      return undefined;
    }
  };

  const getExplicitSubagentIds = (agent: SubagentHost): string[] =>
    Array.from(
      new Set(
        Array.isArray(agent.subagents?.agent_ids)
          ? agent.subagents.agent_ids.filter(
              (id): id is string => typeof id === 'string' && id !== '' && id !== agent.id,
            )
          : [],
      ),
    );

  const lazyHistoryResolver = createLazyAgentHistoryResolver({
    accessibleSkillIds,
    editableSkillIds,
    skillsCapabilityEnabled,
    ephemeralSkillsToggle,
    userId,
    userRole,
    skillStates,
    defaultActiveOnShare,
    maxCatalogSkills: appConfig?.endpoints?.[EModelEndpoint.agents]?.skills?.maxCatalogSkills,
    listSkillsByAccess: skillDbMethods.listSkillsByAccess,
    listAlwaysApplySkills: skillDbMethods.listAlwaysApplySkills,
    getAccessibleMcpServerNames,
    configuredMcpServerNames: Object.keys(appConfig?.mcpConfig ?? {}),
    canAuthorSkillFiles: ({ agent, scopedEditableSkillIds }) =>
      canAuthorSkillFiles({
        agent,
        scopedEditableSkillIds,
        skillCreateAllowed,
        skillsCapabilityEnabled,
        ephemeralSkillsToggle,
      }),
    deferredToolsAvailable,
    programmaticToolsAvailable,
    backgroundToolsAvailable,
  });

  /** Inputs the shared per-agent code rule reads for a subagent in this request. */
  const getSubagentCodeParams = (agent: Agent) =>
    withRequestCodeInputs({
      req,
      agent,
      requestBody: runtimeRequestBody,
      codeExecutionAvailable: codeEnvAvailable === true,
      statefulSessionsAvailable: statefulSessionsAvailable === true,
      allowedStatefulCodeEnvironments,
      conversationId,
    });

  /** The code flags a lazy subagent runs with in this request. */
  const getSubagentCodeFlags = (agent: Agent) => {
    const flags = resolveAgentCodeFlags(getSubagentCodeParams(agent));
    return {
      lazyCodeEnvAvailable: flags.codeEnvAvailable,
      statefulCodeSessions: flags.statefulSessions,
      statefulCodeEnvironment: flags.statefulCodeEnvironment,
    };
  };

  const toLazySubagentMetadata = async (agent: Agent) => {
    const { lazyCodeEnvAvailable, statefulCodeSessions, statefulCodeEnvironment } =
      getSubagentCodeFlags(agent);
    const codeAvailability = await resolveSubagentCodeAvailability({
      agentId: agent.id,
      codeEnvAvailable: lazyCodeEnvAvailable,
      statefulCodeSessions,
      resolveContext: async () => {
        if (!lazyCodeEnvAvailable) return undefined;
        const params = getSubagentCodeParams(agent);
        return resolveCodeExecutionWorkspaceContext({
          context: resolveAgentCodeExecution(params).context,
          requestedSelections: runtimeRequestBody?.codeWorkspaces,
          persistedSelections: admittedConversation?.codeWorkspaces,
          environments: params.environments,
          getAppConfig,
        });
      },
    });
    const { codeExecutionContext } = codeAvailability;
    const [
      {
        alwaysApplySkillPrimes,
        historicalToolNames,
        historicalMcpServerNames,
        skillAuthoringAvailable,
      },
      { subagentHostArgs, codeExecutionChoices },
    ] = await Promise.all([
      lazyHistoryResolver.resolve({
        agent,
        codeExecutionAvailable: lazyCodeEnvAvailable,
        memoryAvailable,
      }),
      waitForAbort(
        subagentCodeRouting.describe(
          agent,
          { statefulCodeSessions, statefulCodeEnvironment },
          signal,
        ),
        signal,
      ),
    ]);
    return copyToolApprovalAdmissionMetadata(
      {
        id: agent.id,
        author: agent.author,
        learningAclId: agent._id,
        name: agent.name,
        description: agent.description,
        provider: agent.provider,
        model: agent.model,
        model_parameters: { model: agent.model_parameters?.model },
        recursion_limit: agent.recursion_limit,
        memory_scope: agent.memory_scope,
        memoryToolsRegistered:
          memoryAvailable === true && agent.tools?.includes(Tools.memory) === true,
        subagents: resolveSubagents(agent.subagents, [...enabledCapabilities]),
        configId: getLazySubagentConfigId(agent),
        ...codeAvailability,
        statefulCodeEnvironment,
        codeSessionKey: codeExecutionContext?.codeSessionKey,
        subagentHostArgs,
        codeExecutionChoices,
        subagentCodeFlags: { statefulCodeSessions, statefulCodeEnvironment },
        includeReasoningHistory: getIncludeReasoningHistory(agent),
        alwaysApplySkillPrimes,
        historicalToolNames,
        historicalMcpServerNames,
        skillAuthoringAvailable: skillAuthoringAvailable === true,
      },
      agent,
      {
        skillPrimes: alwaysApplySkillPrimes,
        rawMcpServerNames: historicalMcpServerNames,
        toolsAvailable: enabledCapabilities.has(AgentCapabilities.tools),
      },
    );
  };

  type LazyMetadata = Awaited<ReturnType<typeof toLazySubagentMetadata>>;

  const loadViewableSubagent = createViewableSubagentLoader({
    getAgent: (agentId) => loadAgentCopy({ id: agentId }),
    canView: (agent, agentId) => hasSubagentViewAccess(agent, agentId),
  });

  const loadSubagentMetadata = async (agentId: string): Promise<LazyMetadata | null> => {
    if (skippedAgentIds.has(agentId)) return null;
    const cached = lazyMetadataByAgentId.get(agentId);
    if (cached) return cached;
    let loading = lazyMetadataLoadsByAgentId.get(agentId);
    if (!loading) {
      loading = resolveLazyMetadata(async () => {
        const agent = await loadViewableSubagent(agentId);
        if (!agent) {
          skippedAgentIds.add(agentId);
          return null;
        }
        const metadata = await toLazySubagentMetadata(agent);
        lazyMetadataByAgentId.set(agentId, metadata);
        return metadata;
      });
      lazyMetadataLoadsByAgentId.set(agentId, loading);
    }
    try {
      return await loading;
    } catch (error) {
      if (isFatalAgentInitializationError(error, { signal })) {
        throw error;
      }
      logger.error(`[initializeClient] Error loading subagent metadata ${agentId}:`, error);
      skippedAgentIds.add(agentId);
      return null;
    } finally {
      if (lazyMetadataLoadsByAgentId.get(agentId) === loading) {
        lazyMetadataLoadsByAgentId.delete(agentId);
      }
    }
  };

  const loadGraphMemberCapabilityMetadata = async (
    agent: LazyMetadata,
  ): Promise<LazyMetadata[]> => {
    if (!agent.subagents?.enabled) return [];
    const memberIds = Array.from(
      new Set((agent.subagents.graphs ?? []).flatMap((graph) => graph.agent_ids ?? [])),
    ).filter(
      (memberId) =>
        memberId !== agent.id && memberId !== primaryConfig.id && !agentConfigs.has(memberId),
    );
    const stagedMemberIds = memberIds.filter((memberId) => !subagentGraphIds.has(memberId));
    if (subagentGraphIds.size + stagedMemberIds.length > MAX_SUBAGENT_GRAPH_NODES) {
      logger.warn('[initializeClient] Subagent graph node limit exceeded', {
        agentId: stagedMemberIds[0],
        primaryAgentId: primaryConfig.id,
        loadedSubagentCount: subagentGraphIds.size,
        stagedSubagentCount: stagedMemberIds.length,
        maxSubagentGraphNodes: MAX_SUBAGENT_GRAPH_NODES,
      });
      throw new Error(
        `Subagent graph exceeds the maximum of ${MAX_SUBAGENT_GRAPH_NODES} unique agents.`,
      );
    }
    for (const memberId of stagedMemberIds) {
      subagentGraphIds.add(memberId);
    }
    const memberMetadata = await Promise.all(memberIds.map(loadSubagentMetadata));
    return memberMetadata.filter((metadata): metadata is LazyMetadata => metadata != null);
  };

  /**
   * Resolves the selected descriptor inside the foreground request. The
   * legacy initializer requires request/response objects for tool and MCP
   * setup, so this intentionally remains request-scoped until AI-1597 gives
   * child execution a durable runtime context.
   */
  const initializeLoadedSubagent = async ({
    agent,
    agentId,
    configId,
    context,
    lazyChildren,
    codeFlags,
    codeWorkspaceUnavailable,
    viewAccessChecked = false,
  }: LoadedSubagentInputs): Promise<GraphSubagentHostConfig> => {
    throwIfAborted(context.signal);
    if (!agent || getLazySubagentConfigId(agent) !== configId) {
      throw new Error(`Subagent ${agentId} changed before it could be initialized.`);
    }
    if (!viewAccessChecked && !(await hasSubagentViewAccess(agent, agentId, context.signal))) {
      throw new Error(`You no longer have access to subagent ${agentId}.`);
    }
    const validation = await waitForAbort(validateAgentModel(agent), context.signal);
    throwIfAborted(context.signal);
    if (!validation.isValid) {
      throw new Error(validation.error?.message ?? `Subagent ${agentId} failed model validation.`);
    }
    const placement = await waitForAbort(
      subagentCodeRouting.place({
        agent,
        flags: codeFlags ?? {},
        context,
        unavailableReason: codeWorkspaceUnavailable,
      }),
      context.signal,
    );
    throwIfAborted(context.signal);
    const routedAgent = placement.agent;
    const scopedSkillIds = resolveAgentScopedSkillIds({
      agent,
      accessibleSkillIds,
      skillsCapabilityEnabled,
      ephemeralSkillsToggle,
    });
    const scopedEditableSkillIds = resolveAgentScopedSkillIds({
      agent,
      accessibleSkillIds: editableSkillIds,
      skillsCapabilityEnabled,
      ephemeralSkillsToggle,
    });
    const config: GraphSubagentHostConfig = await waitForAbort(
      subagentCodeRouting.settle(
        placement,
        initializeAgent({
          agent: routedAgent,
          loadTools: loadTools(context.signal),
          requestFiles,
          authorizedRunFiles: getAuthorizedRunFileSnapshot({
            policy: appConfig.endpoints?.agents?.fileSharing,
            capabilities: [...enabledCapabilities],
            agent: primaryConfig,
            files: primaryConfig.currentRequestAttachments,
          }),
          conversationId,
          parentMessageId,
          requestBody: runtimeRequestBody,
          endpointOption: { ...endpointOption, endpoint: EModelEndpoint.agents },
          allowedProviders,
          accessibleSkillIds: scopedSkillIds,
          skillAuthoringAvailable: canAuthorSkillFiles({
            agent,
            scopedEditableSkillIds,
            skillCreateAllowed,
            skillsCapabilityEnabled,
            ephemeralSkillsToggle,
          }),
          codeEnvAvailable,
          fileSearchAvailable,
          resolveLinkedInstructions,
          recordLinkedPromptUsage,
          backgroundToolsAvailable,
          toolIntentsAvailable,
          statefulSessionsAvailable,
          allowedStatefulCodeEnvironments,
          memoryAvailable,
          skillStates,
          defaultActiveOnShare,
          signal: context.signal,
        }),
      ),
      context.signal,
    );
    throwIfAborted(context.signal);
    config.lazySubagentConfigs = lazyChildren;
    if (config.userMCPAuthMap) {
      Object.assign(userMCPAuthMap, config.userMCPAuthMap);
    }
    const toolContext = buildAgentToolContext({ agent: routedAgent, config });
    subagentCodeRouting.attach(agentToolContexts, {
      agentId,
      context,
      placement,
      codeExecutionContext: config.codeExecutionContext,
      toolContext,
    });
    endpointTokenConfigByAgentId.set(agentId, config.endpointTokenConfig);
    /** A routed execution keeps its own tool context, so provision against exactly that one. */
    const ownToolContexts = new Map([[agentId, toolContext]]);
    await primeAttachments([config], {
      signal: context.signal,
      toolContexts: ownToolContexts,
      provisionFiles: createProvisionFilesCallback({ req, agentToolContexts: ownToolContexts }),
    });
    // A subagent loaded once the run started is held to the same readiness before it runs.
    checkMCPLoad(req);
    return config;
  };
  const initializeLazySubagent = async ({
    agentId,
    configId,
    context,
    lazyChildren,
    codeFlags,
    codeWorkspaceUnavailable,
  }: LazySubagentInputs): Promise<GraphSubagentHostConfig> => {
    throwIfAborted(context.signal);
    const agent = await waitForAbort(loadAgentCopy({ id: agentId }), context.signal);
    return initializeLoadedSubagent({
      agent,
      agentId,
      configId,
      context,
      lazyChildren,
      codeFlags,
      codeWorkspaceUnavailable,
    });
  };

  const buildLazySubagentDescriptors = async (
    agent: SubagentHost,
    depth = 0,
    ancestors: ReadonlySet<string> = new Set(),
  ): Promise<SubagentDescriptor[]> => {
    if (!subagentsAvailableForRun || !agent.subagents?.enabled) {
      return [];
    }
    if (agent.subagents.allowSelf !== false) {
      countExpandedSubagentDescriptor(agent.id);
    }
    const subagentIds = getExplicitSubagentIds(agent);
    if (subagentIds.length > 0 && depth >= MAX_SUBAGENT_DEPTH) {
      logger.warn('[initializeClient] Subagent graph depth limit exceeded', {
        agentId: agent.id,
        primaryAgentId: primaryConfig.id,
        depth,
        maxSubagentDepth: MAX_SUBAGENT_DEPTH,
      });
      throw new Error(
        `Subagent graph exceeds the maximum depth of ${MAX_SUBAGENT_DEPTH} at agent ${agent.id}.`,
      );
    }
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(agent.id);
    const descriptors = await Promise.all(
      subagentIds.map(async (subagentId): Promise<SubagentDescriptor | null> => {
        if (skippedAgentIds.has(subagentId) || nextAncestors.has(subagentId)) return null;
        const existing =
          subagentId === primaryConfig.id ? primaryConfig : agentConfigs.get(subagentId);
        if (existing) {
          if (subagentId !== primaryConfig.id) {
            assertSubagentGraphRoom(subagentId);
            subagentGraphIds.add(subagentId);
          }
          countExpandedSubagentDescriptor(subagentId);
          /** Every initialized config is expanded independently in `rootSubagentConfigs`.
           *  Descend here only to enforce path-sensitive depth and size limits; mutating the
           *  shared object from this ancestor-specific walk would race its root expansion. */
          await buildLazySubagentDescriptors(existing, depth + 1, nextAncestors);
          return existing;
        }
        const metadata = await loadSubagentMetadata(subagentId);
        if (!metadata) return null;
        if (subagentId !== primaryConfig.id) {
          assertSubagentGraphRoom(subagentId);
          subagentGraphIds.add(subagentId);
        }
        countExpandedSubagentDescriptor(subagentId);
        const childDescriptors = await buildLazySubagentDescriptors(
          metadata,
          depth + 1,
          nextAncestors,
        );
        const lazyChildren = childDescriptors.filter(isLazyDescriptor);
        const eagerChildren = childDescriptors.filter(isEagerDescriptor);
        const subagentGraphMemberMetadata = await loadGraphMemberCapabilityMetadata(metadata);
        return copyToolApprovalAdmissionMetadata(
          {
            id: metadata.id,
            learningAclId: metadata.learningAclId,
            author: metadata.author,
            name: metadata.name,
            description: metadata.description,
            provider: metadata.provider,
            model: metadata.model,
            model_parameters: metadata.model_parameters,
            recursion_limit: metadata.recursion_limit,
            memory_scope: metadata.memory_scope,
            memoryToolsRegistered: metadata.memoryToolsRegistered,
            subagents: metadata.subagents,
            configId: metadata.configId,
            codeEnvAvailable: metadata.codeEnvAvailable,
            statefulCodeSessions: metadata.statefulCodeSessions,
            statefulCodeEnvironment: metadata.statefulCodeEnvironment,
            codeExecutionContext: metadata.codeExecutionContext,
            codeSessionKey: metadata.codeSessionKey,
            subagentHostArgs: metadata.subagentHostArgs,
            codeExecutionChoices: metadata.codeExecutionChoices,
            includeReasoningHistory: metadata.includeReasoningHistory,
            skillAuthoringAvailable: metadata.skillAuthoringAvailable,
            alwaysApplySkillPrimes: metadata.alwaysApplySkillPrimes,
            historicalToolNames: metadata.historicalToolNames,
            historicalMcpServerNames: metadata.historicalMcpServerNames,
            lazySubagentConfigs: lazyChildren,
            subagentAgentConfigs: eagerChildren,
            subagentGraphMemberMetadata,
            settle: <T>(
              context: SubagentResolveContext,
              resolveInputs: () => Promise<T>,
            ): Promise<T> =>
              subagentCodeRouting.settleExecution(context, resolveInputs, {
                onCommit: () => publishSharedConfig(context),
              }),
            ...guardRoutableSubagent({
              description: metadata.description,
              codeWorkspaceUnavailable: metadata.codeWorkspaceUnavailable,
              subagentHostArgs: metadata.subagentHostArgs,
              resolve: async (context: SubagentResolveContext) => {
                const config = await initializeLazySubagent({
                  agentId: metadata.id,
                  configId: metadata.configId,
                  context,
                  lazyChildren,
                  codeFlags: metadata.subagentCodeFlags,
                  codeWorkspaceUnavailable: metadata.codeWorkspaceUnavailable,
                });
                config.subagentAgentConfigs = eagerChildren;
                if (!subagentCodeRouting.isRouted(context.executionId)) {
                  sharedConfigByCall.set(context, config);
                }
                await resolveGraphSubagentsFor(
                  config,
                  context.signal,
                  subagentCodeRouting.routesChildren(context.executionId)
                    ? context.executionId
                    : undefined,
                  true,
                );
                return config;
              },
            }),
          },
          metadata,
        );
      }),
    );
    return descriptors.filter((child): child is SubagentDescriptor => child != null);
  };

  const resolveSubagentTrees = async (rootConfigs: GraphSubagentHostConfig[]): Promise<void> => {
    expandedSubagentDescriptorState.rootAgentIds = rootConfigs
      .filter((config) => config?.id)
      .map((config) => config.id);
    await Promise.all(
      rootConfigs.map(async (config) => {
        if (!config?.id) return;
        const descriptors = await buildLazySubagentDescriptors(config);
        config.lazySubagentConfigs = descriptors.filter(isLazyDescriptor);
        config.subagentAgentConfigs = descriptors.filter(isEagerDescriptor);
      }),
    );
  };

  const rootSubagentConfigs = [primaryConfig, ...agentConfigs.values()];
  const statefulCodeSessionsConfig =
    appConfig?.endpoints?.[EModelEndpoint.agents]?.statefulCodeSessions;
  req.codeWorkspaceInheritance = subagentsAvailableForRun
    ? await resolveSubagentCodeWorkspaceInheritance({
        selections: resolveCodeExecutionWorkspaceSelections({
          conversation: admittedConversation,
          request: runtimeRequestBody,
        }),
        roots: rootSubagentConfigs.filter((config) => config?.id),
        capabilities: [...enabledCapabilities],
        loadSubagent: (agentId) => resolveLazyMetadata(() => loadViewableSubagent(agentId)),
        environments: statefulCodeSessionsConfig?.environments,
        allowEnvironmentSelection: statefulCodeSessionsConfig?.allowEnvironmentSelection,
        codeExecutionAvailable: codeEnvAvailable === true && statefulSessionsAvailable === true,
      })
    : undefined;
  await resolveSubagentTrees(rootSubagentConfigs);

  const graphMemberConfigsById = new Map(
    rootSubagentConfigs.filter((config) => config?.id).map((config) => [config.id, config]),
  );
  /** A lazy call's config joins the shared graph cache only once its route commits. */
  const sharedConfigByCall = new WeakMap<SubagentCall, GraphSubagentHostConfig>();
  const publishSharedConfig = (context: SubagentCall): void => {
    const config = sharedConfigByCall.get(context);
    if (config != null && !graphMemberConfigsById.has(config.id)) {
      graphMemberConfigsById.set(config.id, config);
    }
  };
  const graphMemberLoadsById = new Map<string, Promise<GraphSubagentHostConfig | null>>();
  const initializeGraphMember = createConcurrencyLimiter(SUBAGENT_GRAPH_LOAD_CONCURRENCY);
  /** Members a lazy parent resolves are held to the metadata the run's build recorded. */
  const initializeMember = createGraphMemberInitializer<
    Agent,
    SubagentCodeFlags,
    SubagentCall,
    GraphSubagentHostConfig
  >({
    getPin: (memberId) => lazyMetadataByAgentId.get(memberId),
    getFlags: getSubagentCodeFlags,
    initialize: (inputs) =>
      initializeLoadedSubagent({ ...inputs, lazyChildren: [], viewAccessChecked: true }),
  });
  const loadGraphMemberOnce = async (
    memberId: string,
    pinned: boolean,
  ): Promise<GraphSubagentHostConfig | null> => {
    throwIfAborted(signal);
    const cached = graphMemberConfigsById.get(memberId);
    if (cached) return cached;
    if (skippedAgentIds.has(memberId)) return null;
    assertSubagentGraphRoom(memberId);
    subagentGraphIds.add(memberId);
    const agent = await waitForAbort(loadAgentCopy({ id: memberId }), signal);
    if (!agent || !(await hasSubagentViewAccess(agent, memberId, signal))) {
      skippedAgentIds.add(memberId);
      return null;
    }
    try {
      const config = await initializeMember({ agent, memberId, context: { signal }, pinned });
      graphMemberConfigsById.set(memberId, config);
      return config;
    } catch (error) {
      if (isFatalAgentInitializationError(error, { signal })) {
        throw error;
      }
      logger.error(`[initializeClient] Error initializing graph member ${memberId}:`, error);
      skippedAgentIds.add(memberId);
      return null;
    }
  };
  const loadGraphMember = async (
    memberId: string,
    graphSignal: AbortSignal = signal,
    pinned: boolean,
  ): Promise<GraphSubagentHostConfig | null> => {
    throwIfAborted(graphSignal);
    const cached = graphMemberConfigsById.get(memberId);
    if (cached) return cached;
    let pending = graphMemberLoadsById.get(memberId);
    if (!pending) {
      pending = loadGraphMemberOnce(memberId, pinned);
      graphMemberLoadsById.set(memberId, pending);
      pending.then(
        () => {
          if (graphMemberLoadsById.get(memberId) === pending) {
            graphMemberLoadsById.delete(memberId);
          }
        },
        () => {
          if (graphMemberLoadsById.get(memberId) === pending) {
            graphMemberLoadsById.delete(memberId);
          }
        },
      );
    }
    return waitForAbort(pending, graphSignal);
  };

  const loadRoutedGraphMember = createRoutedGraphMemberLoader({
    getShared: (memberId) => graphMemberConfigsById.get(memberId),
    isSkipped: (memberId) => skippedAgentIds.has(memberId),
    skip: (memberId) => skippedAgentIds.add(memberId),
    getAgent: (memberId, graphSignal) => waitForAbort(loadAgentCopy({ id: memberId }), graphSignal),
    canView: (agent, memberId, graphSignal) => hasSubagentViewAccess(agent, memberId, graphSignal),
    initialize: (input) => initializeMember({ ...input, pinned: true }),
    isFatal: (error, graphSignal) =>
      isFatalAgentInitializationError(error, { signal: graphSignal }),
  });

  async function resolveGraphSubagentsFor(
    config: GraphSubagentHostConfig,
    graphSignal: AbortSignal = signal,
    routedParentRunId?: string,
    pinned = false,
  ): Promise<void> {
    throwIfAborted(graphSignal);
    const definitions =
      subagentsAvailableForRun && config.subagents?.enabled === true
        ? (config.subagents.graphs ?? [])
        : [];
    const resolvedGraphs: NonNullable<GraphSubagentHostConfig['subagentGraphConfigs']> = [];
    for (const definition of definitions) {
      const memberIds = [...new Set(definition.agent_ids ?? [])];
      const unloadedMemberIds = memberIds.filter(
        (memberId) => !graphMemberConfigsById.has(memberId) && !subagentGraphIds.has(memberId),
      );
      if (subagentGraphIds.size + unloadedMemberIds.length > MAX_SUBAGENT_GRAPH_NODES) {
        const overflowIndex = MAX_SUBAGENT_GRAPH_NODES - subagentGraphIds.size;
        logger.warn('[initializeClient] Subagent graph node limit exceeded', {
          agentId: unloadedMemberIds[Math.max(overflowIndex, 0)],
          primaryAgentId: primaryConfig.id,
          loadedSubagentCount: subagentGraphIds.size,
          stagedSubagentCount: unloadedMemberIds.length,
          maxSubagentGraphNodes: MAX_SUBAGENT_GRAPH_NODES,
        });
        continue;
      }
      for (const memberId of unloadedMemberIds) {
        subagentGraphIds.add(memberId);
      }
      const memberConfigs = await Promise.all(
        memberIds.map((memberId) =>
          memberId === config.id
            ? config
            : initializeGraphMember(() =>
                routedParentRunId == null
                  ? loadGraphMember(memberId, graphSignal, pinned)
                  : loadRoutedGraphMember(memberId, routedParentRunId, graphSignal),
              ),
        ),
      );
      throwIfAborted(graphSignal);
      const loadedMembers = memberConfigs.filter(
        (member): member is GraphSubagentHostConfig => member != null,
      );
      if (loadedMembers.length !== memberConfigs.length) {
        logger.warn('[initializeClient] Skipping incomplete graph subagent', {
          parentAgentId: config.id,
          graphType: definition.type,
          expectedMemberCount: memberIds.length,
          resolvedMemberCount: loadedMembers.length,
        });
        continue;
      }
      resolvedGraphs.push({ definition, memberConfigs: loadedMembers });
    }
    config.subagentGraphConfigs = resolvedGraphs;
  }

  for (const config of rootSubagentConfigs) {
    await resolveGraphSubagentsFor(config);
  }

  /** Build detached execution only for an attributable owner/thread. New
   * tasks still require a spawnable child, while an existing registered live
   * task keeps its poll/control seam after agent configuration changes. The
   * SDK receives only this trusted host scope; models can select a child
   * `threadId`, never the owner or parent-thread namespace. */
  const hasSpawnableSubagent = rootSubagentConfigs.some(
    (config) =>
      config.subagents?.enabled === true &&
      (config.subagents.allowSelf !== false ||
        (config.subagentAgentConfigs?.length ?? 0) > 0 ||
        (config.lazySubagentConfigs?.length ?? 0) > 0 ||
        (config.subagentGraphConfigs?.length ?? 0) > 0),
  );
  const trustedSubagentTasks =
    backgroundToolsAvailable &&
    typeof req.user?.id === 'string' &&
    req.user.id !== '' &&
    typeof conversationId === 'string' &&
    conversationId !== ''
      ? buildSubagentThreadTaskConfig(
          subagentThreadTaskStore,
          {
            userId: req.user.id,
            parentConversationId: conversationId,
            ...(typeof req.user.tenantId === 'string' && req.user.tenantId !== ''
              ? { tenantId: req.user.tenantId }
              : {}),
          },
          {
            agentUsage: toolExecuteOptions.turnUsage?.agents,
            completionWakeups: completionWakeupsEnabled,
            requestScopedConnections: getMCPRequestContext(req),
            scheduleMCPIdentity: scheduleExecution(getMCPRequestContext(req))?.identity,
            runContext,
          },
        )
      : undefined;
  let hasExistingSubagentTask = false;
  if (trustedSubagentTasks != null && !(subagentsAvailableForRun && hasSpawnableSubagent)) {
    try {
      hasExistingSubagentTask = await subagentThreadTaskStore.hasTasks(
        trustedSubagentTasks.scopeId,
      );
    } catch (error) {
      /** Keep the poll/control tool visible when the owner directory is briefly
       * unavailable. The tool then returns an honest `unavailable` status
       * instead of making a live task look nonexistent. */
      logger.warn('[initializeClient] Failed to inspect routed subagent tasks', error);
      hasExistingSubagentTask = true;
    }
  }
  const subagentTasks =
    trustedSubagentTasks != null &&
    ((subagentsAvailableForRun && hasSpawnableSubagent) || hasExistingSubagentTask)
      ? trustedSubagentTasks
      : undefined;
  if (subagentTasks != null) {
    toolExecuteOptions.subagentTasks = subagentTasks;
  }

  primaryConfig.subagents = subagentsAvailableForRun ? primaryConfig.subagents : undefined;

  /** If the capability is off or this durable child is at the depth limit,
   *  strip `subagents` on every loaded config — not just the primary. `run.ts` calls
   *  `buildSubagentConfigs` for every agent in the array, so a handoff
   *  agent with `subagents.enabled: true` persisted on its document would
   *  otherwise still expose self-spawn at runtime. */
  if (!subagentsAvailableForRun) {
    primaryConfig.lazySubagentConfigs = undefined;
    primaryConfig.subagentGraphConfigs = undefined;
    for (const config of agentConfigs.values()) {
      config.subagents = undefined;
      config.subagentAgentConfigs = undefined;
      config.lazySubagentConfigs = undefined;
      config.subagentGraphConfigs = undefined;
    }
  }

  return { subagentTasks };
}
