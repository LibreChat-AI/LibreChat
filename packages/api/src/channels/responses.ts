import { logger } from '@librechat/data-schemas';
import {
  isFailedToolOutput,
  CHANNEL_RUN_FAILURES,
  CHANNEL_REFUSAL_REASON_MAX_CHARS,
} from 'librechat-data-provider';
import type {
  ChannelPreviewConfig,
  ChannelRunFailureCode,
  ChannelRunIncomplete,
  ChannelRunSnapshot,
  ChannelRunLiveTask,
  ChannelRunLive,
} from 'librechat-data-provider';
import type {
  ChannelRunRecord,
  ChannelRunStorage,
  ResponseHandoff,
  ResponseStorage,
  ResponseOwner,
  AgentMethods,
} from '@librechat/data-schemas';
import type { FunctionCallOutputItem, Response } from '~/agents/responses/types';
import type { BackgroundResponseResult } from '~/agents/responses/background';
import type { GenerationJobMetadata } from '~/types';
import { handoffTarget, sanitizePreviewTaskIdentity } from '~/agents/remote/preview';
import { BACKGROUND_SIGN_IN_REQUIRED_CODE } from '~/auth/background/errors';
import { responseOutputText } from '~/agents/responses/segments';
import { NOT_STARTED_IN_TIME } from '~/agents/responses/refusal';
import { responseHandoffs } from '~/agents/responses/types';
import { getToolFailure } from '~/agents/failures/reason';
import { nameHandoffs } from '~/agents/remote/handoffs';
import { getSafeErrorMetadata } from '~/utils/errors';
import { ownsGeneration } from '~/stream/metadata';
import { ChannelExecutionError } from './errors';

/** What a projection reads from a run's generation job: who owns it and the answer so far. */
export interface ChannelGenerationJob {
  createdAt: number;
  metadata: Pick<
    GenerationJobMetadata,
    'userId' | 'tenantId' | 'preview' | 'previewLength' | 'previewActivity' | 'previewTasks'
  >;
}

export interface ChannelResponseProjection {
  snapshot: ChannelRunSnapshot;
  generationCreatedAt?: number;
  /** The answer so far while the response runs; for the gateway only, never stored. */
  live?: ChannelRunLive;
  /** Final task outcomes for the gateway only, omitted from the run snapshot. Reading them looks
   *  up the names this viewer may see, so it is done after the snapshot is saved. */
  tasks?: () => Promise<ChannelRunLiveTask[]>;
}

export interface ChannelResponseProjectionDependencies {
  storage: Pick<ResponseStorage, 'read'>;
  /** Reads through live source-key, owner, tenant, role and Agent authorization. */
  readResponse: (owner: ResponseOwner, responseId: string) => Promise<BackgroundResponseResult>;
  cancelResponse: (owner: ResponseOwner, responseId: string) => Promise<BackgroundResponseResult>;
  /** The run's generation job, where its answer so far is published; absent: no answer so far. */
  readJob?: (responseId: string) => Promise<ChannelGenerationJob | undefined>;
  /** The names of handoff targets that the viewer may see; absent: a handoff names no one. */
  getRemoteAgentNames?: AgentMethods['getRemoteAgentNames'];
  now?: () => number;
}

/** Revoked channel authority can retire its exact response without recovering execution authority. */
export function createChannelResponseRetirement(deps: {
  storage: Pick<ResponseStorage, 'readCleanupIdentity'>;
  recovery: Pick<ChannelRunStorage, 'recoverResponse'>;
  /** Whether the run's key can still start a response; absent: it is assumed to. */
  isCredentialCurrent?: (run: ChannelRunRecord) => Promise<boolean>;
  retireResponse: (owner: ResponseOwner, responseId: string) => Promise<'stopped' | 'pending'>;
  now?: () => number;
}): (run: ChannelRunRecord) => Promise<'stopped' | 'pending'> {
  return async (run) => {
    if (
      run.execution?.protocol !== 'responses' ||
      !run.cancellationRequested ||
      run.errorCode !== 'channel_authority_changed'
    )
      throw new ChannelExecutionError('execution_identity_changed');
    if (!run.execution.responseId) {
      if (!run.leaseOwner) throw new ChannelExecutionError('execution_identity_changed');
      // The key first: a response stored while it could still start one is then found.
      const usable = (await deps.isCredentialCurrent?.(run)) ?? true;
      const recovered = await deps.recovery.recoverResponse(
        run.tenantId,
        { runId: run.runId, owner: run.leaseOwner, epoch: run.leaseEpoch },
        (deps.now ?? Date.now)(),
      );
      if (!recovered) return usable ? 'pending' : 'stopped';
      run = recovered;
    }
    const responseId = run.execution?.responseId;
    if (!responseId) return 'pending';
    const owner = {
      userId: run.principal.userId,
      tenantId: run.tenantId === '_' ? undefined : run.tenantId,
    };
    const stored = await deps.storage.readCleanupIdentity(owner, responseId);
    if (
      stored &&
      (stored.responseId !== responseId ||
        stored.userId !== owner.userId ||
        (stored.tenantId || undefined) !== (owner.tenantId || undefined) ||
        stored.agentId !== run.agentId ||
        stored.requestKey !== `channel:${run.runId}` ||
        stored.conversationId !== run.execution!.conversationId ||
        stored.parentMessageId !== run.execution!.parentMessageId ||
        (run.execution!.apiKeyId != null && stored.sourceKeyId !== run.execution!.apiKeyId))
    )
      throw new ChannelExecutionError('execution_identity_changed');
    // The private retirement owner resolves missing rows from cleanup/job identities;
    // absence here never proves that a provider stopped.
    return deps.retireResponse(owner, responseId);
  };
}

const transientFailures = new Set(['server_error', 'model_error', 'too_many_requests']);

/** Failures that asking again can end; the others need somebody to change something first. */
const passing = new Set<ChannelRunFailureCode>([
  'model_busy',
  'timed_out',
  'not_started_in_time',
  'tool_sign_in',
  'tool_unavailable',
  'plugin_check_failed',
]);

const reasons = new Set<string>([
  ...CHANNEL_RUN_FAILURES,
  'insufficient_quota',
  BACKGROUND_SIGN_IN_REQUIRED_CODE,
]);

/** The stored reason of a failed response, if this server knows it. */
function failureReason({ status, reason, error }: Response): ChannelRunFailureCode | undefined {
  if (status !== 'failed') return undefined;
  /** No run gave a reason: it never started. */
  if (error?.code === NOT_STARTED_IN_TIME) return NOT_STARTED_IN_TIME;
  return reason && reasons.has(reason) ? reason : undefined;
}

/** What an answer had to do without: the run went on although an MCP server did not load. */
function leftOut({ status, mcp }: Response): ChannelRunFailureCode | undefined {
  if (status !== 'completed' && status !== 'incomplete') return undefined;
  const skipped = mcp?.filter((outcome) => outcome.status !== 'ready');
  return skipped?.length ? getToolFailure(skipped) : undefined;
}

function retryableFailure(response: Response): boolean {
  if (response.status === 'failed') {
    const reason = failureReason(response);
    if (reason) return passing.has(reason);
    return !response.error || transientFailures.has(response.error.type);
  }
  if (response.status === 'incomplete') {
    return !response.incomplete_details || response.incomplete_details.reason === 'other';
  }
  return false;
}

/** The limit that ended an answer early. Such a run is answered: a retry would end there again. */
function reachedLimit(response: Response): ChannelRunIncomplete | undefined {
  const reason = response.status === 'incomplete' && response.incomplete_details?.reason;
  return reason && reason !== 'other' ? reason : undefined;
}

function snapshotStatus(response: Response): ChannelRunSnapshot['status'] {
  switch (response.status) {
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    case 'incomplete':
      return reachedLimit(response) ? 'completed' : 'failed';
    case 'failed':
      return 'failed';
    default:
      return response.required_action ? 'requires_action' : 'running';
  }
}

/** A handoff's card before a name is confirmed for it. */
function handoffTask({ id, status }: ResponseHandoff): ChannelRunLiveTask {
  return { id, name: 'Agent', status };
}

/**
 * Open calls are omitted from interrupted Responses. The private handoff rows survive that
 * filter, and only a recorded switch can complete a transfer, even on a successful response.
 */
function responseTasks(response: Response): ChannelRunLiveTask[] {
  const handoffs = new Map(response[responseHandoffs]?.map((task) => [task.id, task]));
  const outputs = new Map<string, FunctionCallOutputItem>();
  for (const item of response.output) {
    if (item.type === 'function_call_output') outputs.set(item.call_id, item);
  }
  const tasks: ChannelRunLiveTask[] = [];
  let index = 0;
  for (const item of response.output) {
    if (item.type !== 'function_call') continue;
    const identity = sanitizePreviewTaskIdentity(item.call_id, item.name, ++index);
    if (!identity) continue;
    if (handoffTarget(item.name) != null) {
      const row = handoffs.get(identity.id);
      handoffs.delete(identity.id);
      tasks.push({ ...identity, name: 'Agent', status: row?.status ?? 'error' });
      continue;
    }
    const result = outputs.get(item.call_id);
    const succeeded =
      item.status === 'completed' &&
      result?.status === 'completed' &&
      !isFailedToolOutput(result.output);
    tasks.push({ ...identity, status: succeeded ? 'complete' : 'error' });
  }
  for (const row of handoffs.values()) tasks.push(handoffTask(row));
  return tasks;
}

/** Delivery projection only: never starts an Agent, rebuilds a transcript or infers completion. */
export function createChannelResponseProjection(deps: ChannelResponseProjectionDependencies) {
  /** What the run does and has written, only from its own recorded generation and for its owner. */
  async function live(
    responseId: string,
    owner: { userId: string; tenantId?: string },
    createdAt: number | undefined,
  ): Promise<ChannelRunLive | undefined> {
    if (!deps.readJob || createdAt == null) return;
    let job: ChannelGenerationJob | undefined;
    try {
      job = await deps.readJob(responseId);
    } catch (error) {
      // Optional: an unreadable job store hides the answer so far, never the run's state.
      logger.warn('[Channels] The answer so far is unavailable', getSafeErrorMetadata(error));
      return;
    }
    if (!job || !ownsGeneration(job, { ...owner, createdAt })) return;
    const {
      preview: text = '',
      previewLength = 0,
      previewActivity: activity,
      previewTasks: tasks,
    } = job.metadata;
    if (!text && !activity && !tasks?.length) return;
    return {
      text,
      length: Math.max(previewLength, text.length),
      ...(activity ? { activity } : {}),
      ...(tasks?.length ? { tasks } : {}),
    };
  }
  return async (
    run: ChannelRunRecord,
    settings?: ChannelPreviewConfig,
  ): Promise<ChannelResponseProjection> => {
    const execution = run.execution;
    if (execution?.protocol !== 'responses' || !execution.responseId)
      throw new ChannelExecutionError('execution_not_prepared');
    const owner = {
      userId: run.principal.userId,
      tenantId: run.tenantId === '_' ? undefined : run.tenantId,
    };
    const stored = await deps.storage.read(owner, execution.responseId);
    if (
      !stored ||
      stored.agentId !== run.agentId ||
      stored.requestKey !== `channel:${run.runId}` ||
      stored.conversationId !== execution.conversationId ||
      stored.parentMessageId !== execution.parentMessageId ||
      (execution.apiKeyId != null && stored.sourceKeyId !== execution.apiKeyId) ||
      (execution.generationCreatedAt != null &&
        stored.generationCreatedAt !== execution.generationCreatedAt)
    )
      throw new ChannelExecutionError('execution_identity_changed');
    const result = await (run.cancellationRequested ? deps.cancelResponse : deps.readResponse)(
      owner,
      execution.responseId,
    );
    if (!result.ok) throw new ChannelExecutionError('execution_identity_changed');
    const response = result.response;
    if (
      response.id !== execution.responseId ||
      response.model !== run.agentId ||
      !response.background ||
      !response.store
    )
      throw new ChannelExecutionError('execution_identity_changed');
    const terminal = ['completed', 'failed', 'incomplete', 'cancelled'].includes(response.status);
    const status = snapshotStatus(response);
    const action = response.required_action;
    const preview =
      settings?.mode !== 'off' && status === 'running' && !run.cancellationRequested
        ? await live(response.id, owner, stored.generationCreatedAt)
        : undefined;
    const showTitles = settings?.mode !== 'off' && settings?.taskDisplayMode !== 'off';
    if (!showTitles && preview) delete preview.tasks;
    /* A run that waits reports only the switches it made: its other tasks are still open. */
    const handoffs = response[responseHandoffs] ?? [];
    let tasks: ChannelRunLiveTask[] = [];
    if (terminal) tasks = responseTasks(response);
    else if (status === 'requires_action') tasks = handoffs.map(handoffTask);
    const incomplete = reachedLimit(response);
    const reason = failureReason(response);
    const skipped = leftOut(response);
    return {
      generationCreatedAt: stored.generationCreatedAt,
      ...(preview ? { live: preview } : {}),
      ...(tasks.length
        ? {
            tasks: async () =>
              showTitles
                ? nameHandoffs(
                    tasks,
                    handoffs,
                    owner,
                    deps.getRemoteAgentNames,
                    settings?.intervalMs,
                  )
                : tasks,
          }
        : {}),
      snapshot: {
        responseId: response.id,
        status,
        ...(incomplete && { incomplete }),
        ...(status === 'failed' && retryableFailure(response) ? { retryable: true } : {}),
        ...(reason && { failureCode: reason }),
        ...(reason === 'plugin_refused' &&
          response.error && {
            failureReason: response.error.message.slice(0, CHANNEL_REFUSAL_REASON_MAX_CHARS),
          }),
        ...(skipped && { toolsLeftOut: skipped }),
        ...(response.recovery ? { recovery: response.recovery } : {}),
        text: terminal ? responseOutputText(response) : '',
        elapsedMs: Math.max(
          0,
          (response.completed_at == null
            ? (deps.now ?? Date.now)()
            : response.completed_at * 1000) - run.receivedAt,
        ),
        ...(response.accounting ? { accounting: response.accounting } : {}),
        ...(response.usage
          ? {
              usage: {
                inputTokens: response.usage.input_tokens,
                outputTokens: response.usage.output_tokens,
                totalTokens: response.usage.total_tokens,
                cachedTokens: response.usage.input_tokens_details.cached_tokens,
                reasoningTokens: response.usage.output_tokens_details.reasoning_tokens,
              },
            }
          : {}),
        ...(!terminal && action
          ? {
              pendingAction: {
                actionId: action.action_id,
                kind: action.kind === 'question' ? ('ask_user_question' as const) : action.kind,
                expiresAt: action.expires_at * 1000,
              },
            }
          : {}),
      },
    };
  };
}
