const { randomUUID } = require('node:crypto');
const { nanoid } = require('nanoid');
const { logger } = require('@librechat/data-schemas');
const { formatAgentMessages } = require('@librechat/agents');
const {
  CacheKeys,
  hasSubagentCapability,
  EModelEndpoint,
  ResourceType,
  PermissionBits,
  hasPermissions,
  AgentCapabilities,
} = require('librechat-data-provider');
const { getLogStores } = require('~/cache');
const {
  writeSSE,
  createRun,
  createRemoteExecutionContext,
  createChunk,
  createChatCompletionToolProjection,
  createRemoteSubagentCodeRouting,
  applyContextToAgent,
  buildRunToolSet,
  convertMessages,
  buildInitialToolSessions,
  buildAgentScopedContext,
  buildInlineMemoryContext,
  buildAgentContextAttachmentsByAgentId,
  AgentRunEnvelopeError,
  createAgentRunEnvelope,
  createRemoteAgentExecutor,
  createRemoteAgentToolLoader,
  createMCPRuntimeRequestBody,
  loadSkillStates,
  loadSkillAccess,
  sendFinalChunk,
  buildCompletionUsage,
  validateRequest,
  initializeAgent,
  assertAgentModelAllowed,
  prepareOpenAIRunPrompt,
  getBalanceConfig,
  injectSkillPrimes,
  extractManualSkills,
  createErrorResponse,
  withChatCompletionOutputAdmission,
  recordCollectedUsage,
  createSubagentUsageSink,
  getTransactionsConfig,
  createAgentTokenConfigResolver,
  resolveRecursionLimit,
  inspectContent,
  extractMessageContent,
  extractModelParameterContent,
  extractSkillContent,
  contentFilterBlockResponse,
  contentFilterUninspectableResponse,
  discoverConnectedAgents,
  resolveSubagentGraphs,
  hasSubagentTargets,
  getBlockedOpaqueFileField,
  getContentTraversalFragments,
  isContentTraversalProtected,
  isContentTraversalLimitError,
  assertModelBoundContent,
  collectModelBoundAgentFiles,
  reportLocatorTraversalFailure,
  hasModelBoundContentProtection,
  createApiModelCallbacks,
  isContentFilterError,
  getSafeErrorMetadata,
  getUserFacingProviderError,
  getAgentErrorMetadata,
  getRemoteAgentPermissions,
  createToolExecuteHandler,
  createOwnedToolEndHandler,
  buildNonStreamingResponse,
  completeOpenAIToolCalls,
  createOpenAIStreamTracker,
  resolveAgentScopedSkillIds,
  createOpenAIContentAggregator,
  saveStoredChatCompletion,
  ChatStorageError,
  isChatCompletionValidationFailure,
  stripActivityLabelParts,
  executeAgentRun,
  waitForAgentExecutionWrites,
  executeRemoteAgentModel,
  prepareRemoteAgentRun,
  scopeRemoteAgentUser,
  resolveApiConversationProject,
  projectsAccessFor,
  resolveAdmittedCodeEnvironmentDecision,
  createTerminalRunErrorObserver,
  getModelEndUsage,
  hasEntityEmbeddings,
  createGeneratedFileQueue,
  createRemoteSubagentHooks,
} = require('@librechat/api');
const {
  contextualizeModelUsage,
  agentLogHandlerObj,
} = require('~/server/controllers/agents/callbacks');
const { getAccessibleMcpServerNames } = require('~/server/services/ToolService');
const {
  findAccessibleResources,
  getEffectivePermissions,
} = require('~/server/services/PermissionService');
const {
  getSkillToolDeps,
  getSkillDbMethods,
  canAuthorSkillFiles,
  withDeploymentSkillIds,
  buildAgentToolContext,
  resolveMemoryAvailability,
} = require('~/server/services/Endpoints/agents/skillDeps');
const { getAppConfig } = require('~/server/services/Config');
const { checkSessionsAlive, loadCodeApiKey } = require('~/server/services/Files/provision');
const {
  getLinkedInstructionsResolver,
} = require('~/server/services/Endpoints/agents/linkedInstructions');
const { filterFilesByAgentAccess } = require('~/server/services/Files/permissions');
const { getMCPManager } = require('~/config');
const { createRemoteAgentHttpServices } = require('./remoteHost');
const db = require('~/models');

const filterFilesByRemoteAgentAccess = (params) =>
  filterFilesByAgentAccess({ ...params, resourceType: ResourceType.REMOTE_AGENT });

/**
 * Send an error response in OpenAI format
 */
function sendErrorResponse(res, statusCode, message, type = 'invalid_request_error', code = null) {
  res.status(statusCode).json(createErrorResponse(message, type, code));
}

function handleExecutionError({ error, res, context, appConfig }) {
  if (error instanceof ChatStorageError) {
    const body = createErrorResponse(error.message, 'server_error', 'chat_storage_unavailable');
    if (!res.headersSent) return res.status(503).json(body);
    writeSSE(res, body);
    return res.end();
  }
  const protectionEnabled = hasModelBoundContentProtection(
    appConfig?.filters,
    appConfig?.messageFilter?.pii,
  );
  const errorMessage = getUserFacingProviderError(error, protectionEnabled);

  if (res.headersSent) {
    const errorChunk = createChunk(context, { content: `\n\nError: ${errorMessage}` }, 'stop');
    writeSSE(res, errorChunk);
    writeSSE(res, '[DONE]');
    res.end();
    return;
  }
  if (isContentFilterError(error)) {
    return sendErrorResponse(
      res,
      error.statusCode,
      error.body.message,
      'invalid_request_error',
      error.body.error,
    );
  }
  const errorMetadata = getAgentErrorMetadata(error, protectionEnabled);
  const statusCode = errorMetadata?.status ?? 500;
  const errorType =
    statusCode >= 400 && statusCode < 500 ? 'invalid_request_error' : 'server_error';
  const errorCode = errorMetadata?.code ?? null;
  sendErrorResponse(res, statusCode, errorMessage, errorType, errorCode);
}

function createProtocolHttpOutput(res) {
  return {
    writer: res,
    json: (value) => res.json(value),
    end: () => res.end(),
    error: (...args) => sendErrorResponse(res, ...args),
    executionError: (error, context, appConfig) =>
      handleExecutionError({ error, context, appConfig, res }),
    beginStream() {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();
    },
    connection: {
      isClosed: () => res.destroyed === true && res.writableEnded !== true,
      onClose: (listener) => {
        const close = () => {
          if (res.writableEnded !== true) {
            logger.debug('[OpenAI API] Client disconnected, aborting');
            listener();
          }
        };
        res.once('close', close);
        return () => res.off('close', close);
      },
    },
  };
}

/**
 * Runs a validated chat-completions envelope in the current process.
 * Express remains runtime-only state while the envelope is the portable run input.
 *
 * @param {import('@librechat/api').ChatCompletionRunEnvelope} envelope
 * @param {import('@librechat/api').RemoteAgentHost<import('@librechat/api').RemoteChatOutput>} host
 */
const executeOpenAIChatCompletion = async (envelope, { services, output, lifecycle }) => {
  const appConfig = services.appConfig;
  const requestStartTime = envelope.receivedAt;
  const request = envelope.payload;
  const { principal } = envelope;
  const executionContext = createRemoteExecutionContext({
    principal,
    agentId: request.model,
    protocol: 'chat.completions',
    background: false,
    keyId: services.keyId,
  });
  // Request-backed tool adapters still observe the validated envelope payload;
  // shared initialization receives the transport-free runtime below.

  if (request.conversation_id != null && typeof request.conversation_id !== 'string') {
    return output.error(400, 'conversation_id must be a string', 'invalid_request_error');
  }
  const agentId = request.model;
  const manualSkills = extractManualSkills(request);

  const uninspectableField = getBlockedOpaqueFileField(appConfig?.filters, request.messages);
  if (uninspectableField != null) {
    const blockResponse = contentFilterUninspectableResponse(uninspectableField);
    return output.error(400, blockResponse.message, 'invalid_request_error', blockResponse.error);
  }

  const messageFragments = [];
  const traversalErrors = [];
  try {
    for (const fragment of extractMessageContent(request.messages)) {
      messageFragments.push(fragment);
    }
  } catch (error) {
    if (!isContentTraversalLimitError(error)) {
      throw error;
    }
    messageFragments.push(...getContentTraversalFragments(error));
    traversalErrors.push(error);
  }
  try {
    messageFragments.push(...extractModelParameterContent(request));
  } catch (error) {
    if (!isContentTraversalLimitError(error)) {
      throw error;
    }
    messageFragments.push(...getContentTraversalFragments(error));
    traversalErrors.push(error);
  }
  const contentFinding = inspectContent(
    [...messageFragments, ...(manualSkills ?? []).flatMap((name) => extractSkillContent({ name }))],
    {
      filters: appConfig?.filters,
      legacyPii: appConfig?.messageFilter?.pii,
    },
  );
  if (contentFinding != null) {
    const isLegacyFilter = contentFinding.detectorId === 'legacy-pattern';
    const blockResponse = contentFilterBlockResponse(contentFinding);
    return output.error(
      400,
      isLegacyFilter
        ? `Message contains a ${contentFinding.label}. Remove it and try again.`
        : blockResponse.message,
      'invalid_request_error',
      isLegacyFilter ? 'message_filter_pii_block' : blockResponse.error,
    );
  }
  const traversalError = traversalErrors.find((error) =>
    isContentTraversalProtected({
      error,
      filters: appConfig?.filters,
      legacyPii: appConfig?.messageFilter?.pii,
      roles: request.messages.map((message) => message?.role),
    }),
  );
  if (traversalError != null) {
    return output.error(
      traversalError.statusCode,
      traversalError.body.message,
      'invalid_request_error',
      traversalError.body.error,
    );
  }

  const responseId = lifecycle?.runId ?? `chatcmpl-${nanoid()}`;
  const terminalRunError = createTerminalRunErrorObserver({
    maxProviderErrorChars: appConfig?.endpoints?.agents?.maxProviderErrorChars,
    logger,
    responseMessageId: responseId,
    source: '[OpenAI API]',
    protectionEnabled: hasModelBoundContentProtection(
      appConfig?.filters,
      appConfig?.messageFilter?.pii,
    ),
  });
  const created = Math.floor(Date.now() / 1000);

  /** @type {import('@librechat/api').OpenAIResponseContext} — key must be `requestId` to match the type used by createChunk/buildNonStreamingResponse */
  const context = {
    created,
    requestId: responseId,
    model: agentId,
  };

  logger.debug(
    `[OpenAI API] Response ${responseId} started for agent ${agentId}, stream: ${request.stream}`,
  );

  const conversationId =
    request.conversation_id ?? (request.store === true ? randomUUID() : nanoid());
  /** @type {Promise<import('librechat-data-provider').TAttachment | null>[]} */
  const artifactPromises = [];
  let artifactWritesCovered = false;
  let sdkFileTurn;
  return executeAgentRun({
    envelope,
    runId: responseId,
    conversationId,
    connection: output.connection,
    onEnrolled: lifecycle?.onEnrolled,
    onProviderStarted: lifecycle?.onProviderStarted,
    captureTerminalOutcome: lifecycle?.captureTerminalOutcome,
    afterSettle: lifecycle?.afterSettle,
    /** Conversation delete-all uses the shared owner-admission fence. Remote
     * execution must observe it after durable enrollment and before provider work. */
    isPrincipalActive: db.isSubagentOwnerAdmissible,
    beforeSettle: (execution) => {
      if (sdkFileTurn) execution.track(sdkFileTurn.session.close());
      if (!artifactWritesCovered && artifactPromises.length > 0) {
        execution.track(
          waitForAgentExecutionWrites(artifactPromises).catch((artifactError) => {
            logger.warn(
              '[OpenAI API] Error processing artifacts:',
              getSafeErrorMetadata(artifactError),
            );
          }),
        );
      }
    },
    onSettlementError: (error) => {
      logger.error('[OpenAI API] Failed to settle execution:', getSafeErrorMetadata(error));
    },
    handleExecutionError: (error, signal) => {
      terminalRunError.log(error, signal);
      return output.executionError(error, context, appConfig);
    },
    execute: async (execution) => {
      const { getEndpointModels, narrowTools } = services;
      const assertModelAllowed = (agent) => assertAgentModelAllowed({ agent, getEndpointModels });
      const prepared = await prepareRemoteAgentRun(
        envelope,
        {
          conversationId,
          user: services.user,
          appConfig,
          conversationCreatedAt: services.conversationCreatedAt,
          resolvedConversation: services.resolvedConversation,
          chatProjectContext: services.chatProjectContext,
        },
        {
          getAgent: db.getAgent,
          resolveConversation: (owner) =>
            resolveApiConversationProject(owner, {
              getConvo: db.getConvo,
              getChatProject: db.getChatProject,
              getProjectFiles: db.getProjectFiles,
              canUseProjects: projectsAccessFor(principal, db),
              projectsConfig: appConfig?.projects,
              logger,
              logPrefix: '[OpenAI API]',
            }),
          assertModelAllowed,
          resolveEnvironment: (conversation) =>
            resolveAdmittedCodeEnvironmentDecision({
              appConfig,
              conversation,
              conversationId,
              requestedMode: request.code_environment_mode,
              requestedSelections: request.code_workspaces,
              readDecision: (id) =>
                db.readAdmittedConvoCodeEnvironmentDecision(principal.userId, id),
            }),
        },
      );
      if (!prepared.ok) {
        return output.error(
          prepared.status,
          prepared.message,
          prepared.reason === 'server_error' ? 'server_error' : 'invalid_request_error',
          prepared.reason === 'model_not_found' ? 'model_not_found' : null,
        );
      }
      const {
        agent,
        runtime: agentRuntime,
        environment: { decision: codeEnvironmentDecision, conversation: admittedConversation },
      } = prepared;
      services.publishAdmitted(agentRuntime, admittedConversation);

      const parentMessageId = request.parent_message_id ?? null;
      let mcpParentMessageId;
      if (
        typeof request.parent_message_id === 'string' &&
        request.parent_message_id.trim() !== ''
      ) {
        mcpParentMessageId = request.parent_message_id;
      } else if (request.conversation_id == null) {
        mcpParentMessageId = null;
      }
      const mcpRequestBody = createMCPRuntimeRequestBody({
        messageId: responseId,
        conversationId,
        codeEnvironmentMode: codeEnvironmentDecision.mode,
        codeWorkspaces: codeEnvironmentDecision.codeWorkspaces,
        parentMessageId: mcpParentMessageId,
      });

      const agentsEConfig = appConfig?.endpoints?.[EModelEndpoint.agents];
      const allowedProviders = new Set(agentsEConfig?.allowedProviders);
      const ordinaryToolCancellationEnabled =
        agentsEConfig?.backgroundTasks?.ordinaryToolCancellation === true;
      const backgroundCompletionResultMaxChars =
        agentsEConfig?.backgroundTasks?.completionResultMaxChars;

      // Under `remoteApi.integrations.mode: delegated`, a personal key's run may use only
      // the MCP servers and tools its owner granted that key for this agent.
      await services.prepareGrant({
        executionContext,
        signal: execution.signal,
      });

      const loadToolsForSignal = (signal) =>
        createRemoteAgentToolLoader(
          {
            signal,
            unattended: executionContext.unattended,
          },
          services.loadToolDefinitions,
        );
      const loadTools = loadToolsForSignal(execution.signal);

      // Initialize the agent first to check for disableStreaming
      const endpointOption = {
        endpoint: agent.provider,
        model_parameters: agent.model_parameters ?? {},
      };
      const skillDbMethods = getSkillDbMethods();

      const dbMethods = {
        getProjectFiles: db.getProjectFiles,
        getConvoFiles: db.getConvoFiles,
        getConvoExcludedFiles: db.getConvoExcludedFiles,
        getFiles: db.getFiles,
        filterFilesByAgentAccess: filterFilesByRemoteAgentAccess,
        getUserKey: db.getUserKey,
        getMessages: db.getMessages,
        getAccessibleMcpServerNames,
        recordFilesUsage: db.recordFilesUsage,
        getUserKeyValues: db.getUserKeyValues,
        getUserCodeFiles: db.getUserCodeFiles,
        getDeferredProvisionFiles: db.getDeferredProvisionFiles,
        checkSessionsAlive,
        adoptLegacySearchEmbeddings: db.adoptLegacySearchEmbeddings,
        hasEntityEmbeddings,
        loadCodeApiKey,
        getToolFilesByIds: db.getToolFilesByIds,
        getCodeGeneratedFiles: db.getCodeGeneratedFiles,
        listSkillsByAccess: skillDbMethods.listSkillsByAccess,
        listAlwaysApplySkills: skillDbMethods.listAlwaysApplySkills,
        getSkillByName: skillDbMethods.getSkillByName,
        getRoleByName: db.getRoleByName,
      };

      const enabledCapabilities = new Set(agentsEConfig?.capabilities);
      const codeCapabilityEnabled = enabledCapabilities.has(AgentCapabilities.execute_code);
      const fileSearchCapabilityEnabled = enabledCapabilities.has(AgentCapabilities.file_search);
      /** Started before the memory read rather than awaited on its own line, so
       *  the role lookup overlaps that query instead of preceding it. Skipped
       *  when the deployment has both capabilities off — both flags are false
       *  either way, so the read would be pure load on every request. One
       *  lookup answers both. */
      const toolRoleGrants =
        codeCapabilityEnabled || fileSearchCapabilityEnabled
          ? services.resolveToolRoleGrants(db.getRoleByName)
          : null;
      const memoryAvailable = await resolveMemoryAvailability({
        enabledCapabilities,
        memoryConfig: appConfig?.memory,
        user: services.user,
        getRoleByName: db.getRoleByName,
      });
      /** The deployment switch AND the role grant: `initializeAgent` rebuilds
       *  `bash_tool`, `read_file` and the workspace file tools from this flag,
       *  and forwards the code-environment context to their handlers. */
      const codeEnvAvailable = codeCapabilityEnabled && (await toolRoleGrants)?.runCode === true;
      /** The same pairing for the other gated tool, read only by the resend-file
       *  priming: `false` skips re-hydrating prior-turn `file_search` files for
       *  a tool the loader is about to drop. */
      const fileSearchAvailable =
        fileSearchCapabilityEnabled && (await toolRoleGrants)?.fileSearch === true;
      /** Called by `initializeAgent` only when an agent's built provider config
       *  turns native web search on. It reaches the initializer with `runtime`
       *  and no `req`, so this is what lets it join the grants memoized on this
       *  request instead of issuing its own read. */
      const resolveWebSearchGrant = async () =>
        (await services.resolveToolRoleGrants(db.getRoleByName)).webSearch;
      /** Resolves any agent's `instructionsPrompt` link this run encounters — primary
       *  or handoff. No default resolution path, unlike `resolveWebSearchGrant`. */
      const resolveLinkedInstructions = getLinkedInstructionsResolver();
      const skillsCapabilityEnabled = enabledCapabilities.has(AgentCapabilities.skills);
      const ephemeralSkillsToggle = request.ephemeralAgent?.skills === true;
      const { accessibleSkillIds, editableSkillIds, skillCreateAllowed } = await loadSkillAccess(
        { enabled: skillsCapabilityEnabled, userId: principal.userId, role: principal.role },
        {
          findAccessibleResources,
          withDeploymentSkillIds,
          canCreateSkill: services.canCreateSkill,
        },
      );

      const { skillStates, defaultActiveOnShare } = await loadSkillStates({
        userId: principal.userId,
        appConfig,
        getUserById: db.getUserById,
        accessibleSkillIds,
      });

      const primaryScopedSkillIds = resolveAgentScopedSkillIds({
        agent,
        accessibleSkillIds,
        skillsCapabilityEnabled,
        ephemeralSkillsToggle,
      });
      const primaryScopedEditableSkillIds = resolveAgentScopedSkillIds({
        agent,
        accessibleSkillIds: editableSkillIds,
        skillsCapabilityEnabled,
        ephemeralSkillsToggle,
      });

      const primaryConfig = await initializeAgent(
        {
          runtime: agentRuntime,
          narrowTools,
          loadTools,
          requestFiles: [],
          conversationId,
          parentMessageId,
          requestBody: mcpRequestBody,
          agent,
          endpointOption,
          allowedProviders,
          isInitialAgent: true,
          useChatProjectContext: true,
          accessibleSkillIds: primaryScopedSkillIds,
          skillAuthoringAvailable: canAuthorSkillFiles({
            agent,
            scopedEditableSkillIds: primaryScopedEditableSkillIds,
            skillCreateAllowed,
            skillsCapabilityEnabled,
            ephemeralSkillsToggle,
          }),
          codeEnvAvailable,
          fileSearchAvailable,
          resolveWebSearchGrant,
          resolveLinkedInstructions,
          backgroundToolsAvailable: enabledCapabilities.has(AgentCapabilities.run_in_background),
          toolIntentsAvailable: enabledCapabilities.has(AgentCapabilities.tool_intents),
          statefulSessionsAvailable: enabledCapabilities.has(
            AgentCapabilities.stateful_code_sessions,
          ),
          allowedStatefulCodeEnvironments: agentsEConfig?.statefulCodeSessions?.allowedEnvironments,
          memoryAvailable,
          skillStates,
          defaultActiveOnShare,
          manualSkills,
          signal: execution.signal,
        },
        dbMethods,
      );

      /**
       * Per-agent tool-execution context map, keyed by agentId.
       * Needed so the ON_TOOL_EXECUTE callback routes each sub-agent's tool calls
       * to the correct toolRegistry / userMCPAuthMap / tool_resources.
       * @type {Map<string, {
       *   agent: object,
       *   toolRegistry?: import('@librechat/agents').LCToolRegistry,
       *   requestScopedConnections?: import('@librechat/api').RequestScopedMCPConnectionStore,
       *   userMCPAuthMap?: Record<string, Record<string, string>>,
       *   tool_resources?: object,
       *   actionsEnabled?: boolean,
       * }>}
       */
      const agentToolContexts = new Map();
      agentToolContexts.set(
        primaryConfig.id,
        buildAgentToolContext({ agent, config: primaryConfig }),
      );

      let handoffAgentConfigs = new Map();
      let discoveredEdges = [];
      let discoveredMCPAuthMap;
      let skippedAgentIds;
      let codeRouting;
      const getRoutedToolContext = (agentId, childExecution) =>
        codeRouting?.getToolContext(agentId, childExecution);
      const subagentsCapabilityEnabled = hasSubagentCapability([...enabledCapabilities]);
      if (
        primaryConfig.edges?.length ||
        (subagentsCapabilityEnabled && hasSubagentTargets(primaryConfig.subagents))
      ) {
        const discoveryParams = {
          runtime: agentRuntime,
          narrowTools,
          assertModelAllowed,
          publishWorkspaceInheritance: services.publishWorkspaceInheritance,
          signal: execution.signal,
          primaryConfig,
          endpointOption,
          allowedProviders,
          getEndpointModels,
          loadTools,
          requestFiles: [],
          conversationId,
          parentMessageId,
          requestBody: mcpRequestBody,
          useChatProjectContext: true,
          resourceType: ResourceType.REMOTE_AGENT,
          computeAccessibleSkillIds: (handoffAgent) =>
            resolveAgentScopedSkillIds({
              agent: handoffAgent,
              accessibleSkillIds,
              skillsCapabilityEnabled,
              ephemeralSkillsToggle,
            }),
          computeSkillAuthoringAvailable: (handoffAgent) =>
            canAuthorSkillFiles({
              agent: handoffAgent,
              scopedEditableSkillIds: resolveAgentScopedSkillIds({
                agent: handoffAgent,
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
          resolveWebSearchGrant,
          resolveLinkedInstructions,
          backgroundToolsAvailable: enabledCapabilities.has(AgentCapabilities.run_in_background),
          toolIntentsAvailable: enabledCapabilities.has(AgentCapabilities.tool_intents),
          statefulSessionsAvailable: enabledCapabilities.has(
            AgentCapabilities.stateful_code_sessions,
          ),
          allowedStatefulCodeEnvironments: agentsEConfig?.statefulCodeSessions?.allowedEnvironments,
          memoryAvailable,
        };
        const discoveryDeps = {
          getAgent: db.getAgent,
          getVersionedAgent: db.getAgentWithVersionCount,
          loadToolsForSignal,
          ...createRemoteSubagentHooks({
            runtime: agentRuntime,
            skillAccess: {
              accessibleSkillIds,
              editableSkillIds,
              skillsCapabilityEnabled,
              ephemeralSkillsToggle,
              skillStates,
              defaultActiveOnShare,
              listSkillsByAccess: skillDbMethods.listSkillsByAccess,
              listAlwaysApplySkills: skillDbMethods.listAlwaysApplySkills,
              getAccessibleMcpServerNames,
              canAuthorSkillFiles: ({ agent, scopedEditableSkillIds }) =>
                canAuthorSkillFiles({
                  agent,
                  scopedEditableSkillIds,
                  skillCreateAllowed,
                  skillsCapabilityEnabled,
                  ephemeralSkillsToggle,
                }),
            },
            getRunContext: () => ({
              userId: userId,
              memoryAvailable,
              getFormattedMemories: db.getFormattedMemories,
              mcpManager,
              configServers,
              user: services.user,
              logger,
            }),
          }),
          checkPermission: async ({ userId, role, resourceId, requiredPermission }) => {
            const permissions = await getRemoteAgentPermissions(
              { getEffectivePermissions },
              userId,
              role,
              resourceId,
            );
            return hasPermissions(permissions, requiredPermission);
          },
          db: dbMethods,
          onAgentInitialized: (agentId, agent, config, routed) => {
            const toolContext = buildAgentToolContext({ agent, config });
            if (routed) {
              codeRouting.attach(agentToolContexts, {
                ...routed,
                agentId,
                toolContext,
                codeExecutionContext: config.codeExecutionContext,
              });
            } else {
              agentToolContexts.set(agentId, toolContext);
            }
          },
          initializeAgent,
        };
        if (primaryConfig.edges?.length) {
          ({
            agentConfigs: handoffAgentConfigs,
            edges: discoveredEdges,
            skippedAgentIds,
            userMCPAuthMap: discoveredMCPAuthMap,
          } = await discoverConnectedAgents(discoveryParams, discoveryDeps));
        }
        if (subagentsCapabilityEnabled) {
          codeRouting = createRemoteSubagentCodeRouting(discoveryParams, getAppConfig);
          discoveredMCPAuthMap = await resolveSubagentGraphs(
            {
              ...discoveryParams,
              rootConfigs: [primaryConfig, ...handoffAgentConfigs.values()],
              skippedAgentIds,
            },
            { ...discoveryDeps, codeRouting, getAppConfig },
          );
        }
      }

      primaryConfig.edges = discoveredEdges;
      const runAgents = [primaryConfig, ...handoffAgentConfigs.values()];
      const { resolveEndpointTokenConfig } = await createAgentTokenConfigResolver({
        agentToolContexts,
        fallback: primaryConfig.endpointTokenConfig,
        appConfig,
        primaryEndpoint: primaryConfig.endpoint,
        userId: services.user?.id,
        tenantId: services.user?.tenantId,
        tokenConfigStore: getLogStores(CacheKeys.TOKEN_CONFIG),
      });
      const modelBoundAgentsById = new Map();
      const pendingModelBoundAgents = [...runAgents];
      for (let index = 0; index < pendingModelBoundAgents.length; index++) {
        const runAgent = pendingModelBoundAgents[index];
        if (!runAgent?.id || modelBoundAgentsById.has(runAgent.id)) {
          continue;
        }
        modelBoundAgentsById.set(runAgent.id, runAgent);
        for (const subagent of runAgent.subagentAgentConfigs?.values?.() ?? []) {
          pendingModelBoundAgents.push(subagent);
        }
        for (const graph of runAgent.subagentGraphConfigs ?? []) {
          pendingModelBoundAgents.push(...graph.memberConfigs);
        }
      }
      const modelBoundAgents = [...modelBoundAgentsById.values()];
      const manualSkillPrimes = primaryConfig.manualSkillPrimes;
      const alwaysApplySkillPrimes = primaryConfig.alwaysApplySkillPrimes;
      const modelBoundFiles = collectModelBoundAgentFiles(modelBoundAgents);
      assertModelBoundContent({
        onTraversalFailure: reportLocatorTraversalFailure,
        filters: appConfig?.filters,
        legacyPii: appConfig?.messageFilter?.pii,
        submittedMessages: request.messages,
        agents: modelBoundAgents,
        skills: [...(manualSkillPrimes ?? []), ...(alwaysApplySkillPrimes ?? [])],
        files: modelBoundFiles,
      });

      sdkFileTurn = services.prepareSdkFileTurn?.(agent, principal);
      const inputFiles = await services.chatInputFiles(request.messages, {
        principal,
        primaryConfig,
        recipients: runAgents,
        selectSdkFiles: sdkFileTurn?.selectFiles,
        getFiles: db.getFiles,
      });

      // Determine if streaming is enabled (check both request and agent config)
      const streamingDisabled = !!primaryConfig.model_parameters?.disableStreaming;
      const isStreaming = request.stream === true && !streamingDisabled;

      // Create tracker for streaming or aggregator for non-streaming
      const tracker = isStreaming ? createOpenAIStreamTracker() : null;
      const aggregator =
        isStreaming && request.store !== true ? null : createOpenAIContentAggregator();
      // Set up response for streaming
      if (isStreaming) {
        output.beginStream();
        // Send initial chunk with role
        const initialChunk = createChunk(context, { role: 'assistant' });
        writeSSE(output.writer, initialChunk);
      }

      // Create handler config for OpenAI streaming (only used when streaming)
      const handlerConfig = isStreaming
        ? {
            writer: output.writer,
            context,
            tracker,
          }
        : null;

      const collectedUsage = [];
      const toolEndCallback = services.toolEnd({
        artifactPromises,
        streamId: null,
        queueGeneratedFile: createGeneratedFileQueue({
          agentToolContexts,
          resolvePrimaryAgentId: () => primaryConfig.id,
          resolveExecutionContext: getRoutedToolContext,
        }),
      });

      /* Stable for the turn: the primary prime list is fixed once
       `initializeAgent` resolves and is used as the fallback when a
       specific agent context is unavailable. `codeEnvAvailable` is read
       per-agent from the stored tool context (admin cap AND that
       agent's `tools` list includes `execute_code`) — a skills-only
       agent never gains sandbox access even if the admin enabled the
       capability globally. */
      const toolExecuteOptions = {
        runSignal: execution.signal,
        foregroundRunId: responseId,
        ordinaryToolCancellation: ordinaryToolCancellationEnabled,
        backgroundCompletionResultMaxChars,
        provisionFiles: services.provisionFiles({
          agentToolContexts,
          resolvePrimaryAgentId: () => primaryConfig.id,
          resolveExecutionContext: getRoutedToolContext,
        }),
        loadTools: async (
          toolNames,
          agentId,
          _configurable,
          callerCapabilityProjection,
          runSignal,
          childExecution,
        ) => {
          const ctx =
            getRoutedToolContext(agentId, childExecution) ??
            agentToolContexts.get(agentId) ??
            agentToolContexts.get(primaryConfig.id) ??
            {};
          const result = await services.loadToolsForExecution({
            unattended: executionContext.unattended,
            agentResourceType: ResourceType.REMOTE_AGENT,
            conversationId,
            requestBody: mcpRequestBody,
            toolNames,
            agent: ctx.agent ?? agent,
            signal: runSignal,
            toolRegistry: ctx.toolRegistry,
            callerCapabilityProjection,
            backgroundToolNames: ctx.backgroundToolNames,
            intentToolNames: ctx.intentToolNames,
            mcpAvailableTools: ctx.mcpAvailableTools,
            requestScopedConnections: ctx.requestScopedConnections,
            userMCPAuthMap: ctx.userMCPAuthMap,
            tool_resources: ctx.tool_resources,
            actionsEnabled: ctx.actionsEnabled,
            accessibleMcpServerNames: ctx.accessibleMcpServerNames,
          });
          return services.enrichTools({
            result,

            ctx,
          });
        },
        toolEndCallback,
        ...getSkillToolDeps(),
      };

      const summarizationConfig = appConfig?.summarization;

      const { formattedMessages, initialSummary, indexTokenCountMap, applyContext } =
        prepareOpenAIRunPrompt(
          {
            messages: request.messages,
            primaryConfig,
            handoffAgents: handoffAgentConfigs.values(),
            logger,
          },
          {
            convertMessages: (messages) => convertMessages(messages, inputFiles),
            buildRunToolSet,
            formatAgentMessages,
            stripActivityLabelParts,
            injectSkillPrimes,
          },
        );

      /**
       * Create a simple handler that processes data
       */
      const createHandler = (processor) => ({
        handle: (_event, data) => {
          if (processor) {
            processor(data);
          }
        },
      });

      /**
       * Stream text content in OpenAI format
       */
      const streamText = (text) => {
        if (!text) {
          return;
        }
        if (isStreaming) {
          aggregator?.addText(text);
          tracker.addText();
          writeSSE(output.writer, createChunk(context, { content: text }));
        } else {
          aggregator.addText(text);
        }
      };

      /**
       * Stream reasoning content in OpenAI format (OpenRouter convention)
       */
      const streamReasoning = (text) => {
        if (!text) {
          return;
        }
        if (isStreaming) {
          aggregator?.addReasoning(text);
          tracker.addReasoning();
          writeSSE(output.writer, createChunk(context, { reasoning: text }));
        } else {
          aggregator.addReasoning(text);
        }
      };

      const projection = createChatCompletionToolProjection({
        streaming: isStreaming,
        signal: execution.signal,
        tracker,
        aggregator,
        writer: output.writer,
        context,
        include: request.include,
        retainResults: request.store === true ? true : undefined,
      });

      // Event handlers for OpenAI-compatible streaming
      const handlers = {
        ...projection.handlers,
        // Text content streaming
        on_message_delta: createHandler((data) => {
          const content = data?.delta?.content;
          if (Array.isArray(content)) {
            for (const part of content) {
              if (part.type === 'text' && part.text) {
                streamText(part.text);
              }
            }
          }
        }),

        // Reasoning/thinking content streaming
        on_reasoning_delta: createHandler((data) => {
          const content = data?.delta?.content;
          if (Array.isArray(content)) {
            for (const part of content) {
              const text = part.think || part.text;
              if (text) {
                streamReasoning(text);
              }
            }
          }
        }),

        // Usage tracking
        on_chat_model_end: {
          handle: (_event, data, metadata, graph) => {
            const usage = getModelEndUsage(data?.output);
            if (usage) {
              const agentContext = graph?.getAgentContext?.(metadata);
              const taggedUsage = contextualizeModelUsage(usage, metadata, agentContext);
              collectedUsage.push(taggedUsage);
            }
          },
        },
        // Use proper ToolEndHandler for processing artifacts (images, file citations, code output)
        on_tool_end: createOwnedToolEndHandler(toolEndCallback, logger),
        on_chain_stream: createHandler(),
        on_chain_end: createHandler(),
        on_agent_update: createHandler(),
        on_agent_log: agentLogHandlerObj,
        on_custom_event: createHandler(),
        on_tool_execute: createToolExecuteHandler(toolExecuteOptions),
        ...(summarizationConfig?.enabled !== false
          ? services.summarizationHandlers(isStreaming)
          : {}),
      };

      // Create and run the agent
      const userId = principal.userId;

      // Extract merged userMCPAuthMap (needed for MCP tool connections across
      // the primary and any discovered handoff sub-agents)
      const userMCPAuthMap = discoveredMCPAuthMap ?? primaryConfig.userMCPAuthMap;

      const mcpManager = getMCPManager();
      const configServers = await services.getConfigServers();
      await applyContext(
        {
          runAgents,
          runtime: agentRuntime,
          userId,
          memoryAvailable,
          getFormattedMemories: db.getFormattedMemories,
          mcpManager,
          configServers,
          user: services.user,
          logger,
        },
        {
          buildAgentContextAttachmentsByAgentId,
          buildAgentScopedContext,
          buildInlineMemoryContext,
          applyContextToAgent,
        },
      );
      const initialSessions = buildInitialToolSessions({ agents: runAgents });

      await executeRemoteAgentModel(
        {
          principal,
          runtime: agentRuntime,
          conversationId,
          runId: responseId,
          execution,
          model: {
            ...projection.runOptions,
            ...(sdkFileTurn && { sdkFiles: sdkFileTurn.session }),
            sdkModelHost: services.sdkModelHost,
            agents: runAgents,
            messages: formattedMessages,
            indexTokenCountMap,
            initialSessions,
            initialSummary,
            summarizationConfig,
            appConfig,
            customHandlers: handlers,
            modelCallbacks: createApiModelCallbacks({
              appConfig,
              terminalRunError,
              onTraversalFailure: reportLocatorTraversalFailure,
              resolvedFiles: modelBoundFiles,
            }),
            requestBody: mcpRequestBody,
            granted: services.isGranted(),
            isTemporary: services.isTemporary(),
          },
          messages: formattedMessages,
          userMCPAuthMap,
          recursionLimit: resolveRecursionLimit(agentsEConfig, agent),
          usage: {
            collectedUsage,
            model: primaryConfig.model || agent.model_parameters?.model,
            endpointTokenConfig: primaryConfig.endpointTokenConfig,
            resolveEndpointTokenConfig,
          },
          accounting: {
            spendTokens: db.spendTokens,
            spendStructuredTokens: db.spendStructuredTokens,
            pricing: {
              getMultiplier: db.getMultiplier,
              getCacheMultiplier: db.getCacheMultiplier,
            },
            bulkWriteOps: {
              insertMany: db.bulkInsertTransactions,
              updateBalance: db.updateBalance,
            },
          },
          onToolError: (error, toolId) =>
            logger.error(`[OpenAI API] Tool Error "${toolId}"`, getSafeErrorMetadata(error)),
          trace: lifecycle?.trace,
          onUsageRecorded: lifecycle?.onUsageRecorded,
          onUsageError: (error) =>
            logger.error('[OpenAI API] Error recording usage:', getSafeErrorMetadata(error)),
          withToolOutput: (work) => completeOpenAIToolCalls(projection, work),
        },
        {
          createRun,
          recordCollectedUsage,
          createSubagentUsageSink,
          getBalanceConfig,
          getTransactionsConfig,
        },
      );

      const usage = buildCompletionUsage(collectedUsage);

      const completion =
        aggregator &&
        buildNonStreamingResponse(
          context,
          aggregator.getText(),
          aggregator.getReasoning(),
          tracker?.toolCalls ?? aggregator.toolCalls,
          usage,
          true,
          projection.response(),
        );
      if (request.store === true)
        await saveStoredChatCompletion(
          services.persistenceContext(),
          conversationId,
          request.messages,
          completion,
          {
            saveMessage: db.saveMessage,
            saveConvo: db.saveConvo,
            reserveChatPublication: db.reserveChatPublication,
            acknowledgeChatPublication: db.acknowledgeChatPublication,
            renewChatPublication: db.renewChatPublication,
            reconcileChatPublication: db.reconcileChatPublication,
          },
          execution.signal,
        );

      // Finalize response
      const duration = Date.now() - requestStartTime;
      if (isStreaming) {
        sendFinalChunk(handlerConfig, 'stop', usage, true);
        output.end();
        logger.debug(`[OpenAI API] Response ${responseId} completed in ${duration}ms (streaming)`);

        // The HTTP response is complete, while destructive cleanup still waits for artifacts.
        if (artifactPromises.length > 0) {
          execution.track(
            waitForAgentExecutionWrites(artifactPromises).catch((artifactError) => {
              logger.warn(
                '[OpenAI API] Error processing artifacts:',
                getSafeErrorMetadata(artifactError),
              );
            }),
          );
          artifactWritesCovered = true;
        }
      } else {
        // For non-streaming, wait for artifacts before sending response
        if (artifactPromises.length > 0) {
          try {
            await waitForAgentExecutionWrites(artifactPromises);
          } catch (artifactError) {
            logger.warn(
              '[OpenAI API] Error processing artifacts:',
              getSafeErrorMetadata(artifactError),
            );
          }
          artifactWritesCovered = true;
        }

        output.json(completion);
        logger.debug(
          `[OpenAI API] Response ${responseId} completed in ${duration}ms (non-streaming)`,
        );
      }
    },
  });
};

const executeRemoteAgent = createRemoteAgentExecutor({
  'chat.completions': executeOpenAIChatCompletion,
});

/**
 * OpenAI-compatible chat completions ingress adapter for agents.
 * Authentication and remote-agent authorization have already run in route middleware.
 *
 * POST /v1/chat/completions
 */
const handleOpenAIChatCompletion = async (req, res) => {
  const receivedAt = Date.now();
  const validation = validateRequest(req.body, { admitsWorkspaceDecisions: true });
  if (isChatCompletionValidationFailure(validation)) {
    return sendErrorResponse(res, 400, validation.error);
  }

  let envelope;
  try {
    req.user = scopeRemoteAgentUser(req.user, req.tenantId);
    envelope = createAgentRunEnvelope({
      protocol: 'chat.completions',
      requestId: req.requestId ?? req.id ?? `agent-run-${nanoid()}`,
      receivedAt,
      principal: req.user,
      payload: validation.request,
    });
  } catch (error) {
    if (error instanceof AgentRunEnvelopeError) {
      return sendErrorResponse(res, 400, error.message, 'invalid_request_error');
    }
    throw error;
  }

  req.body = envelope.payload;
  return executeRemoteAgent(envelope, {
    services: createRemoteAgentHttpServices(req, res),
    output: createProtocolHttpOutput(res),
  });
};

/**
 * List available agents as models (filtered by remote access permissions)
 *
 * GET /v1/models
 */
const ListModelsController = async (req, res) => {
  try {
    const userId = req.user?.id;
    const userRole = req.user?.role;

    if (!userId) {
      return sendErrorResponse(res, 401, 'Authentication required', 'auth_error');
    }

    // Find agents the user has remote access to (VIEW permission on REMOTE_AGENT)
    const accessibleAgentIds = await findAccessibleResources({
      userId,
      role: userRole,
      resourceType: ResourceType.REMOTE_AGENT,
      requiredPermissions: PermissionBits.VIEW,
    });

    // Get the accessible agents
    let agents = [];
    if (accessibleAgentIds.length > 0) {
      agents = await db.getAgentModelSummaries(accessibleAgentIds);
    }

    const models = agents.map((agent) => ({
      id: agent.id,
      object: 'model',
      created: Math.floor(new Date(agent.createdAt || Date.now()).getTime() / 1000),
      owned_by: 'librechat',
      permission: [],
      root: agent.id,
      parent: null,
      // LibreChat extensions
      name: agent.name,
      description: agent.description,
      provider: agent.provider,
    }));

    res.json({
      object: 'list',
      data: models,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Failed to list models';
    logger.error('[OpenAI API] Error listing models:', getSafeErrorMetadata(error));
    sendErrorResponse(res, 500, errorMessage, 'server_error');
  }
};

/**
 * Get a specific model/agent (with remote access permission check)
 *
 * GET /v1/models/:model
 */
const GetModelController = async (req, res) => {
  try {
    const { model } = req.params;
    const userId = req.user?.id;
    const userRole = req.user?.role;

    if (!userId) {
      return sendErrorResponse(res, 401, 'Authentication required', 'auth_error');
    }

    const agent = await db.getAgent({ id: model });

    if (!agent) {
      return sendErrorResponse(
        res,
        404,
        `Model not found: ${model}`,
        'invalid_request_error',
        'model_not_found',
      );
    }

    // Check if user has remote access to this agent
    const accessibleAgentIds = await findAccessibleResources({
      userId,
      role: userRole,
      resourceType: ResourceType.REMOTE_AGENT,
      requiredPermissions: PermissionBits.VIEW,
    });

    const hasAccess = accessibleAgentIds.some((id) => id.toString() === agent._id.toString());

    if (!hasAccess) {
      return sendErrorResponse(
        res,
        403,
        `No remote access to model: ${model}`,
        'permission_error',
        'access_denied',
      );
    }

    res.json({
      id: agent.id,
      object: 'model',
      created: Math.floor(new Date(agent.createdAt || Date.now()).getTime() / 1000),
      owned_by: 'librechat',
      permission: [],
      root: agent.id,
      parent: null,
      // LibreChat extensions
      name: agent.name,
      description: agent.description,
      provider: agent.provider,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Failed to get model';
    logger.error('[OpenAI API] Error getting model:', getSafeErrorMetadata(error));
    sendErrorResponse(res, 500, errorMessage, 'server_error');
  }
};

module.exports = {
  executeOpenAIChatCompletion,
  OpenAIChatCompletionController: withChatCompletionOutputAdmission(handleOpenAIChatCompletion),
  ListModelsController,
  GetModelController,
};
