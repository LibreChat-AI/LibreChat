import { v5 as uuidv5 } from 'uuid';
import { ContentTypes } from 'librechat-data-provider';
import { logger, bindGenerationWrites, withGenerationWrites } from '@librechat/data-schemas';
import type {
  ConversationMethods,
  MessageMethods,
  FixedScheduleStopTarget,
  TriggerRuns,
} from '@librechat/data-schemas';
import type { TAgentsEndpoint, TMessageContentParts, TPendingSteer } from 'librechat-data-provider';
import type {
  AbortResult,
  GenerationProtocolVersion,
  IdempotencyClaimValue,
  SerializableJobData,
} from '~/stream/interfaces/IJobStore';
import type { captureAgentCheckpointGeneration, deleteAgentCheckpoint } from './checkpointer';
import type { GenerationJobManager } from '~/stream/GenerationJobManager';
import type { ConversationWriteContext } from '~/conversations/save';
import type { AssistantConfig } from '~/protection/assistant';
import type { restoreEventProject } from './events/project';
import type { SchedulesService } from '~/schedules/service';
import type { AgentStartupTelemetry } from './startup';
import type { cancelPausedA2ATasks } from './a2a/run';
import type { GenerationJob } from '~/types/stream';
import type { Settle } from './authority/subject';
import { attachResolvedDecisions, attachAskUserQuestionArgs } from './hitl/resume';
import { fixedGeneration, persistFixedOccurrence } from '~/schedules/occurrence';
import { isListedChatJob, partialAssistantFields } from '~/stream/metadata';
import { saveAbortedUserMessage } from '~/protection/private/submission';
import { authorizeAssistantPersistence } from '~/protection/assistant';
import { generationWriteEpoch } from '~/stream/internal/providerLease';
import { hasPersistableAbortContent } from '~/stream/abortContent';
import { abortTargetId, backgroundChildJobRefusal } from './guard';
import { announceStoppedReply } from '~/conversations/announce';
import { restoreExecutionContext } from './authority/context';
import { resolveAbortedTurnPersistence } from './compaction';
import { buildAbortedResponseMetadata } from './usage';
import { getSafeErrorMetadata } from '~/utils/errors';
import { DISCORD_ASK_EVENT } from './chat/origin';
import { isHITLEnabled } from './hitl/policy';

/** Who is asking to stop the generation. */
export interface StopUser {
  id: string;
  tenantId?: string;
}

export interface StopGenerationInput {
  /** The generation's stream id (the conversation id for a chat). */
  streamId: string;
  /** The job as read by the caller; its epoch fences the abort against a replacement. */
  job: GenerationJob;
  user: StopUser;
  /** The epoch the caller expects to stop; a different live epoch is `run_replaced`. */
  generationCreatedAt?: number;
  /** Server-resolved private identity. Never constructed from public abort parameters. */
  privateTarget?: FixedScheduleStopTarget;
  /** The agents endpoint config: tool approval decides checkpoint pruning, `checkpointer`
   *  where the paused checkpoint lives. */
  agents?: {
    toolApproval?: Parameters<typeof isHITLEnabled>[0];
    checkpointer?: Parameters<typeof captureAgentCheckpointGeneration>[1];
    sdkRuntimes?: NonNullable<TAgentsEndpoint>['sdkRuntimes'];
  };
  interfaceConfig?: Parameters<MessageMethods['saveMessage']>[0]['interfaceConfig'];
  appConfig?: AssistantConfig;
  /** The caller's temporary-chat flag, used only when the job does not carry one. */
  isTemporary?: boolean;
  /** Set when the run failed and nobody stopped it: `notice` closes the answer for its reader,
   *  `error` is recorded with a scheduled run. */
  failure?: { notice: string; error: string };
}

export interface StopGenerationDeps {
  jobs: Pick<typeof GenerationJobManager, 'getJob' | 'abortJob'> &
    Partial<Pick<typeof GenerationJobManager, 'waitForPrivateStopDrain'>>;
  messages: Pick<
    MessageMethods,
    'saveMessage' | 'getPersistedPrivateTextId' | 'getPrivateMessageTexts'
  > & {
    getMessages: Parameters<typeof resolveAbortedTurnPersistence>[2]['getMessages'];
  };
  getConvo: ConversationMethods['getConvo'];
  saveConvo: ConversationMethods['saveConvo'];
  restoreEventProject: (
    job: Parameters<typeof restoreEventProject>[0],
  ) => ReturnType<typeof restoreEventProject>;
  /** The paused-checkpoint store: snapshot a legacy namespace's ids, then prune it. */
  checkpoints: {
    capture: typeof captureAgentCheckpointGeneration;
    remove: typeof deleteAgentCheckpoint;
  };
  schedules: Pick<
    SchedulesService,
    | 'beginScheduledStop'
    | 'acknowledgeScheduledStopPersistence'
    | 'recordScheduleOutcome'
    | 'beginFixedScheduleStop'
    | 'bindFixedScheduleStop'
    | 'acknowledgeFixedScheduleStop'
  > &
    Partial<Pick<SchedulesService, 'releaseFixedScheduleStop'>>;
  /** Marks the run of an event as stopped by a person. */
  runs: Pick<TriggerRuns, 'abort'>;
  /** Records how an event's run ended. */
  settleEvent: (run: Settle) => Promise<boolean>;
  /** Tells paused remote A2A agents to cancel their task when a run stops. */
  cancelPausedA2A?: typeof cancelPausedA2ATasks;
}

export type StopGenerationResult =
  | {
      ok: true;
      value: {
        streamId: string;
        /** Stopped, but the partial response or checkpoint cleanup did not persist; the
         *  manager published a reconciliation frame instead of the normal FINAL. */
        persistenceFailed: boolean;
        /** Steers that never reached an injection boundary, for the client to restore. */
        pendingSteers?: TPendingSteer[];
      };
    }
  | {
      ok: false;
      error: {
        code:
          | 'unauthorized'
          | 'run_replaced'
          | 'stop_in_progress'
          | 'run_still_active'
          | 'job_not_found';
      };
    }
  | { ok: false; error: { code: 'already_settled'; terminalStatus?: string } };

export const NEW_CONVERSATION_IDEMPOTENCY_NAMESPACE = 'd7f2518c-94b8-4fe8-97ad-2d4bdb2c9f43';
const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9:_-]{1,128}$/;

export const isValidClientRequestId = (value: unknown): value is string =>
  typeof value === 'string' && CLIENT_REQUEST_ID_PATTERN.test(value);

/** Deterministic RFC 4122 UUID v5 matching the start controller's new-chat id derivation. */
export function deriveNewConversationId(userId: string, clientRequestId: string): string {
  return uuidv5(`${userId}:${clientRequestId}`, NEW_CONVERSATION_IDEMPOTENCY_NAMESPACE);
}

/** A missing job with a started claim normally means completion. A recovery fence
 * on a new chat instead means Stop prevented the start. */
export function cancelledStart(
  isNewConvo: boolean,
  claim: IdempotencyClaimValue,
  telemetry?: AgentStartupTelemetry,
): StopResponse | undefined {
  if (!isNewConvo || claim.recoveryFence !== true) return;
  telemetry?.end('deduplicated');
  return {
    status: 409,
    body: { code: 'GENERATION_CANCELLED', error: 'Generation was cancelled before starting.' },
  };
}

type AbortTarget =
  | {
      kind: 'target';
      jobStreamId: string | null;
      job: GenerationJob | null;
      generationCreatedAt?: number;
    }
  | {
      kind: 'response';
      status: number;
      headers: Record<string, string>;
      body: StopResponse['body'];
    };

function isAbortBody(body: unknown): body is Record<string, unknown> {
  return body != null && typeof body === 'object' && !Array.isArray(body);
}

/** Resolve the abort before negotiating a live job's protocol. Early answers
 * always use the request protocol, including refusals of a foreign job. */
export async function resolveAbortTarget(
  { body, user, protocol }: { body: unknown; user: StopUser; protocol: GenerationProtocolVersion },
  jobs: Pick<
    typeof GenerationJobManager,
    'getJob' | 'getActiveJobIdsForUser' | 'fenceGenerationClaimForRecovery'
  >,
): Promise<AbortTarget> {
  const respond = ({ status, body, retryAfter }: StopResponse): AbortTarget => ({
    kind: 'response',
    status,
    headers: {
      ...(retryAfter && { 'Retry-After': retryAfter }),
      'x-librechat-generation-protocol': String(protocol),
    },
    body,
  });
  const refuse = (status: number, code: string) =>
    respond({ status, body: { code, generationProtocolVersion: protocol } });
  if (!isAbortBody(body)) return refuse(400, 'INVALID_ABORT_TARGET');
  const { streamId, conversationId, abortKey, generationCreatedAt, clientRequestId } = body;
  logger.debug('[AgentStream] Abort request', {
    conversationId,
    hasStreamId: typeof streamId === 'string' && streamId.length > 0,
    hasAbortKey: typeof abortKey === 'string' && abortKey.length > 0,
    hasClientRequestId: typeof clientRequestId === 'string' && clientRequestId.length > 0,
  });
  for (const value of [streamId, conversationId, abortKey]) {
    if (value != null && (typeof value !== 'string' || value.length === 0 || value.length > 512)) {
      return refuse(400, 'INVALID_ABORT_TARGET');
    }
  }
  if (clientRequestId != null && !isValidClientRequestId(clientRequestId)) {
    return refuse(400, 'INVALID_ABORT_TARGET');
  }
  if (
    generationCreatedAt != null &&
    (typeof generationCreatedAt !== 'number' ||
      !Number.isSafeInteger(generationCreatedAt) ||
      generationCreatedAt < 0)
  ) {
    return refuse(400, 'INVALID_GENERATION_IDENTITY');
  }

  const target = (jobStreamId: string | null, job?: GenerationJob): AbortTarget => ({
    kind: 'target',
    jobStreamId,
    job: job ?? null,
    generationCreatedAt: generationCreatedAt ?? undefined,
  });
  const concrete = abortTargetId(body);
  if (concrete) return target(concrete, await jobs.getJob(concrete));
  if (clientRequestId != null) {
    const resolved = await resolveNewChatAbortTarget(
      { user, clientRequestId, protocol, legacy: protocol < 2 },
      jobs,
    );
    return resolved.kind === 'response'
      ? respond(resolved.response)
      : target(resolved.streamId, resolved.job);
  }
  // An unknown concrete id or an empty request must never scan other chats.
  if (streamId !== 'new' && conversationId !== 'new') return target(null);
  const found = await findNewChatRun(
    { user, generationCreatedAt: generationCreatedAt ?? undefined },
    jobs,
  );
  if (!found.ok) return refuse(409, 'AMBIGUOUS_ACTIVE_RUN');
  return target(found.value?.streamId ?? null, found.value?.job);
}

export type NewChatAbortTargetResult =
  | { kind: 'job'; streamId: string; job: GenerationJob }
  | { kind: 'response'; response: StopResponse };

/** Resolves a new-chat abort by `clientRequestId` without scanning other active chats. */
export async function resolveNewChatAbortTarget(
  {
    user,
    clientRequestId,
    protocol,
    legacy,
  }: { user: StopUser; clientRequestId: string; protocol: number; legacy: boolean },
  jobs: Pick<typeof GenerationJobManager, 'getJob' | 'fenceGenerationClaimForRecovery'>,
): Promise<NewChatAbortTargetResult> {
  const streamId = deriveNewConversationId(user.id, clientRequestId);
  const reply = (status: number, body: Record<string, unknown>): NewChatAbortTargetResult => ({
    kind: 'response',
    response: { status, body: { ...body, generationProtocolVersion: protocol } },
  });
  const inspect = (job: GenerationJob): NewChatAbortTargetResult => {
    if (!canStopGeneration(job, user)) return reply(403, { error: 'Unauthorized' });
    const jobRequestId = job.metadata?.idempotencyClientRequestId;
    if (jobRequestId != null && jobRequestId !== clientRequestId) {
      return reply(404, { error: 'Job not found', streamId });
    }
    const refusal = backgroundChildJobRefusal(job);
    return refusal != null
      ? { kind: 'response', response: refusal }
      : { kind: 'job', streamId, job };
  };

  const existing = await jobs.getJob(streamId);
  if (existing != null) return inspect(existing);

  let fenced: 'fenced' | 'started' | 'unavailable';
  try {
    fenced = await jobs.fenceGenerationClaimForRecovery(
      user.id,
      clientRequestId,
      streamId,
      streamId,
    );
  } catch (error) {
    if (
      error instanceof Error &&
      /Mismatched .*generation idempotency claim/i.test(error.message)
    ) {
      return reply(404, { error: 'Job not found', streamId });
    }
    throw error;
  }
  if (fenced === 'fenced') return reply(200, { success: true, fenced: true });
  const live = await jobs.getJob(streamId);
  if (live != null) return inspect(live);
  const outcome: StopGenerationResult =
    fenced === 'started'
      ? { ok: false, error: { code: 'already_settled' } }
      : { ok: false, error: { code: 'stop_in_progress' } };
  return {
    kind: 'response',
    response: toStopResponse(outcome, { streamId, protocol, legacy }),
  };
}

/** Untenanted jobs (pre-multi-tenancy) stay stoppable when the user id matches. */
export function canStopGeneration(job: Pick<GenerationJob, 'metadata'>, user: StopUser): boolean {
  if (job.metadata?.userId !== user.id) {
    return false;
  }
  return job.metadata?.tenantId == null || job.metadata.tenantId === user.tenantId;
}

export type FindNewChatRunResult =
  | { ok: true; value: { streamId: string; job: GenerationJob } | null }
  | { ok: false; error: { code: 'ambiguous' } };

/**
 * The run that a page means when it stops a chat whose id it does not know yet. Only a run whose
 * stream is its chat's own can be meant: one that was started through the API has an id of its own
 * and no page follows it. With several such chats, the start time that the page knows tells which.
 */
export async function findNewChatRun(
  { user, generationCreatedAt }: Pick<StopGenerationInput, 'user' | 'generationCreatedAt'>,
  jobs: Pick<typeof GenerationJobManager, 'getJob' | 'getActiveJobIdsForUser'>,
): Promise<FindNewChatRunResult> {
  const streamIds = await jobs.getActiveJobIdsForUser(user.id, user.tenantId);
  const active = await Promise.all(
    streamIds.map(async (streamId) => ({ streamId, job: await jobs.getJob(streamId) })),
  );
  const found = active.flatMap(({ streamId, job }) => {
    if (job?.status !== 'running' && job?.status !== 'requires_action') return [];
    if (!canStopGeneration(job, user)) return [];
    const { conversationId } = job.metadata;
    if (conversationId && conversationId !== streamId) return [];
    if (generationCreatedAt != null && job.createdAt !== generationCreatedAt) return [];
    return [{ streamId, job }];
  });
  if (found.length > 1) return { ok: false, error: { code: 'ambiguous' } };
  return { ok: true, value: found[0] ?? null };
}

const CONTEXT = 'api/server/routes/agents/index.js';

/** The HTTP answer for a stop outcome; the route only applies it. */
export interface StopResponse {
  status: number;
  body: Record<string, unknown>;
  /** Seconds the client waits before asking again, sent as `Retry-After`. */
  retryAfter?: string;
}

/**
 * Maps a stop outcome to the chat abort route's contract. `legacy` is true for a client on
 * the first generation protocol, which reads a settled run as a success and cannot take a
 * partial persistence failure as a 200.
 */
export function toStopResponse(
  result: StopGenerationResult,
  { streamId, protocol, legacy }: { streamId: string; protocol: number; legacy: boolean },
): StopResponse {
  const generationProtocolVersion = protocol;
  if (result.ok) {
    const { persistenceFailed, pendingSteers } = result.value;
    if (persistenceFailed && legacy) {
      return {
        status: 409,
        retryAfter: '1',
        body: { code: 'ABORT_PERSISTENCE_FAILED', generationProtocolVersion },
      };
    }
    return {
      status: 200,
      body: {
        success: true,
        aborted: streamId,
        generationProtocolVersion,
        ...(persistenceFailed && { persistenceFailed: true }),
        // Steers that never reached an injection boundary — restored client-side as queued
        // chips so the user's words aren't dropped with the abort.
        ...(!persistenceFailed && pendingSteers?.length && { pendingSteers }),
      },
    };
  }
  const { error } = result;
  switch (error.code) {
    case 'run_replaced':
      return { status: 409, body: { code: 'RUN_REPLACED', generationProtocolVersion } };
    case 'stop_in_progress':
      return {
        status: 409,
        retryAfter: '1',
        body: { code: 'STOP_IN_PROGRESS', generationProtocolVersion },
      };
    case 'run_still_active':
      return {
        status: 409,
        retryAfter: '1',
        body: { code: 'RUN_STILL_ACTIVE', generationProtocolVersion },
      };
    case 'job_not_found':
      return {
        status: 404,
        body: { success: false, error: 'Job not found', streamId, generationProtocolVersion },
      };
    case 'already_settled':
      if (legacy) {
        return {
          status: 200,
          body: { success: true, aborted: streamId, generationProtocolVersion },
        };
      }
      return {
        status: 200,
        body: {
          success: false,
          settled: true,
          code: 'RUN_ALREADY_SETTLED',
          streamId,
          generationProtocolVersion,
          ...(error.terminalStatus && { terminalStatus: error.terminalStatus }),
        },
      };
    default:
      return { status: 403, body: { error: 'Unauthorized', generationProtocolVersion } };
  }
}

/**
 * Stops a running or paused generation the way the chat Stop button does: fences the
 * abort to the observed epoch, holds a scheduled run's settlement while the stopped turn
 * persists, saves the partial response (and its user prerequisite) before the FINAL is
 * published, prunes a paused checkpoint, and settles a paused scheduled occurrence.
 * Throws on unexpected failures; the caller maps the result to its own transport.
 */
export async function stopGeneration(
  input: StopGenerationInput,
  deps: StopGenerationDeps,
): Promise<StopGenerationResult> {
  const { streamId, job, user, generationCreatedAt, agents, privateTarget, failure } = input;
  const outcome = failure
    ? { status: 'error' as const, error: failure.error }
    : { status: 'interrupted' as const, error: 'Scheduled run was stopped' };
  if (!canStopGeneration(job, user)) {
    logger.warn(`[AgentStream] Unauthorized abort attempt for ${streamId} by user ${user.id}`);
    return { ok: false, error: { code: 'unauthorized' } };
  }
  if (generationCreatedAt != null && job.createdAt !== generationCreatedAt) {
    return { ok: false, error: { code: 'run_replaced' } };
  }

  logger.debug(`[AgentStream] Job found, aborting: ${streamId}`);
  // Re-attach a paused ask_user_question's args to the abort content BEFORE abortJob emits
  // the final SSE. Redis reconstructs abort content from the chunk log, which never saw
  // the pause-time stamp applied to the in-process contentParts — stamping inside abortJob
  // (not after) means the LIVE client gets the question too, not just the saved message.
  const initialResolvedAskUserQuestions = job.metadata?.resolvedAskUserQuestions;
  const shouldPruneCheckpoint =
    privateTarget != null ||
    isHITLEnabled(agents?.toolApproval) ||
    job.metadata?.pendingAction != null ||
    (initialResolvedAskUserQuestions?.length ?? 0) > 0;
  const checkpointNamespace =
    typeof job.metadata?.checkpointNamespace === 'string' ? job.metadata.checkpointNamespace : '';
  /** New jobs have an immutable saver-level namespace, so the terminal owner can delete
   * that entire namespace (including a checkpoint written after the initial read) without
   * touching a replacement. Legacy jobs share the root namespace and still need an id
   * snapshot before CAS. */
  const checkpointGeneration =
    shouldPruneCheckpoint && checkpointNamespace === ''
      ? await deps.checkpoints.capture(streamId, agents?.checkpointer, {
          throwOnError: true,
        })
      : undefined;
  // Stamp a scheduled run's Stop BEFORE signalling the abort. `abortJob` flips the job to
  // `aborted` immediately, then runs the partial-message/checkpoint persistence in
  // `beforePublish`. Without this stamp the owner settlement, reconciliation, and
  // schedule/account deletion could observe `aborted` and terminalize/erase the run
  // mid-write. The stamp is serialized: a fresh Stop already owning it means another
  // request is persisting, so we must not signal a second abort.
  const stopScheduleId = job.metadata?.scheduleId;
  const stopScheduledFor = job.metadata?.scheduledFor;
  const isScheduledStop = stopScheduleId != null && stopScheduledFor != null;
  const fixed = fixedGeneration(job.metadata, job.createdAt);
  // A paused Stop must win Mongo admission before an approval can claim it. A
  // running Stop stamps only after winning the job CAS, so it cannot block a re-pause.
  let attempt =
    fixed &&
    (!privateTarget || privateTarget.actionId
      ? await deps.schedules.beginFixedScheduleStop(privateTarget ?? fixed)
      : undefined);
  if (attempt === false) return { ok: false, error: { code: 'stop_in_progress' } };
  let scheduledStopStamped = false;
  if (!fixed && isScheduledStop) {
    const stopStamp = await deps.schedules.beginScheduledStop({
      scheduleId: stopScheduleId,
      scheduledFor: stopScheduledFor,
    });
    if (stopStamp === 'in_progress') {
      return { ok: false, error: { code: 'stop_in_progress' } };
    }
    scheduledStopStamped = stopStamp === true;
  }

  const { subject, delivery } = job.metadata?.trigger ?? {};
  if (subject?.kind === 'subscription' && delivery != null) {
    // Only how the run is shown depends on it, so a failed write does not hold up the stop.
    await deps.runs
      .abort({ subject, delivery }, 'stop')
      .catch((error: unknown) =>
        logger.warn('[events] a stop was not put on record', getSafeErrorMetadata(error)),
      );
  }

  let fixedPersisted = false;
  const abortResult = await deps.jobs.abortJob(streamId, {
    expectedCreatedAt: job.createdAt,
    ...(failure ? { failed: true } : { stopped: true }),
    ...(privateTarget && {
      expectedProviderExecutionId: privateTarget.providerExecutionId,
      expectedActiveStatus: privateTarget.actionId ? 'requires_action' : 'running',
    }),
    transformAbortContent: (content, abortJobData) => {
      if (!Array.isArray(content)) {
        return content;
      }
      const abortedAskPayload = abortJobData.pendingAction?.payload as
        | {
            type?: string;
            questions?: unknown;
            question?: unknown;
            tool_call_id?: string;
          }
        | undefined;
      const answeredContent = attachResolvedDecisions(content, abortJobData);
      /* A run that never showed a turn leaves none behind. */
      if (
        failure &&
        (abortJobData.createdEventEmitted === true || hasPersistableAbortContent(answeredContent))
      )
        return [...answeredContent, { type: ContentTypes.ERROR, error: failure.notice }];
      return abortedAskPayload?.type === 'ask_user_question'
        ? attachAskUserQuestionArgs(
            answeredContent,
            (Array.isArray(abortedAskPayload.questions)
              ? { questions: abortedAskPayload.questions }
              : abortedAskPayload.question) as Parameters<typeof attachAskUserQuestionArgs>[1],
            abortedAskPayload.tool_call_id,
          )
        : answeredContent;
    },
    /** Persist every parent-row prerequisite before publishing the ordinary abort FINAL.
     * That frame can immediately drain a queued follow-up, whose parent must already exist
     * and whose graph must not see a stale HITL checkpoint. Throwing makes the manager
     * publish a conservative reconciliation frame instead of an unsafe normal FINAL. */
    beforePublish: async (pending) => {
      const save = () =>
        persistFixedOccurrence(
          pending.jobData ?? undefined,
          user.id,
          fixed?.conversationId ?? streamId,
          () =>
            withGenerationWrites(() => {
              const job = pending.jobData;
              if (job?.providerWritesFenced) {
                bindGenerationWrites(
                  {
                    user: job.userId,
                    tenantId: job.tenantId,
                    conversationId: job.conversationId ?? streamId,
                  },
                  job.providerWriteEpoch ?? generationWriteEpoch(job.createdAt),
                );
              }
              return persistStoppedTurn(pending, {
                input,
                deps,
                shouldPruneCheckpoint,
                checkpointNamespace,
                checkpointGeneration,
              });
            }),
        );
      if (!fixed) return save();
      if (privateTarget && !attempt) {
        attempt = await deps.schedules.beginFixedScheduleStop(privateTarget);
        if (!attempt) throw new Error('Fixed schedule Stop claim changed');
      }
      if (!attempt) return save();
      const providerExecutionId = pending.jobData?.providerExecutionId;
      if (
        pending.jobData?.createdAt !== fixed.createdAt ||
        pending.jobData.fixedScheduleToken !== job.metadata?.fixedScheduleToken ||
        !providerExecutionId ||
        !(await deps.schedules.bindFixedScheduleStop({ ...fixed, attempt, providerExecutionId }))
      )
        throw new Error('Fixed schedule Stop generation changed');
      if (privateTarget) {
        if (!deps.jobs.waitForPrivateStopDrain)
          throw new Error('Private Stop drain is unavailable');
        await deps.jobs.waitForPrivateStopDrain(streamId, fixed.createdAt, providerExecutionId);
      }
      await save();
      fixedPersisted = true;
    },
  });

  // The abort did not land (replaced/still-active/already-settled), so no persistence is in
  // flight: release the Stop barrier we armed rather than deferring this occurrence's
  // settlement for the full stale-owner window. A retry or a replacement generation
  // re-stamps its own; the acknowledgement is fenced to the occurrence, not a generation,
  // so it cannot settle a successor through its predecessor.
  if (scheduledStopStamped && !abortResult.success && stopScheduleId && stopScheduledFor) {
    await deps.schedules.acknowledgeScheduledStopPersistence({
      scheduleId: stopScheduleId,
      scheduledFor: stopScheduledFor,
    });
    scheduledStopStamped = false;
  }
  if (privateTarget && attempt && !abortResult.success) {
    await deps.schedules.releaseFixedScheduleStop?.({ ...privateTarget, attempt });
  }
  if (abortResult.failureReason === 'generation_replaced') {
    return { ok: false, error: { code: 'run_replaced' } };
  }
  if (abortResult.failureReason === 'job_still_active') {
    return { ok: false, error: { code: 'run_still_active' } };
  }
  if (!abortResult.success) {
    // The caller authorized a live generation, but the manager can lose its terminal CAS
    // to natural completion/error (or observe deletion before its own lookup). Never claim
    // that Stop won when no abort FINAL exists.
    if (!abortResult.jobData) {
      return { ok: false, error: { code: 'job_not_found' } };
    }
    const currentJob = await deps.jobs.getJob(streamId);
    if (currentJob && currentJob.createdAt !== job.createdAt) {
      return { ok: false, error: { code: 'run_replaced' } };
    }
    if (currentJob?.status === 'running' || currentJob?.status === 'requires_action') {
      return { ok: false, error: { code: 'run_still_active' } };
    }
    return {
      ok: false,
      error: {
        code: 'already_settled',
        ...(currentJob?.status && { terminalStatus: currentJob.status }),
      },
    };
  }
  logger.debug(`[AgentStream] Job aborted successfully: ${streamId}`, {
    abortResultSuccess: abortResult.success,
    abortResultUserMessageId: abortResult.jobData?.userMessage?.messageId,
    abortResultResponseMessageId: abortResult.jobData?.responseMessageId,
  });

  deps.cancelPausedA2A?.(
    abortResult.jobData?.a2aPausedTasks ??
      abortResult.jobData?.pendingAction?.a2aPausedTasks ??
      job.metadata?.a2aPausedTasks ??
      job.metadata?.pendingAction?.a2aPausedTasks,
    { endpoints: { agents } },
  );

  // `beforePublish` has run: its partial-message and checkpoint writes have either landed
  // or failed. Acknowledge the Stop ONLY on success — that releases the owner's settlement
  // barrier so the run can terminalize. On a persistence failure the barrier stays
  // unresolved: the run stays preserved (the client retries; the stale-owner timeout is the
  // bounded recovery) rather than settling over an incomplete write.
  if (
    scheduledStopStamped &&
    !abortResult.persistenceFailed &&
    stopScheduleId &&
    stopScheduledFor
  ) {
    await deps.schedules.acknowledgeScheduledStopPersistence({
      scheduleId: stopScheduleId,
      scheduledFor: stopScheduledFor,
      // Re-drive the terminal outcome from here for a RUNNING generation: its owner calls
      // recordScheduleOutcome once, and if that call's Stop barrier deferred (slow
      // beforePublish), nothing would settle the run where no schedule reconciler is
      // armed. recordRunOutcome is match-guarded and idempotent, so an owner that already
      // settled makes this a no-op. A paused job is settled explicitly below.
      ...(job.status !== 'requires_action' && {
        settle: {
          ...outcome,
          conversationId: job.metadata?.conversationId ?? streamId,
        },
      }),
    });
  }

  const providerExecutionId = abortResult.jobData?.providerExecutionId;
  const fixedAcknowledged =
    fixed && attempt && providerExecutionId && fixedPersisted && !abortResult.persistenceFailed
      ? await deps.schedules.acknowledgeFixedScheduleStop({
          ...fixed,
          attempt,
          providerExecutionId,
        })
      : false;
  let fixedSettled = false;
  if (fixed && fixedAcknowledged) {
    fixedSettled = await deps.schedules.recordScheduleOutcome({
      scheduleId: fixed.scheduleId,
      scheduledFor: fixed.scheduledFor,
      streamId,
      jobCreatedAt: fixed.createdAt,
      ...(streamId !== fixed.conversationId && { providerExecutionId }),
      ...outcome,
      conversationId: fixed.conversationId,
    });
  }

  // A paused generation has no live provider owner left to report the stop. Persist its
  // scheduled occurrence here, after abortJob's required partial response/checkpoint work
  // AND its acknowledgement above, while running generations continue to settle from
  // their owning request/resume controller. A failed persistence skips settlement so the
  // incomplete run is not terminalized.
  if (
    !fixed &&
    job.status === 'requires_action' &&
    job.metadata?.scheduleId &&
    !abortResult.persistenceFailed
  ) {
    await deps.schedules.recordScheduleOutcome({
      scheduleId: job.metadata.scheduleId,
      scheduledFor: job.metadata.scheduledFor as string,
      streamId,
      jobCreatedAt: job.createdAt,
      status: 'interrupted',
      conversationId: job.metadata.conversationId ?? streamId,
      clearConversationId: abortResult.jobData?.createdEventEmitted !== true,
      error: 'Scheduled run was stopped while awaiting approval',
    });
  }

  // The same for an event's run, which would else read as waiting for its owner until the sweep.
  if (
    subject?.kind === 'subscription' &&
    job.status === 'requires_action' &&
    !abortResult.persistenceFailed
  ) {
    try {
      await deps.settleEvent({
        executionContext: restoreExecutionContext({ user }, job.metadata),
        status: 'interrupted',
        error: 'Scheduled run was stopped',
        conversationId: job.metadata.conversationId ?? streamId,
        jobCreatedAt: job.createdAt,
      });
    } catch (error) {
      logger.warn('[events] a stopped run was left to the sweep', getSafeErrorMetadata(error));
    }
  }

  return {
    ok: true,
    value: {
      streamId,
      persistenceFailed:
        abortResult.persistenceFailed === true ||
        (fixed != null && !fixedAcknowledged) ||
        (privateTarget != null && !fixedSettled),
      ...(abortResult.pendingSteers != null && { pendingSteers: abortResult.pendingSteers }),
    },
  };
}

/** A subscription Stop may insert only through the original, still-current fire's fence. */
async function ensureStoppedEventConversation(
  job: SerializableJobData,
  ctx: ConversationWriteContext,
  deps: StopGenerationDeps,
): Promise<void> {
  const { conversationId } = job;
  if (conversationId == null || conversationId === '') {
    throw new Error('Event automation conversation unavailable');
  }
  if (await deps.getConvo(ctx.userId, conversationId)) return;
  const initialProject = deps.restoreEventProject(job);
  if (initialProject == null || job.compact === true) {
    // A job without an authorized insert intent (including a legacy job) can only update.
    throw new Error('Event automation conversation unavailable');
  }
  const runtime = job.mcpRequestBody;
  const conversation = await deps.saveConvo(
    { ...ctx, initialProject },
    {
      conversationId,
      endpoint: job.endpoint,
      model: job.model,
      agent_id: job.agent_id,
      codeEnvironmentMode: runtime?.codeEnvironmentMode,
      codeWorkspaces: runtime?.codeWorkspaces,
    },
    {
      context: `${CONTEXT} - abort event conversation`,
      appendMessageIds: [],
      initialAgentId: job.agent_id,
    },
  );
  if (conversation == null || !('conversationId' in conversation)) {
    throw new Error('Event automation conversation could not be persisted');
  }
}

/** The required durable work of a stopped turn, run inside `abortJob` before the FINAL. */
async function persistStoppedTurn(
  pending: AbortResult,
  context: {
    input: StopGenerationInput;
    deps: StopGenerationDeps;
    shouldPruneCheckpoint: boolean;
    checkpointNamespace: string;
    checkpointGeneration: Awaited<ReturnType<typeof captureAgentCheckpointGeneration>> | undefined;
  },
): Promise<void> {
  const { input, deps, shouldPruneCheckpoint, checkpointNamespace, checkpointGeneration } = context;
  const { streamId, user, agents } = input;
  const persistenceErrors: unknown[] = [];
  const { jobData, text, content } = pending;
  /** `abortJob` treats a delivered `created` event as a real turn even when every streamed
   * part is filtered out (for example, an interrupt before the model's first non-whitespace
   * token). Its normal FINAL therefore carries an empty unfinished assistant. Persist that
   * same row before publishing, including when its id is the underscore-suffixed
   * preliminary id rendered by `created`. Otherwise interrupt-and-send immediately posts
   * that unsaved id as its parent and the preliminary-parent fence correctly rejects it. */
  const shouldPersistAbortedTurn =
    hasPersistableAbortContent(content) || jobData?.createdEventEmitted === true;
  /** The stopped turn's persistence plan (which rows to write, and whether the normal FINAL
   *  must be withheld for a reconciliation frame instead), decided from the compaction
   *  anchor. */
  const plan = await resolveAbortedTurnPersistence(jobData, shouldPersistAbortedTurn, {
    userId: user.id,
    getMessages: deps.messages.getMessages,
  });
  persistenceErrors.push(...plan.persistenceErrors);

  const messageContext = {
    messageHistoryRevision: jobData?.messageHistoryRevision,
    userId: user.id,
    // Source from the job: the stop request does not carry the original temporary flag.
    isTemporary: jobData?.isTemporary ?? input.isTemporary,
    expiredAt: jobData?.retentionExpiresAt ? new Date(jobData?.retentionExpiresAt) : undefined,
    interfaceConfig: input.interfaceConfig,
  } satisfies ConversationWriteContext;
  const needsParent =
    jobData != null &&
    isListedChatJob(jobData) &&
    (jobData.trigger?.subject?.kind === 'subscription' || jobData.eventProject != null);
  let canWrite = Boolean(
    jobData?.userMessage?.messageId && jobData.responseMessageId && plan.writeResponseRow,
  );
  if (canWrite && needsParent) {
    try {
      if (jobData.userId !== user.id || (jobData.tenantId ?? null) !== (user.tenantId ?? null)) {
        throw new Error('Event automation stop identity mismatch');
      }
      await ensureStoppedEventConversation(jobData, messageContext, deps);
    } catch (error) {
      persistenceErrors.push(error);
      canWrite = false;
    }
  }
  if (canWrite && jobData?.userMessage && jobData.responseMessageId) {
    const requestMessage = {
      model: jobData.model,
      ...jobData.userMessage,
      conversationId: jobData.conversationId,
      sender: 'User',
      endpoint: jobData.endpoint,
      isCreatedByUser: true,
      user: user.id,
    } as Parameters<MessageMethods['saveMessage']>[1];
    const responseMessage: Parameters<MessageMethods['saveMessage']>[1] = {
      messageId: jobData.responseMessageId,
      parentMessageId: jobData.userMessage.messageId,
      conversationId: jobData.conversationId,
      content: content || [],
      text: text || '',
      sender: jobData.sender || 'AI',
      endpoint: jobData.endpoint,
      iconURL: jobData.iconURL,
      model: jobData.model,
      unfinished: plan.responseUnfinished,
      ...partialAssistantFields(jobData, input.failure == null),
      error: false,
      isCreatedByUser: false,
      ...(Array.isArray(jobData.userSubmittedPaths) &&
        jobData.userSubmittedPaths.length > 0 && {
          userSubmittedPaths: jobData.userSubmittedPaths,
        }),
      ...(Array.isArray(jobData.userSubmittedMessageFieldPaths) &&
        jobData.userSubmittedMessageFieldPaths.length > 0 && {
          userSubmittedMessageFieldPaths: jobData.userSubmittedMessageFieldPaths,
        }),
      /** The run published its compact context meta onto the job ahead of each model call;
       * the stopped response must carry it so the next turn seeds the same tiers. A job
       * with none unsets what an earlier pause stored on this row. */
      contextMeta: jobData.contextMeta ?? null,
      user: user.id,
    };
    const abortMetadata = buildAbortedResponseMetadata(jobData);
    // Discord can read the reply after the job is gone. An unfinished snapshot alone
    // can also belong to a running turn or one waiting for approval.
    const trigger = jobData.trigger;
    if (trigger?.subject == null && trigger?.delivery?.event.type === DISCORD_ASK_EVENT) {
      responseMessage.metadata = { ...abortMetadata, stopped: true };
    } else if (abortMetadata) {
      responseMessage.metadata = abortMetadata;
    }

    /** `created` fires before BaseClient starts its asynchronous user write. A very early
     * interrupt can reach this barrier with neither row stored. Both writes are idempotent
     * upserts; await the user prerequisite first, but still attempt the child write and
     * checkpoint cleanup. A compaction skips the prerequisite: its anchor is the persisted
     * leaf itself. */
    let persistedRequestId: unknown;
    if (plan.writeUserRow) {
      try {
        const persistedRequest = await saveAbortedUserMessage(
          deps.messages,
          messageContext,
          requestMessage,
          { context: `${CONTEXT} - abort user prerequisite` },
          user.tenantId,
          pending.finalEvent as Parameters<typeof saveAbortedUserMessage>[5],
        );
        if (!persistedRequest) {
          throw new Error('Abort user prerequisite was not persisted');
        }
        persistedRequestId = persistedRequest._id;
      } catch (error) {
        persistenceErrors.push(error);
      }
    }

    try {
      authorizeAssistantPersistence(
        input.appConfig,
        user,
        messageContext.userId,
        responseMessage,
        jobData.assistantProtected === true || jobData.assistantBatch === true,
      );
      const persistedResponse = await deps.messages.saveMessage(messageContext, responseMessage, {
        context: `${CONTEXT} - abort endpoint`,
        providerBlock: jobData.providerBlock,
        requireParent: plan.requireParent,
      });
      if (!persistedResponse) {
        throw new Error('Abort response was not persisted');
      }
      logger.debug(`[AgentStream] Saved partial response for: ${streamId}`);
      /* When Stop wins the terminal claim the request controller returns before its own
         stamp, so this is the only place a stopped turn's reply reaches the unseen-reply
         indicator. The two rows just written are handed over directly so the conversation
         write does not reload the message list between Stop and the FINAL event. */
      const announced = await announceStoppedReply({ saveConvo: deps.saveConvo }, {
        ctx: messageContext,
        conversationId: jobData.conversationId,
        endpoint: jobData.endpoint,
        model: jobData.model,
        reply: {
          messageId: persistedResponse.messageId,
          content: content as TMessageContentParts[],
          attachments: responseMessage.attachments,
        },
        finalEvent: pending.finalEvent,
        appendMessageIds: [persistedRequestId, persistedResponse._id],
        noUpsert: needsParent || jobData.fixedScheduleToken != null,
        context: `${CONTEXT} - abort reply stamp`,
      } as Parameters<typeof announceStoppedReply>[1]);
      if ((needsParent || jobData.fixedScheduleToken != null) && !announced) {
        throw new Error('Stopped messages could not be recorded on the conversation');
      }
    } catch (error) {
      persistenceErrors.push(error);
    }
  }

  /** Attempt checkpoint cleanup even when the message write failed, and the message write
   * even when cleanup will fail. Any failure still suppresses the normal FINAL after all
   * required work has been attempted. */
  if (shouldPruneCheckpoint) {
    try {
      await deps.checkpoints.remove(
        jobData?.fixedScheduleToken ? (jobData.conversationId ?? streamId) : streamId,
        agents?.checkpointer,
        checkpointGeneration,
        checkpointNamespace !== ''
          ? { throwOnError: true, checkpointNamespace }
          : { throwOnError: true },
      );
    } catch (error) {
      persistenceErrors.push(error);
    }
  }

  if (persistenceErrors.length === 1) {
    throw persistenceErrors[0];
  }
  if (persistenceErrors.length > 1) {
    const error = new Error('Abort message persistence and checkpoint cleanup failed') as Error & {
      causes?: unknown[];
    };
    error.causes = persistenceErrors;
    throw error;
  }
}
