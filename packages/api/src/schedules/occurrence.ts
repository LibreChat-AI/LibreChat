import { randomUUID } from 'node:crypto';
import { isAllDataRetention } from 'librechat-data-provider';
import {
  fixedOccurrenceToken,
  getTenantId,
  getUserId,
  SYSTEM_TENANT_ID,
  tenantStorage,
  withFixedScheduleWriter,
} from '@librechat/data-schemas';
import type {
  FixedScheduleGeneration,
  FixedScheduleJob,
  FixedSchedulePause,
  FixedScheduleStopTarget,
  FixedSchedulePrivateDrain,
  FixedScheduleDrain,
  ScheduleMethods,
  IScheduleRun,
} from '@librechat/data-schemas';
import type { RetentionMode } from 'librechat-data-provider';
import type {
  CreateGenerationJobOptions,
  GenerationJobManagerClass,
} from '~/stream/GenerationJobManager';
import type { IJobStoreV2, SerializableJobData } from '~/stream/interfaces/IJobStore';
import type { GenerationJobMetadata } from '~/types/stream';
import { APPROVAL_EXPIRED_ERROR, isPendingActionExpired } from '~/stream/interfaces/IJobStore';
import { readScheduleFireContext } from './trigger';
import { isPrivateScheduleStream } from './private';

export async function admitFixedOccurrence(
  req: Parameters<typeof readScheduleFireContext>[0],
  input: {
    userId: string;
    conversationId: string;
    deliveryKey?: string;
    agentId?: string;
    retentionMode?: RetentionMode;
    isTemporary?: boolean;
    isNewConversation: boolean;
  },
  admit: ScheduleMethods['admitFixedScheduleRun'],
  decline: ScheduleMethods['declineFixedScheduleRun'],
): Promise<{ token: string; decline: () => Promise<void> } | undefined> {
  if (input.isNewConversation) return;
  const fire = readScheduleFireContext(req);
  if (!fire) return;
  if (
    !input.deliveryKey ||
    !input.agentId ||
    input.isTemporary ||
    isAllDataRetention(input.retentionMode)
  ) {
    throw new Error('Fixed schedule occurrence is unavailable');
  }
  const ref = {
    scheduleId: fire.scheduleId,
    scheduledFor: new Date(fire.scheduledFor),
    userId: input.userId,
    tenantId: getTenantId(),
    conversationId: input.conversationId,
    deliveryKey: input.deliveryKey,
    creator: randomUUID(),
  };
  if (
    !(await admit({
      ...ref,
      agentId: input.agentId,
      ...(fire.configRevision != null && { configRevision: fire.configRevision }),
    }))
  )
    throw new Error('Fixed schedule occurrence is unavailable');
  const token = fixedOccurrenceToken(ref);
  return {
    token,
    decline: async () => {
      await decline(ref, token);
    },
  };
}

type FixedDelivery = Parameters<ScheduleMethods['getFixedScheduleJob']>[0];

/** A missing or replaced job is not evidence that this occurrence drained. */
export async function getFixedOccurrenceJob(
  ref: FixedDelivery,
  registry: Pick<ScheduleMethods, 'getFixedScheduleJob'>,
  store: Pick<IJobStoreV2, 'getJob'>,
  anchorMessageId?: string,
): Promise<SerializableJobData | null> {
  return (await readFixedOccurrenceJob(ref, registry, store, anchorMessageId))?.job ?? null;
}

async function readFixedOccurrenceJob(
  ref: FixedDelivery,
  registry: Pick<ScheduleMethods, 'getFixedScheduleJob'>,
  store: Pick<IJobStoreV2, 'getJob'>,
  anchorMessageId?: string,
  mode?: 'drain',
): Promise<{
  entry: NonNullable<Awaited<ReturnType<ScheduleMethods['getFixedScheduleJob']>>>;
  job: SerializableJobData;
} | null> {
  const entry = await registry.getFixedScheduleJob(ref, mode);
  if (
    !entry ||
    (mode === 'drain' && entry.streamId !== `fixed-schedule:${fixedOccurrenceToken(ref)}`) ||
    (anchorMessageId != null && entry.anchorMessageId !== anchorMessageId)
  )
    return null;
  const job = await store.getJob(entry.streamId);
  if (
    !job ||
    job.streamId !== entry.streamId ||
    job.createdAt !== entry.createdAt ||
    job.checkpointNamespace !== entry.checkpointNamespace ||
    job.fixedScheduleToken !== fixedOccurrenceToken(ref) ||
    job.scheduleId !== ref.scheduleId ||
    job.scheduledFor !== ref.scheduledFor.toISOString() ||
    job.userId !== ref.userId ||
    job.tenantId !== ref.tenantId ||
    job.conversationId !== ref.conversationId
  )
    return null;
  return { entry, job };
}

/** Resolve the actual provider segment, not a staged resume or a previous pause. */
export async function getFixedDrainJob(
  ref: FixedDelivery,
  registry: Pick<ScheduleMethods, 'getFixedScheduleJob'>,
  store: Pick<IJobStoreV2, 'getJob'>,
): Promise<SerializableJobData | null> {
  const found = await readFixedOccurrenceJob(ref, registry, store, undefined, 'drain');
  if (!found) return null;
  const { job, entry } = found;
  const provider = entry.drainProviderExecutionId;
  if (
    !provider ||
    job.providerExecutionId !== provider ||
    (job.providerExecutionStartedId !== provider && !isUnstartedPrivateTerminal(job)) ||
    (job.status === 'requires_action' &&
      (job.pendingActionId !== entry.pausedActionId ||
        !entry.pausedActionId ||
        entry.pausedProviderExecutionId !== provider))
  )
    return null;
  return job;
}

/** Input from a server-side occurrence resolver, never from a chat request body. */
export type ResolvedFixedResume = FixedDelivery & { anchorMessageId: string };

/** Read-only controller admission. Mongo remains the arbiter when claiming capacity. */
export async function loadFixedResumeTarget(
  ref: ResolvedFixedResume,
  expected: { userId: string; conversationId: string; actionId: string; createdAt: number },
  registry: Pick<ScheduleMethods, 'getFixedScheduleJob'>,
  store: Pick<IJobStoreV2, 'getJob'>,
): Promise<{
  pause: FixedSchedulePause;
  checkpoint: { threadId: string; namespace: string };
  action: NonNullable<SerializableJobData['pendingAction']>;
  agentId: string;
  configRevision?: number;
  automatic: boolean;
  expiresAt?: number;
  generationProtocolVersion?: 1 | 2;
} | null> {
  if (
    ref.userId !== expected.userId ||
    ref.userId !== getUserId() ||
    ref.tenantId === SYSTEM_TENANT_ID ||
    ref.tenantId !== getTenantId() ||
    ref.conversationId !== expected.conversationId ||
    !ref.anchorMessageId ||
    !Number.isFinite(ref.scheduledFor.getTime())
  )
    return null;
  const found = await readFixedOccurrenceJob(ref, registry, store, ref.anchorMessageId);
  if (
    !found ||
    found.job.endpoint !== 'agents' ||
    !found.job.agent_id ||
    !found.job.pendingAction ||
    found.job.createdAt !== expected.createdAt ||
    found.entry.pausedActionId !== expected.actionId ||
    found.entry.pausedProviderExecutionId !== found.job.providerExecutionId
  )
    return null;
  const pause = privatePause(found.job, true);
  if (!pause || pause.actionId !== expected.actionId) return null;
  return {
    pause,
    checkpoint: { threadId: pause.conversationId, namespace: pause.checkpointNamespace },
    action: found.job.pendingAction,
    agentId: found.job.agent_id,
    configRevision: found.job.scheduleConfigRevision,
    automatic: found.job.scheduleManual !== true,
    expiresAt: found.job.pendingAction.expiresAt,
    generationProtocolVersion: found.job.generationProtocolVersion,
  };
}

/** A stoppable segment is either durably paused or running under its reserved provider. */
export async function loadFixedStopTarget(
  ref: ResolvedFixedResume & { createdAt: number },
  registry: Pick<ScheduleMethods, 'getFixedScheduleJob'>,
  store: Pick<IJobStoreV2, 'getJob'>,
): Promise<{
  identity: FixedScheduleStopTarget;
  agentId: string;
  configRevision?: number;
  automatic: boolean;
  generationProtocolVersion?: 1 | 2;
  expiresAt?: number;
} | null> {
  const found = await readFixedOccurrenceJob(ref, registry, store, ref.anchorMessageId, 'drain');
  if (!found) return null;
  const { job, entry } = found;
  const provider = entry.drainProviderExecutionId;
  if (
    !provider ||
    job.createdAt !== ref.createdAt ||
    job.endpoint !== 'agents' ||
    !job.agent_id ||
    job.providerExecutionId !== provider ||
    job.providerExecutionStartedId !== provider ||
    job.terminalPersistencePending === true
  )
    return null;
  const pause = job.status === 'requires_action' ? privatePause(job, true) : undefined;
  if (
    job.status !== 'running' &&
    (!pause ||
      entry.pausedActionId !== pause.actionId ||
      entry.pausedProviderExecutionId !== provider)
  )
    return null;
  if (job.status === 'running' && job.providerDrained !== false) return null;
  return {
    identity: {
      userId: ref.userId,
      tenantId: ref.tenantId,
      conversationId: ref.conversationId,
      scheduleId: ref.scheduleId,
      scheduledFor: ref.scheduledFor,
      createdAt: ref.createdAt,
      streamId: entry.streamId,
      checkpointNamespace: entry.checkpointNamespace,
      providerExecutionId: provider,
      ...(pause && { actionId: pause.actionId }),
    },
    generationProtocolVersion: job.generationProtocolVersion,
    agentId: job.agent_id,
    configRevision: job.scheduleConfigRevision,
    automatic: job.scheduleManual !== true,
    expiresAt: pause ? job.pendingAction?.expiresAt : undefined,
  };
}

/** Registry seam for an admitted reservation. Does not dispatch or start a provider. */
export async function registerFixedOccurrenceJob(
  ref: Parameters<ScheduleMethods['claimFixedScheduleJob']>[0],
  anchorMessageId: string,
  registry: Pick<
    ScheduleMethods,
    | 'claimFixedScheduleJob'
    | 'bindFixedScheduleJob'
    | 'getFixedScheduleJob'
    | 'declineFixedScheduleRun'
  >,
  jobs: Pick<GenerationJobManagerClass, 'createJob' | 'getJobStore'>,
  options?: CreateGenerationJobOptions,
): Promise<
  (FixedScheduleJob & { job?: Awaited<ReturnType<GenerationJobManagerClass['createJob']>> }) | null
> {
  const streamId = await registry.claimFixedScheduleJob(ref, anchorMessageId);
  if (streamId == null) {
    const job = await getFixedOccurrenceJob(ref, registry, jobs.getJobStore(), anchorMessageId);
    if (!job?.checkpointNamespace) return null;
    return {
      streamId: job.streamId,
      anchorMessageId,
      createdAt: job.createdAt,
      checkpointNamespace: job.checkpointNamespace,
    };
  }
  const token = fixedOccurrenceToken(ref);
  const decline = async () => {
    await registry.declineFixedScheduleRun(ref, token, anchorMessageId);
  };
  const job = await jobs.createJob(streamId, ref.userId, ref.conversationId, {
    ...options,
    onCreateNotAttempted: decline,
    onPredecessorRefused: decline,
    onCommittedCreateRefused: (proof) =>
      proof.streamId === streamId
        ? registry.declineFixedScheduleRun(ref, token, anchorMessageId)
        : Promise.resolve(false),
    expectedPredecessorCreatedAt: 0,
    rejectActivePredecessor: true,
    initialMetadata: {
      ...options?.initialMetadata,
      scheduleId: ref.scheduleId,
      scheduledFor: ref.scheduledFor.toISOString(),
      fixedScheduleToken: token,
      preserveForScheduleReconcile: true,
    },
  });
  const checkpointNamespace = job.metadata?.checkpointNamespace;
  if (!checkpointNamespace) throw new Error('Fixed schedule checkpoint identity is unavailable');
  const entry = {
    streamId,
    anchorMessageId,
    createdAt: job.createdAt,
    checkpointNamespace,
    ...(options && { initialProviderExecutionId: job.metadata?.providerExecutionId }),
  };
  if (options && !entry.initialProviderExecutionId)
    throw new Error('Fixed schedule provider identity is unavailable');
  // Repeat the exact binding if Mongo committed it but lost the acknowledgement.
  const bind = () => registry.bindFixedScheduleJob(ref, entry);
  if (!(await bind().catch(bind))) {
    throw new Error('Fixed schedule job could not be bound');
  }
  return options ? { ...entry, job } : entry;
}

/** Mongo must prove cancellation; an admitted creator may still be about to create its job. */
export async function cancelUnstartedFixedOccurrence(
  run: Pick<
    IScheduleRun,
    'scheduleId' | 'scheduledFor' | 'user' | 'tenantId' | 'fixedScheduleTarget' | 'deliveryKey'
  >,
  cancel: ScheduleMethods['cancelFixedScheduleRun'],
): Promise<boolean> {
  if (!run.scheduleId || !run.fixedScheduleTarget || !run.deliveryKey) return false;
  return cancel({
    scheduleId: run.scheduleId,
    scheduledFor: run.scheduledFor,
    userId: String(run.user),
    tenantId: run.tenantId,
    conversationId: run.fixedScheduleTarget,
    deliveryKey: run.deliveryKey,
  });
}

/** A denied or ambiguous fixed admission cannot settle a different creator's run. */
export function canSettleScheduleInitialization(
  finalized: boolean,
  recorded: boolean,
  scheduled: boolean,
  isNewConversation: boolean,
  jobCreatedAt?: number,
): boolean {
  return finalized && !recorded && (!scheduled || isNewConversation || jobCreatedAt != null);
}

export function fixedGeneration(
  job:
    | Pick<
        GenerationJobMetadata,
        | 'fixedScheduleToken'
        | 'scheduleId'
        | 'scheduledFor'
        | 'userId'
        | 'tenantId'
        | 'conversationId'
      >
    | undefined,
  createdAt: number,
): FixedScheduleGeneration | undefined {
  if (!job?.fixedScheduleToken) return;
  const scheduledFor = new Date(job.scheduledFor ?? '');
  if (!job.scheduleId || !job.conversationId || !Number.isFinite(scheduledFor.getTime())) {
    throw new Error('Fixed schedule generation identity is unavailable');
  }
  const ref = {
    scheduleId: job.scheduleId,
    scheduledFor,
    userId: job.userId,
    tenantId: job.tenantId,
    conversationId: job.conversationId,
    createdAt,
  };
  if (fixedOccurrenceToken(ref) !== job.fixedScheduleToken) {
    throw new Error('Fixed schedule generation identity changed');
  }
  return ref;
}

export function bindFixedOccurrence(
  job: Parameters<typeof fixedGeneration>[0],
  createdAt: number,
  bind: ScheduleMethods['bindFixedScheduleGeneration'],
): Promise<void> | undefined {
  const ref = fixedGeneration(job, createdAt);
  if (ref)
    return bind(ref).then((bound) => {
      if (!bound) throw new Error('Fixed schedule generation could not be bound');
    });
}

/** A fixed turn can start its user write before the provider returns or throws. */
export function fixedOccurrenceWrites(
  job: Pick<GenerationJobMetadata, 'fixedScheduleToken'> | undefined,
  claimed = false,
):
  | {
      track: (write: PromiseLike<unknown> | undefined) => void;
      close: () => Promise<void>;
    }
  | undefined {
  if (!job?.fixedScheduleToken && !claimed) return;
  const pending = new Set<Promise<void>>();
  return {
    track(write) {
      if (!write) return;
      const settled = Promise.resolve(write).then(
        () => {},
        () => {},
      );
      pending.add(settled);
      void settled.then(() => pending.delete(settled));
    },
    async close() {
      while (pending.size) await Promise.all(pending);
    },
  };
}

export function fixedOccurrenceDrained(
  job: SerializableJobData | null,
  ref: Parameters<typeof fixedOccurrenceToken>[0],
  scheduleOnlyExpiry = false,
): boolean {
  return (
    job != null &&
    job.fixedScheduleToken === fixedOccurrenceToken(ref) &&
    job.scheduleId === ref.scheduleId &&
    job.scheduledFor != null &&
    new Date(job.scheduledFor).getTime() === new Date(ref.scheduledFor).getTime() &&
    job.userId === ref.userId &&
    job.tenantId === ref.tenantId &&
    job.conversationId === ref.conversationId &&
    job.providerDrained === true &&
    job.terminalPersistencePending !== true &&
    (job.terminalHostActionPending !== true || scheduleOnlyExpiry) &&
    (job.status === 'aborted' || job.status === 'error' || job.status === 'complete')
  );
}

function isScheduleOnlyExpiry(job: SerializableJobData): boolean {
  return (
    job.status === 'aborted' &&
    job.error === APPROVAL_EXPIRED_ERROR &&
    job.agentEventDeliveryKey == null
  );
}

export function fixedTerminalExecution(
  job: SerializableJobData,
  settlingExpiry = false,
): FixedScheduleDrain | undefined {
  if (
    !job.fixedScheduleToken ||
    !job.providerExecutionId ||
    job.providerExecutionStartedId !== job.providerExecutionId ||
    job.streamId !== job.conversationId ||
    job.status === 'running' ||
    job.status === 'requires_action'
  )
    return;
  const ref = fixedGeneration(job, job.createdAt);
  // For schedule-only expiry the host action is the bookkeeping we're about to run.
  const expiry = settlingExpiry && isScheduleOnlyExpiry(job);
  if (ref && fixedOccurrenceDrained(job, ref, expiry)) {
    return { ...ref, providerExecutionId: job.providerExecutionId };
  }
}

/** Create and approval consumption install the exact reservation with no start markers.
 * A terminal CAS closes the start gate; settlement still requires its drain receipt. */
function isUnstartedPrivateTerminal(job: SerializableJobData): boolean {
  return (
    (job.status === 'error' || job.status === 'aborted') &&
    job.providerDrained === true &&
    job.providerExecutionStartedId == null &&
    job.providerExecutionOwnerId == null &&
    job.terminalPersistencePending !== true &&
    job.terminalHostActionPending !== true
  );
}

export function privateTerminalExecution(
  job: SerializableJobData,
  settlingExpiry: boolean,
): FixedSchedulePrivateDrain | undefined {
  if (
    !job.fixedScheduleToken ||
    job.streamId !== `fixed-schedule:${job.fixedScheduleToken}` ||
    job.streamId === job.conversationId ||
    !job.checkpointNamespace ||
    !job.providerExecutionId ||
    (job.providerExecutionStartedId !== job.providerExecutionId && !isUnstartedPrivateTerminal(job))
  )
    return;
  const ref = fixedGeneration(job, job.createdAt);
  if (ref && fixedOccurrenceDrained(job, ref, settlingExpiry && isScheduleOnlyExpiry(job))) {
    return {
      ...ref,
      streamId: job.streamId,
      checkpointNamespace: job.checkpointNamespace,
      providerExecutionId: job.providerExecutionId,
    };
  }
}

function privatePause(job: SerializableJobData, drained = false): FixedSchedulePause | undefined {
  const action = job.pendingAction;
  if (
    !job.fixedScheduleToken ||
    job.streamId === job.conversationId ||
    job.status !== 'requires_action' ||
    job.terminalPersistencePending !== false ||
    job.providerDrained !== drained ||
    !job.providerExecutionId ||
    job.providerExecutionStartedId !== job.providerExecutionId ||
    !job.checkpointNamespace ||
    !action?.actionId ||
    job.pendingActionId !== action.actionId ||
    action.streamId !== job.streamId ||
    action.conversationId !== job.conversationId ||
    action.threadId !== job.conversationId ||
    isPendingActionExpired(job)
  )
    return;
  const ref = fixedGeneration(job, job.createdAt);
  if (ref && job.streamId === `fixed-schedule:${job.fixedScheduleToken}`) {
    return {
      ...ref,
      streamId: job.streamId,
      checkpointNamespace: job.checkpointNamespace,
      providerExecutionId: job.providerExecutionId,
      actionId: action.actionId,
    };
  }
}

export function createFixedDrainRecorder(
  record: ScheduleMethods['recordFixedScheduleDrain'],
  privateJobs?: {
    getJob: IJobStoreV2['getJob'];
    recordPause: ScheduleMethods['recordFixedSchedulePause'];
  },
): (job: SerializableJobData, paused?: true) => Promise<void | boolean> {
  return async (job, paused) => {
    if (job.fixedScheduleToken && job.streamId !== job.conversationId) {
      if (!paused || !privateJobs) return;
      const proof = privatePause(job);
      if (!proof) return;
      const live = await privateJobs.getJob(proof.streamId);
      const current = live && privatePause(live);
      if (
        !current ||
        current.streamId !== proof.streamId ||
        current.createdAt !== proof.createdAt ||
        current.checkpointNamespace !== proof.checkpointNamespace ||
        current.providerExecutionId !== proof.providerExecutionId ||
        current.actionId !== proof.actionId
      )
        return;
      // The owner calls before publishing its provider drain, so resume cannot win
      // the job CAS ahead of this write. Mongo fences competing Stop and claims.
      return tenantStorage.run({ tenantId: current.tenantId, userId: current.userId }, () =>
        privateJobs.recordPause(current),
      );
    }
    const ref = fixedGeneration(job, job.createdAt);
    if (
      !ref ||
      !job.providerExecutionId ||
      (paused
        ? job.status !== 'requires_action' || job.terminalPersistencePending === true
        : !fixedOccurrenceDrained(job, ref, isScheduleOnlyExpiry(job)))
    )
      return;
    const providerExecutionId = job.providerExecutionId;
    await tenantStorage.run({ tenantId: ref.tenantId, userId: ref.userId }, async () => {
      await record({ ...ref, providerExecutionId }, paused ? 'paused' : undefined);
    });
  };
}

export function persistFixedOccurrence<T>(
  job:
    | Pick<
        GenerationJobMetadata,
        | 'fixedScheduleToken'
        | 'scheduleId'
        | 'scheduledFor'
        | 'tenantId'
        | 'userId'
        | 'conversationId'
      >
    | undefined,
  userId: string,
  conversationId: string,
  save: () => Promise<T>,
): Promise<T> {
  if (job?.fixedScheduleToken == null) return save();
  const token = job.fixedScheduleToken;
  if (
    !job.scheduleId ||
    !job.scheduledFor ||
    job.userId !== userId ||
    job.tenantId !== getTenantId() ||
    job.conversationId !== conversationId ||
    token !==
      fixedOccurrenceToken({
        scheduleId: job.scheduleId,
        scheduledFor: job.scheduledFor,
        userId,
        tenantId: job.tenantId,
        conversationId,
      })
  )
    throw new Error('Fixed schedule writer identity changed');
  return withFixedScheduleWriter(
    { user: userId, conversationId, tenantId: job.tenantId, token },
    save,
  );
}

/** A disconnect writer can outlive the callback that queued it. Close before advertising provider drain. */
export function drainFixedOccurrenceSnapshots(
  job: Pick<GenerationJobMetadata, 'fixedScheduleToken'> | undefined,
  snapshots?: { close: () => Promise<void> },
  writes?: { close: () => Promise<void> },
): Promise<void> | undefined {
  if (job?.fixedScheduleToken) return closeFixedWrites(snapshots, writes);
}

async function closeFixedWrites(
  snapshots?: { close: () => Promise<void> },
  writes?: { close: () => Promise<void> },
): Promise<void> {
  await Promise.all([snapshots?.close(), writes?.close()]);
}

interface OccurrenceWriter {
  attach: (metadata: GenerationJobMetadata, claimed?: boolean) => void;
  save: <T>(write: () => Promise<T>) => Promise<T>;
  track: (write?: PromiseLike<unknown>) => void;
  trackResponse: (
    response: Promise<{ databasePromise?: PromiseLike<unknown> } | undefined>,
  ) => void;
  drain: (snapshots?: { close: () => Promise<void> }) => Promise<void> | undefined;
}

export function createFixedOccurrenceWriter(
  userId: string,
  conversationId: string,
): OccurrenceWriter {
  let job: GenerationJobMetadata | undefined;
  let claimed = false;
  let writes: ReturnType<typeof fixedOccurrenceWrites>;
  return {
    attach(metadata: GenerationJobMetadata, hasClaim = false): void {
      job = metadata;
      claimed = hasClaim;
      writes = fixedOccurrenceWrites(job, claimed);
    },
    save: <T>(write: () => Promise<T>): Promise<T> =>
      persistFixedOccurrence(job, userId, conversationId, write),
    track: (write?: PromiseLike<unknown>): void => writes?.track(write),
    trackResponse(response: Promise<{ databasePromise?: PromiseLike<unknown> } | undefined>): void {
      writes?.track(response.then((value) => value?.databasePromise));
    },
    drain: (snapshots?: { close: () => Promise<void> }): Promise<void> | undefined =>
      claimed
        ? closeFixedWrites(snapshots, writes)
        : drainFixedOccurrenceSnapshots(job, snapshots, writes),
  };
}

export function fixedPauseExecution(
  streamId: string,
  providerExecutionId?: string,
): { expectedProviderExecutionId?: string } {
  return isPrivateScheduleStream(streamId)
    ? { expectedProviderExecutionId: providerExecutionId }
    : {};
}
