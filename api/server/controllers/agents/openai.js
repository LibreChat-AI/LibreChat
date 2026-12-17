const { nanoid } = require('nanoid');
const { logger } = require('@librechat/data-schemas');
const { Callback, formatAgentMessages } = require('@librechat/agents');
const {
  CacheKeys,
  EModelEndpoint,
  ResourceType,
  PermissionBits,
  AgentCapabilities,
} = require('librechat-data-provider');
const { getLogStores } = require('~/cache');
const {
  writeSSE,
  createRun,
  createRemoteExecutionContext,
  resolveChatConversationId,
  applyContextToAgent,
  buildRunToolSet,
  convertMessages,
  buildInitialToolSessions,
  buildAgentContextAttachmentsByAgentId,
  AgentRunEnvelopeError,
  createAgentRunEnvelope,
  createAgentExecutionContext,
  createMCPRuntimeRequestBody,
  loadSkillStates,
  loadSkillAccess,
  sendFinalChunk,
  buildCompletionUsage,
  createSafeUser,
  validateRequest,
  initializeAgent,
  assertAgentModelAllowed,
  prepareRemoteChatPrompt,
  getBalanceConfig,
  injectSkillPrimes,
  extractManualSkills,
  createErrorResponse,
  createFirstChunk,
  withRefusedMCP,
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
  createToolExecuteHandler,
  createOwnedToolEndHandler,
  completeOpenAIToolCalls,
  resolveAgentScopedSkillIds,
  isChatCompletionValidationFailure,
  stripActivityLabelParts,
  executeAgentRun,
  waitForAgentExecutionWrites,
  resolveApiConversationProject,
  projectsAccessFor,
  projectReaderFor,
  resolveAdmittedCodeEnvironmentDecision,
  createTerminalRunErrorObserver,
  getModelEndUsage,
  hasEntityEmbeddings,
  createGeneratedFileQueue,
} = require('@librechat/api');
const {
  contextualizeModelUsage,
  agentLogHandlerObj,
} = require('~/server/controllers/agents/callbacks');
const {
  getAccessibleMcpServerNames,
  isFatalAgentInitializationError,
} = require('~/server/services/ToolService');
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
function createToolLoader({ services, signal, unattended, definitionsOnly = true }) {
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
        streamId: null, // No resumable stream for OpenAI compat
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
 * Send an error response in OpenAI format
 */
function sendErrorResponse(
  res,
  statusCode,
  message,
  type = 'invalid_request_error',
  code = null,
  cause = undefined,
) {
  res.status(statusCode).json(withRefusedMCP(createErrorResponse(message, type, code), cause));
}

/**
 * Runs a validated chat-completions envelope in the current process.
 * The host carries what the run may use and where its answers go; the envelope is the portable
 * run input.
 *
 * @param {import('@librechat/api').ChatCompletionRunEnvelope} envelope
 * @param {import('@librechat/api').RemoteAgentHost<import('@librechat/api').RemoteChatOutput>} host
 */
const executeOpenAIChatCompletion = async (envelope, { services, output }) => {
  const { appConfig } = services;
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

  const responseId = `chatcmpl-${nanoid()}`;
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

  const conversationId = resolveChatConversationId(request);
  /** @type {Promise<import('librechat-data-provider').TAttachment | null>[]} */
  const artifactPromises = [];
  let artifactWritesCovered = false;
  return executeAgentRun({
    envelope,
    runId: responseId,
    conversationId,
    record: services.openRecord({
      runId: responseId,
      agentId,
      entry: 'chat_completions',
      background: false,
    }),
    connection: output.connection,
    /** Conversation delete-all uses the shared owner-admission fence. Remote
     * execution must observe it after durable enrollment and before provider work. */
    isPrincipalActive: db.isSubagentOwnerAdmissible,
    beforeSettle: (execution) => {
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
      return output.executionError(error, context);
    },
    balance: services.balance,
    execute: async (execution, scope) => {
      const agentPromise = getAgent({ id: agentId });
      // Validation may return before this promise is awaited; preserve the original
      // promise for the later await while avoiding an unhandled speculative rejection.
      agentPromise.catch(() => {});
      if (request.conversation_id != null) {
        const project = await resolveApiConversationProject(
          {
            userId: principal.userId,
            tenantId: principal.tenantId,
            conversationId: request.conversation_id,
            rejectSubagentThread: request.store === true,
          },
          {
            getConvo: db.getConvo,
            getChatProject: projectReaderFor({ ...principal, id: principal.userId }, db),
            getProjectFiles: db.getProjectFiles,
            canUseProjects: projectsAccessFor(principal, db),
            projectsConfig: appConfig?.projects,
            logger,
            logPrefix: '[OpenAI API]',
          },
        );
        if (!project.ok) {
          return output.error(
            project.status,
            project.message,
            project.reason === 'server_error' ? 'server_error' : 'invalid_request_error',
          );
        }
        services.publish({
          resolvedConversation: project.conversation,
          chatProjectContext: project.context,
        });
      }

      const agent = await agentPromise;
      if (!agent) {
        return output.error(
          404,
          `Agent not found: ${agentId}`,
          'invalid_request_error',
          'model_not_found',
        );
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
      await services.prepareGrant({ executionContext, signal: execution.signal });

      // Whether the run is refused, rather than run without, an MCP server that does not load.
      await services.resolveMCPStrict();
      // Create tool loader
      const loadToolsForSignal = (signal) =>
        createToolLoader({
          services,
          signal,
          unattended: executionContext.unattended,
        });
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
            userId,
            memoryAvailable,
            getFormattedMemories: db.getFormattedMemories,
            mcpManager,
            configServers,
            user: services.user,
            logger,
          }),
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

      // Every agent's tools have loaded: a strict run refuses here, before its first byte.
      context.mcp = services.checkMCPLoad();
      await scope.admitBalance({
        user: principal.userId,
        appConfig,
        agent: primaryConfig,
        prompt: request.messages,
      });

      const { formattedMessages, initialSummary, indexTokenCountMap, applyContext } =
        await prepareRemoteChatPrompt(
          {
            messages: request.messages,
            primaryConfig,
            handoffAgents: handoffAgentConfigs.values(),
            logger,
          },
          {
            convertMessages,
            files: services.files({
              signal: execution.signal,
              principal,
              primaryConfig,
              recipients: runAgents,
              getOwnedFiles: db.getOwnedFiles,
              getStrategyFunctions,
            }),
            buildRunToolSet,
            formatAgentMessages,
            stripActivityLabelParts,
            injectSkillPrimes,
          },
        );

      // Determine if streaming is enabled (check both request and agent config)
      const streamingDisabled = !!primaryConfig.model_parameters?.disableStreaming;
      const isStreaming = request.stream === true && !streamingDisabled;

      const completion = output.createCompletion({
        request,
        context,
        conversationId,
        streaming: isStreaming,
        signal: execution.signal,
        storage: db,
      });
      const { tracker, projection } = completion;
      // Set up response for streaming
      if (isStreaming) {
        output.beginStream();

        // Send initial chunk with role, and the MCP servers the run goes without
        writeSSE(output.writer, createFirstChunk(context));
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
      const toolEndCallback = output.toolEnd({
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
          const ctx = getToolContext(agentId, childExecution);
          const result = await services.loadTools({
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

      const summarizationConfig = appConfig?.summarization;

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

      // Event handlers for OpenAI-compatible streaming
      const handlers = {
        ...projection.handlers,
        // Text content streaming
        on_message_delta: createHandler((data) => {
          const content = data?.delta?.content;
          if (Array.isArray(content)) {
            for (const part of content) {
              if (part.type === 'text' && part.text) {
                completion.text(part.text);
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
                completion.reasoning(text);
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
        ...(summarizationConfig?.enabled !== false ? output.summarization(isStreaming) : {}),
      };

      // Create and run the agent
      const userId = principal.userId;

      const mcpManager = getMCPManager();
      const configServers = await services.getConfigServers();
      await services.applyContext(
        applyContext,
        {
          runAgents,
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
          buildAgentScopedContext: services.buildScopedContext,
          buildInlineMemoryContext: services.buildMemory,
          applyContextToAgent,
        },
      );
      const initialSessions = buildInitialToolSessions({ agents: runAgents });

      const run = await createRun({
        ...projection.runOptions,
        sdkModelHost: services.sdkModelHost,
        agents: runAgents,
        messages: formattedMessages,
        indexTokenCountMap,
        initialSessions,
        initialSummary,
        runId: responseId,
        summarizationConfig,
        appConfig,
        signal: execution.signal,
        customHandlers: handlers,
        modelCallbacks: createApiModelCallbacks({
          appConfig,
          terminalRunError,
          onTraversalFailure: reportLocatorTraversalFailure,
          resolvedFiles: modelBoundFiles,
        }),
        requestBody: mcpRequestBody,
        user: { ...createSafeUser(services.user), id: userId },
        traceContext: { endpoint: EModelEndpoint.agents },
        tenantId: principal.tenantId,
        granted: services.isGranted(),
        isTemporary: services.isTemporary(),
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

      await completeOpenAIToolCalls(projection, async () => {
        await run.processStream({ messages: formattedMessages }, config, {
          callbacks: {
            [Callback.TOOL_ERROR]: (graph, error, toolId) => {
              logger.error(`[OpenAI API] Tool Error "${toolId}"`, getSafeErrorMetadata(error));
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
            logger.error('[OpenAI API] Error recording usage:', getSafeErrorMetadata(err));
          }),
        );
      });

      const usage = buildCompletionUsage(collectedUsage);

      const result = await completion.complete(usage);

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

        output.json(result);
        logger.debug(
          `[OpenAI API] Response ${responseId} completed in ${duration}ms (non-streaming)`,
        );
      }
    },
  });
};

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
    envelope = createAgentRunEnvelope({
      protocol: 'chat.completions',
      requestId: req.requestId ?? req.id ?? `agent-run-${nanoid()}`,
      receivedAt,
      principal: req.tenantId == null ? req.user : { ...req.user, tenantId: req.tenantId },
      payload: validation.request,
    });
  } catch (error) {
    if (error instanceof AgentRunEnvelopeError) {
      return sendErrorResponse(res, 400, error.message, 'invalid_request_error');
    }
    throw error;
  }

  return executeOpenAIChatCompletion(envelope, remoteAgentPorts.chat(envelope, { req, res }));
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

    const agent = await getAgent({ id: model });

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
  OpenAIChatCompletionController: withChatCompletionOutputAdmission(handleOpenAIChatCompletion),
  ListModelsController,
  GetModelController,
};
