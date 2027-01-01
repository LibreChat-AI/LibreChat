import type {
  CodeWorkspaceSelection,
  RunGrantFailureReason,
  ScheduleRunStatus,
  RunMissedReason,
  ScheduleTarget,
  ScheduleDisabledReason,
  TStructuredCadence,
  TScheduleOrigin,
  TCronCadence,
  ScheduleWaitAction,
  ToolNeeds,
} from 'librechat-data-provider';
import type { ScheduledMCPEnrollment } from 'librechat-data-provider';
import type { ScheduleMCPOutcome } from 'librechat-data-provider';
import type { Document, Types } from 'mongoose';

export interface ScheduleHoldRef {
  scheduleId: string;
  scheduledFor: Date;
  userId: string;
  tenantId?: string;
  conversationId: string;
}

export interface FixedScheduleJob {
  streamId: string;
  anchorMessageId: string;
  createdAt: number;
  checkpointNamespace: string;
  pausedActionId?: string;
  initialProviderExecutionId?: string;
}

export type FixedScheduleGeneration = ScheduleHoldRef & { createdAt: number };
export type FixedScheduleDrain = FixedScheduleGeneration & { providerExecutionId: string };
export type FixedSchedulePrivateDrain = FixedScheduleDrain & {
  streamId: string;
  checkpointNamespace: string;
};
export type FixedScheduleStopTarget = FixedSchedulePrivateDrain & { actionId?: string };
export type FixedSchedulePause = FixedSchedulePrivateDrain & { actionId: string };
/** The claim uses a fresh attempt ID as the next provider execution ID. */
export type FixedScheduleResume = FixedSchedulePause & { attempt: string };
export type FixedScheduleStop = FixedScheduleDrain & { attempt: string };

/**
 * A cadence as it is stored. A single run at one moment is a yearly cron expression for that
 * moment plus the moment itself, `at`: a replica from before one-time schedules reads the
 * expression and still runs it on time, where a frequency it did not know would make it turn
 * the schedule off.
 */
export type StoredCadence = TStructuredCadence | (TCronCadence & { at?: Date });

export interface ScheduleMCPWait {
  scheduledFor: Date;
  until: Date;
  servers: string[];
  decision?: ScheduleWaitAction;
}

export interface ISchedule {
  _id?: Types.ObjectId;
  id: string;
  user: Types.ObjectId;
  tenantId?: string;
  name: string;
  prompt: string;
  agent_id: string;
  cadence: StoredCadence;
  timezone: string;
  target: ScheduleTarget;
  targetConversationId?: string;
  /** Chat project every run's conversation is filed under. Re-validated at each
   *  fire; a pinned operator project (interface.schedules.projectId) overrides it. */
  chatProjectId?: string;
  codeWorkspaces?: CodeWorkspaceSelection[] | null;
  file_ids?: string[];
  tools?: string[];
  mcpConsent?: ScheduledMCPEnrollment;
  /** Set when the owner edits a schedule they never authorized: its MCP tools then need a grant. */
  mcpConsentRequired?: boolean;
  cron?: string;
  enabled: boolean;
  /** Run only while every MCP server the agent uses is ready. Unset, one that is not is left out. */
  mcpStrict?: boolean;
  disabledReason?: ScheduleDisabledReason;
  /** The last moment a repeating schedule may run. */
  endsAt?: Date;
  /** The first moment a repeating schedule may run. */
  startsAt?: Date;
  /** How many runs a repeating schedule has. */
  maxRuns?: number;
  /** How many of `maxRuns` have started, and the latest occurrences among them. */
  runsUsed?: number;
  runsUsedFor?: Date[];
  /** Set once no run is left, which also gives the schedule's place back. */
  finishedAt?: Date;
  /** The chat an agent made the schedule from, and the place it takes among that chat's
   *  unfinished ones. */
  origin?: TScheduleOrigin & { place?: number };
  /** The person chose no tools for its runs as they allowed it. A grant made later ends that. */
  toolless?: boolean;
  /** The tools its agent asked for that the person has not turned down. Asking allows nothing. */
  needs?: ToolNeeds;
  nextRunAt?: Date;
  leaseUntil?: Date;
  leaseBy?: string;
  claimToken?: string;
  /** Owner-config generation; bumped only by an owner edit. */
  configRevision?: number;
  deleting?: boolean;
  /** Reversible account-deletion suspension. Set at quiesce under a per-attempt token
   *  that snapshots the pre-suspension enabled/next-run state, so a deletion that is
   *  later cancelled restores exactly this row (fenced to its token) instead of leaving
   *  a live user with silently disabled schedules. Distinct from `deleting`, which marks
   *  a row for erasure. */
  deletionSuspension?: {
    token: string;
    enabled: boolean;
    nextRunAt?: Date;
  };
  erased?: boolean;
  erasedAt?: Date;
  slot?: number;
  /** Client-supplied idempotency key of the create that produced this row. */
  clientRequestId?: string;
  /** Digest of the ORIGINAL create payload, stamped at insert and never edited.
   *  Replay matching compares against this rather than mutable schedule state, so a
   *  PATCH landing between the first attempt and its retry cannot fail the retry. */
  clientRequestDigest?: string;
  /** When an erasure sweep last attempted this soft-deleted row; orders the sweep
   *  window so undrainable rows cannot starve the ones behind them. */
  eraseAttemptedAt?: Date;
  pendingMissed?: PendingMissedRun[];
  capacityFullAt?: Date;
  /** The latest stretches over which passes kept finding every run place taken. */
  capacityWaits?: CapacityWait[];
  /** The due run waits for a server until then, and is not claimed before. */
  recheckAt?: Date;
  /** Until then a server of v0.9.0, which knows no start and no `maxRuns`, claims nothing. */
  retryAt?: Date;
  /** What the run due at `scheduledFor` waits for, and what its owner decided meanwhile. */
  mcpWait?: ScheduleMCPWait;
  lastRun?: {
    conversationId?: string;
    status: ScheduleRunStatus;
    error?: string;
    mcp?: ScheduleMCPOutcome[];
    /** Set when a person stopped the run. */
    stopped?: true;
    firedAt: Date;
    /** The OCCURRENCE this projection came from; orders the card against delayed
     *  outcomes (a resumed pause, a reconciler replay) arriving after a newer run. */
    scheduledFor?: Date;
  };
  runCount: number;
  failureCount: number;
  balanceSkipCount: number;
  countedFor?: Date[];
  /** Newest occurrence applied to the streak counters; orders them like the card. */
  countersAsOf?: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

/** An occurrence given up for lateness, waiting for its run row. */
export type PendingMissedRun = {
  scheduledFor: Date;
  reason: RunMissedReason;
  revision?: number;
};

export type CapacityWait = { from: Date; to: Date };

/** An occurrence passed over when a late one started, and why: the run before it was still
 *  waiting for a place, or nothing started it in time. */
export type PassedOccurrence = {
  scheduledFor: Date;
  reason: 'previous_waiting' | 'not_started';
};

export interface IScheduleDocument extends Omit<ISchedule, 'id' | '_id'>, Document {
  id: string;
}

export interface IScheduleRun {
  mcp?: ScheduleMCPOutcome[];
  _id?: Types.ObjectId;
  /** The schedule's id. Every schedule row holds it; a row of another kind holds none, and
   *  the schedule methods never read one (their queries name `kind: null`). */
  scheduleId: string;
  /** Whose run the row records, where that is not a schedule. */
  kind?: 'subscription';
  /** That subject's id, on a row that holds a `kind`. */
  subject?: string;
  user: Types.ObjectId;
  tenantId?: string;
  scheduledFor: Date;
  firedAt?: Date;
  conversationId?: string;
  /** Fixed destination, retained independently of public outcome projection until released. */
  fixedScheduleTarget?: string;
  /** Private registry for an occurrence, distinct from its destination conversation. */
  fixedJob?: Partial<FixedScheduleJob>;
  fixedScheduleAdmission?: 'pending' | 'acquiring' | 'admitted' | 'never_started';
  /** Opaque capability for the admitted creator's pre-create refusal. */
  fixedScheduleCreator?: string;
  /** Exact destination for cancellation replay, even after hold cleanup. */
  fixedScheduleCancelledTarget?: string;
  /** Owner drain observed during a pause; not a terminal certificate. */
  fixedPausedDrainExecution?: string;
  fixedDrainExecution?: string;
  checkpointNamespace?: string;
  status: ScheduleRunStatus;
  error?: string;
  /** Why the run went without tools its agent has. */
  withheld?: RunGrantFailureReason;
  /** Deterministic durable-trigger delivery key for this occurrence, stamped at
   *  reservation (before enqueue). Lets reconciliation read the delivery's live/dead
   *  state instead of orphan-settling a jobless run that is merely deferred (Retry-After)
   *  or that dead-lettered before a generation ever started. */
  deliveryKey?: string;
  /** The destination project THIS occurrence actually used, recorded at reservation
   *  because the schedule-level value can move on (an operator pin redirects later
   *  fires, and a paused run does not block them), leaving the row describing a project
   *  this occurrence's conversation was never filed under.
   *
   *  ALWAYS written, `null` for a deliberately unscoped occurrence: an absent key means
   *  "this row predates the field", which is a different thing from "this run had no
   *  project" and must not be validated as if it were. */
  chatProjectId?: string | null;
  droppedFileIds?: string[];
  durationMs?: number;
  bookkept?: boolean;
  /** Set only by terminal writes; the retention TTL index expires on this field. */
  settledAt?: Date;
  /** Global concurrency slot held while `started`. */
  capacitySlot?: number;
  /** A started row used only to durably settle admission failure bookkeeping. It
   * never dispatched generation work and therefore does not consume capacity. */
  admissionOnly?: boolean;
  /** False while a manual subscription reservation is awaiting its hourly debit. */
  manualAdmitted?: boolean;
  /** When an abort was requested; capacity is held until settlement is confirmed. */
  abortRequestedAt?: Date;
  /** Who requested the abort: the interactive Stop route ('stop', which persists a
   *  partial response before the run may settle) or a deletion path ('deletion'). */
  abortSource?: 'stop' | 'deletion';
  /** Stamped by the interactive Stop route once every write it makes (checkpoint
   *  prune, partial-response save) has landed; the generation owner defers its
   *  terminal settlement until this appears so the run can never leave the active
   *  set while the route is still persisting. */
  abortPersistedAt?: Date;
  fixedStopAttempt?: string;
  /** Provider segment selected by the winning abort transition. */
  fixedStopExecution?: string;
  fixedStopAcknowledged?: string;
  /** The schedule's configRevision at claim time. */
  configRevision?: number;
  /** When reconciliation last examined this row; rotates each bounded non-terminal
   *  window so no abandoned row can starve behind a full batch of live runs. */
  reconciledAt?: Date;
  jobCreatedAt?: Date;
  counted?: boolean;
  /**
   * Where an event subscription's run posts its answer back, and how that went. Written with
   * the run's row when its subscription replies; `state` is set once, by the one writer whose
   * conditional update claimed it, so a replay or a second replica posts nothing.
   */
  reply?: IScheduleRunReply;
  /** Concrete event item used for Stop, even on runs that cannot post a reply. */
  stopItem?: string;
  /** A person asked the item an event subscription's run answers to stop, while it ran. */
  stopRequested?: boolean;
  stopRequestedAt?: Date;
  resumeClaimedAt?: Date;
  fixedResumeAttempt?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

/** See `IScheduleRun.reply`. */
export interface IScheduleRunReply {
  /** The item the event was about, as its provider's stored key, such as `github:pr:1#2`. */
  item: string;
  /** The comment thread a reply goes under, by the provider's id, when there is one. */
  thread?: string;
  /** Absent until someone claims the reply; then `sending`, and `sent` or `failed`. */
  state?: 'sending' | 'sent' | 'failed';
  /** For `failed`, a stable code: see `SubscriptionRunReply`. */
  code?: string;
  /** When the state last moved. */
  at?: Date;
}

export interface IScheduleRunDocument extends Omit<IScheduleRun, '_id'>, Document {}
