import { createHash, randomUUID } from 'node:crypto';
import { fixedOccurrenceToken, getTenantId, getUserId } from '@librechat/data-schemas';
import { Constants, EModelEndpoint, isAllDataRetention } from 'librechat-data-provider';
import type { ScheduleMethods, logger } from '@librechat/data-schemas';
import type { RequestHandler, Response } from 'express';
import type { RecordScheduleOutcomeInput, ScheduleExecutionMethods } from './contracts';
import type { CreateGenerationJobOptions } from '../stream/GenerationJobManager';
import type { GenerationJobManagerClass } from '../stream/GenerationJobManager';
import type { AgentTriggerEnvelope } from '../agents/triggers/envelope';
import type { createFixedOccurrenceWriter } from './occurrence';
import type { ServerRequest } from '../types/http';
import type { ConversationClaim } from './claim';
import { canSettleScheduleInitialization, registerFixedOccurrenceJob } from './occurrence';
import { isValidMessageId, MAX_RESPONSE_MESSAGE_ID_LENGTH } from '../utils/message';
import { AGENT_GONE, classifyTurnFailure } from '../agents/authority/settle';
import { verifyFixedScheduleToken } from '../crypto/jwt';
import { isRedisOutage } from '../stream/redisOutage';
import { isManualFire } from '../agents/chat/origin';
import { isPrivateScheduleStream } from './private';
import { captureTurnOrigin } from './trigger';

export type FixedDispatch = Parameters<ScheduleMethods['getFixedScheduleJob']>[0] & {
  anchor: string;
  agentId: string;
  configRevision?: number;
};
const requests = new WeakMap<object, FixedDispatch>();

export function fixedDispatchDigest(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

export function fixedDispatchAnchor(envelope: AgentTriggerEnvelope): string | undefined {
  if (envelope.mode !== 'fire') return;
  const data = envelope.run?.metadata;
  if (!data || typeof data !== 'object' || Array.isArray(data) || !('fixedDispatch' in data))
    return;
  const marker = data.fixedDispatch;
  if (
    envelope.event.source.type !== 'schedule' ||
    envelope.event.type !== 'schedule.occurrence' ||
    !envelope.run?.conversationId ||
    !marker ||
    typeof marker !== 'object' ||
    Array.isArray(marker) ||
    marker.version !== 1 ||
    !isValidMessageId(marker.anchor, MAX_RESPONSE_MESSAGE_ID_LENGTH) ||
    marker.anchor === Constants.NO_PARENT
  )
    throw new TypeError('Invalid fixed schedule dispatch');
  return marker.anchor;
}

/** Verify before middleware can rewrite the signed submission. The controller only trusts this context. */
export const authenticateFixedDispatch: RequestHandler = (incoming, res, next) => {
  const req = incoming as ServerRequest;
  const body = incoming.body as Record<string, unknown>;
  const user = req.user;
  const scope =
    user && typeof user.id === 'string' ? { id: user.id, tenantId: user.tenantId } : undefined;
  if (
    !scope ||
    !body ||
    !verifyFixedScheduleToken(req, scope, fixedDispatchDigest(JSON.stringify(body)))
  ) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const fire = captureTurnOrigin(incoming, true);
  if (
    !fire ||
    body.fixedDispatchVersion !== 1 ||
    body.endpoint !== EModelEndpoint.agents ||
    typeof body.conversationId !== 'string' ||
    body.conversationId.length > 128 ||
    !body.conversationId ||
    body.conversationId === Constants.NEW_CONVO ||
    isPrivateScheduleStream(body.conversationId) ||
    body.isContinued !== false ||
    body.isRegenerate !== false ||
    body.newConversationId != null ||
    body.compact != null ||
    body.overrideConvoId != null ||
    body.overrideUserMessageId != null ||
    body.editedContent != null ||
    body.responseMessageId != null ||
    body.overrideParentMessageId != null ||
    typeof body.agent_id !== 'string' ||
    !body.agent_id ||
    body.agent_id.length > 128 ||
    !isValidMessageId(body.parentMessageId, MAX_RESPONSE_MESSAGE_ID_LENGTH) ||
    body.parentMessageId === Constants.NO_PARENT ||
    typeof body.clientRequestId !== 'string' ||
    !/^trigger_[a-f0-9]{64}$/.test(body.clientRequestId) ||
    scope.id !== getUserId() ||
    scope.tenantId !== getTenantId()
  ) {
    res.status(400).json({ error: 'Invalid fixed schedule dispatch' });
    return;
  }
  requests.set(req, {
    scheduleId: fire.scheduleId,
    scheduledFor: new Date(fire.scheduledFor),
    userId: scope.id,
    tenantId: scope.tenantId,
    conversationId: body.conversationId,
    deliveryKey: body.clientRequestId,
    agentId: body.agent_id,
    configRevision: fire.configRevision,
    anchor: body.parentMessageId,
  });
  next();
};

/** Puts back what `authenticateFixedDispatch` verified in the process that took the request. */
export function restoreFixedDispatch(req: object, dispatch: FixedDispatch): void {
  requests.set(req, dispatch);
}

export function readFixedDispatch(req: object): FixedDispatch | undefined {
  return requests.get(req);
}

export function fixedDispatchReceipt(
  ref: NonNullable<ReturnType<typeof readFixedDispatch>>,
  status: 'started' | 'resumed',
  generationCreatedAt: number,
): {
  fixedDispatchVersion: 1;
  status: typeof status;
  conversationId: string;
  deliveryKey: string;
  generationCreatedAt: number;
} {
  return {
    fixedDispatchVersion: 1,
    status,
    conversationId: ref.conversationId,
    deliveryKey: ref.deliveryKey,
    generationCreatedAt,
  };
}

export async function replayFixedDispatch(
  ref: ReturnType<typeof readFixedDispatch>,
  registry: Pick<ScheduleMethods, 'getFixedScheduleJob'>,
): Promise<ReturnType<typeof fixedDispatchReceipt> | null> {
  if (!ref) return null;
  const job = await registry.getFixedScheduleJob(ref);
  if (!job || job.anchorMessageId !== ref.anchor || !job.initialProviderExecutionId) return null;
  return fixedDispatchReceipt(ref, 'resumed', job.createdAt);
}

type Registry = Pick<
  ScheduleMethods,
  | 'admitFixedScheduleRun'
  | 'declineFixedScheduleRun'
  | 'claimFixedScheduleJob'
  | 'bindFixedScheduleJob'
  | 'getFixedScheduleJob'
>;

/** Mongo's one-shot creator claim replaces the public stream's idempotency claim for fixed fires. */
export async function createFixedDispatchJob(
  ref: NonNullable<ReturnType<typeof readFixedDispatch>>,
  options: CreateGenerationJobOptions,
  input: {
    agentId?: string;
    parentMessageId: string;
    isTemporary: boolean;
    retentionMode?: Parameters<typeof isAllDataRetention>[0];
  },
  registry: Registry,
  jobs: Pick<GenerationJobManagerClass, 'createJob' | 'getJob' | 'getJobStore'>,
  assertClaim?: () => void,
): ReturnType<GenerationJobManagerClass['createJob']> {
  const unavailable = () =>
    Object.assign(new Error('Fixed schedule admission unavailable'), {
      status: 503,
      code: 'SERVER_NOT_READY',
    });
  if (
    input.agentId !== ref.agentId ||
    input.parentMessageId !== ref.anchor ||
    input.isTemporary ||
    isAllDataRetention(input.retentionMode)
  )
    throw unavailable();
  const active = async () => {
    const job = await jobs.getJob(ref.conversationId);
    return (
      job &&
      (job.status === 'running' ||
        job.status === 'requires_action' ||
        job.metadata?.terminalPersistencePending === true)
    );
  };
  if (await active()) throw unavailable();
  assertClaim?.();
  const claim = { ...ref, creator: randomUUID() };
  if (!(await registry.admitFixedScheduleRun(claim))) throw unavailable();
  // No create has been issued, even if the foreground recheck fails.
  if (await active().catch(() => true)) {
    await registry.declineFixedScheduleRun(claim, fixedOccurrenceToken(ref));
    throw unavailable();
  }
  try {
    assertClaim?.();
  } catch (error) {
    await registry.declineFixedScheduleRun(claim, fixedOccurrenceToken(ref));
    throw error;
  }
  const registered = await registerFixedOccurrenceJob(claim, ref.anchor, registry, jobs, options);
  if (!registered?.job) {
    await registry.declineFixedScheduleRun(claim, fixedOccurrenceToken(ref));
    throw unavailable();
  }
  return registered.job;
}

export function rejectLegacyFixedDispatch(input: {
  fixedDispatch: ReturnType<typeof readFixedDispatch>;
  isScheduledFire: boolean;
  isNewConvo: boolean;
}): { code: string } | undefined {
  if (input.isScheduledFire && !input.isNewConvo && !input.fixedDispatch)
    return { code: 'FIXED_DISPATCH_UNAVAILABLE' };
}

export async function checkFixedDispatchLive(
  ref: ReturnType<typeof readFixedDispatch>,
  req: Parameters<typeof captureTurnOrigin>[0],
  isLive: ScheduleExecutionMethods['isScheduleLive'],
): Promise<void> {
  if (!ref) return;
  if (
    !(await isLive(ref.scheduleId, ref.configRevision, {
      automatic: !isManualFire(req),
      scheduledFor: ref.scheduledFor,
      fixed: { ...ref, dispatch: true },
      policy: true,
    }))
  )
    throw Object.assign(new Error('Fixed schedule is unavailable'), {
      status: 409,
      code: 'SCHEDULE_NO_LONGER_ACTIVE',
    });
}

/** Keep the controller's intended outcome in the retained job until its owner has drained. */
export function createFixedDispatchOutcome(
  ref: ReturnType<typeof readFixedDispatch>,
  jobs: Pick<GenerationJobManagerClass, 'updateMetadata'>,
  record: ScheduleExecutionMethods['recordScheduleOutcome'],
):
  | {
      stage: (
        outcome: Pick<RecordScheduleOutcomeInput, 'status' | 'error'>,
        streamId: string,
        createdAt?: number,
      ) => Promise<boolean>;
      settle: (
        owner: Pick<
          RecordScheduleOutcomeInput,
          'streamId' | 'jobCreatedAt' | 'providerExecutionId'
        >,
      ) => Promise<void>;
    }
  | undefined {
  if (!ref) return;
  let terminal: Pick<RecordScheduleOutcomeInput, 'status' | 'error'> | undefined;
  return {
    async stage(outcome, streamId, createdAt) {
      if (outcome.status === 'requires_action') return true; // The provider-drain hook records the pause.
      if (createdAt == null || outcome.status === 'skipped_overlap') return false;
      terminal = outcome;
      await jobs.updateMetadata(
        streamId,
        {
          scheduleOutcome: outcome.status,
          // Both stores keep an MCP authorization receipt already held here over a plain message.
          ...(outcome.error && { scheduleOutcomeError: outcome.error }),
        },
        createdAt,
      );
      return true;
    },
    async settle(owner) {
      if (terminal)
        await record({
          ...terminal,
          ...owner,
          scheduleId: ref.scheduleId,
          scheduledFor: ref.scheduledFor,
          conversationId: ref.conversationId,
        });
    },
  };
}

type Owner = Parameters<NonNullable<ReturnType<typeof createFixedDispatchOutcome>>['settle']>[0];
type Writer = Pick<ReturnType<typeof createFixedOccurrenceWriter>, 'drain'>;
type Snapshots = Parameters<Writer['drain']>[0];
type Log = Pick<typeof logger, 'warn'>;

type Outcome = Pick<
  RecordScheduleOutcomeInput,
  'status' | 'error' | 'clearConversationId' | 'onlyStarted'
>;
type LegacyIdentity = Pick<RecordScheduleOutcomeInput, 'conversationId' | 'checkpointNamespace'> & {
  scheduleId: string | null;
  scheduledFor: RecordScheduleOutcomeInput['scheduledFor'] | null;
};

interface ScheduleDispatch {
  outcome: (config: {
    scheduled: boolean;
    triggered?: boolean;
    isNew: boolean;
    read: () => LegacyIdentity & Owner & { streamId: string };
    trigger: (
      outcome: Outcome &
        Pick<LegacyIdentity, 'conversationId' | 'checkpointNamespace'> &
        Pick<Owner, 'jobCreatedAt'>,
    ) => Promise<boolean>;
  }) => {
    settle: (outcome: Outcome) => Promise<boolean>;
    settleUnclaimed: (
      jobLost: () => Promise<boolean>,
      onStopped: () => Promise<unknown>,
    ) => Promise<void>;
    settleFailure: (input: {
      finalized: boolean;
      pausePersistenceFailed: boolean;
      error: unknown;
      finalizationError?: unknown;
      aborted?: boolean;
      jobLost: (error?: unknown) => Promise<boolean>;
    }) => Promise<void>;
    terminalRecorded: () => boolean;
    shouldSettleInitialization: (finalized: boolean, createdAt?: number) => boolean;
  };
  stage: (
    outcome: Pick<RecordScheduleOutcomeInput, 'status' | 'error'>,
    streamId: string,
    createdAt: number | undefined,
    legacy: () => Promise<boolean>,
  ) => Promise<boolean>;
  settle: (owner: Owner) => Promise<void> | undefined;
  finish: (
    owner: Owner,
    writer: Writer,
    snapshots: Snapshots,
    drain: () => Promise<void>,
  ) => Promise<void>;
  drainInitialization: (
    owner: Owner,
    writer: Writer,
    snapshots: Snapshots,
    logger: Log,
    phase: 'abort' | 'error',
  ) => Promise<void>;
  finishInitialization: (
    owner: Owner,
    writer: Writer,
    snapshots: Snapshots,
    logger: Log,
  ) => Promise<void>;
  proceed: <T>(
    scheduled: boolean,
    isNew: boolean,
    res: Response,
    next: () => Promise<T>,
  ) => Promise<T | void>;
  usePublicClaim: (id?: string) => boolean;
  usePublicPredecessor: (error: { code?: string } | null) => boolean;
  checkLegacy: (
    id: string | null,
    revision: number | null | undefined,
    scheduledFor: LegacyIdentity['scheduledFor'],
  ) => Promise<void> | undefined;
  checkLive: () => Promise<void> | undefined;
  claim: (userId: string, conversationId: string, destination?: string) => Promise<boolean>;
  attach: (controller: AbortController) => void;
  assertClaim: () => void;
  invoke: <T>(run: () => T) => T;
  launch: (
    run: () => Promise<void>,
    onError: (error: unknown) => Promise<void>,
    cleanup: () => {
      owner: Owner;
      writer: Writer;
      snapshots: Snapshots;
      drain: () => Promise<void>;
    },
    log: Log,
  ) => Promise<void>;
  releaseForeground: (releaseChild?: () => Promise<void>) => Promise<void>;
  createJob: (
    streamId: string,
    userId: string,
    conversationId: string,
    options: CreateGenerationJobOptions,
    input: () => Parameters<typeof createFixedDispatchJob>[2],
  ) => ReturnType<GenerationJobManagerClass['createJob']>;
  streamId: (job: { streamId: string }, original: string) => string;
  acknowledge: (res: Response, createdAt: number, send: () => void) => void;
}

/** Controller adapter: ordinary chat keeps its public job and acknowledgement. */
export function createScheduleDispatch(
  req: Parameters<typeof captureTurnOrigin>[0],
  registry: Registry,
  jobs: Parameters<typeof createFixedDispatchJob>[4] &
    Pick<GenerationJobManagerClass, 'updateMetadata'> &
    Partial<Pick<GenerationJobManagerClass, 'markProviderExecutionDrained' | 'claimConversation'>>,
  live: ScheduleExecutionMethods['isScheduleLive'],
  record: ScheduleExecutionMethods['recordScheduleOutcome'],
): ScheduleDispatch {
  const ref = readFixedDispatch(req);
  let claim: ConversationClaim | undefined;
  let transferred = false;
  const release = () => claim?.release();
  const outcome = createFixedDispatchOutcome(ref, jobs, record);
  const settle = (owner: Owner) => outcome?.settle(owner);
  const drainInitialization: ScheduleDispatch['drainInitialization'] = async (
    { streamId, jobCreatedAt, providerExecutionId },
    writer,
    snapshots,
    logger,
    phase,
  ) => {
    if (streamId == null || jobCreatedAt == null || !providerExecutionId) return;
    await writer.drain(snapshots);
    await jobs
      .markProviderExecutionDrained?.(streamId, jobCreatedAt, providerExecutionId)
      .catch((error) => {
        logger.warn(
          `[ResumableAgentController] Failed to record initialization-${phase} provider drain`,
          error,
        );
      });
  };
  const stage: ScheduleDispatch['stage'] = (input, streamId, createdAt, legacy) =>
    outcome ? outcome.stage(input, streamId, createdAt) : legacy();
  const finish: ScheduleDispatch['finish'] = async (owner, writer, snapshots, drain) => {
    try {
      await writer.drain(snapshots);
      await drain();
      await settle(owner);
    } finally {
      await release();
    }
  };
  return {
    stage,
    outcome({ scheduled, triggered = false, isNew, read, trigger }) {
      let recorded = false;
      const settleOutcome = async ({
        status,
        error,
        /** A new chat whose agent is gone was never made. */
        clearConversationId = isNew && error === AGENT_GONE,
        onlyStarted,
      }: Outcome) => {
        const {
          scheduleId,
          scheduledFor,
          conversationId,
          checkpointNamespace,
          streamId,
          jobCreatedAt,
        } = read();
        const info = {
          status,
          error,
          clearConversationId,
          conversationId,
          jobCreatedAt,
          ...(onlyStarted && { onlyStarted: true }),
        };
        if (!scheduleId) return trigger({ ...info, checkpointNamespace });
        return stage({ status, error }, streamId, jobCreatedAt, async () => {
          if (status !== 'requires_action' && recorded) return true;
          const result = await record({
            ...info,
            scheduleId,
            scheduledFor: scheduledFor as RecordScheduleOutcomeInput['scheduledFor'],
            streamId,
            ...(status === 'requires_action' &&
              checkpointNamespace != null && { checkpointNamespace }),
          });
          if (result && status !== 'requires_action') recorded = true;
          return result;
        });
      };
      return {
        settle: settleOutcome,
        async settleUnclaimed(jobLost, onStopped) {
          if ((scheduled || triggered) && (await jobLost())) {
            await settleOutcome({
              status: 'interrupted',
              error: 'Generation interrupted',
              onlyStarted: true,
            });
            return;
          }
          await onStopped();
        },
        async settleFailure({
          finalized,
          pausePersistenceFailed,
          error,
          finalizationError,
          aborted = false,
          jobLost,
        }) {
          if (recorded) return;
          if (finalized) {
            await settleOutcome(classifyTurnFailure(error, aborted));
            return;
          }
          if (
            !pausePersistenceFailed &&
            (scheduled || triggered) &&
            (await jobLost(finalizationError))
          ) {
            const classified = classifyTurnFailure(error, aborted);
            let failure: Outcome = { status: 'error', error: 'Generation failed' };
            if (isRedisOutage(finalizationError) || classified.status === 'interrupted') {
              failure = { status: 'interrupted', error: 'Generation interrupted' };
            } else if (classified.status === 'skipped_balance') {
              failure = { status: 'skipped_balance' };
            }
            await settleOutcome({ ...failure, onlyStarted: true });
          }
        },
        terminalRecorded: () => recorded,
        shouldSettleInitialization: (finalized, createdAt) =>
          canSettleScheduleInitialization(finalized, recorded, scheduled, isNew, createdAt),
      };
    },
    settle,
    finish,
    drainInitialization,
    async finishInitialization(owner, writer, snapshots, logger) {
      await drainInitialization(owner, writer, snapshots, logger, 'error');
      await settle(owner);
    },
    async proceed(isScheduledFire, isNewConvo, res, next) {
      if (ref) {
        const replay = await replayFixedDispatch(ref, registry);
        if (replay) {
          res.json(replay);
          return;
        }
        return next();
      }
      const rejection = rejectLegacyFixedDispatch({
        fixedDispatch: ref,
        isScheduledFire,
        isNewConvo,
      });
      if (!rejection) return next();
      res.status(409).json(rejection);
    },
    usePublicClaim: (id?: string): boolean => Boolean(id && !ref),
    usePublicPredecessor: (error: { code?: string } | null): boolean =>
      error?.code === 'GENERATION_PREDECESSOR_MISMATCH' && !ref,
    checkLegacy(id, revision, scheduledFor) {
      if (!id || ref) return;
      return live(id, revision as number | undefined, {
        automatic: !isManualFire(req),
        policy: true,
        // Validate this occurrence's recorded destination, not a later schedule pin.
        scheduledFor: scheduledFor as RecordScheduleOutcomeInput['scheduledFor'],
      }).then((active) => {
        if (!active)
          throw Object.assign(new Error('This scheduled occurrence is no longer active'), {
            code: 'SCHEDULE_NO_LONGER_ACTIVE',
            status: 409,
          });
      });
    },
    checkLive: (): Promise<void> | undefined =>
      ref ? checkFixedDispatchLive(ref, req, live) : undefined,
    async claim(userId, conversationId, destination) {
      claim = await jobs.claimConversation?.(userId, conversationId, ref != null, destination);
      return claim != null;
    },
    attach: (controller) => claim?.attach(controller),
    assertClaim: () => claim?.assert(),
    invoke(run) {
      claim?.assert();
      return run();
    },
    launch(run, onError, cleanup, log) {
      const generation = run();
      transferred = true;
      return generation
        .catch(onError)
        .finally(() => {
          const { owner, writer, snapshots, drain } = cleanup();
          return finish(owner, writer, snapshots, drain);
        })
        .catch((error: unknown) => {
          log.warn('[ResumableAgentController] Failed to record completed provider drain', error);
        });
    },
    async releaseForeground(releaseChild) {
      if (transferred) return;
      try {
        await releaseChild?.();
      } finally {
        await release();
      }
    },
    createJob(
      streamId: string,
      userId: string,
      conversationId: string,
      options: CreateGenerationJobOptions,
      input: () => Parameters<typeof createFixedDispatchJob>[2],
    ): ReturnType<GenerationJobManagerClass['createJob']> {
      claim?.assert();
      return ref
        ? createFixedDispatchJob(ref, options, input(), registry, jobs, claim?.assert)
        : jobs.createJob(streamId, userId, conversationId, options);
    },
    streamId: (job: { streamId: string }, original: string): string =>
      ref ? job.streamId : original,
    acknowledge(res: Response, createdAt: number, send: () => void): void {
      if (ref) {
        res.json(fixedDispatchReceipt(ref, 'started', createdAt));
      } else {
        send();
      }
    },
  };
}
