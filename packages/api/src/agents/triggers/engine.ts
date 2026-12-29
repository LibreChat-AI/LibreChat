import { randomUUID } from 'node:crypto';
import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import {
  logger,
  runAsSystem,
  AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_BATCH_V3,
  AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_RECEIPT_V2,
} from '@librechat/data-schemas';
import type { AgentTriggerAway, AgentTriggerWait } from '@librechat/data-schemas';
import type { AgentTriggerExecutionResult } from './host';
import type { StartGivenUp } from './wait';
import {
  waits,
  waitOf,
  expired,
  heldBack,
  PLACE_REFUSED,
  START_EXPIRED,
  STARTS_GIVEN_UP,
  START_NO_CAPACITY,
} from './wait';
import { awayOf, awayUntil, createAbsence, mayHaveStarted, nextTry, overdue } from './away';
import { withDetachedTelemetry } from '~/protection/detached';
import { createAgentTriggerBatchEnvelope } from './batch';
import { AgentTriggerDispatchError } from './dispatch';
import { AgentTriggerExecutionError } from './host';

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_LEASE_MS = 2 * 60_000;
const DEFAULT_MAX_ATTEMPTS = 8;
const DEFAULT_RETRY_BASE_MS = 1_000;
const DEFAULT_RETRY_CAP_MS = 5 * 60_000;
const DEFAULT_TICK_MS = 1_000;
const DEFAULT_MAX_IDLE_TICK_MS = 15_000;
const ORDERING_RECHECK_MS = 250;
const ACTIVE_HANDLING_RECHECK_MS = 5_000;
const DEFAULT_DEFER_MS = 5_000;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60_000;
/**
 * How long before a source that could not take note of a failed delivery is told again: this
 * long at first, then as long again as it failed already, up to the cap. One try falls on the
 * cap itself, so a source that gives up then does so in time.
 */
const SETTLE_RETRY_MS = 30_000;
export const SETTLE_RETRY_CAP_MS: number = 15 * 60_000;
/** Deliveries of a background result, which is brought to its chat however long that takes. */
const KEPT_RESULTS: ReadonlySet<string> = new Set([
  AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_RECEIPT_V2,
  AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_BATCH_V3,
]);
const isKept = ({
  requiredWorkerCapability,
}: Pick<AgentTriggerDeliveryRecord, 'requiredWorkerCapability'>): boolean =>
  requiredWorkerCapability != null && KEPT_RESULTS.has(requiredWorkerCapability);
const MAX_FAILURE_CODE_LENGTH = 128;
const MAX_FAILURE_MESSAGE_LENGTH = 2048;

function startedHandling(
  delivery: Pick<AgentTriggerDeliveryRecord, 'envelope'>,
  result: AgentTriggerExecutionResult,
  startedAt: Date,
): AgentTriggerDeliveryRecord['handling'] | undefined {
  const envelope = delivery.envelope;
  if (
    envelope == null ||
    typeof envelope !== 'object' ||
    !('mode' in envelope) ||
    envelope.mode !== 'continue' ||
    !('target' in envelope) ||
    envelope.target == null ||
    typeof envelope.target !== 'object' ||
    !('bindingId' in envelope.target) ||
    result.mode !== 'continue' ||
    result.status === 'settled' ||
    result.status === 'skipped_balance' ||
    result.streamId == null ||
    result.generationCreatedAt == null
  ) {
    return undefined;
  }
  return {
    status: 'started',
    conversationId: result.conversationId,
    streamId: result.streamId,
    generationCreatedAt: result.generationCreatedAt,
    startedAt,
  };
}

/**
 * The run a delivery a key posted has started, as its admission reports it: what the
 * delivery's public status reads, until the run reports how it went. A delivery from any
 * other source reports its runs to its own subject and records none here.
 */
function startedRun(
  delivery: Pick<AgentTriggerDeliveryRecord, 'envelope'>,
  result: AgentTriggerExecutionResult,
  startedAt: Date,
): AgentTriggerDeliveryRecord['run'] | undefined {
  const envelope = delivery.envelope;
  if (
    envelope == null ||
    typeof envelope !== 'object' ||
    !('event' in envelope) ||
    envelope.event == null ||
    typeof envelope.event !== 'object' ||
    !('source' in envelope.event) ||
    envelope.event.source == null ||
    typeof envelope.event.source !== 'object' ||
    !('type' in envelope.event.source) ||
    envelope.event.source.type !== 'remote_api_key' ||
    result.mode === 'steer' ||
    result.status === 'settled' ||
    result.status === 'skipped_balance' ||
    result.streamId == null ||
    !result.conversationId
  ) {
    return undefined;
  }
  return {
    status: 'running',
    conversationId: result.conversationId,
    ...(result.generationCreatedAt != null && {
      generationCreatedAt: result.generationCreatedAt,
    }),
    startedAt,
  };
}

/** A pre-dispatch condition that must not consume the delivery's retry budget. */
export class AgentTriggerDeliveryDeferredError extends Error {
  readonly delayMs: number;

  constructor(message: string, delayMs: number = DEFAULT_DEFER_MS) {
    super(message);
    this.name = 'AgentTriggerDeliveryDeferredError';
    this.delayMs = positiveInteger(delayMs, DEFAULT_DEFER_MS, 'delayMs');
  }
}

export type AgentTriggerDeliveryStatus =
  | 'staging'
  | 'capability_staging'
  /** A join-only delivery being published: staging, kept apart from older publishers. */
  | 'joining'
  | 'batched'
  | 'pending'
  | 'capability_pending'
  | 'leased'
  | 'capability_leased'
  | 'succeeded'
  | 'capability_dead'
  | 'dead';

export interface AgentTriggerDeliveryFailure {
  code: string;
  message: string;
  certainty: 'definite' | 'ambiguous';
  retryable: boolean;
  attemptedAt: Date;
  status?: number;
}

export interface AgentTriggerDeliveryRecord {
  id: string;
  user: string;
  claimToken: string;
  deliveryKey: string;
  fingerprint: string;
  orderingKey: string;
  laneSequence: number;
  envelope: unknown;
  completionSettleUntil?: Date;
  requiredWorkerCapability?: string;
  status: AgentTriggerDeliveryStatus;
  attempts: number;
  requeueCount?: number;
  availableAt: Date;
  createdAt: Date;
  envelopeBytes?: number;
  coalesceKey?: string;
  coalesceFrom?: Date;
  coalesceUntil?: Date;
  batchBytes?: number;
  batchMemberIds?: Array<{ toString(): string } | string>;
  batchRootId?: { toString(): string } | string;
  batchMembersSettledAt?: Date;
  awaitTerminalHandling?: boolean;
  leaseBy?: string;
  leaseUntil?: Date;
  lastError?: AgentTriggerDeliveryFailure;
  history?: ReadonlyArray<{
    attempt: number;
    outcome: 'succeeded' | 'retry' | 'dead';
    error?: Pick<AgentTriggerDeliveryFailure, 'certainty' | 'status'>;
  }>;
  /** How long its run may wait to start. */
  wait?: AgentTriggerWait;
  /** Since when it waits for a run process. */
  away?: AgentTriggerAway;
  /** When its source wants the run to have started at the latest. */
  startBy?: Date;
  handling?: {
    status: 'started' | 'applied' | 'completed_no_action' | 'failed' | 'cancelled';
    conversationId: string;
    streamId: string;
    generationCreatedAt: number;
    startedAt: Date;
    settledAt?: Date;
    error?: string;
    action?: { toolName: string; toolCallId?: string };
  };
  run?: {
    status: 'running' | 'paused' | 'succeeded' | 'failed' | 'cancelled';
    reason?: string;
    conversationId: string;
    generationCreatedAt?: number;
    startedAt: Date;
    endedAt?: Date;
    checkedAt?: Date;
  };
}

export interface AgentTriggerOrderingBlock {
  availableAt: Date;
  leaseUntil?: Date;
  reason?: 'active_handling';
  startBy?: Date;
  parked?: true;
}

export interface AgentTriggerDeliveryStore {
  claimNext: (input: {
    workerId: string;
    claimToken: string;
    now: Date;
    leaseUntil: Date;
  }) => Promise<AgentTriggerDeliveryRecord | null>;
  findEarlierUnsettled: (
    delivery: AgentTriggerDeliveryRecord,
  ) => Promise<AgentTriggerOrderingBlock | null>;
  getBatch: (
    delivery: Pick<AgentTriggerDeliveryRecord, 'id' | 'batchMemberIds'>,
  ) => Promise<Array<Pick<AgentTriggerDeliveryRecord, 'id' | 'deliveryKey' | 'envelope'>>>;
  release: (input: {
    id: string;
    workerId: string;
    claimToken: string;
    availableAt: Date;
    wait?: AgentTriggerWait;
  }) => Promise<boolean>;
  beginAttempt: (input: {
    id: string;
    workerId: string;
    claimToken: string;
    now: Date;
  }) => Promise<number | null>;
  defer: (input: {
    id: string;
    workerId: string;
    claimToken: string;
    attempt: number;
    availableAt: Date;
    completionSettleUntil?: Date;
    wait?: AgentTriggerWait;
    away?: AgentTriggerAway;
  }) => Promise<boolean | 'expedited'>;
  complete: (input: {
    id: string;
    workerId: string;
    claimToken: string;
    attempt: number;
    result: AgentTriggerExecutionResult;
    settledAt: Date;
    handling?: AgentTriggerDeliveryRecord['handling'];
    run?: AgentTriggerDeliveryRecord['run'];
    awaitTerminalHandling?: true;
  }) => Promise<boolean>;
  retry: (input: {
    id: string;
    workerId: string;
    claimToken: string;
    attempt: number;
    error: AgentTriggerDeliveryFailure;
    availableAt: Date;
    wait?: AgentTriggerWait;
  }) => Promise<boolean>;
  dead: (input: {
    id: string;
    workerId: string;
    claimToken: string;
    attempt: number;
    error: AgentTriggerDeliveryFailure;
    settledAt: Date;
    expiresAt?: Date;
    receiptRetryAt?: Date;
  }) => Promise<boolean>;
}

export interface AgentTriggerDeliveryEngineOptions {
  concurrency?: number;
  leaseMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
  retryCapMs?: number;
  tickMs?: number;
  /** Ceiling for the poll interval while the queue stays empty; any wake or claimed
   *  delivery snaps polling back to `tickMs`, so only true idleness ever waits this long. */
  maxIdleTickMs?: number;
  /** How long a run nobody waits on in person may wait to start. Unset, such a delivery is
   *  refused, retried and given up like any other. */
  startWithinMs?: () => Promise<number>;
  /** How long a run may wait for a run process that takes it. Unset or 0, a run that none took is
   *  retried and given up like any other. */
  awayWithinMs?: () => Promise<number>;
  /** How long a dead-lettered delivery is kept for review before it expires; unset keeps it until an operator acts. */
  deadLetterRetentionMs?: number;
}

export interface AgentTriggerDeliveryEngineDeps {
  store: AgentTriggerDeliveryStore;
  dispatch: (
    envelope: unknown,
    options?: {
      signal?: AbortSignal;
      attempt?: number;
      inDoubt?: boolean;
      maxAttempts?: number;
      deliveryClaimToken?: string;
      completionSettleUntil?: Date;
      requiredWorkerCapability?: string;
    },
  ) => Promise<AgentTriggerExecutionResult>;
  /** Gives a run the original of a text that its row keeps sealed. The row stays as it is. */
  open?: (envelope: unknown) => Promise<unknown>;
  /** Source-owned terminalization must commit before its delivery can become
   * dead, including recovery after a crash that exhausted the attempt budget. */
  settleSourceBeforeDeadLetter?: (
    envelope: unknown,
    failure: AgentTriggerDeliveryFailure,
  ) => Promise<void>;
  /** Called when a delivery was put aside until a place frees. */
  onParked?: () => void;
  now?: () => Date;
  random?: () => number;
  workerId?: string;
}

interface ClaimPassResult {
  count: number;
  processing: Promise<void>[];
  claimFailed?: boolean;
}

export interface AgentTriggerDeliveryEngine {
  start: () => void;
  /** Registers a future eligibility time so the idle poll never sleeps past it. */
  noteEligibleAt: (at: Date) => void;
  stop: () => Promise<void>;
  cancelUser: (userId: string) => Promise<void>;
  releaseUserCancellation: (userId: string) => void;
  wake: () => void;
  runTick: () => Promise<number>;
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return resolved;
}

function failure(error: unknown, attemptedAt: Date): AgentTriggerDeliveryFailure {
  if (error instanceof AgentTriggerExecutionError) {
    return {
      code: error.code ?? 'DELIVERY_REJECTED',
      message: error.message,
      certainty: error.certainty,
      retryable: error.retryable,
      attemptedAt,
      ...(error.status != null && { status: error.status }),
    };
  }
  if (error instanceof AgentTriggerDispatchError) {
    return {
      code: 'INVALID_ENVELOPE',
      message: error.message,
      certainty: 'definite',
      retryable: false,
      attemptedAt,
    };
  }
  return {
    code: 'DELIVERY_FAILED',
    message: error instanceof Error ? error.message : String(error),
    certainty: 'definite',
    retryable: true,
    attemptedAt,
  };
}

/** Why a delivery is dead whose run was given up at its latest start. */
function givenUp(code: StartGivenUp, attemptedAt: Date): AgentTriggerDeliveryFailure {
  return {
    code,
    message: 'The run did not start before its latest start',
    certainty: 'definite',
    retryable: false,
    attemptedAt,
  };
}

function normalizeFailure(failure: AgentTriggerDeliveryFailure): AgentTriggerDeliveryFailure {
  const code = failure.code.trim();
  const message = failure.message.trim();
  return {
    ...failure,
    code: (code.length === 0 ? 'DELIVERY_FAILED' : code).slice(0, MAX_FAILURE_CODE_LENGTH),
    message: (message.length === 0 ? 'Agent trigger delivery failed' : message).slice(
      0,
      MAX_FAILURE_MESSAGE_LENGTH,
    ),
  };
}

/** The delay an execution error asked for, as seconds or an HTTP date, clamped. */
function requestedRetryAfterMs(error: unknown, now: Date): number | undefined {
  if (!(error instanceof AgentTriggerExecutionError) || error.retryAfter == null) {
    return;
  }
  const seconds = Number(error.retryAfter);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1_000, MAX_RETRY_AFTER_MS);
  }
  const absolute = Date.parse(error.retryAfter);
  if (Number.isFinite(absolute) && absolute > now.getTime()) {
    return Math.min(absolute - now.getTime(), MAX_RETRY_AFTER_MS);
  }
  return;
}

/** A readiness deferral may ask to wait longer than the default re-check, never
 * shorter: waiting producers back off by age, while every existing `retryAfter`
 * below the default keeps the cadence it has always had. */
function readinessDeferMs(error: unknown, now: Date): number {
  return Math.max(DEFAULT_DEFER_MS, requestedRetryAfterMs(error, now) ?? 0);
}

function retryAt(
  error: unknown,
  attempt: number,
  now: Date,
  baseMs: number,
  capMs: number,
  random: () => number,
): Date {
  const requestedMs = requestedRetryAfterMs(error, now);
  if (requestedMs != null) {
    return new Date(now.getTime() + requestedMs);
  }
  const exponent = Math.min(attempt - 1, 30);
  const delay = Math.min(baseMs * 2 ** exponent, capMs);
  return new Date(now.getTime() + Math.floor(delay / 2 + random() * (delay / 2)));
}

function isAccountDeletionDeferral(error: unknown): boolean {
  return (
    error instanceof AgentTriggerExecutionError &&
    error.code === 'ACCOUNT_DELETION_IN_PROGRESS' &&
    (error.status === 401 || error.status === 409)
  );
}

function isRuntimeReadinessDeferral(error: unknown): boolean {
  return error instanceof AgentTriggerExecutionError && error.deferWithoutAttempt;
}

/** What a deferred delivery's own wait goes by: the run it comes after, going or still waiting. */
function laneBlock(error: unknown, notReady: boolean): Parameters<typeof heldBack>[1] {
  if (error instanceof AgentTriggerExecutionError && error.startBy != null) {
    return { startBy: error.startBy };
  }
  return notReady ? { reason: 'active_handling' } : {};
}

/** Durable, lease-fenced delivery runner shared by every trusted event source. */
export function createAgentTriggerDeliveryEngine(
  deps: AgentTriggerDeliveryEngineDeps,
  options: AgentTriggerDeliveryEngineOptions = {},
): AgentTriggerDeliveryEngine {
  const concurrency = positiveInteger(options.concurrency, DEFAULT_CONCURRENCY, 'concurrency');
  const leaseMs = positiveInteger(options.leaseMs, DEFAULT_LEASE_MS, 'leaseMs');
  const maxAttempts = positiveInteger(options.maxAttempts, DEFAULT_MAX_ATTEMPTS, 'maxAttempts');
  const retryBaseMs = positiveInteger(options.retryBaseMs, DEFAULT_RETRY_BASE_MS, 'retryBaseMs');
  const retryCapMs = positiveInteger(options.retryCapMs, DEFAULT_RETRY_CAP_MS, 'retryCapMs');
  const tickMs = positiveInteger(options.tickMs, DEFAULT_TICK_MS, 'tickMs');
  const { startWithinMs, awayWithinMs } = options;
  const deadLetterRetentionMs =
    options.deadLetterRetentionMs == null
      ? undefined
      : positiveInteger(options.deadLetterRetentionMs, 1, 'deadLetterRetentionMs');
  const maxIdleTickMs = Math.max(
    tickMs,
    positiveInteger(options.maxIdleTickMs, DEFAULT_MAX_IDLE_TICK_MS, 'maxIdleTickMs'),
  );
  const now = deps.now ?? (() => new Date());
  const random = deps.random ?? Math.random;
  const workerId = deps.workerId ?? `${process.pid}-${randomUUID()}`;
  const controllers = new Map<AbortController, string>();
  const absence = createAbsence();
  let idleStreak = 0;
  /** Future eligibility times this process has seen (sorted, deduplicated, bounded); the
   *  idle timer never sleeps past the earliest, so retries and defers are claimed when
   *  due, not when the backoff happens to wake. On overflow the latest deadline is
   *  dropped and that delivery degrades to idle-poll pickup, bounded by `maxIdleTickMs`
   *  — the same bound that covers deliveries delayed by other replicas. */
  const eligibleDeadlinesMs: number[] = [];
  const MAX_TRACKED_DEADLINES = 64;
  const processing = new Set<Promise<void>>();
  const processingByUser = new Map<string, Set<Promise<void>>>();
  const cancelledUsers = new Set<string>();
  let stopped = false;
  let started = false;
  let repumpRequested = false;
  let timer: NodeJS.Timeout | undefined;
  let activeClaim: Promise<ClaimPassResult> | undefined;

  /**
   * Ends a delivery that failed for good: its source takes note first, then it is dead. While the
   * source cannot, the delivery is kept with its reason and only this step is tried again.
   */
  const settleFailure = async (
    delivery: AgentTriggerDeliveryRecord,
    attempt: number,
    reason: AgentTriggerDeliveryFailure,
  ): Promise<void> => {
    const recorded = normalizeFailure(reason);
    const claim = { id: delivery.id, workerId, claimToken: delivery.claimToken, attempt };
    try {
      await deps.settleSourceBeforeDeadLetter?.(delivery.envelope, recorded);
    } catch (error) {
      logger.error('[agent-triggers] source terminalization failed before dead-lettering', {
        deliveryKey: delivery.deliveryKey,
        error: error instanceof Error ? error.message : String(error),
      });
      const failedAt = now().getTime();
      const elapsed = failedAt - recorded.attemptedAt.getTime();
      const left = SETTLE_RETRY_CAP_MS - elapsed;
      const delay =
        left > 0 ? Math.min(Math.max(elapsed, SETTLE_RETRY_MS), left) : SETTLE_RETRY_CAP_MS;
      const availableAt = new Date(failedAt + delay);
      noteEligibleAt(availableAt);
      await deps.store.retry({
        ...claim,
        error: recorded,
        availableAt,
        ...(delivery.wait != null && { wait: delivery.wait }),
      });
      return;
    }
    const settledAt = now();
    const deadLettered = await deps.store.dead({
      ...claim,
      error: recorded,
      settledAt,
      ...(deadLetterRetentionMs != null && {
        expiresAt: new Date(settledAt.getTime() + deadLetterRetentionMs),
      }),
      ...(recorded.retryable && {
        receiptRetryAt: new Date(settledAt.getTime() + retryCapMs),
      }),
    });
    if (deadLettered) {
      const level = STARTS_GIVEN_UP.has(recorded.code) ? 'info' : 'error';
      logger[level]('[agent-triggers] delivery dead-lettered', {
        deliveryKey: delivery.deliveryKey,
        attempt,
        code: recorded.code,
        certainty: recorded.certainty,
      });
    }
  };

  /**
   * Decides that no run will come for a delivery whose attempts surely started none. The
   * decision is stored before anything acts on it: whichever server claims the delivery next, also
   * after a crash, only settles it.
   */
  const giveUp = async (
    delivery: AgentTriggerDeliveryRecord,
    attempt: number,
    wait: AgentTriggerWait | undefined,
    code: StartGivenUp,
  ): Promise<void> => {
    const at = now();
    noteEligibleAt(at);
    await deps.store.retry({
      id: delivery.id,
      workerId,
      claimToken: delivery.claimToken,
      attempt,
      error: givenUp(code, at),
      availableAt: at,
      ...(wait != null && { wait }),
    });
  };

  /** Whether nobody tried a waiting run in its time. A background result has no such end. */
  const isOverdue = async (delivery: AgentTriggerDeliveryRecord): Promise<boolean> => {
    const { away } = delivery;
    if (away == null || isKept(delivery)) return false;
    const withinMs = (await awayWithinMs?.()) ?? 0;
    return withinMs > 0 && overdue({ ...delivery, away }, now(), withinMs);
  };

  /**
   * Keeps a run that no run process took until one does, without using up an attempt. Answers
   * whether that was decided here: a run that an earlier attempt may have started is not called
   * missed at the end of its time, and a background result is never given up. Both go on as after
   * any other failure then.
   */
  const waitForReturn = async (
    delivery: AgentTriggerDeliveryRecord,
    attempt: number,
    at: Date,
    { inDoubt, wait }: { inDoubt: boolean; wait?: AgentTriggerWait },
  ): Promise<boolean> => {
    const withinMs = (await awayWithinMs?.()) ?? 0;
    if (withinMs <= 0) return false;
    const away = awayOf(delivery, absence.refused(at), at);
    const until = awayUntil(delivery, away, withinMs);
    if (until.getTime() <= at.getTime()) {
      if (inDoubt || isKept(delivery)) return false;
      await giveUp(delivery, attempt, wait, START_EXPIRED);
      return true;
    }
    const availableAt = nextTry(away, until, at, random);
    noteEligibleAt(availableAt);
    const waiting = await deps.store.defer({
      id: delivery.id,
      workerId,
      claimToken: delivery.claimToken,
      attempt,
      availableAt,
      away,
      ...(wait != null && { wait }),
    });
    if (waiting && delivery.away == null) {
      logger.info('[agent-triggers] delivery waits for a run process', {
        deliveryKey: delivery.deliveryKey,
        startBy: until.toISOString(),
      });
    }
    return true;
  };

  const processDelivery = async (delivery: AgentTriggerDeliveryRecord): Promise<void> => {
    const userId = String(delivery.user);
    const windowMs =
      startWithinMs != null && delivery.requiredWorkerCapability == null && waits(delivery.envelope)
        ? await startWithinMs()
        : undefined;
    /** What a release of a waiting delivery writes back, so that it keeps its turn. */
    const kept = (): { wait?: AgentTriggerWait } =>
      windowMs == null ? {} : { wait: waitOf(delivery, now().getTime(), windowMs) };
    if (cancelledUsers.has(userId)) {
      await deps.store.release({
        id: delivery.id,
        workerId,
        claimToken: delivery.claimToken,
        availableAt: now(),
        ...kept(),
      });
      return;
    }

    // A delivery that failed for good is only settled again, with the reason it failed for. A
    // requeue clears that reason, so the run then starts afresh.
    const { lastError } = delivery;
    if (delivery.attempts >= maxAttempts || lastError?.retryable === false) {
      await settleFailure(
        delivery,
        delivery.attempts,
        lastError ?? failure(new Error('Delivery attempt limit was already exhausted'), now()),
      );
      return;
    }

    const code = windowMs == null ? undefined : expired(delivery, now().getTime());
    if (code != null) {
      await giveUp(delivery, delivery.attempts, kept().wait, code);
      return;
    }
    if (await isOverdue(delivery)) {
      await giveUp(delivery, delivery.attempts, kept().wait, START_EXPIRED);
      return;
    }

    const block = await deps.store.findEarlierUnsettled(delivery);
    if (block != null) {
      const recheckAt =
        now().getTime() +
        (block.reason === 'active_handling' || block.parked
          ? ACTIVE_HANDLING_RECHECK_MS
          : ORDERING_RECHECK_MS);
      // A parked delivery is woken early, and only one that waits itself is woken after it.
      const sleeps = block.leaseUntil == null && (windowMs != null || !block.parked);
      const nextCheck = sleeps ? Math.max(recheckAt, block.availableAt.getTime()) : recheckAt;
      noteEligibleAt(new Date(nextCheck));
      await deps.store.release({
        id: delivery.id,
        workerId,
        claimToken: delivery.claimToken,
        availableAt: new Date(nextCheck),
        ...(windowMs != null && {
          wait: heldBack(waitOf(delivery, now().getTime(), windowMs), block, {
            now: now().getTime(),
            next: new Date(nextCheck),
            windowMs,
          }),
        }),
      });
      if (windowMs != null && block.parked) {
        deps.onParked?.();
      }
      return;
    }

    if (stopped) {
      await deps.store.release({
        id: delivery.id,
        workerId,
        claimToken: delivery.claimToken,
        availableAt: now(),
        ...kept(),
      });
      return;
    }

    if (cancelledUsers.has(userId)) {
      await deps.store.release({
        id: delivery.id,
        workerId,
        claimToken: delivery.claimToken,
        availableAt: now(),
        ...kept(),
      });
      return;
    }

    const attempt = await deps.store.beginAttempt({
      id: delivery.id,
      workerId,
      claimToken: delivery.claimToken,
      now: now(),
    });
    if (attempt == null) {
      return;
    }

    const doubt = mayHaveStarted(delivery);
    const controller = new AbortController();
    controllers.set(controller, userId);
    if (stopped || cancelledUsers.has(userId)) {
      controller.abort(new Error('Agent trigger delivery engine is stopping'));
    }
    try {
      let result: AgentTriggerExecutionResult;
      try {
        const members = await deps.store.getBatch(delivery);
        const [root, ...others] = await Promise.all(
          [delivery, ...members].map(async ({ deliveryKey, envelope }) => ({
            deliveryKey,
            envelope: deps.open ? await deps.open(envelope) : envelope,
          })),
        );
        const dispatchEnvelope =
          others.length === 0 ? root.envelope : createAgentTriggerBatchEnvelope(root, others);
        result = await deps.dispatch(dispatchEnvelope, {
          signal: controller.signal,
          attempt,
          ...((delivery.requeueCount ?? 0) > 0 && { requeued: true }),
          ...(doubt && { inDoubt: true }),
          maxAttempts,
          deliveryClaimToken: delivery.claimToken,
          ...(delivery.completionSettleUntil != null && {
            completionSettleUntil: delivery.completionSettleUntil,
          }),
          ...(delivery.requiredWorkerCapability != null && {
            requiredWorkerCapability: delivery.requiredWorkerCapability,
          }),
        });
        absence.over();
      } catch (error) {
        const attemptedAt = now();
        const deletionCancelled = controller.signal.aborted && cancelledUsers.has(userId);
        if (
          !deletionCancelled &&
          error instanceof AgentTriggerExecutionError &&
          error.notTaken &&
          (await waitForReturn(delivery, attempt, attemptedAt, { inDoubt: doubt, ...kept() }))
        ) {
          return;
        }
        const deletionRejected = isAccountDeletionDeferral(error);
        const runtimeNotReady = isRuntimeReadinessDeferral(error);
        if (
          windowMs != null &&
          error instanceof AgentTriggerExecutionError &&
          error.code === PLACE_REFUSED
        ) {
          const wait: AgentTriggerWait = {
            ...waitOf(delivery, attemptedAt.getTime(), windowMs),
            refusedAt: attemptedAt,
          };
          if (wait.by.getTime() <= attemptedAt.getTime()) {
            await giveUp(delivery, attempt, wait, START_NO_CAPACITY);
            return;
          }
          noteEligibleAt(wait.by);
          const parked = await deps.store.defer({
            id: delivery.id,
            workerId,
            claimToken: delivery.claimToken,
            attempt,
            availableAt: wait.by,
            wait: { ...wait, clear: attempt - 1, parkedUntil: wait.by },
          });
          if (parked) {
            deps.onParked?.();
            logger.info('[agent-triggers] delivery waits for a free place', {
              deliveryKey: delivery.deliveryKey,
              startBy: wait.by.toISOString(),
            });
          }
          return;
        }
        if (
          error instanceof AgentTriggerDeliveryDeferredError ||
          deletionCancelled ||
          deletionRejected ||
          runtimeNotReady
        ) {
          let delayMs = DEFAULT_DEFER_MS;
          if (error instanceof AgentTriggerDeliveryDeferredError) {
            delayMs = error.delayMs;
          } else if (runtimeNotReady) {
            delayMs = readinessDeferMs(error, attemptedAt);
          }
          const availableAt =
            (error instanceof AgentTriggerExecutionError && error.deferUntil) ||
            new Date(attemptedAt.getTime() + delayMs);
          noteEligibleAt(availableAt);
          const deferred = await deps.store.defer({
            id: delivery.id,
            workerId,
            claimToken: delivery.claimToken,
            attempt,
            availableAt,
            ...(error instanceof AgentTriggerExecutionError &&
              error.deferUntil != null && {
                completionSettleUntil: error.deferUntil,
              }),
            /** A conversation that is busy, or not started yet, is no lack of a place. */
            ...(windowMs != null && {
              wait: heldBack(
                waitOf(delivery, attemptedAt.getTime(), windowMs),
                laneBlock(error, runtimeNotReady),
                { now: attemptedAt.getTime(), next: availableAt, windowMs },
              ),
            }),
          });
          if (deferred) {
            let reason = 'pre_dispatch';
            if (deletionCancelled || deletionRejected) {
              reason = 'account_deletion';
            } else if (runtimeNotReady) {
              reason = 'runtime_readiness';
            }
            logger.info('[agent-triggers] delivery deferred without consuming an attempt', {
              deliveryKey: delivery.deliveryKey,
              reason,
              ...(error instanceof AgentTriggerExecutionError &&
                error.code != null && { code: error.code }),
              availableAt: availableAt.toISOString(),
            });
          }
          return;
        }
        if (
          windowMs != null &&
          error instanceof AgentTriggerExecutionError &&
          error.code === START_EXPIRED
        ) {
          const wait = waitOf(delivery, attemptedAt.getTime(), windowMs);
          await giveUp(delivery, attempt, wait, START_EXPIRED);
          return;
        }
        const recorded = normalizeFailure(failure(error, attemptedAt));
        if (!recorded.retryable || attempt >= maxAttempts) {
          await settleFailure(delivery, attempt, recorded);
          return;
        }
        const availableAt = retryAt(error, attempt, attemptedAt, retryBaseMs, retryCapMs, random);
        noteEligibleAt(availableAt);
        const retrying = await deps.store.retry({
          id: delivery.id,
          workerId,
          claimToken: delivery.claimToken,
          attempt,
          error: recorded,
          availableAt,
          ...kept(),
        });
        if (retrying) {
          logger.warn('[agent-triggers] delivery scheduled for retry', {
            deliveryKey: delivery.deliveryKey,
            attempt,
            code: recorded.code,
            certainty: recorded.certainty,
            availableAt: availableAt.toISOString(),
          });
        }
        return;
      }

      const settledAt = now();
      try {
        const handling = startedHandling(delivery, result, settledAt);
        const run = startedRun(delivery, result, settledAt);
        await deps.store.complete({
          id: delivery.id,
          workerId,
          claimToken: delivery.claimToken,
          attempt,
          result,
          settledAt,
          ...(delivery.awaitTerminalHandling === true && { awaitTerminalHandling: true }),
          ...(handling != null && { handling }),
          ...(run != null && { run }),
        });
      } catch (error) {
        const recorded: AgentTriggerDeliveryFailure = {
          code: 'RESULT_PERSISTENCE_FAILED',
          message: error instanceof Error ? error.message : String(error),
          certainty: 'ambiguous',
          retryable: true,
          attemptedAt: settledAt,
        };
        const availableAt = retryAt(error, attempt, settledAt, retryBaseMs, retryCapMs, random);
        noteEligibleAt(availableAt);
        const retrying = await deps.store.retry({
          id: delivery.id,
          workerId,
          claimToken: delivery.claimToken,
          attempt,
          error: recorded,
          availableAt,
          ...kept(),
        });
        if (retrying) {
          logger.warn(
            '[agent-triggers] accepted delivery result could not be persisted; retrying',
            {
              deliveryKey: delivery.deliveryKey,
              attempt,
              availableAt: availableAt.toISOString(),
            },
          );
        }
      }
    } finally {
      controllers.delete(controller);
    }
  };

  const claimOne = (): Promise<AgentTriggerDeliveryRecord | null> => {
    const claimedAt = now();
    return deps.store.claimNext({
      workerId,
      claimToken: randomUUID(),
      now: claimedAt,
      leaseUntil: new Date(claimedAt.getTime() + leaseMs),
    });
  };

  /** Handles a claimed delivery and keeps its slot taken until then. */
  const startDelivery = (delivery: AgentTriggerDeliveryRecord): Promise<void> => {
    const userId = String(delivery.user);
    const task = processDelivery(delivery).catch((error) => {
      logger.error('[agent-triggers] delivery processing failed:', error);
    });
    const tracked = task.finally(() => {
      processing.delete(tracked);
      const userProcessing = processingByUser.get(userId);
      userProcessing?.delete(tracked);
      if (userProcessing?.size === 0) {
        processingByUser.delete(userId);
      }
      if (started && !stopped) {
        queueMicrotask(wake);
      }
    });
    processing.add(tracked);
    const userProcessing = processingByUser.get(userId) ?? new Set<Promise<void>>();
    userProcessing.add(tracked);
    processingByUser.set(userId, userProcessing);
    return tracked;
  };

  const runClaimPass = async (): Promise<ClaimPassResult> => {
    if (stopped) {
      return { count: 0, processing: [] };
    }
    const openSlots = concurrency - processing.size;
    if (openSlots <= 0) {
      return { count: 0, processing: [] };
    }

    const batch: Promise<void>[] = [];
    /* Most messages come alone. The first starts as soon as it is claimed, and only a second one
     * sends all other free slots looking, so that a lone message costs one empty search. */
    for (const searches of [1, 1, openSlots - 2]) {
      if (searches <= 0 || openSlots === batch.length || stopped) break;
      const claims = await Promise.allSettled(Array.from({ length: searches }, () => claimOne()));
      let found = 0;
      for (const claim of claims) {
        if (claim.status === 'rejected') {
          logger.error('[agent-triggers] delivery claim failed:', claim.reason);
          if (batch.length === 0) return { count: 0, processing: [], claimFailed: true };
        } else if (claim.value != null) {
          batch.push(startDelivery(claim.value));
          found += 1;
        }
      }
      if (found < searches) break;
    }
    return { count: batch.length, processing: batch };
  };

  const claimAvailable = withDetachedTelemetry((): Promise<ClaimPassResult> => {
    if (activeClaim != null) {
      return activeClaim;
    }
    activeClaim = runAsSystem(runClaimPass)
      .catch((error) => {
        logger.error('[agent-triggers] delivery claim pass failed:', error);
        return { count: 0, processing: [], claimFailed: true };
      })
      .then((result) => {
        /** Only a pass that confirmed an empty queue may advance the idle backoff: work
         *  resets it, and a failed claim proves nothing, so it polls on at the base
         *  cadence — the pre-backoff status quo through an outage and at recovery. */
        idleStreak = result.count === 0 && result.claimFailed !== true ? idleStreak + 1 : 0;
        return result;
      })
      .finally(() => {
        activeClaim = undefined;
        if (repumpRequested && !stopped) {
          repumpRequested = false;
          queueMicrotask(wake);
        }
      });
    return activeClaim;
  }, 'trigger');

  const runTick = async (): Promise<number> => {
    const batch = await claimAvailable();
    await Promise.allSettled(batch.processing);
    return batch.count;
  };

  const claimOnce = (): void => {
    if (activeClaim != null) {
      repumpRequested = true;
      return;
    }
    void claimAvailable();
  };

  function noteEligibleAt(at: Date): void {
    const eligibleAtMs = at.getTime();
    if (!Number.isFinite(eligibleAtMs) || stopped) {
      return;
    }
    const insertAt = eligibleDeadlinesMs.findIndex((deadline) => deadline >= eligibleAtMs);
    if (insertAt !== -1 && eligibleDeadlinesMs[insertAt] === eligibleAtMs) {
      return;
    }
    eligibleDeadlinesMs.splice(
      insertAt === -1 ? eligibleDeadlinesMs.length : insertAt,
      0,
      eligibleAtMs,
    );
    if (eligibleDeadlinesMs.length > MAX_TRACKED_DEADLINES) {
      eligibleDeadlinesMs.pop();
    }
    if (started && eligibleDeadlinesMs[0] === eligibleAtMs) {
      schedule();
    }
  }

  /** A wake is evidence of work — an enqueue or a finished delivery — so it snaps the
   *  idle backoff and the poll timer back to the base cadence before claiming. */
  function wake(): void {
    if (stopped) {
      return;
    }
    idleStreak = 0;
    if (started) {
      schedule();
    }
    claimOnce();
  }

  const schedule = () => {
    if (stopped) {
      return;
    }
    if (timer != null) {
      clearTimeout(timer);
    }
    let delay = Math.min(tickMs * 2 ** idleStreak, maxIdleTickMs);
    if (eligibleDeadlinesMs.length > 0) {
      delay = Math.max(0, Math.min(delay, eligibleDeadlinesMs[0] - now().getTime()));
    }
    /** Created under the root context too: `schedule()` runs from `wake()` inside
     * request handlers, and each tick reschedules from its own callback. */
    timer = context.with(ROOT_CONTEXT, () =>
      setTimeout(async () => {
        if (stopped) {
          return;
        }
        const nowMs = now().getTime();
        while (eligibleDeadlinesMs.length > 0 && eligibleDeadlinesMs[0] <= nowMs) {
          eligibleDeadlinesMs.shift();
        }
        await claimAvailable();
        schedule();
      }, delay),
    );
    timer.unref();
  };

  return {
    start: () => {
      if (started || stopped) {
        return;
      }
      started = true;
      wake();
    },
    stop: async () => {
      stopped = true;
      if (timer != null) {
        clearTimeout(timer);
      }
      for (const controller of controllers.keys()) {
        controller.abort();
      }
      await activeClaim?.catch(() => undefined);
      await Promise.allSettled([...processing]);
    },
    cancelUser: async (userId) => {
      cancelledUsers.add(userId);
      for (const [controller, activeUserId] of controllers) {
        if (activeUserId === userId) {
          controller.abort(new Error('Agent trigger delivery cancelled for account deletion'));
        }
      }
      await activeClaim?.catch(() => undefined);
      const userProcessing = processingByUser.get(userId);
      if (userProcessing != null) {
        await Promise.allSettled([...userProcessing]);
      }
    },
    releaseUserCancellation: (userId) => {
      cancelledUsers.delete(userId);
    },
    wake,
    noteEligibleAt,
    runTick,
  };
}
