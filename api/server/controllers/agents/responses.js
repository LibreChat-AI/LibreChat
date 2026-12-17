const { nanoid } = require('nanoid');
const { logger } = require('@librechat/data-schemas');
const { Callback } = require('@librechat/agents');
const { EModelEndpoint, ResourceType, PermissionBits } = require('librechat-data-provider');
const {
  createRun,
  applyContextToAgent,
  createRemoteExecutionContext,
  buildInitialToolSessions,
  buildRunToolSet,
  AgentRunEnvelopeError,
  createAgentRunEnvelope,
  createMCPRuntimeRequestBody,
  buildAgentContextAttachmentsByAgentId,
  createSafeUser,
  getBalanceConfig,
  injectSkillPrimes,
  extractManualSkills,
  recordCollectedUsage,
  createSubagentUsageSink,
  getTransactionsConfig,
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
  getSafeErrorMetadata,
  createToolExecuteHandler,
  createOwnedToolEndHandler,
  resolveRecursionLimit,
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
  createTerminalRunErrorObserver,
  announceReply,
  getModelEndUsage,
  createGeneratedFileQueue,
  admitRemoteAgentRun,
  setUpRemoteAgentRun,
} = require('@librechat/api');
const {
  contextualizeModelUsage,
  agentLogHandlerObj,
} = require('~/server/controllers/agents/callbacks');
const { findAccessibleResources } = require('~/server/services/PermissionService');
const { getSkillToolDeps } = require('~/server/services/Endpoints/agents/skillDeps');
const remoteAgentPorts = require('~/server/controllers/agents/remote');
const { resolveConversationTitle } = require('~/server/services/Endpoints/titlePolicy');
const { getMCPManager } = require('~/config');
const db = require('~/models');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');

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
      const admission = await admitRemoteAgentRun(
        {
          envelope,
          conversationId,
          continued:
            request.previous_response_id == null
              ? undefined
              : { conversationId, rejectSubagentThread: true },
          logPrefix: '[Responses API]',
        },
        services,
        remoteAgentPorts.deps,
      );
      if (!admission.ok) {
        const { code, status, message } = admission.error;
        if (code === 'agent_not_found') {
          return output.error(404, `Agent not found: ${agentId}`, 'not_found', 'model_not_found');
        }
        if (code === 'read_only') {
          return output.error(
            409,
            CHILD_THREAD_READ_ONLY_ERROR,
            'invalid_request',
            'conversation_read_only',
          );
        }
        return output.error(
          status,
          message,
          code === 'server_error' ? 'server_error' : 'not_found',
        );
      }
      const { agent, runtime, codeEnvironmentDecision } = admission.value;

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

      const {
        primaryConfig,
        memoryAvailable,
        modelBoundAgents,
        agentToolContexts,
        handoffAgentConfigs,
        runAgents,
        userMCPAuthMap,
        getRoutedToolContext,
        getToolContext,
        resolveEndpointTokenConfig,
      } = await setUpRemoteAgentRun(
        {
          agent,
          runtime,
          envelope,
          executionContext,
          conversationId,
          parentMessageId,
          requestBody: mcpRequestBody,
          manualSkills,
          signal: execution.signal,
          job: responseRuntime.toolContext(execution),
          getMCP: () => ({ mcpManager, configServers }),
          getClientToolNames: () => clientTools.clientToolNames,
          onMCPLoad: (outcomes) => {
            context.mcp = outcomes;
          },
        },
        services,
        remoteAgentPorts.deps,
      );
      const initialSessions = buildInitialToolSessions({ agents: runAgents });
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
