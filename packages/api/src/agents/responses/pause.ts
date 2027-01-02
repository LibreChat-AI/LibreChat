import { MAX_SUBAGENT_GRAPH_NODES } from 'librechat-data-provider';
import type {
  ResponseReviewCheckpoint,
  StoredResponseRecord,
  ResponseStorage,
} from '@librechat/data-schemas';
import type { Agents, TCheckpointerConfig } from 'librechat-data-provider';
import type { RunInterruptResult } from '@librechat/agents';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { AgentExecutionEnrollment } from '../remote/lifecycle';
import type { ReviewInterrupt } from '../hitl/interrupt';
import type { TurnContextPin } from '../turnContext/pin';
import type { GenerationJob } from '~/types/stream';
import type { Response } from './types';
import { hasDurableAgentInterruptCheckpoint, resolveCheckpointerConfig } from '../checkpointer';
import { checkpointOwnerNamespacePrefix } from '~/stream/checkpoints';
import { captureResponseProjectionState } from './projectionState';
import { buildPendingBackgroundResponse } from './background';
import { stoppedOutput, stoppedResponse } from './segments';
import { isReviewInterrupt } from '../hitl/interrupt';
import { responseTenantId } from './scope';

export interface ResponsePauseDependencies {
  storage: ResponseStorage;
  jobs: Pick<GenerationJobManagerClass, 'getJob'>;
  /** Capture the host's existing graph/project/code/MCP approval bindings; never caller body data. */
  buildAction: (interrupt: ReviewInterrupt, job: GenerationJob) => Promise<Agents.PendingAction>;
  /** Save the ordinary unfinished assistant turn, with existing content/privacy filtering. */
  persistUnfinished: (response: Response, action: Agents.PendingAction) => Promise<void>;
  /** Describes the saved turn as it ends if it is stopped now: nobody runs it by then. */
  prepareStopped?: (response: Response) => Promise<string>;
}

/** Capture the SDK's real, durable interrupt before exposing any resumable action. */
export async function pauseResponseForReview(
  input: {
    run: { getInterrupt: () => RunInterruptResult | undefined };
    execution: AgentExecutionEnrollment;
    record: StoredResponseRecord;
    partial: Response;
    visibleOutputTokens?: number;
    checkpointer?: TCheckpointerConfig;
    /** Kept with the paused run, as in web chat, so that it goes on with the same prompt. */
    turnContextPin?: TurnContextPin;
    channelHandoffs?: ResponseReviewCheckpoint['channelHandoffs'];
  },
  deps: ResponsePauseDependencies,
): Promise<boolean> {
  const interrupt = input.run.getInterrupt();
  if (!interrupt) return false;
  if (!isReviewInterrupt(interrupt)) throw new Error('Unsupported response interrupt');
  const { record, execution } = input;
  const job = await deps.jobs.getJob(record.responseId);
  const namespace = job?.metadata.checkpointNamespace;
  const providerExecutionId = job?.metadata.providerExecutionId;
  if (
    !job ||
    !execution.ownsSettlement ||
    job.createdAt !== record.generationCreatedAt ||
    job.createdAt !== execution.createdAt ||
    job.status !== 'running' ||
    !providerExecutionId ||
    job.metadata.providerExecutionStartedId !== providerExecutionId ||
    job.metadata.userId !== record.userId ||
    responseTenantId(job.metadata.tenantId) !== responseTenantId(record.tenantId) ||
    job.metadata.agent_id !== record.agentId ||
    job.metadata.endpoint !== 'responses' ||
    job.metadata.conversationId !== record.conversationId ||
    !namespace?.startsWith(checkpointOwnerNamespacePrefix(record.userId, record.tenantId)) ||
    input.partial.id !== record.responseId ||
    input.partial.model !== record.agentId ||
    !interrupt.checkpointId ||
    !interrupt.interruptId ||
    (interrupt.threadId != null && interrupt.threadId !== record.conversationId)
  )
    throw new Error('Response interrupt identity changed');
  const config = resolveCheckpointerConfig(input.checkpointer);
  if (
    config.type !== 'mongo' ||
    !(await hasDurableAgentInterruptCheckpoint(record.conversationId, input.checkpointer, {
      checkpointNamespace: namespace,
      checkpointId: interrupt.checkpointId,
      checkpointNs: interrupt.checkpointNs,
      interruptId: interrupt.interruptId,
    }))
  )
    throw new Error('Response interrupt checkpoint is unavailable');
  const action = await deps.buildAction(interrupt, job);
  const expiresAt = action.expiresAt;
  if (
    !action.resumeAgentIds?.includes(record.agentId) ||
    action.resumeAgentIds.length > MAX_SUBAGENT_GRAPH_NODES ||
    new Set(action.resumeAgentIds).size !== action.resumeAgentIds.length ||
    action.resumeAgentIds.some((id) => typeof id !== 'string' || !id) ||
    action.streamId !== record.responseId ||
    action.responseMessageId !== record.responseId ||
    action.conversationId !== record.conversationId ||
    action.threadId !== record.conversationId ||
    action.interruptId !== interrupt.interruptId ||
    expiresAt == null ||
    !Number.isSafeInteger(expiresAt)
  )
    throw new Error('Response review action identity changed');
  const persist = async () => {
    await deps.persistUnfinished(input.partial, action);
    const stoppedTurnJSON = await deps.prepareStopped?.(
      stoppedResponse(input.partial, stoppedOutput(input.partial.output)),
    );
    const current = await deps.storage.read(record, record.responseId);
    if (!current || current.generationCreatedAt !== execution.createdAt)
      throw new Error('Response pause journal identity changed');
    const publicResponse = {
      ...buildPendingBackgroundResponse(current),
      status: 'in_progress' as const,
    };
    const publication: Parameters<ResponseStorage['publishReview']> = [
      current,
      current.responseId,
      { execution: current },
      execution.createdAt,
      {
        actionId: action.actionId,
        providerExecutionId,
        expiresAt,
        partialResponseJSON: JSON.stringify(input.partial),
        projectionJSON: JSON.stringify(captureResponseProjectionState(input.partial)),
        ...(input.visibleOutputTokens == null
          ? {}
          : { visibleOutputTokens: input.visibleOutputTokens }),
        ...(stoppedTurnJSON == null ? {} : { stoppedTurnJSON }),
        ...(input.channelHandoffs?.length && { channelHandoffs: input.channelHandoffs }),
        pendingActionJSON: JSON.stringify(action),
        checkpointId: interrupt.checkpointId,
        checkpointNs: interrupt.checkpointNs ?? '',
        checkpointConfigJSON: JSON.stringify({
          type: config.type,
          ttl: config.ttlSeconds,
          checkpointCollectionName: config.checkpointCollectionName,
          checkpointWritesCollectionName: config.checkpointWritesCollectionName,
        }),
      },
      JSON.stringify(publicResponse),
    ];
    let published;
    try {
      published = await deps.storage.publishReview(...publication);
    } catch {
      // The write may have committed despite a lost acknowledgement. Reuse the exact
      // receipt and execution guard: storage reconciles it without republishing or
      // overriding cancellation, retirement, a newer review, or admitted resume.
      published = await deps.storage.publishReview(...publication);
    }
    if (!published.ok) throw new Error('Response pause journal publication failed');
  };
  const { turnContextPin } = input;
  return turnContextPin
    ? execution.pauseForReview(action, persist, { turnContextPin })
    : execution.pauseForReview(action, persist);
}
