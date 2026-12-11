import { Callback } from '@librechat/agents';
import { EModelEndpoint } from 'librechat-data-provider';
import type { ResponseExecutionRuntime } from '../responses/runtime';
import type { AgentExecutionEnrollment } from './lifecycle';
import type { AgentExecutionContext } from '../runtime';
import type { AgentRunEnvelope } from '../envelope';
import type { RemoteAgentLifecycle } from './ports';
import { createSubagentUsageSink, recordCollectedUsage } from '../usage';
import { getBalanceConfig, getTransactionsConfig } from '~/app/config';
import { assertRemoteAgentPrincipal } from './prepare';
import { createSafeUser } from '~/utils/env';
import { createRun } from '../run';

type RunOptions = Parameters<typeof createRun>[0];
type ProcessRun = ResponseExecutionRuntime['processRun'];
type UsageOptions = Parameters<typeof recordCollectedUsage>[1];

interface RemoteModelTurn {
  principal: AgentRunEnvelope['principal'];
  runtime: Pick<AgentExecutionContext, 'user'>;
  runId: string;
  conversationId: string;
  execution: Pick<AgentExecutionEnrollment, 'signal' | 'track'>;
  model: Omit<
    RunOptions,
    'signal' | 'user' | 'tenantId' | 'traceContext' | 'runId' | 'subagentUsageSink'
  >;
  messages: Extract<Parameters<ProcessRun>[1], { messages: unknown }>['messages'];
  recursionLimit: number;
  userMCPAuthMap?: Record<string, Record<string, string>>;
  usage: Pick<
    UsageOptions,
    'collectedUsage' | 'model' | 'endpointTokenConfig' | 'resolveEndpointTokenConfig'
  >;
  accounting: Parameters<typeof recordCollectedUsage>[0];
  onToolError: (error: unknown, toolId: string) => void;
  trace?: RemoteAgentLifecycle['trace'];
  onUsageRecorded?: (usage: {
    runId: string;
    conversationId: string;
    userId: string;
    input_tokens: number;
    output_tokens: number;
  }) => void;
  onUsageError: (error: unknown) => void;
  /** Executes a fresh or journal-resumed graph using the same scoped configuration. */
  processRun?: ProcessRun;
  /** Completes or aborts any tool choice output once the graph and accounting are registered. */
  withToolOutput?: (work: () => Promise<void>) => Promise<void>;
}

interface RemoteModelServices {
  createRun: typeof createRun;
  recordCollectedUsage: typeof recordCollectedUsage;
  createSubagentUsageSink: typeof createSubagentUsageSink;
  getBalanceConfig: typeof getBalanceConfig;
  getTransactionsConfig: typeof getTransactionsConfig;
}

const modelServices: RemoteModelServices = {
  createRun,
  recordCollectedUsage,
  createSubagentUsageSink,
  getBalanceConfig,
  getTransactionsConfig,
};

/** Starts and processes the model graph under the admitted identity and registers its usage before settlement. */
export async function executeRemoteAgentModel(
  turn: RemoteModelTurn,
  deps: RemoteModelServices = modelServices,
): ReturnType<typeof createRun> {
  const { principal, conversationId, execution, model, usage } = turn;
  const authenticated = turn.runtime.user;
  assertRemoteAgentPrincipal(principal, authenticated);
  const sdkUser = createSafeUser(authenticated);
  const run = await deps.createRun({
    ...model,
    runId: turn.runId,
    signal: execution.signal,
    // The SDK factory currently types the request-safe user projection as a database user.
    user: sdkUser as RunOptions['user'],
    tenantId: principal.tenantId,
    traceContext: { ...turn.trace?.context, endpoint: EModelEndpoint.agents },
    ...(turn.trace?.callbacks?.length && {
      modelCallbacks: [...(model.modelCallbacks ?? []), ...turn.trace.callbacks],
    }),
    subagentUsageSink: deps.createSubagentUsageSink(usage.collectedUsage),
  });
  if (!run) throw new Error('Failed to create agent run');
  const processRun: ProcessRun = turn.processRun ?? ((run, ...args) => run.processStream(...args));
  const work = async () => {
    const config = {
      runName: 'AgentRun',
      configurable: {
        thread_id: conversationId,
        user_id: principal.userId,
        user: sdkUser,
        requestBody: model.requestBody,
        ...(turn.userMCPAuthMap != null && { userMCPAuthMap: turn.userMCPAuthMap }),
      },
      recursionLimit: turn.recursionLimit,
      signal: execution.signal,
      streamMode: 'values',
      version: 'v2' as const,
    };
    try {
      await processRun(run, { messages: turn.messages }, config, {
        callbacks: {
          [Callback.TOOL_ERROR]: (_graph, error, toolId) => turn.onToolError(error, toolId),
        },
      });
    } finally {
      execution.track(
        deps
          .recordCollectedUsage(turn.accounting, {
            ...usage,
            user: principal.userId,
            conversationId,
            messageId: turn.runId,
            context: 'message',
            balance: deps.getBalanceConfig(model.appConfig),
            transactions: deps.getTransactionsConfig(model.appConfig),
          })
          .then((totals) => {
            if (totals)
              turn.onUsageRecorded?.({
                ...totals,
                runId: turn.runId,
                conversationId,
                userId: principal.userId,
              });
          })
          .catch(turn.onUsageError),
      );
    }
  };
  if (turn.withToolOutput) await turn.withToolOutput(work);
  else await work();
  return run;
}
