const { nanoid } = require('nanoid');
const { logger } = require('@librechat/data-schemas');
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
  createRun,
  createRemoteSubagentCodeRouting,
  applyContextToAgent,
  createRemoteExecutionContext,
  buildInitialToolSessions,
  buildRunToolSet,
  AgentRunEnvelopeError,
  createAgentRunEnvelope,
  createRemoteAgentExecutor,
  createRemoteAgentToolLoader,
  createMCPRuntimeRequestBody,
  buildAgentContextAttachmentsByAgentId,
  initializeAgent,
  assertAgentModelAllowed,
  loadSkillStates,
  loadSkillAccess,
  getBalanceConfig,
  injectSkillPrimes,
  extractManualSkills,
  recordCollectedUsage,
  createSubagentUsageSink,
  getTransactionsConfig,
  createAgentTokenConfigResolver,
  resolveSubagentGraphs,
  hasSubagentTargets,
  inspectContent,
  extractAgentContent,
  extractMessageContent,
  extractModelParameterContent,
  extractSkillContent,
  extractToolArgumentContent,
  contentFilterBlockResponse,
  contentFilterUninspectableResponse,
  discoverConnectedAgents,
  getBlockedOpaqueFileField,
  getContentTraversalFragments,
  isContentTraversalProtected,
  isContentTraversalLimitError,
  prependContentTraversalFragments,
  prepareStoredResponseFileTurn,
  assertModelBoundContent,
  collectModelBoundAgentFiles,
  reportLocatorTraversalFailure,
  hasModelBoundContentProtection,
  createApiModelCallbacks,
  isContentFilterError,
  getSafeErrorMetadata,
  getUserFacingProviderError,
  getAgentErrorMetadata,
  createToolExecuteHandler,
  createOwnedToolEndHandler,
  resolveRecursionLimit,
  getRemoteAgentPermissions,
  resolveAgentScopedSkillIds, // Responses API
  buildResponseInputChain,
  loadForegroundResponseHistory,
  createResponseTurn,
  createStoredForegroundResponseReader,
  createResponseAccountingSnapshot,
  withResponsePersistenceErrors,
  createResponseExecutionRuntime,
  GenerationJobManager,
  getPluginHookSource,
  writeDone,
  generateResponseId,
  isValidationFailure,
  emitResponseCreated,
  createResponseContext,
  createResponseTracker,
  createResponseReasoning,
  ResponseReasoningError,
  setupStreamingResponse,
  emitResponseInProgress,
  convertInputToMessages,
  extractResponseInputFileContent,
  validateResponseRequest,
  bindStoredClientResults,
  formatResponseMessages,
  prepareResponseRunPrompt,
  buildAggregatedResponse,
  buildResponsesUsage,
  createResponseAggregator,
  messagesTransport,
  supportsMessagesModel,
  unsupportedMessagesTools,
  sendResponsesErrorResponse,
  createResponsesEventHandlers,
  createAggregatorEventHandlers,
  createClientToolHandoff,
  getLangfuseTraceMessageFields,
  stripActivityLabelParts,
  stripUnusableSummaryParts,
  CHILD_THREAD_READ_ONLY_ERROR,
  executeAgentRun,
  waitForAgentExecutionWrites,
  executeRemoteAgentModel,
  prepareRemoteAgentRun,
  scopeRemoteAgentUser,
  resolveApiConversationProject,
  projectsAccessFor,
  resolveAdmittedCodeEnvironmentDecision,
  createTerminalRunErrorObserver,
  announceReply,
  getModelEndUsage,
  hasEntityEmbeddings,
  createGeneratedFileQueue,
  buildAgentScopedContext,
  buildInlineMemoryContext,
  createRemoteSubagentHooks,
} = require('@librechat/api');
const {
  contextualizeModelUsage,
  agentLogHandlerObj,
} = require('~/server/controllers/agents/callbacks');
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
const { getAccessibleMcpServerNames } = require('~/server/services/MCP');
const { resolveConversationTitle } = require('~/server/services/Endpoints/titlePolicy');
const { getMCPManager } = require('~/config');
const { createRemoteAgentHttpServices } = require('./remoteHost');
const db = require('~/models');

const filterFilesByRemoteAgentAccess = (params) =>
  filterFilesByAgentAccess({ ...params, resourceType: ResourceType.REMOTE_AGENT });

function handleExecutionError({ error, res, appConfig }) {
  const protectionEnabled = hasModelBoundContentProtection(
    appConfig?.filters,
    appConfig?.messageFilter?.pii,
  );
  const errorMessage = getUserFacingProviderError(error, protectionEnabled);

  if (res.headersSent) {
    writeDone(res);
    res.end();
    return;
  }
  if (isContentFilterError(error)) {
    return sendResponsesErrorResponse(
      res,
      error.statusCode,
      error.body.message,
      'invalid_request',
      error.body.error,
    );
  }
  const errorMetadata = getAgentErrorMetadata(error, protectionEnabled);
  const statusCode = errorMetadata?.status ?? 500;
  const errorType = statusCode >= 400 && statusCode < 500 ? 'invalid_request' : 'server_error';
  const errorCode = errorMetadata?.code;
  if (errorCode === undefined) {
    sendResponsesErrorResponse(res, statusCode, errorMessage, errorType);
  } else {
    sendResponsesErrorResponse(res, statusCode, errorMessage, errorType, errorCode);
  }
}

function createProtocolHttpOutput(req, res) {
  return {
    writer: res,
    messages: messagesTransport(res),
    error: (...args) => sendResponsesErrorResponse(res, ...args),
    executionError: (error, appConfig) => handleExecutionError({ error, res, appConfig }),
    beginStream: () => setupStreamingResponse(res),
    json: (value) => res.json(value),
    end: () => res.end(),
    fail: (failure) =>
      sendResponsesErrorResponse(
        res,
        failure.status,
        failure.message,
        'server_error',
        failure.code,
      ),
    createRuntime: (deps) => createResponseExecutionRuntime(req, res, deps),
  };
}

function extractResponseRequestContent(request, messageFragments) {
  const fragments = [
    ...extractAgentContent({ instructions: request.instructions }),
    ...messageFragments,
  ];

  fragments.push(...extractResponseInputFileContent(request.input));

  for (const tool of request.tools ?? []) {
    if (tool?.type !== 'function') {
      continue;
    }
    fragments.push(
      ...extractAgentContent({
        name: tool.name,
        description: tool.description,
      }),
    );
    try {
      fragments.push(...extractToolArgumentContent({ arguments: tool.parameters }));
    } catch (error) {
      if (isContentTraversalLimitError(error)) {
        prependContentTraversalFragments(error, fragments);
      }
      throw error;
    }
  }

  try {
    fragments.push(
      ...extractModelParameterContent({
        metadata: request.metadata,
        response_format: request.text?.format,
        additionalModelRequestFields: {
          user: request.user,
          tool_choice: request.tool_choice,
          reasoning: request.reasoning,
        },
      }),
    );
  } catch (error) {
    if (isContentTraversalLimitError(error)) {
      prependContentTraversalFragments(error, fragments);
    }
    throw error;
  }

  return fragments;
}

/**
 * Load messages from a previous response/conversation
 * @param {string} conversationId - The conversation/response ID
 * @param {string} userId - The user ID
 * @returns {Promise<Array>} Messages from the conversation
 */
async function loadPreviousMessages(conversationId, userId, previousResponseId) {
  return loadForegroundResponseHistory(
    { conversationId, userId, previousResponseId },
    { getMessages: db.getMessages },
  );
}

/**
 * Convert stored messages to Open Responses output format
 * @param {Array} messages - Stored messages
 * @returns {Array} Output items
 */

/**
 * Runs a validated Responses envelope in the current process.
 * Express remains runtime-only state while the envelope is the portable run input.
 *
 * @param {import('@librechat/api').ResponsesRunEnvelope} envelope
 * @param {import('@librechat/api').RemoteAgentHost<import('@librechat/api').RemoteResponsesOutput>} host
 */
const executeResponse = async (envelope, { services, output, lifecycle }) => {
  const appConfig = services.appConfig;
  const requestStartTime = envelope.receivedAt;
  const messagesClient = output.messages;
  const request = envelope.payload;
  const { principal } = envelope;
  // Request-backed tool adapters still observe the validated envelope payload;
  // shared initialization receives the transport-free runtime below.

  if (request.previous_response_id != null && typeof request.previous_response_id !== 'string') {
    return output.error(400, 'previous_response_id must be a string', 'invalid_request');
  }
  const agentId = request.model;
  const manualSkills = extractManualSkills(request);
  const isStreaming = request.stream === true;
  const summarizationConfig = appConfig?.summarization;

  const uninspectableField = getBlockedOpaqueFileField(appConfig?.filters, request.input);
  if (uninspectableField != null) {
    const blockResponse = contentFilterUninspectableResponse(uninspectableField);
    return output.error(400, blockResponse.message, 'invalid_request', blockResponse.error);
  }

  const inputMessages = convertInputToMessages(
    request.input,
    2,
    undefined,
    messagesClient != null,
    messagesClient?.controls.failedTools,
  );
  const messageFragments = [];
  const traversalErrors = [];
  try {
    for (const fragment of extractMessageContent(inputMessages)) {
      messageFragments.push(fragment);
    }
  } catch (error) {
    if (!isContentTraversalLimitError(error)) {
      throw error;
    }
    messageFragments.push(...getContentTraversalFragments(error));
    traversalErrors.push(error);
  }
  let requestFragments;
  try {
    requestFragments = extractResponseRequestContent(request, messageFragments);
  } catch (error) {
    if (!isContentTraversalLimitError(error)) {
      throw error;
    }
    requestFragments = getContentTraversalFragments(error);
    traversalErrors.push(error);
  }
  const contentFinding = inspectContent(
    [...requestFragments, ...(manualSkills ?? []).flatMap((name) => extractSkillContent({ name }))],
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
      'invalid_request',
      isLegacyFilter ? 'message_filter_pii_block' : blockResponse.error,
    );
  }
  const traversalError = traversalErrors.find((error) =>
    isContentTraversalProtected({
      error,
      filters: appConfig?.filters,
      legacyPii: appConfig?.messageFilter?.pii,
      roles: inputMessages.map((message) => message?.role),
    }),
  );
  if (traversalError != null) {
    return output.error(
      traversalError.statusCode,
      traversalError.body.message,
      'invalid_request',
      traversalError.body.error,
    );
  }

  // Generate IDs
  const responseRuntime = output.createRuntime({
    getMessage: db.getMessage,
    generateResponseId,
    jobs: GenerationJobManager,
    pluginHookSource: getPluginHookSource(),
    toolApprovalStorage: db,
    addConvoToolApprovalAllows: db.addConvoToolApprovalAllows,
  });
  const responseId = responseRuntime.responseId;
  const executionContext = createRemoteExecutionContext({
    principal,
    agentId: request.model,
    protocol: 'responses',
    background: responseRuntime.background,
    keyId: services.keyId,
  });
  const terminalRunError = createTerminalRunErrorObserver({
    maxProviderErrorChars: appConfig?.endpoints?.agents?.maxProviderErrorChars,
    logger,
    responseMessageId: responseId,
    source: '[Responses API]',
    protectionEnabled: hasModelBoundContentProtection(
      appConfig?.filters,
      appConfig?.messageFilter?.pii,
    ),
  });
  const context = createResponseContext(request, responseId);

  logger.debug(
    `[Responses API] Request ${responseId} started for agent ${agentId}, stream: ${isStreaming}`,
  );

  const { conversationId, parentMessageId: previousMessageId } =
    await responseRuntime.resolveContinuation(envelope);
  const turn = createResponseTurn({
    runtime: responseRuntime,
    context,
    requestedStore: request.store,
    logger,
  });
  /** @type {Promise<import('librechat-data-provider').TAttachment | null>[]} */
  const artifactPromises = [];
  let artifactWritesCovered = false;
  let sdkFileTurn;
  return executeAgentRun({
    captureTerminalOutcome: true,
    envelope,
    runId: responseId,
    conversationId,
    connection: responseRuntime.connection,
    ...turn.hooks,
    onEnrolled: async (execution) => {
      await turn.hooks.onEnrolled?.(execution);
      await lifecycle?.onEnrolled?.(execution);
    },
    onProviderStarted: lifecycle?.onProviderStarted,
    afterSettle: async (execution, error) => {
      await turn.hooks.afterSettle?.(execution, error);
      await lifecycle?.afterSettle?.(execution, error);
    },
    /** Conversation delete-all uses the shared owner-admission fence. Remote
     * execution must observe it after durable enrollment and before provider work. */
    isPrincipalActive: db.isSubagentOwnerAdmissible,
    beforeSettle: (execution, error) => {
      if (sdkFileTurn) execution.track(sdkFileTurn.session.close());
      if (!artifactWritesCovered && artifactPromises.length > 0) {
        execution.track(
          waitForAgentExecutionWrites(artifactPromises).catch((artifactError) => {
            logger.warn(
              '[Responses API] Error processing artifacts:',
              getSafeErrorMetadata(artifactError),
            );
          }),
        );
      }
      turn.beforeSettle(execution, error);
    },
    handleExecutionError: (error, signal) => {
      terminalRunError.log(error, signal);
      return output.executionError(error, appConfig);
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
              logPrefix: '[Responses API]',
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
      if (!prepared.ok && prepared.reason === 'read_only') {
        return output.error(
          409,
          CHILD_THREAD_READ_ONLY_ERROR,
          'invalid_request',
          'conversation_read_only',
        );
      }
      if (!prepared.ok && prepared.reason === 'model_not_found') {
        return output.error(prepared.status, prepared.message, 'not_found', prepared.reason);
      }
      if (!prepared.ok) {
        return output.error(
          prepared.status,
          prepared.message,
          prepared.reason === 'server_error' ? 'server_error' : 'not_found',
        );
      }
      const {
        agent,
        runtime: agentRuntime,
        environment: { decision: codeEnvironmentDecision, conversation: admittedConversation },
      } = prepared;
      if (messagesClient && !supportsMessagesModel(agent, appConfig?.endpoints?.agents)) {
        return output.error(
          400,
          'Messages requires a host-managed model to enforce max_tokens.',
          'invalid_request',
        );
      }
      services.publishAdmitted(agentRuntime, admittedConversation);

      const mcpRequestBody = createMCPRuntimeRequestBody({
        messageId: responseId,
        conversationId,
        codeEnvironmentMode: codeEnvironmentDecision.mode,
        codeWorkspaces: codeEnvironmentDecision.codeWorkspaces,
      });
      const agentsEConfig = appConfig?.endpoints?.[EModelEndpoint.agents];
      const ordinaryToolCancellationEnabled =
        agentsEConfig?.backgroundTasks?.ordinaryToolCancellation === true;
      const backgroundCompletionResultMaxChars =
        agentsEConfig?.backgroundTasks?.completionResultMaxChars;
      const previousMessages = request.previous_response_id
        ? await loadPreviousMessages(conversationId, principal.userId, previousMessageId)
        : [];
      const submitted = bindStoredClientResults(inputMessages, previousMessages, previousMessageId);
      const inputChain = responseRuntime.inputChain(
        buildResponseInputChain(submitted, previousMessageId, previousMessages),
      );
      const parentMessageId = inputChain.parentMessageId;
      if (request.previous_response_id) {
        assertModelBoundContent({
          onTraversalFailure: reportLocatorTraversalFailure,
          filters: appConfig?.filters,
          legacyPii: appConfig?.messageFilter?.pii,
          storedMessages: previousMessages,
        });
      }

      // Build allowed providers set
      const allowedProviders = new Set(agentsEConfig?.allowedProviders);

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
            ...responseRuntime.toolContext(execution),
            unattended: executionContext.unattended,
          },
          services.loadToolDefinitions,
        );
      const loadTools = loadToolsForSignal(execution.signal);
      const skillDbMethods = getSkillDbMethods();

      // Initialize the agent first to check for disableStreaming
      const endpointOption = {
        endpoint: agent.provider,
        model_parameters: agent.model_parameters ?? {},
      };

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
       * Per-agent tool-execution context map, keyed by agentId. Ensures the
       * ON_TOOL_EXECUTE callback routes each sub-agent's tool calls to the
       * correct toolRegistry / userMCPAuthMap / tool_resources.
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
          useChatProjectContext: true,
          requestBody: mcpRequestBody,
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
              userId: principal.userId,
              memoryAvailable,
              getFormattedMemories: db.getFormattedMemories,
              mcpManager,
              configServers,
              user: services.user,
              logger,
            }),
            getClientToolNames: () => clientTools.clientToolNames,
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
      const { resolveEndpointTokenConfig } = await createAgentTokenConfigResolver({
        agentToolContexts,
        fallback: primaryConfig.endpointTokenConfig,
        appConfig,
        primaryEndpoint: primaryConfig.endpoint,
        userId: services.user?.id,
        tenantId: services.user?.tenantId,
        tokenConfigStore: getLogStores(CacheKeys.TOKEN_CONFIG),
      });
      const runAgents = [primaryConfig, ...handoffAgentConfigs.values()];
      const initialSessions = buildInitialToolSessions({ agents: runAgents });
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
      const mergedMCPAuthMap = discoveredMCPAuthMap ?? primaryConfig.userMCPAuthMap;
      assertModelBoundContent({
        onTraversalFailure: reportLocatorTraversalFailure,
        filters: appConfig?.filters,
        legacyPii: appConfig?.messageFilter?.pii,
        agents: modelBoundAgents,
      });

      const agentContextAttachmentsByAgentId =
        buildAgentContextAttachmentsByAgentId(modelBoundAgents);
      const agentScopedContext = await buildAgentScopedContext({
        appConfig: agentRuntime.appConfig,
        fileTokenLimit: agentRuntime.requestBody.fileTokenLimit,
        agentIds: modelBoundAgents.map(({ id }) => id),
        attachmentsByAgentId: agentContextAttachmentsByAgentId,

        endpoint: primaryConfig.endpoint,
        endpointsByAgentId: new Map(
          modelBoundAgents.map((runAgent) => [runAgent.id, { endpoint: runAgent.endpoint }]),
        ),
      });

      const mcpManager = getMCPManager();
      const configServers = await services.getConfigServers();

      await Promise.all(
        modelBoundAgents.map(async (runAgent) => {
          const memoryContext = await buildInlineMemoryContext({
            cacheScope: agentRuntime,
            agent: runAgent,

            userId: principal.userId,
            memoryAvailable,
            getFormattedMemories: db.getFormattedMemories,
          });
          return applyContextToAgent({
            agent: runAgent,
            agentId: runAgent.id,
            logger,
            mcpManager,
            configServers,
            user: services.user,
            sharedRunContext: [memoryContext, agentScopedContext.get(runAgent.id)]
              .filter(Boolean)
              .join('\n\n'),
          });
        }),
      );

      // Determine if streaming is enabled (check both request and agent config)
      const streamingDisabled = !!primaryConfig.model_parameters?.disableStreaming;
      const actuallyStreaming = isStreaming && !streamingDisabled;

      /** The caller's function tools: declared to the model with no server-side
       *  executor, handed back when the model calls one, and reported on the
       *  response as the subset that was actually applied.
       *
       *  Built once every agent of the run is known, because the interception
       *  matches on tool name across the whole graph: a name a subagent owns
       *  collides exactly as a primary one does. */
      if (messagesClient) {
        const problem = unsupportedMessagesTools(
          messagesClient.controls,
          runAgents,
          modelBoundAgents.reduce((n, agent) => n + (agent.toolDefinitions?.length ?? 0), 0),
        );
        if (problem) return output.error(400, problem, 'invalid_request');
      }
      const clientTools = createClientToolHandoff({
        tools: request.tools,
        agentDefinitions: primaryConfig.toolDefinitions,
        serverDefinitions: modelBoundAgents.flatMap((runAgent) => runAgent.toolDefinitions ?? []),
        responseId,
      });
      if (clientTools.error != null) {
        return output.error(400, clientTools.error, 'invalid_request');
      }
      primaryConfig.toolDefinitions = clientTools.toolDefinitions;
      context.tools = clientTools.appliedTools;

      sdkFileTurn = services.prepareSdkFileTurn?.(agent, principal);
      const fileTurn = await prepareStoredResponseFileTurn({
        input: request.input,
        submitted,
        chain: inputChain.messages,
        history: previousMessages,
        store: request.store === true || responseRuntime.background,
        conversationId,
        groupAssistantParts: messagesClient != null,
        failedTools: messagesClient?.controls.failedTools,
        host: services.fileInputHost({
          signal: execution.signal,
          principal,
          primaryConfig,
          recipients: runAgents,
          selectSdkFiles: sdkFileTurn?.selectFiles,
          getFiles: db.getFiles,
        }),
      });
      let { formattedMessages, initialSummary, indexTokenCountMap, modelBoundFiles } =
        prepareResponseRunPrompt(
          {
            primaryConfig,
            handoffAgents: handoffAgentConfigs.values(),
            modelBoundAgents,
            previousMessages: fileTurn.previousMessages,
            submitted: fileTurn.submitted,
            inputMessages,
            appConfig,
            logger,
          },
          {
            buildRunToolSet,
            formatResponseMessages: messagesClient?.controls.orderedToolTurn
              ? (payload, tools, reasoning) =>
                  formatResponseMessages(payload, tools, reasoning, true)
              : formatResponseMessages,
            stripActivityLabelParts,
            stripUnusableSummaryParts,
            injectSkillPrimes,
            collectModelBoundAgentFiles,
            assertModelBoundContent,
            reportLocatorTraversalFailure,
          },
        );

      const reasonState = createResponseReasoning(
        principal,
        primaryConfig,
        // Detached subagents start from their own task or persisted child transcript.
        // Ordinary handoffs share the prompt and therefore participate in the replay gate.
        runAgents,
        process.env.CREDS_KEY,
        {
          includeEncrypted: request.include?.includes('reasoning.encrypted_content') === true,
          summarization: primaryConfig.summarization ?? summarizationConfig,
          store: request.store === true || request.background === true,
          protectedInput: hasModelBoundContentProtection(
            appConfig?.filters,
            appConfig?.messageFilter?.pii,
          ),
        },
      );
      try {
        const messages = reasonState.prepareProviderPrompt(
          formattedMessages,
          previousMessages,
          request.input,
          request.previous_response_id,
          !initialSummary &&
            !primaryConfig.manualSkillPrimes?.length &&
            !primaryConfig.alwaysApplySkillPrimes?.length,
        );
        if (messages !== formattedMessages) indexTokenCountMap = undefined;
        formattedMessages = messages;
      } catch (error) {
        if (!(error instanceof ResponseReasoningError)) throw error;
        return output.error(error.status, error.message, 'invalid_request', error.code);
      }

      /* Stable for the turn: the primary prime list is fixed once
       `initializeAgent` resolves and is used as the fallback when a
       specific agent context is unavailable. `codeEnvAvailable` is read
       per-agent from the stored tool context (admin cap AND that
       agent's `tools` list includes `execute_code`) — a skills-only
       agent never gains sandbox access even if the admin enabled the
       capability globally. */
      // Create tracker for streaming or aggregator for non-streaming
      const tracker = actuallyStreaming ? createResponseTracker() : null;
      const aggregator = actuallyStreaming ? null : createResponseAggregator();
      responseRuntime.seedAggregator(aggregator);

      const collectedUsage = [];
      const snapshotAccounting = createResponseAccountingSnapshot({
        collectedUsage,
        emittedUsage: [],
        billingEnabled: getTransactionsConfig(appConfig)?.enabled === true,
        billing: {
          pricing: { getMultiplier: db.getMultiplier, getCacheMultiplier: db.getCacheMultiplier },
          getValueKey: db.getValueKey,
          resolveEndpointTokenConfig,
        },
      });

      // Set up response for streaming
      if (actuallyStreaming) {
        output.beginStream();

        // Create handler config
        const handlerConfig = {
          res: output.writer,
          context,
          tracker,
          /* The run terminates a caller-executed call's item itself: the server
             never executes one, so `on_tool_end` cannot. */
          clientToolNames: clientTools.clientToolNames,
          agentToolContexts,
          defaultAgentId: primaryConfig.id,
        };

        // Emit response.created then response.in_progress per Open Responses spec
        emitResponseCreated(handlerConfig);
        emitResponseInProgress(handlerConfig);

        // Create event handlers
        const {
          handlers: responsesHandlers,
          finalizeStream,
          prepareStreamResponse,
          failStream,
          emitClientToolDeferral,
        } = createResponsesEventHandlers(handlerConfig);

        // Collect usage for balance tracking

        // Artifact promises for processing tool outputs
        // Use Responses API-specific callback that emits librechat:attachment events
        const toolEndCallback = services.responseToolEnd({
          tracker,
          artifactPromises,
          queueGeneratedFile: createGeneratedFileQueue({
            agentToolContexts,
            resolvePrimaryAgentId: () => primaryConfig.id,
            resolveExecutionContext: getRoutedToolContext,
          }),
        });

        // Create tool execute options for event-driven tool execution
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
              ...responseRuntime.toolContext(execution),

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

        // Combine handlers
        const handlers = {
          on_message_delta: responsesHandlers.on_message_delta,
          on_reasoning_delta: reasonState.hideSignedDeltas
            ? { handle: () => {} }
            : responsesHandlers.on_reasoning_delta,
          on_run_step: clientTools.wrapRunStep(responsesHandlers.on_run_step),
          on_run_step_delta: clientTools.wrapRunStepDelta(responsesHandlers.on_run_step_delta),
          on_chat_model_end: {
            handle: (event, data, metadata, graph) => {
              reasonState.capture(data?.output, metadata);
              responsesHandlers.on_chat_model_end.handle(event, data);
              messagesClient?.recordFinish(data?.output);
              const usage = getModelEndUsage(data?.output);
              if (usage) {
                const agentContext = graph?.getAgentContext?.(metadata);
                const taggedUsage = contextualizeModelUsage(usage, metadata, agentContext);
                collectedUsage.push(taggedUsage);
              }
            },
          },
          on_tool_end: createOwnedToolEndHandler(toolEndCallback, logger),
          on_run_step_completed: responsesHandlers.on_run_step_completed,
          on_chain_stream: { handle: () => {} },
          on_chain_end: { handle: () => {} },
          on_agent_update: { handle: () => {} },
          on_custom_event: { handle: () => {} },
          /** The deferral answer is emitted as the call's `function_call_output`,
           *  so a caller can tell an answered call from one handed back to it. */
          on_tool_execute: clientTools.wrapToolExecute(
            createToolExecuteHandler(toolExecuteOptions),
            emitClientToolDeferral,
          ),
          on_agent_log: agentLogHandlerObj,
          ...(summarizationConfig?.enabled !== false
            ? services.summarizationHandlers(actuallyStreaming)
            : {}),
        };

        // Create and run the agent
        const userMCPAuthMap = mergedMCPAuthMap;

        const run = await executeRemoteAgentModel(
          {
            principal,
            runtime: agentRuntime,
            conversationId,
            runId: responseId,
            execution,
            model: {
              ...(messagesClient && {
                messageLimits: {
                  maxTokens: request.max_output_tokens,
                  choice: messagesClient.controls.choice,
                  temperature: request.temperature,
                },
              }),
              ...(sdkFileTurn && { sdkFiles: sdkFileTurn.session }),
              sdkModelHost: services.sdkModelHost,
              ...(await responseRuntime.graphOptions(runAgents)),
              agents: runAgents,
              messages: responseRuntime.graphMessages(formattedMessages),
              indexTokenCountMap,
              initialSummary,
              summarizationConfig,
              appConfig,
              customHandlers: handlers,
              initialSessions,
              requestBody: mcpRequestBody,
              granted: services.isGranted(),
              isTemporary: services.isTemporary(),
              modelCallbacks: createApiModelCallbacks({
                appConfig,
                terminalRunError,
                onTraversalFailure: reportLocatorTraversalFailure,
                storedMessages: fileTurn.previousMessages,
                resolvedFiles: modelBoundFiles,
              }),
              clientToolNames: clientTools.clientToolNames,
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
              logger.error(`[Responses API] Tool Error "${toolId}"`, getSafeErrorMetadata(error)),
            trace: lifecycle?.trace,
            onUsageRecorded: lifecycle?.onUsageRecorded,
            onUsageError: (error) =>
              logger.error('[Responses API] Error recording usage:', getSafeErrorMetadata(error)),
            processRun:
              messagesClient?.run(responseRuntime.processRun) ?? responseRuntime.processRun,
          },
          {
            createRun,
            recordCollectedUsage,
            createSubagentUsageSink,
            getBalanceConfig,
            getTransactionsConfig,
          },
        );

        const usage = buildResponsesUsage(collectedUsage);

        const accountingSnapshot = snapshotAccounting();
        const finalResponse = prepareStreamResponse(usage, accountingSnapshot);
        messagesClient?.settle(finalResponse);
        reasonState.append(finalResponse, handlerConfig);
        await turn.stage(
          {
            run,
            execution,
            agents: runAgents,
            request: services.persistenceContext(),
            response: finalResponse,
            conversationId,
            agentId,
            agent,
            codeEnvironmentDecision,
            messages: fileTurn.messages,
            parentMessageId,
            visibleOutputTokens: tracker.usage.outputTokens,
            mcpServerNames: tracker.mcpServerNames,
            transport: {
              type: 'sink',
              publish: (result) => {
                finalizeStream(result.usage ?? undefined, result.accounting, result);
                output.end();
              },
              fail: failStream,
            },
          },
          {
            saveConvo: db.saveConvo,
            saveMessage: db.saveMessage,
            announceReply: announceReply.bind(null, db),
            resolveTitle: resolveConversationTitle,
            traceFields: getLangfuseTraceMessageFields,
          },
        );

        // Register artifact writes before the host drains and publishes the terminal response.
        if (artifactPromises.length > 0) {
          execution.track(
            waitForAgentExecutionWrites(artifactPromises).catch((artifactError) => {
              logger.warn(
                '[Responses API] Error processing artifacts:',
                getSafeErrorMetadata(artifactError),
              );
            }),
          );
          artifactWritesCovered = true;
        }
      } else {
        const aggregatorHandlers = createAggregatorEventHandlers(aggregator, {
          agentToolContexts,
          defaultAgentId: primaryConfig.id,
          clientToolNames: clientTools.clientToolNames,
        });

        // Collect usage for balance tracking

        const toolEndCallback = services.toolEnd({
          artifactPromises,
          ...responseRuntime.toolContext(execution),
          queueGeneratedFile: createGeneratedFileQueue({
            agentToolContexts,
            resolvePrimaryAgentId: () => primaryConfig.id,
            resolveExecutionContext: getRoutedToolContext,
          }),
        });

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
              ...responseRuntime.toolContext(execution),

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

        const handlers = {
          on_message_delta: aggregatorHandlers.on_message_delta,
          on_reasoning_delta: reasonState.hideSignedDeltas
            ? { handle: () => {} }
            : aggregatorHandlers.on_reasoning_delta,
          on_run_step: clientTools.wrapRunStep(aggregatorHandlers.on_run_step),
          on_run_step_delta: clientTools.wrapRunStepDelta(aggregatorHandlers.on_run_step_delta),
          on_chat_model_end: {
            handle: (event, data, metadata, graph) => {
              reasonState.capture(data?.output, metadata);
              aggregatorHandlers.on_chat_model_end.handle(event, data);
              messagesClient?.recordFinish(data?.output);
              const usage = getModelEndUsage(data?.output);
              if (usage) {
                const agentContext = graph?.getAgentContext?.(metadata);
                const taggedUsage = contextualizeModelUsage(usage, metadata, agentContext);
                collectedUsage.push(taggedUsage);
              }
            },
          },
          on_tool_end: createOwnedToolEndHandler(toolEndCallback, logger),
          on_run_step_completed: aggregatorHandlers.on_run_step_completed,
          on_chain_stream: { handle: () => {} },
          on_chain_end: { handle: () => {} },
          on_agent_update: { handle: () => {} },
          on_custom_event: { handle: () => {} },
          on_tool_execute: clientTools.wrapToolExecute(
            createToolExecuteHandler(toolExecuteOptions),
            (callId, output) => aggregator.toolOutputs.set(callId, output),
          ),
          on_agent_log: agentLogHandlerObj,
          ...(summarizationConfig?.enabled !== false ? services.summarizationHandlers(false) : {}),
        };

        const userMCPAuthMap = mergedMCPAuthMap;

        const run = await executeRemoteAgentModel(
          {
            principal,
            runtime: agentRuntime,
            conversationId,
            runId: responseId,
            execution,
            model: {
              ...(messagesClient && {
                messageLimits: {
                  maxTokens: request.max_output_tokens,
                  choice: messagesClient.controls.choice,
                  temperature: request.temperature,
                },
              }),
              ...(sdkFileTurn && { sdkFiles: sdkFileTurn.session }),
              sdkModelHost: services.sdkModelHost,
              ...(await responseRuntime.graphOptions(runAgents)),
              agents: runAgents,
              messages: responseRuntime.graphMessages(formattedMessages),
              indexTokenCountMap,
              initialSummary,
              summarizationConfig,
              appConfig,
              customHandlers: handlers,
              initialSessions,
              requestBody: mcpRequestBody,
              granted: services.isGranted(),
              isTemporary: services.isTemporary(),
              modelCallbacks: createApiModelCallbacks({
                appConfig,
                terminalRunError,
                onTraversalFailure: reportLocatorTraversalFailure,
                storedMessages: fileTurn.previousMessages,
                resolvedFiles: modelBoundFiles,
              }),
              clientToolNames: clientTools.clientToolNames,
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
              logger.error(`[Responses API] Tool Error "${toolId}"`, getSafeErrorMetadata(error)),
            trace: lifecycle?.trace,
            onUsageRecorded: lifecycle?.onUsageRecorded,
            onUsageError: (error) =>
              logger.error('[Responses API] Error recording usage:', getSafeErrorMetadata(error)),
            processRun:
              messagesClient?.run(responseRuntime.processRun) ?? responseRuntime.processRun,
          },
          {
            createRun,
            recordCollectedUsage,
            createSubagentUsageSink,
            getBalanceConfig,
            getTransactionsConfig,
          },
        );

        if (artifactPromises.length > 0) {
          try {
            await waitForAgentExecutionWrites(artifactPromises);
          } catch (artifactError) {
            logger.warn(
              '[Responses API] Error processing artifacts:',
              getSafeErrorMetadata(artifactError),
            );
          }
          artifactWritesCovered = true;
        }

        const response = buildAggregatedResponse(
          context,
          aggregator,
          buildResponsesUsage(collectedUsage),
          snapshotAccounting(),
        );
        messagesClient?.settle(response);
        reasonState.append(response);
        await turn.stage(
          {
            run,
            execution,
            agents: runAgents,
            request: services.persistenceContext(),
            response: response,
            conversationId,
            agentId,
            agent,
            codeEnvironmentDecision,
            messages: fileTurn.messages,
            parentMessageId,
            visibleOutputTokens: aggregator.usage.outputTokens,
            mcpServerNames: aggregator.mcpServerNames,
            transport: { type: 'sink', publish: output.json, fail: output.fail },
          },
          {
            saveConvo: db.saveConvo,
            saveMessage: db.saveMessage,
            announceReply: announceReply.bind(null, db),
            resolveTitle: resolveConversationTitle,
            traceFields: getLangfuseTraceMessageFields,
          },
        );

        const duration = Date.now() - requestStartTime;
        logger.debug(
          `[Responses API] Request ${responseId} completed in ${duration}ms (non-streaming)`,
        );
      }
    },
  });
};

const executeRemoteAgent = createRemoteAgentExecutor({ responses: executeResponse });

/**
 * Open Responses ingress adapter for agents.
 * Authentication and remote-agent authorization have already run in route middleware.
 *
 * POST /v1/responses
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
const createResponse = async (req, res) => {
  const receivedAt = Date.now();
  const validation = validateResponseRequest(req.body, {
    toolSchemaLimits: req.config?.endpoints?.[EModelEndpoint.agents]?.responsesToolSchemaLimits,
  });
  if (isValidationFailure(validation)) {
    return sendResponsesErrorResponse(res, 400, validation.error);
  }

  let envelope;
  try {
    req.user = scopeRemoteAgentUser(req.user, req.tenantId);
    envelope = createAgentRunEnvelope({
      protocol: 'responses',
      requestId: req.requestId ?? req.id ?? `agent-run-${nanoid()}`,
      receivedAt,
      principal: req.user,
      payload: validation.request,
    });
  } catch (error) {
    if (error instanceof AgentRunEnvelopeError) {
      return sendResponsesErrorResponse(res, 400, error.message, 'invalid_request');
    }
    throw error;
  }

  req.body = envelope.payload;
  return executeRemoteAgent(envelope, {
    services: createRemoteAgentHttpServices(req, res),
    output: createProtocolHttpOutput(req, res),
  });
};

/**
 * List available agents as models - GET /v1/models (also works with /v1/responses/models)
 *
 * Returns a list of available agents the user has remote access to.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
const listModels = async (req, res) => {
  try {
    const userId = req.user?.id;
    const userRole = req.user?.role;

    if (!userId) {
      return sendResponsesErrorResponse(res, 401, 'Authentication required', 'auth_error');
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

    // Convert to models format
    const models = agents.map((agent) => ({
      id: agent.id,
      object: 'model',
      created: Math.floor(new Date(agent.createdAt).getTime() / 1000),
      owned_by: agent.author ?? 'librechat',
      // Additional metadata
      name: agent.name,
      description: agent.description,
      provider: agent.provider,
    }));

    res.json({
      object: 'list',
      data: models,
    });
  } catch (error) {
    logger.error('[Responses API] Error listing models:', getSafeErrorMetadata(error));
    sendResponsesErrorResponse(
      res,
      500,
      error instanceof Error ? error.message : 'Failed to list models',
      'server_error',
    );
  }
};

/**
 * Get Response - GET /v1/responses/:id
 *
 * Retrieves a stored response by its ID.
 * The response ID maps to a conversationId in LibreChat's storage.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
const getResponse = createStoredForegroundResponseReader({
  getMessage: db.getMessage,
  getMessages: db.getMessages,
  getConvo: db.getConvo,
  logger,
});

module.exports = {
  executeResponse,
  createResponse: withResponsePersistenceErrors(createResponse),
  getResponse,
  listModels,
};
