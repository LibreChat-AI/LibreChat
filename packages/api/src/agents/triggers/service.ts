import {
  AGENT_BACKGROUND_COMPLETION_RECEIPT_BATCHING_DEFAULT,
  AGENT_COMPLETION_SETTLE_MS_DEFAULT,
} from 'librechat-data-provider';
import {
  AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_RECEIPT_V2,
  AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_BATCH_V3,
  AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_V1,
  AGENT_TRIGGER_WORKER_CAPABILITY_DETACHED_ACTION_V1,
  AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V1,
  AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V2,
  AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V3,
  AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V4,
  AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_RUN_BUDGET_V1,
  AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_MESSAGE_V1,
  AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_START_V1,
  AGENT_TRIGGER_WORKER_CAPABILITY_SUBSCRIPTION_MANUAL_V1,
  AGENT_TRIGGER_WORKER_CAPABILITY_SUBSCRIPTION_MANUAL_V2,
  AGENT_TRIGGER_WORKER_CAPABILITY_FIXED_SCHEDULE_V1,
  logger,
  runAsSystem,
} from '@librechat/data-schemas';
import type {
  AgentTriggerDeliveryMethods,
  AgentTriggerDeliveryStatusRecord,
} from '@librechat/data-schemas';
import type {
  AgentTriggerDeliveryFailure,
  AgentTriggerDeliveryEngine,
  AgentTriggerDeliveryEngineDeps,
  AgentTriggerDeliveryEngineOptions,
  AgentTriggerDeliveryRecord,
  AgentTriggerDeliveryStore,
} from './engine';
import type {
  AgentTriggerExecutionHost,
  AgentTriggerExecutionHostDeps,
  AgentTriggerExecutionResult,
} from './host';
import type { AgentTriggerEnqueueOptions, PreparedAgentTriggerDelivery } from './delivery';
import type { PlaceFreedListener } from '~/middleware/concurrency';
import type { ReadWaitSettings, WaitSettings } from './wait';
import type { KeyAuthority } from '../responses/authority';
import type { AgentTriggerEnvelope } from './envelope';
import type { BoundAddress } from '../../app/origin';
import type { TriggerText } from './text';
import {
  waits,
  MAX_WAITING_DEFAULT,
  AgentTriggerQueueFullError,
  START_WITHIN_MINUTES_DEFAULT,
  MAX_WAITING_PER_USER_DEFAULT,
} from './wait';
import {
  SETTLE_RETRY_CAP_MS,
  createAgentTriggerDeliveryEngine,
  AgentTriggerDeliveryDeferredError,
} from './engine';
import { generateAgentTriggerToken, generateFixedScheduleToken } from '../../crypto/jwt';
import { AgentTriggerExecutionError, createAgentTriggerExecutionHost } from './host';
import { BACKGROUND_TOOL_COMPLETION_SOURCE } from '../backgroundCompletionWakeup';
import { isShutdownInProgress, registerShutdownTask } from '../../app/shutdown';
import { createIdleRecoveryLoop, resolveIdleCeilingMs } from '../recovery';
import { SUBAGENT_COMPLETION_SOURCE } from '../subagentCompletionWakeup';
import { fingerprintOf, prepareAgentTriggerDelivery } from './delivery';
import { withDetachedTelemetry } from '~/protection/detached';
import { SUBSCRIPTION_SOURCE } from '../authority/context';
import { AGENT_QUEUED_TURN_SOURCE } from '../chat/origin';
import { selfOriginFromAddress } from '../../app/origin';
import { parseAgentTriggerEnvelope } from './envelope';
import { getSafeErrorMetadata } from '~/utils/errors';
import { WAITING_RETRY_CAP_MS } from './backoff';

/**
 * How long an event that cannot be put on record is tried again. After that it is dead without a
 * row, and an admin may requeue it. Not a setting: nothing is lost whatever its value.
 */
const RECORD_FOR_MS = SETTLE_RETRY_CAP_MS;

/**
 * Whether an event was refused for good and had no run. One that only ran out of attempts, as in
 * an outage, may still start later, and one whose outcome is not known may have started: both
 * are left for a requeue, which a row would bar.
 */
function refusedForGood({ certainty, retryable }: AgentTriggerDeliveryFailure): boolean {
  return certainty === 'definite' && !retryable;
}

/** Internal sources whose deliveries wait on a result or on their parent generation. */
const COMPLETION_WAKEUP_SOURCES = [BACKGROUND_TOOL_COMPLETION_SOURCE, SUBAGENT_COMPLETION_SOURCE];
/** A settled generation also releases the user's queued turns, which wake-ups yield to. */
const SETTLED_CONVERSATION_SOURCES = [...COMPLETION_WAKEUP_SOURCES, AGENT_QUEUED_TURN_SOURCE];

export const AGENT_TRIGGER_TOKEN_TTL = '60s';
const DEFAULT_USER_DRAIN_TIMEOUT_MS = 35_000;
const DEFAULT_USER_DRAIN_POLL_MS = 100;
const DEFAULT_PURGE_RECOVERY_INTERVAL_MS = 30_000;
const DEFAULT_PURGE_RECOVERY_MAX_IDLE_INTERVAL_MS = 2 * 60_000;
const DEFAULT_PURGE_RECOVERY_LIMIT = 25;
/** How often a place that freed unseen, as on another server, is looked for while events wait. */
const LINE_PASS_INTERVAL_MS = 10_000;
/** The same with nothing known to wait; an event put aside here returns to the interval above. */
const LINE_PASS_MAX_IDLE_INTERVAL_MS = 60_000;
const LINE_PASS_OWNERS = 50;

/** An event's run gave its place back. */
export interface AgentTriggerPlaceFreed {
  placeOf: string;
  /** It was a place of the deployment's as well, so anyone's run may have it. */
  open?: boolean;
}

/** The process that creates and delivers work, for one that only executes runs. */
export interface AgentTriggerProducer {
  enqueue: AgentTriggerService['enqueue'];
  wake: (input: AgentTriggerCompletionExpedite | AgentTriggerPlaceFreed) => Promise<void>;
}

export interface AgentTriggerServiceOptions {
  /** Work is created and delivered there; no queue is read and no recovery runs here. */
  producer?: AgentTriggerProducer;
  completionResultBatchSize?: number;
  completionSettleMs?: number;
  completionReceiptBatching?: boolean;
  address?: BoundAddress | string | null;
  deadLetterRetentionDays?: number;
  /** The deployment-wide `eventDriven.idlePolling.maxIntervalMs`, when configured. It replaces the
   *  delivery claim and maintenance caps below, and `queuedTurnMaxIntervalMs` where the host
   *  starts the queued-turn loop. */
  idleCeilingMs?: number;
  idlePolling?: {
    queuedTurnMaxIntervalMs?: number;
    maintenanceMaxIntervalMs?: number;
    deliveryMaxIntervalMs?: number;
    completionWaitMaxIntervalMs?: number;
  };
}

/** A principal's deliveries resuming one conversation, or exact deliveries. */
export type AgentTriggerCompletionExpedite =
  | {
      user: string;
      conversationId: string;
      taskIds?: string[];
      /** The conversation's generation ended, which its queued turns wait for too. */
      settled?: boolean;
    }
  | { deliveryKeys: string[] };

export interface AgentTriggerSourceDispatcher {
  workerCapability: string;
  dispatch: AgentTriggerExecutionHost['dispatch'];
  /** Ends what the delivery was for before the queue gives it up. Must be repeatable. */
  settleBeforeDeadLetter?: (
    envelope: AgentTriggerEnvelope,
    failure: AgentTriggerDeliveryFailure,
  ) => Promise<void>;
  /** Bounded source publication recovery. The canonical queue owns scheduling. */
  recoverPending?: (limit: number, activity: { found: boolean }) => Promise<number>;
}

export interface AgentTriggerServiceDeps {
  /** Protocol-owned execution handlers reuse this queue without going through chat ingress. */
  sourceDispatchers?: ReadonlyMap<string, AgentTriggerSourceDispatcher>;
  /** Records an accepted manual subscription delivery before execution. */
  recordManualActivity?: (envelope: AgentTriggerEnvelope) => Promise<void>;
  /** Source-owned live authority recheck immediately before queued dispatch. */
  authorizeSource?: (envelope: AgentTriggerEnvelope) => Promise<void>;
  /** Seals the text of schedules and subscriptions in its row where their owner's policy asks for it. */
  text?: TriggerText;
  fetch?: AgentTriggerExecutionHostDeps['fetch'];
  getTimezone?: AgentTriggerExecutionHostDeps['getTimezone'];
  prepareContinue?: AgentTriggerExecutionHostDeps['prepareContinue'];
  skipForBalance?: AgentTriggerExecutionHostDeps['skipForBalance'];
  mintToken?: AgentTriggerExecutionHostDeps['mintToken'];
  timeoutMs?: number;
  methods?: AgentTriggerDeliveryPersistence;
  deliveryOptions?: AgentTriggerDeliveryEngineOptions;
  isPrincipalActive?: (userId: string) => boolean | Promise<boolean>;
  userDrainTimeoutMs?: number;
  userDrainPollMs?: number;
  purgeRecoveryIntervalMs?: number;
  purgeRecoveryLimit?: number;
  reclaimCheckpointDeletions?: (limit: number, activity?: { found: boolean }) => Promise<number>;
  supportsDetachedActionCompletion?: () => boolean;
  settleSourceBeforeDeadLetter?: AgentTriggerDeliveryEngineDeps['settleSourceBeforeDeadLetter'];
  /** Puts an event on record that will never get a run. Repeatable; a failure is tried again. */
  settleGivenUp?: (envelope: unknown, failure: AgentTriggerDeliveryFailure) => Promise<void>;
  /** Told whose run gave its place back, once the place is free. */
  subscribePlaceFreed?: (listener: PlaceFreedListener) => () => void;
  /** Whether a person has a place of their own left, for a place another process saw freed. */
  mayStart?: (userId: string) => Promise<boolean>;
  /** `endpoints.agents.events.runs`: how long an event's run waits to start, and how many may. */
  getEventRuns?: ReadWaitSettings;
  /** `endpoints.agents.host.startWithinMinutes`: how long a run waits for a run process. */
  getHostWaitMinutes?: () => Promise<number>;
  /** Whether an API key still holds. An event is checked against its key when its run starts. */
  authorizeKey?: (
    owner: { userId: string; tenantId?: string },
    agentId: string,
    keyId: string,
  ) => Promise<KeyAuthority>;
  /** Subscribes to generations reaching a terminal state; returns an unsubscribe. */
  subscribeGenerationSettled?: (
    listener: (event: AgentTriggerGenerationSettledEvent) => void,
  ) => () => void;
}

/** The part of a settled generation that decides which waiting deliveries it may unblock. */
export interface AgentTriggerGenerationSettledEvent {
  userId: string;
  conversationId: string;
}

export interface AgentTriggerDeliveryReceipt {
  id: string;
  deliveryKey: string;
  status: Exclude<AgentTriggerStoredRecord['status'], 'batched'>;
  availableAt: Date;
  replayed: boolean;
}

export class AgentTriggerServiceUnavailableError extends AgentTriggerDeliveryDeferredError {
  constructor(message: string) {
    super(message);
    this.name = 'AgentTriggerServiceUnavailableError';
  }
}

/** Acyclic composition seam: install the canonical producer before listening.
 * Readiness remains owned by that producer; binding never caches a ready flag. */
export function createAgentTriggerProducerBinding() {
  let producer: Pick<AgentTriggerService, 'enqueue' | 'isReady'> | undefined;
  return {
    bind(value: Pick<AgentTriggerService, 'enqueue' | 'isReady'>): void {
      if (producer && (producer.enqueue !== value.enqueue || producer.isReady !== value.isReady))
        throw new Error('Agent trigger producer is already bound');
      producer = { enqueue: value.enqueue, isReady: value.isReady };
    },
    isReady: (): boolean => producer?.isReady() === true,
    enqueue: async (
      ...args: Parameters<AgentTriggerService['enqueue']>
    ): ReturnType<AgentTriggerService['enqueue']> => {
      if (!producer)
        throw new AgentTriggerServiceUnavailableError('Agent trigger producer is not bound');
      return producer.enqueue(...args);
    },
  };
}

export interface AgentTriggerStoredHistoryEntry {
  attempt: number;
  outcome: 'succeeded' | 'retry' | 'dead';
  at: Date;
  workerId: string;
  error?: AgentTriggerDeliveryFailure;
}

export interface AgentTriggerStoredRecord extends Omit<AgentTriggerDeliveryRecord, 'claimToken'> {
  claimToken?: string;
  tenantId?: string;
  result?: unknown;
  history?: AgentTriggerStoredHistoryEntry[];
  settledAt?: Date;
  expiresAt?: Date;
  requeueCount?: number;
}

/** Persistence contract implemented by the data-schemas method bundle. */
export interface AgentTriggerDeliveryPersistence {
  ensureAgentTriggerDeliveryIndexes: () => Promise<void>;
  enqueueAgentTriggerDelivery: (
    input: PreparedAgentTriggerDelivery,
  ) => Promise<{ delivery: AgentTriggerStoredRecord; replayed: boolean }>;
  joinAgentTriggerBatch?: (
    input: PreparedAgentTriggerDelivery,
  ) => Promise<
    { joined: true; delivery: AgentTriggerStoredRecord; replayed: boolean } | { joined: false }
  >;
  claimNextAgentTriggerDelivery: (
    input: Parameters<AgentTriggerDeliveryStore['claimNext']>[0] & {
      workerCapabilities?: string[];
    },
  ) => ReturnType<AgentTriggerDeliveryStore['claimNext']>;
  findEarlierAgentTriggerDelivery: AgentTriggerDeliveryStore['findEarlierUnsettled'];
  getAgentTriggerDeliveryBatch: AgentTriggerDeliveryStore['getBatch'];
  releaseAgentTriggerDelivery: AgentTriggerDeliveryStore['release'];
  beginAgentTriggerDeliveryAttempt: AgentTriggerDeliveryStore['beginAttempt'];
  deferAgentTriggerDeliveryAttempt: AgentTriggerDeliveryStore['defer'];
  completeAgentTriggerDelivery: AgentTriggerDeliveryMethods['completeAgentTriggerDelivery'];
  retireAgentTriggerDelivery: AgentTriggerDeliveryMethods['retireAgentTriggerDelivery'];
  renewAgentTriggerDeliveryProducerLease: AgentTriggerDeliveryMethods['renewAgentTriggerDeliveryProducerLease'];
  persistAgentBackgroundToolResult?: AgentTriggerDeliveryMethods['persistAgentBackgroundToolResult'];
  expediteAgentTriggerDeliveries?: AgentTriggerDeliveryMethods['expediteAgentTriggerDeliveries'];
  countWaitingAgentTriggerDeliveries?: AgentTriggerDeliveryMethods['countWaitingAgentTriggerDeliveries'];
  wakeParkedAgentTriggerDeliveries?: AgentTriggerDeliveryMethods['wakeParkedAgentTriggerDeliveries'];
  getAgentBackgroundToolResultClaim?: AgentTriggerDeliveryMethods['getAgentBackgroundToolResultClaim'];
  releaseAgentBackgroundToolResultClaims?: AgentTriggerDeliveryMethods['releaseAgentBackgroundToolResultClaims'];
  retryAgentTriggerDelivery: AgentTriggerDeliveryStore['retry'];
  deadLetterAgentTriggerDelivery: AgentTriggerDeliveryMethods['deadLetterAgentTriggerDelivery'];
  getAgentTriggerDelivery: (deliveryKey: string) => Promise<AgentTriggerStoredRecord | null>;
  getAgentTriggerDeliveryStatus: (
    deliveryKey: string,
    userId: string,
    sourceKeyId: string,
    tenantId?: string,
  ) => Promise<AgentTriggerDeliveryStatusRecord | null>;
  getAgentTriggerDeadLetters: (limit?: number) => Promise<AgentTriggerStoredRecord[]>;
  requeueAgentTriggerDelivery: (
    id: string,
    availableAt: Date,
    scope?: { tenantId: string | undefined; except?: readonly string[] },
  ) => Promise<AgentTriggerStoredRecord | null>;
  countActiveAgentTriggerDeliveriesByUser: (userId: string, now: Date) => Promise<number>;
  recoverAgentTriggerLanePublications: (
    limit?: number,
    activity?: { found: boolean },
  ) => Promise<number>;
  recoverAgentTriggerBatchReceipts: (
    limit?: number,
    activity?: { found: boolean },
  ) => Promise<number>;
  reclaimInactiveAgentTriggerLanes: (
    limit?: number,
    activity?: { found: boolean },
  ) => Promise<number>;
  prepareAgentTriggerUserPurge: (
    userId: string,
    fenceStartedAt: Date,
    tenantId?: string,
  ) => Promise<void>;
  cancelAgentTriggerUserPurge: (userId: string, fenceStartedAt: Date) => Promise<boolean>;
  recoverAgentTriggerUserPurges: (limit?: number, activity?: { found: boolean }) => Promise<number>;
  expireLegacyAgentEventActorReceipts?: (
    now: Date,
    limit?: number,
    activity?: { found: boolean },
  ) => Promise<number>;
  deleteAgentTriggerDeliveriesByUser: (userId: string) => Promise<void>;
}

export interface AgentTriggerService {
  /** Canonical producer admission capability, including shutdown and durable queue readiness. */
  isReady: () => boolean;
  /** Set the dispatch origin without starting a queue consumer or maintenance. */
  bindDispatch: (address: AgentTriggerServiceOptions['address']) => void;
  initialize: (options?: AgentTriggerServiceOptions) => Promise<void>;
  stop: () => Promise<void>;
  dispatch: (
    envelope: unknown,
    options?: { signal?: AbortSignal },
  ) => Promise<AgentTriggerExecutionResult>;
  enqueue: (
    envelope: unknown,
    options?: AgentTriggerEnqueueOptions,
  ) => Promise<AgentTriggerDeliveryReceipt>;
  /**
   * Puts a windowed delivery into the open batch at the tail of its lane, or nowhere: a
   * delivery that finds no batch it may join is not queued, and `joined: false` says so.
   */
  join: (
    envelope: unknown,
    options: AgentTriggerEnqueueOptions,
  ) => Promise<{ joined: false } | { joined: true; replayed: boolean; deliveryKey: string }>;
  getDelivery: (deliveryKey: string) => Promise<AgentTriggerStoredRecord | null>;
  getDeliveryStatus: (
    deliveryKey: string,
    userId: string,
    sourceKeyId: string,
    tenantId?: string,
  ) => Promise<AgentTriggerDeliveryStatusRecord | null>;
  getDeadLetters: (limit?: number) => Promise<AgentTriggerStoredRecord[]>;
  /** With a `scope`, only a dead delivery of that tenant partition is revived, and none from a source in `except`. */
  requeue: (
    id: string,
    availableAt?: Date,
    scope?: { tenantId: string | undefined; except?: readonly string[] },
  ) => Promise<AgentTriggerStoredRecord | null>;
  retire: (
    deliveryKey: string,
    sourceId: string,
    reason: string,
    options?: { onlyIfUnclaimed?: boolean; onlyIfDead?: boolean; requireTransition?: boolean },
  ) => Promise<boolean>;
  renewProducerLease: (deliveryKey: string, sourceId: string, leaseUntil: Date) => Promise<boolean>;
  persistBackgroundToolResult: (input: {
    deliveryKey: string;
    sourceId: string;
    result: {
      status: 'completed' | 'error' | 'cancelled';
      output: string;
      settledAt: Date;
    };
  }) => Promise<boolean>;
  getBackgroundToolResultClaim: (
    input: Parameters<AgentTriggerDeliveryMethods['getAgentBackgroundToolResultClaim']>[0],
  ) => ReturnType<AgentTriggerDeliveryMethods['getAgentBackgroundToolResultClaim']>;
  getBackgroundCompletionResultBatchSize: () => number;
  getBackgroundCompletionReceiptBatching: () => boolean;
  /** Longest a waiting completion delivery re-checks readiness. */
  getCompletionWaitMaxIntervalMs: () => number;
  getCompletionSettleMs: () => number;
  /** Best effort: moves waiting completion deliveries forward after what they wait on changed. */
  expediteCompletionWakeups: (input: AgentTriggerCompletionExpedite) => void;
  /** Best effort: starts a waiting run in a place that another process saw freed. */
  fillPlace: (freed: AgentTriggerPlaceFreed) => void;
  releaseBackgroundToolResultClaims: AgentTriggerDeliveryMethods['releaseAgentBackgroundToolResultClaims'];
  drainUser: (userId: string) => Promise<void>;
  prepareUserPurge: (userId: string, fenceStartedAt: Date, tenantId?: string) => Promise<void>;
  cancelUserPurge: (userId: string, fenceStartedAt: Date) => Promise<boolean>;
  purgeUser: (userId: string) => Promise<void>;
}

/** A producer can commit durable state before an inline finalizer fails. Keep
 * its authoritative result intact, but wake maintenance for the remaining marker.
 * Rejections are uncertain commits, so they also request recovery. Healthy writes
 * do not turn every delivered event into a full maintenance sweep. */
async function withMaintenanceRecovery<T>(
  operation: (recovery: { required: boolean }) => Promise<T>,
  wake: () => void,
): Promise<T> {
  const recovery = { required: false };
  try {
    return await operation(recovery);
  } catch (error) {
    recovery.required = true;
    throw error;
  } finally {
    if (recovery.required) wake();
  }
}

function createDeliveryStore(
  methods: AgentTriggerDeliveryPersistence,
  supportsDetachedActionCompletion: () => boolean,
  wakeMaintenance: () => void,
  sourceCapabilities: string[] = [],
): AgentTriggerDeliveryStore {
  return {
    claimNext: (input) =>
      methods.claimNextAgentTriggerDelivery({
        ...input,
        workerCapabilities: [
          ...sourceCapabilities,
          AGENT_TRIGGER_WORKER_CAPABILITY_FIXED_SCHEDULE_V1,
          AGENT_TRIGGER_WORKER_CAPABILITY_SUBSCRIPTION_MANUAL_V1,
          AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_RECEIPT_V2,
          AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_BATCH_V3,
          AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_V1,
          AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V1,
          AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V2,
          AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V3,
          AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V4,
          AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_RUN_BUDGET_V1,
          AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_MESSAGE_V1,
          AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_START_V1,
          ...(supportsDetachedActionCompletion()
            ? [AGENT_TRIGGER_WORKER_CAPABILITY_DETACHED_ACTION_V1]
            : []),
        ],
      }),
    findEarlierUnsettled: methods.findEarlierAgentTriggerDelivery,
    getBatch: methods.getAgentTriggerDeliveryBatch,
    release: methods.releaseAgentTriggerDelivery,
    beginAttempt: methods.beginAgentTriggerDeliveryAttempt,
    defer: methods.deferAgentTriggerDeliveryAttempt,
    complete: (input) =>
      withMaintenanceRecovery(
        (recovery) => methods.completeAgentTriggerDelivery(input, recovery),
        wakeMaintenance,
      ),
    retry: methods.retryAgentTriggerDelivery,
    dead: (input) =>
      withMaintenanceRecovery(
        (recovery) => methods.deadLetterAgentTriggerDelivery(input, recovery),
        wakeMaintenance,
      ),
  };
}

/** A stored delivery status as callers read it: the queue's internal states are not theirs. */
export function publicReceiptStatus(
  status: AgentTriggerStoredRecord['status'],
): AgentTriggerDeliveryReceipt['status'] {
  if (status === 'batched' || status === 'capability_pending') {
    return 'pending';
  }
  if (status === 'capability_staging' || status === 'joining') {
    return 'staging';
  }
  if (status === 'capability_dead') {
    return 'dead';
  }
  return status === 'capability_leased' ? 'leased' : status;
}

function requireDeliveryOrigin(boundOrigin: string | undefined): void {
  const value = process.env.AGENT_TRIGGERS_SELF_URL ?? boundOrigin;
  let url: URL;
  try {
    url = new URL(value ?? '');
  } catch {
    throw new AgentTriggerServiceUnavailableError(
      'Durable agent trigger delivery requires a valid listener address or AGENT_TRIGGERS_SELF_URL',
    );
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw new AgentTriggerServiceUnavailableError(
      'Durable agent trigger delivery requires an HTTP(S) self URL without credentials',
    );
  }
}

const inactivePrincipal = (): AgentTriggerServiceUnavailableError =>
  new AgentTriggerServiceUnavailableError('Agent trigger delivery principal is no longer active');

/** Production composition for trusted, in-process trigger producers. */
export function createAgentTriggerService(deps: AgentTriggerServiceDeps = {}): AgentTriggerService {
  const userDrainTimeoutMs = deps.userDrainTimeoutMs ?? DEFAULT_USER_DRAIN_TIMEOUT_MS;
  const userDrainPollMs = deps.userDrainPollMs ?? DEFAULT_USER_DRAIN_POLL_MS;
  const purgeRecoveryIntervalMs =
    deps.purgeRecoveryIntervalMs ?? DEFAULT_PURGE_RECOVERY_INTERVAL_MS;
  const purgeRecoveryLimit = deps.purgeRecoveryLimit ?? DEFAULT_PURGE_RECOVERY_LIMIT;
  const supportsDetachedActionCompletion = deps.supportsDetachedActionCompletion ?? (() => false);
  if (!Number.isSafeInteger(userDrainTimeoutMs) || userDrainTimeoutMs <= 0) {
    throw new TypeError('userDrainTimeoutMs must be a positive integer');
  }
  if (!Number.isSafeInteger(userDrainPollMs) || userDrainPollMs <= 0) {
    throw new TypeError('userDrainPollMs must be a positive integer');
  }
  if (!Number.isSafeInteger(purgeRecoveryIntervalMs) || purgeRecoveryIntervalMs <= 0) {
    throw new TypeError('purgeRecoveryIntervalMs must be a positive integer');
  }
  if (!Number.isSafeInteger(purgeRecoveryLimit) || purgeRecoveryLimit <= 0) {
    throw new TypeError('purgeRecoveryLimit must be a positive integer');
  }
  let boundOrigin: string | undefined;
  const bindDispatch = (address: AgentTriggerServiceOptions['address']) => {
    boundOrigin = selfOriginFromAddress(address) ?? boundOrigin;
  };
  let backgroundCompletionResultBatchSize = 8;
  let backgroundCompletionReceiptBatching = AGENT_BACKGROUND_COMPLETION_RECEIPT_BATCHING_DEFAULT;
  let completionSettleMs = AGENT_COMPLETION_SETTLE_MS_DEFAULT;
  const eventRuns = async (): Promise<WaitSettings> => (await deps.getEventRuns?.()) ?? {};
  const startWithinMs = async (): Promise<number> =>
    ((await eventRuns()).startWithinMinutes ?? START_WITHIN_MINUTES_DEFAULT) * 60_000;
  let lineLoop: ReturnType<typeof createIdleRecoveryLoop> | undefined;
  /** The owner the last line pass stopped at; absent when it reached the end. */
  let lineCursor: string | undefined;
  let completionWaitMaxIntervalMs = WAITING_RETRY_CAP_MS;
  let deliveryEngine: AgentTriggerDeliveryEngine | undefined;
  let initializePromise: Promise<void> | undefined;
  let purgeRecoveryPromise: Promise<boolean> | undefined;
  let purgeRecoveryLoop: ReturnType<typeof createIdleRecoveryLoop> | undefined;
  let deliveryReady = false;
  let producer: AgentTriggerProducer | undefined;
  let stopping = false;
  const isPrincipalActive = deps.isPrincipalActive;
  const host: AgentTriggerExecutionHost = createAgentTriggerExecutionHost({
    getBaseUrl: (options) => {
      const origin =
        options?.localOnly === true
          ? boundOrigin
          : (process.env.AGENT_TRIGGERS_SELF_URL ?? boundOrigin);
      if (origin == null) {
        throw new Error('Agent trigger service has not been initialized with a listener address');
      }
      return origin;
    },
    mintToken:
      deps.mintToken ??
      ((principal, _envelope, digest) =>
        digest == null
          ? generateAgentTriggerToken(principal.userId, AGENT_TRIGGER_TOKEN_TTL)
          : generateFixedScheduleToken(principal, digest, AGENT_TRIGGER_TOKEN_TTL)),
    skipForBalance: deps.skipForBalance,
    ...(deps.fetch != null && { fetch: deps.fetch }),
    ...(deps.getTimezone != null && { getTimezone: deps.getTimezone }),
    ...(deps.prepareContinue != null && {
      prepareContinue: deps.prepareContinue,
    }),
    ...(deps.timeoutMs != null && { timeoutMs: deps.timeoutMs }),
  });

  const readyMethods = (): AgentTriggerDeliveryPersistence | undefined =>
    deliveryReady && !isShutdownInProgress() ? deps.methods : undefined;

  const requireMethods = (): AgentTriggerDeliveryPersistence => {
    const methods = readyMethods();
    if (methods == null) {
      throw new AgentTriggerServiceUnavailableError(
        'Durable agent trigger delivery is not ready on this server',
      );
    }
    return methods;
  };

  const requireCleanupMethods = (): AgentTriggerDeliveryPersistence => {
    if (deps.methods == null) {
      throw new AgentTriggerServiceUnavailableError(
        'Durable agent trigger delivery is not configured on this server',
      );
    }
    return deps.methods;
  };

  const requireActivePrincipal = async (userId: string): Promise<void> => {
    if (isPrincipalActive != null && !(await runAsSystem(async () => isPrincipalActive(userId)))) {
      throw inactivePrincipal();
    }
  };

  type Write = <T>(
    delivery: PreparedAgentTriggerDelivery,
    write: (delivery: PreparedAgentTriggerDelivery) => Promise<T>,
  ) => Promise<T>;
  const writeOnce: Write = (delivery, write) => write(delivery);

  /**
   * A repeated delivery can be stored with markers and come again without, or the other way round:
   * the policy changed, or a server of another release stored it. It is the same delivery if the
   * texts are the same.
   */
  const sameText =
    (text: TriggerText, fingerprint: string): Write =>
    async (delivery, write) => {
      try {
        return await write(delivery);
      } catch (error) {
        if (!(error instanceof Error) || error.name !== 'AgentTriggerDeliveryConflictError') {
          throw error;
        }
        const held = await requireMethods().getAgentTriggerDelivery(delivery.deliveryKey);
        if (held == null) throw error;
        const opened = await text.open(held.envelope).catch(() => null);
        if (opened == null || fingerprintOf(parseAgentTriggerEnvelope(opened)) !== fingerprint) {
          throw error;
        }
        return write({ ...delivery, fingerprint: held.fingerprint });
      }
    };

  /**
   * The delivery to store for a person who may still start runs. The text of its owner is kept
   * with markers where their policy replaces something in it.
   */
  const prepare = async (envelope: unknown, options?: AgentTriggerEnqueueOptions) => {
    const plain = prepareAgentTriggerDelivery(envelope, options);
    const { text } = deps;
    if (text == null || !text.isOwned(plain.envelope)) {
      await requireActivePrincipal(plain.user);
      return { prepared: plain, same: writeOnce };
    }
    const policy = await text.readPolicy(plain.user);
    if (policy == null) throw inactivePrincipal();
    const sealed = await text.seal(plain.envelope, policy);
    const same = sameText(text, plain.fingerprint);
    if (sealed == null) return { prepared: plain, same };
    const kept = prepareAgentTriggerDelivery(sealed.envelope, options);
    const { sealedInput } = sealed;
    const prepared: PreparedAgentTriggerDelivery = {
      ...kept,
      envelope: { ...kept.envelope, sealedInput },
      envelopeBytes: kept.envelopeBytes + Buffer.byteLength(sealedInput),
    };
    return { prepared, same };
  };

  /** An event is checked against its API key when its run starts. */
  const requireApiKey = async ({ mode, event, principal, target }: AgentTriggerEnvelope) => {
    if (deps.authorizeKey == null || event.source.type !== 'remote_api_key') return;
    const { userId, tenantId } = principal;
    const held = await deps.authorizeKey({ userId, tenantId }, target.agentId, event.source.id);
    if (held.ok) return;
    const gone = held.reason === 'key';
    throw new AgentTriggerExecutionError(
      gone
        ? 'The API key of this event no longer exists.'
        : 'The API key of this event may no longer run this agent.',
      {
        mode,
        certainty: 'definite',
        retryable: false,
        code: gone ? 'API_KEY_GONE' : 'API_KEY_NOT_ALLOWED',
        status: gone ? 401 : 403,
      },
    );
  };

  const dispatchForActivePrincipal = async (
    envelope: unknown,
    options?: {
      signal?: AbortSignal;
      attempt?: number;
      requeued?: boolean;
      inDoubt?: boolean;
      maxAttempts?: number;
      deliveryClaimToken?: string;
      completionSettleUntil?: Date;
      requiredWorkerCapability?: string;
    },
  ): Promise<AgentTriggerExecutionResult> => {
    const parsed = parseAgentTriggerEnvelope(envelope);
    await requireActivePrincipal(parsed.principal.userId);
    await deps.authorizeSource?.(parsed);
    await requireApiKey(parsed);
    if (
      options?.requiredWorkerCapability === AGENT_TRIGGER_WORKER_CAPABILITY_SUBSCRIPTION_MANUAL_V2
    ) {
      if (!deps.recordManualActivity) {
        throw new AgentTriggerServiceUnavailableError('Manual activity recording is unavailable');
      }
      options.signal?.throwIfAborted();
      await deps.recordManualActivity(parsed);
    }
    const source = deps.sourceDispatchers?.get(parsed.event.source.type);
    if (source) return source.dispatch(parsed, options);
    return host.dispatch(parsed, options);
  };

  /** A source with its own dispatcher settles its own deliveries. */
  const settleSource: NonNullable<
    AgentTriggerDeliveryEngineDeps['settleSourceBeforeDeadLetter']
  > = async (envelope, failure) => {
    let parsed: AgentTriggerEnvelope | undefined;
    try {
      parsed = parseAgentTriggerEnvelope(envelope);
    } catch {
      /* A malformed envelope names no source. */
    }
    const source = parsed && deps.sourceDispatchers?.get(parsed.event.source.type);
    if (parsed && source?.settleBeforeDeadLetter)
      return source.settleBeforeDeadLetter(parsed, failure);
    if (parsed?.event.source.type === SUBSCRIPTION_SOURCE && refusedForGood(failure)) {
      try {
        await deps.settleGivenUp?.(parsed, failure);
      } catch (error) {
        if (Date.now() - failure.attemptedAt.getTime() < RECORD_FOR_MS) throw error;
        logger.error('[agent-triggers] gave up putting an event on record', {
          deliveryId: parsed.deliveryId,
          code: failure.code,
          ...getSafeErrorMetadata(error),
        });
      }
    }
    await deps.settleSourceBeforeDeadLetter?.(envelope, failure);
  };

  const drainUser = async (userId: string): Promise<void> => {
    const methods = requireMethods();
    await deliveryEngine?.cancelUser(userId);

    try {
      const deadline = Date.now() + userDrainTimeoutMs;
      while (
        (await runAsSystem(async () =>
          methods.countActiveAgentTriggerDeliveriesByUser(userId, new Date()),
        )) > 0
      ) {
        if (Date.now() >= deadline) {
          throw new AgentTriggerServiceUnavailableError(
            `Timed out draining active agent trigger deliveries for user ${userId}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, userDrainPollMs));
      }
    } finally {
      deliveryEngine?.releaseUserCancellation(userId);
    }
  };

  const recoverPurges = withDetachedTelemetry((): Promise<boolean> => {
    if (deps.methods == null || stopping) {
      return Promise.resolve(false);
    }
    if (purgeRecoveryPromise != null) {
      return purgeRecoveryPromise;
    }
    const methods = deps.methods;
    /** Independent maintenance operations fail alone: a rejection is logged
     * and counted as zero progress instead of aborting the pass, so one broken
     * cleanup (e.g. an engine-specific query rejection) can never starve the
     * others. Batch-receipt recovery is NOT independent: lane reclamation
     * consumes the lane-cleanup markers, and running it against a
     * half-recovered batch clears a request that a later successful recovery
     * can no longer re-arm, retaining the lane permanently — so reclamation
     * still waits for a batch-recovery pass that did not fail. */
    let failed = false;
    const activity = { found: false };
    const isolated = async (label: string, run: () => Promise<number>): Promise<number> => {
      try {
        return await run();
      } catch (error) {
        failed = true;
        logger.error(
          `[agent-triggers] durable delivery maintenance step failed (${label}):`,
          error,
        );
        return 0;
      }
    };
    const current = runAsSystem(async () => {
      const [
        purgedUsers,
        publishedLanes,
        batchRecovery,
        expiredLegacyActorReceipts,
        retiredCheckpointDeletions,
        recoveredSourceOutboxes,
      ] = await Promise.all([
        isolated('user purges', () =>
          methods.recoverAgentTriggerUserPurges(purgeRecoveryLimit, activity),
        ),
        isolated('lane publications', () =>
          methods.recoverAgentTriggerLanePublications(purgeRecoveryLimit, activity),
        ),
        methods.recoverAgentTriggerBatchReceipts(purgeRecoveryLimit, activity).then(
          (count) => ({ succeeded: true as const, count }),
          (error) => {
            failed = true;
            logger.error(
              '[agent-triggers] durable delivery maintenance step failed (batch receipts):',
              error,
            );
            return { succeeded: false as const, count: 0 };
          },
        ),
        isolated(
          'legacy actor receipts',
          () =>
            methods.expireLegacyAgentEventActorReceipts?.(
              new Date(),
              purgeRecoveryLimit,
              activity,
            ) ?? Promise.resolve(0),
        ),
        isolated(
          'checkpoint deletion evidence',
          () =>
            deps.reclaimCheckpointDeletions?.(purgeRecoveryLimit, activity) ?? Promise.resolve(0),
        ),
        Promise.all(
          [...(deps.sourceDispatchers?.entries() ?? [])].map(([name, source]) =>
            isolated(
              `source outbox ${name}`,
              () => source.recoverPending?.(purgeRecoveryLimit, activity) ?? Promise.resolve(0),
            ),
          ),
        ).then((counts) => counts.reduce((sum, count) => sum + count, 0)),
      ]);
      const recoveredBatches = batchRecovery.count;
      const reclaimedLanes = batchRecovery.succeeded
        ? await isolated('lane reclamation', () =>
            methods.reclaimInactiveAgentTriggerLanes(purgeRecoveryLimit, activity),
          )
        : 0;
      if (publishedLanes > 0) {
        deliveryEngine?.wake();
      }
      if (
        purgedUsers > 0 ||
        publishedLanes > 0 ||
        recoveredBatches > 0 ||
        reclaimedLanes > 0 ||
        expiredLegacyActorReceipts > 0 ||
        retiredCheckpointDeletions > 0 ||
        recoveredSourceOutboxes > 0
      ) {
        logger.info('[agent-triggers] recovered durable delivery maintenance', {
          purgedUsers,
          publishedLanes,
          recoveredBatches,
          reclaimedLanes,
          expiredLegacyActorReceipts,
          retiredCheckpointDeletions,
          recoveredSourceOutboxes,
        });
      }
      return (
        !failed &&
        !activity.found &&
        purgedUsers === 0 &&
        publishedLanes === 0 &&
        recoveredBatches === 0 &&
        reclaimedLanes === 0 &&
        expiredLegacyActorReceipts === 0 &&
        retiredCheckpointDeletions === 0 &&
        recoveredSourceOutboxes === 0
      );
    })
      .catch((error) => {
        logger.error('[agent-triggers] durable delivery maintenance failed:', error);
        return false;
      })
      .finally(() => {
        if (purgeRecoveryPromise === current) {
          purgeRecoveryPromise = undefined;
        }
      });
    purgeRecoveryPromise = current;
    return current;
  }, 'trigger');

  const startPurgeRecovery = (): void => {
    void purgeRecoveryLoop?.start();
  };

  const tellProducer = (input: AgentTriggerCompletionExpedite | AgentTriggerPlaceFreed): void => {
    void producer
      ?.wake(input)
      .catch((error) =>
        logger.warn('[agent-triggers] failed to wake waiting work:', getSafeErrorMetadata(error)),
      );
  };

  /** Moves waiting completion deliveries forward when what they wait on has
   * changed, and marks held ones so their next deferral re-checks at once. The
   * claim pass always runs: a matching delivery may already be due here without
   * having moved. Best effort: a missed expedite only means the delivery
   * re-checks at its backoff instead of immediately. */
  const expediteCompletions = withDetachedTelemetry(
    (input: AgentTriggerCompletionExpedite): void => {
      if (producer != null) return tellProducer(input);
      const expedite = deps.methods?.expediteAgentTriggerDeliveries;
      if (expedite == null || !deliveryReady || stopping) {
        return;
      }
      let sourceIds: readonly string[] = COMPLETION_WAKEUP_SOURCES;
      if ('user' in input && input.taskIds != null) sourceIds = [SUBAGENT_COMPLETION_SOURCE];
      else if ('user' in input && input.settled) sourceIds = SETTLED_CONVERSATION_SOURCES;
      void runAsSystem(() =>
        expedite({
          ...('user' in input
            ? {
                user: input.user,
                conversationId: input.conversationId,
                ...(input.taskIds != null && { taskIds: input.taskIds }),
              }
            : { deliveryKeys: input.deliveryKeys }),
          sourceIds,
          now: new Date(),
        }),
      )
        .then(() => deliveryEngine?.wake())
        .catch((error) =>
          logger.warn('[agent-triggers] failed to expedite waiting completion deliveries:', error),
        );
    },
    'trigger',
  );

  const hasRoom = async ({ envelope, user }: PreparedAgentTriggerDelivery): Promise<boolean> => {
    const {
      concurrent,
      concurrentPerUser,
      maxWaiting = MAX_WAITING_DEFAULT,
      maxWaitingPerUser = MAX_WAITING_PER_USER_DEFAULT,
    } = await eventRuns();
    // Without a limit on event runs nothing waits for a place; the queue only works through.
    if (concurrentPerUser === 0 && concurrent === 0) return true;
    const waiting = await deps.methods?.countWaitingAgentTriggerDeliveries?.({
      user,
      sourceId: envelope.event.source.id,
      limit: Math.max(maxWaiting, maxWaitingPerUser),
    });
    return waiting == null || (waiting.source < maxWaiting && waiting.user < maxWaitingPerUser);
  };

  /** A write to the queue that wakes the maintenance when it failed half way. */
  const maintained = <T>(write: () => Promise<T>): Promise<T> =>
    withMaintenanceRecovery(write, () => purgeRecoveryLoop?.wake());

  /** The last admission of each owner whose events are being queued here. */
  const admissions = new Map<string, Promise<unknown>>();

  /** Runs one owner's admissions one after the other, so each counts the ones before it. */
  const inTurn = async <T>(user: string, admit: () => Promise<T>): Promise<T> => {
    const turn = (admissions.get(user) ?? Promise.resolve()).then(admit, admit);
    admissions.set(user, turn);
    try {
      return await turn;
    } finally {
      if (admissions.get(user) === turn) admissions.delete(user);
    }
  };

  /**
   * Queues a run that may wait, unless as many wait already as may. An event that a waiting run
   * still gathers adds no run, and one queued before is answered as it was then. Other servers
   * admit on their own count, so the limit can be passed by one event for each of them.
   */
  const enqueueWaiting = (
    delivery: PreparedAgentTriggerDelivery,
  ): ReturnType<AgentTriggerDeliveryPersistence['enqueueAgentTriggerDelivery']> =>
    inTurn(delivery.user, async () => {
      const methods = requireMethods();
      if (await hasRoom(delivery)) {
        return maintained(() => methods.enqueueAgentTriggerDelivery(delivery));
      }
      const { joinAgentTriggerBatch } = methods;
      if (delivery.coalesceKey != null && joinAgentTriggerBatch != null) {
        const joined = await maintained(() => joinAgentTriggerBatch(delivery));
        if (joined.joined) return joined;
      }
      if ((await methods.getAgentTriggerDelivery(delivery.deliveryKey)) == null) {
        throw new AgentTriggerQueueFullError();
      }
      return maintained(() => methods.enqueueAgentTriggerDelivery(delivery));
    });

  /**
   * Wakes the next waiting run: one owner's when a run of theirs ended, or a round of owners.
   * With `mayStart`, the place may go to anyone it answers true for, who waited longest first.
   */
  const wakeWaiting = async (
    user?: string,
    mayStart?: (userId: string) => Promise<boolean>,
  ): Promise<boolean> => {
    const wakeParked = deps.methods?.wakeParkedAgentTriggerDeliveries;
    if (wakeParked == null || !deliveryReady || stopping) {
      return true;
    }
    const from = user == null ? lineCursor : undefined;
    const pass = await runAsSystem(() =>
      wakeParked({
        now: new Date(),
        limit: LINE_PASS_OWNERS,
        ...(user != null && { user, mayStart }),
        ...(from != null && { after: from }),
      }),
    );
    if (user == null) {
      lineCursor = pass.after;
    }
    if (pass.woken > 0) {
      deliveryEngine?.wake();
    }
    /** A round that began mid-way says nothing about the owners before it. */
    return pass.owners === 0 && from == null;
  };

  let unsubscribeGenerationSettled: (() => void) | undefined;
  let unsubscribePlaceFreed: (() => void) | undefined;
  const watchSettledGenerations = (): void => {
    unsubscribeGenerationSettled ??= deps.subscribeGenerationSettled?.(
      ({ userId, conversationId }) =>
        expediteCompletions({ user: userId, conversationId, settled: true }),
    );
  };

  const fillFreedPlace = (
    userId: string,
    mayStart?: (userId: string) => Promise<boolean>,
  ): void => {
    void wakeWaiting(userId, mayStart).catch((error) =>
      logger.warn('[agent-triggers] failed to wake a waiting run:', error),
    );
  };
  const watchFreedPlaces = (listener: PlaceFreedListener): void => {
    unsubscribePlaceFreed ??= deps.subscribePlaceFreed?.(
      withDetachedTelemetry<Parameters<PlaceFreedListener>, void>(listener, 'trigger'),
    );
  };

  const stop = async (): Promise<void> => {
    stopping = true;
    deliveryReady = false;
    unsubscribeGenerationSettled?.();
    unsubscribeGenerationSettled = undefined;
    unsubscribePlaceFreed?.();
    unsubscribePlaceFreed = undefined;
    await Promise.all([purgeRecoveryLoop?.stop(), lineLoop?.stop()]);
    await initializePromise?.catch(() => undefined);
    await deliveryEngine?.stop();
    await purgeRecoveryPromise?.catch(() => undefined);
  };

  if (deps.methods != null) {
    registerShutdownTask('agent trigger delivery engine', stop, {
      phase: 'pre-drain',
      priority: 100,
    });
  }

  return {
    isReady: () => (producer != null ? !isShutdownInProgress() : readyMethods() != null),
    bindDispatch,
    initialize: (options = {}) => {
      backgroundCompletionResultBatchSize = options.completionResultBatchSize ?? 8;
      backgroundCompletionReceiptBatching =
        options.completionReceiptBatching ?? AGENT_BACKGROUND_COMPLETION_RECEIPT_BATCHING_DEFAULT;
      completionSettleMs = options.completionSettleMs ?? AGENT_COMPLETION_SETTLE_MS_DEFAULT;
      completionWaitMaxIntervalMs =
        options.idlePolling?.completionWaitMaxIntervalMs ?? WAITING_RETRY_CAP_MS;
      bindDispatch(options.address);
      if (options.producer != null) {
        producer = options.producer;
        watchSettledGenerations();
        watchFreedPlaces((placeOf, mayStart) => tellProducer({ placeOf, open: mayStart != null }));
        return Promise.resolve();
      }
      if (deps.methods == null || deliveryReady) {
        return Promise.resolve();
      }
      if (initializePromise != null) {
        return initializePromise;
      }
      if (stopping || isShutdownInProgress()) {
        return Promise.reject(
          new AgentTriggerServiceUnavailableError(
            'Durable agent trigger delivery cannot start during shutdown',
          ),
        );
      }
      const methods = deps.methods;
      initializePromise = runAsSystem(async () => {
        requireDeliveryOrigin(boundOrigin);
        purgeRecoveryLoop = createIdleRecoveryLoop({
          intervalMs: purgeRecoveryIntervalMs,
          maxIdleIntervalMs: resolveIdleCeilingMs({
            intervalMs: purgeRecoveryIntervalMs,
            defaultMs:
              options.idlePolling?.maintenanceMaxIntervalMs ??
              Math.max(purgeRecoveryIntervalMs, DEFAULT_PURGE_RECOVERY_MAX_IDLE_INTERVAL_MS),
            ceilingMs: options.idleCeilingMs,
          }),
          scan: recoverPurges,
          onError: withDetachedTelemetry((error: unknown) => {
            logger.error('[agent-triggers] durable delivery maintenance failed:', error);
          }, 'trigger'),
        });
        await methods.ensureAgentTriggerDeliveryIndexes();
        if (stopping || isShutdownInProgress()) {
          throw new AgentTriggerServiceUnavailableError(
            'Durable agent trigger delivery cannot start during shutdown',
          );
        }
        const deliveryCeilingMs =
          options.idleCeilingMs ?? options.idlePolling?.deliveryMaxIntervalMs;
        deliveryEngine = createAgentTriggerDeliveryEngine(
          {
            store: createDeliveryStore(
              methods,
              supportsDetachedActionCompletion,
              () => purgeRecoveryLoop?.wake(),
              [
                ...[...(deps.sourceDispatchers?.values() ?? [])].map(
                  (source) => source.workerCapability,
                ),
                ...(deps.recordManualActivity
                  ? [AGENT_TRIGGER_WORKER_CAPABILITY_SUBSCRIPTION_MANUAL_V2]
                  : []),
              ],
            ),
            dispatch: dispatchForActivePrincipal,
            ...(deps.text && { open: deps.text.open }),
            settleSourceBeforeDeadLetter: settleSource,
            onParked: () => lineLoop?.hint(new Date(Date.now() + LINE_PASS_INTERVAL_MS)),
          },
          {
            ...deps.deliveryOptions,
            startWithinMs,
            awayWithinMs: async () => ((await deps.getHostWaitMinutes?.()) ?? 0) * 60_000,
            ...(options.deadLetterRetentionDays != null && {
              deadLetterRetentionMs: options.deadLetterRetentionDays * 24 * 60 * 60_000,
            }),
            ...(deliveryCeilingMs != null && { maxIdleTickMs: deliveryCeilingMs }),
          },
        );
        deliveryReady = true;
        deliveryEngine.start();
        /** Deliveries waiting on a parent resume that parent's conversation, so a
         * settled generation wakes only those, not every waiting task of the user.
         * Queued turns move with them: wake-ups defer to a pending queued turn,
         * which must not wait out its own readiness backoff behind them. */
        watchSettledGenerations();
        watchFreedPlaces(fillFreedPlace);
        lineLoop = createIdleRecoveryLoop({
          intervalMs: LINE_PASS_INTERVAL_MS,
          maxIdleIntervalMs: resolveIdleCeilingMs({
            intervalMs: LINE_PASS_INTERVAL_MS,
            defaultMs: LINE_PASS_MAX_IDLE_INTERVAL_MS,
            ceilingMs: options.idleCeilingMs,
          }),
          jitterMs: 1_000,
          scan: withDetachedTelemetry(() => wakeWaiting(), 'trigger'),
          onError: withDetachedTelemetry((error: unknown) => {
            logger.warn('[agent-triggers] failed to look for waiting runs:', error);
          }, 'trigger'),
        });
        void lineLoop.start();
        startPurgeRecovery();
        logger.info('[agent-triggers] durable delivery engine started');
      }).finally(() => {
        initializePromise = undefined;
      });
      return initializePromise;
    },
    stop,
    dispatch: dispatchForActivePrincipal,
    enqueue: async (envelope, options) => {
      if (producer != null) return producer.enqueue(envelope, options);
      const methods = requireMethods();
      const { prepared, same } = await prepare(envelope, options);
      const awaitTerminalHandling =
        prepared.envelope.mode === 'continue' &&
        prepared.envelope.target.bindingId != null &&
        prepared.envelope.target.sourceKeyId != null;
      const durableDelivery: PreparedAgentTriggerDelivery = {
        ...prepared,
        ...(awaitTerminalHandling && { awaitTerminalHandling: true }),
        ...(prepared.requiredWorkerCapability == null &&
          waits(prepared.envelope) && {
            wait: {
              by: new Date(prepared.availableAt.getTime() + (await startWithinMs())),
              requeues: 0,
            },
          }),
      };
      const queued = await runAsSystem(async () =>
        same(durableDelivery, (delivery) =>
          delivery.wait != null
            ? enqueueWaiting(delivery)
            : maintained(() => methods.enqueueAgentTriggerDelivery(delivery)),
        ),
      );
      try {
        await requireActivePrincipal(String(prepared.user));
      } catch (error) {
        await drainUser(String(prepared.user));
        throw error;
      }
      const eligibleAt = queued.delivery.availableAt;
      if (eligibleAt instanceof Date && eligibleAt.getTime() > Date.now()) {
        deliveryEngine?.noteEligibleAt(eligibleAt);
      } else {
        deliveryEngine?.wake();
      }
      const effective =
        queued.delivery.status === 'batched'
          ? await runAsSystem(async () =>
              methods.getAgentTriggerDeliveryStatus(
                prepared.deliveryKey,
                prepared.user,
                prepared.envelope.event.source.id,
                prepared.tenantId,
              ),
            )
          : null;
      return {
        id: queued.delivery.id,
        deliveryKey: queued.delivery.deliveryKey,
        status: publicReceiptStatus(effective?.status ?? queued.delivery.status),
        availableAt: effective?.availableAt ?? queued.delivery.availableAt,
        replayed: queued.replayed,
      };
    },
    join: async (envelope, options) => {
      const methods = requireMethods();
      // A store without join-only admission joins nothing: the caller routes the event as before.
      if (methods.joinAgentTriggerBatch == null) return { joined: false };
      const join = methods.joinAgentTriggerBatch;
      const { prepared, same } = await prepare(envelope, options);
      const result = await runAsSystem(async () =>
        same(prepared, (delivery) => maintained(() => join(delivery))),
      );
      return result.joined
        ? { joined: true, replayed: result.replayed, deliveryKey: result.delivery.deliveryKey }
        : { joined: false };
    },
    getDelivery: (deliveryKey) =>
      runAsSystem(async () => requireMethods().getAgentTriggerDelivery(deliveryKey)),
    getDeliveryStatus: (deliveryKey, userId, sourceKeyId, tenantId) =>
      runAsSystem(async () =>
        requireMethods().getAgentTriggerDeliveryStatus(deliveryKey, userId, sourceKeyId, tenantId),
      ),
    getDeadLetters: (limit) =>
      runAsSystem(async () => requireMethods().getAgentTriggerDeadLetters(limit)),
    requeue: (id, availableAt = new Date(), scope) =>
      runAsSystem(async () => {
        const methods = requireMethods();
        const revived = await withMaintenanceRecovery(
          () =>
            scope == null
              ? methods.requeueAgentTriggerDelivery(id, availableAt)
              : methods.requeueAgentTriggerDelivery(id, availableAt, scope),
          () => purgeRecoveryLoop?.wake(),
        );
        if (revived != null) {
          if (availableAt.getTime() > Date.now()) {
            deliveryEngine?.noteEligibleAt(availableAt);
          } else {
            deliveryEngine?.wake();
          }
        }
        return revived;
      }),
    retire: (deliveryKey, sourceId, reason, options) =>
      runAsSystem(async () => {
        const methods = requireCleanupMethods();
        const retired = await withMaintenanceRecovery(
          (recovery) =>
            methods.retireAgentTriggerDelivery(
              {
                deliveryKey,
                sourceId,
                reason,
                settledAt: new Date(),
                ...(options?.onlyIfUnclaimed === true ? { onlyIfUnclaimed: true } : {}),
                ...(options?.onlyIfDead === true ? { onlyIfDead: true } : {}),
                ...(options?.requireTransition === true ? { requireTransition: true } : {}),
              },
              recovery,
            ),
          () => purgeRecoveryLoop?.wake(),
        );
        if (retired) {
          deliveryEngine?.wake();
        }
        return retired;
      }),
    // A background tool keeps running while the server drains, and its result must
    // still reach the durable receipt, so producer writes stay available after
    // admissions and the delivery engine stop.
    renewProducerLease: (deliveryKey, sourceId, leaseUntil) =>
      runAsSystem(async () =>
        requireCleanupMethods().renewAgentTriggerDeliveryProducerLease({
          deliveryKey,
          sourceId,
          leaseUntil,
        }),
      ),
    persistBackgroundToolResult: (input) =>
      runAsSystem(async () => {
        const persist = requireCleanupMethods().persistAgentBackgroundToolResult;
        const persisted = persist == null ? false : await persist(input);
        if (persisted) {
          expediteCompletions({ deliveryKeys: [input.deliveryKey] });
        }
        return persisted;
      }),
    getBackgroundToolResultClaim: (input) =>
      runAsSystem(async () => {
        const getClaim = requireCleanupMethods().getAgentBackgroundToolResultClaim;
        return getClaim == null ? null : getClaim(input);
      }),
    getBackgroundCompletionResultBatchSize: () => backgroundCompletionResultBatchSize,
    getBackgroundCompletionReceiptBatching: () => backgroundCompletionReceiptBatching,
    getCompletionSettleMs: () => completionSettleMs,
    getCompletionWaitMaxIntervalMs: () => completionWaitMaxIntervalMs,
    expediteCompletionWakeups: (input) => expediteCompletions(input),
    fillPlace: ({ placeOf, open }) => fillFreedPlace(placeOf, open ? deps.mayStart : undefined),
    releaseBackgroundToolResultClaims: (input) =>
      runAsSystem(async () => {
        const release = requireCleanupMethods().releaseAgentBackgroundToolResultClaims;
        return release == null ? false : release(input);
      }),
    drainUser,
    prepareUserPurge: (userId, fenceStartedAt, tenantId) =>
      runAsSystem(async () => {
        const methods = requireCleanupMethods();
        await withMaintenanceRecovery(
          () => methods.prepareAgentTriggerUserPurge(userId, fenceStartedAt, tenantId),
          () => purgeRecoveryLoop?.wake(),
        );
        purgeRecoveryLoop?.wake();
      }),
    cancelUserPurge: (userId, fenceStartedAt) =>
      runAsSystem(async () =>
        requireCleanupMethods().cancelAgentTriggerUserPurge(userId, fenceStartedAt),
      ),
    // Account deletion may reach this post-commit cleanup after graceful
    // shutdown has begun. Persistence remains usable even though admissions
    // and the delivery engine are deliberately no longer ready.
    purgeUser: (userId) =>
      runAsSystem(async () => {
        const methods = requireCleanupMethods();
        await withMaintenanceRecovery(
          () => methods.deleteAgentTriggerDeliveriesByUser(userId),
          () => purgeRecoveryLoop?.wake(),
        );
        purgeRecoveryLoop?.wake();
      }),
  };
}
