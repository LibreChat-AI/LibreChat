import { logger } from '@librechat/data-schemas';
import { ContentTypes, EModelEndpoint, ResourceType } from 'librechat-data-provider';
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
  RunStepDeltaEvent,
} from '@librechat/agents';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { ChannelRunActivity } from 'librechat-data-provider';
import type { RemoteAgentDeps, RemoteAgentServices, RemoteRunFiles } from './ports';
import type { ToolExecuteOptions, ToolEndCallback } from '../handlers';
import type { ResponseExecutionRuntime } from '../responses/runtime';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { RemoteRunSetup, RemoteSetupParams } from './setup';
import type { AgentExecutionEnrollment } from './lifecycle';
import type { AgentRunPrincipal } from '../envelope';
import type { AnswerPreview } from './preview';
import {
  recordCollectedUsage,
  resolveRunUsageContext,
  hasRecordedPrimaryUsage,
  createSubagentUsageSink,
  recordFallbackTokenUsage,
} from '../usage';
import { countFormattedMessageTokens, createCachedTokenCounter } from '../client';
import { getBalanceConfig, getTransactionsConfig } from '~/app/config';
import { getSafeErrorMetadata } from '~/utils/errors';
import { resolveRecursionLimit } from '../config';
import { createSafeUser } from '~/utils/env';
import { createRun } from '../run';

type RunParams = Parameters<typeof createRun>[0];

/** A prepared run, as every step from its tools to its usage needs it. */
export interface RemoteRunStep
  extends Pick<
    RemoteSetupParams,
    'agent' | 'executionContext' | 'conversationId' | 'requestBody' | 'job'
  > {
  runId: string;
  principal: AgentRunPrincipal;
  execution: Pick<AgentExecutionEnrollment, 'signal' | 'track'>;
  setup: RemoteRunSetup;
  /** The files the agents share, for an agent that shares them. */
  runFiles?: RemoteRunFiles;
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
  deps: Pick<RemoteAgentDeps, 'getSkillToolDeps'>,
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
    ordinaryToolCancellation: background?.ordinaryToolCancellation === true,
    backgroundCompletionResultMaxChars: background?.completionResultMaxChars,
    runFiles: runFiles?.session,
    provisionFiles: runFiles?.wrapProvision(provisionFiles) ?? provisionFiles,
    loadTools: async (
      toolNames,
      agentId,
      _configurable,
      callerCapabilityProjection,
      runSignal,
      childExecution,
    ) => {
      const ctx = getContext(agentId, childExecution);
      const result = await services.loadTools({
        ...job,
        unattended: executionContext.unattended,
        agentResourceType: ResourceType.REMOTE_AGENT,
        conversationId,
        requestBody,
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
        provisionContext: ctx,
        provisionContexts: agentToolContexts,
        actionsEnabled: ctx.actionsEnabled,
        accessibleMcpServerNames: ctx.accessibleMcpServerNames,
        runFileCodeExecutionContext: runFiles?.getCodeExecutionContext(
          agentId ?? primaryConfig.id,
          childExecution,
        ),
      });
      return services.enrichTools({ result, ctx });
    },
    toolEndCallback: runFiles?.wrapToolEnd(toolEndCallback) ?? toolEndCallback,
    ...deps.getSkillToolDeps(),
  };
}

/** A run that paused for an approval counts as completed. */
export type RemoteRunOutcome = 'completed' | 'failed' | 'stopped';

/** The size of a stopped run's prompt and answer, for a provider that reported nothing. */
export type EstimateUsage = () => { promptTokens: number; completionTokens: number };

/** Called once when a run ends, however it ends. */
export type SettleUsage = (
  outcome: RemoteRunOutcome,
  usage: UsageMetadata[],
  estimate?: EstimateUsage,
) => Promise<unknown>;

interface UsageHelpers {
  getBalanceConfig: typeof getBalanceConfig;
  getSafeErrorMetadata: typeof getSafeErrorMetadata;
  recordCollectedUsage: typeof recordCollectedUsage;
  getTransactionsConfig: typeof getTransactionsConfig;
  recordFallbackTokenUsage: typeof recordFallbackTokenUsage;
}

/**
 * Charges a run as the web chat charges a turn: what the provider reported, however the run ended,
 * and an estimate only for a stopped run whose provider reported nothing.
 */
export function createRemoteUsageSettlement(
  { runId, agent, principal, conversationId, setup, logPrefix }: RemoteRunStep,
  { appConfig }: Pick<RemoteAgentServices, 'appConfig'>,
  { db }: Pick<RemoteAgentDeps, 'db'>,
  helpers: UsageHelpers = {
    getBalanceConfig,
    getSafeErrorMetadata,
    recordCollectedUsage,
    getTransactionsConfig,
    recordFallbackTokenUsage,
  },
): SettleUsage {
  const { primaryConfig, resolveEndpointTokenConfig } = setup;
  return async (outcome, collectedUsage, estimate) => {
    const aborted = outcome === 'stopped';
    const charge = {
      user: principal.userId,
      conversationId,
      messageId: runId,
      balance: helpers.getBalanceConfig(appConfig),
      transactions: helpers.getTransactionsConfig(appConfig),
      model: primaryConfig.model || agent.model_parameters?.model,
      endpointTokenConfig: primaryConfig.endpointTokenConfig,
    };
    try {
      const usage = await helpers.recordCollectedUsage(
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
          ...charge,
          collectedUsage,
          resolveEndpointTokenConfig,
          context: resolveRunUsageContext(aborted),
        },
      );
      if (!aborted || !estimate || hasRecordedPrimaryUsage(collectedUsage)) return;
      await helpers.recordFallbackTokenUsage(
        { spendTokens: db.spendTokens },
        {
          usage,
          aborted,
          collectedUsage,
          ...estimate(),
          maxContextTokens: primaryConfig.maxContextTokens,
          txMetadata: charge,
        },
      );
    } catch (error) {
      logger.error(`${logPrefix} Error recording usage:`, helpers.getSafeErrorMetadata(error));
    }
  };
}

export interface RemoteRunParams
  extends RemoteRunStep,
    Pick<
      RunParams,
      'initialSessions' | 'indexTokenCountMap' | 'initialSummary' | 'modelCallbacks'
    > {
  messages: BaseMessage[];
  handlers: RunParams['customHandlers'];
  collectedUsage: UsageMetadata[];
  /** What only this protocol sets on the graph. */
  options?: Partial<RunParams>;
  sdkFiles?: RunParams['sdkFiles'];
  processRun?: ResponseExecutionRuntime['processRun'];
  settleUsage: SettleUsage;
  /** Publishes the answer so far, for a run whose caller shows it while it is written. */
  preview?: AnswerPreview;
}

export interface RemoteRun {
  run: Awaited<ReturnType<typeof createRun>>;
  /** Runs the model and its tools to the end, then settles what the run used. */
  execute: () => Promise<void>;
}

interface RunHelpers {
  createRun: typeof createRun;
  createSafeUser: typeof createSafeUser;
  getSafeErrorMetadata: typeof getSafeErrorMetadata;
  resolveRecursionLimit: typeof resolveRecursionLimit;
  createSubagentUsageSink: typeof createSubagentUsageSink;
  createCachedTokenCounter: typeof createCachedTokenCounter;
}

type AnswerEvent = RunStep | RunStepDeltaEvent | MessageDeltaEvent | { result: ToolEndEvent };

/** What an answer event says the run is doing; undefined where it does not tell. */
function activityOf(event: string, data: AnswerEvent): ChannelRunActivity | undefined {
  if (event === GraphEvents.ON_RUN_STEP_DELTA) return 'tools';
  if ('stepDetails' in data)
    return data.stepDetails.type === StepTypes.TOOL_CALLS ? 'tools' : undefined;
  if ('delta' in data && 'content' in data.delta)
    return data.delta.content?.some((part) => 'text' in part && part.text) ? 'writing' : undefined;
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
function collectAnswer(handlers: RunParams['customHandlers'], preview?: AnswerPreview) {
  const { contentParts, stepMap, aggregateContent } = createContentAggregator();
  const collecting: RunParams['customHandlers'] = { ...handlers };
  for (const event of ANSWER_EVENTS) {
    collecting[event] = {
      handle: (name, data: AnswerEvent | undefined, ...rest) => {
        if (data) {
          aggregateContent({ event, data });
          const activity = preview && activityOf(event, data);
          if (activity) preview?.report(activity);
          preview?.update(contentParts);
        }
        return handlers?.[event]?.handle(name, data, ...rest);
      },
    };
  }
  const closedHandler = handlers?.[GraphEvents.ON_RUN_STEP_CLOSED];
  collecting[GraphEvents.ON_RUN_STEP_CLOSED] = {
    handle: (name, data, ...rest) => {
      const closed = data as { id?: string; status?: string } | undefined;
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
          stamp(contentParts[step.index]);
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
  /** Reasoning is no part of the answer: it is not kept here, only that the run is thinking. */
  if (preview) {
    const reasoning = handlers?.[GraphEvents.ON_REASONING_DELTA];
    collecting[GraphEvents.ON_REASONING_DELTA] = {
      handle: (...args) => {
        preview.report('thinking');
        return reasoning?.handle(...args);
      },
    };
  }
  return { contentParts, handlers: collecting };
}

/** The one place where the remote agent API builds the graph of a prepared run. */
export async function createRemoteRun(
  {
    runId,
    agent,
    principal: { userId, tenantId },
    execution,
    conversationId,
    requestBody,
    setup: { primaryConfig, runAgents, userMCPAuthMap, turnUsage },
    messages,
    indexTokenCountMap,
    initialSummary,
    initialSessions,
    handlers,
    modelCallbacks,
    collectedUsage,
    options,
    sdkFiles,
    runFiles,
    processRun = (run, ...args) => run.processStream(...args),
    settleUsage,
    logPrefix,
    preview,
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
  /** Passed on every run: the SDK makes its own only when counts come with the messages, and
   *  without a counter it neither shortens nor summarizes a history that is too long. The
   *  calibration and fading state of earlier turns (`contextMeta`), which the web chat carries over,
   *  is left out on purpose: it changes few prompts and would have to be stored with each response. */
  const tokenCounter = await helpers.createCachedTokenCounter(
    encoding,
    appConfig?.endpoints?.[EModelEndpoint.agents]?.tokenCountCache,
  );
  const answer = collectAnswer(handlers, preview);
  const run = await helpers.createRun({
    messages,
    ...options,
    tokenCounter,
    sdkModelHost: services.sdkModelHost,
    sdkFiles,
    runFiles: runFiles?.session,
    agents: runAgents,
    indexTokenCountMap,
    initialSessions,
    initialSummary,
    runId,
    summarizationConfig: appConfig?.summarization,
    appConfig,
    signal,
    customHandlers: answer.handlers,
    onSkillPrimed: turnUsage?.skill,
    modelCallbacks,
    requestBody,
    user: { ...helpers.createSafeUser(services.user), id: userId },
    traceContext: { endpoint: EModelEndpoint.agents },
    tenantId,
    granted: services.isGranted(),
    isTemporary: services.isTemporary(),
    /** Bills subagent child-run model calls (reported outside the
     *  streamEvents loop) into the same collectedUsage array. */
    subagentUsageSink: helpers.createSubagentUsageSink(collectedUsage),
  });
  if (!run) {
    throw new Error('Failed to create agent run');
  }

  const config = {
    runName: 'AgentRun',
    configurable: {
      thread_id: conversationId,
      user_id: userId,
      user: helpers.createSafeUser(services.user),
      requestBody,
      ...(userMCPAuthMap != null && { userMCPAuthMap }),
    },
    recursionLimit: helpers.resolveRecursionLimit(
      appConfig?.endpoints?.[EModelEndpoint.agents],
      agent,
    ),
    signal,
    streamMode: 'values' as const,
    version: 'v2' as const,
  };
  const estimate: EstimateUsage = () => ({
    promptTokens: messages.reduce((total, message) => total + tokenCounter(message), 0),
    completionTokens: countFormattedMessageTokens(
      { role: 'assistant', content: answer.contentParts },
      encoding,
    ),
  });
  const execute = async (): Promise<void> => {
    /** A run stopped before it starts has sent the provider nothing, and a resumed one, whose
     *  messages come from its checkpoint, was charged for its prompt when it paused. */
    const estimable = !signal.aborted && (options?.messages ?? messages).length > 0;
    let outcome: RemoteRunOutcome = 'failed';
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
      outcome = 'completed';
    } catch (error) {
      if (signal.aborted) {
        outcome = 'stopped';
      }
      throw error;
    } finally {
      preview?.close();
      execution.track(settleUsage(outcome, collectedUsage, estimable ? estimate : undefined));
    }
  };
  return { run, execute };
}
