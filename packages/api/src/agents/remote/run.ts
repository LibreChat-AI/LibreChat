import { logger } from '@librechat/data-schemas';
import { ContentTypes, EModelEndpoint, ResourceType, StepEvents } from 'librechat-data-provider';
import {
  Callback,
  StepTypes,
  GraphEvents,
  encodingForModel,
  createContentAggregator,
} from '@librechat/agents';
import type {
  RunStep,
  ToolEndEvent,
  MessageDeltaEvent,
  ProcessedToolCall,
  RunStepDeltaEvent,
  SubagentUpdateEvent,
  SummarizeCompleteEvent,
} from '@librechat/agents';
import type {
  ToolCause,
  ToolRating,
  ToolRatingEvent,
  ChannelRunActivity,
  TContextUsageEvent,
} from 'librechat-data-provider';
import type { IAgentEventActorContextMeta } from '@librechat/data-schemas';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type {
  RemoteRunFiles,
  RemoteAgentDeps,
  RemoteToolContext,
  RemoteAgentServices,
} from './ports';
import type { GoogleThoughtSignatures } from '~/endpoints/google/signatures';
import type { ToolExecuteOptions, ToolEndCallback } from '../handlers';
import type { ResponseExecutionRuntime } from '../responses/runtime';
import type { FinishedPart, SubagentBuffers } from '../aggregation';
import type { EarlyEnding, ModelOutput, RunEnding } from './ending';
import type { ForwardedCall, RunSummary } from '../responses/types';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { RemoteRunSetup, RemoteSetupParams } from './setup';
import type { RetainedAnswerSource } from '../hitl/answers';
import type { AgentExecutionEnrollment } from './lifecycle';
import type { OutputTruncationSink } from '../truncation';
import type { TurnContextPin } from '../turnContext/pin';
import type { UsageMeter, UsageRecord } from '../meter';
import type { AgentRunPrincipal } from '../envelope';
import type { RefusedCall } from '../hitl/refusals';
import type { RatedCall } from '../rating/evidence';
import type { RunLoop, RunOutcome } from '../loop';
import type { UsageCharger } from '../charger';
import type { AnswerPreview } from './preview';
import type { LiveAnswer } from './live';
import type { RunTasks } from './tasks';
import {
  recordCollectedUsage,
  hasRecordedPrimaryUsage,
  createSubagentUsageSink,
  recordFallbackTokenUsage,
} from '../usage';
import {
  applyRetainedAnswers,
  prepareRetainedAnswers,
  withRetainedAnswerTokenCounter,
} from '../hitl/answers';
import { bufferSubagentUpdate, collectFinished, nameSubagentServers } from '../aggregation';
import { countFormattedMessageTokens, createCachedTokenCounter } from '../client';
import { collectGoogleThoughtSignatures } from '~/endpoints/google/signatures';
import { getBalanceConfig, getTransactionsConfig } from '~/app/config';
import { captureRunContextMeta, resolveRunSeeds } from '../fading';
import { hydrateMissingIndexTokenCounts } from '~/utils/tokenMap';
import { LIBRECHAT_CHECKPOINT_MEMORY_KEY } from '../checkpointer';
import { createMcpServerNameResolver } from '../mcpIdentity';
import { checkpointMemory } from '../turnContext/memories';
import { createToolTimingAdapter } from '../toolTiming';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getForegroundOptions } from './foreground';
import { recordIntervention } from '../truncation';
import { resolveRecursionLimit } from '../config';
import { readChatTurnState } from '../chat/state';
import { createUsageCharger } from '../charger';
import { createRunRater } from '../rating/run';
import { isUnseenCall } from '../truncation';
import { createBatchLoader } from '../batch';
import { createSafeUser } from '~/utils/env';
import { createUsageMeter } from '../meter';
import { isA2AAgent } from '../a2a/context';
import { createRunEnding } from './ending';
import { usageDeps } from '../chat/usage';
import { createRunLoop } from '../loop';
import { createRun } from '../run';

type RunParams = Parameters<typeof createRun>[0];

/** A prepared run, as every step from its tools to its usage needs it. */
export interface RemoteRunStep
  extends Pick<
    RemoteSetupParams,
    'agent' | 'runtime' | 'executionContext' | 'conversationId' | 'requestBody' | 'job'
  > {
  runId: string;
  principal: AgentRunPrincipal;
  execution: Pick<
    AgentExecutionEnrollment,
    'signal' | 'track' | 'isOver' | 'live' | 'continueAnswer'
  >;
  setup: RemoteRunSetup;
  /** The files the agents share, for an agent that shares them. */
  runFiles?: RemoteRunFiles;
  /** What the run started in the background, for a run that can. */
  tasks?: RunTasks;
  logPrefix: string;
}

/** How a run's tools load and run once the model calls them, for both protocols. */
export function createRemoteToolOptions(
  {
    runId,
    agent,
    setup,
    runFiles,
    execution,
    executionContext,
    conversationId,
    requestBody,
    job,
  }: RemoteRunStep,
  toolEndCallback: ToolEndCallback,
  services: RemoteAgentServices,
  deps: Pick<RemoteAgentDeps, 'getSkillToolDeps' | 'getKeptCalls'>,
): ToolExecuteOptions {
  const { primaryConfig, agentToolContexts, getToolContext, getRoutedToolContext } = setup;
  const background = services.appConfig?.endpoints?.[EModelEndpoint.agents]?.backgroundTasks;
  const provisionFiles = services.provisionFiles({
    agentToolContexts,
    resolvePrimaryAgentId: () => primaryConfig.id,
    resolveExecutionContext: getRoutedToolContext,
  });
  /** An agent that works on shared files has a context of its own. Without it the call fails,
   *  since another agent's context would show it that agent's files. */
  const getContext: RemoteRunSetup['getToolContext'] = (agentId, childExecution) => {
    if (!runFiles?.session.isActive()) return getToolContext(agentId, childExecution);
    const context =
      getRoutedToolContext?.(agentId, childExecution ?? undefined) ??
      runFiles.getContext(agentId ?? primaryConfig.id, childExecution ?? undefined);
    if (!context) throw new Error('The shared-file execution has not been prepared.');
    return context;
  };
  return {
    turnUsage: setup.turnUsage,
    runSignal: execution.signal,
    foregroundRunId: runId,
    backgroundEndsWithRun: true,
    ordinaryToolCancellation: background?.ordinaryToolCancellation === true,
    backgroundCompletionResultMaxChars: background?.completionResultMaxChars,
    runFiles: runFiles?.session,
    provisionFiles: runFiles?.wrapProvision(provisionFiles) ?? provisionFiles,
    loadTools: createBatchLoader<RemoteToolContext>({
      getContext,
      contexts: agentToolContexts,
      getFileSession: (agentId, childExecution) =>
        runFiles?.getCodeExecutionContext(agentId ?? primaryConfig.id, childExecution),
      load: (batch) =>
        services.loadTools({
          ...job,
          ...batch,
          requestBody,
          conversationId,
          agent: batch.agent ?? agent,
          unattended: executionContext.unattended,
          agentResourceType: ResourceType.REMOTE_AGENT,
        }),
      enrich: services.enrichTools,
    }),
    toolEndCallback: runFiles?.wrapToolEnd(toolEndCallback) ?? toolEndCallback,
    keptCalls: deps.getKeptCalls(),
    agentResourceType: ResourceType.REMOTE_AGENT,
    ...deps.getSkillToolDeps(),
  };
}

/** The size of a run's prompt and answer, for a provider that reported nothing. A resumed run has
 *  no prompt of its own. */
export type EstimateUsage = () => { promptTokens?: number; completionTokens: number };

export interface UsageSettlement extends Pick<UsageCharger, 'handlers' | 'sink'> {
  /** Called once when a run ends, however it ends. */
  settle: (outcome: RunOutcome, estimate?: EstimateUsage) => Promise<unknown>;
}

/** For a run that another service bills. */
const UNBILLED: UsageSettlement = {
  sink: (collect) => collect,
  handlers: (handlers) => handlers,
  settle: async () => undefined,
};

interface UsageHelpers {
  getBalanceConfig: typeof getBalanceConfig;
  getSafeErrorMetadata: typeof getSafeErrorMetadata;
  recordCollectedUsage: typeof recordCollectedUsage;
  getTransactionsConfig: typeof getTransactionsConfig;
  recordFallbackTokenUsage: typeof recordFallbackTokenUsage;
}

/**
 * Charges a run as the web chat charges a turn: what the provider reported, call by call and
 * however the run ends, and an estimate for a run that did not fail and whose provider reported
 * nothing.
 */
export function createRemoteUsageSettlement(
  { runId, agent, principal, conversationId, setup, execution, logPrefix }: RemoteRunStep,
  { appConfig, turn }: Pick<RemoteAgentServices, 'appConfig' | 'turn'>,
  { db }: Pick<RemoteAgentDeps, 'db'>,
  collectedUsage: UsageMetadata[],
  helpers: UsageHelpers = {
    getBalanceConfig,
    getSafeErrorMetadata,
    recordCollectedUsage,
    getTransactionsConfig,
    recordFallbackTokenUsage,
  },
): UsageSettlement {
  if (isA2AAgent(agent, appConfig?.endpoints?.agents)) return UNBILLED;
  const { primaryConfig, resolveEndpointTokenConfig } = setup;
  const usageStats = appConfig?.interfaceConfig?.usageStats;
  const charge = {
    user: principal.userId,
    conversationId,
    messageId: runId,
    balance: helpers.getBalanceConfig(appConfig),
    transactions: helpers.getTransactionsConfig(appConfig),
    model: primaryConfig.model || agent.model_parameters?.model,
    endpointTokenConfig: primaryConfig.endpointTokenConfig,
  };
  const charger = createUsageCharger({
    collectedUsage,
    signal: execution.signal,
    record: (usage, context) =>
      helpers.recordCollectedUsage(usageDeps(db), {
        ...charge,
        usageStats,
        collectedUsage: usage,
        resolveEndpointTokenConfig,
        context,
        hold: readChatTurnState(turn).hold,
      }),
  });
  const settle: UsageSettlement['settle'] = async (outcome, estimate) => {
    const aborted = outcome === 'stopped';
    try {
      const usage = await charger.settle(aborted);
      if (outcome === 'failed' || !estimate || hasRecordedPrimaryUsage(collectedUsage)) return;
      await helpers.recordFallbackTokenUsage(
        { spendTokens: db.spendTokens },
        {
          usage,
          aborted,
          collectedUsage,
          ...estimate(),
          maxContextTokens: primaryConfig.maxContextTokens,
          usageStats,
          txMetadata: {
            ...charge,
            agentId: setup.runAgents.length === 1 ? primaryConfig.id : undefined,
          },
        },
      );
    } catch (error) {
      logger.error(`${logPrefix} Error recording usage:`, helpers.getSafeErrorMetadata(error));
    }
  };
  return { settle, sink: charger.sink, handlers: charger.handlers };
}

/** Rates the tool calls of a stored answer, for the person who opens its conversation. */
export function createRemoteRater(
  { runId, principal, conversationId, execution }: RemoteRunStep,
  { appConfig, isTemporary }: Pick<RemoteAgentServices, 'appConfig' | 'isTemporary'>,
  { db }: Pick<RemoteAgentDeps, 'db'>,
): RunParams['rater'] {
  const { userId } = principal;
  return createRunRater({
    appConfig,
    isTemporary: isTemporary(),
    signal: execution.signal,
    getValueKey: db.getValueKey,
    charge: (charge) =>
      recordCollectedUsage(usageDeps(db), {
        ...charge,
        user: userId,
        conversationId,
        messageId: runId,
      }),
    /** The API stores no step with a call. */
    save: async ({ id }, rating) =>
      id != null &&
      db.addToolRating({
        rating,
        userId,
        conversationId,
        toolCallId: id,
        messageId: runId,
      }),
  });
}

export interface RemoteRunParams
  extends RemoteRunStep,
    Pick<
      RunParams,
      | 'modelCallbacks'
      | 'initialSummary'
      | 'initialSessions'
      | 'indexTokenCountMap'
      | 'compactionSemanticIndex'
    > {
  messages: BaseMessage[];
  /** What a pause of the run keeps of its turn context. */
  pin?: TurnContextPin;
  /** The stored turns that `messages` goes on from, whole: a summary may have cut them there. */
  history?: readonly RetainedAnswerSource[];
  handlers: RunParams['customHandlers'];
  collectedUsage: UsageMetadata[];
  /** What only this protocol sets on the graph. */
  options?: Partial<RunParams>;
  sdkFiles?: RunParams['sdkFiles'];
  processRun?: ResponseExecutionRuntime['processRun'];
  settlement: UsageSettlement;
  /** Rates the calls of a run whose answer is stored: its caller is not sent the ratings. */
  rater?: RunParams['rater'];
  /** Publishes the answer so far, for a run whose caller shows it while it is written. */
  preview?: AnswerPreview;
  /** Takes what the run's subagents do, for an answer that is stored. */
  subagents?: SubagentBuffers;
  /** Takes the context and the cost of the run, for an answer that is stored. */
  meter?: UsageMeter;
  /** The state stored with the reply before this one, or with the part before a pause. */
  contextMeta?: Partial<IAgentEventActorContextMeta>;
}

export interface RemoteRun {
  readonly intervention?: OutputTruncationSink['intervention'];
  run: RunLoop['run'];
  /** Runs the model and its tools to the end, then settles what the run used. Returns why the run
   *  ended early, for one that reached a limit: what it wrote until then is its answer. */
  execute: () => Promise<EarlyEnding | undefined>;
  /** Whether a model call has ended, so that a repeat would pay and use the tools once more. */
  isSpent: () => boolean;
  /** The newest summary the run made of a conversation too long for its model. */
  readSummary: () => RunSummary | undefined;
  /** Why calls of the answer gave no result, by call. */
  readCauses: () => ReadonlyMap<string, ToolCause>;
  /** Whether the results of the answer's calls deliver, by call. */
  readRatings: () => ReadonlyMap<string, ToolRating>;
  readForwards: () => ReadonlyMap<string, ForwardedCall>;
  /** The signatures Gemini gave with the answer, if it gave any. */
  readSignatures: () => GoogleThoughtSignatures | undefined;
  /** The context and the cost of the run so far, if it has a meter. */
  readUsage: () => UsageRecord | undefined;
  /** What the run wrote and which calls it finished, if it was given buffers for its subagents. */
  readFinished: () => FinishedPart[];
  /** The calls that did not run because of an approval or a rule, if there are any. */
  readRefusals: () => RefusedCall[] | undefined;
  /** How the run counted and shortened its context, for the next turn. */
  readContextMeta: () => IAgentEventActorContextMeta | undefined;
}

interface RunHelpers {
  createRun: typeof createRun;
  createSafeUser: typeof createSafeUser;
  getSafeErrorMetadata: typeof getSafeErrorMetadata;
  resolveRecursionLimit: typeof resolveRecursionLimit;
  createSubagentUsageSink: typeof createSubagentUsageSink;
  createCachedTokenCounter: typeof createCachedTokenCounter;
}

type ModelEnd = { output?: ModelOutput & { tool_calls?: ReadonlyArray<{ id?: string }> } };

type CompletedStep = {
  result: ToolEndEvent & { tool_call?: Partial<Pick<ProcessedToolCall, 'dispatched'>> };
};

type AnswerEvent = RunStep | RunStepDeltaEvent | MessageDeltaEvent | { result: ToolEndEvent };

/** What an answer event says the run is doing; undefined where it does not tell. */
function activityOf(event: string, data: AnswerEvent): ChannelRunActivity | undefined {
  if (event === GraphEvents.ON_RUN_STEP_DELTA) return 'tools';
  if ('stepDetails' in data)
    return data.stepDetails.type === StepTypes.TOOL_CALLS ? 'tools' : undefined;
  if ('delta' in data && 'content' in data.delta)
    return data.delta.content?.some((part) => 'text' in part && part.text) ? 'writing' : undefined;
}

/** The last call an answer has made so far. */
function lastCallId(parts: ReturnType<typeof createContentAggregator>['contentParts']) {
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (part?.type === ContentTypes.TOOL_CALL && part.tool_call?.id) return part.tool_call.id;
  }
}

/** The events that write an answer's text and tool calls. */
const ANSWER_EVENTS = [
  GraphEvents.ON_RUN_STEP,
  GraphEvents.ON_RUN_STEP_DELTA,
  GraphEvents.ON_RUN_STEP_COMPLETED,
  GraphEvents.ON_MESSAGE_DELTA,
];

/** Keeps what a run answers beside the handlers that send it, with the web chat's aggregator, so
 *  that both count the same, and hands it to the preview when the run has one. */
function collectAnswer(
  handlers: RunParams['customHandlers'],
  ending: RunEnding,
  live: LiveAnswer,
  streamProcessingMode?: string,
  preview?: AnswerPreview,
  children?: {
    subagents: SubagentBuffers;
    resolveServer: ReturnType<typeof createMcpServerNameResolver>;
  },
  meter?: UsageMeter,
) {
  const { contentParts, stepMap, aggregateContent } = createContentAggregator();
  const collecting: RunParams['customHandlers'] = { ...handlers };
  for (const event of ANSWER_EVENTS) {
    collecting[event] = {
      handle: (name, data: AnswerEvent | undefined, ...rest) => {
        if (data) {
          aggregateContent({ event, data });
          live.write(event, data, rest[0]);
          const activity = preview && activityOf(event, data);
          if (activity) preview?.report(activity);
          preview?.update(contentParts);
        }
        return handlers?.[event]?.handle(name, data, ...rest);
      },
    };
  }
  let spent = false;
  let summary: RunSummary | undefined;
  const summarized = handlers?.[GraphEvents.ON_SUMMARIZE_COMPLETE];
  collecting[GraphEvents.ON_SUMMARIZE_COMPLETE] = {
    handle: (name, data: SummarizeCompleteEvent | undefined, ...rest) => {
      if (data?.summary?.content?.length && !data.error) {
        const afterCallId = lastCallId(contentParts);
        summary = { part: data.summary, ...(afterCallId && { afterCallId }) };
      }
      return summarized?.handle(name, data, ...rest);
    },
  };
  const interventions: OutputTruncationSink = { streamProcessingMode };
  const signatures: GoogleThoughtSignatures = {};
  const modelEnd = handlers?.[GraphEvents.CHAT_MODEL_END];
  collecting[GraphEvents.CHAT_MODEL_END] = {
    handle: (name, data: ModelEnd | undefined, metadata, ...rest) => {
      spent = true;
      ending.record(data?.output, metadata);
      recordIntervention(interventions, data?.output, metadata);
      collectGoogleThoughtSignatures(signatures, data?.output);
      return modelEnd?.handle(name, data, metadata, ...rest);
    },
  };
  const ratings = new Map<string, ToolRating>();
  /** The SDK does not know this event, so the type of its handlers has no payload for it. */
  const rated = (_event: string, data: unknown): void => {
    const { id, rating } = data as ToolRatingEvent;
    const part = contentParts[stepMap.get(id)?.index ?? -1];
    if (part?.type === ContentTypes.TOOL_CALL && part.tool_call?.id) {
      ratings.set(part.tool_call.id, rating);
    }
  };
  /** The step whose result an answer keeps for a call: a provider may repeat an id in a later step,
   *  and an answer of the API holds the first result under it. */
  const kept = new Map<string, string>();
  const forwards = new Map<string, ForwardedCall>();
  const completed = collecting[GraphEvents.ON_RUN_STEP_COMPLETED];
  collecting[GraphEvents.ON_RUN_STEP_COMPLETED] = {
    handle: (name, data: CompletedStep | undefined, ...rest) => {
      const { id, tool_call } = data?.result ?? {};
      if (id && tool_call?.id && !kept.has(tool_call.id)) {
        kept.set(tool_call.id, id);
        const { args, dispatched } = tool_call;
        if (dispatched) forwards.set(tool_call.id, { args, dispatched });
      }
      return completed?.handle(name, data, ...rest);
    },
  };
  collecting[StepEvents.ON_TOOL_RATING] = { handle: rated };
  const causes = new Map<string, ToolCause>();
  const closedHandler = handlers?.[GraphEvents.ON_RUN_STEP_CLOSED];
  collecting[GraphEvents.ON_RUN_STEP_CLOSED] = {
    handle: (name, data, ...rest) => {
      live.write(GraphEvents.ON_RUN_STEP_CLOSED, data);
      const closed = data as { id?: string; status?: string; cause?: ToolCause } | undefined;
      if (closed?.id && closed.status) {
        const step = stepMap.get(closed.id);
        if (step != null) {
          step.status = closed.status as typeof step.status;
          const stepCallIds = new Set(
            step.stepDetails?.type === StepTypes.TOOL_CALLS
              ? (step.stepDetails.tool_calls ?? [])
                  .map((call) => call.id)
                  .filter((callId): callId is string => Boolean(callId))
              : [],
          );
          let updated = false;
          const stamp = (part: (typeof contentParts)[number]) => {
            if (part?.type === ContentTypes.TOOL_CALL && part.tool_call != null) {
              const tc = part.tool_call as {
                output?: unknown;
                progress?: unknown;
                runStepStatus?: string;
              };
              if (
                (closed.status === 'failed' || closed.status === 'cancelled') &&
                (tc.output != null || tc.progress === 1)
              )
                return;
              tc.runStepStatus = closed.status;
              updated = true;
            }
          };
          const own = contentParts[step.index];
          const ownId = own?.type === ContentTypes.TOOL_CALL ? own.tool_call?.id : undefined;
          if (closed.cause && ownId && (kept.get(ownId) ?? closed.id) === closed.id)
            causes.set(ownId, closed.cause);
          stamp(own);
          if (stepCallIds.size > 0) {
            for (let i = 0; i < contentParts.length; i++) {
              if (i === step.index) continue;
              const part = contentParts[i];
              if (
                part?.type === ContentTypes.TOOL_CALL &&
                part.tool_call?.id &&
                stepCallIds.has(part.tool_call.id)
              )
                stamp(part);
            }
          }
          if (updated) preview?.update(contentParts);
        }
      }
      return closedHandler?.handle(name, data, ...rest);
    },
  };
  if (meter) {
    const shown = handlers?.[GraphEvents.ON_CONTEXT_USAGE];
    collecting[GraphEvents.ON_CONTEXT_USAGE] = {
      handle: (name, data, ...rest) => {
        meter.show(data as unknown as TContextUsageEvent, contentParts);
        return shown?.handle(name, data, ...rest);
      },
    };
  }
  if (children) {
    const { child } = createToolTimingAdapter({ emit: () => undefined });
    const updated = handlers?.[GraphEvents.ON_SUBAGENT_UPDATE];
    collecting[GraphEvents.ON_SUBAGENT_UPDATE] = {
      handle: (name, data: SubagentUpdateEvent | undefined, metadata, ...rest) => {
        if (!isUnseenCall(metadata)) {
          nameSubagentServers(data, children.resolveServer);
          bufferSubagentUpdate(children.subagents, data, child);
        }
        return updated?.handle(name, data, metadata, ...rest);
      },
    };
  }
  /** Reasoning is no part of the answer: it is not kept here, only that the run is thinking. */
  const reasoning = handlers?.[GraphEvents.ON_REASONING_DELTA];
  collecting[GraphEvents.ON_REASONING_DELTA] = {
    handle: (name, data, ...rest) => {
      live.write(GraphEvents.ON_REASONING_DELTA, data, rest[0]);
      preview?.report('thinking');
      return reasoning?.handle(name, data, ...rest);
    },
  };
  return {
    contentParts,
    handlers: collecting,
    isSpent: () => spent,
    interventions,
    readSummary: () => summary,
    readCauses: () => causes,
    readRatings: () => ratings,
    readForwards: () => forwards,
    readSignatures: () => (signatures.turns || signatures.calls ? signatures : undefined),
    /** Whether the answer keeps the result of this call. */
    keeps: ({ id, stepId }: RatedCall) => id != null && kept.get(id) === stepId,
  };
}

/** Counts the context and the cost of a run whose answer is stored: a chat shows both with it. */
export function createRemoteMeter(
  { store }: { store?: boolean | null },
  { resolveEndpointTokenConfig }: Pick<RemoteRunSetup, 'resolveEndpointTokenConfig'>,
  { appConfig }: Pick<RemoteAgentServices, 'appConfig'>,
  { db }: Pick<RemoteAgentDeps, 'db'>,
): UsageMeter | undefined {
  if (store !== true) return;
  return createUsageMeter({
    enabled: appConfig?.interfaceConfig?.contextCost === true,
    pricing: { getMultiplier: db.getMultiplier, getCacheMultiplier: db.getCacheMultiplier },
    resolveEndpointTokenConfig,
  });
}

/** Prepares a run of the remote agent API for the run loop. */
export async function createRemoteRun(
  {
    runId,
    agent,
    principal: { userId, tenantId },
    execution,
    executionContext,
    conversationId,
    requestBody,
    runtime,
    setup: { primaryConfig, runAgents, userMCPAuthMap, turnUsage, agentToolContexts },
    messages: prompt,
    indexTokenCountMap: counts,
    history,
    initialSummary,
    compactionSemanticIndex,
    pin,
    initialSessions,
    handlers,
    modelCallbacks,
    collectedUsage,
    options,
    sdkFiles,
    runFiles,
    processRun = (run, ...args) => run.processStream(...args),
    settlement,
    logPrefix,
    preview,
    subagents,
    meter,
    contextMeta,
    rater,
    tasks,
  }: RemoteRunParams,
  services: RemoteAgentServices,
  helpers: RunHelpers = {
    createRun,
    createSafeUser,
    getSafeErrorMetadata,
    resolveRecursionLimit,
    createSubagentUsageSink,
    createCachedTokenCounter,
  },
): Promise<RemoteRun> {
  const { appConfig } = services;
  const { signal } = execution;
  const model = primaryConfig.model_parameters?.model || primaryConfig.model || '';
  const encoding = encodingForModel(model);
  const agentsConfig = appConfig?.endpoints?.[EModelEndpoint.agents];
  /** A resumed run takes its messages from its checkpoint: its prompt, and what it wrote before the
   *  pause, were charged when it paused. */
  const resumed = prompt.length === 0;
  /** Passed on every run: the SDK makes its own only when counts come with the messages, and
   *  without a counter it neither shortens nor summarizes a history that is too long. */
  const [counter, { block }] = await Promise.all([
    helpers.createCachedTokenCounter(encoding, agentsConfig?.tokenCountCache),
    resumed || !history?.length
      ? { block: undefined }
      : prepareRetainedAnswers({
          branch: history,
          config: agentsConfig?.askUserQuestion,
          encoding,
        }),
  ]);
  const tokenCounter = block ? withRetainedAnswerTokenCounter(counter, encoding) : counter;
  const { messages, indexTokenCountMap } = block
    ? applyRetainedAnswers({
        block,
        messages: prompt,
        tokenCounter,
        indexTokenCountMap: hydrateMissingIndexTokenCounts({
          messages: prompt,
          indexTokenCountMap: counts,
          tokenCounter,
        }),
      })
    : { messages: prompt, indexTokenCountMap: counts };
  const ending = createRunEnding();
  execution.live.limit(agentsConfig?.liveAnswer);
  execution.continueAnswer();
  const answer = collectAnswer(
    handlers,
    ending,
    execution.live,
    (
      appConfig?.endpoints?.bedrock as
        | { guardrailConfig?: { streamProcessingMode?: string } }
        | undefined
    )?.guardrailConfig?.streamProcessingMode,
    preview,
    subagents && { subagents, resolveServer: createMcpServerNameResolver(agentToolContexts) },
    meter,
  );
  /** A background response can wait for an approval. */
  const foreground = executionContext.unattended
    ? getForegroundOptions({ agents: runAgents, conversationId }, services)
    : undefined;
  const graph: RunParams = {
    messages,
    ...options,
    ...foreground,
    rater: rater && {
      ...rater,
      rate: async (call, show) => (answer.keeps(call) ? rater.rate(call, show) : undefined),
    },
    agentUsage: turnUsage?.agents,
    tokenCounter,
    sdkModelHost: services.sdkModelHost,
    sdkFiles,
    runFiles: runFiles?.session,
    agents: runAgents,
    indexTokenCountMap,
    initialSessions,
    initialSummary,
    compactionSemanticIndex,
    ...resolveRunSeeds(contextMeta, () => encoding),
    runId,
    summarizationConfig: appConfig?.summarization,
    appConfig,
    signal,
    runEnd: tasks,
    customHandlers: settlement.handlers(answer.handlers),
    onSkillPrimed: turnUsage?.skill,
    modelCallbacks,
    requestBody,
    promptClock: {
      turnStartedAt: runtime.turnStartedAt,
      conversationCreatedAt: runtime.conversationCreatedAt,
      body: runtime.requestBody,
    },
    user: { ...helpers.createSafeUser(services.user), id: userId },
    traceContext: { endpoint: EModelEndpoint.agents },
    tenantId,
    granted: services.isGranted(),
    isTemporary: services.isTemporary(),
    /** Bills subagent child-run model calls (reported outside the
     *  streamEvents loop) into the same collectedUsage array. */
    subagentUsageSink: settlement.sink(
      helpers.createSubagentUsageSink(collectedUsage, meter && ((usage) => meter.add(usage))),
    ),
  };
  const loop = await createRunLoop(graph, helpers);

  const config = {
    runName: 'AgentRun',
    configurable: {
      thread_id: conversationId,
      user_id: userId,
      user: helpers.createSafeUser(services.user),
      requestBody,
      ...(userMCPAuthMap != null && { userMCPAuthMap }),
      [LIBRECHAT_CHECKPOINT_MEMORY_KEY]: checkpointMemory(pin),
    },
    recursionLimit: helpers.resolveRecursionLimit(agentsConfig, agent),
    signal,
    streamMode: 'values' as const,
    version: 'v2' as const,
  };
  const estimate: EstimateUsage = () => ({
    promptTokens: resumed
      ? undefined
      : messages.reduce((total, message) => total + tokenCounter(message), 0),
    completionTokens: countFormattedMessageTokens(
      { role: 'assistant', content: answer.contentParts },
      encoding,
    ),
  });
  const execute = async (): Promise<EarlyEnding | undefined> => {
    /** A run stopped before it starts has sent the provider nothing. */
    const started = !signal.aborted;
    await loop.execute(
      async (run) => {
        try {
          await processRun(run, { messages }, config, {
            callbacks: {
              [Callback.TOOL_ERROR]: (_graph, error, toolId) => {
                logger.error(
                  `${logPrefix} Tool Error "${toolId}"`,
                  helpers.getSafeErrorMetadata(error),
                );
              },
            },
          });
        } catch (error) {
          if (signal.aborted || !ending.accept(error)) throw error;
          logger.warn(`${logPrefix} Response ${runId} reached a limit (${ending.read()})`);
        }
      },
      (outcome) => {
        preview?.close();
        if (tasks && outcome === 'completed' && loop.run.getInterrupt()) {
          tasks.keepUntil(() => execution.isOver());
        } else {
          tasks?.cancel();
        }
        const estimable = started && (!resumed || answer.contentParts.length > 0);
        execution.track(settlement.settle(outcome, estimable ? estimate : undefined));
      },
    );
    const failure = signal.aborted ? undefined : ending.failure();
    if (failure) throw failure;
    return ending.read();
  };
  return {
    run: loop.run,
    execute,
    isSpent: answer.isSpent,
    get intervention() {
      return answer.interventions.intervention;
    },
    readSummary: answer.readSummary,
    readCauses: answer.readCauses,
    readRatings: answer.readRatings,
    readForwards: answer.readForwards,
    readSignatures: answer.readSignatures,
    readUsage: () =>
      meter?.read({
        encoding,
        contentParts: answer.contentParts,
        maxCountChars: agentsConfig?.maxRetainedToolCountChars,
        stoppedAtToolLimit: ending.read() === 'step_limit',
      }),
    readFinished: () => (subagents ? collectFinished(answer.contentParts, subagents) : []),
    readRefusals: () => {
      const calls = foreground?.refusals.list();
      return calls?.length ? calls : undefined;
    },
    readContextMeta: () => captureRunContextMeta(loop.run, { getEncoding: () => encoding }),
  };
}
