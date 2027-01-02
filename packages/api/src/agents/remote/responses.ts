import { logger } from '@librechat/data-schemas';
import { Constants, callerMay } from 'librechat-data-provider';
import type { EventHandler, ModelEndData } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import type {
  RunFileInputs,
  RemoteRunFiles,
  RemoteAgentDeps,
  RemoteAgentHost,
  RemoteRunFileTurn,
  RemoteToolEndOptions,
  RemoteResponsesOutput,
} from './ports';
import type { ContentTraversalLimitError, TextContentFragment } from '~/protection';
import type { ResponseTracker, StreamHandlerConfig } from '../responses/handlers';
import type { InternalMessage, ResponseAggregator } from '../responses/service';
import type { ModelBoundContentInput } from '~/middleware/modelBoundContent';
import type { ForegroundHistoryMessage } from '../responses/foreground';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { RemoteSdkFileTurn } from '../remoteSdk/attachments';
import type { ClientToolHandoff } from '../responses/clientTools';
import type { RemoteFailureAgent } from '../failures/remote';
import type { ResponsesRunEnvelope } from '../envelope';
import type { OpenAIRunContextParams } from './prompt';
import type { SubagentBuffers } from '../aggregation';
import type { RemoteRun, RemoteRunStep } from './run';
import type { Intervention } from '../intervention';
import type { Response } from '../responses/types';
import {
  inspectContent,
  extractSkillContent,
  extractAgentContent,
  extractMessageContent,
  SAFE_CONVERSATION_TITLE,
  resolveConversationTitle,
  getBlockedOpaqueFileField,
  extractToolArgumentContent,
  isContentTraversalProtected,
  getContentTraversalFragments,
  isContentTraversalLimitError,
  extractModelParameterContent,
  prependContentTraversalFragments,
  contentFilterUninspectableResponse,
} from '~/protection';
import {
  generateResponseId,
  buildResponsesUsage,
  createResponseContext,
  convertInputToMessages,
  buildAggregatedResponse,
  createResponseAggregator,
  createResponsesEventHandlers,
  createAggregatorEventHandlers,
  extractResponseInputFileContent,
} from '../responses/service';
import {
  responseCauses,
  responseRatings,
  responseForwards,
  responseSummary,
  responseSubagents,
  responseSignatures,
  responseUsageRecord,
  responseContextMeta,
} from '../responses/types';
import {
  createRemoteRun,
  createRemoteRater,
  createRemoteToolOptions,
  createRemoteUsageSettlement,
  createRemoteMeter,
} from './run';
import {
  buildResponse,
  emitResponseCreated,
  createResponseTracker,
  emitResponseInProgress,
} from '../responses/handlers';
import {
  UNTITLED_RESPONSE,
  bindStoredClientResults,
  loadForegroundResponseHistory,
} from '../responses/foreground';
import {
  assertModelBoundContent,
  hasModelBoundContentProtection,
} from '~/middleware/modelBoundContent';
import {
  prepareResponseReasoningPrompt,
  handleResponseReasoningFailure,
} from '../responses/prompt';
import { buildInitialToolSessions, collectCodeExecutionProfileRoutes } from '../codeFilesSession';
import { injectSkillPrimes, extractManualSkills, buildSkillPrimeContentParts } from '../skills';
import { DEFAULT_RESPONSE_SETTINGS, readResponseSettings } from '../responses/settings';
import { isFunctionTool, createClientToolHandoff } from '../responses/clientTools';
import { createToolExecuteHandler, createOwnedToolEndHandler } from '../handlers';
import { applyRemoteAgentContext, prepareRemoteResponsePrompt } from './prompt';
import { createResponseAccountingSnapshot } from '../responses/accounting';
import { getMessageFilterPii, createApiModelCallbacks } from '../policy';
import { contentFilterBlockResponse } from '~/middleware/contentFilter';
import { getLangfuseTraceMessageFields } from '~/langfuse/destinations';
import { createGeneratedFileQueue } from '~/files/provision/callback';
import { resolveA2ARequestTurn, toA2ARequestMessages } from '../a2a';
import { createRemoteExecutionContext } from '../authority/context';
import { formatResponseMessages } from '../responses/continuation';
import { buildResponseInputChain } from '../responses/persistence';
import { unlockResponseReasoning } from '../responses/reasoning';
import { collectModelBoundAgentFiles } from '../hitl/inspection';
import { reportLocatorTraversalFailure } from '~/app/metrics';
import { keepStartNotes, startStored } from '../hooks/start';
import { createRemoteRunFailure } from '../failures/remote';
import { createMCPRuntimeRequestBody } from '~/mcp/request';
import { incompleteResponse } from '../responses/segments';
import { stripUnusableSummaryParts } from '../compaction';
import { waitForAgentExecutionWrites } from './lifecycle';
import { SubmissionRefusedError } from '../hooks/refusal';
import { admitRemoteMessage, withNotes } from './message';
import { announceReply } from '~/conversations/announce';
import { CHILD_THREAD_READ_ONLY_ERROR } from '../guard';
import { createResponseTurn } from '../responses/turn';
import { getSafeErrorMetadata } from '~/utils/errors';
import { copySubagentBuffers } from '../aggregation';
import { getTransactionsConfig } from '~/app/config';
import { answersWithConfiguredModel } from '../sdk';
import { joinSkillScopes } from '~/agents/plugins';
import { collectTurnSkills } from '../skillFiles';
import { admitRemoteAgentRun } from './admission';
import { withArticle } from '~/protection/label';
import { applyContextToAgent } from '../context';
import { setUpRemoteAgentRun } from './setup';
import { getModelEndUsage } from '../usage';
import { buildRunToolSet } from '../tools';
import { createRunTasks } from './tasks';
import { executeAgentRun } from './host';

const LOG_PREFIX = '[Responses API]';

/** This package's functions behind a Responses run, replaceable by a test. */
export interface RemoteResponseHelpers {
  announceReply: typeof announceReply;
  inspectContent: typeof inspectContent;
  buildRunToolSet: typeof buildRunToolSet;
  createRemoteRun: typeof createRemoteRun;
  executeAgentRun: typeof executeAgentRun;
  injectSkillPrimes: typeof injectSkillPrimes;
  generateResponseId: typeof generateResponseId;
  admitRemoteAgentRun: typeof admitRemoteAgentRun;
  applyContextToAgent: typeof applyContextToAgent;
  buildResponsesUsage: typeof buildResponsesUsage;
  emitResponseCreated: typeof emitResponseCreated;
  extractAgentContent: typeof extractAgentContent;
  extractManualSkills: typeof extractManualSkills;
  extractSkillContent: typeof extractSkillContent;
  setUpRemoteAgentRun: typeof setUpRemoteAgentRun;
  getSafeErrorMetadata: typeof getSafeErrorMetadata;
  createResponseContext: typeof createResponseContext;
  createResponseTracker: typeof createResponseTracker;
  extractMessageContent: typeof extractMessageContent;
  getTransactionsConfig: typeof getTransactionsConfig;
  convertInputToMessages: typeof convertInputToMessages;
  emitResponseInProgress: typeof emitResponseInProgress;
  assertModelBoundContent: typeof assertModelBoundContent;
  buildAggregatedResponse: typeof buildAggregatedResponse;
  createClientToolHandoff: typeof createClientToolHandoff;
  createRemoteToolOptions: typeof createRemoteToolOptions;
  buildInitialToolSessions: typeof buildInitialToolSessions;
  createResponseAggregator: typeof createResponseAggregator;
  createToolExecuteHandler: typeof createToolExecuteHandler;
  resolveConversationTitle: typeof resolveConversationTitle;
  createOwnedToolEndHandler: typeof createOwnedToolEndHandler;
  getBlockedOpaqueFileField: typeof getBlockedOpaqueFileField;
  stripUnusableSummaryParts: typeof stripUnusableSummaryParts;
  contentFilterBlockResponse: typeof contentFilterBlockResponse;
  extractToolArgumentContent: typeof extractToolArgumentContent;
  createRemoteUsageSettlement: typeof createRemoteUsageSettlement;
  isContentTraversalProtected: typeof isContentTraversalProtected;
  createRemoteExecutionContext: typeof createRemoteExecutionContext;
  createResponsesEventHandlers: typeof createResponsesEventHandlers;
  extractModelParameterContent: typeof extractModelParameterContent;
  getContentTraversalFragments: typeof getContentTraversalFragments;
  isContentTraversalLimitError: typeof isContentTraversalLimitError;
  createAggregatorEventHandlers: typeof createAggregatorEventHandlers;
  getLangfuseTraceMessageFields: typeof getLangfuseTraceMessageFields;
  extractResponseInputFileContent: typeof extractResponseInputFileContent;
  prependContentTraversalFragments: typeof prependContentTraversalFragments;
  contentFilterUninspectableResponse: typeof contentFilterUninspectableResponse;
}

/** Everything a Responses request submits that a content filter reads. */
function extractRequestContent(
  request: ResponsesRunEnvelope['payload'],
  messageFragments: TextContentFragment[],
  helpers: RemoteResponseHelpers,
): TextContentFragment[] {
  const fragments = [
    ...helpers.extractAgentContent({ instructions: request.instructions }),
    ...messageFragments,
  ];

  fragments.push(...helpers.extractResponseInputFileContent(request.input));

  for (const tool of request.tools ?? []) {
    if (!isFunctionTool(tool)) {
      continue;
    }
    fragments.push(
      ...helpers.extractAgentContent({
        name: tool.name,
        description: tool.description,
      }),
    );
    try {
      fragments.push(...helpers.extractToolArgumentContent({ arguments: tool.parameters }));
    } catch (error) {
      if (helpers.isContentTraversalLimitError(error)) {
        helpers.prependContentTraversalFragments(error, fragments);
      }
      throw error;
    }
  }

  try {
    fragments.push(
      ...helpers.extractModelParameterContent({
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
    if (helpers.isContentTraversalLimitError(error)) {
      helpers.prependContentTraversalFragments(error, fragments);
    }
    throw error;
  }

  return fragments;
}

interface ResponseRefusal {
  status: number;
  message: string;
  code: string;
}

/** Checks what the caller submitted against the deployment's content filters. */
function refuseSubmittedContent(
  request: ResponsesRunEnvelope['payload'],
  inputMessages: InternalMessage[],
  manualSkills: string[] | undefined,
  appConfig: AppConfig | undefined,
  helpers: RemoteResponseHelpers,
): ResponseRefusal | undefined {
  const legacyPii = getMessageFilterPii(appConfig);
  const messageFragments: TextContentFragment[] = [];
  const traversalErrors: ContentTraversalLimitError[] = [];
  try {
    for (const fragment of helpers.extractMessageContent(inputMessages)) {
      messageFragments.push(fragment);
    }
  } catch (error) {
    if (!helpers.isContentTraversalLimitError(error)) {
      throw error;
    }
    messageFragments.push(...helpers.getContentTraversalFragments(error));
    traversalErrors.push(error);
  }
  let requestFragments: readonly TextContentFragment[];
  try {
    requestFragments = extractRequestContent(request, messageFragments, helpers);
  } catch (error) {
    if (!helpers.isContentTraversalLimitError(error)) {
      throw error;
    }
    requestFragments = helpers.getContentTraversalFragments(error);
    traversalErrors.push(error);
  }
  const contentFinding = helpers.inspectContent(
    [
      ...requestFragments,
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
      roles: inputMessages.map((message) => message?.role),
    }),
  );
  if (traversalError != null) {
    const { statusCode, body } = traversalError;
    return { status: statusCode, message: body.message, code: body.error };
  }
}

/** A row without content parts has its text as `content`. The check is given it as it is stored, and
 *  reports it as content it could not read. */
function asStoredContent(
  messages: Omit<ForegroundHistoryMessage, 'responseFileReplay'>[],
): ModelBoundContentInput['storedMessages'] {
  return messages as ModelBoundContentInput['storedMessages'];
}

const ignored: EventHandler = { handle: () => {} };

/**
 * Runs a Responses envelope, in the foreground or as a background worker. The host carries what
 * the run may use and where its answers go; the envelope is the portable run input.
 */
export async function runRemoteResponse(
  envelope: ResponsesRunEnvelope,
  { services, output }: RemoteAgentHost<RemoteResponsesOutput>,
  deps: RemoteAgentDeps,
  helpers: RemoteResponseHelpers = {
    announceReply,
    inspectContent,
    buildRunToolSet,
    createRemoteRun,
    executeAgentRun,
    injectSkillPrimes,
    generateResponseId,
    admitRemoteAgentRun,
    applyContextToAgent,
    buildResponsesUsage,
    emitResponseCreated,
    extractAgentContent,
    extractManualSkills,
    extractSkillContent,
    setUpRemoteAgentRun,
    getSafeErrorMetadata,
    createResponseContext,
    createResponseTracker,
    extractMessageContent,
    getTransactionsConfig,
    convertInputToMessages,
    emitResponseInProgress,
    assertModelBoundContent,
    buildAggregatedResponse,
    createClientToolHandoff,
    createRemoteToolOptions,
    buildInitialToolSessions,
    createResponseAggregator,
    createToolExecuteHandler,
    resolveConversationTitle,
    createOwnedToolEndHandler,
    getBlockedOpaqueFileField,
    stripUnusableSummaryParts,
    contentFilterBlockResponse,
    extractToolArgumentContent,
    createRemoteUsageSettlement,
    isContentTraversalProtected,
    createRemoteExecutionContext,
    createResponsesEventHandlers,
    extractModelParameterContent,
    getContentTraversalFragments,
    isContentTraversalLimitError,
    createAggregatorEventHandlers,
    getLangfuseTraceMessageFields,
    extractResponseInputFileContent,
    prependContentTraversalFragments,
    contentFilterUninspectableResponse,
  },
): Promise<void> {
  const { appConfig } = services;
  const { principal, payload: request, receivedAt } = envelope;
  if (request.previous_response_id != null && typeof request.previous_response_id !== 'string') {
    return output.error(400, 'previous_response_id must be a string', 'invalid_request');
  }
  const agentId = request.model;
  /** Whether a later turn sees the conversation of this one, and with it when that started. */
  const keepsConversation = request.store === true || request.previous_response_id != null;
  const manualSkills = helpers.extractManualSkills(request);
  const legacyPii = getMessageFilterPii(appConfig);
  const filterConfig = { filters: appConfig?.filters, messageFilter: { pii: legacyPii } };

  const uninspectableField = helpers.getBlockedOpaqueFileField(appConfig?.filters, request.input);
  if (uninspectableField != null) {
    const { message, error } = helpers.contentFilterUninspectableResponse(uninspectableField);
    return output.error(400, message, 'invalid_request', error);
  }

  const inputMessages = helpers.convertInputToMessages(request.input);
  const refusal = refuseSubmittedContent(request, inputMessages, manualSkills, appConfig, helpers);
  if (refusal) {
    return output.error(refusal.status, refusal.message, 'invalid_request', refusal.code);
  }

  let failureAgents: readonly RemoteFailureAgent[] = [];
  let hasVideo = false;
  const responseRuntime = output.createRuntime({
    generateResponseId: helpers.generateResponseId,
    describeFailure: (error) => failure.describe(error, failureAgents, hasVideo),
    failureReason: (error) => failure.reason(error),
  });
  const { responseId, background } = responseRuntime;
  const executionContext = helpers.createRemoteExecutionContext({
    principal,
    agentId,
    protocol: 'responses',
    background,
    keyId: services.keyId,
  });
  const failure = createRemoteRunFailure({
    maxProviderErrorChars: appConfig?.endpoints?.agents?.maxProviderErrorChars,
    logger,
    responseId,
    source: LOG_PREFIX,
    proxy: services.proxy,
    protectionEnabled: hasModelBoundContentProtection(appConfig?.filters, legacyPii),
  });
  const context = helpers.createResponseContext(request, responseId);

  logger.debug(
    `${LOG_PREFIX} Request ${responseId} started for agent ${agentId}, stream: ${request.stream === true}`,
  );

  const {
    conversationId,
    parentMessageId: previousMessageId,
    ownBranch,
  } = await responseRuntime.resolveContinuation(envelope);
  const turn = createResponseTurn({
    runtime: responseRuntime,
    context,
    requestedStore: request.store,
    logger,
  });
  const artifactPromises: RemoteToolEndOptions['artifactPromises'] = [];
  let artifactWritesCovered = false;
  let sdkFiles: RemoteSdkFileTurn | undefined;
  let runFileTurn: RemoteRunFileTurn | undefined;
  let isSpent: RemoteRun['isSpent'] | undefined;
  /** Set once the caller's stream is open. From then on a failure is told there. */
  let failStream: Parameters<RemoteResponsesOutput['executionError']>[3];
  const waitForArtifacts = () =>
    waitForAgentExecutionWrites(artifactPromises).catch((error) => {
      logger.warn(`${LOG_PREFIX} Error processing artifacts:`, helpers.getSafeErrorMetadata(error));
    });
  return helpers.executeAgentRun<void>({
    captureTerminalOutcome: true,
    envelope,
    runId: responseId,
    conversationId,
    record: services.openRecord({
      runId: responseId,
      agentId,
      entry: 'responses',
      background,
    }),
    connection: responseRuntime.connection,
    ...turn.hooks,
    release: async () => {
      await Promise.all([sdkFiles?.session.close(), runFileTurn?.close()]);
      await turn.hooks.release?.();
    },
    /** Conversation delete-all uses the shared owner-admission fence. Remote
     * execution must observe it after durable enrollment and before provider work. */
    isPrincipalActive: deps.db.isSubagentOwnerAdmissible,
    beforeSettle: (execution, error) => {
      if (!artifactWritesCovered && artifactPromises.length > 0) {
        execution.track(waitForArtifacts());
      }
      turn.beforeSettle(execution, error);
    },
    handleExecutionError: (error, signal) =>
      handleResponseReasoningFailure(error, output.error, () => {
        failure.log(error, signal);
        return output.executionError(
          error,
          failure.describe(error, failureAgents, hasVideo),
          isSpent?.() === true,
          failStream,
        );
      }),
    balance: services.balance,
    execute: async (execution, scope) => {
      const admission = await helpers.admitRemoteAgentRun(
        {
          envelope,
          conversationId,
          continued:
            request.previous_response_id == null
              ? undefined
              : { conversationId, rejectSubagentThread: true },
          startedAt: responseRuntime.acceptedAt ?? (keepsConversation ? receivedAt : undefined),
          logPrefix: LOG_PREFIX,
        },
        services,
        deps,
      );
      if (!admission.ok) {
        const { error } = admission;
        if (error.code === 'agent_not_found') {
          return output.error(404, `Agent not found: ${agentId}`, 'not_found', 'model_not_found');
        }
        if (error.code === 'read_only') {
          return output.error(
            409,
            CHILD_THREAD_READ_ONLY_ERROR,
            'invalid_request',
            'conversation_read_only',
          );
        }
        return output.error(
          error.status,
          error.message,
          error.code === 'server_error' ? 'server_error' : 'not_found',
        );
      }
      const { agent, runtime, codeEnvironmentDecision } = admission.value;
      const isResume = turn.hooks.resume != null;
      /** A resumed run goes on with a message that plugins have read. */
      const asked = isResume
        ? ({ ok: true } as const)
        : await admitRemoteMessage(
            {
              messages: inputMessages,
              channelMessage: output.channelMessage,
              userId: principal.userId,
              sessionId: conversationId,
              start:
                request.previous_response_id == null
                  ? { isDue: async () => true }
                  : startStored(deps.db, principal.userId, conversationId),
            },
            filterConfig,
          );
      if (!asked.ok) {
        throw new SubmissionRefusedError(asked.body);
      }

      if (!callerMay(agent, 'instructions')) {
        context.instructions = undefined;
      }

      // What the caller may not change, or the model does not take, stays the agent's own, which
      // the answer reports.
      const { temperature, top_p, presence_penalty, frequency_penalty } = request;
      const modelParameters = await services.resolveParameters({
        agent,
        caller: {
          top_p,
          temperature,
          presence_penalty,
          frequency_penalty,
          max_tokens: request.max_output_tokens,
          effort: request.reasoning?.effort,
        },
      });

      let durableParentId = previousMessageId;
      const previousMessages = request.previous_response_id
        ? await loadForegroundResponseHistory(
            {
              conversationId,
              userId: principal.userId,
              previousResponseId: previousMessageId,
              ownBranch,
              onBranchTip: (tip) => {
                if (durableParentId === Constants.NO_PARENT) durableParentId = tip;
              },
            },
            { getMessages: deps.db.getMessages },
          )
        : [];
      const a2aTurn = resolveA2ARequestTurn(agent, appConfig?.endpoints?.agents, {
        instructions: request.instructions,
        messages: [...toA2ARequestMessages(previousMessages), ...inputMessages],
      });
      const added = 'pluginContext' in asked ? asked.pluginContext : undefined;
      /** The checkpoint of a resumed run has them. */
      const pluginContext =
        request.previous_response_id && !isResume
          ? await keepStartNotes(
              added ?? [],
              previousMessages,
              () => deps.db.findStartNotes(principal.userId, conversationId),
              filterConfig,
            )
          : added;
      const submitted = withNotes(
        bindStoredClientResults(inputMessages, previousMessages, previousMessageId),
        pluginContext,
      );
      const inputChain = responseRuntime.inputChain(
        buildResponseInputChain(submitted, durableParentId),
      );
      const { parentMessageId, lastStoredId } = inputChain;
      const requestBody = createMCPRuntimeRequestBody({
        messageId: responseId,
        conversationId,
        parentMessageId,
        codeEnvironmentMode: codeEnvironmentDecision.mode,
        codeWorkspaces: codeEnvironmentDecision.codeWorkspaces,
      });
      if (request.previous_response_id) {
        helpers.assertModelBoundContent({
          onTraversalFailure: reportLocatorTraversalFailure,
          filters: appConfig?.filters,
          legacyPii,
          storedMessages: asStoredContent(previousMessages),
        });
      }

      const setup = await helpers.setUpRemoteAgentRun(
        {
          isResume,
          modelParameters,
          agent,
          runtime,
          envelope,
          executionContext,
          conversationId,
          parentMessageId: lastStoredId,
          requestBody,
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
        deps,
      );
      const {
        primaryConfig,
        memories,
        accessibleSkillIds,
        modelBoundAgents,
        agentToolContexts,
        handoffAgentConfigs,
        runAgents,
        getRoutedToolContext,
        resolveEndpointTokenConfig,
      } = setup;
      failureAgents = modelBoundAgents;
      context.settings = answersWithConfiguredModel(agent, appConfig?.endpoints?.agents)
        ? readResponseSettings(primaryConfig.model_parameters)
        : DEFAULT_RESPONSE_SETTINGS;
      helpers.assertModelBoundContent({
        onTraversalFailure: reportLocatorTraversalFailure,
        filters: appConfig?.filters,
        legacyPii,
        agents: modelBoundAgents,
      });

      // Every agent's tools have loaded: a strict run refuses here, before its first byte. Neither
      // refusal has read the skills of earlier turns, files or memories.
      context.mcp = services.checkMCPLoad();
      await scope.admitBalance({
        user: principal.userId,
        appConfig,
        agent: primaryConfig,
        prompt: [request.instructions, request.input],
      });

      // Every skill the caller may see counts: the agent may have changed since an earlier turn.
      // The stored messages end before this turn, so a resumed one adds those it called itself.
      const { skillNames, resolvedSkills } = collectTurnSkills(primaryConfig);
      const primedSkills = await services.primeSkills({
        resolvedSkills,
        skillNames: [...skillNames, ...responseRuntime.pausedSkills()],
        payload: previousMessages,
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
        skillSessions: primedSkills.initialSessions,
      });

      const mcpManager = deps.getMCPManager();
      const configServers: OpenAIRunContextParams['configServers'] =
        await services.getConfigServers();

      const clock = keepsConversation
        ? {
            config: appConfig,
            turnStartedAt: runtime.turnStartedAt,
            conversationCreatedAt: runtime.conversationCreatedAt,
            body: runtime.requestBody,
          }
        : undefined;
      /** Without a stored conversation there is no later turn that has to read the same. */
      const turnContext =
        clock &&
        (await services.openTurnContext({
          clock,
          memories,
          mcpManager,
          configServers,
          conversationId,
          primary: primaryConfig,
          handoffs: handoffAgentConfigs.values(),
          messages: [...previousMessages, ...inputChain.messages],
          stored: previousMessages.length,
          paused: isResume ? { pin: execution.turnContextPin } : undefined,
        }));

      await services.applyContext(
        applyRemoteAgentContext,
        {
          turnContext,
          runAgents: modelBoundAgents,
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

      // Determine if streaming is enabled (check both request and agent config)
      const parameters = primaryConfig.model_parameters;
      const streamingDisabled =
        parameters != null && 'disableStreaming' in parameters && !!parameters.disableStreaming;
      const isStreaming = request.stream === true && !streamingDisabled;

      /** The caller's function tools: declared to the model with no server-side
       *  executor, handed back when the model calls one, and reported on the
       *  response as the subset that was actually applied.
       *
       *  Built once every agent of the run is known, because the interception
       *  matches on tool name across the whole graph: a name a subagent owns
       *  collides exactly as a primary one does. */
      const tasks = createRunTasks({
        runId: responseId,
        userId: principal.userId,
        conversationId,
        signal: execution.signal,
        agents: runAgents,
        appConfig,
      });
      const clientTools: ClientToolHandoff = helpers.createClientToolHandoff({
        tasks,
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

      sdkFiles = services.openSdkFiles(agent);
      runFileTurn = services.openRunFiles(agent);
      const ownerText = deps.getOwnerText(principal.userId);
      const preparing = prepareRemoteResponsePrompt(
        {
          onSkillPrimed: setup.turnUsage?.skill,
          primaryConfig,
          handoffAgents: handoffAgentConfigs.values(),
          modelBoundAgents,
          previousMessages,
          submitted,
          skills: primedSkills.skills,
          input: request.input,
          instructions: request.instructions,
          clock,
          notes: turnContext?.notes,
          chain: inputChain.messages,
          store: request.store,
          pluginContext,
          background,
          conversationId,
          inputMessages,
          appConfig: filterConfig,
          logger,
        },
        {
          files: {
            ...services.files({
              signal: execution.signal,
              principal,
              primaryConfig,
              recipients: runAgents,
              getOwnedFiles: runFileTurn?.getOwnedFiles ?? deps.db.getOwnedFiles,
              getStrategyFunctions: deps.getStrategyFunctions,
              getOwnerText: () => ownerText,
              selectSdkFiles: sdkFiles?.selectFiles,
              selectRunFiles: runFileTurn?.selectFiles,
            }),
            primaryConfig,
            getOwnedFileContents: deps.db.getOwnedFileContents,
          },
          buildRunToolSet: helpers.buildRunToolSet,
          formatResponseMessages,
          stripUnusableSummaryParts: helpers.stripUnusableSummaryParts,
          injectSkillPrimes: helpers.injectSkillPrimes,
          collectModelBoundAgentFiles,
          assertModelBoundContent: helpers.assertModelBoundContent,
          reportLocatorTraversalFailure,
        },
      );
      const [prompt, text] = await Promise.all([
        preparing,
        ownerText && unlockResponseReasoning(ownerText, previousMessages, request.input),
      ]);
      hasVideo = prompt.hasVideo;
      /** A file the chat leaves out counts as gone. A resumed first turn did not read its chat. */
      const excluded =
        isResume && !request.previous_response_id
          ? await deps.initializerDb.getConvoExcludedFiles?.(conversationId, principal.userId)
          : primaryConfig.excludedFiles;
      const isKept = (id: string) => !excluded?.includes(id);
      await responseRuntime.holdFiles(prompt.fileIds.filter(isKept), (ids) =>
        deps.db.getOwnedFiles(ids.filter(isKept), principal),
      );

      const {
        formattedMessages,
        initialSummary,
        indexTokenCountMap,
        compactionSemanticIndex,
        modelBoundFiles,
        storedMessages,
        inputChainMessages,
        reasonState,
      } = prepareResponseReasoningPrompt(prompt, {
        checkpointInstructions: responseRuntime.checkpointInstructions,
        principal,
        primaryConfig,
        runAgents,
        text,
        request,
        previousMessages,
        appConfig: { ...filterConfig, endpoints: appConfig?.endpoints },
        summarizationConfig: appConfig?.summarization,
      });

      const aggregator = isStreaming ? null : helpers.createResponseAggregator();
      const tracker = helpers.createResponseTracker();
      responseRuntime.seedAggregator(aggregator);

      let readRunIntervention: (() => Intervention | undefined) | undefined;
      const readIntervention = (): Intervention | undefined =>
        inputChain.intervention === 'input'
          ? 'input'
          : (readRunIntervention?.() ?? inputChain.intervention);

      const turnInput = {
        intervention: readIntervention,
        agents: runAgents,
        request: services.turn,
        conversationId,
        agentId,
        keyId: services.keyId,
        agent,
        codeEnvironmentDecision,
        messages: inputChainMessages,
        parentMessageId,
        turnContext,
        ...(primaryConfig.manualSkillPrimes?.length && {
          skillCards: buildSkillPrimeContentParts(primaryConfig.manualSkillPrimes, {
            runId: responseId,
          }),
        }),
        fileWrites: artifactPromises,
      };
      const resolveTitle = (candidate: string) =>
        helpers.resolveConversationTitle({
          filters: appConfig?.filters,
          candidate,
          fallback: SAFE_CONVERSATION_TITLE,
        });
      /** Only the turn that starts a conversation names it. A resumed run's was named when it
       *  paused. */
      const starts = request.previous_response_id == null && turn.hooks.resume == null;
      const title = starts
        ? services.prepareTitle?.({
            responseId,
            conversationId,
            parentMessageId,
            agent: primaryConfig,
            messages: inputMessages,
            fallback: resolveTitle(agent.name || UNTITLED_RESPONSE),
          })
        : undefined;
      const turnStorage: Parameters<typeof turn.stage>[1] = {
        saveConvo: deps.db.saveConvo,
        saveMessage: deps.db.saveMessage,
        announceReply: (announcement) => helpers.announceReply(deps.db, announcement),
        resolveTitle: (_request, candidate) => {
          if (!starts) return null;
          return title ? SAFE_CONVERSATION_TITLE : resolveTitle(candidate);
        },
        traceFields: helpers.getLangfuseTraceMessageFields,
      };
      turn.open(
        {
          ...turnInput,
          clientToolNames: clientTools.clientToolNames,
          mcpServerNames: aggregator?.mcpServerNames,
          onUnanswered: title?.skip,
          written: () => {
            const usage = (aggregator ?? tracker).readUsage?.();
            return {
              ...(aggregator
                ? helpers.buildAggregatedResponse(context, aggregator)
                : buildResponse(context, tracker)),
              ...(usage && { [responseUsageRecord]: usage }),
            };
          },
        },
        {
          ...turnStorage,
          /** A stopped run generates no title, so its conversation gets the agent's name. */
          resolveTitle: (_request, candidate) => (starts ? resolveTitle(candidate) : null),
        },
      );

      const collectedUsage: UsageMetadata[] = [];
      const meter = createRemoteMeter(request, setup, services, deps);
      const snapshotAccounting = createResponseAccountingSnapshot({
        collectedUsage,
        emittedUsage: [],
        billingEnabled: helpers.getTransactionsConfig(appConfig)?.enabled === true,
        billing: {
          pricing: {
            getMultiplier: deps.db.getMultiplier,
            getCacheMultiplier: deps.db.getCacheMultiplier,
          },
          getValueKey: deps.db.getValueKey,
          resolveEndpointTokenConfig,
        },
      });

      /** A conversation that nobody goes on with would start a sandbox of its own for each request,
       *  even if the model runs no code. */
      if (keepsConversation) {
        services.prewarmCode({ conversationId, agents: runAgents });
      }

      const step: RemoteRunStep = {
        runId: responseId,
        agent,
        setup,
        tasks,
        runtime,
        execution,
        principal,
        executionContext,
        conversationId,
        requestBody,
        job: responseRuntime.toolContext(execution),
        logPrefix: LOG_PREFIX,
      };
      let runFiles: RemoteRunFiles | undefined;
      const queueGeneratedFile = createGeneratedFileQueue({
        agentToolContexts,
        resolvePrimaryAgentId: () => primaryConfig.id,
        resolveExecutionContext: getRoutedToolContext,
        resolveSharedContext: (id, child) => runFiles?.getContext(id ?? primaryConfig.id, child),
      });

      /** Runs the graph; `source` turns its events into the items of one wire mode. */
      const runGraph = async (
        source: ReturnType<typeof createAggregatorEventHandlers>,
        toolEndCallback: ReturnType<RemoteResponsesOutput['toolEnd']>,
        openAttachments: () => RunFileInputs['emitAttachment'],
        onDeferral: Parameters<ClientToolHandoff['wrapToolExecute']>[1],
        subagents: SubagentBuffers,
      ) => {
        runFiles = runFileTurn?.bind({
          contexts: agentToolContexts,
          createdAt: execution.createdAt,
          artifactPromises,
          emitAttachment: openAttachments(),
        });
        const toolExecuteOptions = helpers.createRemoteToolOptions(
          { ...step, runFiles },
          toolEndCallback,
          services,
          deps,
        );
        const toolHandler = helpers.createToolExecuteHandler(toolExecuteOptions);
        responseRuntime.keepAuthoredSkills(toolHandler);
        const handlers = reasonState.wrapHandlers({
          on_message_delta: source.on_message_delta,
          on_reasoning_delta: source.on_reasoning_delta,
          on_run_step: clientTools.wrapRunStep(source.on_run_step),
          on_run_step_delta: clientTools.wrapRunStepDelta(source.on_run_step_delta),
          on_chat_model_end: {
            handle: (event, data: ModelEndData, metadata, graph) => {
              source.on_chat_model_end.handle(event, data);
              const usage = getModelEndUsage(data?.output);
              if (usage) {
                const agentContext = graph?.getAgentContext?.(metadata);
                const used = deps.contextualizeModelUsage(usage, metadata, agentContext);
                collectedUsage.push(used);
                meter?.add(used, { output: data?.output, runId: responseId });
              }
            },
          },
          on_tool_end: helpers.createOwnedToolEndHandler(toolEndCallback, logger),
          on_run_step_completed: source.on_run_step_completed,
          on_chain_stream: ignored,
          on_chain_end: ignored,
          on_agent_update: ignored,
          on_custom_event: ignored,
          /** The deferral answer is emitted as the call's `function_call_output`,
           *  so a caller can tell an answered call from one handed back to it. */
          on_tool_execute: clientTools.wrapToolExecute(toolHandler, onDeferral),
          on_agent_log: deps.agentLogHandler,
          ...(appConfig?.summarization?.enabled !== false ? output.summarization(isStreaming) : {}),
        });
        const answer = await helpers.createRemoteRun(
          {
            ...step,
            runFiles,
            messages: responseRuntime.graphMessages(formattedMessages),
            ...(turnContext ? { answers: turnContext.answers } : { history: previousMessages }),
            indexTokenCountMap,
            initialSummary,
            compactionSemanticIndex,
            initialSessions,
            handlers,
            modelCallbacks: createApiModelCallbacks({
              appConfig: filterConfig,
              terminalRunError: failure,
              onTraversalFailure: reportLocatorTraversalFailure,
              storedMessages: asStoredContent(storedMessages),
              resolvedFiles: modelBoundFiles,
              onAllowed: () => turn.ask(execution, turnStorage),
            }),
            collectedUsage,
            options: {
              ...(await responseRuntime.graphOptions(runAgents)),
              a2aTurn,
              clientToolNames: clientTools.clientToolNames,
            },
            sdkFiles: sdkFiles?.session,
            processRun: responseRuntime.processRun,
            settlement: helpers.createRemoteUsageSettlement(step, services, deps, collectedUsage),
            ...(request.store === true && { rater: createRemoteRater(step, services, deps) }),
            preview: responseRuntime.answerPreview?.(execution),
            ...(request.store === true && { subagents }),
            meter,
            contextMeta:
              responseRuntime.pausedContextMeta() ??
              previousMessages[previousMessages.length - 1]?.contextMeta,
          },
          services,
        );
        const { run, execute } = answer;
        isSpent = answer.isSpent;
        readRunIntervention = () => answer.intervention;
        (aggregator ?? tracker).readUsage = answer.readUsage;
        const ending = await execute();
        context.refusedCalls = answer.readRefusals();
        return {
          run,
          ending,
          causes: answer.readCauses(),
          ratings: answer.readRatings(),
          forwards: answer.readForwards(),
          intervention: readIntervention(),
          signatures: answer.readSignatures(),
          summary: answer.readSummary(),
          contextMeta: answer.readContextMeta(),
        };
      };

      /** Stores the turn and hands its answer to the host, which publishes it on settlement. */
      const stage = (
        {
          run,
          causes,
          ratings,
          forwards,
          summary,
          signatures,
          intervention,
          contextMeta,
        }: Awaited<ReturnType<typeof runGraph>>,
        response: Response,
        { usage, mcpServerNames, subagents, readUsage }: ResponseTracker | ResponseAggregator,
        transport: ReturnType<RemoteResponsesOutput['transport']>,
      ) => {
        const usageRecord = readUsage?.();
        return turn.stage(
          {
            ...turnInput,
            intervention,
            run,
            execution,
            response: {
              ...response,
              ...(causes.size > 0 && { [responseCauses]: causes }),
              ...(ratings.size > 0 && { [responseRatings]: ratings }),
              ...(forwards.size > 0 && { [responseForwards]: forwards }),
              ...(summary && { [responseSummary]: summary }),
              ...(contextMeta && { [responseContextMeta]: contextMeta }),
              ...(signatures && { [responseSignatures]: signatures }),
              ...(usageRecord && { [responseUsageRecord]: usageRecord }),
              ...(subagents.size > 0 && { [responseSubagents]: copySubagentBuffers(subagents) }),
            },
            visibleOutputTokens: usage.outputTokens,
            mcpServerNames,
            transport,
            onStored: (stored) => (intervention ? title?.skip() : title?.start(run, stored)),
          },
          turnStorage,
        );
      };

      if (aggregator == null) {
        output.beginStream();

        const handlerConfig: StreamHandlerConfig = {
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
        helpers.emitResponseCreated(handlerConfig);
        helpers.emitResponseInProgress(handlerConfig);

        const {
          handlers,
          finalizeStream,
          prepareStreamResponse,
          failStream: fail,
          emitClientToolDeferral,
        } = helpers.createResponsesEventHandlers(handlerConfig);
        failStream = fail;
        const graph = await runGraph(
          handlers,
          output.streamToolEnd({ tracker, artifactPromises, queueGeneratedFile }),
          () => output.streamAttachments({ tracker, runId: responseId, conversationId }),
          emitClientToolDeferral,
          tracker.subagents,
        );

        const whole = prepareStreamResponse(
          helpers.buildResponsesUsage(collectedUsage),
          snapshotAccounting(),
          graph.ending && 'incomplete',
        );
        const response = graph.ending ? incompleteResponse(whole, graph.ending) : whole;
        reasonState.append(response, handlerConfig);
        await stage(graph, response, tracker, output.transport({ finalize: finalizeStream, fail }));

        // Register artifact writes before the host drains and publishes the terminal response.
        if (artifactPromises.length > 0) {
          execution.track(waitForArtifacts());
          artifactWritesCovered = true;
        }
        return;
      }

      const handlers = helpers.createAggregatorEventHandlers(aggregator, {
        agentToolContexts,
        defaultAgentId: primaryConfig.id,
        clientToolNames: clientTools.clientToolNames,
      });
      const graph = await runGraph(
        handlers,
        output.toolEnd({
          artifactPromises,
          ...responseRuntime.toolContext(execution),
          queueGeneratedFile,
        }),
        () => output.attachments(responseRuntime.toolContext(execution)),
        (callId, answer) => aggregator.toolOutputs.set(callId, answer),
        aggregator.subagents,
      );

      if (artifactPromises.length > 0) {
        await waitForArtifacts();
        artifactWritesCovered = true;
      }

      const whole = helpers.buildAggregatedResponse(
        context,
        aggregator,
        helpers.buildResponsesUsage(collectedUsage),
        snapshotAccounting(),
      );
      const response = graph.ending ? incompleteResponse(whole, graph.ending) : whole;
      reasonState.append(response);
      await stage(graph, response, aggregator, output.transport());

      logger.debug(
        `${LOG_PREFIX} Request ${responseId} completed in ${Date.now() - receivedAt}ms (non-streaming)`,
      );
    },
  });
}
