import { randomUUID } from 'node:crypto';
import { redactKeys, fixedOccurrenceToken } from '@librechat/data-schemas';
import {
  DEFAULT_REDIS_FINALIZATION_RECOVERY_TIMEOUT_MS,
  ViolationTypes,
} from 'librechat-data-provider';
import type { logger, ScheduleMethods } from '@librechat/data-schemas';
import type { TAgentsEndpoint } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type {
  RecordScheduleOutcomeInput,
  ScheduleExecutionMethods,
  ScheduleResumeOptions,
} from './contracts';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { FixedResumeOutcome } from '~/stream/interfaces/IJobStore';
import type { OwnerTextFactory } from '~/protection/private/owner';
import type { TurnFailure } from '~/agents/authority/settle';
import type { GenerationJob } from '~/types/stream';
import type { ServerRequest } from '~/types/http';
import type { ConversationClaim } from './claim';
import {
  isGenerationJobLost,
  isRedisOutage,
  isRedisStreamInterrupted,
  retryRedisFinalization,
} from '~/stream/redisOutage';
import { GENERATION_RECOVERY_FAILED_ERROR } from '~/stream/GenerationJobManager';
import { getChatFallbackText, getPlainErrorText } from '~/agents/failures/host';
import { readEventBinding, extendChatTurnOrigin } from '~/agents/chat/origin';
import { PROJECT_CONTEXT_CHANGED_REASON } from '~/projects/resume';
import { classifyTurnFailure } from '~/agents/authority/settle';
import { logGenerationResumeFailure } from '~/stream/admission';
import { isStopConfirmed } from '~/stream/interfaces/IJobStore';
import { createFixedPauseReferences } from './reference';
import { getSafeErrorMetadata } from '~/utils/errors';
import { persistFixedOccurrence } from './occurrence';
import { isPrivateScheduleStream } from './private';
import { isConversationClaimLost } from './claim';
import { completedOutcome } from './outcome';

export const FIXED_APPROVAL_HEADER = 'x-librechat-fixed-approval-token' as const;

type Target = NonNullable<
  Awaited<ReturnType<ReturnType<typeof createFixedPauseReferences>['resolve']>>
>['target'];
const targets = new WeakMap<object, Target>();
/** The paused job each resume request read, so later steps of the request reuse it. */
const reads = new WeakMap<object, ReturnType<GenerationJobManagerClass['getJob']>>();

export function readFixedApproval(req: object): Target | undefined {
  return targets.get(req);
}

export function createFixedApprovalResolver(deps: {
  getOwnerText: OwnerTextFactory;
  canAccess: (target: Target) => Promise<boolean>;
  registry: Pick<ScheduleMethods, 'getFixedScheduleJob'>;
  jobs: Pick<GenerationJobManagerClass, 'getJobStore' | 'getJob'>;
}): (req: Request, res?: Response) => Promise<GenerationJob | null> {
  return async (req, res) => {
    const { conversationId, actionId, generationCreatedAt } = req.body ?? {};
    const user = (req as ServerRequest).user;
    const reference = req.headers[FIXED_APPROVAL_HEADER];
    const text = user?.id ? deps.getOwnerText(user.id) : undefined;
    if (
      typeof reference === 'string' &&
      text &&
      user?.id &&
      typeof conversationId === 'string' &&
      typeof actionId === 'string' &&
      Number.isSafeInteger(generationCreatedAt)
    ) {
      const references = createFixedPauseReferences({
        text,
        registry: deps.registry,
        store: deps.jobs.getJobStore(),
      });
      const resolved = await references.resolve(
        'approval',
        { userId: user.id, tenantId: user.tenantId, conversationId },
        reference,
      );
      if (
        resolved?.target.pause.actionId === actionId &&
        resolved.target.pause.createdAt === generationCreatedAt &&
        (await deps.canAccess(resolved.target))
      ) {
        const job = await deps.jobs.getJob(resolved.target.pause.streamId);
        if (matchesFixedApproval(job, resolved.target)) {
          targets.set(req, resolved.target);
          reads.set(req, Promise.resolve(job));
          return job;
        }
      }
    }
    res?.status(409).json({ code: 'FIXED_RESUME_TARGET_CHANGED' });
    return null;
  };
}

export function matchesFixedApprovalRequest(req: Request, target: Target): boolean {
  const { conversationId, actionId, generationCreatedAt } = req.body ?? {};
  const { pause } = target;
  const user = (req as ServerRequest).user;
  return (
    user?.id === pause.userId &&
    user.tenantId === pause.tenantId &&
    conversationId === pause.conversationId &&
    actionId === pause.actionId &&
    generationCreatedAt === pause.createdAt
  );
}

export function matchesFixedApproval(
  job: GenerationJob | null | undefined,
  target: Target,
): job is GenerationJob {
  const { pause, expiresAt } = target;
  return (
    job?.streamId === pause.streamId &&
    job.createdAt === pause.createdAt &&
    job.status === 'requires_action' &&
    job.metadata.userId === pause.userId &&
    job.metadata.tenantId === pause.tenantId &&
    job.metadata.conversationId === pause.conversationId &&
    job.metadata.endpoint === 'agents' &&
    Boolean(job.metadata.agent_id) &&
    job.metadata.scheduleId === pause.scheduleId &&
    job.metadata.scheduledFor === pause.scheduledFor.toISOString() &&
    job.metadata.fixedScheduleToken === fixedOccurrenceToken(pause) &&
    job.metadata.checkpointNamespace === pause.checkpointNamespace &&
    job.metadata.providerExecutionId === pause.providerExecutionId &&
    job.metadata.providerExecutionStartedId === pause.providerExecutionId &&
    job.metadata.providerDrained === true &&
    job.metadata.terminalPersistencePending === false &&
    job.metadata.pendingAction?.actionId === pause.actionId &&
    job.metadata.pendingAction.streamId === pause.streamId &&
    job.metadata.pendingAction.conversationId === pause.conversationId &&
    job.metadata.pendingAction.threadId === target.checkpoint.threadId &&
    job.metadata.pendingAction.expiresAt === expiresAt &&
    expiresAt != null &&
    expiresAt > Date.now()
  );
}

type ResumeOutcome = FixedResumeOutcome;
const targetChanged = { code: 'FIXED_RESUME_TARGET_CHANGED' } as const;
export const GENERIC_RESUME_ERROR = 'Resume failed';

interface ResumeAdmission {
  streamId: string;
  getJob: () => Promise<GenerationJob | undefined> | undefined;
  rejectTarget: (job: GenerationJob | undefined) => typeof targetChanged | undefined;
  inactive: (
    job: GenerationJob,
    live: ScheduleExecutionMethods['isScheduleLive'],
    stop: Stop,
    prune: PruneCheckpoint,
  ) => Promise<ResumeRejection | undefined> | undefined;
  readOptions: NonNullable<Parameters<GenerationJobManagerClass['getResumeState']>[2]>;
  rejectMissingState: (state: unknown) => typeof targetChanged | undefined;
  recoverPreflight: (job: GenerationJob, prune: Prune) => Promise<void> | undefined;
  acknowledgement: { streamId?: string; conversationId: string; status: 'resuming' };
  start: (job: GenerationJob, provider: string, userId: string) => ResumeExecution;
}

type ClaimOptions = ScheduleResumeOptions;
type ReleaseArgs = [fixed?: NonNullable<ClaimOptions['fixed']>];
type ProviderArgs = [provider?: string];
type CompleteArgs = [
  options?: NonNullable<Parameters<GenerationJobManagerClass['completeJob']>[3]>,
];
type ClaimCleanup = {
  rollback: (job: GenerationJob | null | undefined) => Promise<void>;
  releaseFence: () => Promise<void>;
  decrementPending: (userId: string) => Promise<void>;
};

type LeaseSettings = Partial<
  Pick<NonNullable<TAgentsEndpoint>, 'redisGenerationLease' | 'redisFinalizationRecoveryTimeoutMs'>
>;

interface ResumeExecution {
  claimConversation: (
    cleanup: ClaimCleanup,
    reject: (rejection: ResumeRejection) => void,
  ) => Promise<boolean>;
  releaseConversation: () => Promise<void> | undefined;
  assertClaim: () => void;
  attachClaim: (controller: AbortController) => void;
  claimOptions: (options: ClaimOptions) => ClaimOptions;
  rollback: (
    current: GenerationJob | null | undefined,
    slot: number | undefined,
    release: Release,
  ) => Promise<void>;
  recoverClaim: (error: unknown, cleanup: ClaimCleanup) => Promise<boolean>;
  previousProvider: ProviderArgs;
  provider: ProviderArgs;
  complete: (reason: string) => Promise<boolean>;
  beginFixed: () => Promise<void> | undefined;
  /**
   * Starts the run and with it its lease, which covers the setup: that can wait for a sign-in. An
   * event agent starts after its setup, since a claimed suspension is given back only while its run
   * has no start.
   */
  publicStart: (
    eventAgent: boolean,
    agents?: LeaseSettings,
  ) => Record<'beforeSetup' | 'afterSetup', () => Promise<void> | undefined>;
  staleFence: (deps: {
    finalize: () => Promise<boolean>;
    release: () => Promise<void>;
    beforeStop: () => Promise<void>;
    stop: Stop;
    prune: PruneCheckpoint;
  }) => Promise<ResumeRejection | undefined> | undefined;
  fixedProvider: string | undefined;
  finalizeFailure: (message: string) => Promise<boolean>;
  handleFailure: (
    error: unknown,
    message: string,
    onFinalized: () => Promise<void>,
  ) => Promise<void>;
  resumedOutcome: (
    conversationId: string,
    checkpointNamespace?: string,
  ) => {
    conversationId: string;
    checkpointNamespace?: string;
    status?: TurnFailure['status'];
    error?: string;
    onlyStarted?: true;
  };
  stage: (outcome: ResumeOutcome | undefined) => void;
  settleProjectChange: () => Promise<boolean | void> | undefined;
  settleStopped: () => Promise<boolean> | undefined;
  settlePaused: (namespace?: string) => Promise<boolean> | undefined;
  settlePauseFailure: (error: Error | null | undefined) => Promise<boolean> | undefined;
  settleFailure: (error: Error | null | undefined) => Promise<boolean> | undefined;
  drain: () => Promise<void>;
  save: <T>(save: () => Promise<T>) => Promise<T>;
}

type Jobs = Pick<
  GenerationJobManagerClass,
  'getJob' | 'getJobStore' | 'beginProviderExecution' | 'completeJob'
> &
  Partial<
    Pick<
      GenerationJobManagerClass,
      'isRedis' | 'markProviderExecutionDrained' | 'beginFencedChatProvider' | 'claimConversation'
    >
  >;

type Log = Pick<typeof logger, 'warn' | 'error'>;
type Prune = () => Promise<void>;
type PruneCheckpoint = (namespace: string) => Promise<void>;
type Stop = GenerationJobManagerClass['abortJob'];
export function sendScheduleResumeRejection<T>(
  res: Pick<Response, 'set'>,
  { status, body, retryAfter }: ResumeRejection,
  send: (status: number, body: ResumeRejection['body']) => T,
): T {
  if (retryAfter) res.set('Retry-After', retryAfter);
  return send(status, body);
}

type ResumeRejection = {
  status: 409 | 503;
  body: { code: string; error?: string };
  retryAfter?: '1';
};

async function stopUnavailableResume(
  identity: Omit<RecordScheduleOutcomeInput, 'status'> & { streamId: string },
  namespace: string | undefined,
  phase: 'inactive' | 'stale',
  stop: Stop,
  record: ScheduleExecutionMethods['recordScheduleOutcome'],
  prune: PruneCheckpoint,
  logger: Log,
): Promise<ResumeRejection> {
  let stopped = false;
  try {
    stopped = isStopConfirmed(
      await stop(identity.streamId, {
        expectedCreatedAt: identity.jobCreatedAt,
        awaitProviderDrain: true,
      }),
    );
  } catch (error) {
    logger.warn(
      phase === 'inactive'
        ? '[ResumeAgentController] Failed to stop inactive scheduled run'
        : '[ResumeAgentController] Failed to stop stale scheduled resume',
      error,
    );
  }
  if (!stopped)
    return {
      status: 503,
      retryAfter: '1',
      body: {
        code: 'SCHEDULE_STOP_UNCONFIRMED',
        error:
          phase === 'inactive'
            ? 'The inactive scheduled run could not be confirmed stopped. Please retry.'
            : 'The stale scheduled resume could not be confirmed stopped.',
      },
    };
  await record({
    ...identity,
    status: 'interrupted',
    error: 'Schedule was disabled, changed, or deleted before approval',
  });
  if (typeof namespace === 'string' && namespace !== '') {
    await prune(namespace).catch((error) => {
      logger.warn(`[ResumeAgentController] Failed to prune ${phase} schedule checkpoint`, error);
    });
  }
  return {
    status: 409,
    body: { code: 'SCHEDULE_NO_LONGER_ACTIVE', error: 'This schedule can no longer be resumed' },
  };
}
type Release = (
  id: string,
  scheduledFor: string | undefined,
  slot: number,
  ...args: ReleaseArgs
) => Promise<unknown>;

/** The job each resume request targets, read once for whichever step reads it first. */
/**
 * Reads the paused job a resume request targets: the fixed approval's stream, or the
 * conversation's. Undefined for a private schedule stream, which only a fixed approval
 * resumes. Read once per request, so a step that needs the job before the resume host does
 * (the key a run acts for) adds no read.
 */
export function readResumeJob(
  req: object,
  conversationId: string,
  jobs: Pick<Jobs, 'getJob'>,
): ReturnType<GenerationJobManagerClass['getJob']> | undefined {
  const fixed = readFixedApproval(req);
  const streamId = fixed?.pause.streamId ?? conversationId;
  if (!fixed && isPrivateScheduleStream(streamId)) return undefined;
  const read = reads.get(req) ?? jobs.getJob(streamId);
  reads.set(req, read);
  return read;
}

/** Owns schedule admission and settlement policy; the controller sequences the shared resume. */
export function createScheduleResume(
  req: Request,
  conversationId: string,
  jobs: Jobs,
  record: ScheduleExecutionMethods['recordScheduleOutcome'],
  logger: Log,
): ResumeAdmission {
  const fixed = readFixedApproval(req);
  const streamId = fixed?.pause.streamId ?? conversationId;
  return {
    streamId,
    getJob: () => readResumeJob(req, conversationId, jobs),
    rejectTarget: (job) =>
      fixed &&
      (!matchesFixedApproval(job, fixed) ||
        !matchesFixedApprovalRequest(req, fixed) ||
        readEventBinding(req)?.parentConversationId != null)
        ? targetChanged
        : undefined,
    inactive(job, live, stop, prune) {
      const meta = job.metadata;
      if (!meta?.scheduleId) return;
      // Later pauses must also prove their scheduled checkpoint is durable.
      const { scheduleId, scheduledFor, checkpointNamespace } = meta;
      extendChatTurnOrigin(req, {
        schedule: {
          scheduleId,
          manual: meta.scheduleManual === true,
          ...(scheduledFor != null && { scheduledFor }),
          ...(meta.scheduleConfigRevision != null && {
            configRevision: meta.scheduleConfigRevision,
          }),
        },
      });
      return (async () => {
        if (
          await live(scheduleId, meta.scheduleConfigRevision, {
            automatic: meta.scheduleManual !== true,
            policy: true,
            scheduledFor,
          })
        )
          return;
        if (fixed) return { status: 409, body: { code: 'SCHEDULE_NO_LONGER_ACTIVE' } };
        return stopUnavailableResume(
          { scheduleId, scheduledFor, streamId, jobCreatedAt: job.createdAt, conversationId },
          checkpointNamespace,
          'inactive',
          stop,
          record,
          prune,
          logger,
        );
      })();
    },
    readOptions: {
      validateEarlyBufferRecovery: true,
      ...(fixed && {
        readIf: (data) => data.providerExecutionId === fixed.pause.providerExecutionId,
      }),
    },
    rejectMissingState: (state) => (fixed && !state ? targetChanged : undefined),
    recoverPreflight: (job, prune) => {
      const { scheduleId, scheduledFor } = job.metadata;
      if (fixed || !scheduleId) return;
      return jobs
        .getJob(streamId)
        .catch(() => null)
        .then(async (current) => {
          if (
            current?.createdAt !== job.createdAt ||
            current.status !== 'error' ||
            current.error !== GENERATION_RECOVERY_FAILED_ERROR
          )
            return;
          try {
            await record({
              scheduleId,
              scheduledFor,
              streamId,
              jobCreatedAt: job.createdAt,
              status: 'error',
              conversationId,
              error: GENERATION_RECOVERY_FAILED_ERROR,
            });
          } catch (error) {
            logger.error(
              '[ResumeAgentController] Failed to settle scheduled recovery failure',
              getSafeErrorMetadata(error),
            );
          }
          await prune();
        });
    },
    acknowledgement: { ...(!fixed && { streamId }), conversationId, status: 'resuming' },
    start: (job, provider, userId) =>
      createResumeExecution(
        fixed,
        job,
        streamId,
        conversationId,
        provider,
        userId,
        jobs,
        record,
        logger,
      ),
  };
}

function createResumeExecution(
  fixed: Target | undefined,
  job: GenerationJob,
  streamId: string,
  conversationId: string,
  provider: string,
  userId: string,
  jobs: Jobs,
  record: ScheduleExecutionMethods['recordScheduleOutcome'],
  logger: Log,
): ResumeExecution {
  const attempt = fixed && { ...fixed.pause, attempt: provider };
  const releaseArgs: ReleaseArgs = attempt ? [attempt] : [];
  const completeArgs: CompleteArgs = fixed ? [{ expectedProviderExecutionId: provider }] : [];
  const identity = {
    scheduleId: job.metadata.scheduleId,
    scheduledFor: job.metadata.scheduledFor,
    streamId,
    jobCreatedAt: job.createdAt,
    conversationId,
  };
  const recordPublic = (
    outcome: Pick<
      RecordScheduleOutcomeInput,
      'status' | 'error' | 'checkpointNamespace' | 'onlyStarted'
    >,
  ) =>
    recordPublicScheduleResumeOutcome(record, fixed ? provider : undefined, {
      ...identity,
      ...outcome,
    });
  const complete = async (reason: string) =>
    (await jobs.completeJob(streamId, reason, job.createdAt, ...completeArgs)) === true;
  const cleanupClaim = async (cleanup: ClaimCleanup, current: GenerationJob | null | undefined) => {
    await cleanup.rollback(current);
    await cleanup.releaseFence();
    await cleanup.decrementPending(userId);
  };
  let claim: ConversationClaim | undefined;
  let started = false;
  let retired = false;
  let terminal: ResumeOutcome | undefined;
  let lastFinalizeError: unknown;
  let lostOutcome: (TurnFailure & { onlyStarted: true }) | undefined;
  const finalizeFailure = async (message: string): Promise<boolean> => {
    lastFinalizeError = undefined;
    let live = !fixed;
    try {
      const current = await jobs.getJobStore().getJob(streamId);
      live =
        current?.createdAt === job.createdAt &&
        (!fixed || current.providerExecutionId === provider);
    } catch (error) {
      logger.warn(
        '[ResumeAgentController] Replacement check failed; finalizing anyway',
        getSafeErrorMetadata(error),
      );
    }
    if (!live) {
      logger.warn(
        `[ResumeAgentController] Skipping failed-resume finalization: job ${streamId} was replaced`,
      );
      return false;
    }
    try {
      const generic = getChatFallbackText(undefined, GENERIC_RESUME_ERROR);
      if (!fixed || started) return await complete(fixed ? generic : message);
      // The approval was consumed, but startup may have been refused or lost its reply.
      // Only the exact running reservation can be retired, never a started provider.
      retired = await jobs.completeJob(streamId, generic, job.createdAt, {
        expectedProviderExecutionId: provider,
        requireUnstartedProvider: true,
      });
      return retired;
    } catch (error) {
      lastFinalizeError = error;
      logger.error(
        '[ResumeAgentController] Failed to finalize failed resume',
        getSafeErrorMetadata(error),
      );
      return false;
    }
  };
  const settleFailure = (error: Error | null | undefined): Promise<boolean> | undefined => {
    if (fixed) terminal = { status: 'error', error: GENERIC_RESUME_ERROR };
    else if (identity.scheduleId) {
      const balanceRefusal = error?.message?.includes(ViolationTypes.TOKEN_BALANCE);
      return recordPublic(
        balanceRefusal
          ? { status: 'skipped_balance' }
          : { status: 'error', error: redactKeys(error?.message ?? GENERIC_RESUME_ERROR) },
      );
    }
  };
  return {
    async claimConversation(cleanup, reject) {
      try {
        claim = await jobs.claimConversation?.(userId, conversationId, fixed != null);
        return true;
      } catch (error) {
        logger.warn(
          '[ResumeAgentController] Conversation claim refused',
          getSafeErrorMetadata(error),
        );
        await cleanupClaim(cleanup, await jobs.getJob(streamId).catch(() => null));
        reject({
          status: 503,
          retryAfter: '1',
          body: { code: 'SERVER_NOT_READY', error: 'Conversation is busy. Please retry shortly.' },
        });
        return false;
      }
    },
    releaseConversation: () => claim?.release(),
    assertClaim: () => claim?.assert(),
    attachClaim: (controller) => claim?.attach(controller),
    claimOptions: (options) => ({ ...options, ...(attempt && { fixed: attempt }) }),
    async rollback(current, slot, release) {
      const { scheduleId, scheduledFor } = identity;
      // An unknown CAS result must retain the slot unless the exact pause still owns it.
      if (
        scheduleId == null ||
        slot == null ||
        current?.createdAt !== job.createdAt ||
        current.status !== 'requires_action' ||
        (fixed && !matchesFixedApproval(current, fixed))
      )
        return;
      try {
        await release(scheduleId, scheduledFor, slot, ...releaseArgs);
      } catch (error) {
        logger.warn(
          '[ResumeAgentController] Failed to release unconsumed scheduled resume capacity',
          error,
        );
      }
    },
    async recoverClaim(error, cleanup) {
      const current = await jobs.getJob(streamId).catch(() => null);
      if (
        fixed &&
        current?.createdAt === job.createdAt &&
        current.status === 'running' &&
        current.metadata?.providerExecutionId === provider
      )
        return true;
      await cleanupClaim(cleanup, current);
      logger.error('[ResumeAgentController] Failed to claim resume', getSafeErrorMetadata(error));
      return false;
    },
    previousProvider: fixed ? [fixed.pause.providerExecutionId] : [],
    provider: fixed ? [provider] : [],
    complete,
    beginFixed: () => {
      if (!fixed) return;
      claim?.assert();
      return jobs
        .beginProviderExecution(streamId, job.createdAt, provider, randomUUID())
        .then((ok) => {
          started = ok;
          if (!ok) throw new Error('Fixed schedule resume ownership changed');
        });
    },
    publicStart(eventAgent, agents) {
      const begin = async (): Promise<void> => {
        claim?.assert();
        const started = jobs.beginFencedChatProvider
          ? await jobs.beginFencedChatProvider(
              streamId,
              job.createdAt,
              provider,
              agents?.redisFinalizationRecoveryTimeoutMs ??
                DEFAULT_REDIS_FINALIZATION_RECOVERY_TIMEOUT_MS,
              agents?.redisGenerationLease,
            )
          : await jobs.beginProviderExecution(streamId, job.createdAt, provider);
        if (!started)
          throw Object.assign(new Error('Generation stopped before provider resume'), {
            code: 'RUN_REPLACED',
          });
      };
      return {
        beforeSetup: () => (fixed || eventAgent ? undefined : begin()),
        afterSetup: () => (!fixed && eventAgent ? begin() : undefined),
      };
    },
    staleFence({ finalize, release, beforeStop, stop, prune }) {
      if (!identity.scheduleId) return;
      return (async () => {
        // Consume the schedule fence after the approval CAS, against the original revision.
        let current = false;
        try {
          current = await finalize();
        } catch (error) {
          logger.error('[ResumeAgentController] Failed to finalize scheduled resume fence', error);
          await release();
        }
        if (current) return;
        if (fixed) throw new Error('Fixed schedule resume fence changed');
        await beforeStop();
        return stopUnavailableResume(
          identity,
          job.metadata?.checkpointNamespace,
          'stale',
          stop,
          record,
          prune,
          logger,
        );
      })();
    },
    fixedProvider: fixed ? provider : undefined,
    finalizeFailure,
    async handleFailure(error, message, onFinalized) {
      if (await finalizeFailure(message)) {
        await onFinalized();
        const settlement = settleFailure(error as Error | null | undefined);
        if (settlement) await settlement;
        return;
      }
      if (identity.scheduleId == null && job.metadata?.trigger == null) return;
      if (!(await isGenerationJobLost(jobs, streamId, lastFinalizeError))) return;
      const redisInterrupted =
        isRedisOutage(lastFinalizeError) || isRedisStreamInterrupted(job.abortController.signal);
      const classified = classifyTurnFailure(error, false);
      let outcome: TurnFailure = {
        status: 'error',
        error: getPlainErrorText(message) || GENERIC_RESUME_ERROR,
      };
      if (redisInterrupted) {
        outcome = { status: 'interrupted', error: 'Generation interrupted' };
      } else if (classified.status === 'skipped_balance') {
        outcome = { status: 'skipped_balance' };
      }
      if (!fixed && identity.scheduleId) {
        await recordPublic({ ...outcome, onlyStarted: true });
      }
      lostOutcome = { ...outcome, onlyStarted: true };
    },
    resumedOutcome: (conversationId, checkpointNamespace) => ({
      conversationId,
      checkpointNamespace,
      ...(lostOutcome ?? {}),
    }),
    stage: (outcome) => {
      terminal = outcome;
    },
    settleProjectChange() {
      const outcome = { status: 'interrupted', error: PROJECT_CONTEXT_CHANGED_REASON } as const;
      if (fixed) terminal = outcome;
      else
        return recordPublic(outcome)?.catch((error) => {
          logger.warn(
            '[ResumeAgentController] Failed to record stale project-context schedule outcome',
            getSafeErrorMetadata(error),
          );
        });
    },
    settleStopped() {
      if (fixed) terminal = completedOutcome({ stopped: true });
      else return recordPublic({ status: 'interrupted', error: 'Scheduled run was stopped' });
    },
    settlePaused: (checkpointNamespace) =>
      recordPublic({ status: 'requires_action', checkpointNamespace }),
    settlePauseFailure(error) {
      if (fixed) terminal = { status: 'error', error: GENERIC_RESUME_ERROR };
      else if (identity.scheduleId)
        return recordPublic({
          status: 'error',
          error: redactKeys(error?.message ?? 'Re-pause persistence failed'),
        });
    },
    settleFailure,
    async drain() {
      if (fixed && !started && !retired) return;
      const drained = await (
        fixed && started && terminal
          ? jobs.markProviderExecutionDrained?.(
              streamId,
              job.createdAt,
              provider,
              undefined,
              terminal,
            )
          : jobs.markProviderExecutionDrained?.(streamId, job.createdAt, provider)
      )?.catch((error) =>
        logger.warn('[ResumeAgentController] Failed to record provider drain', error),
      );
      if (!fixed || !drained || !terminal) return;
      await record({
        ...identity,
        providerExecutionId: provider,
        ...terminal,
      });
    },
    save: (save) => persistFixedOccurrence(job.metadata, userId, conversationId, save),
  };
}

export function recordPublicScheduleResumeOutcome(
  record: ScheduleExecutionMethods['recordScheduleOutcome'],
  provider: string | undefined,
  outcome: RecordScheduleOutcomeInput,
): Promise<boolean> | undefined {
  if (outcome.scheduleId && !provider) return record(outcome);
}

/**
 * Settles a resumed automation turn whose Redis generation job disappeared or became
 * unreachable before terminal claim. No-op for ordinary chats or when another owner holds the job.
 */
export async function settleLostResumedTurn({
  jobs,
  streamId,
  job,
  observedJob,
  conversationId,
  fixedProvider,
  recordSchedule,
  settleRun,
}: {
  jobs: Parameters<typeof isGenerationJobLost>[0];
  streamId: string;
  job: {
    createdAt: number;
    metadata?: {
      scheduleId?: string;
      scheduledFor?: string | Date;
      trigger?: unknown;
    };
  };
  observedJob?: unknown;
  conversationId: string;
  fixedProvider: string | undefined;
  recordSchedule: ScheduleExecutionMethods['recordScheduleOutcome'];
  settleRun: (outcome: {
    conversationId: string;
    status: 'interrupted';
    error: string;
    onlyStarted: true;
  }) => Promise<unknown>;
}): Promise<boolean> {
  if (observedJob != null) return false;
  const meta = job.metadata ?? {};
  if (meta.scheduleId == null && meta.trigger == null) return false;
  if (!(await isGenerationJobLost(jobs, streamId))) return false;
  await recordPublicScheduleResumeOutcome(recordSchedule, fixedProvider, {
    scheduleId: meta.scheduleId,
    scheduledFor: meta.scheduledFor,
    streamId,
    jobCreatedAt: job.createdAt,
    conversationId,
    status: 'interrupted',
    error: 'Generation interrupted',
    onlyStarted: true,
  });
  await settleRun({
    conversationId,
    status: 'interrupted',
    error: 'Generation interrupted',
    onlyStarted: true,
  });
  return true;
}

export function resumedTerminalOptions(
  provider?: string,
  interruptedProvider?: string,
): {
  persistencePending: true;
  expectedProviderExecutionId?: string;
} {
  const expected = interruptedProvider ?? provider;
  return { persistencePending: true, ...(expected && { expectedProviderExecutionId: expected }) };
}

/** Redis lease cancellation owns partial finalization; a user Stop owns its own FINAL. */
export function resumedPersistence(
  signal: AbortSignal,
  timeoutMs?: number,
): {
  interrupted: boolean;
  status: 'aborted' | 'complete';
  event: { aborted?: true };
  expectedProvider: (provider?: string) => string | undefined;
  read: <T>(operation: () => Promise<T>) => Promise<T>;
  outcome: (input: Parameters<typeof completedOutcome>[0]) => ResumeOutcome;
} {
  const interrupted = isRedisStreamInterrupted(signal);
  const recovery = interrupted
    ? { timeoutMs: timeoutMs ?? DEFAULT_REDIS_FINALIZATION_RECOVERY_TIMEOUT_MS }
    : undefined;
  return {
    interrupted,
    status: interrupted ? 'aborted' : 'complete',
    event: interrupted ? { aborted: true } : {},
    expectedProvider: (provider) => (interrupted ? provider : undefined),
    read: (operation) => retryRedisFinalization(recovery, operation),
    outcome: (input) => (interrupted ? { status: 'interrupted' } : completedOutcome(input)),
  };
}

export async function refreshResumedSignal(
  jobs: Pick<GenerationJobManagerClass, 'getJob'>,
  job: GenerationJob,
): Promise<GenerationJob> {
  if (!isRedisStreamInterrupted(job.abortController.signal)) return job;
  const current = await jobs.getJob(job.streamId);
  if (current?.createdAt !== job.createdAt || current.abortController.signal.aborted) {
    throw Object.assign(new Error('Generation stopped before provider resume'), {
      code: 'RUN_REPLACED',
    });
  }
  return { ...job, abortController: current.abortController };
}

export function isResumedUserStop(signal: AbortSignal): boolean {
  return signal.aborted && !isRedisStreamInterrupted(signal) && !isConversationClaimLost(signal);
}

export function resumedTerminalOutcome(
  outcome: ResumeOutcome,
  publication?: { persistenceFailed: boolean; publicationFenced?: true },
  provider?: string,
): ResumeOutcome {
  if (provider && (publication?.persistenceFailed || publication?.publicationFenced))
    return { status: 'error', error: GENERIC_RESUME_ERROR };
  return outcome;
}

export function resumedTerminalFailure(
  error: unknown,
  streamId: string,
  provider?: string,
): ResumeOutcome {
  if (!provider) throw error;
  logGenerationResumeFailure(error, streamId);
  return { status: 'error', error: GENERIC_RESUME_ERROR };
}
