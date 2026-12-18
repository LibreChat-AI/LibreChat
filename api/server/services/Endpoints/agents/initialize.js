const { logger } = require('@librechat/data-schemas');
const { createContentAggregator, GraphNodeKeys } = require('@librechat/agents');
const {
  resolveSender,
  createMarketplaceAwareAgentLoader,
  createSessionReadTools,
  createSessionSend,
  createSessionStart,
  START_SESSION,
  SEND_MESSAGE,
  isEnabled,
  resolveRunConversation,
  resolveAdmittedCodeEnvironmentDecision,
  loadSkillStates,
  resolveInitializationProjectContext,
  projectsAccessFor,
  requestProjectReader,
  initializeAgent,
  primeInvokedSkillsForProfiles,
  createWorkspaceAttachmentPrimer,
  createGeneratedFileQueue,
  validateAgentModel,
  requestRun,
  prepareSubagents,
  extractManualSkills,
  GenerationJobManager,
  getCustomEndpointConfig,
  discoverConnectedAgents,
  createAgentTokenConfigResolver,
  resolveAgentScopedSkillIds,
  resolveModelSpecSkillIds,
  getAgentStartupTelemetry,
  isContentFilterError,
  buildAgentContextAttachmentsByAgentId,
  selectChatMessageAttachments,
  collectCodeExecutionProfileRoutes,
  backgroundCompletionWakeupsEnabled,
  resolveToolRoleGrants,
  createChatSdkFileSession,
  createArtifactChannel,
  getCodeApiAuthHeaders,
  isRunFileSharingRequested,
  createScheduleUpstreamTokenProviderResolver,
  initializeWithScheduledMCPBearer,
  initializeWithAuthority,
  retainScheduleMCPCompletion,
  scheduleExecution,
  scheduleWorkspaceAdmission,
  grantExecution,
  scheduleSubject,
  subscriptionSubject,
  keySubject,
  getMCPRequestContext,
  createSubagentCodeRouting,
  hasEntityEmbeddings,
  isStableContextEnabled,
  AgentNotFoundError,
  admitResolvedAgent,
  resolveEventMCPStrict,
  checkMCPLoad,
  readEventBinding,
  readChatTurnState,
  updateChatTurnState,
} = require('@librechat/api');
const {
  ResourceType,
  CacheKeys,
  EModelEndpoint,
  PermissionBits,
  isAgentsEndpoint,
  AgentCapabilities,
  normalizeServerName,
  isEphemeralAgentId,
  resolveSpecUserToggle,
  resolveSpecSkillsEnabled,
  resolveAllowedStatefulCodeEnvironments,
} = require('librechat-data-provider');
const {
  createToolEndCallback,
  createAttachmentEmitter,
  createPtcProgressEmitter,
  createBackgroundCodeResultHandler,
  getDefaultHandlers,
} = require('~/server/controllers/agents/callbacks');
const {
  loadAgentTools,
  loadToolsForExecution,
  getAccessibleMcpServerNames,
  isFatalAgentInitializationError,
} = require('~/server/services/ToolService');
const { filterFilesByAgentAccess } = require('~/server/services/Files/permissions');
const {
  getSkillToolDeps,
  getSkillDbMethods,
  canAuthorSkillFiles,
  withDeploymentSkillIds,
  buildAgentToolContext,
  resolveMemoryAvailability,
  enrichLoadedToolsWithAgentContext,
} = require('./skillDeps');
const {
  loadCodeApiKey,
  provisionToCodeEnv,
  provisionToVectorDB,
  checkSessionsAlive,
  digestFile,
} = require('~/server/services/Files/provision');
const { createProvisionFilesCallback } = require('~/server/services/Files/provisionCallback');
const { getEndpointModelsConfig } = require('~/server/controllers/ModelController');
const { checkPermission, findAccessibleResources } = require('~/server/services/PermissionService');
const AgentClient = require('~/server/controllers/agents/client');
const { processAddedConvo } = require('./addedConvo');
const { getLinkedInstructionsResolver } = require('./linkedInstructions');
const subagentThreadTaskStore = require('./subagentThreadStore');
const {
  preregisterBackgroundToolCompletion,
  pendingBackgroundToolCompletions,
  createBackgroundToolResultPersistence,
  claimBackgroundToolResult,
  createDeadBackgroundToolClaimRecovery,
} = require('./backgroundCompletion');
const { getLogStores } = require('~/cache');
const db = require('~/models');

/** Agents a run loads as subagents or graph members; a marketplace-disabled copy reads as missing. */
const loadAgentCopy = createMarketplaceAwareAgentLoader((query) =>
  db.getAgentWithVersionCount(query),
);
const { createRunFileBindings } = require('~/server/services/Files/runFiles');
const { getAppConfig } = require('~/server/services/Config');
const resolveWatchTools = require('~/server/services/Events/watch');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');

/**
 * Creates a tool loader function for the agent.
 * @param {ServerRequest} req - Request-backed tool adapter input
 * @param {AbortSignal} signal - The abort signal
 * @param {string | null} [streamId] - The stream ID for resumable mode
 * @param {boolean} [definitionsOnly=false] - When true, returns only serializable
 *   tool definitions without creating full tool instances (for event-driven mode)
 * @param {number} [jobCreatedAt] - The generation epoch that owns emitted tool events
 * @param {boolean} [unattended] - Nobody can follow a sign-in prompt for this run
 */
function createToolLoader(
  req,
  signal,
  streamId = null,
  definitionsOnly = false,
  jobCreatedAt,
  upstreamTokenProvider,
  upstreamTokenProviderResolver,
  unattended,
) {
  /**
   * @param {object} params
   * @param {string} params.agentId
   * @param {string[]} params.tools
   * @param {string} params.provider
   * @param {string} params.model
   * @param {AgentToolResources} params.tool_resources
   * @returns {Promise<{
   *   tools?: StructuredTool[],
   *   toolContextMap: Record<string, unknown>,
   *   toolDefinitions?: import('@librechat/agents').LCTool[],
   *   userMCPAuthMap?: Record<string, Record<string, string>>,
   *   toolRegistry?: import('@librechat/agents').LCToolRegistry
   * } | undefined>}
   */
  return async function loadTools({
    tools,
    model,
    agentId,
    provider,
    tool_options,
    tool_resources,
    repositoryInstructions,
    prefetchRepositoryInstructions,
    requestBody,
    codeExecutionContext,
    attachedEnvironmentOptOut,
    accessibleMcpServerNames,
  }) {
    const agent = { id: agentId, tools, provider, model, tool_options, repositoryInstructions };
    try {
      return await loadAgentTools({
        req,
        agent,
        prefetchRepositoryInstructions,
        signal,
        streamId,
        jobCreatedAt,
        requestBody,
        tool_resources,
        codeExecutionContext,
        attachedEnvironmentOptOut,
        definitionsOnly,
        accessibleMcpServerNames,
        upstreamTokenProvider,
        upstreamTokenProviderResolver,
        ...(unattended === true && { unattended }),
      });
    } catch (error) {
      if (isFatalAgentInitializationError(error, { signal }) || isContentFilterError(error)) {
        throw error;
      }
      logger.error('Error loading tools for agent ' + agentId, error);
    }
  };
}

/**
 * Initializes the AgentClient for a given request/response cycle.
 * @param {Object} params
 * @param {Express.Request} params.req
 * @param {Express.Response} params.res Only for the run's event handlers and client; setup
 *   itself writes to the run's stream, never to the response.
 * @param {import('@librechat/api').ReportViolation} [params.reportViolation] Records a
 *   violation against the caller; the route binds it over its own request.
 * @param {AbortSignal} params.signal
 * @param {Object} params.endpointOption
 * @param {number} [params.jobCreatedAt]
 * @param {string} [params.checkpointNamespace] Immutable saver-level generation scope
 * @param {string} [params.foregroundRunId] Canonical response identity for foreground execution
 * @param {import('@librechat/api').MCPRuntimeRequestBody} [params.requestBody]
 * @param {import('@librechat/api').UpstreamTokenProvider} [params.upstreamTokenProvider]
 * @param {import('@librechat/api').UpstreamTokenProviderResolver} [params.upstreamTokenProviderResolver]
 * @param {boolean} [params.isResume] Whether this initialization is replaying an
 *   already-in-flight turn (a resumed stream), rather than starting a new one.
 *   Resolution of every agent's `instructionsPrompt` link still runs, cache-first,
 *   but usage is not recorded again for the same turn.
 */
const initializeClientWithProvider = async ({
  req,
  res,
  reportViolation,
  signal,
  endpointOption,
  executionContext: runContext,
  jobCreatedAt,
  checkpointNamespace,
  foregroundRunId,
  requestBody,
  toolTimingReplayEvents,
  upstreamTokenProvider,
  upstreamTokenProviderResolver,
  isResume,
  admitAgent,
}) => {
  if (!endpointOption) {
    throw new Error('Endpoint option not provided');
  }
  const { streamId } = requestRun(req);
  const appConfig = req.config;
  const completionWakeupsEnabled = backgroundCompletionWakeupsEnabled(
    appConfig?.endpoints?.[EModelEndpoint.agents],
  );
  const ordinaryToolCancellationEnabled =
    appConfig?.endpoints?.[EModelEndpoint.agents]?.backgroundTasks?.ordinaryToolCancellation ===
    true;
  const backgroundCompletionResultMaxChars =
    appConfig?.endpoints?.[EModelEndpoint.agents]?.backgroundTasks?.completionResultMaxChars;
  /** The normal controller resolves this once for timestamp anchoring. Reuse
   * that trusted document for child-thread execution policy; resume and direct
   * callers fall back to the same owner-scoped lookup. */
  let runtimeRequestBody = requestBody ?? req.body;
  const conversationId = runtimeRequestBody?.conversationId;
  const requestConversationPromise = resolveRunConversation({
    request: req,
    conversationId,
    loadConversation: (conversationId) => db.getConvo(req.user.id, conversationId),
  });
  const startupTelemetry = getAgentStartupTelemetry(req);

  /** @type {Array<UsageMetadata>} */
  const collectedUsage = [];
  /** @type {import('@librechat/api').GoogleThoughtSignatures} */
  const collectedThoughtSignatures = {};
  /** @type {ArtifactPromises} */
  const artifactPromises = [];
  /** @type {Map<string, import('@librechat/api').ToolInputValidationError>} */
  const toolInputValidationErrors = new Map();
  const { contentParts, aggregateContent, stepMap } = createContentAggregator();

  /** Query accessible skill IDs once per run (shared across all agents).
   *  Skills activate under strict opt-in semantics — see
   *  `resolveAgentScopedSkillIds` for the per-agent activation predicate:
   *    - Ephemeral agent → model-spec `skills` config first, otherwise the
   *      per-conversation skills badge toggle (full catalog).
   *    - Persisted agent → `agent.skills_enabled === true`. Optional
   *      `agent.skills` allowlist narrows the catalog; empty/undefined
   *      allowlist with the toggle on = full accessible catalog. */
  const enabledCapabilities = new Set(appConfig?.endpoints?.[EModelEndpoint.agents]?.capabilities);
  const skillsCapabilityEnabled = enabledCapabilities.has(AgentCapabilities.skills);
  const codeCapabilityEnabled = enabledCapabilities.has(AgentCapabilities.execute_code);
  const fileSearchCapabilityEnabled = enabledCapabilities.has(AgentCapabilities.file_search);
  /** Started here but joined into the startup `Promise.all` below rather than
   *  awaited inline: neither flag is read until agent construction, so the role
   *  lookup overlaps the memory, skill and conversation queries instead of
   *  delaying them. Skipped entirely when the deployment has both capabilities
   *  off, since both flags are false either way. One lookup answers both. */
  const toolRoleGrantsPromise =
    codeCapabilityEnabled || fileSearchCapabilityEnabled
      ? resolveToolRoleGrants({ req, getRoleByName: db.getRoleByName, context: 'initializeClient' })
      : null;
  const backgroundToolsAvailable = enabledCapabilities.has(AgentCapabilities.run_in_background);
  const toolIntentsAvailable = enabledCapabilities.has(AgentCapabilities.tool_intents);
  /** Resolves any agent's `instructionsPrompt` link this run encounters — primary,
   *  handoff, subagent, or added-conversation agent. A resumed turn records no
   *  usage at all, including for a lazy subagent spawned for the first time
   *  during that resumed turn: only a fresh turn records usage. */
  const resolveLinkedInstructions = getLinkedInstructionsResolver();
  const recordLinkedPromptUsage = !isResume;
  const deferredToolsAvailable = enabledCapabilities.has(AgentCapabilities.deferred_tools);
  const programmaticToolsAvailable = enabledCapabilities.has(AgentCapabilities.programmatic_tools);
  const statefulSessionsAvailable = enabledCapabilities.has(
    AgentCapabilities.stateful_code_sessions,
  );
  const allowedStatefulCodeEnvironments = resolveAllowedStatefulCodeEnvironments(
    appConfig?.endpoints?.[EModelEndpoint.agents]?.statefulCodeSessions?.allowedEnvironments,
  );
  const ephemeralSkillsToggle = req.body?.ephemeralAgent?.skills === true;
  const skillDbMethods = getSkillDbMethods();

  if (!endpointOption.agent) {
    throw new Error('No agent promise provided');
  }

  /** Run-level gate for inline memory tools: the `memory` capability must be
   *  enabled, memory must be configured, and the user must not have opted out.
   *  Requires the memory WRITE permissions (CREATE + UPDATE) — both inline tools
   *  mutate memory — so the tools aren't registered (and shown to the model) for
   *  read-only-memory roles that the runtime loader would then refuse to build.
   *  Agents (or the ephemeral memory badge) opt in per-agent via the `memory`
   *  marker on `tools`. */
  const memoryAvailablePromise = resolveMemoryAvailability({
    enabledCapabilities,
    memoryConfig: appConfig?.memory,
    user: req.user,
    getRoleByName: db.getRoleByName,
  });

  const accessibleSkillIdsPromise = skillsCapabilityEnabled
    ? findAccessibleResources({
        userId: req.user.id,
        role: req.user.role,
        resourceType: ResourceType.SKILL,
        requiredPermissions: PermissionBits.VIEW,
      }).then(withDeploymentSkillIds)
    : Promise.resolve([]);
  const editableSkillIdsPromise = skillsCapabilityEnabled
    ? findAccessibleResources({
        userId: req.user.id,
        role: req.user.role,
        resourceType: ResourceType.SKILL,
        requiredPermissions: PermissionBits.EDIT,
      })
    : Promise.resolve([]);
  const skillCreateAllowedPromise = skillsCapabilityEnabled
    ? getSkillToolDeps().canCreateSkill({ req })
    : Promise.resolve(false);
  const skillStatesPromise = accessibleSkillIdsPromise.then((accessibleSkillIds) =>
    loadSkillStates({
      userId: req.user.id,
      appConfig,
      getUserById: db.getUserById,
      accessibleSkillIds,
    }),
  );
  const primaryAgentPromise = endpointOption.agent;
  /** Each validation, including handoff and subagents, loads only its agent's provider models. */
  const getEndpointModels = (endpoint) => getEndpointModelsConfig(req, endpoint);
  const validatedPrimaryAgentPromise = Promise.resolve(primaryAgentPromise).then(
    async (primaryAgent) => {
      if (!primaryAgent) {
        throw new AgentNotFoundError();
      }
      await admitResolvedAgent(primaryAgent, admitAgent);

      const validationResult = await validateAgentModel({
        config: appConfig,
        getEndpointModels,
        reportViolation,
        agent: primaryAgent,
      });
      if (!validationResult.isValid) {
        throw new Error(validationResult.error?.message);
      }

      return primaryAgent;
    },
  );

  /**
   * Agent context store - populated after initialization, accessed by callback via closure.
   * Maps agentId -> { userMCPAuthMap, agent, tool_resources, toolRegistry, openAIApiKey }
   * @type {Map<string, {
   *   userMCPAuthMap?: Record<string, Record<string, string>>,
   *   agent?: object,
   *   tool_resources?: object,
   *   toolRegistry?: import('@librechat/agents').LCToolRegistry,
   *   requestScopedConnections?: import('@librechat/api').RequestScopedMCPConnectionStore,
   *   openAIApiKey?: string
   * }>}
   */
  const agentToolContexts = new Map();
  /** Per-call subagent machine routing; assigned once the request's code inputs are known. */
  let subagentCodeRouting;
  const getRoutedToolContext = (agentId, executionContext) =>
    subagentCodeRouting?.getToolContext(agentId, executionContext);
  let runFileBindings;
  const artifactToolEndCallback = createToolEndCallback({
    req,
    res,
    artifactPromises,
    streamId,
    jobCreatedAt,
    queueGeneratedFile: createGeneratedFileQueue({
      agentToolContexts,
      resolvePrimaryAgentId: () => primaryConfig?.id,
      resolveExecutionContext: getRoutedToolContext,
      resolveSharedContext: (agentId, executionContext) =>
        runFileBindings.getContext(agentId, executionContext),
    }),
  });
  const resolveMcpServerName = (toolName, agentId) => {
    if (typeof toolName !== 'string' || typeof agentId !== 'string') {
      return undefined;
    }
    const context = agentToolContexts.get(agentId);
    const registered = context?.toolRegistry?.get?.(toolName);
    if (typeof registered?.mcpRawServerName === 'string') {
      return normalizeServerName(registered.mcpRawServerName);
    }
    for (const [serverName, tools] of Object.entries(context?.mcpAvailableTools ?? {})) {
      if (tools?.[toolName]?.function) {
        return normalizeServerName(serverName);
      }
    }
    return undefined;
  };
  /** Attach only the host-resolved route for the actually executing agent.
   * Runnable metadata is transport data and may contain caller-controlled
   * keys, so discard any incoming route context before resolving from the
   * server-owned per-agent map. This covers both traditional TOOL_END events
   * and event-driven ON_TOOL_EXECUTE callbacks. */
  const toolEndCallback = async (data, metadata = {}) => {
    /** Event-actor action receipt: recorded in graph context at execution time
     * so fork classification never races the asynchronously populated run-step
     * collection. Observational only — a recorder failure must not disturb the
     * tool result path. */
    if (typeof req._agentEventActionObserver === 'function') {
      try {
        req._agentEventActionObserver(data);
      } catch (observerError) {
        logger.warn('[toolEndCallback] Event actor action observer failed', observerError);
      }
    }
    /** Policy-withheld outputs exist solely as execution evidence for the
     * observer above; nothing may flow to artifact processing. */
    if (data?.outputFiltered === true) {
      return;
    }
    const node = typeof metadata.langgraph_node === 'string' ? metadata.langgraph_node : '';
    const nodeAgentId = node.startsWith(GraphNodeKeys.TOOLS)
      ? node.slice(GraphNodeKeys.TOOLS.length)
      : undefined;
    const executingAgentId =
      metadata.executingAgentId ?? metadata.agentId ?? metadata.agent_id ?? nodeAgentId;
    const soleContext =
      agentToolContexts.size === 1 ? agentToolContexts.values().next().value : null;
    const trustedContext =
      getRoutedToolContext(executingAgentId, metadata.executionContext) ??
      (typeof executingAgentId === 'string' ? agentToolContexts.get(executingAgentId) : null) ??
      soleContext;
    const callbackMetadata = { ...metadata };
    delete callbackMetadata.codeExecutionContext;
    if (trustedContext?.codeExecutionContext) {
      callbackMetadata.codeExecutionContext = trustedContext.codeExecutionContext;
    }
    return runFileBindings.deliverToolEnd(artifactToolEndCallback, data, callbackMetadata);
  };
  /** @type {Map<string, import('@librechat/api').EndpointTokenConfig | undefined>} */
  const endpointTokenConfigByAgentId = new Map();

  const invokedSkillIdentities = new Map();
  const toolExecuteOptions = {
    scheduledMCPExecution: scheduleExecution(getMCPRequestContext(req)),
    runContext,
    // Keep foreground cancellation owned by this request even when the agents
    // SDK rebuilds a graph for approval resume. The SDK event's breaker signal
    // is composed with this authoritative job signal by the handler.
    runSignal: signal,
    foregroundRunId,
    attachedCommandStepIds: new Set(),
    skillCalls: new Map(),
    ordinaryToolCancellation: ordinaryToolCancellationEnabled,
    backgroundCompletionResultMaxChars,
    loadTools: async (
      toolNames,
      agentId,
      _configurable,
      callerCapabilityProjection,
      runSignal,
      executionContext,
    ) => {
      const ctx =
        getRoutedToolContext(agentId, executionContext) ??
        runFileBindings.getContext(agentId, executionContext) ??
        {};
      logger.debug(`[ON_TOOL_EXECUTE] ctx found: ${!!ctx.userMCPAuthMap}, agent: ${ctx.agent?.id}`);
      logger.debug(`[ON_TOOL_EXECUTE] toolRegistry size: ${ctx.toolRegistry?.size ?? 'undefined'}`);

      const result = await loadToolsForExecution({
        req,
        signal: runSignal ?? signal,
        streamId,
        conversationId,
        requestBody: runtimeRequestBody,
        toolNames,
        agent: ctx.agent,
        runFileCodeExecutionContext: runFileBindings.getCodeExecutionContext(
          agentId,
          executionContext,
        ),
        toolRegistry: ctx.toolRegistry,
        callerCapabilityProjection,
        backgroundToolNames: ctx.backgroundToolNames,
        intentToolNames: ctx.intentToolNames,
        mcpAvailableTools: ctx.mcpAvailableTools,
        requestScopedConnections: ctx.requestScopedConnections,
        userMCPAuthMap: ctx.userMCPAuthMap,
        upstreamTokenProvider,
        upstreamTokenProviderResolver,
        tool_resources: ctx.tool_resources,
        actionsEnabled: ctx.actionsEnabled,
        accessibleMcpServerNames: ctx.accessibleMcpServerNames,
        jobCreatedAt,
        artifactChannel: createArtifactChannel({
          streamId,
          jobCreatedAt,
          streams: GenerationJobManager,
        }),
        ...(runContext?.unattended === true && { unattended: true }),
      });

      logger.debug(`[ON_TOOL_EXECUTE] loaded ${result.loadedTools?.length ?? 0} tools`);
      /** Per-agent narrowed flag (admin capability AND agent.tools
       *  includes execute_code), captured in `agentToolContexts` when
       *  the agent initialized. Falls back to `false` on any stray
       *  ctx miss so a skills-only agent never gains sandbox access
       *  even if capability lookup somehow skips. */
      return enrichLoadedToolsWithAgentContext({
        result,
        req,
        ctx,
      });
    },
    toolEndCallback,
    /** Bound later by request.js once the authenticated Event Actor owner and
     * generation fence are known. Ordinary background calls remain unchanged. */
    eventActorDetachedAction: {
      reserve: (input) =>
        req._agentEventDetachedActionLifecycle?.reserve(input) ??
        Promise.resolve({ status: 'ignored' }),
      markRunning: (input) =>
        req._agentEventDetachedActionLifecycle?.markRunning(input) ?? Promise.resolve(false),
      settle: (input) =>
        req._agentEventDetachedActionLifecycle?.settle(input) ?? Promise.resolve(false),
      wake: (input) => req._agentEventDetachedActionLifecycle?.wake(input) ?? Promise.resolve(),
    },
    persistBackgroundCodeResult: createBackgroundCodeResultHandler({
      req,
      streamId,
      jobCreatedAt,
      updateToolCallResult: db.updateToolCallResult,
    }),
    backgroundToolCompletion: {
      ...(completionWakeupsEnabled ? { preregister: preregisterBackgroundToolCompletion } : {}),
      /** Deliveries admitted before wake-ups were disabled still drain and still count. */
      pending: pendingBackgroundToolCompletions,
      persist: createBackgroundToolResultPersistence({
        req,
        updateToolCallResult: db.updateToolCallResult,
      }),
      claim: (input) => claimBackgroundToolResult(db, input),
      recoverDeadClaim: createDeadBackgroundToolClaimRecovery(
        db.releaseBackgroundToolResultClaims,
        (conversationId) => GenerationJobManager.getJob(conversationId),
        ({ userId, conversationId, claimId }) =>
          GenerationJobManager.fenceGenerationClaimForRecovery(
            userId,
            claimId,
            conversationId,
            conversationId,
          ),
      ),
    },
    emitAttachment: createAttachmentEmitter({ streamId, jobCreatedAt }),
    emitPtcProgress: createPtcProgressEmitter({ streamId, jobCreatedAt }),
    onSkillResolved: (skill, { agentId }) => {
      if (agentId === primaryConfig.id) {
        invokedSkillIdentities.set(skill.id, skill);
      }
    },
    ...getSkillToolDeps(),
    provisionFiles: createProvisionFilesCallback({
      req,
      agentToolContexts,
      resolvePrimaryAgentId: () => primaryConfig?.id,
      resolveExecutionContext: getRoutedToolContext,
    }),
  };

  const primeAttachments = createWorkspaceAttachmentPrimer({
    toolContexts: agentToolContexts,
    getProvisionFiles: () => toolExecuteOptions.provisionFiles,
    deps: {
      userId: req.user.id,
      conversationId,
      getAuthHeaders: (workerId) => getCodeApiAuthHeaders(req, workerId),
      digestFile: (file, digestSignal) => digestFile({ req, file, signal: digestSignal }),
      recordImport: db.recordFileWorkspaceImport,
      codeApiMaxRetryWaitMs: appConfig?.endpoints?.agents?.codeApiMaxRetryWaitMs,
      timeoutMs: appConfig?.endpoints?.agents?.workspaceAttachments?.timeoutMs,
      concurrency: appConfig?.endpoints?.agents?.workspaceAttachments?.concurrency,
      uploadOrder: isStableContextEnabled(appConfig),
    },
  });

  const summarizationOptions =
    appConfig?.summarization?.enabled === false ? { enabled: false } : { enabled: true };

  /**
   * Per-request map of per-subagent `createContentAggregator` instances
   * keyed by the parent's `tool_call_id`. The handler in `callbacks.js`
   * lazily creates an aggregator for each distinct `parentToolCallId`
   * and folds every `ON_SUBAGENT_UPDATE` event into it as they stream
   * in. `AgentClient` pulls each aggregator's `contentParts` at message
   * save time and attaches them to the matching `subagent` tool_call so
   * the child's reasoning / tool calls / final text survive a page
   * refresh — the client-side Recoil atom is best-effort live-only.
   */
  const subagentAggregatorsByToolCallId = new Map();

  /** Backend prices each model call authoritatively (premium tiers, cache
   *  rates) and emits the cost on on_token_usage when contextCost is on, so
   *  the gauge sums real costs instead of re-deriving from base rates.
   *  `endpointTokenConfig` is filled in once `primaryConfig` resolves below so
   *  custom-endpoint agents price with their configured rates, not defaults. */
  const usageCost = {
    enabled: appConfig?.interfaceConfig?.contextCost === true,
    pricing: { getMultiplier: db.getMultiplier, getCacheMultiplier: db.getCacheMultiplier },
  };

  /** Latest visible context snapshot + every emitted usage payload for this
   *  response, captured by the handlers and persisted on the response message's
   *  metadata so the breakdown and branch/total cost survive a reload.
   *  `onSnapshot` is installed by the client to publish run state after each snapshot.
   *  @type {{ latest: import('librechat-data-provider').TContextUsageEvent | null, count: number, onSnapshot?: () => void }} */
  const contextUsageSink = { latest: null, count: 0 };
  /** @type {Array<import('librechat-data-provider').TTokenUsageEvent>} */
  const usageEmitSink = [];
  /** @type {import('@librechat/api').OutputTruncationSink} */
  const truncationSink = {};

  const chatProjectContextPromise = resolveInitializationProjectContext(
    { req, endpointOption, conversationId, conversationPromise: requestConversationPromise },
    {
      getConvo: db.getConvo,
      getChatProject: requestProjectReader(req, db),
      getProjectFiles: db.getProjectFiles,
      canUseProjects: projectsAccessFor(req.user, db),
      projectsConfig: req.config?.projects,
    },
  );

  const [
    memoryAvailable,
    accessibleSkillIds,
    editableSkillIds,
    skillCreateAllowed,
    { skillStates, defaultActiveOnShare },
    primaryAgent,
    requestConversation,
    chatProjectContext,
    toolRoleGrants,
  ] = await Promise.all([
    memoryAvailablePromise,
    accessibleSkillIdsPromise,
    editableSkillIdsPromise,
    skillCreateAllowedPromise,
    skillStatesPromise,
    validatedPrimaryAgentPromise,
    requestConversationPromise,
    chatProjectContextPromise,
    toolRoleGrantsPromise,
  ]);
  /** Preserve the owner-scoped fallback for loaders that share this request. */
  req.resolvedConversation = requestConversation;
  req.chatProjectContext = chatProjectContext;
  req.chatProjectContextEnabled = true;
  /** The deployment switch AND the role grant. `initializeAgent` rebuilds
   *  `bash_tool`, `read_file` and the workspace file tools from this flag after
   *  the tool loader has already dropped `execute_code` for a denied role, and
   *  forwards the code-environment context to their handlers — so the grant has
   *  to travel with the flag, not just with the tool list. */
  const codeEnvAvailable = codeCapabilityEnabled && toolRoleGrants?.runCode === true;
  const authority = grantExecution(getMCPRequestContext(req));
  const { decision: codeEnvironmentDecision, conversation: admittedConversation } =
    await resolveAdmittedCodeEnvironmentDecision({
      appConfig,
      conversation: requestConversation,
      conversationId,
      requestedMode: runtimeRequestBody?.codeEnvironmentMode,
      requestedSelections: runtimeRequestBody?.codeWorkspaces,
      defaultSelections: authority?.codeWorkspaces,
      schedule: scheduleWorkspaceAdmission(req, authority, {
        userId: req.user.id,
        getAppConfig,
        codeExecutionAvailable: codeEnvAvailable,
        statefulSessionsAvailable,
        readRetryDecision: (id) =>
          db.readScheduleRetryCodeEnvironmentDecision({
            user: req.user.id,
            tenantId: req.user.tenantId ?? null,
            conversationId: id,
          }),
      }),
      readDecision: (id) => db.readAdmittedConvoCodeEnvironmentDecision(req.user.id, id),
    });
  req.resolvedConversation = admittedConversation;
  /** Trusted, normalized pair used by every persistence path, including init failures. */
  updateChatTurnState(req, { codeEnvironment: codeEnvironmentDecision });
  runtimeRequestBody = {
    ...runtimeRequestBody,
    codeEnvironmentMode: codeEnvironmentDecision.mode,
    codeWorkspaces: codeEnvironmentDecision.codeWorkspaces,
  };
  req.body.codeEnvironmentMode = codeEnvironmentDecision.mode;
  if (codeEnvironmentDecision.codeWorkspaces == null) {
    delete req.body.codeWorkspaces;
  } else {
    req.body.codeWorkspaces = codeEnvironmentDecision.codeWorkspaces;
  }
  delete endpointOption.agent;

  /** The same pairing for the other gated tool. Read only by the resend-file
   *  priming inside `initializeAgent`: `false` skips re-hydrating prior-turn
   *  `file_search` files, whose usage counters would otherwise be bumped and
   *  whose resources primed for a tool the loader is about to drop. */
  const fileSearchAvailable = fileSearchCapabilityEnabled && toolRoleGrants?.fileSearch === true;

  const agentConfigs = new Map();
  const allowedProviders = new Set(appConfig?.endpoints?.[EModelEndpoint.agents]?.allowedProviders);

  // A key's event run is refused, rather than run without, an MCP server that does not load
  // when its key or the deployment says so.
  await resolveEventMCPStrict(req, appConfig, db, runContext);
  /** Event-driven mode: only load tool definitions, not full instances */
  const loadTools = createToolLoader(
    req,
    signal,
    streamId,
    true,
    jobCreatedAt,
    upstreamTokenProvider,
    upstreamTokenProviderResolver,
    runContext?.unattended,
  );
  /** @type {Array<MongoFile>} */
  const requestFiles = req.body.files ?? [];
  /** @type {string | undefined} */
  const parentMessageId = req.body.parentMessageId;
  /**
   * Skill names the user invoked via the `$` popover for this turn. Only flows
   * to the primary agent — handoff agents are follow-up turns that don't see
   * the user's per-submission `$` selections. `extractManualSkills` also
   * drops non-string / empty elements so a crafted payload can't reach the
   * `getSkillByName` DB query with nonsense values.
   * @type {string[] | undefined}
   */
  const manualSkills = extractManualSkills(req.body);

  const selectedModelSpec =
    endpointOption.spec && Array.isArray(appConfig?.modelSpecs?.list)
      ? appConfig.modelSpecs.list.find((modelSpec) => modelSpec.name === endpointOption.spec)
      : null;

  if (
    primaryAgent &&
    isEphemeralAgentId(primaryAgent.id) &&
    selectedModelSpec &&
    Object.hasOwn(selectedModelSpec, 'skills')
  ) {
    /** The spec's `skills` config is the default the badge is seeded from; the
     *  request's explicit toggle decides (`skills: false` stays a hard opt-out). */
    const specSkillsEnabled = resolveSpecSkillsEnabled(
      resolveSpecUserToggle(req.body?.ephemeralAgent?.skills, selectedModelSpec, 'skills'),
      selectedModelSpec.skills,
    );
    if (!specSkillsEnabled) {
      primaryAgent.skills_enabled = false;
      primaryAgent.skills = [];
    } else if (Array.isArray(selectedModelSpec.skills)) {
      const resolvedSkillIds = await resolveModelSpecSkillIds({
        names: selectedModelSpec.skills,
        accessibleSkillIds,
        getSkillByName: skillDbMethods.getSkillByName,
        appConfig,
      });
      primaryAgent.skills_enabled = true;
      primaryAgent.skills = resolvedSkillIds.map((id) => id.toString());
    } else {
      primaryAgent.skills_enabled = true;
      delete primaryAgent.skills;
    }
  }
  const primaryScopedSkillIds = resolveAgentScopedSkillIds({
    agent: primaryAgent,
    accessibleSkillIds,
    skillsCapabilityEnabled,
    ephemeralSkillsToggle,
  });
  const primaryScopedEditableSkillIds = resolveAgentScopedSkillIds({
    agent: primaryAgent,
    accessibleSkillIds: editableSkillIds,
    skillsCapabilityEnabled,
    ephemeralSkillsToggle,
  });
  const primarySkillAuthoringAvailable = canAuthorSkillFiles({
    agent: primaryAgent,
    scopedEditableSkillIds: primaryScopedEditableSkillIds,
    skillCreateAllowed,
    skillsCapabilityEnabled,
    ephemeralSkillsToggle,
  });
  /** The app's database methods for every agent this run initializes. */
  const agentDeps = {
    getProjectFiles: db.getProjectFiles,
    getFiles: db.getFiles,
    getUserKey: db.getUserKey,
    getMessages: db.getMessages,
    getConvoFiles: db.getConvoFiles,
    getConvoExcludedFiles: db.getConvoExcludedFiles,
    getAccessibleMcpServerNames,
    recordFilesUsage: db.recordFilesUsage,
    getUserKeyValues: db.getUserKeyValues,
    getUserCodeFiles: db.getUserCodeFiles,
    getDeferredProvisionFiles: db.getDeferredProvisionFiles,
    getToolFilesByIds: db.getToolFilesByIds,
    getCodeGeneratedFiles: db.getCodeGeneratedFiles,
    filterFilesByAgentAccess,
    listSkillsByAccess: skillDbMethods.listSkillsByAccess,
    listAlwaysApplySkills: skillDbMethods.listAlwaysApplySkills,
    getSkillByName: skillDbMethods.getSkillByName,
    provisionToCodeEnv,
    provisionToVectorDB,
    checkSessionsAlive,
    adoptLegacySearchEmbeddings: db.adoptLegacySearchEmbeddings,
    hasEntityEmbeddings,
    loadCodeApiKey,
    updateFile: db.updateFile,
    getRoleByName: db.getRoleByName,
  };
  const primaryConfig = await initializeAgent(
    {
      useChatProjectContext: true,
      req,
      loadTools,
      requestFiles,
      conversationId,
      parentMessageId,
      requestBody: runtimeRequestBody,
      agent: primaryAgent,
      endpointOption,
      modelSpec: selectedModelSpec,
      allowedProviders,
      isInitialAgent: true,
      accessibleSkillIds: primaryScopedSkillIds,
      skillAuthoringAvailable: primarySkillAuthoringAvailable,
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
      manualSkills,
      signal,
    },
    agentDeps,
  );

  /** Price emitted usage with the primary agent's resolved endpoint config so
   *  custom-endpoint agents reflect configured rates (mirrors the AgentClient
   *  spending path, which reads the same config). */
  usageCost.endpointTokenConfig = primaryConfig.endpointTokenConfig;

  logger.debug(
    `[initializeClient] Storing tool context for ${primaryConfig.id}: ${primaryConfig.toolDefinitions?.length ?? 0} tools, registry size: ${primaryConfig.toolRegistry?.size ?? '0'}`,
  );
  agentToolContexts.set(
    primaryConfig.id,
    buildAgentToolContext({ agent: primaryAgent, config: primaryConfig }),
  );

  const {
    agentConfigs: discoveredConfigs,
    edges: discoveredEdges,
    userMCPAuthMap: discoveredMCPAuthMap,
    skippedAgentIds: discoveredSkippedIds,
  } = await discoverConnectedAgents(
    {
      req,
      signal,
      primaryConfig,
      agent_ids: primaryConfig.agent_ids,
      endpointOption,
      allowedProviders,
      getEndpointModels,
      loadTools,
      requestFiles,
      conversationId,
      parentMessageId,
      requestBody: runtimeRequestBody,
      computeAccessibleSkillIds: (agent) =>
        resolveAgentScopedSkillIds({
          agent,
          accessibleSkillIds,
          skillsCapabilityEnabled,
          ephemeralSkillsToggle,
        }),
      computeSkillAuthoringAvailable: (agent) =>
        canAuthorSkillFiles({
          agent,
          scopedEditableSkillIds: resolveAgentScopedSkillIds({
            agent,
            accessibleSkillIds: editableSkillIds,
            skillsCapabilityEnabled,
            ephemeralSkillsToggle,
          }),
          skillCreateAllowed,
          skillsCapabilityEnabled,
          ephemeralSkillsToggle,
        }),
      skillStates,
      defaultActiveOnShare,
      codeEnvAvailable,
      fileSearchAvailable,
      resolveLinkedInstructions,
      recordLinkedPromptUsage,
      backgroundToolsAvailable,
      toolIntentsAvailable,
      statefulSessionsAvailable,
      allowedStatefulCodeEnvironments,
      memoryAvailable,
    },
    {
      getAgent: loadAgentCopy,
      checkPermission,
      reportViolation,
      db: {
        getProjectFiles: db.getProjectFiles,
        getFiles: db.getFiles,
        getUserKey: db.getUserKey,
        getMessages: db.getMessages,
        getConvoFiles: db.getConvoFiles,
        getConvoExcludedFiles: db.getConvoExcludedFiles,
        getAccessibleMcpServerNames,
        recordFilesUsage: db.recordFilesUsage,
        getUserKeyValues: db.getUserKeyValues,
        getUserCodeFiles: db.getUserCodeFiles,
        getDeferredProvisionFiles: db.getDeferredProvisionFiles,
        getToolFilesByIds: db.getToolFilesByIds,
        getCodeGeneratedFiles: db.getCodeGeneratedFiles,
        filterFilesByAgentAccess,
        listSkillsByAccess: skillDbMethods.listSkillsByAccess,
        listAlwaysApplySkills: skillDbMethods.listAlwaysApplySkills,
        getSkillByName: skillDbMethods.getSkillByName,
        provisionToCodeEnv,
        provisionToVectorDB,
        checkSessionsAlive,
        adoptLegacySearchEmbeddings: db.adoptLegacySearchEmbeddings,
        hasEntityEmbeddings,
        loadCodeApiKey,
        updateFile: db.updateFile,
        getRoleByName: db.getRoleByName,
      },
      // The callback fires during BFS, before the helper prunes agents
      // whose edges end up filtered. Don't populate `agentConfigs` here —
      // `discoveredConfigs` (returned below) is the authoritative pruned
      // set. The per-agent tool context map is OK to keep populated even
      // for pruned ids: it's only read by closure in ON_TOOL_EXECUTE,
      // stale entries are unreachable at runtime.
      onAgentInitialized: (agentId, agent, config) => {
        agentToolContexts.set(agentId, buildAgentToolContext({ agent, config }));
      },
      // Pass through the `@librechat/api` exports so that tests which
      // `jest.mock('@librechat/api')` can override the initializer/validator.
      initializeAgent,
      validateAgentModel,
    },
  );

  // Copy the pruned discovery result into the outer map. Anything the
  // helper dropped (skipped or unreachable after edge filtering) is
  // intentionally absent. `processAddedConvo` below may still add more
  // entries for parallel multi-convo execution.
  for (const [agentId, config] of discoveredConfigs) {
    agentConfigs.set(agentId, config);
  }

  let userMCPAuthMap = discoveredMCPAuthMap;
  let edges = discoveredEdges;

  /** Multi-Convo: Process addedConvo for parallel agent execution */
  const { userMCPAuthMap: updatedMCPAuthMap } = await processAddedConvo({
    req,
    loadTools,
    reportViolation,
    getEndpointModels,
    requestFiles,
    agentConfigs,
    primaryAgent,
    endpointOption,
    userMCPAuthMap,
    conversationId,
    parentMessageId,
    requestBody: runtimeRequestBody,
    allowedProviders,
    primaryAgentId: primaryConfig.id,
    accessibleSkillIds,
    editableSkillIds,
    skillsCapabilityEnabled,
    ephemeralSkillsToggle,
    skillCreateAllowed,
    skillStates,
    defaultActiveOnShare,
    codeEnvAvailable,
    fileSearchAvailable,
    resolveLinkedInstructions,
    recordLinkedPromptUsage,
    backgroundToolsAvailable,
    toolIntentsAvailable,
    statefulSessionsAvailable,
    memoryAvailable,
    signal,
  });

  if (updatedMCPAuthMap) {
    userMCPAuthMap = updatedMCPAuthMap;
  }
  userMCPAuthMap ??= {};
  for (const [agentId, config] of agentConfigs) {
    if (agentToolContexts.has(agentId)) {
      continue;
    }
    agentToolContexts.set(agentId, buildAgentToolContext({ agent: config, config }));
  }

  // `discoverConnectedAgents` always returns a concrete array, so no
  // further normalization is needed before handing this to `createRun`.
  primaryConfig.edges = edges;
  // The primary and handoff agents' tools have loaded: a strict key event run refuses here.
  checkMCPLoad(req);

  // Subagents run in isolated context windows and are invoked via a dedicated
  // spawn tool, not handoff edges. Explicit children are advertised as inert,
  // VIEW-checked descriptors; model, tool, MCP, file, and skill initialization
  // happens only when the SDK selects one.
  const userId = req.user?.id;
  subagentCodeRouting = createSubagentCodeRouting({
    codeEnvironmentMode: runtimeRequestBody?.codeEnvironmentMode,
    allowEnvironmentSelection:
      appConfig.endpoints?.agents?.statefulCodeSessions?.allowEnvironmentSelection,
    persistedSelections: admittedConversation?.codeWorkspaces,
    requestedSelections: runtimeRequestBody?.codeWorkspaces,
    environments: appConfig?.endpoints?.[EModelEndpoint.agents]?.statefulCodeSessions?.environments,
    userId,
    conversationId,
    getAppConfig,
    getInheritedEnvironments: () => req.codeWorkspaceInheritance,
    sharedRunFiles: isRunFileSharingRequested({
      policy: appConfig.endpoints?.agents?.fileSharing,
      capabilities: [...enabledCapabilities],
      agent: primaryConfig,
    }),
  });

  const { subagentTasks } = await prepareSubagents(
    {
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
      listSkillsByAccess: skillDbMethods.listSkillsByAccess,
      listAlwaysApplySkills: skillDbMethods.listAlwaysApplySkills,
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
    },
    {
      initializeAgent: (params) => initializeAgent({ ...params, req }, agentDeps),
      validateAgentModel: (agent) =>
        validateAgentModel({ config: appConfig, agent, getEndpointModels, reportViolation }),
      loadTools: (toolSignal) =>
        createToolLoader(
          req,
          toolSignal,
          streamId,
          true,
          jobCreatedAt,
          upstreamTokenProvider,
          upstreamTokenProviderResolver,
          runContext?.unattended,
        ),
      loadAgentCopy,
      checkPermission,
      getAppConfig,
      getAccessibleMcpServerNames,
      buildAgentToolContext,
      createProvisionFilesCallback,
      threadStore: subagentThreadTaskStore,
    },
  );

  const agentContextAttachmentsByAgentId = buildAgentContextAttachmentsByAgentId([
    primaryConfig,
    ...agentConfigs.values(),
  ]);

  let endpointConfig = appConfig.endpoints?.[primaryConfig.endpoint];
  if (!isAgentsEndpoint(primaryConfig.endpoint) && !endpointConfig) {
    try {
      endpointConfig = getCustomEndpointConfig({
        endpoint: primaryConfig.endpoint,
        appConfig,
      });
    } catch (err) {
      logger.error(
        '[/api/server/services/Endpoints/agents/initialize.js] Error getting custom endpoint config',
        err,
      );
    }
  }

  const sender = resolveSender({
    agent: primaryConfig,
    specLabel: selectedModelSpec?.label,
    endpointOption: {
      ...endpointOption,
      model: endpointOption.model_parameters.model,
      modelDisplayLabel: endpointConfig?.modelDisplayLabel,
      modelLabel: endpointOption.model_parameters.modelLabel,
    },
  });

  /** History priming uses the user's full ACL-accessible skill set (not
   *  per-agent scoped) because prior turns may reference skills no longer
   *  in any active agent's scope; the ACL check is the security gate. Each
   *  selected Code API deployment receives its own upload, and only session
   *  partitions routed to that deployment receive those storage pointers. */
  const codeExecutionProfiles = collectCodeExecutionProfileRoutes(
    [primaryConfig, ...agentConfigs.values()],
    {
      userId: req.user.id,
      conversationId,
    },
  );
  const handlePrimeInvokedSkills = skillsCapabilityEnabled
    ? (payload, skillNames) =>
        primeInvokedSkillsForProfiles({
          req,
          payload,
          skillNames,
          signal,
          accessibleSkillIds,
          skillAuthoringAvailable: primaryConfig.skillAuthoringAvailable,
          executionProfiles: codeExecutionProfiles,
          ...getSkillToolDeps(),
        })
    : undefined;

  /** Per-agent resolved endpoint token config, keyed by agent id. Built from
   *  `agentToolContexts` (the one map holding every agent, including pure
   *  subagents pruned from `agentConfigs`) so usage billed/emitted for a
   *  connected or subagent on a different custom endpoint is priced with THAT
   *  agent's configured rates instead of the primary's. Every known agent is
   *  recorded — even with an `undefined` config — so the resolver can tell a
   *  known non-custom agent (built-in pricing) from an untagged/unknown one
   *  (primary fallback).
   *  @type {Map<string, import('@librechat/api').EndpointTokenConfig | undefined>} */
  for (const [agentId, ctx] of agentToolContexts) {
    endpointTokenConfigByAgentId.set(agentId, ctx?.endpointTokenConfig);
  }
  /** Price emitted usage per producing agent too, so the streamed/persisted
   *  `metadata.usage.cost` matches the per-agent balance transaction. */
  const { resolveEndpointTokenConfig } = await createAgentTokenConfigResolver({
    agentToolContexts,
    byAgentId: endpointTokenConfigByAgentId,
    fallback: usageCost.endpointTokenConfig,
    appConfig,
    primaryEndpoint: primaryConfig.endpoint,
    userId: req.user?.id,
    tenantId: req.user?.tenantId,
    tokenConfigStore: getLogStores(CacheKeys.TOKEN_CONFIG),
  });
  usageCost.resolveEndpointTokenConfig = resolveEndpointTokenConfig;

  const eventTaskId = readChatTurnState(req).task;
  const eventBinding = readEventBinding(req);
  const eventChildActivity =
    eventBinding?.parentConversationId != null &&
    typeof conversationId === 'string' &&
    conversationId !== '' &&
    typeof eventTaskId === 'string' &&
    eventTaskId !== ''
      ? {
          runId: streamId ?? eventTaskId,
          parentRunId: eventBinding.parentConversationId,
          subagentRunId: eventTaskId,
          subagentType: primaryConfig.id,
          subagentAgentId: primaryConfig.id,
          parentAgentId: eventBinding.parentAgentId,
          publish: (event) =>
            subagentThreadTaskStore.publishTaskActivity(conversationId, eventTaskId, event),
        }
      : null;

  runFileBindings = createRunFileBindings({
    req,
    contexts: agentToolContexts,
    createdAt: jobCreatedAt,
    requestFiles,
    getInputs: () => primaryConfig.currentRequestAttachments,
    artifactPromises,
    emitAttachment: createAttachmentEmitter({ streamId, jobCreatedAt }),
  });
  toolExecuteOptions.runFiles = runFileBindings.session;
  toolExecuteOptions.provisionFiles = runFileBindings.wrapProvision(
    toolExecuteOptions.provisionFiles,
  );
  await primeAttachments([primaryConfig, ...agentConfigs.values()], { signal });

  const eventHandlers = getDefaultHandlers({
    res,
    contentParts,
    stepMap,
    toolInputValidationErrors,
    toolExecuteOptions,
    summarizationOptions,
    aggregateContent,
    toolEndCallback,
    collectedUsage,
    collectedThoughtSignatures,
    streamId,
    jobCreatedAt,
    subagentAggregatorsByToolCallId,
    usageCost,
    contextUsageSink,
    usageEmitSink,
    truncationSink,
    eventChildActivity,
    resolveMcpServerName,
    toolTimingReplayEvents,
  });

  const client = new AgentClient({
    req,
    res,
    sender,
    contentParts,
    stepMap,
    agentConfigs,
    eventHandlers,
    collectedUsage,
    collectedThoughtSignatures,
    aggregateContent,
    artifactPromises,
    primeInvokedSkills: handlePrimeInvokedSkills,
    invokedSkillIdentities,
    agent: primaryConfig,
    spec: endpointOption.spec,
    traceContext: { modelLabel: endpointOption.model_parameters?.modelLabel },
    iconURL: endpointOption.iconURL,
    chatProjectId: endpointOption.chatProjectId,
    ...selectChatMessageAttachments(primaryConfig, isResume),
    currentRequestAttachments: primaryConfig.currentRequestAttachments,
    agentContextAttachmentsByAgentId,
    endpointType: endpointOption.endpointType,
    resendFiles: primaryConfig.resendFiles ?? true,
    excludedFiles: primaryConfig.excludedFiles,
    imageDetail: primaryConfig.imageDetail,
    maxContextTokens: primaryConfig.maxContextTokens,
    endpoint: isEphemeralAgentId(primaryConfig.id) ? primaryConfig.endpoint : EModelEndpoint.agents,
    subagentAggregatorsByToolCallId,
    subagentTasks,
    runFiles: runFileBindings.session,
    sessionReads: createSessionReadTools(req, primaryConfig.id, process.env.JWT_SECRET, db),
    sessionStart: await createSessionStart(
      req,
      {
        agentId: primaryConfig.id,
        conversationId,
        createdAt: jobCreatedAt,
        selected: primaryAgent.tools?.includes(START_SESSION),
        triggered: runContext?.source != null,
      },
      {
        db,
        read: db.getSessionStartState,
        jobs: GenerationJobManager,
        moderationEnabled: isEnabled(process.env.OPENAI_MODERATION),
        getConfig: ({ id, tenantId, role, idOnTheSource }) =>
          getAppConfig({ userId: id, tenantId, role, idOnTheSource, failClosed: true }),
        enqueue: (...args) =>
          require('~/server/services/Agents/triggers').enqueueAgentTrigger(...args),
      },
    ),
    sessionSend: createSessionSend(
      req,
      {
        agentId: primaryConfig.id,
        conversationId,
        createdAt: jobCreatedAt,
        selected: primaryAgent.tools?.includes(SEND_MESSAGE),
        triggered: runContext?.source != null,
      },
      {
        db,
        jobs: GenerationJobManager,
        moderationEnabled: isEnabled(process.env.OPENAI_MODERATION),
        getConfig: ({ id, tenantId, role, idOnTheSource }) =>
          getAppConfig({ userId: id, tenantId, role, idOnTheSource, failClosed: true }),
        queue: {
          methods: db,
          lifecycle: {
            schedule: (...args) =>
              require('~/server/services/Agents/triggers').scheduleAgentQueuedTurn(...args),
            cancel: (...args) =>
              require('~/server/services/Agents/triggers').cancelAgentQueuedTurn(...args),
          },
        },
      },
    ),
    watch: await resolveWatchTools({ user: req.user, agentId: primaryConfig.id, conversationId }),
    sdkFiles: createChatSdkFileSession({
      audit: (event) => logger.warn('[agents:sdk-files]', event),
      host: req.app?.locals?.sdkFileHost,
      req,
      getInputs: () => primaryConfig.currentRequestAttachments,
      loadFiles: (ids) => db.getRunFileCandidates(ids, req.user.tenantId, { storageOnly: true }),
      filterFiles: filterFilesByAgentAccess,
      getStrategyFunctions,
    }),
    /** Resolved endpoint token/pricing config so spending and cost reflect
     *  configured rates for custom-endpoint agents instead of defaults. */
    endpointTokenConfig: primaryConfig.endpointTokenConfig,
    /** Per-agent override of the above for multi-endpoint graphs (connected
     *  agents + subagents); falls back to the primary config when an agent
     *  isn't present or has no configured rates. */
    endpointTokenConfigByAgentId,
    resolveEndpointTokenConfig,
    /** Capture sinks the handlers fill during the run; `sendCompletion` reads
     *  them to persist the breakdown + usage rollup on the response message. */
    contextUsageSink,
    usageEmitSink,
    truncationSink,
    startupTelemetry,
    toolInputValidationErrors,
    jobCreatedAt,
    checkpointNamespace,
    mcpRequestBody: runtimeRequestBody,
  });

  if (streamId) {
    GenerationJobManager.setCollectedUsage(streamId, collectedUsage, jobCreatedAt);
  }

  return { client, userMCPAuthMap };
};

/**
 * Creates an agent initializer whose host may resolve renewable credentials at
 * the execution boundary. The resolver returns a provider closure rather than
 * token material so refresh remains owned by the host integration.
 *
 * @param {object} [dependencies]
 * @param {import('@librechat/api').HostUpstreamTokenProviderResolver} [dependencies.resolveUpstreamTokenProvider]
 * @param {import('@librechat/api').ScheduledMCPBearerHost} [dependencies.scheduledBearerHost]
 */
function createInitializeClient(dependencies = {}) {
  return async (params) => {
    const upstreamTokenProviderResolver = createScheduleUpstreamTokenProviderResolver(
      params.req,
      dependencies.resolveUpstreamTokenProvider,
      params.signal,
      params.executionContext,
    );
    return initializeWithAuthority(
      {
        req: params.req,
        signal: params.signal,
        context: require('~/server/services/MCPRequestContext').getMCPRequestContext(params.req),
        executionContext: params.executionContext,
        restoredJob: params.scheduleJobIdentity,
        approvedToolCalls: params.approvedToolCalls,
      },
      [
        scheduleSubject(
          () => require('~/server/services/Schedules/consent'),
          (identity) =>
            retainScheduleMCPCompletion(
              identity,
              {
                streamId: readChatTurnState(params.req).streamId,
                createdAt: params.jobCreatedAt,
              },
              GenerationJobManager.getJobStore(),
            ),
        ),
        keySubject(() => require('~/server/services/ApiKeys/grants')),
        subscriptionSubject(() => require('~/server/services/Events/subject')),
      ],
      () =>
        initializeWithScheduledMCPBearer(
          {
            req: params.req,
            context: getMCPRequestContext(params.req),
            executionContext: params.executionContext,
            host: dependencies.scheduledBearerHost,
            signal: params.signal,
            streamId: readChatTurnState(params.req).streamId,
            jobCreatedAt: params.jobCreatedAt,
            recordFailure: (input) =>
              require('~/server/services/Schedules').recordMCPToolAuthFailure(input),
            registerSettlement: (input) =>
              require('~/server/services/Schedules').registerMCPSettlement(input),
          },
          () => initializeClientWithProvider({ ...params, upstreamTokenProviderResolver }),
        ),
    );
  };
}

const initializeClient = createInitializeClient();

module.exports = { createInitializeClient, initializeClient };
