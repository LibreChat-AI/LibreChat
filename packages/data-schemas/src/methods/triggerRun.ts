import {
  isScheduleMCPAuthorizationFailure,
  runGrantFailureReasonSchema,
  mergeScheduleMCPReceipts,
} from 'librechat-data-provider';
import type {
  RunGrantFailureReason,
  ScheduleMCPOutcome,
  ScheduleRunStatus,
} from 'librechat-data-provider';
import type { Model, QueryFilter, QueryOptions } from 'mongoose';
import type {
  TriggerRun,
  TriggerRunRef,
  TriggerRunRow,
  TriggerRunSkip,
  EventRunSkip,
  TriggerRunScope,
  TriggerRunClaim,
  TriggerRunPause,
  ScheduleRunRef,
  RecordedRunRef,
  TriggerRunOrigin,
  TriggerRunBinding,
  TriggerRunDetails,
  TriggerRunOutcome,
  TriggerRunSettlement,
  TriggerRunBlocked,
  TriggerRunUnrecorded,
  TriggerRunExpectation,
  TriggerRunReservation,
  TriggerRunGeneration,
} from '~/types/triggerRun';
import type {
  FixedScheduleDrain,
  FixedSchedulePrivateDrain,
  FixedScheduleResume,
  IScheduleRunDocument,
  IScheduleRunReply,
  IScheduleRun,
} from '~/types/schedule';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { runAsSystem } from '~/config/tenantContext';
import { leavesIndexes } from '~/utils/retry';
import logger from '~/config/winston';

/** A verified connection's immutable subscription IDs and the original Stop event time. */
export interface EventStopScope {
  subjects: readonly string[];
  tenantId?: string;
  item: string;
  cutoff: number;
}

export const DUPLICATE_KEY = 11000;

/** Statuses that occupy a subject's live capacity and block another of its runs. */
export const ACTIVE_RUN_STATUSES: ScheduleRunStatus[] = ['started', 'requires_action'];

/**
 * Age past which an unresolved interactive-stop attempt is presumed dead and its
 * per-run serialization claim becomes takeable again. Mirrors the api layer's
 * ABORT_OWNER_PRESUMED_ALIVE_MS — one presumption, two enforcement points.
 */
const ABORT_STAMP_STALE_MS = 30 * 60_000;

export type DuplicateKeyError = {
  code?: number;
  keyPattern?: Record<string, number>;
  errmsg?: string;
  message?: string;
};

/** One unique index a duplicate-key error can name: its fields and its deployed name. */
type Unique = { fields: readonly string[]; name: string };

/**
 * Whether a duplicate-key error was raised by one of the indexes given. The fields are compared
 * as a set, since a rule can be kept under more than one key order, unless `ordered` asks for
 * the one index whose key is in that order: the server lists a key pattern in its index's order.
 * DocumentDB can omit keyPattern; the deployed index names are the fallback.
 */
function matchesRunDuplicate(error: unknown, indexes: readonly Unique[], ordered = false): boolean {
  const err = error as DuplicateKeyError;
  if (err?.code !== DUPLICATE_KEY) {
    return false;
  }
  const keyPattern = err.keyPattern;
  if (keyPattern != null) {
    const keys = Object.keys(keyPattern);
    return indexes.some(
      ({ fields }) =>
        keys.length === fields.length &&
        fields.every((field, at) =>
          ordered ? keys[at] === field : Object.prototype.hasOwnProperty.call(keyPattern, field),
        ),
    );
  }
  const message = err.errmsg || err.message;
  const name = typeof message === 'string' ? /\bindex:\s+(\S+)/.exec(message)?.[1] : undefined;
  return name != null && indexes.some((index) => index.name === name);
}

/**
 * The run indexes earlier releases declared, as they were deployed. Each holds a schedule rule
 * on every row, so a row with no `scheduleId`, as a subscription's is, is held to it as a null.
 */
const RETIRED: readonly Unique[] = [
  { fields: ['scheduleId', 'scheduledFor'], name: 'scheduleId_1_scheduledFor_1' },
  { fields: ['scheduleId'], name: 'scheduleId_1' },
];
const RETIRED_RUN_INDEXES = RETIRED.map(({ name }) => name);

/** The server's code for a drop that names an index the collection does not have. */
const INDEX_NOT_FOUND = 27;

/** How long a process waits after a refused drop before it asks for one again. */
const RETIRE_RETRY_MS = 60_000;

/**
 * The schedule rules, each under the schedule-only index that holds it and under the index
 * earlier releases held it by. The earlier pair stays until an event subscription first writes
 * a run, a drop the database refuses leaves it, and a replica still on a release that declares
 * it builds it again when it restarts. Where both stand the server names the one built first,
 * so a conflict under either name is the same rule.
 */
const OCCURRENCE: readonly Unique[] = [
  RETIRED[0],
  { fields: ['scheduledFor', 'scheduleId'], name: 'occurrence' },
];
const ACTIVE: readonly Unique[] = [
  RETIRED[1],
  { fields: ['scheduleId', 'status'], name: 'active' },
];

/** A duplicate-key error whose conflict is the occurrence rule: one row per occurrence. */
function isOccurrenceDuplicate(error: unknown): boolean {
  return matchesRunDuplicate(error, OCCURRENCE);
}

/** A duplicate-key error whose conflict is the single-active-run rule. */
function isActiveRunConflict(error: unknown): boolean {
  return matchesRunDuplicate(error, ACTIVE);
}

/** A duplicate-key error raised by an index earlier releases declared, told from the
 *  schedule-only index on the same fields by its key order. */
function isRetiredRunConflict(error: unknown): boolean {
  return matchesRunDuplicate(error, RETIRED, true);
}

/** A duplicate-key error whose conflict is the one-row-per-delivery partial index. */
function isDeliveryDuplicate(error: unknown): boolean {
  return matchesRunDuplicate(error, [{ fields: ['deliveryKey'], name: 'deliveryKey_1' }]);
}

/** A duplicate-key error whose conflict is the GLOBAL {capacitySlot} cap index. */
function isCapacitySlotConflict(error: unknown): boolean {
  return matchesRunDuplicate(error, [{ fields: ['capacitySlot'], name: 'capacitySlot_1' }]);
}

/** An index as the collection lists it. */
type Listed = { key?: Record<string, unknown>; unique?: boolean; partialFilterExpression?: object };

/**
 * Whether an index would hold a row with no `scheduleId` to a schedule rule: a unique index on
 * `scheduleId` whose filter does not require one, as the two that earlier releases declared
 * are. A subscription's row has no `scheduleId`, so under such an index it would collide, as a
 * null, with every other row that has none.
 */
function holdsUnscheduled(index: Listed): boolean {
  const filter = index.partialFilterExpression as Record<string, unknown> | undefined;
  return index.unique === true && index.key?.scheduleId != null && filter?.scheduleId == null;
}

type Field = keyof TriggerRun;
/** A row as one field's reader sees it: the read selected that field's columns. */
type Row = IScheduleRun;

/**
 * Whether a person stopped the run: in its chat, or on the item it answered, there also before
 * it began. A server going down, a deletion or a later turn leaves none of these marks.
 */
export function stoppedByPerson(
  row: Pick<IScheduleRun, 'status' | 'error' | 'abortSource' | 'stopRequested'>,
): boolean {
  if (row.status === 'refused') return row.error === 'stopped';
  return row.status === 'interrupted' && (row.abortSource === 'stop' || row.stopRequested === true);
}

/** The stored columns each field of a run is read from. */
const columns: Record<Field, string> = {
  subject: 'scheduleId',
  delivery: 'scheduledFor deliveryKey',
  owner: 'user',
  tenantId: 'tenantId',
  status: 'status',
  conversationId: 'conversationId',
  manualAdmitted: 'manualAdmitted',
  chatProjectId: 'chatProjectId',
  mcp: 'mcp',
  error: 'error',
  withheld: 'withheld',
  firedAt: 'firedAt',
  settledAt: 'settledAt',
  revision: 'configRevision',
  abortRequestedAt: 'abortRequestedAt',
  abortSource: 'abortSource',
  abortPersistedAt: 'abortPersistedAt',
  jobCreatedAt: 'jobCreatedAt',
  stopItem: 'stopItem',
  stopped: 'status error abortSource stopRequested',
  reply: 'reply',
};

/**
 * Where a subscription's row holds its subject. Its `scheduleId` is the delivery's key, so
 * the subject is read from `subject`, which only a row of that kind holds.
 */
const delivered: Partial<Record<Field, string>> = { subject: 'subject' };

const read: { [K in Field]: (row: Row) => TriggerRun[K] | undefined } = {
  subject: (row) =>
    row.subject != null
      ? { kind: 'subscription', id: row.subject }
      : { kind: 'schedule', id: row.scheduleId },
  delivery: (row) => ({
    at: row.scheduledFor,
    ...(row.deliveryKey != null && { key: row.deliveryKey }),
  }),
  owner: (row) => String(row.user),
  tenantId: (row) => row.tenantId,
  status: (row) => row.status,
  conversationId: (row) => row.conversationId,
  manualAdmitted: (row) => row.manualAdmitted,
  chatProjectId: (row) => row.chatProjectId,
  mcp: (row) => row.mcp,
  error: (row) => row.error,
  withheld: (row) => row.withheld,
  firedAt: (row) => row.firedAt,
  settledAt: (row) => row.settledAt,
  revision: (row) => row.configRevision,
  abortRequestedAt: (row) => row.abortRequestedAt,
  abortSource: (row) => row.abortSource,
  abortPersistedAt: (row) => row.abortPersistedAt,
  jobCreatedAt: (row) => row.jobCreatedAt,
  stopItem: (row) => row.stopItem,
  stopped: (row) => (stoppedByPerson(row) ? true : undefined),
  // Where a reply goes is the run's own business; an owner's read is told how it went.
  reply: (row) =>
    row.reply?.state == null
      ? undefined
      : { state: row.reply.state, ...(row.reply.code != null && { code: row.reply.code }) },
};

function set<K extends Field>(run: Partial<TriggerRun>, field: K, row: Row): void {
  const value = read[field](row);
  if (value !== undefined) run[field] = value;
}

/** A stored `null` is kept and a missing column is left out, so the two stay distinct. */
function view<K extends Field>(row: Row, fields: readonly K[]): Pick<TriggerRun, K> {
  const run: Partial<TriggerRun> = {};
  for (const field of fields) set(run, field, row);
  // The projection named exactly these fields, and a row always holds the required ones.
  return run as Pick<TriggerRun, K>;
}

const project = (fields: readonly Field[], at: object): string =>
  fields.map((field) => ('kind' in at && delivered[field]) || columns[field]).join(' ');

/** The two columns that name a schedule's row. */
type Occurrence = Pick<IScheduleRun, 'scheduleId' | 'scheduledFor'>;
/** The columns a subscription's row is found by: its kind, its subject and its delivery. */
type Delivered = Required<Pick<IScheduleRun, 'kind' | 'subject' | 'deliveryKey'>>;
type Place = Occurrence | Delivered;

/**
 * The columns a run's row is found by, or nothing for a ref no row is kept under. A
 * schedule's run is its schedule and the time of its event. A subscription's is its delivery,
 * since two of its deliveries can carry one event time: the kind is named so the lookup stays
 * inside the index that holds one row per delivery, and the subject so a key filed under
 * another subscription never answers.
 */
function where(ref: TriggerRunRef): Place | null {
  if (ref.subject.kind === 'schedule') {
    return { scheduleId: ref.subject.id, scheduledFor: new Date(ref.delivery.event.occurredAt) };
  }
  if (ref.subject.kind !== 'subscription' || !ref.delivery.key) return null;
  return { kind: 'subscription', subject: ref.subject.id, deliveryKey: ref.delivery.key };
}

/**
 * A new row: the columns given, then the ones that name it. A schedule's row is named by its
 * schedule and the time of its event. A subscription's row holds no `scheduleId`, even one the
 * columns given name, so the schedule-only indexes leave it out; it takes the time of its
 * event as `scheduledFor`, as every row does.
 */
function fill(row: TriggerRunRow, ref: TriggerRunRef, at: Place): TriggerRunRow {
  if (!('kind' in at)) return { ...row, ...at };
  const { scheduleId: _scheduleId, ...rest } = row;
  return { ...rest, ...at, scheduledFor: new Date(ref.delivery.event.occurredAt) };
}

/**
 * What on a row refuses its run: a tool that found no authorization it could use unattended,
 * or a grant failure that is not replayed.
 */
const refusals = (): QueryFilter<IScheduleRun>[] => [
  { 'mcp.detail': 'unattended_auth_required' },
  {
    mcp: {
      $elemMatch: {
        reason: { $in: runGrantFailureReasonSchema.options },
        status: { $ne: 'ready' },
        automaticReplay: false,
      },
    },
  },
];

// Keep an acquiring or recovering reservation active and discoverable until its
// creator is admitted or cancellation has finished releasing the hold.
const fixedHoldPending = [
  { fixedScheduleAdmission: 'acquiring' as const },
  { fixedScheduleTarget: { $exists: true }, fixedScheduleCancelledTarget: { $exists: true } },
];

/**
 * Holds a recovery replay off a run a resume claimed after the replay's snapshot was taken,
 * while a claim older than the cutoff, left by a worker that died, can still be recovered.
 */
const unclaimed = (staleBefore?: Date): Record<string, unknown> =>
  staleBefore != null
    ? {
        $or: [{ resumeClaimedAt: { $exists: false } }, { resumeClaimedAt: { $lt: staleBefore } }],
      }
    : {};

/**
 * Holds a write to the row of the generation its caller names: the conversation, where it
 * names one, and when the job that runs the run was created. A caller that names none is not
 * held, as a schedule's is not.
 */
const generated = (generation?: TriggerRunGeneration): Record<string, unknown> =>
  generation == null
    ? {}
    : {
        jobCreatedAt: generation.jobCreatedAt,
        ...(generation.conversationId && { conversationId: generation.conversationId }),
      };

/**
 * The record a triggered run leaves, found by who the run acts for and the delivery that
 * started it. A read takes the fields to return and reads no other column. A write changes
 * the run's own row and nothing else: what a run's outcome means to its subject is not here.
 *
 * The record lives in the schedule run collection. A schedule's row holds its schedule's id
 * as `scheduleId` and the time of its delivery's event as `scheduledFor`; its delivery
 * carries both, so the pair names one row and the unique index on it answers the read. A
 * subscription's row holds `kind`, its subscription's id as `subject` and its delivery's key,
 * and the unique index on that key answers for it. Schedules and subscriptions record runs:
 * for a subject of any other kind, or a subscription's delivery with no key, there is no row
 * to find, and a write sends nothing and answers as it would for a run that is not on record.
 */
export type TriggerRuns = {
  /** The run a delivery started; `null` when none is on record. */
  get: <K extends Field>(
    ref: TriggerRunRef,
    fields: readonly K[],
  ) => Promise<Pick<TriggerRun, K> | null>;
  /**
   * The run that started a conversation, among one owner's runs of one subject; `null` when
   * none is on record. Should a conversation hold more than one, the latest fired stands.
   */
  byConversation: <K extends Field>(
    scope: TriggerRunScope,
    conversationId: string,
    fields: readonly K[],
  ) => Promise<Pick<TriggerRun, K> | null>;
  /**
   * Inserts the row of a run that is starting, which takes, when the row names one, a
   * capacity slot, and for a schedule its single active place. The database decides every
   * conflict in the insert itself; nothing is read first.
   */
  reserve: {
    (ref: ScheduleRunRef, row: TriggerRunRow): Promise<TriggerRunReservation>;
    (
      ref: TriggerRunRef,
      row: TriggerRunRow,
    ): Promise<TriggerRunReservation | TriggerRunUnrecorded | TriggerRunBlocked>;
  };
  /** Confirms the exact manual reservation whose hourly debit succeeded. */
  confirmManualAdmission: (
    ref: RecordedRunRef,
    generation: TriggerRunGeneration,
  ) => Promise<boolean>;
  /** Closes the subscription reservation that did not pass the hourly admission check. */
  declineAdmission: (
    ref: RecordedRunRef,
    status: 'skipped_cap' | 'refused',
    options: { generation?: TriggerRunGeneration; keepReply: boolean; stopped?: true },
  ) => Promise<boolean>;
  /** Adds what an accepted fire learned to the row it reserved, matched by its conversation. */
  detail: (ref: TriggerRunRef, details: TriggerRunDetails) => Promise<void>;
  /** Records why a run goes without tools its agent has. The first reason is kept. */
  withhold: (ref: TriggerRunRef, reason: RunGrantFailureReason) => Promise<void>;
  /**
   * Records that an abort was requested, without freeing the run's capacity: the run keeps
   * its place until its owner writes a terminal outcome. `false` when no active run is on
   * record; `'in_progress'` when another stop attempt is still unresolved.
   */
  abort: (
    ref: TriggerRunRef,
    source?: IScheduleRun['abortSource'],
  ) => Promise<boolean | 'in_progress'>;
  /** Records that everything a stop writes has landed, which lets the run settle. */
  abortSaved: (ref: TriggerRunRef) => Promise<void>;
  /** Moves a paused run back among the started ones, into the capacity slot given. */
  claim: (
    ref: TriggerRunRef,
    capacitySlot: number,
    fixed?: FixedScheduleResume,
  ) => Promise<TriggerRunClaim>;
  /** Undoes a claim while the run still holds the slot it claimed; `false` when it does not. */
  release: (
    ref: TriggerRunRef,
    capacitySlot: number,
    fixed?: FixedScheduleResume,
  ) => Promise<boolean>;
  /**
   * Moves a subscription's paused run back among the started ones, for the generation that
   * resumes it. A run already started is answered the same, so a resume whose pause never
   * reached the row goes on. Returns the matched row's reply destination if it has one, or
   * `null` when there is no matching active run. Schedules resume with `claim` instead.
   */
  resume: (
    ref: TriggerRunRef,
    generation: TriggerRunGeneration,
  ) => Promise<{ reply?: Pick<IScheduleRunReply, 'item' | 'thread'> } | null>;
  /**
   * Adds MCP receipts to a live run bound to the conversation given. `true` when they are on
   * the row, including a settled row that already holds every one of them.
   */
  receipt: (
    ref: TriggerRunRef,
    binding: TriggerRunBinding,
    receipts: ScheduleMCPOutcome[],
  ) => Promise<boolean>;
  /** Deletes a run's row, only while it still holds what is expected of it. */
  remove: (ref: TriggerRunRef, expected?: TriggerRunExpectation) => Promise<void>;
  /**
   * Moves an active run to paused and frees its capacity slot. `null` when no active run is
   * on record, when a receipt on the row refuses the run, when a resume holds the row, or
   * when the row is another generation's than the one named.
   */
  pause: (ref: TriggerRunRef, hold: TriggerRunPause) => Promise<TriggerRunOrigin | null>;
  /**
   * Writes what an active run ended as, with its receipts, and frees its capacity slot. A
   * receipt that refuses the run, given here or already on the row, ends it as an error
   * whatever was asked. The row is left marked as not yet settled with its subject: `settled`
   * clears the mark once the subject's own step has landed. `null` when no active run is on
   * record, a resume holds the row, or the row is another generation's than the one named.
   */
  finish: (
    ref: TriggerRunRef,
    outcome: TriggerRunOutcome,
    terminal?: FixedScheduleDrain | FixedSchedulePrivateDrain,
    requireFixedDrain?: true,
  ) => Promise<TriggerRunSettlement | null>;
  /**
   * Inserts the row of a run that never starts, marked as not yet settled with its subject.
   * A delivery that already has a row is answered from that row while it is the same skip,
   * so a retry repeats the subject's step; `null` when the row is anything else. A
   * subscription's row is `blocked` while the collection cannot hold it yet.
   */
  skip: {
    (ref: ScheduleRunRef, row: TriggerRunSkip): Promise<TriggerRunOrigin | null>;
    (ref: TriggerRunRef, row: EventRunSkip): Promise<TriggerRunOrigin | null | TriggerRunBlocked>;
  };
  /** Marks a run as settled with its subject, once the subject's own step has landed. */
  settled: (ref: TriggerRunRef, fixed?: boolean) => Promise<void>;
  /**
   * The latest runs of one subscription that belong to one owner, the latest fired first and
   * at most `limit`: started, ended, skipped and refused alike. Nothing for any other kind.
   */
  recent: (scope: TriggerRunScope, limit: number) => Promise<Array<Pick<TriggerRun, RecentField>>>;
  /**
   * The runs of one owner's subscription that these deliveries started, each answered under
   * the key it was asked for. A delivery a window gathered into another's turn has no run of
   * its own: it is answered with the run of the delivery it was gathered into. Nothing for any
   * other kind, or for a key no run is kept under.
   */
  delivered: (
    scope: TriggerRunScope,
    keys: readonly string[],
  ) => Promise<Array<{ key: string; run: Pick<TriggerRun, RecentField> }>>;
  /** Which of these deliveries have a subscription's run on record, whoever owns it. */
  onRecord: (keys: readonly string[]) => Promise<ReadonlySet<string>>;
  /**
   * Whether a subscription's row can be written here: `false` while the collection holds an
   * index that would hold the row to a schedule's rule and that its first write cannot drop,
   * when every write of one answers `blocked`. Read only: it drops nothing.
   */
  recorded: () => Promise<boolean>;
  /**
   * Makes the collection hold a subscription's row, as its first write otherwise does: for a
   * process that writes none itself, beside one whose login may not drop an index.
   */
  prepare: () => Promise<boolean>;
  /**
   * Claims the right to count a run into its subject's own tally, once: `true` for the one
   * caller whose write marked the row, `false` for every later one and for a ref no row is
   * kept under. Mark first, count after: a crash between the two leaves the run uncounted,
   * never counted twice.
   */
  count: (ref: TriggerRunRef) => Promise<boolean>;
  /**
   * Claims posting an ended run's answer back, once: the reply record and the run's
   * conversation for the one caller whose write moved the record to `sending`, `null` for
   * every later one, for a run that has not ended, and for a run with no reply to post. Claim
   * first, post after: a crash between the two leaves the reply unsent, never sent twice.
   */
  answering: (ref: TriggerRunRef) => Promise<TriggerRunAnswering | null>;
  /**
   * Marks every run still answering `item` as asked to stop, in one update, and reads them back
   * so their generations can be stopped. Their replies are not claimed: each run's own end
   * posts once, as always, and posts that it stopped. `answered` says whether the item's latest
   * eligible run already posted its reply, when none is running.
   */
  requestStop: (
    scope: EventStopScope,
  ) => Promise<{ running: TriggerRunStopping[]; answered: boolean }>;
  /** Records how posting a claimed reply went. Only a record still `sending` moves. */
  answered: (
    ref: TriggerRunRef,
    outcome: { state: 'sent'; code?: string } | { state: 'failed'; code: string },
  ) => Promise<void>;
  /**
   * A subscription's runs that someone has to finish, at most `limit` of each kind: ones still
   * active that fired before `before`, whose owner may have died, and ones that ended before
   * `before` but whose subscription's own step never landed. The least recently examined come
   * first, and each one returned is stamped as examined, so a row a sweep leaves alone goes
   * to the back. Reads every tenant's rows the caller's scope lets it read; a sweep reads them
   * as the system.
   */
  stranded: (
    kind: 'subscription',
    before: Date,
    limit: number,
  ) => Promise<Array<{ ref: RecordedRunRef; run: Pick<TriggerRun, StrandedField> }>>;
};

/** What an owner's read is handed of each of a subscription's latest runs. */
/** A claimed reply: where it goes, and the run's conversation and generation to read it from. */
export type TriggerRunAnswering = {
  reply: IScheduleRunReply;
  /** How the run ended, as its row holds it: what a reply is posted for, whoever claimed it. */
  status?: ScheduleRunStatus;
  /** A person asked the item to stop while the run was going: the item is told it stopped. */
  stopRequested?: boolean;
  conversationId?: string;
  /** When the run's generation was created, and when the run ended: its answer is between. */
  jobCreatedAt?: Date;
  settledAt?: Date;
};

/** A run answering an item that was asked to stop: the generation to stop, and its owner. */
export type TriggerRunStopping = {
  ref: RecordedRunRef;
  owner: string;
  tenantId?: string;
  conversationId?: string;
  jobCreatedAt?: Date;
};

type RecentField =
  | 'delivery'
  | 'status'
  | 'firedAt'
  | 'error'
  | 'withheld'
  | 'conversationId'
  | 'reply'
  | 'stopped'
  | 'manualAdmitted';
const RECENT: readonly RecentField[] = [
  'delivery',
  'status',
  'firedAt',
  'error',
  'withheld',
  'conversationId',
  'manualAdmitted',
  'reply',
  'stopped',
];

/** What a sweep is handed of a stranded run. */
type StrandedField =
  | 'status'
  | 'owner'
  | 'tenantId'
  | 'firedAt'
  | 'revision'
  | 'conversationId'
  | 'jobCreatedAt'
  | 'manualAdmitted';
const STRANDED: readonly StrandedField[] = [
  'status',
  'owner',
  'tenantId',
  'firedAt',
  'revision',
  'conversationId',
  'jobCreatedAt',
  'manualAdmitted',
];

export function createTriggerRuns(mongoose: typeof import('mongoose')): TriggerRuns {
  const Run = () => mongoose.models.ScheduleRun as Model<IScheduleRunDocument>;

  /** Set once the collection is known to hold a subscription's row, until a write finds an
   *  index an earlier release declared built again. */
  let open = false;
  /** The check under way, which concurrent writes share. */
  let checking: Promise<boolean> | undefined;
  /** When a drop was last refused: the next waits out `RETIRE_RETRY_MS`. */
  let refusedAt = Number.NEGATIVE_INFINITY;
  /** Whether the last drop this process asked for was refused. */
  let rejected = false;
  /** Whether this process has dropped a retired index, so another drop means one was rebuilt. */
  let dropped = false;

  const listed = async (): Promise<Array<Listed & { name?: string }>> =>
    (await Run().listIndexes()) as Array<Listed & { name?: string }>;

  /** Drops one run index by name. One already gone, as when a peer dropped it first, is the
   *  outcome asked for. */
  async function drop(name: string): Promise<void> {
    try {
      // eslint-disable-next-line no-restricted-syntax -- Index DDL; tenant isolation scopes reads and writes, not index drops.
      await Run().collection.dropIndex(name);
    } catch (error) {
      // Newer servers may already acknowledge a missing index; older ones return IndexNotFound.
      if (
        typeof error !== 'object' ||
        error == null ||
        (!('code' in error && error.code === INDEX_NOT_FOUND) &&
          !('codeName' in error && error.codeName === 'IndexNotFound'))
      ) {
        throw error;
      }
    }
  }

  /**
   * Drops the retired indexes the collection lists, once each. A refusal, whether lasting or
   * transient, is logged by its code alone and not asked again for `RETIRE_RETRY_MS`: a write
   * waits on no retry, it is answered blocked, and a database that will not drop them is not
   * asked on every delivery.
   */
  async function retire(names: ReadonlySet<string | undefined>): Promise<void> {
    if (Date.now() - refusedAt < RETIRE_RETRY_MS) return;
    if (leavesIndexes()) {
      refusedAt = Date.now();
      rejected = true;
      logger.error(
        '[events] event subscription runs are refused until the web process has dropped the run indexes earlier releases declared',
      );
      return;
    }
    const again = dropped;
    for (const name of RETIRED_RUN_INDEXES) {
      if (!names.has(name)) continue;
      try {
        await drop(name);
      } catch (error) {
        refusedAt = Date.now();
        rejected = true;
        const code = (error as { code?: number })?.code;
        logger.error(
          `[events] run index ${name} was not dropped (code ${code ?? 'unknown'}): event subscription runs are refused until it is`,
        );
        return;
      }
      rejected = false;
      dropped = true;
      if (again) {
        logger.warn(
          `[events] run index ${name} was built again by a replica on an earlier release and dropped again: finish upgrading every replica`,
        );
      } else {
        logger.info(`[events] dropped run index ${name}, which earlier releases declared`);
      }
    }
  }

  /** Whether the indexes listed let a subscription's row be written. */
  function clear(indexes: Array<Listed & { name?: string }>): boolean {
    const names = new Set(indexes.map((index) => index.name));
    return names.has('occurrence') && names.has('active') && !indexes.some(holdsUnscheduled);
  }

  /** Whether a drop of the retired indexes may be asked for: both schedule-only indexes are
   *  built, so each rule stays held without them, and one of them is listed. */
  function droppable(names: ReadonlySet<string | undefined>): boolean {
    return (
      names.has('occurrence') &&
      names.has('active') &&
      RETIRED_RUN_INDEXES.some((name) => names.has(name))
    );
  }

  /** Lists the indexes and, where retired ones stand in the way, drops them. */
  async function check(): Promise<boolean> {
    const indexes = await listed();
    if (clear(indexes)) return true;
    const names = new Set(indexes.map((index) => index.name));
    if (!droppable(names)) return false;
    await retire(names);
    return clear(await listed());
  }

  /**
   * Whether a subscription's row can be written here, read without changing anything: it can
   * now, or the only indexes in its way are retired ones its first write drops, unless the
   * last drop this process asked for was refused. Remembered once it can now.
   */
  async function recorded(): Promise<boolean> {
    if (open) return true;
    const indexes = await listed();
    if (clear(indexes)) return (open = true);
    const names = new Set(indexes.map((index) => index.name));
    const blocking = indexes.filter(holdsUnscheduled);
    return (
      !rejected &&
      droppable(names) &&
      blocking.every((index) => RETIRED_RUN_INDEXES.includes(String(index.name)))
    );
  }

  /**
   * Whether a subscription's row may be inserted: the schedule-only indexes are built and no
   * index would hold a row with no `scheduleId` to a schedule's rule. Where one that earlier
   * releases declared is left, it is dropped first. That waits for the first subscription
   * write, which comes only once events are enabled, so a deployment that has not enabled them
   * keeps the pair a replica still on an earlier release reads its overlaps by. Asked before
   * each such insert until it holds, then remembered. Requiring the schedule-only indexes as
   * well keeps a collection whose indexes are not built yet from passing.
   */
  async function writable(): Promise<boolean> {
    if (open) return true;
    checking ??= check().finally(() => {
      checking = undefined;
    });
    open = await checking;
    return open;
  }

  /**
   * Writes a subscription's row, or answers blocked while the collection cannot hold it. A
   * write refused by an index earlier releases declared means a replica still on one built it
   * again after this process found it gone: the guard is reset, the index dropped again, and
   * the write made once more.
   */
  async function written<T>(write: () => Promise<T>): Promise<T | TriggerRunBlocked> {
    for (let attempt = 0; ; attempt++) {
      if (!(await writable())) return { conflict: 'blocked' };
      try {
        return await write();
      } catch (error) {
        if (!isRetiredRunConflict(error)) throw error;
        open = false;
        if (attempt > 0) return { conflict: 'blocked' };
      }
    }
  }

  async function get<K extends Field>(
    ref: TriggerRunRef,
    fields: readonly K[],
  ): Promise<Pick<TriggerRun, K> | null> {
    const at = where(ref);
    if (at == null) return null;
    const row = await Run().findOne(at).select(project(fields, at)).lean<Row | null>();
    return row == null ? null : view(row, fields);
  }

  async function byConversation<K extends Field>(
    scope: TriggerRunScope,
    conversationId: string,
    fields: readonly K[],
  ): Promise<Pick<TriggerRun, K> | null> {
    const { kind, id } = scope.subject;
    if (kind !== 'schedule' && kind !== 'subscription') return null;
    const of: Pick<IScheduleRun, 'scheduleId'> | Pick<Delivered, 'kind' | 'subject'> =
      kind === 'schedule' ? { scheduleId: id } : { kind, subject: id };
    const row = await Run()
      .findOne({ user: scope.owner, tenantId: scope.tenantId, conversationId, ...of })
      .sort({ firedAt: -1 })
      .select(project(fields, of))
      .lean<Row | null>();
    return row == null ? null : view(row, fields);
  }

  function reserve(ref: ScheduleRunRef, row: TriggerRunRow): Promise<TriggerRunReservation>;
  function reserve(
    ref: TriggerRunRef,
    row: TriggerRunRow,
  ): Promise<TriggerRunReservation | TriggerRunUnrecorded | TriggerRunBlocked>;
  async function reserve(
    ref: TriggerRunRef,
    row: TriggerRunRow,
  ): Promise<TriggerRunReservation | TriggerRunUnrecorded | TriggerRunBlocked> {
    const at = where(ref);
    if (at == null) return { conflict: 'unrecorded' };
    const delivered = 'kind' in at;
    const insert = async (): Promise<TriggerRunReservation> => {
      const doc = await Run().create({ ...fill(row, ref, at), status: 'started' });
      return { run: doc.toObject() };
    };
    try {
      return delivered ? await written(insert) : await insert();
    } catch (error) {
      // A subscription's row is in none of the schedule-only indexes, so a second insert of
      // its delivery is refused by the delivery index alone, and it never answers `overlap`.
      const again = delivered ? isDeliveryDuplicate(error) : isOccurrenceDuplicate(error);
      if (again) {
        // Report the EXISTING row's status. A duplicate means another fire owns this
        // occurrence — but "owns" and "already finished" need opposite handling, and the
        // caller cannot distinguish them without this.
        const existing = await Run()
          .findOne(at)
          .select('status')
          .lean<Pick<IScheduleRun, 'status'>>();
        return { conflict: 'duplicate', existingStatus: existing?.status };
      }
      // Checked BEFORE overlap: the global cap index and the per-schedule active
      // index are different failures and drive different caller behavior (retry the
      // next slot vs skip the occurrence).
      if (isCapacitySlotConflict(error)) {
        return { conflict: 'slot-taken' };
      }
      if (!delivered && isActiveRunConflict(error)) {
        return { conflict: 'overlap' };
      }
      throw error;
    }
  }

  async function confirmManualAdmission(
    ref: RecordedRunRef,
    generation: TriggerRunGeneration,
  ): Promise<boolean> {
    const at = where(ref);
    if (at == null || !('kind' in at)) return false;
    const result = await Run().updateOne(
      { ...at, status: 'started', manualAdmitted: false, ...generated(generation) },
      { $set: { manualAdmitted: true } },
    );
    return result.modifiedCount === 1;
  }

  async function declineAdmission(
    ref: RecordedRunRef,
    status: 'skipped_cap' | 'refused',
    {
      generation,
      keepReply,
      stopped,
    }: { generation?: TriggerRunGeneration; keepReply: boolean; stopped?: true },
  ): Promise<boolean> {
    const at = where(ref);
    if (at == null || !('kind' in at)) return false;
    const result = await Run().updateOne(
      {
        ...at,
        status: 'started',
        ...generated(generation),
        ...(stopped && { stopRequested: { $ne: true } }),
      },
      {
        $set: {
          status,
          settledAt: new Date(),
          bookkept: false,
          ...(status === 'refused' && { error: stopped ? 'stopped' : 'binding_mismatch' }),
        },
        ...(status === 'refused' &&
          !keepReply && {
            $unset: { reply: 1, ...(stopped && { conversationId: 1 }) },
          }),
      },
    );
    return result.modifiedCount === 1;
  }

  async function detail(ref: TriggerRunRef, details: TriggerRunDetails): Promise<void> {
    const at = where(ref);
    if (at == null) return;
    await Run().updateOne(
      { ...at, conversationId: details.conversationId },
      {
        $set: {
          conversationId: details.conversationId,
          ...(details.droppedFileIds?.length ? { droppedFileIds: details.droppedFileIds } : {}),
        },
        ...(details.mcp?.length ? { $addToSet: { mcp: { $each: details.mcp } } } : {}),
      },
    );
  }

  async function withhold(ref: TriggerRunRef, reason: RunGrantFailureReason): Promise<void> {
    const at = where(ref);
    if (at == null) return;
    await Run().updateOne(
      { ...at, withheld: { $exists: false } },
      { $set: { withheld: reason } },
      { runValidators: true },
    );
  }

  /**
   * The stamp is RENEWED per attempt, not first-wins: the fences read
   * `abortRequestedAt` for freshness, and a retry abort signalled against a live
   * generation must re-arm them — a 31-minute-old stamp from a failed first attempt
   * must not let a drain read the retry's post-abort job state as settled. Callers
   * therefore only invoke this against a generation they observed LIVE (or unknown);
   * stamping cleanup aborts of already-terminal jobs would re-fence a dead owner
   * forever and block the reconciler's recovery.
   *
   * Source semantics: a 'stop' attempt takes the source and re-opens the persistence
   * marker (the Stop route persists writes the owner's barrier must wait on, and each
   * attempt resolves it anew); a 'deletion' request renews freshness but never steals
   * the source from an UNRESOLVED stop attempt — the route may still be persisting,
   * and the owner's barrier keys off `abortSource === 'stop'`.
   * Classic operators only (DocumentDB).
   */
  async function abort(
    ref: TriggerRunRef,
    source?: IScheduleRun['abortSource'],
  ): Promise<boolean | 'in_progress'> {
    const at = where(ref);
    if (at == null) return false;
    const now = new Date();
    if (source === 'stop') {
      // SERIALIZED per run: only one unresolved fresh stop attempt may exist. A second
      // Stop stamping over a live one would re-open the persistence marker, and its
      // own lost-CAS resolution would then release the settlement barrier while the
      // FIRST attempt (the terminal-CAS winner) was still pruning and saving. The
      // guarded update is the arbiter; a loser answers 'in_progress' and must neither
      // signal the abort nor resolve anything. A stale unresolved attempt (its route
      // presumed dead) is claimable again.
      const staleCutoff = new Date(now.getTime() - ABORT_STAMP_STALE_MS);
      const stamped = await Run().updateOne(
        {
          ...at,
          status: { $in: ACTIVE_RUN_STATUSES },
          fixedScheduleAdmission: { $exists: false },
          $nor: [
            {
              abortSource: 'stop',
              abortPersistedAt: { $exists: false },
              abortRequestedAt: { $gt: staleCutoff },
            },
          ],
        },
        { $set: { abortRequestedAt: now, abortSource: 'stop' }, $unset: { abortPersistedAt: 1 } },
      );
      if ((stamped.matchedCount ?? 0) > 0) {
        return true;
      }
      const holder = await Run()
        .findOne({ ...at, status: { $in: ACTIVE_RUN_STATUSES } })
        .select('_id')
        .lean();
      return holder != null ? 'in_progress' : false;
    }
    const claimed = await Run().updateOne(
      {
        ...at,
        status: { $in: ACTIVE_RUN_STATUSES },
        $or: [{ abortSource: { $ne: 'stop' } }, { abortPersistedAt: { $exists: true } }],
      },
      { $set: { abortRequestedAt: now, ...(source ? { abortSource: source } : {}) } },
    );
    if ((claimed.matchedCount ?? 0) > 0) {
      return true;
    }
    // An unresolved stop attempt holds the source; renew freshness only.
    const renewed = await Run().updateOne(
      { ...at, status: { $in: ACTIVE_RUN_STATUSES } },
      { $set: { abortRequestedAt: now } },
    );
    return (renewed.matchedCount ?? 0) > 0;
  }

  /** Bookkeeping only: never touches `updatedAt`. */
  async function abortSaved(ref: TriggerRunRef): Promise<void> {
    const at = where(ref);
    if (at == null) return;
    await Run().updateOne(
      { ...at, fixedScheduleAdmission: { $exists: false } },
      { $set: { abortPersistedAt: new Date() } },
      { timestamps: false },
    );
  }

  function privateOccurrence(fixed: FixedSchedulePrivateDrain) {
    return {
      kind: null,
      user: fixed.userId,
      tenantId: fixed.tenantId ?? null,
      conversationId: fixed.conversationId,
      fixedScheduleTarget: fixed.conversationId,
      fixedScheduleAdmission: 'admitted' as const,
      jobCreatedAt: new Date(fixed.createdAt),
      'fixedJob.streamId': fixed.streamId,
      'fixedJob.createdAt': fixed.createdAt,
      'fixedJob.checkpointNamespace': fixed.checkpointNamespace,
      fixedDrainExecution: null,
    };
  }

  function matchesOccurrence(
    at: ReturnType<typeof where>,
    fixed: FixedSchedulePrivateDrain,
  ): boolean {
    return (
      at != null &&
      !('kind' in at) &&
      at.scheduleId === fixed.scheduleId &&
      at.scheduledFor.getTime() === fixed.scheduledFor.getTime()
    );
  }

  function privateResume(fixed: FixedScheduleResume) {
    return {
      ...privateOccurrence(fixed),
      'fixedJob.pausedActionId': fixed.actionId,
      fixedPausedDrainExecution: fixed.providerExecutionId,
      abortRequestedAt: null,
      abortSource: null,
      $nor: [...refusals(), ...fixedHoldPending],
    };
  }

  const resumeWrite = { timestamps: false, writeConcern: { w: 'majority' as const, j: true } };

  /**
   * Stamps a paused run as RESUME-CLAIMED: its approval was consumed and a
   * continuation is running. While fresh, a re-paused job's state is a hand-off in
   * flight (segment writes still landing), not settleable evidence. The pause
   * record ($unset below) is the completion signal; a crash leaves the stamp to
   * age out on the caller's staleness bound.
   */
  async function claim(
    ref: TriggerRunRef,
    capacitySlot: number,
    fixed?: FixedScheduleResume,
  ): Promise<TriggerRunClaim> {
    const at = where(ref);
    if (at == null || (fixed && !matchesOccurrence(at, fixed))) return { conflict: 'not-paused' };
    try {
      const claimed = await Run().findOneAndUpdate(
        {
          ...at,
          status: 'requires_action',
          ...(fixed
            ? { ...privateResume(fixed), resumeClaimedAt: null, fixedResumeAttempt: null }
            : { fixedJob: null }),
        },
        {
          $set: {
            status: 'started',
            capacitySlot,
            resumeClaimedAt: new Date(),
            ...(fixed && { fixedResumeAttempt: fixed.attempt }),
          },
        },
        { returnDocument: 'after', ...(fixed ? resumeWrite : { timestamps: false }) },
      );
      return claimed == null ? { conflict: 'not-paused' } : { capacitySlot };
    } catch (error) {
      if (isCapacitySlotConflict(error)) {
        return { conflict: 'slot-taken' };
      }
      if (isActiveRunConflict(error)) {
        return { conflict: 'overlap' };
      }
      throw error;
    }
  }

  /**
   * Rolls back a claim only while the exact slot this caller claimed still belongs to this
   * run, so a committed or racing resume never has its capacity released by a losing request.
   */
  async function release(
    ref: TriggerRunRef,
    capacitySlot: number,
    fixed?: FixedScheduleResume,
  ): Promise<boolean> {
    const at = where(ref);
    if (at == null || (fixed && !matchesOccurrence(at, fixed))) return false;
    const released = await Run().updateOne(
      {
        ...at,
        status: 'started',
        capacitySlot,
        ...(fixed
          ? { ...privateResume(fixed), fixedResumeAttempt: fixed.attempt }
          : { fixedJob: null }),
      },
      {
        $set: { status: 'requires_action' },
        $unset: { capacitySlot: 1, resumeClaimedAt: 1, ...(fixed && { fixedResumeAttempt: 1 }) },
      },
      fixed ? resumeWrite : { timestamps: false },
    );
    return (released.modifiedCount ?? 0) > 0;
  }

  const resume: TriggerRuns['resume'] = async (ref, generation) => {
    const at = where(ref);
    if (at == null || !('kind' in at)) return null;
    const row = await Run()
      .findOneAndUpdate(
        { ...at, status: { $in: ACTIVE_RUN_STATUSES }, ...generated(generation) },
        { $set: { status: 'started' } },
        { projection: { _id: 0, 'reply.item': 1, 'reply.thread': 1 } },
      )
      .lean();
    if (row == null) return null;
    return row.reply == null ? {} : { reply: row.reply };
  };

  async function receipt(
    ref: TriggerRunRef,
    { conversationId, tenantId }: TriggerRunBinding,
    receipts: ScheduleMCPOutcome[],
  ): Promise<boolean> {
    const at = where(ref);
    if (at == null) return false;
    const binding = {
      ...at,
      conversationId,
      ...(tenantId ? { tenantId } : { tenantId: { $exists: false } }),
    };
    const updated = await Run().updateOne(
      { ...binding, status: { $in: ['started', 'requires_action'] } },
      { $addToSet: { mcp: { $each: receipts } } },
      { timestamps: false },
    );
    if ((updated.matchedCount ?? 0) > 0) return true;
    if (receipts.length === 0) return false;
    // A durable replay acknowledges existing evidence, never appends a late diagnosis.
    const terminal = await Run()
      .findOne({
        ...binding,
        status: { $in: ['success', 'error', 'interrupted', 'skipped_balance', 'skipped_overlap'] },
      })
      .select('mcp')
      .lean<Pick<IScheduleRun, 'mcp'>>();
    if (!terminal) return false;
    const admitted = mergeScheduleMCPReceipts(terminal.mcp ?? []);
    return mergeScheduleMCPReceipts(admitted, receipts).length === admitted.length;
  }

  /**
   * Used to roll back a reservation. Fenced on status so a rollback cannot delete a row a
   * concurrent process already advanced, and on the conversation so a fire only ever deletes
   * the reservation it inserted.
   */
  async function remove(ref: TriggerRunRef, expected: TriggerRunExpectation = {}): Promise<void> {
    const at = where(ref);
    if (at == null) return;
    const filter: Record<string, unknown> = at;
    if (expected.status !== undefined) {
      filter.status = expected.status;
    }
    if (expected.conversationId !== undefined) {
      filter.conversationId = expected.conversationId;
    }
    await Run().deleteOne(filter);
  }

  /**
   * The row transition is won before anything is projected from it, and an already paused
   * row matches too: a retried pause is answered again, and a sweep can repeat one whose
   * owner died after this write. Leaving `started` frees the capacity slot, and clearing the
   * claim stamp is what tells a resume hand-off that its re-pause is complete.
   */
  async function pause(
    ref: TriggerRunRef,
    hold: TriggerRunPause,
  ): Promise<TriggerRunOrigin | null> {
    const at = where(ref);
    if (at == null) return null;
    const fixed = hold.fixed;
    if (fixed && !matchesOccurrence(at, fixed)) return null;
    const now = new Date();
    const paused = await Run().findOneAndUpdate(
      {
        ...at,
        status: { $in: ACTIVE_RUN_STATUSES },
        ...(fixed
          ? {
              ...privateOccurrence(fixed),
              abortRequestedAt: null,
              abortSource: null,
              // The resume reserves its next provider ID before consuming the old action.
              $or: [
                {
                  status: 'started',
                  resumeClaimedAt: null,
                  fixedResumeAttempt: null,
                  'fixedJob.pausedActionId': null,
                  fixedPausedDrainExecution: null,
                },
                {
                  status: 'started',
                  resumeClaimedAt: { $ne: null },
                  fixedResumeAttempt: fixed.providerExecutionId,
                  'fixedJob.pausedActionId': { $nin: [null, fixed.actionId] },
                  fixedPausedDrainExecution: { $nin: [null, fixed.providerExecutionId] },
                },
                {
                  status: 'requires_action',
                  resumeClaimedAt: null,
                  fixedResumeAttempt: null,
                  'fixedJob.pausedActionId': fixed.actionId,
                  fixedPausedDrainExecution: fixed.providerExecutionId,
                },
              ],
            }
          : {
              fixedJob: null,
              ...unclaimed(hold.resumeClaimStaleBefore),
              ...generated(hold.generation),
            }),
        $nor: [...refusals(), ...fixedHoldPending],
      },
      {
        $set: {
          status: 'requires_action',
          ...(fixed
            ? {
                checkpointNamespace: fixed.checkpointNamespace,
                'fixedJob.pausedActionId': fixed.actionId,
                fixedPausedDrainExecution: fixed.providerExecutionId,
              }
            : {
                ...(hold.conversationId ? { conversationId: hold.conversationId } : {}),
                ...(hold.checkpointNamespace != null
                  ? { checkpointNamespace: hold.checkpointNamespace }
                  : {}),
              }),
        },
        $unset: { capacitySlot: 1, resumeClaimedAt: 1, ...(fixed && { fixedResumeAttempt: 1 }) },
      },
      { returnDocument: 'before', ...(fixed && { writeConcern: { w: 'majority', j: true } }) },
    );
    if (paused == null) return null;
    // The row's own fire time: a pause is repeated every sweep for as long as it waits.
    return { firedAt: paused.firedAt ?? now, revision: paused.configRevision };
  }

  /**
   * Receipts are merged in the same transition, so neither a receipt race nor a crash can
   * lose one. That no refusal is on the row is part of the update's own filter, not a read
   * before it: a receipt written first sends this to the second update, which ends the run as
   * an error, and one written after finds the run no longer live.
   */
  async function finish(
    ref: TriggerRunRef,
    outcome: TriggerRunOutcome,
    terminal?: FixedScheduleDrain | FixedSchedulePrivateDrain,
    requireFixedDrain?: true,
  ): Promise<TriggerRunSettlement | null> {
    const at = where(ref);
    if (at == null) return null;
    const now = new Date();
    const privateDrain = terminal && 'streamId' in terminal ? terminal : undefined;
    if (privateDrain && (!requireFixedDrain || !matchesOccurrence(at, privateDrain))) return null;
    const live: QueryFilter<IScheduleRun> = {
      ...at,
      ...(privateDrain
        ? {
            ...privateOccurrence(privateDrain),
            // A running private continuation must match its reserved provider,
            // not the staged drain of the pause it resumed from.
            $or: [
              {
                status: 'started',
                resumeClaimedAt: null,
                fixedResumeAttempt: null,
                fixedPausedDrainExecution: null,
                'fixedJob.pausedActionId': null,
                'fixedJob.initialProviderExecutionId': privateDrain.providerExecutionId,
              },
              {
                status: 'started',
                resumeClaimedAt: { $ne: null },
                fixedResumeAttempt: privateDrain.providerExecutionId,
                fixedPausedDrainExecution: { $nin: [null, privateDrain.providerExecutionId] },
                'fixedJob.pausedActionId': { $ne: null },
              },
              {
                status: 'requires_action',
                resumeClaimedAt: null,
                fixedResumeAttempt: null,
                fixedPausedDrainExecution: privateDrain.providerExecutionId,
                'fixedJob.pausedActionId': { $ne: null },
              },
            ],
          }
        : {
            status: outcome.onlyStarted ? 'started' : { $in: ACTIVE_RUN_STATUSES },
            ...(outcome.onlyStarted &&
              !('kind' in at) &&
              outcome.conversationId && { conversationId: outcome.conversationId }),
            ...unclaimed(outcome.resumeClaimStaleBefore),
            ...generated(outcome.generation),
            fixedJob: null,
          }),
      $and: [{ $nor: fixedHoldPending }],
    };
    const overridable =
      outcome.status === 'success' ||
      outcome.status === 'error' ||
      outcome.status === 'skipped_balance' ||
      outcome.status === 'interrupted';
    const refused = overridable && outcome.mcp?.some(isScheduleMCPAuthorizationFailure) === true;
    const refusal =
      outcome.status === 'error' && outcome.error
        ? outcome.error
        : 'MCP unattended authorization unavailable';
    const update = (status: TriggerRunOutcome['status'], error: string | undefined) => ({
      $set: {
        status,
        bookkept: false,
        settledAt: now,
        ...(outcome.conversationId && !outcome.clearConversationId
          ? { conversationId: outcome.conversationId }
          : {}),
        ...(error ? { error } : {}),
        ...(outcome.durationMs != null ? { durationMs: outcome.durationMs } : {}),
      },
      ...(outcome.mcp?.length && { $addToSet: { mcp: { $each: outcome.mcp } } }),
      // Only a terminal outcome releases the capacity slot, never an abort request.
      $unset: {
        capacitySlot: 1,
        admissionOnly: 1,
        ...(outcome.clearConversationId ? { conversationId: 1 } : {}),
      },
    });
    let status: TriggerRunOutcome['status'] = refused ? 'error' : outcome.status;
    let error = refused ? refusal : outcome.error;
    const exact =
      terminal &&
      !('kind' in at) &&
      terminal.scheduleId === at.scheduleId &&
      terminal.scheduledFor.getTime() === at.scheduledFor.getTime()
        ? {
            user: terminal.userId,
            tenantId: terminal.tenantId ?? null,
            fixedScheduleTarget: terminal.conversationId,
            jobCreatedAt: new Date(terminal.createdAt),
            fixedScheduleAdmission: 'admitted' as const,
          }
        : undefined;
    const write = async (provider?: string) => {
      const match: QueryFilter<IScheduleRun> = exact
        ? {
            $and: [
              live,
              exact,
              {
                $or: [
                  { abortSource: null, abortRequestedAt: null },
                  {
                    abortSource: 'stop',
                    fixedStopExecution: terminal?.providerExecutionId,
                    fixedStopAttempt: { $type: 'string', $ne: '' },
                    $expr: { $eq: ['$fixedStopAttempt', '$fixedStopAcknowledged'] },
                  },
                  ...(privateDrain
                    ? [
                        {
                          abortSource: 'deletion' as const,
                          fixedStopAttempt: null,
                          fixedStopExecution: provider,
                        },
                      ]
                    : []),
                  // Other abort sources can still settle through the legacy path, but
                  // cannot turn a staged drain into a terminal certificate.
                  ...(!provider ? [{ abortSource: { $ne: 'stop' as const } }] : []),
                ],
              },
              ...(provider && !privateDrain
                ? [
                    {
                      $or: [
                        { fixedPausedDrainExecution: provider, fixedDrainExecution: null },
                        { fixedDrainExecution: provider },
                      ],
                    },
                  ]
                : []),
            ],
          }
        : live;
      const save = (status: TriggerRunOutcome['status'], error: string | undefined) => {
        const patch = update(status, error);
        return provider
          ? {
              ...patch,
              $set: { ...patch.$set, fixedDrainExecution: provider },
              $unset: {
                ...patch.$unset,
                fixedPausedDrainExecution: 1,
                ...(privateDrain && { fixedResumeAttempt: 1, resumeClaimedAt: 1 }),
              },
            }
          : patch;
      };
      const options = (
        provider
          ? { returnDocument: 'after', writeConcern: { w: 'majority', j: true } }
          : { returnDocument: 'after' }
      ) satisfies QueryOptions;
      let row = await Run()
        .findOneAndUpdate(
          { ...match, ...(overridable ? { $nor: refusals() } : {}) },
          save(status, error),
          options,
        )
        .select('+fixedScheduleTarget')
        .lean<Row>();
      if (row == null && overridable) {
        row = await Run()
          .findOneAndUpdate({ $and: [match, { $or: refusals() }] }, save('error', refusal), options)
          .select('+fixedScheduleTarget')
          .lean<Row>();
        if (row != null) {
          status = 'error';
          error = refusal;
        }
      }
      return row;
    };
    if (terminal && !exact) return null;
    const row =
      (exact && terminal ? await write(terminal.providerExecutionId) : null) ??
      (requireFixedDrain ? null : await write());
    if (row == null) return null;
    return {
      status,
      ...(row.fixedScheduleTarget != null && { fixedSchedule: true }),
      ...(stoppedByPerson(row) && { stopped: true as const }),
      error,
      mcp: row.mcp,
      firedAt: row.firedAt ?? now,
      revision: row.configRevision,
    };
  }

  /**
   * The unique index on a delivery makes the insert the claim: a duplicate means an earlier
   * attempt holds the delivery. Only a row that is the same skip is answered, with its own
   * fire time, since anything else is a run that started and must not be read as a skip.
   */
  function skip(ref: ScheduleRunRef, row: TriggerRunSkip): Promise<TriggerRunOrigin | null>;
  function skip(
    ref: TriggerRunRef,
    row: EventRunSkip,
  ): Promise<TriggerRunOrigin | null | TriggerRunBlocked>;
  async function skip(
    ref: TriggerRunRef,
    row: EventRunSkip,
  ): Promise<TriggerRunOrigin | null | TriggerRunBlocked> {
    const at = where(ref);
    if (at == null) return null;
    const now = new Date();
    const insert = async (): Promise<TriggerRunOrigin> => {
      const doc = await Run().create({
        ...fill(row, ref, at),
        firedAt: now,
        settledAt: now,
        bookkept: false,
      });
      return { firedAt: now, revision: doc.toObject().configRevision };
    };
    try {
      return 'kind' in at ? await written(insert) : await insert();
    } catch (error) {
      if ((error as DuplicateKeyError)?.code !== DUPLICATE_KEY) throw error;
    }
    const existing = await Run()
      .findOne({ ...at, ...(row.error === 'stopped' && { error: row.error }) })
      .select('status configRevision firedAt')
      .lean<Pick<IScheduleRun, 'status' | 'configRevision' | 'firedAt'>>();
    if (existing == null || existing.status !== row.status) return null;
    return { firedAt: existing.firedAt ?? now, revision: existing.configRevision };
  }

  async function settled(ref: TriggerRunRef, fixed = false): Promise<void> {
    const at = where(ref);
    if (at == null) return;
    await Run().updateOne(fixed ? { ...at, fixedScheduleTarget: { $exists: true } } : at, {
      $set: { bookkept: true },
      ...(fixed && { $unset: { settledAt: 1 } }),
    });
  }

  async function recent(
    scope: TriggerRunScope,
    limit: number,
  ): Promise<Array<Pick<TriggerRun, RecentField>>> {
    const { kind, id } = scope.subject;
    if (kind !== 'subscription' || limit < 1) return [];
    const of = { kind: 'subscription' as const, subject: id };
    const rows = await Run()
      .find({ ...of, user: scope.owner, tenantId: scope.tenantId })
      .sort({ firedAt: -1 })
      .limit(limit)
      .select(project(RECENT, of))
      .lean<Row[]>();
    return rows.map((row) => view(row, RECENT));
  }

  async function onRecord(keys: readonly string[]): Promise<ReadonlySet<string>> {
    const rows = await Run()
      .find({ kind: 'subscription', deliveryKey: { $in: [...keys] } })
      .select('deliveryKey -_id')
      .lean<Array<Pick<Row, 'deliveryKey'>>>();
    return new Set(rows.flatMap(({ deliveryKey }) => (deliveryKey == null ? [] : [deliveryKey])));
  }

  async function delivered(
    scope: TriggerRunScope,
    keys: readonly string[],
  ): Promise<Array<{ key: string; run: Pick<TriggerRun, RecentField> }>> {
    const { kind, id } = scope.subject;
    if (kind !== 'subscription' || keys.length === 0) return [];
    const of = { kind: 'subscription' as const, subject: id };
    // A gathered delivery names the delivery its window joined; only that one ran.
    const Delivery = mongoose.models.AgentTriggerDelivery as Model<{
      deliveryKey: string;
      batchRootId?: unknown;
    }>;
    const members = await Delivery.find({
      deliveryKey: { $in: [...keys] },
      batchRootId: { $exists: true },
    })
      .select('deliveryKey batchRootId')
      .lean<Array<{ deliveryKey: string; batchRootId: unknown }>>();
    const rootIds = Array.from(new Set(members.map((member) => String(member.batchRootId))));
    const roots =
      rootIds.length === 0
        ? []
        : await Delivery.find({ _id: { $in: rootIds } })
            .select('deliveryKey')
            .lean<Array<{ _id: unknown; deliveryKey: string }>>();
    const rootKey = new Map(roots.map((root) => [String(root._id), root.deliveryKey]));
    const resolved = new Map(keys.map((key) => [key, key]));
    for (const member of members) {
      const root = rootKey.get(String(member.batchRootId));
      if (root != null) resolved.set(member.deliveryKey, root);
    }
    const rows = await Run()
      .find({
        ...of,
        user: scope.owner,
        tenantId: scope.tenantId,
        deliveryKey: { $in: Array.from(new Set(resolved.values())) },
      })
      .select(project(RECENT, of))
      .lean<Row[]>();
    const byKey = new Map(rows.map((row) => [row.deliveryKey, view(row, RECENT)]));
    return keys.flatMap((key) => {
      const run = byKey.get(resolved.get(key) ?? key);
      return run == null ? [] : [{ key, run }];
    });
  }

  async function stranded(
    kind: 'subscription',
    before: Date,
    limit: number,
  ): Promise<Array<{ ref: RecordedRunRef; run: Pick<TriggerRun, StrandedField> }>> {
    const select = `kind subject deliveryKey scheduledFor ${project(STRANDED, { kind })}`;
    // Least recently examined first, and every row returned is stamped as examined, so rows
    // a sweep leaves alone, such as long runs still live, move to the back of the next window
    // instead of holding it. Active rows are read inside the {status, reconciledAt, firedAt}
    // index; ended ones that still owe their subscription step are few.
    const [active, ended] = await Promise.all([
      Run()
        .find({ kind, status: { $in: ACTIVE_RUN_STATUSES }, firedAt: { $lt: before } })
        .sort({ reconciledAt: 1, firedAt: 1 })
        .limit(limit)
        .select(select)
        .lean<Row[]>(),
      Run()
        .find({ kind, bookkept: false, settledAt: { $lt: before } })
        .sort({ reconciledAt: 1, settledAt: 1 })
        .limit(limit)
        .select(select)
        .lean<Row[]>(),
    ]);
    const examined = [...active, ...ended].flatMap((row) => row.deliveryKey ?? []);
    if (examined.length > 0) {
      await Run().updateMany(
        { kind, deliveryKey: { $in: examined } },
        { $set: { reconciledAt: new Date() } },
        { timestamps: false },
      );
    }
    return [...active, ...ended].flatMap((row) =>
      row.subject != null && row.deliveryKey != null && row.scheduledFor != null
        ? [
            {
              ref: {
                subject: { kind, id: row.subject },
                delivery: {
                  key: row.deliveryKey,
                  event: { occurredAt: new Date(row.scheduledFor).getTime() },
                },
              },
              run: view(row, STRANDED),
            },
          ]
        : [],
    );
  }

  async function count(ref: TriggerRunRef): Promise<boolean> {
    const at = where(ref);
    if (at == null) return false;
    const { modifiedCount } = await Run().updateOne(
      { ...at, counted: { $ne: true } },
      { $set: { counted: true } },
      { timestamps: false },
    );
    return modifiedCount === 1;
  }

  async function answering(ref: TriggerRunRef): Promise<TriggerRunAnswering | null> {
    const at = where(ref);
    if (at == null) return null;
    const row = await Run()
      .findOneAndUpdate(
        {
          ...at,
          status: { $nin: [...ACTIVE_RUN_STATUSES] },
          'reply.item': { $exists: true },
          'reply.state': { $exists: false },
        },
        { $set: { 'reply.state': 'sending', 'reply.at': new Date() } },
        {
          returnDocument: 'after',
          timestamps: false,
          projection: {
            reply: 1,
            status: 1,
            stopRequested: 1,
            conversationId: 1,
            jobCreatedAt: 1,
            settledAt: 1,
          },
        },
      )
      .lean<
        Pick<
          IScheduleRun,
          'reply' | 'status' | 'stopRequested' | 'conversationId' | 'jobCreatedAt' | 'settledAt'
        >
      >();
    if (row?.reply == null) return null;
    return {
      reply: row.reply,
      status: row.status,
      ...(row.stopRequested === true && { stopRequested: true }),
      ...(row.conversationId != null && { conversationId: row.conversationId }),
      ...(row.jobCreatedAt != null && { jobCreatedAt: row.jobCreatedAt }),
      ...(row.settledAt != null && { settledAt: row.settledAt }),
    };
  }

  async function requestStop(
    scope: EventStopScope,
  ): Promise<{ running: TriggerRunStopping[]; answered: boolean }> {
    if (scope.subjects.length === 0) return { running: [], answered: false };
    return runAsSystem(async () => {
      const eligible = {
        kind: 'subscription' as const,
        subject: { $in: scope.subjects },
        scheduledFor: { $lte: new Date(scope.cutoff) },
        $and: [
          {
            $or: [
              { stopItem: scope.item },
              { stopItem: { $exists: false }, 'reply.item': scope.item },
            ],
          },
          scope.tenantId ? { tenantId: scope.tenantId } : tenantPartitionFilter('Run Stop'),
        ],
      };
      const live = { ...eligible, status: { $in: ACTIVE_RUN_STATUSES } };
      await Run().updateMany(
        { ...live, stopRequested: { $ne: true } },
        { $set: { stopRequested: true, stopRequestedAt: new Date() } },
        { timestamps: false },
      );
      const rows = await Run()
        .find({ ...live, stopRequested: true })
        .read('primary')
        .select('subject deliveryKey scheduledFor user tenantId conversationId jobCreatedAt')
        .lean<Row[]>();
      const running = rows.flatMap((row): TriggerRunStopping[] =>
        row.subject != null && row.deliveryKey != null
          ? [
              {
                ref: {
                  subject: { kind: 'subscription', id: row.subject },
                  delivery: {
                    key: row.deliveryKey,
                    event: { occurredAt: row.scheduledFor.getTime() },
                  },
                },
                owner: String(row.user),
                ...(row.tenantId != null && { tenantId: row.tenantId }),
                ...(row.conversationId != null && { conversationId: row.conversationId }),
                ...(row.jobCreatedAt != null && { jobCreatedAt: row.jobCreatedAt }),
              },
            ]
          : [],
      );
      if (running.length > 0) return { running, answered: false };
      const latest = await Run()
        .findOne(eligible, { 'reply.state': 1 })
        .sort({ firedAt: -1 })
        .lean<Pick<IScheduleRun, 'reply'>>();
      return { running, answered: latest?.reply?.state === 'sent' };
    });
  }

  async function answered(
    ref: TriggerRunRef,
    outcome: { state: 'sent'; code?: string } | { state: 'failed'; code: string },
  ): Promise<void> {
    const at = where(ref);
    if (at == null) return;
    await Run().updateOne(
      { ...at, 'reply.state': 'sending' },
      {
        $set: {
          'reply.state': outcome.state,
          'reply.at': new Date(),
          ...(outcome.code != null && { 'reply.code': outcome.code }),
        },
      },
      { timestamps: false },
    );
  }

  return {
    answering,
    answered,
    requestStop,
    stranded,
    count,
    get,
    byConversation,
    reserve,
    confirmManualAdmission,
    declineAdmission,
    detail,
    withhold,
    abort,
    abortSaved,
    claim,
    release,
    resume,
    receipt,
    remove,
    pause,
    finish,
    skip,
    settled,
    recent,
    delivered,
    onRecord,
    recorded,
    prepare: () => runAsSystem(writable),
  };
}
