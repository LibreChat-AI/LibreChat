import { nanoid } from 'nanoid';
import { logger } from '@librechat/data-schemas';
import { formatAgentMessages } from '@librechat/agents';
import type {
  EventHandler,
  ModelEndData,
  MessageDeltaEvent,
  ReasoningDeltaEvent,
} from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import type {
  RemoteAgentDeps,
  RemoteAgentHost,
  RemoteChatOutput,
  RemoteRunFileTurn,
  RemoteToolEndOptions,
} from './ports';
import type { ContentTraversalLimitError, TextContentFragment } from '~/protection';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { RemoteSdkFileTurn } from '../remoteSdk/attachments';
import type { RemoteFailureAgent } from '../failures/remote';
import type { ChatCompletionRunEnvelope } from '../envelope';
import type { OpenAIResponseContext } from '../openai/types';
import type { MessageDeltaData } from '../openai/handlers';
import type { OpenAIRunContextParams } from './prompt';
import type { RemoteRun, RemoteRunStep } from './run';
import {
  inspectContent,
  extractSkillContent,
  extractMessageContent,
  getBlockedOpaqueFileField,
  isContentTraversalProtected,
  getContentTraversalFragments,
  isContentTraversalLimitError,
  extractModelParameterContent,
  contentFilterUninspectableResponse,
} from '~/protection';
import {
  writeSSE,
  sendFinalChunk,
  createFirstChunk,
  buildCompletionUsage,
  completeOpenAIToolCalls,
} from '../openai/handlers';
import {
  createRemoteRun,
  createRemoteMeter,
  createRemoteToolOptions,
  createRemoteUsageSettlement,
} from './run';
import {
  assertModelBoundContent,
  hasModelBoundContentProtection,
} from '~/middleware/modelBoundContent';
import { buildInitialToolSessions, collectCodeExecutionProfileRoutes } from '../codeFilesSession';
import { createOwnedToolEndHandler, createToolExecuteHandler } from '../handlers';
import { createApiModelCallbacks, getMessageFilterPii } from '../policy';
import { contentFilterBlockResponse } from '~/middleware/contentFilter';
import { createGeneratedFileQueue } from '~/files/provision/callback';
import { createRemoteExecutionContext } from '../authority/context';
import { stripActivityLabelParts } from '../activityLabels/wiring';
import { extractManualSkills, injectSkillPrimes } from '../skills';
import { collectModelBoundAgentFiles } from '../hitl/inspection';
import { reportLocatorTraversalFailure } from '~/app/metrics';
import { resolveChatConversationId } from '../openai/output';
import { keepStartNotes, startStored } from '../hooks/start';
import { showSentReasoning } from '../openai/sentReasoning';
import { createRemoteRunFailure } from '../failures/remote';
import { createMCPRuntimeRequestBody } from '~/mcp/request';
import { waitForAgentExecutionWrites } from './lifecycle';
import { admitRemoteMessage, withNotes } from './message';
import { shouldReplayReasoningContent } from '../run';
import { getSafeErrorMetadata } from '~/utils/errors';
import { convertMessages } from '../openai/service';
import { joinSkillScopes } from '~/agents/plugins';
import { prepareRemoteChatPrompt } from './prompt';
import { collectTurnSkills } from '../skillFiles';
import { admitRemoteAgentRun } from './admission';
import { withArticle } from '~/protection/label';
import { applyContextToAgent } from '../context';
import { resolveA2ARequestTurn } from '../a2a';
import { setUpRemoteAgentRun } from './setup';
import { getModelEndUsage } from '../usage';
import { buildRunToolSet } from '../tools';
import { createRunTasks } from './tasks';
import { executeAgentRun } from './host';

const LOG_PREFIX = '[OpenAI API]';

/** This package's functions behind a Chat Completions run, replaceable by a test. */
export interface RemoteChatHelpers {
  writeSSE: typeof writeSSE;
  inspectContent: typeof inspectContent;
  sendFinalChunk: typeof sendFinalChunk;
  convertMessages: typeof convertMessages;
  createRemoteRun: typeof createRemoteRun;
  executeAgentRun: typeof executeAgentRun;
  buildRunToolSet: typeof buildRunToolSet;
  createFirstChunk: typeof createFirstChunk;
  injectSkillPrimes: typeof injectSkillPrimes;
  extractSkillContent: typeof extractSkillContent;
  extractManualSkills: typeof extractManualSkills;
  admitRemoteAgentRun: typeof admitRemoteAgentRun;
  setUpRemoteAgentRun: typeof setUpRemoteAgentRun;
  applyContextToAgent: typeof applyContextToAgent;
  buildCompletionUsage: typeof buildCompletionUsage;
  getSafeErrorMetadata: typeof getSafeErrorMetadata;
  extractMessageContent: typeof extractMessageContent;
  assertModelBoundContent: typeof assertModelBoundContent;
  createRemoteToolOptions: typeof createRemoteToolOptions;
  stripActivityLabelParts: typeof stripActivityLabelParts;
  createToolExecuteHandler: typeof createToolExecuteHandler;
  buildInitialToolSessions: typeof buildInitialToolSessions;
  createOwnedToolEndHandler: typeof createOwnedToolEndHandler;
  getBlockedOpaqueFileField: typeof getBlockedOpaqueFileField;
  contentFilterBlockResponse: typeof contentFilterBlockResponse;
  isContentTraversalProtected: typeof isContentTraversalProtected;
  createRemoteUsageSettlement: typeof createRemoteUsageSettlement;
  createRemoteExecutionContext: typeof createRemoteExecutionContext;
  getContentTraversalFragments: typeof getContentTraversalFragments;
  isContentTraversalLimitError: typeof isContentTraversalLimitError;
  extractModelParameterContent: typeof extractModelParameterContent;
  contentFilterUninspectableResponse: typeof contentFilterUninspectableResponse;
}

interface ChatRefusal {
  status: number;
  message: string;
  code: string;
}

/** Checks what the caller submitted against the deployment's content filters. */
function refuseSubmittedContent(
  request: ChatCompletionRunEnvelope['payload'],
  manualSkills: string[] | undefined,
  appConfig: AppConfig | undefined,
  helpers: RemoteChatHelpers,
): ChatRefusal | undefined {
  const legacyPii = getMessageFilterPii(appConfig);
  const uninspectableField = helpers.getBlockedOpaqueFileField(
    appConfig?.filters,
    request.messages,
  );
  if (uninspectableField != null) {
    const { message, error } = helpers.contentFilterUninspectableResponse(uninspectableField);
    return { status: 400, message, code: error };
  }

  const messageFragments: TextContentFragment[] = [];
  const traversalErrors: ContentTraversalLimitError[] = [];
  try {
    for (const fragment of helpers.extractMessageContent(request.messages)) {
      messageFragments.push(fragment);
    }
  } catch (error) {
    if (!helpers.isContentTraversalLimitError(error)) {
      throw error;
    }
    messageFragments.push(...helpers.getContentTraversalFragments(error));
    traversalErrors.push(error);
  }
  try {
    messageFragments.push(...helpers.extractModelParameterContent(request));
  } catch (error) {
    if (!helpers.isContentTraversalLimitError(error)) {
      throw error;
    }
    messageFragments.push(...helpers.getContentTraversalFragments(error));
    traversalErrors.push(error);
  }
  const contentFinding = helpers.inspectContent(
    [
      ...messageFragments,
      ...(manualSkills ?? []).flatMap((name) => helpers.extractSkillContent({ name })),
    ],
    { filters: appConfig?.filters, legacyPii },
  );
  if (contentFinding != null) {
    const isLegacyFilter = contentFinding.detectorId === 'legacy-pattern';
    const blockResponse = helpers.contentFilterBlockResponse(contentFinding);
    return {
      status: 400,
      message: isLegacyFilter
        ? `Message contains ${withArticle(contentFinding.label)}. Remove it and try again.`
        : blockResponse.message,
      code: isLegacyFilter ? 'message_filter_pii_block' : blockResponse.error,
    };
  }
  const traversalError = traversalErrors.find((error) =>
    helpers.isContentTraversalProtected({
      error,
      filters: appConfig?.filters,
      legacyPii,
      roles: request.messages.map((message) => message?.role),
    }),
  );
  if (traversalError != null) {
    const { statusCode, body } = traversalError;
    return { status: statusCode, message: body.message, code: body.error };
  }
}

/** Handles an event whose data one of this run's handlers reads, or ignores it. */
function createHandler(processor?: (data: MessageDeltaData | undefined) => void): EventHandler {
  return {
    handle: (_event, data: MessageDeltaEvent | ReasoningDeltaEvent) => {
      processor?.(data);
    },
  };
}

/**
 * Runs a Chat Completions envelope. The host carries what the run may use and where its answers
 * go; the envelope is the portable run input.
 */
export async function runRemoteChat(
  envelope: ChatCompletionRunEnvelope,
  { services, output }: RemoteAgentHost<RemoteChatOutput>,
  deps: RemoteAgentDeps,
  helpers: RemoteChatHelpers = {
    writeSSE,
    inspectContent,
    sendFinalChunk,
    convertMessages,
    createRemoteRun,
    executeAgentRun,
    buildRunToolSet,
    createFirstChunk,
    injectSkillPrimes,
    extractSkillContent,
    extractManualSkills,
    admitRemoteAgentRun,
    setUpRemoteAgentRun,
    applyContextToAgent,
    buildCompletionUsage,
    getSafeErrorMetadata,
    extractMessageContent,
    assertModelBoundContent,
    createRemoteToolOptions,
    stripActivityLabelParts,
    createToolExecuteHandler,
    buildInitialToolSessions,
    createOwnedToolEndHandler,
    getBlockedOpaqueFileField,
    contentFilterBlockResponse,
    isContentTraversalProtected,
    createRemoteUsageSettlement,
    createRemoteExecutionContext,
    getContentTraversalFragments,
    isContentTraversalLimitError,
    extractModelParameterContent,
    contentFilterUninspectableResponse,
  },
): Promise<void> {
  const { appConfig } = services;
  const { principal, payload: request, receivedAt } = envelope;
  const agentId = request.model;
  const executionContext = helpers.createRemoteExecutionContext({
    principal,
    agentId,
    protocol: 'chat.completions',
    background: false,
    keyId: services.keyId,
  });
  if (request.conversation_id != null && typeof request.conversation_id !== 'string') {
    return output.error(400, 'conversation_id must be a string', 'invalid_request_error');
  }
  const manualSkills = helpers.extractManualSkills(request);
  const refusal = refuseSubmittedContent(request, manualSkills, appConfig, helpers);
  if (refusal) {
    return output.error(refusal.status, refusal.message, 'invalid_request_error', refusal.code);
  }

  const legacyPii = getMessageFilterPii(appConfig);
  const responseId = `chatcmpl-${nanoid()}`;
  const failure = createRemoteRunFailure({
    maxProviderErrorChars: appConfig?.endpoints?.agents?.maxProviderErrorChars,
    logger,
    responseId,
    source: LOG_PREFIX,
    proxy: services.proxy,
    protectionEnabled: hasModelBoundContentProtection(appConfig?.filters, legacyPii),
  });

  const context: OpenAIResponseContext = {
    created: Math.floor(Date.now() / 1000),
    requestId: responseId,
    model: agentId,
  };

  logger.debug(
    `${LOG_PREFIX} Response ${responseId} started for agent ${agentId}, stream: ${request.stream}`,
  );

  const conversationId = resolveChatConversationId(request);
  const artifactPromises: RemoteToolEndOptions['artifactPromises'] = [];
  let artifactWritesCovered = false;
  let failureAgents: readonly RemoteFailureAgent[] = [];
  let hasVideo = false;
  let sdkFiles: RemoteSdkFileTurn | undefined;
  let runFileTurn: RemoteRunFileTurn | undefined;
  let isSpent: RemoteRun['isSpent'] | undefined;
  const waitForArtifacts = () =>
    waitForAgentExecutionWrites(artifactPromises).catch((error) => {
      logger.warn(`${LOG_PREFIX} Error processing artifacts:`, helpers.getSafeErrorMetadata(error));
    });
  return helpers.executeAgentRun<void>({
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
    isPrincipalActive: deps.db.isSubagentOwnerAdmissible,
    release: async () => {
      await Promise.all([sdkFiles?.session.close(), runFileTurn?.close()]);
    },
    beforeSettle: (execution) => {
      if (!artifactWritesCovered && artifactPromises.length > 0) {
        execution.track(waitForArtifacts());
      }
    },
    onSettlementError: (error) => {
      logger.error(
        `${LOG_PREFIX} Failed to settle execution:`,
        helpers.getSafeErrorMetadata(error),
      );
    },
    handleExecutionError: (error, signal) => {
      failure.log(error, signal);
      const told = failure.describe(error, failureAgents, hasVideo);
      return output.executionError(error, told, isSpent?.() === true);
    },
    balance: services.balance,
    execute: async (execution, scope) => {
      const admission = await helpers.admitRemoteAgentRun(
        {
          envelope,
          conversationId,
          continued:
            request.conversation_id == null
              ? undefined
              : {
                  conversationId: request.conversation_id,
                  rejectSubagentThread: request.store === true,
                },
          logPrefix: LOG_PREFIX,
        },
        services,
        deps,
      );
      if (!admission.ok) {
        const { error } = admission;
        if (error.code === 'agent_not_found') {
          return output.error(
            404,
            `Agent not found: ${agentId}`,
            'invalid_request_error',
            'model_not_found',
          );
        }
        return output.error(
          error.status,
          error.message,
          error.code === 'server_error' ? 'server_error' : 'invalid_request_error',
        );
      }
      const { agent, runtime, codeEnvironmentDecision } = admission.value;
      const asked = await admitRemoteMessage(
        {
          messages: request.messages,
          userId: principal.userId,
          sessionId: conversationId,
          start:
            request.conversation_id == null
              ? { isDue: async () => true }
              : startStored(deps.db, principal.userId, conversationId),
        },
        { filters: appConfig?.filters, messageFilter: { pii: legacyPii } },
      );
      if (!asked.ok) {
        const { message, code } = asked.body;
        return output.error(asked.status, message, 'invalid_request_error', code);
      }
      /** The caller sends the history, which does not have what plugins said. */
      const pluginContext =
        request.conversation_id != null
          ? await keepStartNotes(
              asked.pluginContext ?? [],
              [],
              () => deps.db.findStartNotes(principal.userId, conversationId),
              { filters: appConfig?.filters, messageFilter: { pii: legacyPii } },
            )
          : asked.pluginContext;
      const a2aTurn = resolveA2ARequestTurn(agent, appConfig?.endpoints?.agents, request);

      const parentMessageId = request.parent_message_id ?? null;
      let mcpParentMessageId: string | null | undefined;
      if (
        typeof request.parent_message_id === 'string' &&
        request.parent_message_id.trim() !== ''
      ) {
        mcpParentMessageId = request.parent_message_id;
      } else if (request.conversation_id == null) {
        mcpParentMessageId = null;
      }
      const requestBody = createMCPRuntimeRequestBody({
        messageId: responseId,
        conversationId,
        codeEnvironmentMode: codeEnvironmentDecision.mode,
        codeWorkspaces: codeEnvironmentDecision.codeWorkspaces,
        parentMessageId: mcpParentMessageId,
      });

      const { temperature, top_p, presence_penalty, frequency_penalty } = request;
      const limits = [request.max_completion_tokens, request.max_tokens].filter(
        (limit) => limit != null,
      );
      const modelParameters = await services.resolveParameters({
        agent,
        caller: {
          top_p,
          temperature,
          presence_penalty,
          frequency_penalty,
          max_tokens: limits.length > 0 ? Math.min(...limits) : undefined,
          effort: request.reasoning_effort,
        },
      });
      const setup = await helpers.setUpRemoteAgentRun(
        {
          agent,
          modelParameters,
          runtime,
          envelope,
          executionContext,
          conversationId,
          parentMessageId,
          requestBody,
          manualSkills,
          signal: execution.signal,
          getMCP: () => ({ mcpManager, configServers }),
          onMCPLoad: (outcomes) => {
            context.mcp = outcomes;
          },
        },
        services,
        deps,
      );
      const {
        primaryConfig,
        memories,
        modelBoundAgents,
        agentToolContexts,
        handoffAgentConfigs,
        accessibleSkillIds,
        runAgents,
        getRoutedToolContext,
      } = setup;
      failureAgents = modelBoundAgents;
      const modelBoundFiles = collectModelBoundAgentFiles(modelBoundAgents);
      const replaysReasoning = modelBoundAgents.some(shouldReplayReasoningContent);
      const submittedMessages = replaysReasoning
        ? showSentReasoning(request.messages)
        : request.messages;
      helpers.assertModelBoundContent({
        onTraversalFailure: reportLocatorTraversalFailure,
        filters: appConfig?.filters,
        legacyPii,
        submittedMessages,
        agents: modelBoundAgents,
        skills: [
          ...(primaryConfig.manualSkillPrimes ?? []),
          ...(primaryConfig.alwaysApplySkillPrimes ?? []),
        ],
        files: modelBoundFiles,
      });

      // Every agent's tools have loaded: a strict run refuses here, before its first byte.
      context.mcp = services.checkMCPLoad();
      await scope.admitBalance({
        user: principal.userId,
        appConfig,
        agent: primaryConfig,
        prompt: submittedMessages,
      });

      sdkFiles = services.openSdkFiles(agent);
      runFileTurn = services.openRunFiles(agent);
      const { formattedMessages, initialSummary, indexTokenCountMap, applyContext, ...prompt } =
        await prepareRemoteChatPrompt(
          {
            messages: request.messages,
            pluginContext,
            replaysReasoning,
            onSkillPrimed: setup.turnUsage?.skill,
            primaryConfig,
            handoffAgents: handoffAgentConfigs.values(),
            appConfig: { filters: appConfig?.filters, messageFilter: { pii: legacyPii } },
            logger,
          },
          {
            assertModelBoundContent: helpers.assertModelBoundContent,
            convertMessages: helpers.convertMessages,
            files: services.files({
              signal: execution.signal,
              principal,
              primaryConfig,
              recipients: runAgents,
              getOwnedFiles: runFileTurn?.getOwnedFiles ?? deps.db.getOwnedFiles,
              getStrategyFunctions: deps.getStrategyFunctions,
              selectSdkFiles: sdkFiles?.selectFiles,
              selectRunFiles: runFileTurn?.selectFiles,
            }),
            buildRunToolSet: helpers.buildRunToolSet,
            formatAgentMessages,
            stripActivityLabelParts: helpers.stripActivityLabelParts,
            injectSkillPrimes: helpers.injectSkillPrimes,
          },
        );
      hasVideo = prompt.hasVideo;

      const mcpManager = deps.getMCPManager();
      const configServers: OpenAIRunContextParams['configServers'] =
        await services.getConfigServers();
      await services.applyContext(
        applyContext,
        {
          runAgents,
          readMemories: memories.read,
          mcpManager,
          configServers,
          user: services.user,
          logger,
        },
        {
          buildAgentScopedContext: services.buildScopedContext,
          applyContextToAgent: helpers.applyContextToAgent,
        },
      );
      // The instructions now include memories and files. Blocked content is refused here, before
      // the stream opens, so that the caller gets an HTTP status.
      helpers.assertModelBoundContent({
        onTraversalFailure: reportLocatorTraversalFailure,
        filters: appConfig?.filters,
        legacyPii,
        agents: modelBoundAgents,
      });

      // Determine if streaming is enabled (check both request and agent config)
      const parameters = primaryConfig.model_parameters;
      const streamingDisabled =
        parameters != null && 'disableStreaming' in parameters && !!parameters.disableStreaming;
      const isStreaming = request.stream === true && !streamingDisabled;

      const completion = output.createCompletion({
        request,
        context,
        conversationId,
        streaming: isStreaming,
        signal: execution.signal,
      });
      const { tracker, projection } = completion;
      const messages = withNotes(request.messages, asked.pluginContext);
      if (isStreaming) {
        output.beginStream();

        // Send initial chunk with role, and the MCP servers the run goes without
        helpers.writeSSE(output.writer, helpers.createFirstChunk(context));
      }

      const collectedUsage: UsageMetadata[] = [];
      const meter = createRemoteMeter(request, setup, services, deps);
      const runFiles = runFileTurn?.bind({
        contexts: agentToolContexts,
        createdAt: execution.createdAt,
        artifactPromises,
        emitAttachment: output.attachments(),
      });
      const toolEndCallback = output.toolEnd({
        artifactPromises,
        streamId: null,
        queueGeneratedFile: createGeneratedFileQueue({
          agentToolContexts,
          resolvePrimaryAgentId: () => primaryConfig.id,
          resolveExecutionContext: getRoutedToolContext,
          resolveSharedContext: (id, child) => runFiles?.getContext(id ?? primaryConfig.id, child),
        }),
      });

      const step: RemoteRunStep = {
        runId: responseId,
        agent,
        setup,
        runtime,
        runFiles,
        execution,
        principal,
        executionContext,
        conversationId,
        requestBody,
        logPrefix: LOG_PREFIX,
        tasks: createRunTasks({
          runId: responseId,
          userId: principal.userId,
          conversationId,
          signal: execution.signal,
          agents: runAgents,
          appConfig,
        }),
      };
      const toolExecuteOptions = helpers.createRemoteToolOptions(
        step,
        toolEndCallback,
        services,
        deps,
      );

      const handlers: Record<string, EventHandler> = {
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
          handle: (_event, data: ModelEndData, metadata, graph) => {
            const usage = getModelEndUsage(data?.output);
            if (usage) {
              const agentContext = graph?.getAgentContext?.(metadata);
              const used = deps.contextualizeModelUsage(usage, metadata, agentContext);
              collectedUsage.push(used);
              meter?.add(used, { output: data?.output, runId: responseId });
            }
          },
        },
        // Use proper ToolEndHandler for processing artifacts (images, file citations, code output)
        on_tool_end: helpers.createOwnedToolEndHandler(toolEndCallback, logger),
        on_chain_stream: createHandler(),
        on_chain_end: createHandler(),
        on_agent_update: createHandler(),
        on_agent_log: deps.agentLogHandler,
        on_custom_event: createHandler(),
        on_tool_execute: helpers.createToolExecuteHandler(toolExecuteOptions),
        ...(appConfig?.summarization?.enabled !== false ? output.summarization(isStreaming) : {}),
      };

      const turnSkills = await services.primeSkills({
        ...collectTurnSkills(primaryConfig),
        signal: execution.signal,
        agentId: primaryConfig.id,
        ...joinSkillScopes(accessibleSkillIds, runAgents),
        executionProfiles: collectCodeExecutionProfileRoutes(runAgents, {
          userId: principal.userId,
          conversationId,
        }),
      });
      const initialSessions = helpers.buildInitialToolSessions({
        agents: runAgents,
        skillSessions: turnSkills.initialSessions,
      });

      const run = await helpers.createRemoteRun(
        {
          ...step,
          messages: formattedMessages,
          indexTokenCountMap,
          initialSummary,
          initialSessions,
          handlers,
          modelCallbacks: createApiModelCallbacks({
            appConfig: { filters: appConfig?.filters, messageFilter: { pii: legacyPii } },
            terminalRunError: failure,
            onTraversalFailure: reportLocatorTraversalFailure,
            resolvedFiles: modelBoundFiles,
            onAllowed: completion.ask && (() => completion.ask?.(execution, messages)),
          }),
          collectedUsage,
          meter,
          ...(request.store === true && { subagents: new Map() }),
          options: { ...projection.runOptions, a2aTurn },
          sdkFiles: sdkFiles?.session,
          settlement: helpers.createRemoteUsageSettlement(step, services, deps, collectedUsage),
        },
        services,
      );
      isSpent = run.isSpent;
      const ending = await completeOpenAIToolCalls(projection, run.execute);
      context.refusedCalls = run.readRefusals();
      /** The protocol has no reason of its own for the steps of an agent. */
      const finish = ending === 'step_limit' ? 'length' : (ending ?? 'stop');

      const usage = helpers.buildCompletionUsage(collectedUsage);

      const result = await completion.complete(usage, finish, {
        messages,
        record: run.readUsage(),
        intervention: run.intervention,
        finished: run.readFinished(),
      });

      // Finalize response
      const duration = Date.now() - receivedAt;
      if (tracker) {
        helpers.sendFinalChunk({ writer: output.writer, context, tracker }, finish, usage, true);
        output.end();
        logger.debug(`${LOG_PREFIX} Response ${responseId} completed in ${duration}ms (streaming)`);

        // The HTTP response is complete, while destructive cleanup still waits for artifacts.
        if (artifactPromises.length > 0) {
          execution.track(waitForArtifacts());
          artifactWritesCovered = true;
        }
        return;
      }
      // For non-streaming, wait for artifacts before sending response
      if (artifactPromises.length > 0) {
        await waitForArtifacts();
        artifactWritesCovered = true;
      }

      output.json(result);
      logger.debug(
        `${LOG_PREFIX} Response ${responseId} completed in ${duration}ms (non-streaming)`,
      );
    },
  });
}
