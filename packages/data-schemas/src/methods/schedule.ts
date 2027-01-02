import { randomUUID } from 'node:crypto';
import {
  Constants,
  getScheduleMCPDisabledReason,
  projectScheduleMCPReceipt,
  runRefusedReasons,
} from 'librechat-data-provider';
import type {
  ScheduleRunStatus,
  ScheduleWaitAction,
  ScheduleDisabledReason,
} from 'librechat-data-provider';
import type { ScheduleMCPOutcome, ScheduledMCPIdentity } from 'librechat-data-provider';
import type { Model, Types, AnyBulkWriteOperation, QueryFilter } from 'mongoose';
import type {
  FixedScheduleGeneration,
  FixedScheduleJob,
  FixedSchedulePause,
  FixedScheduleResume,
  FixedScheduleDrain,
  FixedSchedulePrivateDrain,
  FixedScheduleStop,
  FixedScheduleStopTarget,
  ScheduleHoldRef,
  ISchedule,
  IScheduleDocument,
  IScheduleRun,
  IScheduleRunDocument,
  PendingMissedRun,
  PassedOccurrence,
  ScheduleMCPWait,
} from '~/types/schedule';
import type { TriggerRunReservation, TriggerRunClaim, ScheduleRunRef } from '~/types/triggerRun';
import type { IMessage } from '~/types/message';
import {
  createFixedScheduleHold,
  FixedScheduleConflict,
  fixedOccurrenceToken,
} from './fixedSchedule';
import {
  createTriggerRuns,
  stoppedByPerson,
  ACTIVE_RUN_STATUSES,
  DUPLICATE_KEY,
} from './triggerRun';
import { getTenantId, getUserId, SYSTEM_TENANT_ID, tenantStorage } from '~/config/tenantContext';
import { tenantSafeBulkWrite } from '~/utils/tenantBulkWrite';
import { duplicateKeyFields } from '~/utils/duplicateKey';
import { createIndexesWithRetry } from '~/utils/retry';
import { holdFiles, holdScope } from './fileHolds';
import { unchangedRunGrant } from './runGrant';

/**
 * Tolerance for inter-replica wall-clock skew on the worker-clock lease
 * comparisons (DocumentDB rules out the server-clock `$$NOW` CAS). Applied only
 * where one worker judges ANOTHER worker's lease expired — taking over a due
 * claim, or declaring a deleting schedule drained — so a clock-ahead worker
 * cannot steal a lease its holder still considers live. Never applied where a
 * worker checks its OWN lease (revalidateClaim), which is self-consistent.
 * NTP-managed fleets sit orders of magnitude under this.
 */
const LEASE_SKEW_MARGIN_MS = 30_000;

/**
 * Upper bound on the per-schedule `countedFor` idempotency set. Far larger than
 * the number of a single schedule's occurrences that can be terminal (or awaiting
 * reconciliation) at once, so an occurrence's marker is never evicted before any
 * possible crash-replay, while the array stays bounded.
 */
const COUNTED_FOR_WINDOW = 64;
/** Runs that settled without having begun, whose count `returnRun` gives back right after. */
const GIVEN_BACK: QueryFilter<IScheduleRun> = {
  $or: [
    { status: { $in: ['missed', 'skipped_balance'] } },
    { error: { $in: [...runRefusedReasons] } },
  ],
};
/** Missed occurrences a schedule holds while their run rows cannot be written. */
const PENDING_MISSED_WINDOW = 20;
/** Stretches of waiting a schedule keeps: each one after the first took a server being away. */
const CAPACITY_WAIT_WINDOW = 4;

/** What `retryAt` holds for a schedule that a server of v0.9.0 must never claim. */
const HELD_FOR_GOOD = new Date(Date.UTC(9999, 0, 1));

/**
 * The `retryAt` of a schedule with a start or `maxRuns`, written with them. A server of v0.9.0
 * knows neither field, yet leaves alone what is not to be retried before then: it would run a
 * schedule too early once it was edited there, and past its number of runs.
 */
export function heldUntil({
  startsAt,
  maxRuns,
}: Pick<ISchedule, 'startsAt' | 'maxRuns'>): Date | undefined {
  return maxRuns != null ? HELD_FOR_GOOD : startsAt;
}

/** Card statuses that represent a SETTLED occurrence — everything except the pause. */
const TERMINAL_CARD_STATUSES = [
  'success',
  'error',
  'interrupted',
  'skipped_overlap',
  'skipped_balance',
  'skipped_mcp',
] as const satisfies readonly ScheduleRunStatus[];

/** A duplicate-key error whose conflict is one of the cap indexes, per user or per chat. */
function isSlotConflict(error: unknown): boolean {
  const fields = duplicateKeyFields(error);
  return fields != null && (fields.includes('slot') || fields.includes('origin.place'));
}

/** The lowest number no row holds, or null once `max` rows are there. */
function freePlace(rows: ReadonlyArray<number | undefined>, max: number): number | null {
  if (rows.length >= max) return null;
  const taken = new Set(rows);
  let place = 0;
  while (taken.has(place)) place++;
  return place < max ? place : null;
}

/**
 * How long after its moment a one-time schedule counts as armed for the next one. A replica
 * that reads one run as a yearly cadence arms this year's up to two minutes late, and that
 * occurrence is still the run that was meant. The last run of a repeating schedule may be up
 * to two minutes after its end in the same way.
 */
const REARMED_AFTER_MS = 5 * 60_000;

/** A duplicate-key error whose conflict is the per-user create-idempotency index. */
function isClientRequestConflict(error: unknown): boolean {
  return duplicateKeyFields(error)?.includes('clientRequestId') === true;
}

export interface ClaimDueScheduleParams {
  instanceId: string;
  leaseMs: number;
  /** Only this owner's. */
  user?: string | Types.ObjectId;
  /** Only occurrences due at or after this, and one-time schedules however late: those have a
   *  limit of their own, which the claimer applies. */
  notBefore?: Date;
  /** Only occurrences of repeating schedules, due before this. */
  before?: Date;
}

/** A schedule the server switched off, as it stood when its cause was found settled. */
export interface ResumeScheduleParams {
  id: string;
  userId: string | Types.ObjectId;
  reason: ScheduleDisabledReason;
  configRevision: number | undefined;
  /** The grant it runs under. A withdrawal moves this, so the schedule then stays off. */
  grantRevision: string;
  nextRunAt: Date;
}

/** A due occurrence nobody holds: whose it is, and since when it waits. */
export type DueSchedule = Pick<ISchedule, 'user' | 'nextRunAt'>;

/** A run whose bookkeeping is applied again: also one skipped before it could have an outcome. */
export type FinalizeRunParams = Omit<RecordRunOutcomeParams, 'status'> & {
  status: RecordRunOutcomeParams['status'] | 'skipped_mcp';
};

/** What schedules plan for one chat that they continue. */
export interface ScheduledChat {
  /** When the next run is planned. In the past while that run waits for its start. */
  nextRunAt?: Date;
  /** Set from the start of a run until its answer is stored. */
  running?: true;
}

export interface RecordRunOutcomeParams {
  scheduleId: string;
  scheduledFor: Date;
  status: Extract<
    ScheduleRunStatus,
    | 'success'
    | 'error'
    | 'missed'
    | 'requires_action'
    | 'interrupted'
    | 'skipped_balance'
    | 'skipped_overlap'
  >;
  conversationId?: string;
  checkpointNamespace?: string;
  /** Erase the run row's RESERVED conversationId in the same terminal write: a
   *  pre-start abort reserved an id but never created the conversation, and any
   *  recovery replay that reads the row would otherwise project a dead link. */
  clearConversationId?: boolean;
  error?: string;
  /** Sanitized per-server MCP readiness outcomes for this occurrence. */
  mcp?: IScheduleRun['mcp'];
  durationMs?: number;
  autoDisableAfterFailures: number;
  /** Consecutive-balance-skip auto-disable threshold; required to settle a run as
   *  `skipped_balance` (a mid-generation balance refusal), ignored otherwise. */
  balanceSkipDisableThreshold?: number;
  /**
   * RECOVERY REPLAY of a pause, from an actor holding a possibly-stale row snapshot:
   * apply the transition only while no FRESH resume claim owns the row — that is, the
   * row carries no `resumeClaimedAt`, or one older than this cutoff. Without the fence,
   * two clustered sweepers observing the same unprojected pause race: the first projects
   * it, the owner's approval then claims a fresh slot (`markRunResumeClaimed` sets
   * `started` + `resumeClaimedAt` in ONE write), and the second still passes its
   * snapshot-based hand-off check and unsets the capacity slot and claim stamp out from
   * under the running continuation.
   *
   * A CUTOFF rather than a mere existence check, because the stamp outlives its meaning:
   * a worker that dies between claiming and resuming leaves it set forever, and rejecting
   * on existence alone would strand that row `started` — holding its capacity slot, with
   * its approval unresumable (`markRunResumeClaimed` only matches `requires_action`) —
   * which is the very state this replay exists to recover. Pass the same staleness bound
   * the caller's own in-flight check uses so the two agree.
   *
   * Never set by the generation owner: its own re-pause legitimately clears the stamp as
   * the hand-off's completion signal.
   */
  resumeClaimStaleBefore?: Date;
  /** Exact terminal job observed by the caller, not evidence of provider drain on its own. */
  fixedTerminal?: FixedScheduleDrain | FixedSchedulePrivateDrain;
  /** Settle only while the row is still `started`, never overwriting a paused or ended run. */
  onlyStarted?: boolean;
}

export interface UpdateScheduleOptions {
  expectedConfigRevision?: number;
  /**
   * When the schedule this edit was decided on had finished, `null` where it had not. A run that
   * ends a schedule does not move the edit generation, so the edit is refused if one did since.
   */
  expectedFinishedAt?: Date | null;
  preserveMCPConsentRevision?: string;
  /**
   * Required with `update.mcpConsent`: the stored grant the new one was decided against,
   * `null` where there was none. The edit is refused unless the schedule still holds exactly
   * that grant, with no pin or mark added to it since.
   */
  replacesMCPConsent?: ISchedule['mcpConsent'] | null;
}

type FixedDelivery = ScheduleHoldRef & { deliveryKey: string };
type FixedAdmission = FixedDelivery & {
  agentId: string;
  configRevision?: number;
  creator?: string;
};
type FixedDecline = FixedDelivery & { creator: string };

export type ScheduleMethods = {
  /** Only the acknowledged acquiring → admitted transition authorizes a creator. */
  admitFixedScheduleRun: (ref: FixedAdmission) => Promise<boolean>;
  /** True confirms the exact creator decline committed. An anchor targets only that partial registration. */
  declineFixedScheduleRun: (ref: FixedDecline, token: string, anchor?: string) => Promise<boolean>;
  releaseDeclinedScheduleHold: (ref: FixedDelivery) => Promise<void>;
  /** True proves the occurrence never started and no hold remains to release. */
  cancelFixedScheduleRun: (ref: FixedDelivery) => Promise<boolean>;
  bindFixedScheduleGeneration: (ref: FixedScheduleGeneration) => Promise<boolean>;
  /** Selects an anchor candidate; dispatch must carry its ID and recheck it under the hold. */
  getFixedScheduleAnchor: (
    scope: Pick<ScheduleHoldRef, 'userId' | 'tenantId' | 'conversationId'>,
  ) => Promise<string | null>;
  claimFixedScheduleJob: (ref: FixedDecline, anchorMessageId: string) => Promise<string | null>;
  bindFixedScheduleJob: (ref: FixedDecline, job: FixedScheduleJob) => Promise<boolean>;
  getFixedScheduleJob: (
    ref: FixedDelivery,
    mode?: 'drain',
  ) => Promise<
    | (FixedScheduleJob & { pausedProviderExecutionId?: string; drainProviderExecutionId?: string })
    | null
  >;
  fenceFixedSchedulePauseForDeletion: (ref: FixedSchedulePause) => Promise<boolean>;
  hasFixedScheduleHoldForUser: (userId: string) => Promise<boolean>;
  findFixedSchedulePause: (
    id: string,
    scope: { userId: string; tenantId?: string },
  ) => Promise<
    (FixedDelivery & { anchorMessageId: string; actionId: string; createdAt: number }) | null
  >;
  findFixedScheduleOccurrence: (
    id: string,
    scope: { userId: string; tenantId?: string },
    mode: 'stop',
  ) => Promise<(FixedDelivery & { anchorMessageId: string; createdAt: number }) | null>;
  beginFixedScheduleStop: (
    ref: FixedScheduleGeneration | FixedScheduleStopTarget,
  ) => Promise<string | false>;
  releaseFixedScheduleStop: (ref: FixedScheduleStopTarget & { attempt: string }) => Promise<void>;
  bindFixedScheduleStop: (ref: FixedScheduleStop) => Promise<boolean>;
  acknowledgeFixedScheduleStop: (ref: FixedScheduleStop) => Promise<boolean>;
  recoverFixedScheduleStop: (ref: FixedSchedulePrivateDrain) => Promise<void>;
  recordFixedScheduleDrain: (ref: FixedScheduleDrain, phase?: 'paused') => Promise<boolean>;
  recordFixedSchedulePause: (ref: FixedSchedulePause) => Promise<boolean>;
  getScheduleHoldsForRelease: (olderThan: Date, limit: number) => Promise<IScheduleRun[]>;
  /** Live proof is only supplied with an exact terminal job and provider receipt. */
  releaseSettledScheduleHold: (
    ref: FixedScheduleDrain | FixedSchedulePrivateDrain,
    token: string,
    liveProof?: true,
  ) => Promise<boolean>;
  /** Resolves live state only for a task's captured schedule identity. */
  /**
   * What a background task's completion turn may still act for. `null` when the schedule is
   * gone, being deleted, erased, or now runs another agent: there is nothing left to act for.
   * Otherwise whether it holds a grant, which the turn then runs under.
   */
  getScheduleMCPCompletionState: (
    identity: ScheduledMCPIdentity,
  ) => Promise<{ identity: ScheduledMCPIdentity; enrolled: boolean } | null>;
  ensureScheduleIndexes: () => Promise<void>;
  createSchedule: (data: Partial<ISchedule>) => Promise<ISchedule>;
  createScheduleWithSlot: (
    data: Partial<ISchedule>,
    maxPerUser: number,
    maxPerChat?: number,
  ) => Promise<ISchedule | 'limit' | 'chat_limit'>;
  updateScheduleById: (
    id: string,
    userId: string | Types.ObjectId,
    update: Partial<ISchedule>,
    unset?: Record<string, 1>,
    options?: UpdateScheduleOptions,
  ) => Promise<ISchedule | null>;
  /** The same edit for a finished schedule that is turned back on, which takes one of its
   *  owner's places again. */
  updateScheduleWithSlot: (
    id: string,
    userId: string | Types.ObjectId,
    update: Partial<ISchedule>,
    unset: Record<string, 1> | undefined,
    options: UpdateScheduleOptions,
    maxPerUser: number,
  ) => Promise<ISchedule | 'limit' | null>;
  /**
   * Ends an enabled schedule that has no run left: it is turned off, keeps its last result
   * and gives its place back. Does nothing while a run is still due, going on or waiting for
   * an approval. Returns whether this call ended it. With `runsUsed`, the count that was looked
   * at, it also does nothing once that has changed, as when a run was given back.
   */
  finishSchedule: (id: string, reason?: 'missed', runsUsed?: number) => Promise<boolean>;
  /** Enabled one-time schedules with no run left, apart from those whose run waits for its
   *  owner. */
  getEndedSchedules: (limit: number) => Promise<ISchedule[]>;
  /** Finished schedules nobody has kept: the ones that ended before `before`. */
  getFinishedSchedules: (
    before: Date,
    limit: number,
  ) => Promise<Array<Pick<ISchedule, 'id' | 'user'>>>;
  deleteUnarmedSchedule: (
    id: string,
    userId: string | Types.ObjectId,
    expectedConfigRevision?: number,
  ) => Promise<'deleted' | 'draining' | 'kept' | 'missing'>;
  getScheduleById: (id: string, userId?: string | Types.ObjectId) => Promise<ISchedule | null>;
  getSchedulesByUser: (userId: string | Types.ObjectId) => Promise<ISchedule[]>;
  resumeSchedule: (params: ResumeScheduleParams) => Promise<boolean>;
  countSchedulesByUser: (userId: string | Types.ObjectId) => Promise<number>;
  claimDueSchedule: (params: ClaimDueScheduleParams) => Promise<ISchedule | null>;
  /** The occurrences `claimDueSchedule` could claim from `notBefore` on, longest waiting first. */
  getDueSchedules: (notBefore: Date, limit: number) => Promise<DueSchedule[]>;
  acquireManualRunLease: (
    id: string,
    userId: string | Types.ObjectId,
    leaseMs: number,
  ) => Promise<ISchedule | null>;
  acquireResumeLease: (
    id: string,
    expectedConfigRevision: number | undefined,
    requireEnabled: boolean,
    leaseMs: number,
  ) => Promise<ISchedule | null>;
  consumeResumeLease: (
    id: string,
    expectedClaimToken: string,
    expectedLeaseBy: string,
    requireEnabled: boolean,
    expectedConfigRevision?: number,
  ) => Promise<boolean>;
  releaseLease: (id: string, expectedClaimToken?: string) => Promise<boolean>;
  /** Leaves the due run for later and gives up the lease; false when the claim was lost. */
  deferSchedule: (
    id: string,
    claimToken: string,
    retryAt: Date,
    wait: Omit<ScheduleMCPWait, 'decision'>,
  ) => Promise<boolean>;
  /** Has the waiting run go on without its servers, or not run; null when it waits no more. */
  decideScheduleWait: (
    id: string,
    userId: string | Types.ObjectId,
    scheduledFor: Date,
    decision: ScheduleWaitAction,
  ) => Promise<ISchedule | null>;
  releaseLeaseByHolder: (id: string, leaseBy: string) => Promise<void>;
  revalidateClaim: (id: string, claimToken: string, requireEnabled?: boolean) => Promise<boolean>;
  /** Counts the claimed occurrence as one of `maxRuns`. Without `true` it must not start. */
  takeRun: (
    id: string,
    claimToken: string,
    scheduledFor: Date,
    maxRuns: number,
  ) => Promise<boolean>;
  /** Takes back what `takeRun` counted, for a run that is known not to have begun. */
  returnRun: (id: string, scheduledFor: Date) => Promise<void>;
  advanceSchedule: (
    id: string,
    nextRunAt: Date | null,
    expectedNextRunAt?: Date | null,
    expectedClaimToken?: string,
    missed?: PendingMissedRun,
  ) => Promise<boolean>;
  markCapacityFull: (at: Date, continuing: Date, ids?: string[]) => Promise<void>;
  recordPendingMissed: (id: string) => Promise<void>;
  /** Puts on record the occurrences passed over when a late one started. */
  recordPassedOver: (
    schedule: Pick<ISchedule, 'id' | 'user' | 'tenantId' | 'configRevision'>,
    occurrences: readonly PassedOccurrence[],
  ) => Promise<void>;
  getSchedulesWithPendingMissed: (limit: number) => Promise<string[]>;
  disableSchedule: (
    id: string,
    reason: ScheduleDisabledReason,
    expectedClaimToken?: string,
    expectedConfigRevision?: number,
    /** Extra filter pinning the counter the disable DECISION was made on, so a
     *  concurrent outcome that reset the streak invalidates this stale write. */
    counterGuard?: Record<string, unknown>,
  ) => Promise<void>;
  insertScheduleRun: (data: Partial<IScheduleRun>) => Promise<IScheduleRun | null>;
  /** Converges the schedule row on the destination a fire resolved; claim-token
   *  fenced, and never bumps configRevision (this is not an owner edit). */
  persistResolvedProject: (
    id: string,
    chatProjectId: string | undefined,
    expectedClaimToken?: string,
  ) => Promise<void>;
  /** The destination one occurrence used; null when the row is absent. */
  getScheduleRunProject: (
    scheduleId: string,
    scheduledFor: string | Date,
  ) => Promise<{ recorded: boolean; chatProjectId?: string } | null>;
  /** The MCP outcomes one occurrence's run holds; empty when the row is absent or holds none. */
  getScheduleRunMCP: (
    scheduleId: string,
    scheduledFor: string | Date,
  ) => Promise<ScheduleMCPOutcome[]>;
  /**
   * The MCP outcomes of the occurrence that started a conversation, for the schedule and
   * owner named; empty when no such run is on record or it holds none.
   */
  getScheduleConversationMCP: (
    scope: Pick<ScheduledMCPIdentity, 'scheduleId' | 'ownerId' | 'tenantId'>,
    conversationId: string,
  ) => Promise<ScheduleMCPOutcome[]>;
  getScheduleConversationOrigin: (
    scope: Pick<ScheduledMCPIdentity, 'scheduleId' | 'ownerId' | 'tenantId'>,
    conversationId: string,
  ) => Promise<{ mcp: ScheduleMCPOutcome[]; revision?: number } | null>;
  reserveStartedRun: (data: Partial<IScheduleRun>) => Promise<TriggerRunReservation>;
  /** The places taken, and the owner of each run that is going. */
  getCapacityOccupancy: () => Promise<{
    takenSlots: number[];
    unslotted: number;
    owners: string[];
  }>;
  requestRunAbort: (
    scheduleId: string,
    scheduledFor: Date,
    source?: IScheduleRun['abortSource'],
  ) => Promise<boolean | 'in_progress'>;
  getScheduleRunAbortState: (
    scheduleId: string,
    scheduledFor: Date,
  ) => Promise<Pick<
    IScheduleRun,
    'status' | 'abortRequestedAt' | 'abortSource' | 'abortPersistedAt' | 'mcp'
  > | null>;
  /** Records an exact live generation's missing OBO authorization before the tool returns. */
  recordMCPToolAuthFailure: (input: {
    scheduleId: string;
    scheduledFor: Date;
    conversationId: string;
    tenantId?: string;
    server: string;
    outcome?: ScheduleMCPOutcome;
    outcomes?: ScheduleMCPOutcome[];
  }) => Promise<boolean>;
  markRunResumeClaimed: (
    scheduleId: string,
    scheduledFor: Date,
    capacitySlot: number,
    fixed?: FixedScheduleResume,
  ) => Promise<TriggerRunClaim>;
  releaseRunResumeClaim: (
    scheduleId: string,
    scheduledFor: Date,
    capacitySlot: number,
    fixed?: FixedScheduleResume,
  ) => Promise<boolean>;
  markRunAbortPersisted: (scheduleId: string, scheduledFor: Date) => Promise<void>;
  setRunFireDetails: (
    scheduleId: string,
    scheduledFor: Date,
    details: { conversationId: string; droppedFileIds?: string[]; mcp?: IScheduleRun['mcp'] },
  ) => Promise<void>;
  countActiveRuns: () => Promise<number>;
  deleteScheduleRun: (
    scheduleId: string,
    scheduledFor: Date,
    expectedStatus?: ScheduleRunStatus,
    expectedConversationId?: string,
  ) => Promise<void>;
  /** With `finishedBy`, only while the schedule is one that finished by then. */
  markScheduleDeleting: (
    id: string,
    userId: string | Types.ObjectId,
    finishedBy?: Date,
  ) => Promise<ISchedule | null>;
  getActiveRunsForSchedule: (scheduleId: string) => Promise<IScheduleRun[]>;
  /** What the user's schedules plan for one existing chat; empty when none continues it. */
  getScheduledChat: (
    userId: string | Types.ObjectId,
    conversationId: string,
  ) => Promise<ScheduledChat>;
  getActiveRunsForUser: (
    userId: string | Types.ObjectId,
    statuses?: readonly ScheduleRunStatus[],
  ) => Promise<IScheduleRun[]>;
  /** One page of an owner's fired schedule runs, newest first, after `before` when given. */
  listScheduleRunHistory: (
    userId: string | Types.ObjectId,
    page: { before?: { firedAt: Date; id: string }; limit: number },
  ) => Promise<IScheduleRun[]>;
  suspendUserSchedulesForDeletion: (
    userId: string | Types.ObjectId,
    token: string,
  ) => Promise<void>;
  restoreUserSchedulesFromDeletion: (
    userId: string | Types.ObjectId,
    token: string,
  ) => Promise<void>;
  getDeletingSchedules: (limit: number) => Promise<ISchedule[]>;
  markEraseAttempted: (ids: string[]) => Promise<void>;
  getScheduleByClientRequestId: (
    userId: string | Types.ObjectId,
    clientRequestId: string,
  ) => Promise<ISchedule | null>;
  getDeletingScheduleIds: (userId: string | Types.ObjectId, limit: number) => Promise<string[]>;
  getUnarmedSchedules: (limit: number) => Promise<ISchedule[]>;
  armSchedule: (
    id: string,
    nextRunAt: Date,
    expectedConfigRevision?: number,
    onlyUnclaimed?: boolean,
  ) => Promise<boolean>;
  eraseScheduleIfDrained: (id: string) => Promise<boolean>;
  deleteSchedulesByUser: (userId: string | Types.ObjectId) => Promise<void>;
  getUnbookkeptRuns: (olderThan: Date, limit: number) => Promise<IScheduleRun[]>;
  finalizeBookkeeping: (params: FinalizeRunParams) => Promise<void>;
  recordRunOutcome: (params: RecordRunOutcomeParams) => Promise<void>;
  recordPrivateFixedOutcome: (
    params: RecordRunOutcomeParams & { fixedTerminal: FixedSchedulePrivateDrain },
  ) => Promise<boolean>;
  recordFixedExpiryOutcome: (
    params: RecordRunOutcomeParams & { fixedTerminal: FixedScheduleDrain },
  ) => Promise<boolean>;
  recordSkippedRun: (
    data: Partial<IScheduleRun> & {
      scheduleId: string;
      scheduledFor: Date;
      status: Extract<ScheduleRunStatus, 'skipped_overlap' | 'skipped_balance' | 'skipped_mcp'>;
    },
    balanceSkipDisableThreshold?: number,
  ) => Promise<void>;
  getRunsForReconciliation: (olderThan: Date, limit: number) => Promise<IScheduleRun[]>;
  markRunsReconciled: (runs: Array<Pick<IScheduleRun, '_id'>>) => Promise<void>;
};

export function createScheduleMethods(mongoose: typeof import('mongoose')): ScheduleMethods {
  const Schedule = () => mongoose.models.Schedule as Model<IScheduleDocument>;
  const ScheduleRun = () => mongoose.models.ScheduleRun as Model<IScheduleRunDocument>;
  const runs = createTriggerRuns(mongoose);
  const fixed = createFixedScheduleHold(mongoose);
  const fixedRun = (ref: ScheduleHoldRef) => ({
    scheduleId: ref.scheduleId,
    scheduledFor: ref.scheduledFor,
    user: ref.userId,
    tenantId: ref.tenantId ?? null,
    fixedScheduleTarget: ref.conversationId,
  });

  // Keep the explicit tenant predicate even when the tenant plugin injects its own.
  const fixedDelivery = (ref: FixedDelivery) => {
    const { fixedScheduleTarget: _target, ...identity } = fixedRun(ref);
    return { $and: [{ ...identity, deliveryKey: ref.deliveryKey }], kind: null };
  };
  const admissionWrite = { timestamps: false, writeConcern: { w: 'majority' as const, j: true } };
  const withoutFixedHold = (ref: FixedDelivery) => ({
    $set: {
      fixedScheduleAdmission: 'never_started',
      fixedScheduleCancelledTarget: ref.conversationId,
    },
    $unset: { fixedScheduleTarget: 1 },
  });

  async function admitFixedScheduleRun(ref: FixedAdmission): Promise<boolean> {
    if (getTenantId() === SYSTEM_TENANT_ID || ref.tenantId !== getTenantId() || !ref.agentId)
      return false;
    const schedule = await Schedule()
      .findOne({
        $and: [{ tenantId: ref.tenantId ?? null }],
        id: ref.scheduleId,
        user: ref.userId,
        agent_id: ref.agentId,
        target: 'fixed',
        targetConversationId: ref.conversationId,
        configRevision: ref.configRevision ?? null,
        deleting: { $ne: true },
        erased: { $ne: true },
        deletionSuspension: null,
      })
      .select('chatProjectId')
      .read('primary')
      .lean<Pick<ISchedule, 'chatProjectId'>>();
    if (!schedule) return false;
    const match = {
      ...fixedDelivery(ref),
      fixedScheduleTarget: ref.conversationId,
      conversationId: ref.conversationId,
      configRevision: ref.configRevision ?? null,
      status: 'started' as const,
    };
    const claimed = await ScheduleRun().updateOne(
      { ...match, fixedScheduleAdmission: 'pending', abortRequestedAt: null },
      { $set: { fixedScheduleAdmission: 'acquiring' } },
      admissionWrite,
    );
    if (!claimed.acknowledged || claimed.modifiedCount !== 1) return false;

    // Only the acknowledged claimant sends the parent CAS, once. A thrown write can
    // leave the hold installed, but never authorizes a creator or another acquisition.
    const acquired = await fixed.acquire(
      { user: ref.userId, conversationId: ref.conversationId },
      fixedOccurrenceToken(ref),
      { agentId: ref.agentId, chatProjectId: schedule.chatProjectId },
    );
    if (!acquired) {
      await ScheduleRun().updateOne(
        { ...match, fixedScheduleAdmission: 'acquiring' },
        withoutFixedHold(ref),
        admissionWrite,
      );
      return false;
    }

    const admitted = await ScheduleRun().updateOne(
      { ...match, fixedScheduleAdmission: 'acquiring', abortRequestedAt: null },
      {
        $set: {
          fixedScheduleAdmission: 'admitted',
          ...(ref.creator && { fixedScheduleCreator: ref.creator }),
        },
      },
      admissionWrite,
    );
    return admitted.acknowledged && admitted.modifiedCount === 1;
  }

  const declinedHold = (ref: FixedDelivery) => ({
    ...fixedDelivery(ref),
    status: 'interrupted' as const,
    jobCreatedAt: null,
    fixedScheduleAdmission: 'never_started' as const,
    fixedScheduleTarget: ref.conversationId,
    fixedScheduleCancelledTarget: ref.conversationId,
  });

  async function releaseDeclinedScheduleHold(ref: FixedDelivery): Promise<void> {
    const tenant = getTenantId();
    if (
      ref.tenantId === SYSTEM_TENANT_ID ||
      (tenant !== SYSTEM_TENANT_ID && tenant !== ref.tenantId)
    )
      return;
    const match = declinedHold(ref);
    // This is a positive Mongo receipt; a missing job never permits release.
    if (!(await ScheduleRun().exists(match).read('primary').readConcern('majority'))) return;
    const parent = { user: ref.userId, conversationId: ref.conversationId };
    const token = fixedOccurrenceToken(ref);
    const cleared = await tenantStorage.run(
      { userId: ref.userId, tenantId: ref.tenantId },
      async () => {
        await fixed.release(parent, token);
        return !(await fixed.held(parent, token));
      },
    );
    if (!cleared) return;
    await ScheduleRun().updateOne(
      match,
      { $unset: { fixedScheduleTarget: 1 }, $set: { settledAt: new Date() } },
      admissionWrite,
    );
  }

  async function declineFixedScheduleRun(
    ref: FixedDecline,
    token: string,
    anchor?: string,
  ): Promise<boolean> {
    const tenant = getTenantId();
    if (
      tenant === SYSTEM_TENANT_ID ||
      tenant !== ref.tenantId ||
      !ref.creator ||
      token !== fixedOccurrenceToken(ref)
    )
      return false;
    const declined = await ScheduleRun().updateOne(
      {
        ...fixedDelivery(ref),
        status: 'started',
        conversationId: ref.conversationId,
        fixedScheduleTarget: ref.conversationId,
        fixedScheduleAdmission: 'admitted',
        fixedScheduleCreator: ref.creator,
        ...(anchor == null
          ? { fixedJob: null }
          : {
              'fixedJob.streamId': fixedStream(ref),
              'fixedJob.anchorMessageId': anchor,
              'fixedJob.createdAt': null,
              'fixedJob.checkpointNamespace': null,
            }),
        jobCreatedAt: null,
      },
      {
        $set: {
          status: 'interrupted',
          bookkept: false,
          fixedScheduleAdmission: 'never_started',
          fixedScheduleCancelledTarget: ref.conversationId,
          error: 'The conversation changed before the scheduled run could start',
        },
        $unset: { capacitySlot: 1, conversationId: 1, fixedScheduleCreator: 1, fixedJob: 1 },
      },
      admissionWrite,
    );
    if (!declined.acknowledged || declined.modifiedCount !== 1) return false;
    await releaseDeclinedScheduleHold(ref);
    return true;
  }

  async function cancelFixedScheduleRun(ref: FixedDelivery): Promise<boolean> {
    const tenant = getTenantId();
    if (
      ref.tenantId === SYSTEM_TENANT_ID ||
      (tenant !== SYSTEM_TENANT_ID && tenant !== ref.tenantId)
    )
      return false;
    const scope = fixedDelivery(ref);
    const target = { ...scope, fixedScheduleTarget: ref.conversationId };
    const started = { ...target, status: 'started' as const, jobCreatedAt: null };
    const pending = await ScheduleRun().updateOne(
      { ...started, fixedScheduleAdmission: 'pending' },
      withoutFixedHold(ref),
      admissionWrite,
    );
    if (!pending.acknowledged) return false;
    if (pending.modifiedCount === 1) return true;

    const cancelled: QueryFilter<IScheduleRun> = {
      ...scope,
      status: 'started',
      fixedScheduleAdmission: 'never_started',
      jobCreatedAt: null,
    };
    const decision = await ScheduleRun()
      .findOne({
        ...scope,
        $or: [
          {
            $or: [{ status: 'started' }, { fixedScheduleTarget: null }],
            fixedScheduleCancelledTarget: ref.conversationId,
            fixedScheduleAdmission: 'never_started',
            jobCreatedAt: null,
          },
          {
            status: 'started',
            fixedScheduleTarget: ref.conversationId,
            fixedScheduleAdmission: 'never_started',
            jobCreatedAt: null,
          },
          {
            fixedScheduleTarget: ref.conversationId,
            fixedScheduleAdmission: 'acquiring',
            status: 'started',
            jobCreatedAt: null,
          },
        ],
      })
      .select('+fixedScheduleAdmission +fixedScheduleTarget +fixedScheduleCancelledTarget')
      .read('primary')
      .readConcern('majority')
      .lean<
        Pick<
          IScheduleRun,
          'fixedScheduleAdmission' | 'fixedScheduleTarget' | 'fixedScheduleCancelledTarget'
        >
      >();
    if (!decision) return false;
    if (decision.fixedScheduleAdmission === 'never_started') {
      if (decision.fixedScheduleTarget == null) return true;
      // Older pending cancellations kept the target but never acquired a hold.
      if (decision.fixedScheduleCancelledTarget == null) return true;
      if (decision.fixedScheduleTarget !== ref.conversationId) return false;
    }

    const parent = { user: ref.userId, conversationId: ref.conversationId };
    const token = fixedOccurrenceToken(ref);
    const inPartition = <T>(run: () => Promise<T>) =>
      tenantStorage.run({ userId: ref.userId, tenantId: ref.tenantId }, run);
    if (decision.fixedScheduleAdmission === 'acquiring') {
      // An exact majority-visible hold proves the one authorized parent CAS ran.
      // Absence says nothing about a delayed writer. Admission and recovery contend
      // on the same reservation; only the winner can proceed.
      if (!(await inPartition(() => fixed.held(parent, token)))) return false;
      const recovered = await ScheduleRun().updateOne(
        { ...started, fixedScheduleAdmission: 'acquiring' },
        {
          $set: {
            fixedScheduleAdmission: 'never_started',
            fixedScheduleCancelledTarget: ref.conversationId,
          },
        },
        admissionWrite,
      );
      if (!recovered.acknowledged || recovered.modifiedCount !== 1) return false;
    }

    // Keep the target until release is acknowledged. A crash at either write
    // replays only this token, never the hold of a successor.
    const cleared = await inPartition(async () => {
      await fixed.release(parent, token);
      // A no-op can race a peer's uncommitted release. Do not retire the receipt
      // until the exact token is absent from the majority snapshot.
      return !(await fixed.held(parent, token));
    });
    if (!cleared) return false;
    const released = await ScheduleRun().updateOne(
      {
        ...cancelled,
        fixedScheduleCancelledTarget: ref.conversationId,
        fixedScheduleTarget: ref.conversationId,
      },
      { $unset: { fixedScheduleTarget: 1 } },
      admissionWrite,
    );
    return released.acknowledged && released.modifiedCount === 1;
  }

  const registeredJob = (ref: FixedDelivery) => ({
    ...fixedDelivery(ref),
    fixedScheduleTarget: ref.conversationId,
    fixedScheduleAdmission: 'admitted' as const,
  });
  const fixedStream = (ref: ScheduleHoldRef) => `fixed-schedule:${fixedOccurrenceToken(ref)}`;

  type AnchorScope = Parameters<ScheduleMethods['getFixedScheduleAnchor']>[0];

  function fixedAnchor(scope: AnchorScope): QueryFilter<IMessage> {
    return {
      user: scope.userId,
      tenantId: scope.tenantId ?? null,
      conversationId: scope.conversationId,
      isCreatedByUser: false,
      expiredAt: null,
      isTemporary: { $ne: true },
      unfinished: { $ne: true },
      error: { $ne: true },
      checkpointReservation: null,
    };
  }

  async function getFixedScheduleAnchor(scope: AnchorScope): Promise<string | null> {
    if (
      !scope.userId ||
      !scope.conversationId ||
      getTenantId() === SYSTEM_TENANT_ID ||
      scope.tenantId !== getTenantId()
    )
      return null;
    const Message = mongoose.models.Message as Model<IMessage>;
    const anchor = await Message.findOne({
      ...fixedAnchor(scope),
      messageId: { $type: 'string', $nin: ['', String(Constants.NO_PARENT)] },
    })
      .sort({ createdAt: -1, _id: -1 })
      .select('messageId -_id')
      .read('primary')
      .readConcern('majority')
      .lean<Pick<IMessage, 'messageId'>>();
    return anchor?.messageId ?? null;
  }

  async function claimFixedScheduleJob(
    ref: FixedDecline,
    anchorMessageId: string,
  ): Promise<string | null> {
    if (
      !ref.creator ||
      !anchorMessageId ||
      anchorMessageId === Constants.NO_PARENT ||
      !ref.deliveryKey ||
      getTenantId() === SYSTEM_TENANT_ID ||
      ref.tenantId !== getTenantId()
    )
      return null;
    const parent = { user: ref.userId, conversationId: ref.conversationId };
    if (!(await fixed.held(parent, fixedOccurrenceToken(ref)))) return null;
    const Message = mongoose.models.Message as Model<IMessage>;
    const anchor = await Message.exists({ ...fixedAnchor(ref), messageId: anchorMessageId })
      .read('primary')
      .readConcern('majority');
    if (!anchor) return null;
    const streamId = fixedStream(ref);
    if (streamId === ref.conversationId) return null;
    const result = await ScheduleRun().updateOne(
      {
        ...registeredJob(ref),
        status: 'started',
        abortRequestedAt: null,
        fixedScheduleCreator: ref.creator,
        fixedJob: null,
        jobCreatedAt: null,
      },
      { $set: { fixedJob: { streamId, anchorMessageId } } },
      admissionWrite,
    );
    return result.acknowledged && result.modifiedCount === 1 ? streamId : null;
  }

  async function bindFixedScheduleJob(ref: FixedDecline, job: FixedScheduleJob): Promise<boolean> {
    if (
      !ref.creator ||
      ref.tenantId !== getTenantId() ||
      !job.checkpointNamespace ||
      !Number.isSafeInteger(job.createdAt) ||
      job.createdAt <= 0 ||
      job.streamId !== fixedStream(ref)
    )
      return false;
    const jobCreatedAt = new Date(job.createdAt);
    const result = await ScheduleRun().updateOne(
      {
        ...registeredJob(ref),
        status: 'started',
        fixedScheduleCreator: ref.creator,
        'fixedJob.streamId': job.streamId,
        'fixedJob.anchorMessageId': job.anchorMessageId,
        $or: [
          { jobCreatedAt: null, 'fixedJob.createdAt': null, 'fixedJob.checkpointNamespace': null },
          {
            jobCreatedAt,
            'fixedJob.createdAt': job.createdAt,
            'fixedJob.checkpointNamespace': job.checkpointNamespace,
            'fixedJob.initialProviderExecutionId': job.initialProviderExecutionId ?? null,
          },
        ],
      },
      {
        $set: {
          'fixedJob.createdAt': job.createdAt,
          'fixedJob.checkpointNamespace': job.checkpointNamespace,
          ...(job.initialProviderExecutionId && {
            'fixedJob.initialProviderExecutionId': job.initialProviderExecutionId,
          }),
          jobCreatedAt,
        },
      },
      admissionWrite,
    );
    return result.acknowledged && result.matchedCount === 1;
  }

  async function findFixedScheduleOccurrence(
    id: string,
    scope: { userId: string; tenantId?: string },
    mode: 'pause' | 'stop',
  ) {
    const { userId, tenantId } = scope;
    if (
      !/^[a-f0-9]{24}$/.test(id) ||
      userId !== getUserId() ||
      tenantId === SYSTEM_TENANT_ID ||
      tenantId !== getTenantId()
    )
      return null;
    const row = await ScheduleRun()
      .findOne({
        _id: id,
        user: userId,
        $and: [{ tenantId: tenantId ?? null }],
        kind: null,
        status: mode === 'pause' ? 'requires_action' : { $in: ACTIVE_RUN_STATUSES },
        firedAt: { $ne: null },
        fixedScheduleAdmission: 'admitted',
        abortSource: null,
        abortRequestedAt: null,
      })
      .select('scheduleId scheduledFor conversationId deliveryKey +fixedScheduleTarget +fixedJob')
      .read('primary')
      .readConcern('majority')
      .lean<
        Pick<
          IScheduleRun,
          | 'scheduleId'
          | 'scheduledFor'
          | 'conversationId'
          | 'deliveryKey'
          | 'fixedScheduleTarget'
          | 'fixedJob'
        >
      >();
    const job = row?.fixedJob;
    if (
      !row?.conversationId ||
      row.conversationId !== row.fixedScheduleTarget ||
      !row.deliveryKey ||
      !job?.anchorMessageId ||
      !job.createdAt
    )
      return null;
    return {
      userId,
      tenantId,
      scheduleId: row.scheduleId,
      scheduledFor: row.scheduledFor,
      conversationId: row.conversationId,
      deliveryKey: row.deliveryKey,
      anchorMessageId: job.anchorMessageId,
      actionId: job.pausedActionId,
      createdAt: job.createdAt,
    };
  }

  async function findFixedSchedulePause(
    id: string,
    scope: { userId: string; tenantId?: string },
  ): ReturnType<ScheduleMethods['findFixedSchedulePause']> {
    const ref = await findFixedScheduleOccurrence(id, scope, 'pause');
    return ref?.actionId ? { ...ref, actionId: ref.actionId } : null;
  }

  async function getFixedScheduleJob(
    ref: FixedDelivery,
    mode?: 'drain',
  ): ReturnType<ScheduleMethods['getFixedScheduleJob']> {
    const row = await ScheduleRun()
      .findOne({
        ...fixedDelivery(ref),
        fixedScheduleAdmission: 'admitted',
        $or: [
          { fixedScheduleTarget: ref.conversationId },
          {
            fixedScheduleTarget: null,
            conversationId: ref.conversationId,
            fixedDrainExecution: { $ne: null },
            'fixedJob.initialProviderExecutionId': { $ne: null },
          },
        ],
      })
      .select(
        'status abortSource abortRequestedAt abortPersistedAt resumeClaimedAt +fixedJob +fixedPausedDrainExecution +fixedResumeAttempt +fixedDrainExecution',
      )
      .read('primary')
      .readConcern('majority')
      .lean<
        Pick<
          IScheduleRun,
          | 'fixedJob'
          | 'status'
          | 'fixedPausedDrainExecution'
          | 'fixedResumeAttempt'
          | 'fixedDrainExecution'
          | 'resumeClaimedAt'
          | 'abortSource'
          | 'abortRequestedAt'
          | 'abortPersistedAt'
        >
      >();
    const job = row?.fixedJob;
    if (
      !row ||
      !job?.streamId ||
      !job.anchorMessageId ||
      !job.createdAt ||
      !job.checkpointNamespace
    )
      return null;
    let drainProviderExecutionId = row.fixedDrainExecution;
    if (row.status === 'started') {
      drainProviderExecutionId =
        row.resumeClaimedAt != null ? row.fixedResumeAttempt : job.initialProviderExecutionId;
    } else if (row.status === 'requires_action') {
      drainProviderExecutionId = row.fixedPausedDrainExecution;
    }
    if (
      mode === 'drain' &&
      (!drainProviderExecutionId || (row.abortSource === 'stop' && !row.abortPersistedAt))
    )
      return null;
    return {
      ...(mode === 'drain' && { drainProviderExecutionId }),
      streamId: job.streamId,
      anchorMessageId: job.anchorMessageId,
      createdAt: job.createdAt,
      checkpointNamespace: job.checkpointNamespace,
      ...(job.initialProviderExecutionId && {
        initialProviderExecutionId: job.initialProviderExecutionId,
      }),
      ...(row.status === 'requires_action' &&
        ((row.abortSource == null && row.abortRequestedAt == null) ||
          (mode === 'drain' && row.abortSource === 'deletion')) &&
        job.pausedActionId &&
        row.fixedPausedDrainExecution && {
          pausedActionId: job.pausedActionId,
          pausedProviderExecutionId: row.fixedPausedDrainExecution,
        }),
    };
  }

  async function bindFixedScheduleGeneration(ref: FixedScheduleGeneration): Promise<boolean> {
    const jobCreatedAt = new Date(ref.createdAt);
    const result = await ScheduleRun().updateOne(
      {
        $and: [fixedRun(ref)],
        fixedScheduleAdmission: 'admitted',
        fixedJob: null,
        status: 'started',
        $or: [{ jobCreatedAt: null }, { jobCreatedAt }],
      },
      { $set: { jobCreatedAt }, $unset: { fixedScheduleCreator: 1 } },
      admissionWrite,
    );
    return result.acknowledged && result.matchedCount === 1;
  }

  async function fenceFixedSchedulePauseForDeletion(ref: FixedSchedulePause): Promise<boolean> {
    if (!validPrivatePause(ref)) return false;
    const result = await ScheduleRun().updateOne(
      {
        $and: [fixedRun(ref)],
        ...privateJob(ref),
        kind: null,
        jobCreatedAt: new Date(ref.createdAt),
        fixedScheduleAdmission: 'admitted',
        fixedPausedDrainExecution: ref.providerExecutionId,
        'fixedJob.pausedActionId': ref.actionId,
        status: 'requires_action',
        resumeClaimedAt: null,
        fixedResumeAttempt: null,
        $or: [
          { abortSource: null, abortRequestedAt: null },
          { abortSource: 'deletion', fixedStopExecution: ref.providerExecutionId },
        ],
      },
      {
        $set: {
          abortSource: 'deletion',
          abortRequestedAt: new Date(),
          fixedStopExecution: ref.providerExecutionId,
        },
      },
      admissionWrite,
    );
    return result.acknowledged && result.matchedCount === 1;
  }

  async function beginFixedScheduleStop(
    ref: FixedScheduleGeneration | FixedScheduleStopTarget,
  ): Promise<string | false> {
    const exact = 'streamId' in ref ? ref : undefined;
    if (exact && !validPrivateDrain(exact)) return false;
    const attempt = randomUUID();
    const result = await ScheduleRun().updateOne(
      {
        $and: [fixedRun(ref)],
        jobCreatedAt: new Date(ref.createdAt),
        fixedScheduleAdmission: 'admitted',
        ...(exact
          ? {
              ...privateJob(exact),
              ...(exact.actionId
                ? {
                    status: 'requires_action',
                    'fixedJob.pausedActionId': exact.actionId,
                    fixedPausedDrainExecution: exact.providerExecutionId,
                    resumeClaimedAt: null,
                    fixedResumeAttempt: null,
                  }
                : {
                    status: 'started',
                    $or: [
                      {
                        resumeClaimedAt: null,
                        fixedResumeAttempt: null,
                        'fixedJob.initialProviderExecutionId': exact.providerExecutionId,
                      },
                      {
                        resumeClaimedAt: { $ne: null },
                        fixedResumeAttempt: exact.providerExecutionId,
                      },
                    ],
                  }),
            }
          : { status: { $in: ACTIVE_RUN_STATUSES } }),
        // Never overwrite an unresolved writer. Age alone cannot fence its writes.
        abortSource: null,
        abortRequestedAt: null,
      },
      {
        $set: { abortRequestedAt: new Date(), abortSource: 'stop', fixedStopAttempt: attempt },
        $unset: { abortPersistedAt: 1, fixedStopAcknowledged: 1, fixedStopExecution: 1 },
      },
      admissionWrite,
    );
    return result.acknowledged && result.modifiedCount === 1 ? attempt : false;
  }

  const fixedStop = (ref: FixedScheduleStop) => ({
    $and: [fixedRun(ref)],
    jobCreatedAt: new Date(ref.createdAt),
    fixedScheduleAdmission: 'admitted' as const,
    abortSource: 'stop' as const,
    fixedStopAttempt: ref.attempt,
  });

  async function releaseFixedScheduleStop(
    ref: FixedScheduleStopTarget & { attempt: string },
  ): Promise<void> {
    if (!validPrivateDrain(ref)) return;
    await ScheduleRun().updateOne(
      { ...fixedStop(ref), ...privateJob(ref), fixedStopExecution: null },
      { $unset: { abortRequestedAt: 1, abortSource: 1, fixedStopAttempt: 1 } },
      admissionWrite,
    );
  }

  async function bindFixedScheduleStop(ref: FixedScheduleStop): Promise<boolean> {
    if (!validDrain(ref)) return false;
    const provider = ref.providerExecutionId;
    const result = await ScheduleRun().updateOne(
      { ...fixedStop(ref), $or: [{ fixedStopExecution: null }, { fixedStopExecution: provider }] },
      { $set: { fixedStopExecution: provider } },
      admissionWrite,
    );
    return result.acknowledged && result.matchedCount === 1;
  }

  async function acknowledgeFixedScheduleStop(ref: FixedScheduleStop): Promise<boolean> {
    if (!validDrain(ref)) return false;
    const result = await ScheduleRun().updateOne(
      { ...fixedStop(ref), fixedStopExecution: ref.providerExecutionId },
      { $set: { abortPersistedAt: new Date(), fixedStopAcknowledged: ref.attempt } },
      admissionWrite,
    );
    return result.acknowledged && result.matchedCount === 1;
  }

  /** Caller has the exact private job's normal abort FINAL and provider drain receipt. */
  async function recoverFixedScheduleStop(ref: FixedSchedulePrivateDrain): Promise<void> {
    if (!validPrivateDrain(ref)) return;
    const filter = {
      $and: [fixedRun(ref)],
      ...privateJob(ref),
      jobCreatedAt: new Date(ref.createdAt),
      fixedScheduleAdmission: 'admitted' as const,
      abortSource: 'stop' as const,
      abortPersistedAt: null,
      fixedStopExecution: ref.providerExecutionId,
    };
    const row = await ScheduleRun()
      .findOne(filter)
      .select('fixedStopAttempt')
      .read('primary')
      .readConcern('majority')
      .lean<Pick<IScheduleRun, 'fixedStopAttempt'>>();
    const attempt = row?.fixedStopAttempt;
    if (!attempt) return;
    await ScheduleRun().updateOne(
      { ...filter, fixedStopAttempt: attempt },
      { $set: { abortPersistedAt: new Date(), fixedStopAcknowledged: attempt } },
      admissionWrite,
    );
  }

  async function recordFixedScheduleDrain(
    ref: FixedScheduleDrain,
    phase?: 'paused',
  ): Promise<boolean> {
    if (!validDrain(ref)) return false;
    const provider = ref.providerExecutionId;
    const result = await ScheduleRun().updateOne(
      {
        jobCreatedAt: new Date(ref.createdAt),
        fixedScheduleAdmission: 'admitted',
        fixedJob: null,
        $and: [fixedRun(ref)],
        ...(phase === 'paused'
          ? { fixedDrainExecution: null }
          : { $or: [{ fixedDrainExecution: null }, { fixedDrainExecution: provider }] }),
      },
      phase === 'paused'
        ? { $set: { fixedPausedDrainExecution: provider } }
        : { $set: { fixedDrainExecution: provider }, $unset: { fixedPausedDrainExecution: 1 } },
      admissionWrite,
    );
    return result.acknowledged && result.matchedCount === 1;
  }

  /** Project a private pause without releasing its conversation hold. */
  async function recordFixedSchedulePause(ref: FixedSchedulePause): Promise<boolean> {
    if (!validPrivatePause(ref)) return false;
    const paused = await runs.pause(occurrence(ref.scheduleId, ref.scheduledFor), { fixed: ref });
    if (!paused) return false;
    await projectLastRun(
      ref.scheduleId,
      { status: 'requires_action', conversationId: ref.conversationId, firedAt: paused.firedAt },
      ref.scheduledFor,
      {
        user: ref.userId,
        tenantId: ref.tenantId ?? null,
        ...(paused.revision != null && { configRevision: paused.revision }),
      },
    );
    return true;
  }

  function validPrivatePause(ref: FixedSchedulePause): boolean {
    return !!ref.actionId && validPrivateDrain(ref);
  }

  function validPrivateDrain(ref: FixedSchedulePrivateDrain): boolean {
    return (
      validDrain(ref) &&
      !!ref.checkpointNamespace &&
      Number.isFinite(ref.scheduledFor.getTime()) &&
      ref.streamId !== ref.conversationId &&
      ref.streamId === fixedStream(ref) &&
      ref.tenantId !== SYSTEM_TENANT_ID &&
      ref.tenantId === getTenantId() &&
      ref.userId === getUserId()
    );
  }

  function validPrivateResume(ref: FixedScheduleResume): boolean {
    return (
      validPrivatePause(ref) &&
      typeof ref.attempt === 'string' &&
      ref.attempt.length > 0 &&
      ref.attempt.length <= 128 &&
      ref.attempt !== ref.providerExecutionId
    );
  }

  function validDrain(ref: FixedScheduleDrain): boolean {
    return (
      Number.isSafeInteger(ref.createdAt) &&
      ref.createdAt > 0 &&
      typeof ref.providerExecutionId === 'string' &&
      ref.providerExecutionId.length > 0 &&
      ref.providerExecutionId.length <= 128
    );
  }

  async function getScheduleHoldsForRelease(
    olderThan: Date,
    limit: number,
  ): Promise<IScheduleRun[]> {
    return ScheduleRun()
      .find({
        fixedScheduleTarget: { $exists: true },
        $or: [
          { bookkept: true },
          { status: 'interrupted', fixedScheduleAdmission: 'never_started' },
        ],
        firedAt: { $lt: olderThan },
      })
      .select('+fixedScheduleTarget +fixedDrainExecution +fixedScheduleAdmission +fixedJob')
      .sort({ reconciledAt: 1, firedAt: 1 })
      .limit(limit)
      .read('primary')
      .lean<IScheduleRun[]>();
  }

  function privateJob(ref: FixedSchedulePrivateDrain) {
    return {
      'fixedJob.streamId': ref.streamId,
      'fixedJob.createdAt': ref.createdAt,
      'fixedJob.checkpointNamespace': ref.checkpointNamespace,
    };
  }

  async function releaseSettledScheduleHold(
    ref: FixedScheduleDrain | FixedSchedulePrivateDrain,
    token: string,
    liveProof?: true,
  ): Promise<boolean> {
    if (!validDrain(ref) || token !== fixedOccurrenceToken(ref)) return false;
    const privateDrain = 'streamId' in ref ? ref : undefined;
    if (privateDrain && (liveProof || !validPrivateDrain(privateDrain))) return false;
    const { fixedScheduleTarget, ...scope } = fixedRun(ref);
    const proof = {
      ...(privateDrain ? privateJob(privateDrain) : { fixedJob: null }),
      ...scope,
      jobCreatedAt: new Date(ref.createdAt),
      fixedScheduleAdmission: 'admitted' as const,
      ...(liveProof
        ? { $or: [{ fixedDrainExecution: null }, { fixedDrainExecution: ref.providerExecutionId }] }
        : { fixedDrainExecution: ref.providerExecutionId }),
      bookkept: true,
      status: { $in: TERMINAL_CARD_STATUSES },
    };
    const settled = await ScheduleRun()
      .findOne(proof)
      .select(
        '_id fixedScheduleTarget abortRequestedAt abortSource fixedStopAttempt fixedStopAcknowledged fixedStopExecution',
      )
      .read('primary')
      .readConcern('majority')
      .lean<
        Pick<
          IScheduleRun,
          | '_id'
          | 'fixedScheduleTarget'
          | 'abortRequestedAt'
          | 'abortSource'
          | 'fixedStopAttempt'
          | 'fixedStopExecution'
          | 'fixedStopAcknowledged'
        >
      >();
    if (!settled) return false;
    if (
      (settled.abortRequestedAt != null || settled.abortSource != null) &&
      !(
        settled.fixedStopExecution === ref.providerExecutionId &&
        ((privateDrain && settled.abortSource === 'deletion' && !settled.fixedStopAttempt) ||
          (settled.abortSource === 'stop' &&
            settled.fixedStopAttempt &&
            settled.fixedStopAcknowledged === settled.fixedStopAttempt))
      )
    )
      return false;
    if (settled.fixedScheduleTarget == null) return true;
    if (settled.fixedScheduleTarget !== fixedScheduleTarget) return false;
    // Cross-tenant recovery uses the run's immutable partition, not the current user record.
    await tenantStorage.run({ tenantId: ref.tenantId, userId: ref.userId }, () =>
      fixed.release({ user: ref.userId, conversationId: ref.conversationId }, token),
    );
    await ScheduleRun().updateOne(
      { ...proof, _id: settled._id, fixedScheduleTarget },
      { $unset: { fixedScheduleTarget: 1 }, $set: { settledAt: new Date() } },
      { timestamps: false },
    );
    return true;
  }

  /** One occurrence of a schedule, as the run it started is found by. */
  const occurrence = (scheduleId: string, scheduledFor: string | Date): ScheduleRunRef => ({
    subject: { kind: 'schedule', id: scheduleId },
    delivery: { event: { occurredAt: new Date(scheduledFor).getTime() } },
  });

  /**
   * Explicitly builds the Schedule/ScheduleRun indexes. Required because
   * `MONGO_AUTO_INDEX=false` disables Mongoose's automatic index creation —
   * without this the unique idempotency index and the TTL retention index would
   * never exist. Called once before the engine starts. It leaves the run indexes earlier
   * releases declared: a replica still on one reads its overlaps by them, and nothing needs
   * them gone until an event subscription writes a run (see `createTriggerRuns`).
   */
  async function ensureScheduleIndexes(): Promise<void> {
    await createIndexesWithRetry(Schedule());
    await createIndexesWithRetry(ScheduleRun());
  }

  /** A schedule runs for as long as it lives, so the files it attaches are held as a permanent chat's are. */
  const hold = async (user: unknown, ids: unknown): Promise<void> => {
    if (user == null || !Array.isArray(ids)) return;
    await holdFiles(mongoose, ids as string[], holdScope(String(user)), {});
  };

  async function validateTarget(data: Partial<ISchedule>): Promise<void> {
    if (data.target !== 'fixed') {
      if (data.targetConversationId != null) throw new FixedScheduleConflict();
      return;
    }
    if (
      !data.user ||
      !data.targetConversationId ||
      !data.agent_id ||
      (data.tenantId != null && data.tenantId !== getTenantId()) ||
      !(await fixed.available({
        user: String(data.user),
        conversationId: data.targetConversationId,
        agentId: data.agent_id,
        chatProjectId: data.chatProjectId,
      }))
    )
      throw new FixedScheduleConflict();
  }

  async function createSchedule(data: Partial<ISchedule>): Promise<ISchedule> {
    await validateTarget(data);
    await hold(data.user, data.file_ids);
    const doc = await Schedule().create(data);
    return doc.toObject();
  }

  /**
   * Creates a schedule in the lowest free per-user slot, enforcing maxPerUser
   * ATOMICALLY: the {user, slot} partial unique index is the sole arbiter, so
   * concurrent creates that pick the same slot collide (duplicate key) and one
   * retries the next free slot — no read-then-count window, no drift. Returns
   * 'limit' when all slots in [0, maxPerUser) are held by the user's live schedules.
   *
   * With `maxPerChat`, the unfinished schedules made from the same chat (`origin`) are held to
   * that number in the same way, and 'chat_limit' says that they fill it.
   */
  async function createScheduleWithSlot(
    data: Partial<ISchedule>,
    maxPerUser: number,
    maxPerChat?: number,
  ): Promise<ISchedule | 'limit' | 'chat_limit'> {
    await validateTarget(data);
    const { user: userId, origin } = data;
    const chat =
      origin != null && maxPerChat != null
        ? { conversationId: origin.conversationId, max: maxPerChat }
        : undefined;
    let held = false;
    const create = async (slot: number, place?: number): Promise<ISchedule> => {
      if (!held) {
        await hold(userId, data.file_ids);
        held = true;
      }
      try {
        const doc = await Schedule().create({
          ...data,
          slot,
          ...(origin != null && place != null && { origin: { ...origin, place } }),
          deleting: false,
        });
        return doc.toObject();
      } catch (error) {
        // A RETRY of a create whose first attempt already committed. Hand back the
        // original row so the caller re-arms and reports that one, instead of minting a
        // second recurring schedule for a single user intent.
        if (isClientRequestConflict(error) && data.clientRequestId) {
          const existing = await Schedule()
            .findOne({ user: userId, clientRequestId: data.clientRequestId })
            .lean<ISchedule>();
          if (existing != null) {
            return existing;
          }
        }
        throw error;
      }
    };
    return withSlot(userId, maxPerUser, create, chat);
  }

  /** Runs a write with the lowest free slot of its owner (and place in its chat), and again
   *  with the next one when another write took it first. */
  async function withSlot<T>(
    userId: ISchedule['user'] | string | undefined,
    maxPerUser: number,
    write: (slot: number, place?: number) => Promise<T>,
    chat?: { conversationId: string; max: number },
  ): Promise<T | 'limit' | 'chat_limit'> {
    // Bound the retries: each collision advances to a distinct slot or place, so a
    // caller can lose at most (slots and places occupied) races before it either
    // wins a free one or finds every one taken.
    for (let attempt = 0; attempt <= maxPerUser + (chat?.max ?? 0); attempt++) {
      const used = await Schedule()
        .find({ user: userId, deleting: { $ne: true }, finishedAt: { $exists: false } })
        .select('slot origin')
        .lean<Array<Pick<ISchedule, 'slot' | 'origin'>>>();
      // Every live row consumes capacity, including legacy/internal rows created
      // before the slot allocator existed. Slots remain the atomic collision key.
      const slot = freePlace(
        used.map((row) => row.slot),
        maxPerUser,
      );
      if (slot == null) return 'limit';
      const inChat = used.filter(
        ({ origin }) => chat != null && origin?.conversationId === chat.conversationId,
      );
      const place = chat
        ? freePlace(
            inChat.map(({ origin }) => origin?.place),
            chat.max,
          )
        : undefined;
      if (place === null) return 'chat_limit';
      try {
        return await write(slot, place);
      } catch (error) {
        if (!isSlotConflict(error)) throw error;
      }
    }
    return 'limit';
  }

  /**
   * Owner edit. Rotates `claimToken` on every update so an in-flight engine claim
   * (which captured the prior token) is fenced off: its disable/advance/release
   * writes and its pre-dispatch revalidation no-op, and it cannot fire an edited
   * or re-enabled schedule. Delete removes the row, so those writes no-op too.
   */
  async function updateScheduleById(
    id: string,
    userId: string | Types.ObjectId,
    update: Partial<ISchedule>,
    unset?: Record<string, 1>,
    /** Optional edit-generation fence, so two overlapping owner edits cannot each
     *  persist state derived from a row the other has already replaced. */
    options?: UpdateScheduleOptions,
  ): Promise<ISchedule | null> {
    if (
      'targetConversationId' in update ||
      (update.target != null && update.target !== 'new') ||
      'targetConversationId' in (unset ?? {}) ||
      'target' in (unset ?? {})
    )
      throw new FixedScheduleConflict();
    const preserveConsent = options?.preserveMCPConsentRevision != null;
    // A grant written with an edit replaces the stored one whole. Consent writes do not move
    // the edit generation, so without naming what it replaces the edit would undo a
    // revocation, or drop a pin or mark, made since the new grant was decided.
    if (update.mcpConsent != null && options?.replacesMCPConsent === undefined)
      throw new Error('A grant written with an edit must name the grant it replaces');
    if (
      preserveConsent &&
      (options?.expectedConfigRevision == null ||
        Object.keys(update).some(
          (key) =>
            !['enabled', 'nextRunAt', 'failureCount', 'balanceSkipCount', 'chatProjectId'].includes(
              key,
            ),
        ) ||
        Object.keys(unset ?? {}).some((key) => key !== 'disabledReason'))
    )
      throw new Error('Consent continuity is limited to activation state');
    await hold(userId, update.file_ids);
    const filter: QueryFilter<ISchedule> = {
      id,
      user: userId,
      deleting: { $ne: true },
      ...(update.target === 'new' && { target: { $ne: 'fixed' } }),
      ...(update.target !== 'new' &&
        update.agent_id != null && {
          $nor: [{ target: 'fixed', agent_id: { $ne: update.agent_id } }],
        }),
      ...(preserveConsent && {
        'mcpConsent.version': { $in: [1, 2] },
        'mcpConsent.revision': options!.preserveMCPConsentRevision,
        'mcpConsent.scheduleRevision': options!.expectedConfigRevision,
      }),
      ...(preserveConsent &&
        update.chatProjectId != null && { chatProjectId: update.chatProjectId }),
      ...(options?.expectedConfigRevision !== undefined
        ? { configRevision: options.expectedConfigRevision }
        : {}),
      ...(options?.expectedFinishedAt !== undefined && {
        finishedAt: options.expectedFinishedAt ?? { $exists: false },
      }),
      ...(update.mcpConsent != null &&
        options?.replacesMCPConsent !== undefined &&
        unchangedRunGrant(options.replacesMCPConsent)),
    };
    const mutation = {
      $set: {
        ...update,
        claimToken: randomUUID(),
        ...(preserveConsent && {
          'mcpConsent.scheduleRevision': options!.expectedConfigRevision! + 1,
        }),
      },
      // The ONLY writer of configRevision: an owner edit moves the config
      // generation forward atomically with the claim-token rotation, so a run
      // that started under the old config can detect it and skip bookkeeping.
      // Worker/policy writes (claim, lease, advance, disable, bookkeeping) never
      // bump it, and deletion deliberately does not either — a draining run must
      // still be able to record its outcome before erasure.
      $inc: { configRevision: 1 },
    };
    // FIRST branch: if the card still shows a pause, drop that projection in the SAME
    // atomic write as the revision bump. A `requires_action` card present at edit time
    // was projected by a run that captured the pre-edit revision; its terminal outcome
    // is revision-fenced (projectLastRun), so once this bump lands it can never replace
    // the card — and a disabling edit means no future occurrence will either, leaving it
    // stuck on "Needs approval" for a dead action. The clear is fenced on the projection
    // STILL being that pause (not a stale handler pre-read), so a terminal outcome or a
    // newer occurrence that raced in fails this branch and is preserved by the second.
    // DocumentDB rules out a conditional pipeline `$unset`, so this is a classic-operator
    // CAS branch rather than one update.
    const clearPause = () =>
      Schedule()
        .findOneAndUpdate(
          { ...filter, 'lastRun.status': 'requires_action' },
          { ...mutation, $unset: { lastRun: 1, ...(unset ?? {}) } },
          { returnDocument: 'after' },
        )
        .lean<ISchedule>();
    const cleared = await clearPause();
    if (cleared != null) {
      return cleared;
    }
    // A run can project a pause without moving configRevision between these writes.
    // Preserve terminal history, then retry the guarded clear once on a miss.
    const edited = await Schedule()
      .findOneAndUpdate(
        { ...filter, 'lastRun.status': { $ne: 'requires_action' } },
        { ...mutation, ...(unset ? { $unset: unset } : {}) },
        { returnDocument: 'after' },
      )
      .lean<ISchedule>();
    return edited ?? clearPause();
  }

  async function updateScheduleWithSlot(
    id: string,
    userId: string | Types.ObjectId,
    update: Partial<ISchedule>,
    unset: Record<string, 1> | undefined,
    options: UpdateScheduleOptions,
    maxPerUser: number,
  ): Promise<ISchedule | 'limit' | null> {
    const revived = await withSlot(userId, maxPerUser, (slot) =>
      updateScheduleById(id, userId, { ...update, slot }, unset, options),
    );
    return revived === 'chat_limit' ? 'limit' : revived;
  }

  /**
   * Rolls back a fresh create whose arming write failed — but ONLY while the row is
   * still the unarmed, unedited revision this attempt inserted. An
   * ambiguously-committed arm, or a concurrent create-retry that armed the row and
   * already answered 201, leaves an ARMED row this rollback must not erase; a
   * concurrent PATCH that edited the row while leaving it unarmed (e.g. disabling
   * it) moved the revision, and deleting it would erase the owner's edit. 'kept'
   * tells the caller the row survived in some later state.
   *
   * The claim is a SOFT delete, never a hard one: an unarmed row is visible in the
   * owner's list and Run Now-able, so a live manual generation can already hold its
   * lease and an active run row — hard-deleting would erase a billed generation's
   * evidence out from under it. The erase runs only once drained (no active run, no
   * live lease); otherwise 'draining' hands the hidden row to the ordinary
   * erase-on-settle / sweep teardown.
   */
  async function deleteUnarmedSchedule(
    id: string,
    userId: string | Types.ObjectId,
    expectedConfigRevision?: number,
  ): Promise<'deleted' | 'draining' | 'kept' | 'missing'> {
    const claimed = await Schedule()
      .findOneAndUpdate(
        {
          id,
          user: userId,
          deleting: { $ne: true },
          nextRunAt: { $exists: false },
          ...(expectedConfigRevision != null ? { configRevision: expectedConfigRevision } : {}),
        },
        { $set: { enabled: false, deleting: true, claimToken: randomUUID() } },
        { returnDocument: 'after' },
      )
      .select('_id')
      .lean();
    if (claimed == null) {
      const still = await Schedule()
        .findOne({ id, user: userId })
        .select('deleting')
        .lean<Pick<ISchedule, 'deleting'>>();
      if (still == null) {
        return 'missing';
      }
      return still.deleting === true ? 'draining' : 'kept';
    }
    const erased = await eraseScheduleIfDrained(id);
    return erased ? 'deleted' : 'draining';
  }

  async function getScheduleById(
    id: string,
    userId?: string | Types.ObjectId,
  ): Promise<ISchedule | null> {
    const filter: Record<string, unknown> = { id, deleting: { $ne: true } };
    if (userId != null) {
      filter.user = userId;
    }
    return Schedule().findOne(filter).lean<ISchedule>();
  }

  async function getSchedulesByUser(userId: string | Types.ObjectId): Promise<ISchedule[]> {
    // Hide schedules pending erasure (soft-deleted, draining their active runs)
    // so a deleted schedule disappears immediately for the owner.
    return Schedule()
      .find({ user: userId, deleting: { $ne: true } })
      .sort({ updatedAt: -1 })
      .select('-leaseUntil -leaseBy -claimToken')
      .lean<ISchedule[]>();
  }

  async function countSchedulesByUser(userId: string | Types.ObjectId): Promise<number> {
    return Schedule().countDocuments({
      user: userId,
      deleting: { $ne: true },
      finishedAt: { $exists: false },
    });
  }

  const claimable = (
    now: Date,
    { notBefore, before }: Pick<ClaimDueScheduleParams, 'notBefore' | 'before'>,
  ): QueryFilter<ISchedule> => ({
    enabled: true,
    deleting: { $ne: true },
    nextRunAt: { $lte: now, ...(before && { $lt: before }) },
    // Also matches the schedules without one.
    recheckAt: { $not: { $gt: now } },
    ...(before && { 'cadence.at': { $exists: false } }),
    ...(notBefore && {
      $and: [{ $or: [{ nextRunAt: { $gte: notBefore } }, { 'cadence.at': { $exists: true } }] }],
    }),
    $or: [
      { leaseUntil: { $exists: false } },
      { leaseUntil: null },
      { leaseUntil: { $lt: new Date(now.getTime() - LEASE_SKEW_MARGIN_MS) } },
    ],
  });

  async function getDueSchedules(notBefore: Date, limit: number): Promise<DueSchedule[]> {
    return Schedule()
      .find(claimable(new Date(), { notBefore }))
      .sort({ nextRunAt: 1 })
      .select('-_id user nextRunAt')
      .limit(limit)
      .lean<DueSchedule[]>();
  }

  /**
   * Atomically claims one due schedule by taking a lease. The per-document CAS
   * is the sole multi-instance dispatch arbiter: exactly one caller wins each
   * due schedule regardless of replica count, with or without Redis. Stamps a
   * fresh `claimToken` the winner carries through every subsequent write.
   *
   * Due-ness and lease expiry compare against THIS worker's clock. DocumentDB
   * supports neither pipeline-form updates nor `$$NOW` (see
   * misc/documentdb/documentdb-compat.md), so the server-clock CAS is not
   * expressible portably; the CAS itself still arbitrates every race, and the
   * exposure is bounded by inter-replica clock skew (NTP-order) against a
   * 5-minute lease and per-minute cadence granularity. `{ $lte }` matches
   * neither missing nor null `nextRunAt`, so unarmed rows stay unclaimable;
   * a missing `leaseUntil` is claimable via the `$or`.
   */
  async function claimDueSchedule(params: ClaimDueScheduleParams): Promise<ISchedule | null> {
    const claimToken = randomUUID();
    const now = new Date();
    return Schedule()
      .findOneAndUpdate(
        { ...claimable(now, params), ...(params.user != null && { user: params.user }) },
        {
          $set: {
            leaseUntil: new Date(now.getTime() + params.leaseMs),
            leaseBy: params.instanceId,
            claimToken,
          },
        },
        { returnDocument: 'after', sort: { nextRunAt: 1 } },
      )
      .lean<ISchedule>();
  }

  /**
   * Takes the schedule's lease for a manual run-now, serializing concurrent
   * `POST /:id/run` requests (and blocking against an engine claim) so a
   * double-click can't start two runs. Owner-scoped. Returns the FRESH schedule row
   * (post-image, with the new claim token) so the caller fires the current snapshot
   * — an edit that committed after the route read the schedule but before this lease
   * is reflected here, not the stale pre-edit prompt/agent. Null if already leased.
   */
  async function acquireManualRunLease(
    id: string,
    userId: string | Types.ObjectId,
    leaseMs: number,
  ): Promise<ISchedule | null> {
    // Same worker-clock CAS shape as claimDueSchedule (DocumentDB rules out `$$NOW`
    // and pipeline updates); the CAS still serializes concurrent run-now clicks, and
    // clock skew only shifts WHEN an expired lease becomes re-acquirable.
    const claimToken = randomUUID();
    // A UNIQUE per-lease holder (not the constant 'manual'): the superseded-fire
    // cleanup releases by holder (leaseBy), so a stale run-now that stalled past its
    // lease must not match — and strip — the fresh lease a newer run-now acquired.
    // The claimToken already fences the lease, so reuse it as the holder discriminator.
    const leaseBy = `manual:${claimToken}`;
    const now = new Date();
    const takeoverCutoff = new Date(now.getTime() - LEASE_SKEW_MARGIN_MS);
    return Schedule()
      .findOneAndUpdate(
        {
          id,
          user: userId,
          deleting: { $ne: true },
          $or: [
            { leaseUntil: { $exists: false } },
            { leaseUntil: null },
            { leaseUntil: { $lt: takeoverCutoff } },
          ],
        },
        { $set: { leaseUntil: new Date(now.getTime() + leaseMs), leaseBy, claimToken } },
        { returnDocument: 'after' },
      )
      .lean<ISchedule>();
  }

  /**
   * Takes a short-lived schedule-document fence for a paused run's resume. The
   * approval and its ScheduleRun row live in different stores, so this claim is
   * carried through the approval CAS and atomically consumed immediately after it.
   * An owner edit rotates claimToken; a policy disable clears the lease/enabled bit.
   * Either therefore makes consumeResumeLease fail before provider execution starts.
   */
  async function acquireResumeLease(
    id: string,
    expectedConfigRevision: number | undefined,
    requireEnabled: boolean,
    leaseMs: number,
  ): Promise<ISchedule | null> {
    const claimToken = randomUUID();
    const leaseBy = `resume:${claimToken}`;
    const now = new Date();
    const takeoverCutoff = new Date(now.getTime() - LEASE_SKEW_MARGIN_MS);
    return Schedule()
      .findOneAndUpdate(
        {
          id,
          deleting: { $ne: true },
          deletionSuspension: null,
          ...(requireEnabled ? { enabled: true } : {}),
          ...(expectedConfigRevision !== undefined
            ? { configRevision: expectedConfigRevision }
            : {}),
          $or: [
            { leaseUntil: { $exists: false } },
            { leaseUntil: null },
            { leaseUntil: { $lt: takeoverCutoff } },
          ],
        },
        {
          $set: {
            leaseUntil: new Date(now.getTime() + leaseMs),
            leaseBy,
            claimToken,
          },
        },
        { returnDocument: 'after' },
      )
      .lean<ISchedule>();
  }

  /**
   * Atomically linearizes a scheduled resume against owner edits, deletion, policy
   * disable, lease expiry, and takeover, then releases the short-lived fence. A
   * successful match means the approval was consumed under the same live schedule
   * generation that acquired the fence; a miss must stop before provider execution.
   */
  async function consumeResumeLease(
    id: string,
    expectedClaimToken: string,
    expectedLeaseBy: string,
    requireEnabled: boolean,
    expectedConfigRevision?: number,
  ): Promise<boolean> {
    const result = await Schedule().updateOne(
      {
        id,
        claimToken: expectedClaimToken,
        leaseBy: expectedLeaseBy,
        deleting: { $ne: true },
        deletionSuspension: null,
        leaseUntil: { $gt: new Date() },
        ...(requireEnabled ? { enabled: true } : {}),
        ...(expectedConfigRevision !== undefined ? { configRevision: expectedConfigRevision } : {}),
      },
      { $unset: { leaseUntil: 1, leaseBy: 1 } },
    );
    return (result.matchedCount ?? 0) > 0;
  }

  /**
   * Releases a lease WITHOUT advancing nextRunAt (manual runs never reschedule).
   * Fenced on the claim token when provided so a stale worker cannot strip a lease
   * a different claimer now holds.
   */
  async function releaseLease(id: string, expectedClaimToken?: string): Promise<boolean> {
    const filter: Record<string, unknown> = { id };
    if (expectedClaimToken !== undefined) {
      filter.claimToken = expectedClaimToken;
    }
    const result = await Schedule().updateOne(filter, { $unset: { leaseUntil: 1, leaseBy: 1 } });
    return (result.matchedCount ?? 0) > 0;
  }

  /**
   * Leaves a claimed run due, not to be claimed again before `retryAt`. A manual run does not
   * wait for it. The time passes by itself, so nothing has to clear it. A server of v0.9.0 waits
   * as well, and one that `retryAt` keeps away for longer stays away.
   */
  async function deferSchedule(
    id: string,
    claimToken: string,
    retryAt: Date,
    { scheduledFor, until, servers }: Omit<ScheduleMCPWait, 'decision'>,
  ): Promise<boolean> {
    const result = await Schedule().updateOne(
      { id, claimToken, enabled: true, deleting: { $ne: true } },
      {
        $set: { recheckAt: retryAt, mcpWait: { scheduledFor, until, servers } },
        $max: { retryAt },
        $unset: { leaseUntil: 1, leaseBy: 1 },
      },
    );
    return (result.matchedCount ?? 0) > 0;
  }

  /**
   * Stores what the owner decided about the waiting run and lets it be claimed at once. The
   * claim that follows carries it out. A new `claimToken` has a check already going step aside,
   * as an owner's edit does, so it can neither start the run nor put it back to waiting.
   */
  async function decideScheduleWait(
    id: string,
    userId: string | Types.ObjectId,
    scheduledFor: Date,
    decision: ScheduleWaitAction,
  ): Promise<ISchedule | null> {
    return Schedule()
      .findOneAndUpdate(
        {
          id,
          user: userId,
          enabled: true,
          deleting: { $ne: true },
          nextRunAt: scheduledFor,
          'mcpWait.scheduledFor': scheduledFor,
        },
        {
          $set: { 'mcpWait.decision': decision, claimToken: randomUUID() },
          $unset: { recheckAt: 1 },
        },
        { returnDocument: 'after', timestamps: false },
      )
      .lean<ISchedule>();
  }

  /**
   * Releases a lease fenced on the lease HOLDER (`leaseBy`) rather than the claim
   * token. Used when a fire is superseded by an owner edit that rotated the token
   * (so a token-fenced release would no-op): the worker still owns the lease, so it
   * must clear it — otherwise the edited schedule (and Run now) is reported "already
   * in progress" until the lease TTL, even though no run was dispatched. A takeover
   * changed `leaseBy`, so this correctly no-ops and never strips the new holder's lease.
   */
  async function releaseLeaseByHolder(id: string, leaseBy: string): Promise<void> {
    await Schedule().updateOne({ id, leaseBy }, { $unset: { leaseUntil: 1, leaseBy: 1 } });
  }

  /**
   * Whether the caller still holds an authoritative claim on the schedule: it is
   * not being deleted, its claim token is unchanged, and its lease has not expired
   * (Mongo `$$NOW`). Called as the last check before the loopback POST so an owner
   * delete/edit or a lease-expiry re-claim between claim and fire aborts the fire
   * instead of dispatching a stale occurrence. `requireEnabled` additionally checks
   * `enabled` (automatic fires must stop once disabled); a manual run-now passes
   * false since the user explicitly triggered it, but delete/edit still fence it.
   */
  async function revalidateClaim(
    id: string,
    claimToken: string,
    requireEnabled = true,
  ): Promise<boolean> {
    // Worker clock (DocumentDB-portable): `$gt` matches neither a missing nor a null
    // leaseUntil, so a released lease reads as invalid — the fail-closed direction.
    const row = await Schedule()
      .findOne({
        id,
        claimToken,
        deleting: { $ne: true },
        ...(requireEnabled ? { enabled: true } : {}),
        leaseUntil: { $gt: new Date() },
      })
      .select('_id')
      .lean();
    return row != null;
  }

  /**
   * The last write before a run of a schedule with `maxRuns` is handed over, and the only one
   * that counts it. It holds the claim to the same terms as `revalidateClaim`. An occurrence
   * counted before, by an attempt that crashed since, passes without being counted twice.
   */
  async function takeRun(
    id: string,
    claimToken: string,
    scheduledFor: Date,
    maxRuns: number,
  ): Promise<boolean> {
    const held: QueryFilter<ISchedule> = {
      id,
      claimToken,
      maxRuns,
      enabled: true,
      deleting: { $ne: true },
      leaseUntil: { $gt: new Date() },
    };
    const taken = await Schedule().updateOne(
      { ...held, runsUsed: { $not: { $gte: maxRuns } }, runsUsedFor: { $ne: scheduledFor } },
      {
        $inc: { runsUsed: 1 },
        $set: { retryAt: HELD_FOR_GOOD },
        $push: { runsUsedFor: { $each: [scheduledFor], $slice: -COUNTED_FOR_WINDOW } },
      },
      { timestamps: false },
    );
    if ((taken.matchedCount ?? 0) > 0) return true;
    return (await Schedule().exists({ ...held, runsUsedFor: scheduledFor })) != null;
  }

  /**
   * Gives back a run that was counted and then never began. By its own mark, since a later one may
   * be counted by then, and only once.
   */
  async function returnRun(id: string, scheduledFor: Date): Promise<void> {
    await Schedule().updateOne(
      { id, runsUsedFor: scheduledFor, runsUsed: { $gte: 1 } },
      { $inc: { runsUsed: -1 }, $pull: { runsUsedFor: scheduledFor } },
      { timestamps: false },
    );
  }

  /**
   * Advances past a fired (or skipped) occurrence and releases the lease. When
   * `expectedNextRunAt` is given, the update is predicated on the schedule still
   * sitting on the claimed occurrence; when `expectedClaimToken` is given it is
   * additionally fenced on the claim, so a stale worker (whose lease expired and
   * was re-claimed, or whose schedule the owner edited) cannot clobber a newer
   * claimer's nextRunAt/lease. A predicate miss simply no-ops the stale write.
   */
  async function advanceSchedule(
    id: string,
    nextRunAt: Date | null,
    expectedNextRunAt?: Date | null,
    expectedClaimToken?: string,
    missed?: PendingMissedRun,
  ): Promise<boolean> {
    const filter: Record<string, unknown> = { id };
    if (expectedNextRunAt !== undefined) {
      filter.nextRunAt = expectedNextRunAt;
    }
    if (expectedClaimToken !== undefined) {
      filter.claimToken = expectedClaimToken;
    }
    const result = await Schedule().updateOne(filter, {
      $set: { ...(nextRunAt ? { nextRunAt } : {}) },
      $unset: { leaseUntil: 1, leaseBy: 1, ...(nextRunAt ? {} : { nextRunAt: 1 }) },
      // In the same write as the move, so the occurrence is never left behind unrecorded.
      // Bounded: it only grows while the run rows cannot be written.
      ...(missed && {
        $push: { pendingMissed: { $each: [missed], $slice: -PENDING_MISSED_WINDOW } },
      }),
    });
    return (result.matchedCount ?? 0) > 0;
  }

  /**
   * Notes that due occurrences found no free run place: every due one, or those named. A sighting
   * extends the stretch of waiting that reached `continuing`, and without one begins another.
   */
  async function markCapacityFull(at: Date, continuing: Date, ids?: string[]): Promise<void> {
    const due = { enabled: true, nextRunAt: { $lte: at }, ...(ids && { id: { $in: ids } }) };
    const going = { $elemMatch: { to: { $gte: continuing } } };
    // Looking for the stretch and beginning it are one write, so a second server cannot begin it again.
    await Schedule().updateMany(
      { ...due, capacityWaits: { $not: going } },
      {
        $max: { capacityFullAt: at },
        $push: { capacityWaits: { $each: [{ from: at, to: at }], $slice: -CAPACITY_WAIT_WINDOW } },
      },
      { timestamps: false },
    );
    await Schedule().updateMany(
      { ...due, capacityWaits: going },
      { $max: { capacityFullAt: at, 'capacityWaits.$.to': at } },
      { timestamps: false },
    );
  }

  /**
   * Writes the run row and card of each occurrence a schedule gave up on, then forgets it.
   * Safe to repeat and to run on several servers: the occurrence has one row, the card is
   * ordered by occurrence, and an occurrence that did run keeps its own row.
   */
  async function recordPendingMissed(id: string): Promise<void> {
    const live = { id, deleting: { $ne: true } };
    const schedule = await Schedule()
      .findOne(live)
      .select('user tenantId pendingMissed')
      .lean<Pick<ISchedule, 'user' | 'tenantId' | 'pendingMissed'>>();
    for (const { scheduledFor, reason, revision } of schedule?.pendingMissed ?? []) {
      const occurrenceFilter = { scheduleId: id, scheduledFor };
      const inserted = await insertScheduleRun({
        ...occurrenceFilter,
        user: schedule!.user,
        tenantId: schedule!.tenantId,
        status: 'missed',
        error: reason,
        // Nothing fired: history orders and shows the row by the time it was due.
        firedAt: scheduledFor,
        settledAt: new Date(),
        bookkept: true,
        ...(revision != null && { configRevision: revision }),
      });
      // A deletion can erase the schedule and its rows between the read and the insert.
      if (inserted && (await Schedule().exists(live)) == null) {
        await ScheduleRun().deleteOne({ ...occurrenceFilter, status: 'missed' });
        return;
      }
      const row =
        inserted ??
        (await ScheduleRun()
          .findOne({ ...occurrenceFilter, status: 'missed' })
          .select('_id')
          .lean());
      if (row != null) {
        await projectLastRun(
          id,
          { status: 'missed', error: reason, firedAt: scheduledFor },
          scheduledFor,
          revision != null ? { configRevision: revision } : {},
        );
      }
      await Schedule().updateOne(
        { id },
        { $pull: { pendingMissed: { scheduledFor } } },
        { timestamps: false },
      );
    }
  }

  /**
   * Written settled, and past the schedule's card and streaks: the late occurrence that started
   * is the one whose result those show, and it ends after these fell due. One that nothing
   * started in time is a missed run; one behind a waiting run is a skipped one.
   */
  async function recordPassedOver(
    { id, user, tenantId, configRevision }: Parameters<ScheduleMethods['recordPassedOver']>[0],
    occurrences: readonly PassedOccurrence[],
  ): Promise<void> {
    for (const { scheduledFor, reason } of occurrences) {
      await insertScheduleRun({
        scheduleId: id,
        scheduledFor,
        user,
        tenantId,
        status: reason === 'previous_waiting' ? 'skipped_overlap' : 'missed',
        error: reason,
        firedAt: scheduledFor,
        settledAt: new Date(),
        bookkept: true,
        ...(configRevision != null && { configRevision }),
      });
    }
    if ((await Schedule().exists({ id, deleting: { $ne: true } })) == null) {
      await ScheduleRun().deleteMany({
        scheduleId: id,
        scheduledFor: { $in: occurrences.map(({ scheduledFor }) => scheduledFor) },
        status: { $in: ['skipped_overlap', 'missed'] },
      });
    }
  }

  async function getSchedulesWithPendingMissed(limit: number): Promise<string[]> {
    const rows = await Schedule()
      .find({ 'pendingMissed.scheduledFor': { $exists: true }, deleting: { $ne: true } })
      .select('id')
      .limit(limit)
      .lean<Array<Pick<ISchedule, 'id'>>>();
    return rows.map((row) => row.id);
  }

  /**
   * Disables a schedule. Preflight disables from the leased worker pass their
   * `expectedClaimToken` so a stale worker cannot flip a schedule the owner just
   * re-enabled/edited (rotating the token) back to disabled or clear a newer
   * claimer's lease. POLICY disables (auto-disable) instead pass the config
   * generation of the RUN that tripped the threshold: the counter update they follow
   * is revision-fenced, so leaving the disable itself unfenced let a stale run (or a
   * reconciler replay of one) disable a schedule the owner had since edited and
   * re-enabled. Absent on either side disables the fence.
   */
  async function disableSchedule(
    id: string,
    reason: ScheduleDisabledReason,
    expectedClaimToken?: string,
    expectedConfigRevision?: number,
    counterGuard?: Record<string, unknown>,
  ): Promise<void> {
    const filter: Record<string, unknown> = { id, ...counterGuard };
    if (expectedClaimToken !== undefined) {
      filter.claimToken = expectedClaimToken;
    }
    if (expectedConfigRevision !== undefined) {
      filter.configRevision = expectedConfigRevision;
    }
    await Schedule().updateOne(filter, {
      $set: { enabled: false, disabledReason: reason },
      $unset: { leaseUntil: 1, leaseBy: 1 },
    });
  }

  /**
   * Turns on again a schedule the server switched off, once what stopped it is settled. It is
   * not an owner's edit, so the configuration generation stays and so does the grant made for
   * it. An edit, another reason, a withdrawn grant or a deletion since makes it do nothing.
   */
  async function resumeSchedule(params: ResumeScheduleParams): Promise<boolean> {
    const result = await Schedule().updateOne(
      {
        id: params.id,
        user: params.userId,
        enabled: false,
        disabledReason: params.reason,
        configRevision: params.configRevision ?? { $exists: false },
        'mcpConsent.revision': params.grantRevision,
        finishedAt: { $exists: false },
        deleting: { $ne: true },
        deletionSuspension: { $exists: false },
      },
      {
        $set: {
          enabled: true,
          nextRunAt: params.nextRunAt,
          failureCount: 0,
          balanceSkipCount: 0,
          claimToken: randomUUID(),
        },
        $unset: { disabledReason: 1 },
      },
    );
    return result.modifiedCount === 1;
  }

  /**
   * Converges the row on the destination a fire actually RESOLVED, so the stored id
   * never lies about where this schedule's conversations are going.
   *
   * An operator pin outranks the stored id at fire time, and the wire projection
   * already reports the pin — but the row kept its old value, so a paused occurrence
   * could only be re-validated against a project its conversation was never filed
   * under. Claim-token fenced like every other worker-side write, and deliberately
   * WITHOUT a configRevision bump: this is the server reconciling itself to policy,
   * not an owner edit, and bumping would fence an in-flight occurrence off its own run.
   */
  /**
   * The destination one OCCURRENCE actually used, for re-validating a paused run.
   *
   * `recorded` is the load-bearing part. A reservation ALWAYS writes the field (null
   * when deliberately unscoped), so a row missing the key is one written before this
   * existed — "unknown", not "no project". Callers fall back to the schedule-level
   * resolution only for unknown, and treat a recorded null as the genuinely unscoped
   * occurrence it is. Returns null when there is no row at all.
   */
  async function getScheduleRunProject(
    scheduleId: string,
    scheduledFor: string | Date,
  ): Promise<{ recorded: boolean; chatProjectId?: string } | null> {
    const run = await runs.get(occurrence(scheduleId, scheduledFor), ['chatProjectId']);
    if (run == null) {
      return null;
    }
    // Key PRESENCE, not truthiness: `null` is a recorded decision, absent is not.
    const recorded = Object.prototype.hasOwnProperty.call(run, 'chatProjectId');
    return recorded && run.chatProjectId != null
      ? { recorded, chatProjectId: run.chatProjectId }
      : { recorded };
  }

  /**
   * What an occurrence's readiness check and any receipt since left on its run row. A resumed
   * run reads back from it the servers the occurrence was started without.
   */
  async function getScheduleRunMCP(
    scheduleId: string,
    scheduledFor: string | Date,
  ): Promise<ScheduleMCPOutcome[]> {
    const run = await runs.get(occurrence(scheduleId, scheduledFor), ['mcp']);
    return run?.mcp ?? [];
  }

  /**
   * The same outcomes, found by the conversation the occurrence started. Each occurrence
   * starts a conversation of its own, so a later turn there (a background task or a
   * subagent reporting back) is tied to its occurrence by where it runs. The schedule and
   * its owner are part of the match: a conversation alone names no run of theirs. Should a
   * conversation ever hold more than one run, the latest stands.
   */
  async function getScheduleConversationMCP(
    scope: Pick<ScheduledMCPIdentity, 'scheduleId' | 'ownerId' | 'tenantId'>,
    conversationId: string,
  ): Promise<ScheduleMCPOutcome[]> {
    return (await getScheduleConversationOrigin(scope, conversationId))?.mcp ?? [];
  }

  async function getScheduleConversationOrigin(
    scope: Pick<ScheduledMCPIdentity, 'scheduleId' | 'ownerId' | 'tenantId'>,
    conversationId: string,
  ): Promise<{ mcp: ScheduleMCPOutcome[]; revision?: number } | null> {
    const run = await runs.byConversation(
      {
        subject: { kind: 'schedule', id: scope.scheduleId },
        owner: scope.ownerId,
        tenantId: scope.tenantId,
      },
      conversationId,
      ['mcp', 'revision'],
    );
    return run ? { mcp: run.mcp ?? [], revision: run.revision } : null;
  }

  async function persistResolvedProject(
    id: string,
    chatProjectId: string | undefined,
    expectedClaimToken?: string,
  ): Promise<void> {
    const filter: Record<string, unknown> = { id };
    if (expectedClaimToken !== undefined) {
      filter.claimToken = expectedClaimToken;
    }
    await Schedule().updateOne(
      filter,
      chatProjectId == null ? { $unset: { chatProjectId: 1 } } : { $set: { chatProjectId } },
    );
  }

  /**
   * Inserts the run row BEFORE firing. The unique {scheduleId, scheduledFor}
   * index makes this the durable idempotency claim: null means this occurrence
   * was already fired (or is in flight) by another claimer or a prior life.
   * Used for non-`started` rows (skips); started rows go through reserveStartedRun.
   */
  async function insertScheduleRun(data: Partial<IScheduleRun>): Promise<IScheduleRun | null> {
    try {
      const doc = await ScheduleRun().create(data);
      return doc.toObject();
    } catch (error) {
      if ((error as { code?: number }).code === DUPLICATE_KEY) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Reserves the single active-run slot for a fired occurrence by inserting a
   * `started` run. Two distinct duplicate-key outcomes: the {scheduleId,
   * scheduledFor} index means this occurrence already fired ('duplicate'); the
   * single-active partial index means another occurrence of the same schedule is
   * already active ('overlap'). The DB enforces both atomically — no read-then-insert.
   */
  async function reserveStartedRun(data: Partial<IScheduleRun>): Promise<TriggerRunReservation> {
    // A reservation always names its occurrence; the row type leaves both columns optional.
    const row =
      data.fixedScheduleTarget == null
        ? data
        : { ...data, fixedScheduleAdmission: 'pending' as const };
    return runs.reserve(occurrence(data.scheduleId as string, data.scheduledFor as Date), row);
  }

  /** Capacity-slot occupancy for the allocator: which slots are held by generation
   *  runs, plus how many legacy rows hold no slot (they shrink the effective cap so
   *  the bound stays conservative during rollout rather than transiently overshooting).
   *  Admission-only rows never dispatched and are excluded even if settlement crashed. A row
   *  with a `kind` is an event subscription's run, which takes no schedule place. */
  async function getCapacityOccupancy(): ReturnType<ScheduleMethods['getCapacityOccupancy']> {
    const rows = await ScheduleRun()
      .find({ status: 'started', admissionOnly: { $ne: true }, kind: null })
      .select('capacitySlot user')
      .lean<Array<Pick<IScheduleRun, 'capacitySlot' | 'user'>>>();
    const takenSlots: number[] = [];
    let unslotted = 0;
    for (const row of rows) {
      if (typeof row.capacitySlot === 'number') {
        takenSlots.push(row.capacitySlot);
      } else {
        unslotted += 1;
      }
    }
    return { takenSlots, unslotted, owners: rows.map((row) => String(row.user)) };
  }

  /**
   * Records that an abort was requested WITHOUT freeing the capacity slot: the run
   * keeps counting against fireConcurrency until its generation owner confirms
   * settlement by writing a terminal outcome.
   */
  async function requestRunAbort(
    scheduleId: string,
    scheduledFor: Date,
    source?: IScheduleRun['abortSource'],
  ): Promise<boolean | 'in_progress'> {
    return runs.abort(occurrence(scheduleId, scheduledFor), source);
  }

  /** Captured origin cannot adopt a later grant or a different schedule root. */
  async function getScheduleMCPCompletionState(identity: ScheduledMCPIdentity): Promise<{
    identity: ScheduledMCPIdentity;
    enrolled: boolean;
  } | null> {
    const schedule = await Schedule()
      .findOne({ id: identity.scheduleId, user: identity.ownerId, tenantId: identity.tenantId })
      .select('agent_id mcpConsent deleting erased')
      .read('primary')
      .lean<ISchedule>();
    if (
      !schedule ||
      schedule.agent_id !== identity.agentId ||
      schedule.deleting === true ||
      schedule.erased === true
    )
      return null;
    return { identity, enrolled: schedule.mcpConsent !== undefined };
  }

  /** The generation owner's abort-coordination view (see abortPersistedAt). */
  async function getScheduleRunAbortState(
    scheduleId: string,
    scheduledFor: Date,
  ): Promise<Pick<
    IScheduleRun,
    'status' | 'abortRequestedAt' | 'abortSource' | 'abortPersistedAt' | 'mcp'
  > | null> {
    return runs.get(occurrence(scheduleId, scheduledFor), [
      'status',
      'abortRequestedAt',
      'abortSource',
      'abortPersistedAt',
      'mcp',
    ]);
  }

  /** Promotes a paused occurrence back into the capacity-consuming `started` set. */
  async function markRunResumeClaimed(
    scheduleId: string,
    scheduledFor: Date,
    capacitySlot: number,
    fixed?: FixedScheduleResume,
  ): Promise<TriggerRunClaim> {
    if (fixed && !validPrivateResume(fixed)) return { conflict: 'not-paused' };
    return runs.claim(occurrence(scheduleId, scheduledFor), capacitySlot, fixed);
  }

  /** Roll back a resume reservation only while the exact slot this caller claimed
   * still belongs to this occurrence. The approval job is checked separately by the
   * controller before crossing this seam, so a committed/racing resume never has its
   * capacity released by a losing request. */
  async function releaseRunResumeClaim(
    scheduleId: string,
    scheduledFor: Date,
    capacitySlot: number,
    fixed?: FixedScheduleResume,
  ): Promise<boolean> {
    if (fixed && !validPrivateResume(fixed)) return false;
    return runs.release(occurrence(scheduleId, scheduledFor), capacitySlot, fixed);
  }

  /** Stamped by the interactive Stop route once ALL its writes (checkpoint prune,
   *  partial-response save) have landed; releases the generation owner's settlement
   *  barrier. */
  async function markRunAbortPersisted(scheduleId: string, scheduledFor: Date): Promise<void> {
    await runs.abortSaved(occurrence(scheduleId, scheduledFor));
  }

  async function recordMCPToolAuthFailure({
    scheduleId,
    scheduledFor,
    conversationId,
    tenantId,
    server,
    outcome,
    outcomes,
  }: Parameters<ScheduleMethods['recordMCPToolAuthFailure']>[0]): Promise<boolean> {
    const receipts: ScheduleMCPOutcome[] = outcomes ?? [
      outcome ?? {
        server,
        status: 'mcp_configuration_missing',
        detail: 'unattended_auth_required',
      },
    ];
    return runs.receipt(
      occurrence(scheduleId, scheduledFor),
      { conversationId, tenantId },
      receipts,
    );
  }

  /** Count of in-flight scheduled runs (across all schedules) for the fire cap. */
  async function countActiveRuns(): Promise<number> {
    return ScheduleRun().countDocuments({ status: 'started', kind: null });
  }

  /**
   * Writes an occurrence's result onto the schedule card, fenced on occurrence order
   * so a delayed outcome can never overwrite a NEWER occurrence's projection. The
   * fence is absent-tolerant: rows written before `lastRun.scheduledFor` existed
   * project once and then start ordering normally.
   */
  async function projectLastRun(
    scheduleId: string,
    lastRun: NonNullable<ISchedule['lastRun']>,
    scheduledFor: Date,
    revisionFilter: Record<string, unknown> = {},
  ): Promise<void> {
    // A PAUSE is the only non-terminal projection, and it is the one that can still
    // arrive late for its own occurrence: the row transition is won first, and a resume
    // can terminalize and project between that CAS and this write. Occurrence ordering
    // alone permits it (same `scheduledFor`), so refuse to walk this occurrence's card
    // backwards from a settled result to "Needs approval" — which nothing would correct
    // until the next occurrence ran.
    const notAlreadySettled =
      lastRun.status === 'requires_action'
        ? {
            $nor: [
              {
                $and: [
                  { 'lastRun.scheduledFor': scheduledFor },
                  { 'lastRun.status': { $in: TERMINAL_CARD_STATUSES } },
                ],
              },
            ],
          }
        : {};
    await Schedule().updateOne(
      {
        id: scheduleId,
        $or: [
          { 'lastRun.scheduledFor': { $exists: false } },
          { 'lastRun.scheduledFor': { $lte: scheduledFor } },
        ],
        ...notAlreadySettled,
        ...revisionFilter,
      },
      { $set: { lastRun: { ...lastRun, scheduledFor } } },
      // Run-state bookkeeping, not a config edit: re-affirmed pauses would
      // otherwise bump updatedAt (and reorder updated-time listings) every
      // reconciliation pass for as long as an approval sits waiting.
      { timestamps: false },
    );
  }

  /**
   * Applies the schedule-side bookkeeping (lastRun + counters + auto-disable) for
   * a terminal occurrence. Idempotent via the per-occurrence `countedFor` guard:
   * the $inc lands at most once per occurrence no matter how many times it is
   * retried (inline finish, reconciler catch of an un-`bookkept` run, crash-replay),
   * even when a later occurrence's counting interleaves with an earlier paused one.
   */
  async function applyTerminalBookkeeping(
    params: RecordRunOutcomeParams & {
      firedAt: Date;
      expectConfigRevision?: number;
      stopped?: boolean;
    },
  ): Promise<void> {
    const lastRun = {
      conversationId: params.conversationId,
      status: params.status,
      error: params.error,
      mcp: params.mcp,
      ...(params.stopped && { stopped: true as const }),
      firedAt: params.firedAt,
    };
    const isFailure = params.status === 'error';
    const isSuccess = params.status === 'success';
    // The COUNT is idempotent per occurrence: `countedFor` is a bounded set of
    // recently-counted occurrence timestamps, so an interleaved earlier occurrence
    // can't clear this one's marker (a single scalar could). Everything that must
    // land atomically WITH the count goes in this one update so a crash can't leave
    // it half-applied: the balance-skip streak resets on ANY non-balance outcome,
    // and a success clears the failure streak inline (never a lost follow-up).
    // CONFIG-REVISION FENCE: a run that started under an older owner config must not
    // apply counters (or walk toward auto-disable) against a schedule the owner has
    // since edited or re-enabled. Absent on either side disables the fence, so
    // pre-existing rows/schedules keep today's behavior instead of wedging.
    const revisionFilter =
      params.expectConfigRevision != null ? { configRevision: params.expectConfigRevision } : {};
    // ORDER FENCE, the same one the card projection has always had. `failureCount` and
    // `balanceSkipCount` are CONSECUTIVE streaks, so they are order-sensitive in a way
    // per-occurrence idempotency (`countedFor`) cannot express: a `requires_action` run
    // does not block later occurrences, so an older occurrence — a resumed pause, a
    // reconciler replay — routinely settles AFTER a newer one. Unfenced, its late `error`
    // rebuilds a streak a newer success had already cleared, and since
    // `autoDisableAfterFailures` may be configured as low as 1, a single stale failure
    // can disable a healthy schedule.
    //
    // The fence covers the WHOLE counter update rather than the streak fields alone:
    // splitting it would break the atomicity that keeps a crash from half-applying the
    // count, and DocumentDB rules out expressing it as a pipeline update. The cost is
    // that a late occurrence's success does not add to `runCount` — a display total
    // under-counting a rare out-of-order run, which is the cheap side of this trade.
    // Absent-tolerant, so schedules written before the watermark existed count once and
    // then order normally.
    const counterOrderFilter = {
      $or: [{ countersAsOf: { $exists: false } }, { countersAsOf: { $lte: params.scheduledFor } }],
    };
    await Schedule().updateOne(
      {
        id: params.scheduleId,
        countedFor: { $ne: params.scheduledFor },
        ...revisionFilter,
        ...counterOrderFilter,
      },
      {
        $set: {
          balanceSkipCount: 0,
          countersAsOf: params.scheduledFor,
          ...(isSuccess ? { failureCount: 0 } : {}),
        },
        $push: { countedFor: { $each: [params.scheduledFor], $slice: -COUNTED_FOR_WINDOW } },
        ...(isSuccess ? { $inc: { runCount: 1 } } : {}),
        ...(isFailure ? { $inc: { failureCount: 1 } } : {}),
      },
    );
    // The card projection is ORDER-fenced, unlike the counters above (idempotent and
    // order-insensitive): a `requires_action` run doesn't block later occurrences, so a
    // resumed pause — or a reconciler replay — routinely settles AFTER a newer run
    // already finished, and must not roll the card back to its older result.
    await projectLastRun(params.scheduleId, lastRun, params.scheduledFor, revisionFilter);
    // A success clears a transient disable reason ONLY while the schedule is still
    // enabled. An older run (e.g. a resumed pause) can succeed AFTER newer outcomes
    // already auto-disabled the schedule — since `requires_action` runs don't block
    // later occurrences — and must not wipe the reason that explains why it's off.
    // Predicated on `enabled` separately so it can't leak into the count-guarded
    // update above (which must run regardless of enabled state).
    if (isSuccess) {
      await Schedule().updateOne(
        { id: params.scheduleId, enabled: true },
        { $unset: { disabledReason: 1 } },
      );
    }
    if (params.status === 'missed' || runRefusedReasons.some((reason) => reason === params.error)) {
      await returnRun(params.scheduleId, params.scheduledFor);
    }
    // Before the policy below: a schedule whose last run failed is over, not switched off.
    await finishSettled(params.scheduleId, params.status === 'missed' ? 'missed' : undefined);
    // Auto-disable is a POLICY re-evaluated on EVERY call (idempotent), NOT gated
    // on the count guard — so if a crash landed the $inc but not the disable, the
    // reconciler's replay still disables. Reads current state after the count.
    if (isFailure) {
      const schedule = await Schedule().findOne({ id: params.scheduleId }).lean<ISchedule>();
      const mcpReason = getScheduleMCPDisabledReason(params.mcp);
      const threshold = mcpReason ? 1 : params.autoDisableAfterFailures;
      if (schedule?.enabled && schedule.failureCount >= threshold) {
        // Carry the COUNT this decision was made on, not just the revision. The read
        // above and this write are separate statements, and a concurrent success resets
        // the failure streak to zero — a revision-only fence would still let this stale
        // decision disable a schedule whose streak had just been cleared.
        await disableSchedule(
          params.scheduleId,
          mcpReason ?? 'too_many_failures',
          undefined,
          params.expectConfigRevision,
          {
            failureCount: { $gte: threshold },
            ...(mcpReason ? { countersAsOf: params.scheduledFor } : {}),
          },
        );
      }
    }
  }

  /**
   * Balance-skip streak bookkeeping, shared by the pre-fire skip (recordSkippedRun)
   * and a mid-generation balance refusal settling a `started` row (recordRunOutcome
   * with `skipped_balance`): projects the card, walks the consecutive-balance-skip
   * streak (per-occurrence idempotent via `countedFor`, order-fenced via
   * `countersAsOf`), and applies the insufficient_balance auto-disable policy.
   */
  async function applyBalanceSkipBookkeeping(params: {
    scheduleId: string;
    scheduledFor: Date;
    firedAt: Date;
    conversationId?: string;
    rowRevision?: number;
    balanceSkipDisableThreshold?: number;
  }): Promise<void> {
    const revisionFilter = params.rowRevision != null ? { configRevision: params.rowRevision } : {};
    await projectLastRun(
      params.scheduleId,
      {
        ...(params.conversationId ? { conversationId: params.conversationId } : {}),
        status: 'skipped_balance',
        firedAt: params.firedAt,
      },
      params.scheduledFor,
      revisionFilter,
    );
    await finishSettled(params.scheduleId);
    if (params.balanceSkipDisableThreshold == null) {
      return;
    }
    // Same order fence as the terminal counters: these are consecutive streaks, so an
    // older occurrence settling late must not reset or extend one a newer outcome owns.
    const orderFilter = {
      $or: [{ countersAsOf: { $exists: false } }, { countersAsOf: { $lte: params.scheduledFor } }],
    };
    // Per-occurrence guard: increment the streak at most once for this occurrence even
    // across crash retries (same `countedFor` set the terminal counters use).
    const schedule = await Schedule()
      .findOneAndUpdate(
        {
          id: params.scheduleId,
          countedFor: { $ne: params.scheduledFor },
          ...revisionFilter,
          ...orderFilter,
        },
        {
          $inc: { balanceSkipCount: 1 },
          $set: { countersAsOf: params.scheduledFor },
          $push: { countedFor: { $each: [params.scheduledFor], $slice: -COUNTED_FOR_WINDOW } },
        },
        { returnDocument: 'after' },
      )
      .lean<ISchedule>();
    // Auto-disable is a POLICY re-evaluated on EVERY call (idempotent), NOT gated on
    // the count guard — if a crash landed the $inc but not the disable, the replay's
    // guarded update no-ops to null, so re-read and still disable at/over threshold.
    const current =
      schedule ?? (await Schedule().findOne({ id: params.scheduleId }).lean<ISchedule>());
    if (current?.enabled && current.balanceSkipCount >= params.balanceSkipDisableThreshold) {
      // Same read-then-write window as the failure policy: any non-balance outcome
      // resets this streak, so the write must carry the count it decided on.
      await disableSchedule(
        params.scheduleId,
        'insufficient_balance',
        undefined,
        params.rowRevision,
        { balanceSkipCount: { $gte: params.balanceSkipDisableThreshold } },
      );
    }
  }

  /**
   * Bookkeeping of a skip that says nothing about the balance (an overlap, or a server the
   * run would not go without), shared by the pre-fire skip (recordSkippedRun) and its
   * crash-retry replay (finalizeBookkeeping): projects the skip onto the card and
   * BREAKS the consecutive-balance-skip streak (an intervening non-balance outcome). Both writes are idempotent and order-fenced, so replays
   * are safe.
   */
  async function applySkipBookkeeping(params: {
    status: 'skipped_overlap' | 'skipped_mcp';
    mcp?: IScheduleRun['mcp'];
    scheduleId: string;
    scheduledFor: Date;
    firedAt: Date;
    rowRevision?: number;
  }): Promise<void> {
    const revisionFilter = params.rowRevision != null ? { configRevision: params.rowRevision } : {};
    // Through the ORDERED projection: writing `lastRun` directly dropped the
    // `scheduledFor` marker, after which the next projection read the marker as absent
    // and let an older occurrence's outcome overwrite this newer skip.
    await projectLastRun(
      params.scheduleId,
      {
        status: params.status,
        firedAt: params.firedAt,
        ...(params.mcp != null && params.mcp.length > 0 && { mcp: params.mcp }),
      },
      params.scheduledFor,
      revisionFilter,
    );
    // Same order fence as the terminal counters: these are consecutive streaks, so an
    // older occurrence settling late must not reset or extend one a newer outcome owns.
    const orderFilter = {
      $or: [{ countersAsOf: { $exists: false } }, { countersAsOf: { $lte: params.scheduledFor } }],
    };
    await Schedule().updateOne(
      { id: params.scheduleId, ...revisionFilter, ...orderFilter },
      { $set: { balanceSkipCount: 0, countersAsOf: params.scheduledFor } },
    );
    await finishSettled(params.scheduleId);
  }

  /**
   * Terminal (or pause) transition for a run + lastRun/failure bookkeeping.
   * Matches a run row still in `started` OR `requires_action`. Crash-retryable:
   * the run row is marked `bookkept:false` at terminalization and only flipped
   * to `true` after bookkeeping lands, so a crash in between is re-applied by the
   * reconciler (`getUnbookkeptRuns`), while `countedFor` keeps it idempotent.
   * A `skipped_balance` settlement (a mid-generation balance refusal) takes the same
   * guarded row transition but walks the balance-skip streak instead of the failure
   * streak — the owner's credits, not the schedule, are at fault.
   */
  async function recordRunOutcome(
    params: RecordRunOutcomeParams,
    requireFixedDrain?: true,
  ): Promise<void | false> {
    if (
      requireFixedDrain &&
      (params.status === 'requires_action' ||
        !params.fixedTerminal ||
        !validDrain(params.fixedTerminal))
    )
      return false;
    const terminal = params.fixedTerminal;
    const privateDrain = terminal && 'streamId' in terminal ? terminal : undefined;
    if (privateDrain) {
      if (
        !requireFixedDrain ||
        !validPrivateDrain(privateDrain) ||
        params.scheduleId !== privateDrain.scheduleId ||
        params.scheduledFor.getTime() !== privateDrain.scheduledFor.getTime()
      )
        return false;
      params = {
        ...params,
        conversationId: privateDrain.conversationId,
        clearConversationId: false,
      };
    }
    params = {
      ...params,
      ...projectScheduleMCPReceipt({ status: params.status, error: params.error, mcp: params.mcp }),
    };
    const ref = occurrence(params.scheduleId, params.scheduledFor);
    if (params.status === 'requires_action') {
      // PAUSE (HITL): win the ROW transition first, then project the card. A read-then-
      // write guard let a concurrent resume terminalize the run between the two, after
      // which the card was pinned to "Needs approval" forever — the row update no-op'd
      // (already terminal) while the card write had landed. The row write matches
      // `requires_action` too, which keeps a retried pause re-affirming the card, and keeps
      // the transition crash-recoverable: the reconciler re-invokes this for a row in
      // either state. The match is also the anti-spoof guard a bare scheduleId would bypass.
      const paused = await runs.pause(ref, {
        conversationId: params.conversationId,
        checkpointNamespace: params.checkpointNamespace,
        resumeClaimStaleBefore: params.resumeClaimStaleBefore,
      });
      if (paused == null) {
        // A resume/denial fence is not authority to terminalize. The generation-aware
        // service owns denied-pause abort, provider drain and steer recovery.
        return;
      }
      // Revision-fenced like the terminal path: an owner edit landing between the fire
      // and the approval must not have the OLD config's pause stamped on it. Without
      // this the later terminal write (which IS fenced) could never replace the stale
      // status, so the card stuck on "Needs approval".
      // The ROW's fire time, not the projection time: reconciliation re-affirms a
      // long-lived pause every pass, and a fresh stamp per pass walked the card's
      // timestamp forward for as long as the approval sat waiting.
      await projectLastRun(
        params.scheduleId,
        {
          conversationId: params.conversationId,
          status: params.status,
          firedAt: paused.firedAt,
        },
        params.scheduledFor,
        paused.revision != null ? { configRevision: paused.revision } : {},
      );
      return;
    }
    // TERMINAL: flip the run row (match-guarded), then apply bookkeeping. The row write
    // leaves `bookkept` false and it turns true only after bookkeeping lands, so a crash
    // between is re-applied by the reconciler (getUnbookkeptRuns) while countedFor keeps
    // counters idempotent.
    const settled = await runs.finish(
      ref,
      {
        status: params.status,
        error: params.error,
        mcp: params.mcp,
        conversationId: params.conversationId,
        clearConversationId: params.clearConversationId,
        durationMs: params.durationMs,
        resumeClaimStaleBefore: params.resumeClaimStaleBefore,
        ...(params.onlyStarted && { onlyStarted: true }),
      },
      params.fixedTerminal,
      requireFixedDrain,
    );
    // Exact settlement can replay after the terminal write or hold release.
    if (settled == null) {
      const terminal = requireFixedDrain && params.fixedTerminal;
      if (!terminal) return;
      const { fixedScheduleTarget, ...scope } = fixedRun(terminal);
      const certified = await ScheduleRun()
        .findOne({
          ...(privateDrain ? privateJob(privateDrain) : { fixedJob: null }),
          $and: [scope],
          $or: [
            { fixedScheduleTarget },
            { fixedScheduleTarget: null, conversationId: fixedScheduleTarget },
          ],
          jobCreatedAt: new Date(terminal.createdAt),
          fixedScheduleAdmission: 'admitted',
          fixedDrainExecution: terminal.providerExecutionId,
          status: { $in: TERMINAL_CARD_STATUSES },
        })
        .select('status bookkept error mcp')
        .read('primary')
        .readConcern('majority')
        .lean<
          Pick<IScheduleRun, 'bookkept' | 'error' | 'mcp'> & {
            status: (typeof TERMINAL_CARD_STATUSES)[number];
          }
        >();
      if (!certified) return false;
      if (privateDrain && !certified.bookkept) {
        await finalizeBookkeeping({
          ...params,
          status: certified.status,
          error: certified.error,
          mcp: certified.mcp,
        });
      }
      return;
    }
    // SINGLE SEAM: the config fence is DERIVED here from the row being settled, not
    // passed in by each caller. Callers only say "this occurrence reached status X" and
    // structurally cannot forget a token — which is exactly how the reconcile and
    // balance-skip paths previously shipped unfenced.
    if (settled.status === 'skipped_balance') {
      // Counted by the hand-over, and a skipped run is none of the schedule's.
      await returnRun(params.scheduleId, params.scheduledFor);
      await applyBalanceSkipBookkeeping({
        scheduleId: params.scheduleId,
        scheduledFor: params.scheduledFor,
        firedAt: settled.firedAt,
        conversationId: params.conversationId,
        rowRevision: settled.revision,
        balanceSkipDisableThreshold: params.balanceSkipDisableThreshold,
      });
    } else {
      // The row's post-image is the authoritative union of receipts, including any
      // admitted just before the write, and its status is the one the write settled on.
      await applyTerminalBookkeeping({
        ...params,
        status: settled.status,
        error: settled.error,
        mcp: settled.mcp,
        firedAt: settled.firedAt,
        stopped: settled.stopped,
        expectConfigRevision: settled.revision,
      });
    }
    await runs.settled(ref, settled.fixedSchedule);
  }

  async function recordSkippedRun(
    data: Partial<IScheduleRun> & {
      scheduleId: string;
      scheduledFor: Date;
      status: Extract<ScheduleRunStatus, 'skipped_overlap' | 'skipped_balance' | 'skipped_mcp'>;
    },
    balanceSkipDisableThreshold?: number,
  ): Promise<void> {
    const ref = occurrence(data.scheduleId, data.scheduledFor);
    // A duplicate {scheduleId, scheduledFor} row means a prior attempt inserted it.
    // The row write answers a retry ONLY when that row is the SAME skip — otherwise this
    // claim is a retry of an occurrence that actually started/terminalized (e.g. the POST
    // was accepted but advanceSchedule failed before releasing the lease), and
    // rewriting lastRun/counters would mislabel a real run as a skip (and could
    // walk it toward auto-disable). The streak $inc is separately guarded per
    // occurrence by `countedFor`, so a genuine same-skip retry can't double-count.
    // The row stays `bookkept: false` until the schedule-side writes land: a crash in
    // between is replayed by the reconciler (getUnbookkeptRuns), exactly like a terminal
    // run — a duplicate claim of this occurrence advances past the terminal row without
    // re-running bookkeeping, so nothing else would ever repair a half-applied skip.
    // A retry re-projects the ORIGINAL occurrence's fire time, not the retry moment.
    const skipped = await runs.skip(ref, data);
    if (skipped == null) {
      return;
    }
    // Same single seam as recordRunOutcome: the config fence is DERIVED from the row,
    // never passed by the caller. A skip decided under an older owner config must not
    // stamp the card (or walk the balance streak toward auto-disable) on a schedule the
    // owner has since edited. Absent on either side disables the fence.
    if (data.status === 'skipped_balance') {
      await applyBalanceSkipBookkeeping({
        scheduleId: data.scheduleId,
        scheduledFor: data.scheduledFor,
        firedAt: skipped.firedAt,
        rowRevision: skipped.revision,
        balanceSkipDisableThreshold,
      });
    } else {
      await applySkipBookkeeping({
        status: data.status,
        mcp: data.mcp,
        scheduleId: data.scheduleId,
        scheduledFor: data.scheduledFor,
        firedAt: skipped.firedAt,
        rowRevision: skipped.revision,
      });
    }
    await runs.settled(ref);
  }

  async function setRunFireDetails(
    scheduleId: string,
    scheduledFor: Date,
    details: { conversationId: string; droppedFileIds?: string[]; mcp?: IScheduleRun['mcp'] },
  ): Promise<void> {
    await runs.detail(occurrence(scheduleId, scheduledFor), details);
  }

  /**
   * Non-terminal runs old enough to need a job-store status check. Fetches
   * `started` (capacity-consuming) and `requires_action` (paused) in separate
   * budgeted round-robin buckets so a backlog of live rows in either state
   * cannot starve an orphaned run out of every sweep. Schedule rows only: a row with a
   * `kind` is another subject's run, which this sweep has no job identity to settle by.
   */
  async function getRunsForReconciliation(olderThan: Date, limit: number): Promise<IScheduleRun[]> {
    const [started, paused] = await Promise.all([
      // A deployment may intentionally set fireConcurrency above the reconciliation
      // batch. Rotate started rows as well, otherwise a full oldest-first window of
      // legitimate long-running generations can hide a newer abandoned run forever.
      ScheduleRun()
        .find({ status: 'started', firedAt: { $lt: olderThan }, kind: null })
        .select('+fixedScheduleTarget +fixedJob')
        .sort({ reconciledAt: 1, firedAt: 1 })
        .limit(limit)
        .lean<IScheduleRun[]>(),
      // ROUND-ROBIN, not oldest-first. A paused run holds no capacity slot and does not
      // block its schedule's later occurrences, so pauses accumulate without bound — a
      // handful of hourly schedules can leave hundreds live at once, and the approval
      // TTL that ends them is operator-configured with no ceiling. Under oldest-first
      // the same full window of still-live pauses is re-fetched every tick while an
      // ABANDONED row behind them is never reached, so its run stays active forever.
      // Ordering by when each row was last examined (never-examined first) gives every
      // row a turn, which makes that starvation impossible for any number of pauses.
      ScheduleRun()
        .find({ status: 'requires_action', firedAt: { $lt: olderThan }, kind: null })
        .select('+fixedScheduleTarget +fixedJob')
        .sort({ reconciledAt: 1, firedAt: 1 })
        .limit(limit)
        .lean<IScheduleRun[]>(),
    ]);
    return [...started, ...paused];
  }

  /** Stamps rows as examined, so each bounded reconciliation window rotates instead
   *  of re-serving the same rows forever. Bookkeeping only: never touches `updatedAt`. */
  async function markRunsReconciled(runs: Array<Pick<IScheduleRun, '_id'>>): Promise<void> {
    const ids = runs.map((run) => run._id).filter((id) => id != null);
    if (ids.length === 0) {
      return;
    }
    await ScheduleRun().updateMany(
      { _id: { $in: ids } },
      { $set: { reconciledAt: new Date() } },
      { timestamps: false },
    );
  }

  /** Settled runs (terminal outcomes AND skips) whose schedule bookkeeping never
   *  landed — a crash between the row write and the card/counter writes.
   *  Least-recently-attempted first (the paused window's rotation): a row whose
   *  replay keeps failing must rotate to the back, or a batch of them re-fills
   *  this bounded window forever and every later row's counters never land. Schedule rows
   *  only, as for the live sweep. */
  async function getUnbookkeptRuns(olderThan: Date, limit: number): Promise<IScheduleRun[]> {
    return ScheduleRun()
      .find({
        status: {
          $in: [
            'success',
            'error',
            'interrupted',
            'missed',
            'skipped_balance',
            'skipped_overlap',
            'skipped_mcp',
          ],
        },
        bookkept: false,
        firedAt: { $lt: olderThan },
        kind: null,
      })
      .sort({ reconciledAt: 1, firedAt: 1 })
      .limit(limit)
      .lean<IScheduleRun[]>();
  }

  /** Re-applies (idempotent) bookkeeping for a terminal run and marks it bookkept. */
  async function finalizeBookkeeping(params: FinalizeRunParams): Promise<void> {
    // Same single seam as recordRunOutcome: derive the config fence from the row, so the
    // crash-retry path cannot apply bookkeeping the inline path would have refused.
    // The row's ORIGINAL firedAt is reused too: this replay runs minutes (or many
    // retries) after the fact, and stamping the replay time onto lastRun would keep
    // walking the card's timestamp forward every time the recovery path fires.
    const ref = occurrence(params.scheduleId, params.scheduledFor);
    const run = await ScheduleRun()
      .findOne({ scheduleId: params.scheduleId, scheduledFor: params.scheduledFor, kind: null })
      .select('status error abortSource stopRequested configRevision firedAt fixedScheduleTarget')
      .lean<IScheduleRun>();
    const firedAt = run?.firedAt ?? new Date();
    if (params.status === 'skipped_balance') {
      await returnRun(params.scheduleId, params.scheduledFor);
      await applyBalanceSkipBookkeeping({
        scheduleId: params.scheduleId,
        scheduledFor: params.scheduledFor,
        firedAt,
        conversationId: params.conversationId,
        rowRevision: run?.configRevision,
        balanceSkipDisableThreshold: params.balanceSkipDisableThreshold,
      });
    } else if (params.status === 'skipped_overlap' || params.status === 'skipped_mcp') {
      await applySkipBookkeeping({
        status: params.status,
        mcp: params.mcp,
        scheduleId: params.scheduleId,
        scheduledFor: params.scheduledFor,
        firedAt,
        rowRevision: run?.configRevision,
      });
    } else {
      await applyTerminalBookkeeping({
        ...params,
        status: params.status,
        firedAt,
        stopped: run != null && stoppedByPerson(run),
        expectConfigRevision: run?.configRevision,
      });
    }
    await runs.settled(ref, run?.fixedScheduleTarget != null);
  }

  /**
   * Deletes a run row (used to roll back a capacity reservation). Status-fenced
   * when `expectedStatus` is provided so a rollback cannot delete a row a
   * concurrent process already advanced (e.g. to a terminal outcome). Fenced
   * additionally on `expectedConversationId` so a fire only ever deletes the
   * reservation IT inserted.
   */
  async function deleteScheduleRun(
    scheduleId: string,
    scheduledFor: Date,
    expectedStatus?: ScheduleRunStatus,
    expectedConversationId?: string,
  ): Promise<void> {
    // The ordinary pre-enqueue rollback must not discard fixed admission evidence.
    await ScheduleRun().deleteOne({
      scheduleId,
      scheduledFor,
      fixedScheduleTarget: { $exists: false },
      fixedScheduleAdmission: { $exists: false },
      ...(expectedStatus != null && { status: expectedStatus }),
      ...(expectedConversationId != null && { conversationId: expectedConversationId }),
    });
  }

  /**
   * Soft-deletes a schedule for the owner: disables it (so the engine can no
   * longer claim it), rotates the claim token (fencing any in-flight worker), and
   * marks it `deleting` so it is hidden and awaits erasure once its active runs
   * drain. Returns the updated row (for aborting its in-flight jobs) or null.
   */
  async function markScheduleDeleting(
    id: string,
    userId: string | Types.ObjectId,
    finishedBy?: Date,
  ): Promise<ISchedule | null> {
    // Keep leaseUntil/leaseBy so a fire that already leased this occurrence still
    // serializes against a re-claim while it unwinds. Only clear nextRunAt
    // (belt-and-suspenders atop enabled:false to stop new claims); the lease
    // releases itself when the fire finishes, or via TTL.
    //
    // IDEMPOTENT: deliberately NOT gated on `deleting: { $ne: true }`. The mark is the
    // first of several steps (read active runs, abort their jobs, prune checkpoints,
    // erase when drained), and if any of those threw — or the process exited — a
    // one-shot mark made every retry answer 404, stranding the schedule with its job
    // and checkpoint alive. Re-marking an already-deleting schedule is harmless (the
    // fields are already at these values; the token rotates again, which only re-fences
    // stale workers), and it lets the caller re-drive the rest of the teardown.
    return Schedule()
      .findOneAndUpdate(
        { id, user: userId, ...(finishedBy && { finishedAt: { $lte: finishedBy } }) },
        {
          $set: { enabled: false, deleting: true, claimToken: randomUUID() },
          $unset: { nextRunAt: 1 },
        },
        { returnDocument: 'after' },
      )
      .lean<ISchedule>();
  }

  /** In-flight (non-terminal) runs of a schedule — the jobs a delete must abort. */
  async function getActiveRunsForSchedule(scheduleId: string): Promise<IScheduleRun[]> {
    return ScheduleRun()
      .find({ scheduleId, status: { $in: ACTIVE_RUN_STATUSES } })
      .select('+checkpointNamespace +fixedScheduleTarget +fixedJob')
      .lean<IScheduleRun[]>();
  }

  /**
   * In-flight runs across all of a user's schedules — for account-deletion quiescing,
   * and, narrowed to `started`, for the schedules list. The narrowing matters there:
   * this collection is indexed by status, not by user, and `started` rows are bounded
   * globally by the capacity slots while `requires_action` rows can accumulate for as
   * long as an approval waits. Schedule rows only: the callers read each row's `scheduleId`.
   */
  /**
   * One page of an owner's schedule runs across all their schedules, newest fired first,
   * after `before` when given. Schedule rows only, and only rows that fired: a reserved
   * occurrence that never started has nothing to show. The tenant comes from the request's
   * tenant scope, which the model applies to every read.
   */
  async function listScheduleRunHistory(
    userId: string | Types.ObjectId,
    page: { before?: { firedAt: Date; id: string }; limit: number },
  ): Promise<IScheduleRun[]> {
    const scoped = {
      user: userId,
      kind: null,
      scheduleId: { $exists: true },
      firedAt: { $ne: null },
    };
    const { before } = page;
    // Joined, never spread together: a tenant scope can add its own `$or`, which the
    // cursor's `$or` would otherwise replace.
    const filter =
      before == null
        ? scoped
        : {
            $and: [
              scoped,
              {
                $or: [
                  { firedAt: { $lt: before.firedAt } },
                  { firedAt: before.firedAt, _id: { $lt: new mongoose.Types.ObjectId(before.id) } },
                ],
              },
            ],
          };
    return ScheduleRun()
      .find(filter)
      .sort({ firedAt: -1, _id: -1 })
      .limit(page.limit)
      .select(
        'scheduleId scheduledFor firedAt status error abortSource conversationId durationMs deliveryKey',
      )
      .lean<IScheduleRun[]>();
  }

  async function getActiveRunsForUser(
    userId: string | Types.ObjectId,
    statuses: readonly ScheduleRunStatus[] = ACTIVE_RUN_STATUSES,
  ): Promise<IScheduleRun[]> {
    return ScheduleRun()
      .find({ user: userId, status: { $in: statuses }, kind: null })
      .select(statuses === ACTIVE_RUN_STATUSES ? '+fixedScheduleTarget +fixedJob' : '')
      .lean<IScheduleRun[]>();
  }

  /**
   * What the owner's schedules plan for one chat; empty when none of them continues it. The
   * schedules are read first: a run is recorded as started before its schedule's time moves on,
   * so an answer with a later time and no run means that the run is over.
   */
  async function getScheduledChat(
    userId: string | Types.ObjectId,
    conversationId: string,
  ): Promise<ScheduledChat> {
    const schedules = await Schedule()
      .find({
        user: userId,
        deleting: false,
        slot: { $exists: true },
        target: 'fixed',
        targetConversationId: conversationId,
      })
      .sort({ nextRunAt: 1 })
      .select('-_id id enabled nextRunAt')
      .lean<Pick<ISchedule, 'id' | 'enabled' | 'nextRunAt'>[]>();
    if (schedules.length === 0) {
      return {};
    }
    const running = await ScheduleRun().exists({
      scheduleId: { $in: schedules.map(({ id }) => id) },
      status: 'started',
      conversationId,
    });
    const nextRunAt = schedules.find((entry) => entry.enabled && entry.nextRunAt)?.nextRunAt;
    return { ...(nextRunAt && { nextRunAt }), ...(running && { running: true }) };
  }

  async function hasFixedScheduleHoldForUser(userId: string): Promise<boolean> {
    const run = await ScheduleRun()
      .exists({ user: userId, kind: null, fixedScheduleTarget: { $exists: true } })
      .read('primary')
      .readConcern('majority');
    return run != null;
  }

  /**
   * Marks all of a user's schedules non-claimable ahead of account deletion, so
   * the engine cannot fire a new occurrence while the cascade runs. Rotates each
   * claim token to fence any in-flight worker.
   */
  /**
   * REVERSIBLE quiesce ahead of account deletion. Snapshots each schedule's pre-suspension
   * enabled/next-run state under this attempt's `token`, then fences firing (disable, clear
   * `nextRunAt`, rotate `claimToken`). It deliberately does NOT set `deleting`: a suspended
   * row must not be erased, because a deletion the controller later cancels has to restore
   * it. On a successful deletion the hard-delete cascade removes the row (and this snapshot)
   * anyway. Snapshotting needs each row's current values, which a classic (DocumentDB-safe)
   * update cannot copy, so it reads then `bulkWrite`s — fenced per row so a row already
   * suspended by this token, soft-deleted, or edited out from under the read is left alone.
   */
  async function suspendUserSchedulesForDeletion(
    userId: string | Types.ObjectId,
    token: string,
  ): Promise<void> {
    const schedules = await Schedule()
      .find({
        user: userId,
        deleting: { $ne: true },
        'deletionSuspension.token': { $ne: token },
      })
      .select('id enabled nextRunAt deletionSuspension')
      .lean<Array<Pick<ISchedule, 'id' | 'enabled' | 'nextRunAt' | 'deletionSuspension'>>>();
    if (schedules.length === 0) {
      return;
    }
    const ops = schedules.map((schedule) => {
      // A row already suspended by an ABANDONED earlier attempt (its process died before
      // restoring) still holds the only record of the true pre-suspension state. Carry that
      // snapshot forward and merely take ownership with this attempt's token — re-reading
      // the row's CURRENT values would snapshot the suspended state itself (disabled, no
      // next run) and permanently strand the schedule when this attempt later restores.
      const existing = schedule.deletionSuspension;
      const snapshotEnabled =
        existing != null ? existing.enabled === true : schedule.enabled === true;
      const snapshotNextRunAt = existing != null ? existing.nextRunAt : schedule.nextRunAt;
      return {
        updateOne: {
          filter: {
            id: schedule.id,
            user: userId,
            deleting: { $ne: true },
            'deletionSuspension.token': { $ne: token },
          },
          update: {
            $set: {
              enabled: false,
              claimToken: randomUUID(),
              deletionSuspension: {
                token,
                enabled: snapshotEnabled,
                ...(snapshotNextRunAt != null ? { nextRunAt: snapshotNextRunAt } : {}),
              },
            },
            $unset: { nextRunAt: 1 as const },
          },
        },
      };
    });
    await tenantSafeBulkWrite(Schedule(), ops as AnyBulkWriteOperation[], { ordered: false });
  }

  const RESTORE_ATTEMPTS = 3;

  /**
   * Reverses {@link suspendUserSchedulesForDeletion} when a deletion attempt is cancelled.
   * Restores enabled/next-run from the snapshot and clears the suspension — but ONLY for
   * rows still carrying this exact attempt's token and not independently soft-deleted, so a
   * schedule the owner deleted (or a newer attempt re-suspended) is never resurrected.
   *
   * RETRIED, because its callers cannot retry it later. A cancelled deletion restores while
   * the user-deletion fence is still armed and then releases that fence; once released,
   * nothing re-drives this, and a single transient failure would strand the owner's live
   * account with silently disabled, next-run-less schedules. Retrying is safe: every attempt
   * re-reads only the rows STILL carrying this token, so a partially-applied unordered write
   * converges on exactly the stragglers, and a fully-applied one finds nothing and returns.
   * Throws the last failure so callers still surface it.
   */
  async function restoreUserSchedulesFromDeletion(
    userId: string | Types.ObjectId,
    token: string,
  ): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= RESTORE_ATTEMPTS; attempt++) {
      try {
        await restoreSuspendedBatch(userId, token);
        return;
      } catch (error) {
        lastError = error;
        if (attempt < RESTORE_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
        }
      }
    }
    throw lastError;
  }

  async function restoreSuspendedBatch(
    userId: string | Types.ObjectId,
    token: string,
  ): Promise<void> {
    const suspended = await Schedule()
      .find({ user: userId, 'deletionSuspension.token': token, deleting: { $ne: true } })
      .select('id deletionSuspension')
      .lean<Array<Pick<ISchedule, 'id' | 'deletionSuspension'>>>();
    if (suspended.length === 0) {
      return;
    }
    const ops = suspended.map((schedule) => {
      const snapshot = schedule.deletionSuspension;
      const restoreNextRunAt = snapshot?.nextRunAt;
      return {
        updateOne: {
          filter: {
            id: schedule.id,
            user: userId,
            'deletionSuspension.token': token,
            deleting: { $ne: true },
          },
          update: {
            $set: {
              enabled: snapshot?.enabled === true,
              claimToken: randomUUID(),
              ...(restoreNextRunAt != null ? { nextRunAt: restoreNextRunAt } : {}),
            },
            $unset: {
              deletionSuspension: 1 as const,
              ...(restoreNextRunAt == null ? { nextRunAt: 1 as const } : {}),
            },
          },
        },
      };
    });
    await tenantSafeBulkWrite(Schedule(), ops as AnyBulkWriteOperation[], { ordered: false });
  }

  /**
   * Enabled schedules with no `nextRunAt`. Creation arms in a second write, so a crash
   * or a failed arm leaves this state — and `claimDueSchedule` sorts on `nextRunAt`, so
   * the row is permanently inert while still occupying the owner's slot.
   */
  async function getUnarmedSchedules(limit: number): Promise<ISchedule[]> {
    return Schedule()
      .find({
        enabled: true,
        deleting: { $ne: true },
        nextRunAt: { $exists: false },
        // One that ends has a sweep of its own: unarmed is also how its last run leaves it.
        'cadence.at': { $exists: false },
        endsAt: { $exists: false },
        maxRuns: { $exists: false },
      })
      .limit(limit)
      .lean<ISchedule[]>();
  }

  /**
   * Arms an unarmed schedule — the ONE arming CAS every creation path shares (the
   * original POST, its idempotent replay, and the reconciler's unarmed sweep).
   * Conditional on still being unarmed, so concurrent armers collapse to a single
   * write: it never rotates the claim token (which would fence an occurrence the
   * engine already claimed off the freshly-armed row) and never bumps the config
   * revision (which would break a concurrent PATCH's CAS). `expectedConfigRevision`
   * additionally fences the original POST's arm against a PATCH that landed after
   * the insert — the edit's own arming governs then. Returns whether THIS call armed.
   *
   * `onlyUnclaimed` arms a row only if nothing has taken it since its insert. Creation alone
   * leaves `claimToken` out; every claim, manual run and edit writes one and none removes it. So
   * a moment that has passed can be armed again without repeating a run that took place.
   */
  async function armSchedule(
    id: string,
    nextRunAt: Date,
    expectedConfigRevision?: number,
    onlyUnclaimed = false,
  ): Promise<boolean> {
    const result = await Schedule().updateOne(
      {
        id,
        enabled: true,
        deleting: { $ne: true },
        nextRunAt: { $exists: false },
        ...(onlyUnclaimed && { claimToken: { $exists: false } }),
        ...(expectedConfigRevision != null ? { configRevision: expectedConfigRevision } : {}),
      },
      { $set: { nextRunAt } },
    );
    return (result.modifiedCount ?? 0) > 0;
  }

  /**
   * An enabled schedule that runs once or until its end, with no run left. A `nextRunAt` well
   * past that moment was armed by a replica that does not know it; it is over all the same.
   */
  function ended(now: Date): QueryFilter<ISchedule> {
    const past = { $lte: new Date(now.getTime() - REARMED_AFTER_MS) };
    const unarmed = { $exists: false };
    const rearmed = { $gt: now };
    return {
      enabled: true,
      deleting: { $ne: true },
      $or: [
        { 'cadence.at': { $exists: true }, nextRunAt: unarmed },
        { 'cadence.at': past, nextRunAt: rearmed },
        { endsAt: { $exists: true }, nextRunAt: unarmed },
        { endsAt: past, nextRunAt: rearmed },
        { maxRuns: { $exists: true }, nextRunAt: unarmed },
      ],
    };
  }

  /**
   * Ends a schedule that has no run left, and leaves one alone while a run of it is
   * still going, waits for an approval or is about to be dispatched: a disabled schedule would
   * stop that run. The run's own outcome ends the schedule then, and the engine's sweep any
   * that is left. For a schedule without an end this is one read that finds nothing.
   */
  async function finishSchedule(
    id: string,
    reason?: 'missed',
    runsUsed?: number,
  ): Promise<boolean> {
    return finish(id, reason, (row) => runsUsed == null || row.runsUsed === runsUsed);
  }

  /**
   * The same for a run that has just settled, which knows only that none is planned. A schedule
   * that got its last run back has one to plan, so with runs left the engine's sweep decides.
   */
  async function finishSettled(id: string, reason?: 'missed'): Promise<boolean> {
    return finish(
      id,
      reason,
      ({ maxRuns, runsUsed = 0 }) => maxRuns == null || runsUsed >= maxRuns,
    );
  }

  async function finish(
    id: string,
    reason: 'missed' | undefined,
    isOver: (row: Pick<ISchedule, 'maxRuns' | 'runsUsed'>) => boolean,
  ): Promise<boolean> {
    const now = new Date();
    const over: QueryFilter<ISchedule> = {
      $and: [
        { id, ...ended(now) },
        { $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }] },
      ],
    };
    const row = await Schedule()
      .findOne(over)
      .select('claimToken cadence maxRuns runsUsed runsUsedFor')
      .lean<ISchedule>();
    if (
      row == null ||
      !isOver(row) ||
      (await ScheduleRun().exists({
        scheduleId: id,
        $or: [
          { status: { $in: ACTIVE_RUN_STATUSES } },
          // Its count is still to be given back, by its own server or by the replay after a crash.
          { bookkept: false, scheduledFor: { $in: row.runsUsedFor ?? [] }, ...GIVEN_BACK },
        ],
      }))
    ) {
      return false;
    }
    /** A repeating schedule that is over had its runs, whatever became of the last one. */
    const only = reason && row.cadence != null && 'at' in row.cadence;
    const result = await Schedule().updateOne(
      // A run that began since the read above has rotated the token.
      {
        ...over,
        claimToken: row.claimToken ?? { $exists: false },
        // Nor one that was given back since.
        ...(row.maxRuns != null && { runsUsed: row.runsUsed ?? { $exists: false } }),
      },
      {
        $set: { enabled: false, finishedAt: now, ...(only && { disabledReason: reason }) },
        $unset: { slot: 1, 'origin.place': 1, nextRunAt: 1, leaseUntil: 1, leaseBy: 1 },
      },
    );
    return result.modifiedCount > 0;
  }

  async function getEndedSchedules(limit: number): Promise<ISchedule[]> {
    return Schedule()
      .find({ ...ended(new Date()), 'lastRun.status': { $ne: 'requires_action' } })
      .limit(limit)
      .lean<ISchedule[]>();
  }

  async function getFinishedSchedules(
    before: Date,
    limit: number,
  ): Promise<Array<Pick<ISchedule, 'id' | 'user'>>> {
    return Schedule()
      .find({ finishedAt: { $lte: before }, deleting: { $ne: true } })
      .select('id user')
      .limit(limit)
      .lean<Array<Pick<ISchedule, 'id' | 'user'>>>();
  }

  /** Soft-deleted schedules awaiting erasure (drained of active runs). ROUND-ROBIN
   *  on the last sweep attempt (never-attempted first): an unsorted window re-served
   *  the same first rows every pass, so a batch of undrainable rows (live runs or
   *  leases) starved every row behind it out of the sweep indefinitely. */
  async function getDeletingSchedules(limit: number): Promise<ISchedule[]> {
    return Schedule()
      .find({ deleting: true, erased: { $ne: true } })
      .sort({ eraseAttemptedAt: 1 })
      .limit(limit)
      .lean<ISchedule[]>();
  }

  /** Stamps deleting rows as attempted so the erasure window rotates. Bookkeeping
   *  only: never touches `updatedAt`. */
  async function markEraseAttempted(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    await Schedule().updateMany(
      { id: { $in: ids }, deleting: true },
      { $set: { eraseAttemptedAt: new Date() } },
      { timestamps: false },
    );
  }

  /** Resolves the schedule a prior create attempt with this idempotency key committed,
   *  including one already soft-deleted (a retry must see its key as claimed while the
   *  row drains, mirroring the unique index, which deliberately spans deleting rows). */
  async function getScheduleByClientRequestId(
    userId: string | Types.ObjectId,
    clientRequestId: string,
  ): Promise<ISchedule | null> {
    return Schedule().findOne({ user: userId, clientRequestId }).lean<ISchedule>();
  }

  /** Ids of an owner's soft-deleted schedules, for a lazy erase retry on a read path
   *  in topologies that run no reconciler. Projected to ids: the caller only re-drives
   *  eraseScheduleIfDrained, and the rows carry prompt text this need not load. */
  async function getDeletingScheduleIds(
    userId: string | Types.ObjectId,
    limit: number,
  ): Promise<string[]> {
    // Least-recently-attempted first (missing sorts before any date), for the same
    // reason the erasure sweep rotates: an unsorted `.limit()` window pins the same
    // stuck rows forever once the owner has more deleting rows than the limit, and
    // the ones beyond it never get their deletion re-driven. Callers stamp
    // markEraseAttempted after each attempt to rotate the window.
    const rows = await Schedule()
      .find({ user: userId, deleting: true, erased: { $ne: true } })
      .sort({ eraseAttemptedAt: 1 })
      .select('id')
      .limit(limit)
      .lean<Array<Pick<ISchedule, 'id'>>>();
    return rows.map((row) => row.id);
  }

  /**
   * Erases a soft-deleted schedule and its runs ONLY once it has fully drained, so a
   * live loopback generation's evidence is never destroyed out from under it. Drained
   * means BOTH: (a) no run is active, and (b) no LIVE lease is held. The lease check
   * is essential — a worker can have CLAIMED the schedule but not yet inserted its
   * `started` reservation (or be mid-rollback of one); erasing in that window would
   * let the worker then insert a ghost row against a gone schedule that it can no
   * longer prove it owns. Returns whether it erased.
   */
  /** The ONLY fields an erasure tombstone keeps: replay-detection identity plus the
   *  flags that keep it inert to sweeps and resolvable by the create replay path. */
  const TOMBSTONE_IDENTITY_FIELDS = new Set([
    '_id',
    '__v',
    'id',
    'user',
    'tenantId',
    'clientRequestId',
    'clientRequestDigest',
    'deleting',
    'erased',
    'erasedAt',
    'enabled',
    'createdAt',
    'updatedAt',
  ]);

  async function eraseScheduleIfDrained(id: string): Promise<boolean> {
    // A live lease (leaseUntil in the future) means a worker still holds the claim.
    // Worker clock, DocumentDB-portable: `$gt` matches neither missing nor null, so a
    // released lease reads as drained. Skew margin: a lease reads as live until
    // MARGIN past its expiry, so a clock-ahead erasure worker cannot destroy a row a
    // skew-behind holder still legitimately claims.
    const deleting = await Schedule()
      .findOne({ id })
      .select('_id leaseUntil deleting')
      .lean<Pick<ISchedule, 'leaseUntil' | 'deleting'>>();
    // A peer already erased this row. Do not touch orphan or unrelated run history.
    if (deleting == null) return true;
    if (deleting.deleting !== true) return false;
    if (
      deleting.leaseUntil != null &&
      deleting.leaseUntil.getTime() > Date.now() - LEASE_SKEW_MARGIN_MS
    ) {
      return false;
    }
    const active = await ScheduleRun()
      .findOne({
        scheduleId: id,
        $or: [{ status: { $in: ACTIVE_RUN_STATUSES } }, { fixedScheduleTarget: { $exists: true } }],
      })
      .select('_id')
      .lean();
    if (active != null) {
      return false;
    }
    await ScheduleRun().deleteMany({ scheduleId: id });
    // Rows carrying a create-idempotency key leave a content-free TOMBSTONE instead
    // of vanishing: a create whose response was lost retries with the same key, and
    // if the owner deleted the schedule before that retry arrived, a hard delete
    // would let the retry recreate the recurring work they just removed. The
    // tombstone keeps only the identity fields (key, digest, owner) for a bounded
    // window (TTL on erasedAt); the replay path answers "deleted" against it.
    // ALLOWLIST, not a blocklist: everything except the replay-detection identity
    // is unset, derived from the live schema paths so a field added later (tools,
    // cron, anything) cannot silently survive into the tombstone. The deletion path
    // promises that ONLY the idempotency identity remains.
    const contentFields = [
      ...new Set(Object.keys(Schedule().schema.paths).map((path) => path.split('.')[0])),
    ].filter((field) => !TOMBSTONE_IDENTITY_FIELDS.has(field));
    const tombstoned = await Schedule().updateOne(
      { id, deleting: true, clientRequestId: { $exists: true } },
      {
        $set: { erased: true, erasedAt: new Date(), enabled: false },
        $unset: Object.fromEntries(contentFields.map((field) => [field, 1])),
        // Not a config edit; the tombstone must not surface in updated-time listings.
      },
      { timestamps: false, overwriteImmutable: true },
    );
    if (tombstoned.matchedCount === 0) {
      await Schedule().deleteOne({ id, deleting: true });
    }
    return true;
  }

  /** Cascade for account deletion: removes a user's schedules and their runs. */
  async function deleteSchedulesByUser(userId: string | Types.ObjectId): Promise<void> {
    // Delete RUNS before SCHEDULES so a partial failure is retryable: both are
    // user-scoped and idempotent, so a crash after the runs delete leaves the
    // schedules for a retry to re-delete (deleting schedules first would orphan the
    // runs — a re-run finds no schedules and never removes the leftover run rows).
    await ScheduleRun().deleteMany({ user: userId });
    await Schedule().deleteMany({ user: userId });
  }

  return {
    admitFixedScheduleRun,
    declineFixedScheduleRun,
    releaseDeclinedScheduleHold,
    cancelFixedScheduleRun,
    bindFixedScheduleGeneration,
    getFixedScheduleAnchor,
    claimFixedScheduleJob,
    bindFixedScheduleJob,
    getFixedScheduleJob,
    fenceFixedSchedulePauseForDeletion,
    hasFixedScheduleHoldForUser,
    findFixedSchedulePause,
    findFixedScheduleOccurrence,
    releaseFixedScheduleStop,
    beginFixedScheduleStop,
    bindFixedScheduleStop,
    acknowledgeFixedScheduleStop,
    recoverFixedScheduleStop,
    recordFixedScheduleDrain,
    recordFixedSchedulePause,
    getScheduleHoldsForRelease,
    releaseSettledScheduleHold,
    ensureScheduleIndexes,
    createSchedule,
    createScheduleWithSlot,
    updateScheduleById,
    updateScheduleWithSlot,
    finishSchedule,
    getEndedSchedules,
    getFinishedSchedules,
    deleteUnarmedSchedule,
    getScheduleById,
    getSchedulesByUser,
    resumeSchedule,
    countSchedulesByUser,
    getDueSchedules,
    claimDueSchedule,
    acquireManualRunLease,
    acquireResumeLease,
    consumeResumeLease,
    releaseLease,
    deferSchedule,
    decideScheduleWait,
    releaseLeaseByHolder,
    revalidateClaim,
    takeRun,
    returnRun,
    advanceSchedule,
    markCapacityFull,
    recordPendingMissed,
    recordPassedOver,
    getSchedulesWithPendingMissed,
    disableSchedule,
    insertScheduleRun,
    reserveStartedRun,
    getCapacityOccupancy,
    requestRunAbort,
    persistResolvedProject,
    getScheduleRunProject,
    getScheduleRunMCP,
    getScheduleConversationMCP,
    getScheduleConversationOrigin,
    getScheduleRunAbortState,
    getScheduleMCPCompletionState,
    recordMCPToolAuthFailure,
    markRunResumeClaimed,
    releaseRunResumeClaim,
    markRunAbortPersisted,
    setRunFireDetails,
    countActiveRuns,
    deleteScheduleRun,
    markScheduleDeleting,
    getActiveRunsForSchedule,
    getActiveRunsForUser,
    getScheduledChat,
    listScheduleRunHistory,
    suspendUserSchedulesForDeletion,
    restoreUserSchedulesFromDeletion,
    getDeletingSchedules,
    markEraseAttempted,
    getScheduleByClientRequestId,
    getDeletingScheduleIds,
    getUnarmedSchedules,
    armSchedule,
    eraseScheduleIfDrained,
    deleteSchedulesByUser,
    getUnbookkeptRuns,
    finalizeBookkeeping,
    recordRunOutcome: async (params) => {
      await recordRunOutcome(params);
    },
    recordPrivateFixedOutcome: async (params) => (await recordRunOutcome(params, true)) !== false,
    recordFixedExpiryOutcome: async (params) => (await recordRunOutcome(params, true)) !== false,
    recordSkippedRun,
    getRunsForReconciliation,
    markRunsReconciled,
  };
}
