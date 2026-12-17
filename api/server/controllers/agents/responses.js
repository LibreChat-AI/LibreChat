const { nanoid } = require('nanoid');
const { logger } = require('@librechat/data-schemas');
const { Callback } = require('@librechat/agents');
const {
  CacheKeys,
  EModelEndpoint,
  ResourceType,
  PermissionBits,
  AgentCapabilities,
} = require('librechat-data-provider');
const { getLogStores } = require('~/cache');
const {
  createRun,
  applyContextToAgent,
  createRemoteExecutionContext,
  buildInitialToolSessions,
  buildRunToolSet,
  AgentRunEnvelopeError,
  createAgentRunEnvelope,
  createAgentExecutionContext,
  createMCPRuntimeRequestBody,
  buildAgentContextAttachmentsByAgentId,
  createSafeUser,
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
  inspectContent,
  extractAgentContent,
  extractMessageContent,
  extractModelParameterContent,
  extractSkillContent,
  extractToolArgumentContent,
  contentFilterBlockResponse,
  contentFilterUninspectableResponse,
  getBlockedOpaqueFileField,
  getContentTraversalFragments,
  isContentTraversalProtected,
  isContentTraversalLimitError,
  prependContentTraversalFragments,
  createPrivateTextCipher,
  assertModelBoundContent,
  collectModelBoundAgentFiles,
  reportLocatorTraversalFailure,
  hasModelBoundContentProtection,
  createApiModelCallbacks,
  isContentFilterError,
  getSafeErrorMetadata,
  createToolExecuteHandler,
  createOwnedToolEndHandler,
  resolveRecursionLimit,
  resolveAgentScopedSkillIds,
  // Responses API
  buildResponseInputChain,
  loadForegroundResponseHistory,
  createResponseTurn,
  createStoredForegroundResponseReader,
  createResponseAccountingSnapshot,
  withResponsePersistenceErrors,
  GenerationJobManager,
  getPluginHookSource,
  generateResponseId,
  isValidationFailure,
  emitResponseCreated,
  createResponseContext,
  createResponseTracker,
  prepareResponseReasoningPrompt,
  handleResponseReasoningFailure,
  emitResponseInProgress,
  convertInputToMessages,
  extractResponseInputFileContent,
  validateResponseRequest,
  bindStoredClientResults,
  formatResponseMessages,
  prepareRemoteResponsePrompt,
  buildAggregatedResponse,
  buildResponsesUsage,
  createResponseAggregator,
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
  resolveApiConversationProject,
  projectsAccessFor,
  projectReaderFor,
  resolveAdmittedCodeEnvironmentDecision,
  createTerminalRunErrorObserver,
  announceReply,
  getModelEndUsage,
  hasEntityEmbeddings,
  createGeneratedFileQueue,
} = require('@librechat/api');
const {
  contextualizeModelUsage,
  agentLogHandlerObj,
} = require('~/server/controllers/agents/callbacks');
const { isFatalAgentInitializationError } = require('~/server/services/ToolService');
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
const remoteAgentPorts = require('~/server/controllers/agents/remote');
const { filterFilesByAgentAccess } = require('~/server/services/Files/permissions');
const { getAccessibleMcpServerNames } = require('~/server/services/MCP');
const { resolveConversationTitle } = require('~/server/services/Endpoints/titlePolicy');
const { getMCPManager } = require('~/config');
const db = require('~/models');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { getAgent, getVersionedAgent } = remoteAgentPorts.deps;

const filterFilesByRemoteAgentAccess = (params) =>
  filterFilesByAgentAccess({ ...params, resourceType: ResourceType.REMOTE_AGENT });

/**
 * Creates a tool loader function for the agent.
 * @param {Object} runtime
 * @param {import('@librechat/api').RemoteAgentServices} runtime.services
 * @param {AbortSignal} runtime.signal - The abort signal
 * @param {boolean} [runtime.definitionsOnly=true] - When true, returns only serializable
 *   tool definitions without creating full tool instances (for event-driven mode)
 */
function createToolLoader({
  services,
  signal,
  definitionsOnly = true,
  streamId = null,
  jobCreatedAt,
  unattended,
}) {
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
      return await services.loadToolDefinitions({
        agent,
        prefetchRepositoryInstructions,
        signal,
        requestBody,
        tool_resources,
        codeExecutionContext,
        attachedEnvironmentOptOut,
        agentResourceType: ResourceType.REMOTE_AGENT,
        definitionsOnly,
        accessibleMcpServerNames,
        streamId,
        jobCreatedAt,
        unattended,
      });
    } catch (error) {
      if (isFatalAgentInitializationError(error, { signal }) || isContentFilterError(error)) {
        throw error;
      }
      logger.error('Error loading tools for agent ' + agentId, getSafeErrorMetadata(error));
    }
  };
}

/**
 * Convert Open Responses input items to internal messages
 * @param {import('@librechat/api').InputItem[]} input
 * @returns {Array} Internal messages
 */
function convertToInternalMessages(input) {
  return convertInputToMessages(input);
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
 * The host carries what the run may use and where its answers go; the envelope is the portable
 * run input.
 *
 * @param {import('@librechat/api').ResponsesRunEnvelope} envelope
 * @param {import('@librechat/api').RemoteAgentHost<import('@librechat/api').RemoteResponsesOutput>} host
 */
const executeResponse = async (envelope, { services, output }) => {
  const { appConfig } = services;
  const requestStartTime = envelope.receivedAt;
  const request = envelope.payload;
  const { principal } = envelope;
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

  const inputMessages = convertToInternalMessages(
    typeof request.input === 'string' ? request.input : request.input,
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
  return executeAgentRun({
    captureTerminalOutcome: true,
    envelope,
    runId: responseId,
    conversationId,
    record: services.openRecord({
      runId: responseId,
      agentId,
      entry: 'responses',
      background: responseRuntime.background,
    }),
    connection: responseRuntime.connection,
    ...turn.hooks,
    /** Conversation delete-all uses the shared owner-admission fence. Remote
     * execution must observe it after durable enrollment and before provider work. */
    isPrincipalActive: db.isSubagentOwnerAdmissible,
    beforeSettle: (execution, error) => {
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
    handleExecutionError: (error, signal) =>
      handleResponseReasoningFailure(error, output.error, () => {
        terminalRunError.log(error, signal);
        return output.executionError(error);
      }),
    balance: services.balance,
    execute: async (execution, scope) => {
      const agentPromise = getAgent({ id: agentId });
      // Validation may return before this promise is awaited; preserve the original
      // promise for the later await while avoiding an unhandled speculative rejection.
      agentPromise.catch(() => {});
      if (request.previous_response_id != null) {
        const project = await resolveApiConversationProject(
          {
            userId: principal.userId,
            tenantId: principal.tenantId,
            conversationId,
            rejectSubagentThread: true,
          },
          {
            getConvo: db.getConvo,
            getChatProject: projectReaderFor({ ...principal, id: principal.userId }, db),
            getProjectFiles: db.getProjectFiles,
            canUseProjects: projectsAccessFor(principal, db),
            projectsConfig: appConfig?.projects,
            logger,
            logPrefix: '[Responses API]',
          },
        );
        if (!project.ok && project.reason === 'read_only') {
          return output.error(
            409,
            CHILD_THREAD_READ_ONLY_ERROR,
            'invalid_request',
            'conversation_read_only',
          );
        }
        if (!project.ok) {
          return output.error(
            project.status,
            project.message,
            project.reason === 'server_error' ? 'server_error' : 'not_found',
          );
        }
        services.publish({
          resolvedConversation: project.conversation,
          chatProjectContext: project.context,
        });
      }

      const agent = await agentPromise;
      if (!agent) {
        return output.error(404, `Agent not found: ${agentId}`, 'not_found', 'model_not_found');
      }

      const { getEndpointModels } = services;
      await assertAgentModelAllowed({ agent, getEndpointModels });
      services.publish({ turnStartedAt: envelope.receivedAt });
      const { decision: codeEnvironmentDecision, conversation: admittedConversation } =
        await resolveAdmittedCodeEnvironmentDecision({
          appConfig,
          conversation: services.resolvedConversation,
          conversationId,
          requestedMode: request.code_environment_mode,
          requestedSelections: request.code_workspaces,
          readDecision: (id) => db.readAdmittedConvoCodeEnvironmentDecision(principal.userId, id),
        });
      services.publish({ resolvedConversation: admittedConversation });
      const agentRuntime = createAgentExecutionContext({
        user: services.user,
        appConfig,
        requestBody: request,
        turnStartedAt: envelope.receivedAt,
        conversationCreatedAt: services.conversationCreatedAt,
        resolvedConversation: services.resolvedConversation,
        hasResolvedConversation: services.hasResolvedConversation,
        chatProjectContext: services.chatProjectContext,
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
      const mcpRequestBody = createMCPRuntimeRequestBody({
        messageId: responseId,
        conversationId,
        parentMessageId,
        codeEnvironmentMode: codeEnvironmentDecision.mode,
        codeWorkspaces: codeEnvironmentDecision.codeWorkspaces,
      });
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
      await services.prepareGrant({ executionContext, signal: execution.signal });

      // Whether the run is refused, rather than run without, an MCP server that does not load.
      await services.resolveMCPStrict();
      // Create tool loader
      const loadToolsForSignal = (signal) =>
        createToolLoader({
          services,
          ...responseRuntime.toolContext(execution),
          signal,
          unattended: executionContext.unattended,
        });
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
          ? services.resolveToolRoleGrants()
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
      const resolveWebSearchGrant = async () => (await services.resolveToolRoleGrants()).webSearch;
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

      const {
        agentToolContexts,
        handoffAgentConfigs,
        runAgents,
        userMCPAuthMap,
        getRoutedToolContext,
        getToolContext,
      } = await services.discover(
        {
          signal: execution.signal,
          agent,
          primaryConfig,
          endpointOption,
          allowedProviders,
          getEndpointModels,
          loadTools,
          conversationId,
          parentMessageId,
          requestBody: mcpRequestBody,
          codeEnvAvailable,
          fileSearchAvailable,
          resolveWebSearchGrant,
          resolveLinkedInstructions,
          memoryAvailable,
          skillCreateAllowed,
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
          onMCPLoad: (outcomes) => {
            context.mcp = outcomes;
          },
        },
        {
          getAgent,
          getVersionedAgent,
          loadToolsForSignal,
          getAppConfig,
          buildAgentToolContext,
          canAuthorSkillFiles,
          initializeAgent,
          db: dbMethods,
          getEffectivePermissions,
        },
      );
      const { resolveEndpointTokenConfig } = await createAgentTokenConfigResolver({
        agentToolContexts,
        fallback: primaryConfig.endpointTokenConfig,
        appConfig,
        primaryEndpoint: primaryConfig.endpoint,
        userId: services.user?.id,
        tenantId: services.user?.tenantId,
        tokenConfigStore: getLogStores(CacheKeys.TOKEN_CONFIG),
      });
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
      assertModelBoundContent({
        onTraversalFailure: reportLocatorTraversalFailure,
        filters: appConfig?.filters,
        legacyPii: appConfig?.messageFilter?.pii,
        agents: modelBoundAgents,
      });

      const agentContextAttachmentsByAgentId =
        buildAgentContextAttachmentsByAgentId(modelBoundAgents);
      const agentScopedContext = await services.buildScopedContext({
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
          const memoryContext = await services.buildMemory({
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

      // Every agent's tools have loaded: a strict run refuses here, before its first byte.
      context.mcp = services.checkMCPLoad();
      await scope.admitBalance({
        user: principal.userId,
        appConfig,
        agent: primaryConfig,
        prompt: [request.instructions, request.input],
      });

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

      const prompt = await prepareRemoteResponsePrompt(
        {
          primaryConfig,
          handoffAgents: handoffAgentConfigs.values(),
          modelBoundAgents,
          previousMessages,
          submitted,
          input: request.input,
          chain: inputChain.messages,
          store: request.store,
          background: responseRuntime.background,
          conversationId,
          inputMessages,
          appConfig,
          logger,
        },
        {
          files: services.files({
            signal: execution.signal,
            principal,
            primaryConfig,
            recipients: runAgents,
            getOwnedFiles: db.getOwnedFiles,
            getStrategyFunctions,
            getFileCipher: () => createPrivateTextCipher(process.env.CREDS_KEY),
          }),
          buildRunToolSet,
          formatResponseMessages,
          stripActivityLabelParts,
          stripUnusableSummaryParts,
          injectSkillPrimes,
          collectModelBoundAgentFiles,
          assertModelBoundContent,
          reportLocatorTraversalFailure,
        },
      );

      const {
        formattedMessages,
        initialSummary,
        indexTokenCountMap,
        modelBoundFiles,
        storedMessages,
        inputChainMessages,
        reasonState,
      } = prepareResponseReasoningPrompt(prompt, {
        principal,
        primaryConfig,
        runAgents,
        key: process.env.CREDS_KEY,
        request,
        previousMessages,
        appConfig,
        summarizationConfig,
      });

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
        const toolEndCallback = output.streamToolEnd({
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
            const ctx = getToolContext(agentId, childExecution);
            const result = await services.loadTools({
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
            return services.enrichTools({ result, ctx });
          },
          toolEndCallback,
          ...getSkillToolDeps(),
        };

        // Combine handlers
        const handlers = reasonState.wrapHandlers({
          on_message_delta: responsesHandlers.on_message_delta,
          on_reasoning_delta: responsesHandlers.on_reasoning_delta,
          on_run_step: clientTools.wrapRunStep(responsesHandlers.on_run_step),
          on_run_step_delta: clientTools.wrapRunStepDelta(responsesHandlers.on_run_step_delta),
          on_chat_model_end: {
            handle: (event, data, metadata, graph) => {
              responsesHandlers.on_chat_model_end.handle(event, data);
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
            ? output.summarization(actuallyStreaming)
            : {}),
        });

        // Create and run the agent
        const userId = principal.userId;

        const run = await createRun({
          sdkModelHost: services.sdkModelHost,
          ...(await responseRuntime.graphOptions(runAgents)),
          agents: runAgents,
          messages: responseRuntime.graphMessages(formattedMessages),
          indexTokenCountMap,
          initialSummary,
          runId: responseId,
          summarizationConfig,
          appConfig,
          signal: execution.signal,
          customHandlers: handlers,
          initialSessions,
          requestBody: mcpRequestBody,
          user: { ...createSafeUser(services.user), id: userId },
          traceContext: { endpoint: EModelEndpoint.agents },
          tenantId: principal.tenantId,
          granted: services.isGranted(),
          isTemporary: services.isTemporary(),
          modelCallbacks: createApiModelCallbacks({
            appConfig,
            terminalRunError,
            onTraversalFailure: reportLocatorTraversalFailure,
            storedMessages,
            resolvedFiles: modelBoundFiles,
          }),
          clientToolNames: clientTools.clientToolNames,
          /** Bills subagent child-run model calls (reported outside the
           *  streamEvents loop) into the same collectedUsage array. */
          subagentUsageSink: createSubagentUsageSink(collectedUsage),
        });

        if (!run) {
          throw new Error('Failed to create agent run');
        }

        // Process the stream
        const config = {
          runName: 'AgentRun',
          configurable: {
            thread_id: conversationId,
            user_id: userId,
            user: createSafeUser(services.user),
            requestBody: mcpRequestBody,
            ...(userMCPAuthMap != null && { userMCPAuthMap }),
          },
          recursionLimit: resolveRecursionLimit(agentsEConfig, agent),
          signal: execution.signal,
          streamMode: 'values',
          version: 'v2',
        };

        await responseRuntime.processRun(run, { messages: formattedMessages }, config, {
          callbacks: {
            [Callback.TOOL_ERROR]: (graph, error, toolId) => {
              logger.error(`[Responses API] Tool Error "${toolId}"`, getSafeErrorMetadata(error));
            },
          },
        });

        // Record token usage against balance
        const balanceConfig = getBalanceConfig(appConfig);
        const transactionsConfig = getTransactionsConfig(appConfig);
        execution.track(
          recordCollectedUsage(
            {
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
            {
              user: userId,
              conversationId,
              collectedUsage,
              context: 'message',
              messageId: responseId,
              balance: balanceConfig,
              transactions: transactionsConfig,
              model: primaryConfig.model || agent.model_parameters?.model,
              endpointTokenConfig: primaryConfig.endpointTokenConfig,
              resolveEndpointTokenConfig,
            },
          ).catch((err) => {
            logger.error('[Responses API] Error recording usage:', getSafeErrorMetadata(err));
          }),
        );

        const usage = buildResponsesUsage(collectedUsage);

        const accountingSnapshot = snapshotAccounting();
        const finalResponse = prepareStreamResponse(usage, accountingSnapshot);
        reasonState.append(finalResponse, handlerConfig);
        await turn.stage(
          {
            run,
            execution,
            agents: runAgents,
            request: services.turn,
            response: finalResponse,
            conversationId,
            agentId,
            agent,
            codeEnvironmentDecision,
            messages: inputChainMessages,
            parentMessageId,
            visibleOutputTokens: tracker.usage.outputTokens,
            mcpServerNames: tracker.mcpServerNames,
            transport: output.transport({ finalize: finalizeStream, fail: failStream }),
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

        const toolEndCallback = output.toolEnd({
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
            const ctx = getToolContext(agentId, childExecution);
            const result = await services.loadTools({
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
            return services.enrichTools({ result, ctx });
          },
          toolEndCallback,
          ...getSkillToolDeps(),
        };

        const handlers = reasonState.wrapHandlers({
          on_message_delta: aggregatorHandlers.on_message_delta,
          on_reasoning_delta: aggregatorHandlers.on_reasoning_delta,
          on_run_step: clientTools.wrapRunStep(aggregatorHandlers.on_run_step),
          on_run_step_delta: clientTools.wrapRunStepDelta(aggregatorHandlers.on_run_step_delta),
          on_chat_model_end: {
            handle: (event, data, metadata, graph) => {
              aggregatorHandlers.on_chat_model_end.handle(event, data);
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
          ...(summarizationConfig?.enabled !== false ? output.summarization(false) : {}),
        });

        const userId = principal.userId;

        const run = await createRun({
          sdkModelHost: services.sdkModelHost,
          ...(await responseRuntime.graphOptions(runAgents)),
          agents: runAgents,
          messages: responseRuntime.graphMessages(formattedMessages),
          indexTokenCountMap,
          initialSummary,
          runId: responseId,
          summarizationConfig,
          appConfig,
          signal: execution.signal,
          customHandlers: handlers,
          initialSessions,
          requestBody: mcpRequestBody,
          user: { ...createSafeUser(services.user), id: userId },
          traceContext: { endpoint: EModelEndpoint.agents },
          tenantId: principal.tenantId,
          granted: services.isGranted(),
          isTemporary: services.isTemporary(),
          modelCallbacks: createApiModelCallbacks({
            appConfig,
            terminalRunError,
            onTraversalFailure: reportLocatorTraversalFailure,
            storedMessages,
            resolvedFiles: modelBoundFiles,
          }),
          clientToolNames: clientTools.clientToolNames,
          /** Bills subagent child-run model calls (reported outside the
           *  streamEvents loop) into the same collectedUsage array. */
          subagentUsageSink: createSubagentUsageSink(collectedUsage),
        });

        if (!run) {
          throw new Error('Failed to create agent run');
        }

        const config = {
          runName: 'AgentRun',
          configurable: {
            thread_id: conversationId,
            user_id: userId,
            user: createSafeUser(services.user),
            requestBody: mcpRequestBody,
            ...(userMCPAuthMap != null && { userMCPAuthMap }),
          },
          recursionLimit: resolveRecursionLimit(agentsEConfig, agent),
          signal: execution.signal,
          streamMode: 'values',
          version: 'v2',
        };

        await responseRuntime.processRun(run, { messages: formattedMessages }, config, {
          callbacks: {
            [Callback.TOOL_ERROR]: (graph, error, toolId) => {
              logger.error(`[Responses API] Tool Error "${toolId}"`, getSafeErrorMetadata(error));
            },
          },
        });

        // Record token usage against balance
        const balanceConfig = getBalanceConfig(appConfig);
        const transactionsConfig = getTransactionsConfig(appConfig);
        execution.track(
          recordCollectedUsage(
            {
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
            {
              user: userId,
              conversationId,
              collectedUsage,
              context: 'message',
              messageId: responseId,
              balance: balanceConfig,
              transactions: transactionsConfig,
              model: primaryConfig.model || agent.model_parameters?.model,
              endpointTokenConfig: primaryConfig.endpointTokenConfig,
              resolveEndpointTokenConfig,
            },
          ).catch((err) => {
            logger.error('[Responses API] Error recording usage:', getSafeErrorMetadata(err));
          }),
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
        reasonState.append(response);
        await turn.stage(
          {
            run,
            execution,
            agents: runAgents,
            request: services.turn,
            response: response,
            conversationId,
            agentId,
            agent,
            codeEnvironmentDecision,
            messages: inputChainMessages,
            parentMessageId,
            visibleOutputTokens: aggregator.usage.outputTokens,
            mcpServerNames: aggregator.mcpServerNames,
            transport: output.transport(),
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
    envelope = createAgentRunEnvelope({
      protocol: 'responses',
      requestId: req.requestId ?? req.id ?? `agent-run-${nanoid()}`,
      receivedAt,
      principal: req.tenantId == null ? req.user : { ...req.user, tenantId: req.tenantId },
      payload: validation.request,
    });
  } catch (error) {
    if (error instanceof AgentRunEnvelopeError) {
      return sendResponsesErrorResponse(res, 400, error.message, 'invalid_request');
    }
    throw error;
  }

  return executeResponse(envelope, remoteAgentPorts.responses(envelope, { req, res }));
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
  createResponse: withResponsePersistenceErrors(createResponse),
  getResponse,
  listModels,
};
