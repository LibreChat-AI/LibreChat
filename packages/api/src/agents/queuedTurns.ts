import { Types } from 'mongoose';
import { randomUUID } from 'node:crypto';
import {
  Constants,
  isAgentsEndpoint,
  isRetiredEndpoint,
  DEFAULT_QUEUED_SEND_LOCK_TIMEOUT_MS,
} from 'librechat-data-provider';
import {
  AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V1,
  AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V2,
  AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V3,
  AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V4,
  AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_RUN_BUDGET_V1,
  AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_MESSAGE_V1,
  logger,
  runAsSystem,
} from '@librechat/data-schemas';
import type {
  AgentQueuedTurnClaim,
  AgentQueuedTurnMethods,
  AgentQueuedTurnRecord,
  AppConfig,
  ConversationMethods,
  IMessage,
  MessageMethods,
} from '@librechat/data-schemas';
import type {
  AgentContinuationAdmissionSource,
  AgentTriggerExecutionHostDeps,
} from './triggers/host';
import type { AgentContinueTriggerEnvelope, AgentTriggerEnvelope } from './triggers/envelope';
import type { EphemeralRunAccess, EphemeralRunAccessResult } from './ephemeral';
import type { SteerPromotionOutcome } from '~/stream/interfaces/IJobStore';
import type { AgentTriggerEnqueueOptions } from './triggers/delivery';
import type { AgentTriggerDeliveryFailure } from './triggers/engine';
import type { GetAppConfigOptions } from '~/app/service';
import { getAgentTriggerIdempotencyKey, parseAgentTriggerEnvelope } from './triggers/envelope';
import { createIdleRecoveryLoop, resolveIdleCeilingMs } from './recovery';
import { createAgentTriggerEnvelope } from './triggers/envelope';
import { withDetachedTelemetry } from '~/protection/detached';
import { AgentTriggerExecutionError } from './triggers/host';
import { acceptsSessionCeiling } from './sessions/budget';
import { AGENT_QUEUED_TURN_SOURCE } from './chat/origin';
import { isShutdownInProgress } from '~/app/shutdown';
import { toEphemeralRequest } from './ephemeral';
import { getSafeErrorMetadata } from '~/utils';

const AGENT_QUEUED_TURN_EVENT = 'agent.queued-turn';
const MESSAGE_SELECT = 'messageId parentMessageId isCreatedByUser createdAt unfinished error';
const CLAIM_LEASE_MS = 2 * 60 * 1000;
const RECONCILIATION_LEASE_MS = 2 * 60 * 1000;
const RECONCILIATION_BACKOFF_BASE_MS = 5_000;
const RECONCILIATION_BACKOFF_MAX_MS = 5 * 60 * 1000;
const DEFAULT_RECOVERY_INTERVAL_MS = 30_000;
const DEFAULT_RECOVERY_MAX_IDLE_INTERVAL_MS = 2 * 60_000;
const DEFAULT_RECOVERY_LIMIT = 100;
/** Outlasts the running-job lifetime (20 min) plus the claim lease, so no late
 * admission receipt can still arrive once an unconfirmed admission is given up. */
const DEFAULT_ADMISSION_UNCONFIRMED_AFTER_MINUTES = 30;
const MAX_FAILURE_CODE_LENGTH = 128;
const MAX_FAILURE_MESSAGE_LENGTH = 2048;
/** PID is commonly identical across container replicas. Keep claim ownership
 * stable within this process while fencing every other process instance. */
const PROCESS_CLAIM_OWNER = `agent-queued-turn:${process.pid}:${randomUUID()}`;

interface GenerationState {
  streamId?: unknown;
  status?: unknown;
  createdAt?: unknown;
  error?: unknown;
  metadata?: {
    idempotencyClientRequestId?: unknown;
    terminalPersistencePending?: unknown;
  };
}

interface GenerationAdmissionEvidence {
  generationId: string;
  generationCreatedAt: number;
}

type GetGenerationAdmissionEvidence = (
  userId: string,
  clientRequestId: string,
  streamId: string,
  conversationId?: string,
) => Promise<GenerationAdmissionEvidence | null>;

type QueuedTurnResolverMethods = AgentQueuedTurnMethods &
  Pick<ConversationMethods, 'getConvo'> &
  Pick<MessageMethods, 'getMessages'>;

/** A promoted steer's terminal hand-off, repeated by its own admission. */
export interface PromotedSteerHandoff {
  conversationId: string;
  steerId: string;
  userId: string;
  tenantId?: string;
  generationCreatedAt: number;
  queuedTurnId: string;
}

export type CompletePromotedSteerHandoff = (
  input: PromotedSteerHandoff,
) => Promise<SteerPromotionOutcome>;

export interface AgentQueuedTurnResolverDeps {
  methods: QueuedTurnResolverMethods;
  getGenerationJob: (conversationId: string) => Promise<GenerationState | null>;
  /** The generation a new one would replace, as the job store compares it: 0 when none is known. */
  getGenerationEpoch?: (conversationId: string) => Promise<number>;
  /** Settles a promoted steer's job-store hand-off before its turn may run. */
  completeSteerHandoff?: CompletePromotedSteerHandoff;
  /** Whether a model-only turn's tools are still allowed; without it none runs. */
  authorizeEphemeralRun?: EphemeralRunAccess;
  getSessionRunBudget?: () => Promise<number | undefined>;
  /** `interface.queuedSendLockTimeoutMs`: how long a message sent from the queue may take to start. */
  getSendLockMs?: (tenantId?: string) => Promise<number | undefined>;
  /** Wakes the conversation's other queued turns, as the end of a run does. */
  expedite?: (input: { user: string; conversationId: string; settled: true }) => void;
  now?: () => number;
  claimBy?: string;
}

export type EnqueueAgentQueuedTurnDelivery = (
  envelope: unknown,
  options?: AgentTriggerEnqueueOptions,
) => Promise<{ deliveryKey: string }>;

export interface AgentQueuedTurnSchedulerDeps {
  methods: AgentQueuedTurnMethods;
  enqueue: EnqueueAgentQueuedTurnDelivery;
  getGenerationAdmissionEvidence: GetGenerationAdmissionEvidence;
  recoveryIntervalMs?: number;
  recoveryLimit?: number;
}

/** What the host tells the queued-turn recovery loop when it starts it. */
export interface AgentQueuedTurnLoopOptions {
  /** The loop's own ceiling, from `endpoints.agents.eventDriven.idlePolling.queuedTurnMaxIntervalMs`. */
  maxIdleIntervalMs?: number;
  /** The deployment-wide `eventDriven.idlePolling.maxIntervalMs`, when configured. It replaces the ceiling above. */
  idleCeilingMs?: number;
  /** `endpoints.agents.eventDriven.queuedTurnUnconfirmedAfterMinutes`: how long an admission
   *  may stay unconfirmed before the turn is settled as not confirmed delivered. */
  admissionUnconfirmedAfterMinutes?: number;
}

export interface AgentQueuedTurnScheduler {
  initialize: (options?: AgentQueuedTurnLoopOptions) => Promise<void>;
  stop: () => Promise<void>;
  schedule: (turn: AgentQueuedTurnRecord) => Promise<string>;
  recover: () => Promise<number>;
}

export interface AgentQueuedTurnLifecycle {
  prepareContinue: NonNullable<AgentTriggerExecutionHostDeps['prepareContinue']>;
  settleBeforeDeadLetter: (
    rawEnvelope: unknown,
    failure: AgentTriggerDeliveryFailure,
  ) => Promise<void>;
  recordExecutionAdmission: (
    rawSource: unknown,
    input: AgentQueuedTurnExecutionAdmission,
  ) => Promise<boolean>;
  verifyExecutionAdmission: (
    rawSource: unknown,
    input: AgentQueuedTurnExecutionAdmission,
  ) => Promise<boolean>;
  initialize: (options?: AgentQueuedTurnLoopOptions) => Promise<void>;
  stop: () => Promise<void>;
  schedule: (turn: AgentQueuedTurnRecord) => Promise<string>;
  cancel: (
    input: Parameters<AgentQueuedTurnMethods['cancelAgentQueuedTurn']>[0],
  ) => ReturnType<AgentQueuedTurnMethods['cancelAgentQueuedTurn']>;
  recover: () => Promise<number>;
}

export interface AgentQueuedTurnLifecycleDeps {
  methods: QueuedTurnResolverMethods;
  getGenerationJob: AgentQueuedTurnResolverDeps['getGenerationJob'];
  getGenerationEpoch?: AgentQueuedTurnResolverDeps['getGenerationEpoch'];
  completeSteerHandoff?: CompletePromotedSteerHandoff;
  authorizeEphemeralRun?: EphemeralRunAccess;
  getSessionRunBudget?: () => Promise<number | undefined>;
  getSendLockMs?: AgentQueuedTurnResolverDeps['getSendLockMs'];
  expedite?: AgentQueuedTurnResolverDeps['expedite'];
  getGenerationAdmissionEvidence: GetGenerationAdmissionEvidence;
  enqueue: EnqueueAgentQueuedTurnDelivery;
  retireDelivery?: (
    deliveryKey: string,
    sourceId: string,
    reason: string,
    options?: { onlyIfDead?: boolean },
  ) => Promise<boolean>;
  getDelivery?: (deliveryKey: string) => Promise<unknown | null>;
  now?: () => number;
  claimBy?: string;
  recoveryIntervalMs?: number;
  recoveryLimit?: number;
}

export interface AgentQueuedTurnExecutionAdmission {
  userMessageId?: string;
  responseMessageId?: string;
  userId: string;
  tenantId?: string;
  conversationId: string;
  clientRequestId: string;
  generationId: string;
  generationCreatedAt: number;
}

export function parseQueuedTurnAdmissionSource(
  raw: unknown,
): AgentContinuationAdmissionSource | null {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  if (!('source' in raw) || raw.source !== AGENT_QUEUED_TURN_SOURCE) {
    return null;
  }
  const sourceId = 'sourceId' in raw ? raw.sourceId : undefined;
  const claimId = 'claimId' in raw ? raw.claimId : undefined;
  const claimBy = 'claimBy' in raw ? raw.claimBy : undefined;
  const effectivePredecessorCreatedAt =
    'effectivePredecessorCreatedAt' in raw ? raw.effectivePredecessorCreatedAt : undefined;
  const lineagePredecessorId = 'lineagePredecessorId' in raw ? raw.lineagePredecessorId : undefined;
  if (
    typeof sourceId !== 'string' ||
    sourceId.length === 0 ||
    sourceId.length > 128 ||
    typeof claimId !== 'string' ||
    claimId.length === 0 ||
    claimId.length > 128 ||
    typeof claimBy !== 'string' ||
    claimBy.length === 0 ||
    claimBy.length > 256 ||
    (effectivePredecessorCreatedAt != null &&
      (typeof effectivePredecessorCreatedAt !== 'number' ||
        !Number.isSafeInteger(effectivePredecessorCreatedAt) ||
        effectivePredecessorCreatedAt < 0)) ||
    (lineagePredecessorId != null &&
      (typeof lineagePredecessorId !== 'string' ||
        lineagePredecessorId.length === 0 ||
        lineagePredecessorId.length > 128))
  ) {
    throw new TypeError('Agent queued turn admission source is invalid');
  }
  return {
    source: AGENT_QUEUED_TURN_SOURCE,
    sourceId,
    claimId,
    claimBy,
    ...(typeof effectivePredecessorCreatedAt === 'number' && {
      effectivePredecessorCreatedAt,
    }),
    ...(typeof lineagePredecessorId === 'string' && { lineagePredecessorId }),
  };
}

/** Commits the source-owned admission receipt only after the controller has
 * invoked the provider implementation. A process death before that boundary
 * leaves the source nonterminal for fail-closed reconciliation. */
async function settleAgentQueuedTurnExecutionAdmission(
  rawSource: unknown,
  input: AgentQueuedTurnExecutionAdmission,
  methods: Pick<AgentQueuedTurnMethods, 'markAgentQueuedTurnAdmitted'>,
): Promise<boolean> {
  const source = parseQueuedTurnAdmissionSource(rawSource);
  if (source == null) {
    return false;
  }
  if (!Types.ObjectId.isValid(input.userId)) {
    throw new TypeError('Agent queued turn admission principal is invalid');
  }
  const settled = await methods.markAgentQueuedTurnAdmitted({
    user: new Types.ObjectId(input.userId),
    ...(input.tenantId != null && { tenantId: input.tenantId }),
    conversationId: input.conversationId,
    queuedTurnId: source.sourceId,
    claimId: source.claimId,
    claimBy: source.claimBy,
    admissionId: input.clientRequestId,
    admissionMode: 'ordinary',
    generationId: input.generationId,
    generationCreatedAt: input.generationCreatedAt,
    userMessageId: input.userMessageId,
    responseMessageId: input.responseMessageId,
    ...(source.effectivePredecessorCreatedAt != null && {
      effectivePredecessorCreatedAt: source.effectivePredecessorCreatedAt,
    }),
    ...(source.lineagePredecessorId != null && {
      lineagePredecessorId: source.lineagePredecessorId,
    }),
    settledAt: new Date(),
  });
  if (settled.outcome === 'conflict') {
    throw new Error('The queued turn execution admission could not be committed');
  }
  return true;
}

/** Deduplicated HTTP success is valid only when the original controller
 * already crossed the provider-invocation boundary and committed its exact
 * source receipt. Never manufacture that receipt from transient job state. */
async function verifyAgentQueuedTurnExecutionAdmission(
  rawSource: unknown,
  input: AgentQueuedTurnExecutionAdmission,
  methods: Pick<AgentQueuedTurnMethods, 'hasAgentQueuedTurnAdmissionReceipt'>,
): Promise<boolean> {
  const source = parseQueuedTurnAdmissionSource(rawSource);
  if (source == null) {
    return false;
  }
  if (!Types.ObjectId.isValid(input.userId)) {
    throw new TypeError('Agent queued turn admission principal is invalid');
  }
  const confirmed = await methods.hasAgentQueuedTurnAdmissionReceipt({
    user: new Types.ObjectId(input.userId),
    ...(input.tenantId != null && { tenantId: input.tenantId }),
    conversationId: input.conversationId,
    queuedTurnId: source.sourceId,
    admissionId: input.clientRequestId,
    generationId: input.generationId,
    generationCreatedAt: input.generationCreatedAt,
    ...(source.effectivePredecessorCreatedAt != null && {
      effectivePredecessorCreatedAt: source.effectivePredecessorCreatedAt,
    }),
    ...(source.lineagePredecessorId != null && {
      lineagePredecessorId: source.lineagePredecessorId,
    }),
  });
  if (!confirmed) {
    throw new Error('The queued turn execution admission is not yet confirmed');
  }
  return true;
}

function createAgentQueuedTurnDeadLetterSettlement({
  methods,
  getGenerationAdmissionEvidence,
  now = Date.now,
}: {
  methods: Pick<AgentQueuedTurnMethods, 'deadLetterAgentQueuedTurn'>;
  getGenerationAdmissionEvidence?: GetGenerationAdmissionEvidence;
  now?: () => number;
}) {
  return async (rawEnvelope: unknown, failure: AgentTriggerDeliveryFailure): Promise<void> => {
    let envelope: AgentTriggerEnvelope;
    try {
      envelope = parseAgentTriggerEnvelope(rawEnvelope);
    } catch {
      return;
    }
    if (envelope.mode !== 'continue') {
      return;
    }
    const queuedTurnId = payloadQueuedTurnId(envelope);
    if (queuedTurnId === undefined) {
      return;
    }
    if (queuedTurnId === null || !Types.ObjectId.isValid(envelope.principal.userId)) {
      return;
    }
    const deliveryKey = getAgentTriggerIdempotencyKey(envelope);
    const admissionEvidence = await getGenerationAdmissionEvidence?.(
      envelope.principal.userId,
      deliveryKey,
      envelope.target.conversationId,
      envelope.target.conversationId,
    );
    const settled = await methods.deadLetterAgentQueuedTurn({
      user: new Types.ObjectId(envelope.principal.userId),
      ...(envelope.principal.tenantId != null && { tenantId: envelope.principal.tenantId }),
      conversationId: envelope.target.conversationId,
      queuedTurnId,
      deliveryKey,
      settledAt: new Date(now()),
      failure: normalizeFailure(failure.code, failure.message),
      ...(admissionEvidence != null && { admissionEvidence }),
    });
    if (settled.outcome === 'conflict') {
      throw new Error('Queued turn delivery no longer owns its source row');
    }
  };
}

function executionError(
  message: string,
  options: {
    code: string;
    retryable: boolean;
    deferWithoutAttempt?: boolean;
    status?: number;
    retryAfter?: string;
  },
): AgentTriggerExecutionError {
  return new AgentTriggerExecutionError(message, {
    mode: 'continue',
    certainty: 'definite',
    ...options,
  });
}

function isGenerationActive(job: GenerationState | null): boolean {
  return (
    job?.status === 'running' ||
    job?.status === 'requires_action' ||
    job?.metadata?.terminalPersistencePending === true
  );
}

function sameTenant(actual: unknown, expected: string | undefined): boolean {
  return expected == null ? actual == null : actual === expected;
}

/** A saved agent's turn runs only in a conversation still on that agent, and a
 * model-only turn only in a conversation that is still model-only. */
function runsTarget(
  conversation: { agent_id?: string | null; endpoint?: string | null },
  agentId: string,
): boolean {
  if (agentId !== Constants.EPHEMERAL_AGENT_ID) {
    return conversation.agent_id === agentId;
  }
  const { endpoint } = conversation;
  return endpoint != null && !isAgentsEndpoint(endpoint) && !isRetiredEndpoint(endpoint);
}

function timestamp(message: IMessage): number {
  const value = message.createdAt;
  if (value instanceof Date) {
    return value.getTime();
  }
  const parsed = typeof value === 'string' || typeof value === 'number' ? new Date(value) : null;
  return parsed != null && Number.isFinite(parsed.getTime()) ? parsed.getTime() : 0;
}

/** Finds the current assistant leaf on the exact visible branch captured when
 * the turn was queued. Unrelated branch activity can never retarget the turn. */
function latestAssistantDescendant(messages: IMessage[], anchorId: string): IMessage | undefined {
  const byId = new Map(messages.map((message) => [message.messageId, message]));
  if (!byId.has(anchorId)) {
    return;
  }
  const memo = new Map<string, boolean>([[anchorId, true]]);
  const reachesAnchor = (message: IMessage, visiting = new Set<string>()): boolean => {
    const known = memo.get(message.messageId);
    if (known != null) {
      return known;
    }
    if (visiting.has(message.messageId)) {
      memo.set(message.messageId, false);
      return false;
    }
    visiting.add(message.messageId);
    const parent =
      typeof message.parentMessageId === 'string' ? byId.get(message.parentMessageId) : undefined;
    const reachable = parent != null && reachesAnchor(parent, visiting);
    visiting.delete(message.messageId);
    memo.set(message.messageId, reachable);
    return reachable;
  };
  const descendants = messages
    .filter((message) => message.isCreatedByUser === false && reachesAnchor(message))
    .sort((left, right) => {
      const time = timestamp(left) - timestamp(right);
      return time === 0 ? left.messageId.localeCompare(right.messageId) : time;
    });
  return descendants[descendants.length - 1];
}

/** Whether the run that stopped is the one this turn was queued behind after its Stop.
 * That Stop came first, so it says nothing about the turn; a later run's Stop does. The
 * response stands in for the run once its job is gone. */
function followsStoppedRun(
  claim: AgentQueuedTurnClaim,
  generation: GenerationState | null,
  response: IMessage,
): boolean {
  if (claim.afterStop !== true) {
    return false;
  }
  if (generation != null) {
    return (
      claim.expectedPredecessorCreatedAt != null &&
      generation.createdAt === claim.expectedPredecessorCreatedAt
    );
  }
  return (
    response.messageId === claim.parentMessageId ||
    response.parentMessageId === claim.parentMessageId
  );
}

function boundedFailureValue(value: string, fallback: string, maxLength: number): string {
  const normalized = value.trim();
  return (normalized.length === 0 ? fallback : normalized).slice(0, maxLength);
}

function normalizeFailure(code: string, message: string): { code: string; message: string } {
  return {
    code: boundedFailureValue(code, 'DELIVERY_FAILED', MAX_FAILURE_CODE_LENGTH),
    message: boundedFailureValue(
      message,
      'Queued turn delivery failed',
      MAX_FAILURE_MESSAGE_LENGTH,
    ),
  };
}

function reconciliationBackoff(attempts: number | undefined): number {
  const exponent = Math.max(0, Math.min((attempts ?? 1) - 1, 6));
  return Math.min(RECONCILIATION_BACKOFF_BASE_MS * 2 ** exponent, RECONCILIATION_BACKOFF_MAX_MS);
}

function payloadQueuedTurnId(envelope: AgentContinueTriggerEnvelope): string | null | undefined {
  if (
    envelope.event.source.type !== 'internal' ||
    envelope.event.source.id !== AGENT_QUEUED_TURN_SOURCE
  ) {
    return;
  }
  const payload = envelope.event.payload;
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const value = (payload as Record<string, unknown>).queuedTurnId;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function releaseClaim(
  methods: AgentQueuedTurnMethods,
  envelope: AgentContinueTriggerEnvelope,
  claim: AgentQueuedTurnClaim,
  /** The turn waits for a run process, which its sender is shown. */
  waiting?: true,
): Promise<unknown> {
  return methods.releaseAgentQueuedTurn({
    user: claim.user,
    ...(claim.tenantId != null && { tenantId: claim.tenantId }),
    conversationId: envelope.target.conversationId,
    queuedTurnId: claim.queuedTurnId,
    claimId: claim.claimId,
    claimBy: claim.claimBy,
    disposition: 'retry',
    availableAt: new Date(),
    ...(waiting && { waiting }),
  });
}

function deadClaim(
  methods: AgentQueuedTurnMethods,
  envelope: AgentContinueTriggerEnvelope,
  claim: AgentQueuedTurnClaim,
  code: string,
  message: string,
): Promise<unknown> {
  return methods.releaseAgentQueuedTurn({
    user: claim.user,
    ...(claim.tenantId != null && { tenantId: claim.tenantId }),
    conversationId: envelope.target.conversationId,
    queuedTurnId: claim.queuedTurnId,
    claimId: claim.claimId,
    claimBy: claim.claimBy,
    disposition: 'dead',
    settledAt: new Date(),
    failure: normalizeFailure(code, message),
  });
}

/**
 * A turn promoted from an unapplied steer runs only with positive proof that it
 * owns the steer's words: the ownership mark on its own row, or a hand-off the
 * job store confirms now (which completes one that a crash or a lost reply
 * interrupted). A turn whose words were discarded or recovered elsewhere is
 * cancelled. One whose ownership cannot be proven, because the job store's
 * evidence expired or this host cannot ask it, is held for review instead of
 * running, so the words never run twice. Returns `false` once the turn is
 * settled without running.
 */
async function ownsPromotedSteer(
  claim: AgentQueuedTurnClaim,
  envelope: AgentContinueTriggerEnvelope,
  methods: QueuedTurnResolverMethods,
  completeSteerHandoff: CompletePromotedSteerHandoff | undefined,
  now: () => number,
): Promise<boolean> {
  const source = claim.steerSource;
  if (source == null || source.handoffAt != null) {
    return true;
  }
  const scope = {
    user: claim.user,
    ...(claim.tenantId != null && { tenantId: claim.tenantId }),
    conversationId: claim.conversationId,
    queuedTurnId: claim.queuedTurnId,
  };
  let outcome: SteerPromotionOutcome | 'unavailable' = 'unavailable';
  if (completeSteerHandoff != null) {
    try {
      outcome = await completeSteerHandoff({
        conversationId: claim.conversationId,
        steerId: source.steerId,
        userId: claim.user.toString(),
        ...(claim.tenantId != null && { tenantId: claim.tenantId }),
        generationCreatedAt: source.generationCreatedAt,
        queuedTurnId: claim.queuedTurnId,
      });
    } catch (error) {
      await releaseClaim(methods, envelope, claim).catch(() => undefined);
      /** This failure can be dead-lettered onto the row and shown to the user,
       * so it carries a fixed message; the store's own error stays in the log. */
      logger.warn('[agent-queued-turns] Promoted steer hand-off is unavailable', {
        conversationId: claim.conversationId,
        queuedTurnId: claim.queuedTurnId,
        ...getSafeErrorMetadata(error),
      });
      throw executionError('The promoted steer hand-off is temporarily unavailable.', {
        code: 'STEER_HANDOFF_UNAVAILABLE',
        retryable: true,
        deferWithoutAttempt: true,
      });
    }
  }
  if (outcome === 'promoted') {
    /** Best effort: the job store just confirmed ownership, and a later replay
     * of this admission asks it again while its receipt lasts. */
    await methods.confirmAgentQueuedTurnSourceHandoff(scope).catch(() => false);
    return true;
  }
  if (outcome === 'refused') {
    await methods.cancelAgentQueuedTurn({ ...scope, settledAt: new Date(now()) });
    return false;
  }
  await deadClaim(
    methods,
    envelope,
    claim,
    'STEER_HANDOFF_UNCONFIRMED',
    'This follow-up could not be confirmed as the only copy of its message. Review it before sending it.',
  );
  return false;
}

/** Reads how long the page waits for a message sent from the queue to start. */
export function createSendLockReader(
  load: (options: GetAppConfigOptions) => Promise<AppConfig>,
): NonNullable<AgentQueuedTurnResolverDeps['getSendLockMs']> {
  return async (tenantId) =>
    (await load({ ...(tenantId != null && { tenantId }) })).interfaceConfig
      ?.queuedSendLockTimeoutMs;
}

/** Resolves one queued message into a fresh ordinary Agent turn. The durable
 * claim remains owned by the queue record until generation admission is known. */
function createAgentQueuedTurnResolver({
  methods,
  getGenerationJob,
  getGenerationEpoch,
  completeSteerHandoff,
  authorizeEphemeralRun,
  getSessionRunBudget,
  getSendLockMs,
  expedite,
  now = Date.now,
  claimBy = PROCESS_CLAIM_OWNER,
}: AgentQueuedTurnResolverDeps): NonNullable<AgentTriggerExecutionHostDeps['prepareContinue']> {
  /** Whether the sender is sending an earlier message of this queue, whose run has not begun yet. */
  const isResending = async (claim: AgentQueuedTurnClaim, latestCreatedAt = 0) => {
    const resentAt = await methods.getAgentQueuedTurnResentAt({
      user: claim.user,
      ...(claim.tenantId != null && { tenantId: claim.tenantId }),
      conversationId: claim.conversationId,
    });
    if (resentAt == null || resentAt.getTime() <= latestCreatedAt) {
      return false;
    }
    const lockMs = (await getSendLockMs?.(claim.tenantId)) ?? DEFAULT_QUEUED_SEND_LOCK_TIMEOUT_MS;
    return now() - resentAt.getTime() < lockMs;
  };
  return async (envelope, context) => {
    const queuedTurnId = payloadQueuedTurnId(envelope);
    if (queuedTurnId === undefined) {
      return;
    }
    if (queuedTurnId === null) {
      throw executionError('The queued turn payload is invalid.', {
        code: 'INVALID_QUEUED_TURN',
        retryable: false,
      });
    }

    let generation: GenerationState | null;
    let latestCreatedAt: number | undefined;
    try {
      /** Read before the job and the branch: a generation that begins later fails the fence. */
      latestCreatedAt = await getGenerationEpoch?.(envelope.target.conversationId);
      generation = await getGenerationJob(envelope.target.conversationId);
    } catch (error) {
      throw executionError(
        `Parent generation state is temporarily unavailable: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { code: 'PARENT_STATE_UNAVAILABLE', retryable: true, deferWithoutAttempt: true },
      );
    }
    if (
      isGenerationActive(generation) &&
      generation?.metadata?.idempotencyClientRequestId !== context.idempotencyKey
    ) {
      throw executionError('The preceding generation has not settled yet.', {
        code: 'PARENT_NOT_READY',
        retryable: true,
        status: 409,
        retryAfter: '1',
        deferWithoutAttempt: true,
      });
    }

    const userId = envelope.principal.userId;
    const conversationReadAt = now();
    const conversation = await methods.getConvo(userId, envelope.target.conversationId);
    if (
      conversation == null ||
      !sameTenant(conversation.tenantId, envelope.principal.tenantId) ||
      !runsTarget(conversation, envelope.target.agentId)
    ) {
      throw executionError('The queued turn conversation is no longer available.', {
        code: 'PARENT_NOT_FOUND',
        retryable: false,
        status: 404,
      });
    }

    const claimNow = new Date(now());
    const claimed = await methods.claimNextAgentQueuedTurn({
      user: new Types.ObjectId(userId),
      ...(envelope.principal.tenantId != null && {
        tenantId: envelope.principal.tenantId,
      }),
      conversationId: envelope.target.conversationId,
      queuedTurnId,
      claimId: context.idempotencyKey,
      claimBy,
      now: claimNow,
      leaseUntil: new Date(claimNow.getTime() + CLAIM_LEASE_MS),
      ...(generation?.status === 'aborted' &&
        typeof generation.createdAt === 'number' && {
          abortedRunCreatedAt: generation.createdAt,
        }),
    });
    if (claimed.outcome === 'missing') {
      return { status: 'settled' };
    }
    if (claimed.outcome === 'blocked') {
      throw executionError('An earlier queued turn has not settled yet.', {
        code: 'QUEUED_TURN_BLOCKED',
        retryable: true,
        status: 409,
        retryAfter: '1',
        deferWithoutAttempt: true,
      });
    }

    const claim = claimed.claim;
    if (!(await ownsPromotedSteer(claim, envelope, methods, completeSteerHandoff, now))) {
      return { status: 'settled' };
    }
    let messages: IMessage[];
    const checkCeiling = claim.sessionTarget != null && claim.admissionStartedAt == null;
    let ceiling: number | undefined;
    try {
      if (checkCeiling) ceiling = await getSessionRunBudget?.();
      messages = await methods.getMessages(
        { user: userId, conversationId: envelope.target.conversationId },
        MESSAGE_SELECT,
        { sort: { createdAt: 1, _id: 1 } },
      );
    } catch (error) {
      try {
        await releaseClaim(methods, envelope, claim);
      } catch (releaseError) {
        throw executionError(
          `The queued turn branch read failed and its claim could not be released: ${
            releaseError instanceof Error ? releaseError.message : String(releaseError)
          }`,
          {
            code: 'QUEUED_TURN_PREPARATION_RELEASE_FAILED',
            retryable: true,
            deferWithoutAttempt: true,
          },
        );
      }
      throw executionError(
        `The queued turn branch is temporarily unavailable: ${
          error instanceof Error ? error.message : String(error)
        }`,
        {
          code: 'QUEUED_TURN_PREPARATION_UNAVAILABLE',
          retryable: true,
          deferWithoutAttempt: true,
        },
      );
    }
    if (checkCeiling && !acceptsSessionCeiling(claim.sessionTarget?.ceiling, ceiling)) {
      await deadClaim(
        methods,
        envelope,
        claim,
        'SESSION_RUN_BUDGET_UNAVAILABLE',
        'The approved session spend ceiling no longer meets the current policy.',
      );
      return { status: 'settled' };
    }
    const parentMessage = latestAssistantDescendant(messages, claim.parentMessageId);
    if (
      claim.sessionTarget &&
      (String(conversation._id) !== claim.sessionTarget.document ||
        (conversation.messageHistoryRevision ?? null) !== claim.sessionTarget.revision ||
        conversation.lastResponseMessageId !== claim.parentMessageId ||
        parentMessage?.messageId !== claim.parentMessageId ||
        (generation != null &&
          generation.createdAt !== claim.expectedPredecessorCreatedAt &&
          generation.metadata?.idempotencyClientRequestId !== context.idempotencyKey))
    ) {
      await deadClaim(
        methods,
        envelope,
        claim,
        'SESSION_TARGET_CHANGED',
        'The approved conversation changed before execution.',
      );
      return { status: 'settled' };
    }
    if (parentMessage == null) {
      await deadClaim(
        methods,
        envelope,
        claim,
        'PARENT_NOT_FOUND',
        'The queued turn branch is no longer available.',
      );
      throw executionError('The queued turn branch is no longer available.', {
        code: 'PARENT_NOT_FOUND',
        retryable: false,
        status: 404,
      });
    }
    const predecessorFailed = generation?.status === 'error' || parentMessage.error === true;
    const predecessorAborted =
      !predecessorFailed &&
      !followsStoppedRun(claim, generation, parentMessage) &&
      (generation?.status === 'aborted' ||
        (claim.priority !== true && parentMessage.unfinished === true));
    if (predecessorAborted || predecessorFailed) {
      let resending: boolean;
      try {
        resending = await isResending(claim, latestCreatedAt);
      } catch (error) {
        await releaseClaim(methods, envelope, claim).catch(() => undefined);
        logger.warn(
          '[agent-queued-turns] Could not tell whether an earlier message is being sent',
          {
            conversationId: claim.conversationId,
            queuedTurnId: claim.queuedTurnId,
            ...getSafeErrorMetadata(error),
          },
        );
        throw executionError('The state of the queue is temporarily unavailable.', {
          code: 'QUEUED_TURN_PREPARATION_UNAVAILABLE',
          retryable: true,
          deferWithoutAttempt: true,
        });
      }
      /** The run of that message is what this turn follows, not the one that ended here. */
      if (resending) {
        await releaseClaim(methods, envelope, claim);
        throw executionError('An earlier message of the queue is being sent.', {
          code: 'PARENT_NOT_READY',
          retryable: true,
          status: 409,
          retryAfter: '1',
          deferWithoutAttempt: true,
        });
      }
      await deadClaim(
        methods,
        envelope,
        claim,
        predecessorAborted ? 'PREDECESSOR_ABORTED' : 'PREDECESSOR_FAILED',
        predecessorAborted
          ? 'The preceding generation was aborted. Review this turn before sending it.'
          : 'The preceding generation failed. Review this turn before sending it.',
      );
      /** A turn sent after the stop was blocked by this one until now. */
      if (predecessorAborted) {
        expedite?.({
          user: userId,
          conversationId: envelope.target.conversationId,
          settled: true,
        });
      }
      return { status: 'settled' };
    }
    if (claim.ephemeralRun != null) {
      let access: EphemeralRunAccessResult = 'denied';
      try {
        access = (await authorizeEphemeralRun?.(userId, claim.ephemeralRun)) ?? 'denied';
      } catch (error) {
        await releaseClaim(methods, envelope, claim).catch(() => undefined);
        logger.warn('[agent-queued-turns] Model-only turn access is temporarily unavailable', {
          conversationId: claim.conversationId,
          queuedTurnId: claim.queuedTurnId,
          ...getSafeErrorMetadata(error),
        });
        throw executionError('The queued turn tool access check is temporarily unavailable.', {
          code: 'EPHEMERAL_RUN_ACCESS_UNAVAILABLE',
          retryable: true,
          deferWithoutAttempt: true,
        });
      }
      /** A server missing from the catalog may be a partial resolution failure,
       * so it spends a counted attempt before the turn is held for review. */
      if (
        access === 'unreachable' &&
        context.attempt != null &&
        context.maxAttempts != null &&
        context.attempt < context.maxAttempts
      ) {
        await releaseClaim(methods, envelope, claim);
        throw executionError('An MCP server this queued turn uses is not reachable yet.', {
          code: 'EPHEMERAL_MCP_UNREACHABLE',
          retryable: true,
        });
      }
      if (access !== 'allowed') {
        await deadClaim(
          methods,
          envelope,
          claim,
          'EPHEMERAL_TOOL_UNAVAILABLE',
          'A tool or MCP server this queued turn uses is no longer available. Review it before sending it.',
        );
        return { status: 'settled' };
      }
    }

    const admission = await methods.beginAgentQueuedTurnAdmission({
      user: claim.user,
      ...(claim.tenantId != null && { tenantId: claim.tenantId }),
      conversationId: claim.conversationId,
      queuedTurnId: claim.queuedTurnId,
      claimId: claim.claimId,
      claimBy: claim.claimBy,
      admissionId: context.idempotencyKey,
      startedAt: new Date(now()),
      admissionProtocolVersion: 2,
      /** A generation this delivery started itself is not what the turn follows. */
      ...(latestCreatedAt != null &&
        generation?.metadata?.idempotencyClientRequestId !== context.idempotencyKey && {
          settledGenerationCreatedAt: latestCreatedAt,
        }),
    });
    if (admission.outcome === 'conflict') {
      throw executionError('The queued turn admission fence is no longer owned.', {
        code: 'QUEUED_TURN_ADMISSION_FENCE_LOST',
        retryable: true,
        deferWithoutAttempt: true,
      });
    }
    if (admission.outcome === 'retired' || admission.outcome === 'order_unavailable') {
      return { status: 'settled' };
    }
    const effectivePredecessorCreatedAt = admission.turn.admissionEffectivePredecessorCreatedAt;
    const lineagePredecessorId = admission.turn.admissionLineagePredecessorId;
    // An agent's permission to send text does not choose the recipient's workspace mode.
    const codeApprovalMode =
      claim.sessionTarget != null
        ? (conversation.codeApprovalMode ?? 'ask')
        : claim.codeApprovalMode;
    const codeApprovalModeSentAt =
      claim.sessionTarget != null
        ? conversationReadAt
        : (claim.codeApprovalModeSentAt ?? claim.createdAt).getTime();

    return {
      status: 'ready',
      input: claim.text,
      parentMessageId: parentMessage.messageId,
      ...(effectivePredecessorCreatedAt != null && {
        expectedPredecessorCreatedAt: effectivePredecessorCreatedAt,
      }),
      ...(claim.files != null && { files: claim.files }),
      ...(claim.quotes != null && { quotes: claim.quotes }),
      ...(claim.pluginContext != null && { pluginContext: claim.pluginContext }),
      ...(claim.manualSkills != null && { manualSkills: claim.manualSkills }),
      ...(codeApprovalMode != null && { codeApprovalMode }),
      codeApprovalModeSentAt,
      ...(claim.reasoningOverride != null && { reasoningOverride: claim.reasoningOverride }),
      ...(claim.ephemeralRun != null && { ephemeral: toEphemeralRequest(claim.ephemeralRun) }),
      ...(claim.sessionTarget && { sessionRecipient: true as const }),
      ...(claim.sessionTarget?.ceiling != null && { sessionCeiling: claim.sessionTarget.ceiling }),
      admissionSource: {
        source: AGENT_QUEUED_TURN_SOURCE,
        sourceId: claim.queuedTurnId,
        claimId: claim.claimId,
        claimBy: claim.claimBy,
        ...(effectivePredecessorCreatedAt != null && { effectivePredecessorCreatedAt }),
        ...(lineagePredecessorId != null && { lineagePredecessorId }),
      },
      releaseOnDefiniteFailure: async (error) => {
        if (error?.deferWithoutAttempt) {
          await releaseClaim(methods, envelope, claim);
          return;
        }
        if (
          error?.retryable === false ||
          (context.attempt != null &&
            context.maxAttempts != null &&
            context.attempt >= context.maxAttempts)
        ) {
          await deadClaim(
            methods,
            envelope,
            claim,
            error?.code ?? 'ADMISSION_REJECTED',
            error?.message ?? 'Queued turn admission failed',
          );
          return;
        }
        await releaseClaim(methods, envelope, claim);
      },
      releaseWhileWaiting: async () => {
        await releaseClaim(methods, envelope, claim, true);
      },
      settleOnAdmission: async (result) => {
        const settled = await methods.markAgentQueuedTurnAdmitted({
          user: claim.user,
          ...(claim.tenantId != null && { tenantId: claim.tenantId }),
          conversationId: claim.conversationId,
          queuedTurnId: claim.queuedTurnId,
          claimId: claim.claimId,
          claimBy: claim.claimBy,
          admissionId: context.idempotencyKey,
          admissionMode: 'ordinary',
          ...(result.streamId != null && { generationId: result.streamId }),
          ...(result.generationCreatedAt != null && {
            generationCreatedAt: result.generationCreatedAt,
          }),
          ...(effectivePredecessorCreatedAt != null && { effectivePredecessorCreatedAt }),
          ...(lineagePredecessorId != null && { lineagePredecessorId }),
          settledAt: new Date(now()),
        });
        if (settled.outcome === 'conflict') {
          throw new Error('The queued turn admission could not be committed');
        }
      },
    };
  };
}

/**
 * What a row needs from the worker that runs it, and the delivery identity
 * that keeps a worker without it away. Each version includes the ones before:
 * v2 carries the approval snapshot through admission, v3 proves a promoted
 * steer's ownership before running it, and v4 runs a model-only chat's turn
 * from its frozen run. The version is part of the delivery
 * key, so a replica that projects an older version can neither publish the
 * row's reserved delivery nor claim it.
 */
function deliveryVersion(
  turn: Pick<
    AgentQueuedTurnRecord,
    'codeApprovalMode' | 'steerSource' | 'ephemeralRun' | 'sessionTarget'
  >,
): {
  capability: string;
  eventId: (queuedTurnId: string) => string;
} {
  if (turn.sessionTarget?.ceiling != null) {
    return {
      capability: AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_RUN_BUDGET_V1,
      eventId: (id) => `${id}:session-budget`,
    };
  }
  if (turn.sessionTarget != null) {
    return {
      capability: AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_MESSAGE_V1,
      eventId: (id) => `${id}:session`,
    };
  }
  if (turn.ephemeralRun != null) {
    return {
      capability: AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V4,
      eventId: (queuedTurnId) => `${queuedTurnId}:v4`,
    };
  }
  if (turn.steerSource != null) {
    return {
      capability: AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V3,
      eventId: (queuedTurnId) => `${queuedTurnId}:v3`,
    };
  }
  if (turn.codeApprovalMode != null) {
    return {
      capability: AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V2,
      eventId: (queuedTurnId) => `${queuedTurnId}:v2`,
    };
  }
  return {
    capability: AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V1,
    eventId: (queuedTurnId) => queuedTurnId,
  };
}

function deliveryEnvelope(
  turn: Pick<
    AgentQueuedTurnRecord,
    | 'queuedTurnId'
    | 'createdAt'
    | 'user'
    | 'tenantId'
    | 'text'
    | 'agentId'
    | 'conversationId'
    | 'parentMessageId'
    | 'codeApprovalMode'
    | 'steerSource'
    | 'ephemeralRun'
    | 'sessionTarget'
  >,
) {
  const occurredAt = turn.createdAt.getTime();
  return createAgentTriggerEnvelope({
    mode: 'continue',
    requestId: randomUUID(),
    deliveryId: turn.queuedTurnId,
    receivedAt: Date.now(),
    principal: {
      id: turn.user.toString(),
      ...(turn.tenantId != null && { tenantId: turn.tenantId }),
    },
    event: {
      id: deliveryVersion(turn).eventId(turn.queuedTurnId),
      type: AGENT_QUEUED_TURN_EVENT,
      occurredAt,
      source: { id: AGENT_QUEUED_TURN_SOURCE, type: 'internal' },
      payload: { queuedTurnId: turn.queuedTurnId },
    },
    input: turn.text,
    target: {
      agentId: turn.agentId,
      conversationId: turn.conversationId,
      parentMessageId: turn.parentMessageId,
    },
  });
}

/** Reserve before insertion: an old projection computes the v1 key and cannot
 * publish this row, even if the producer crashes before scheduling it. */
export function createQueuedTurnDeliveryReservation(
  input: Parameters<AgentQueuedTurnMethods['enqueueAgentQueuedTurn']>[0],
): { queuedTurnId: string; deliveryKey: string } {
  const queuedTurnId = new Types.ObjectId().toString();
  const envelope = deliveryEnvelope({ ...input, queuedTurnId, createdAt: new Date() });
  return { queuedTurnId, deliveryKey: getAgentTriggerIdempotencyKey(envelope) };
}

/** Repairs the intentional record-first outbox seam by replaying a stable
 * delivery identity until the queue row records the scheduling receipt. */
function createAgentQueuedTurnScheduler({
  methods,
  enqueue,
  getGenerationAdmissionEvidence,
  recoveryIntervalMs = DEFAULT_RECOVERY_INTERVAL_MS,
  recoveryLimit = DEFAULT_RECOVERY_LIMIT,
}: AgentQueuedTurnSchedulerDeps): AgentQueuedTurnScheduler {
  let loop: ReturnType<typeof createIdleRecoveryLoop> | undefined;
  let initialization: Promise<void> | undefined;
  let stopped = false;
  let recovery: Promise<{ repaired: number; idle: boolean }> | undefined;
  let unconfirmedAfterMs = DEFAULT_ADMISSION_UNCONFIRMED_AFTER_MINUTES * 60_000;

  const publish = async (turn: AgentQueuedTurnRecord): Promise<string> => {
    const envelope = deliveryEnvelope(turn);
    const deliveryKey = getAgentTriggerIdempotencyKey(envelope);
    const reserved = await runAsSystem(() =>
      methods.reserveAgentQueuedTurnDelivery({
        user: turn.user,
        ...(turn.tenantId != null && { tenantId: turn.tenantId }),
        conversationId: turn.conversationId,
        queuedTurnId: turn.queuedTurnId,
        deliveryKey,
      }),
    );
    if (reserved.outcome === 'conflict') {
      throw new Error('The queued turn delivery identity could not be reserved');
    }
    const receipt = await enqueue(envelope, {
      /** Queue sequence in Mongo is the sole conversation-ordering authority.
       * A lane per durable row prevents a later published delivery from
       * blocking recovery of an earlier record-first outbox row. */
      orderingKey: `agent-queued-turn-delivery:${turn.queuedTurnId}`,
      requiredWorkerCapability: deliveryVersion(turn).capability,
    });
    if (receipt.deliveryKey !== deliveryKey) {
      throw new Error('The queued turn delivery identity changed during publication');
    }
    const marked = await runAsSystem(() =>
      methods.markQueuedTurnScheduled({
        user: turn.user,
        ...(turn.tenantId != null && { tenantId: turn.tenantId }),
        conversationId: turn.conversationId,
        queuedTurnId: turn.queuedTurnId,
        deliveryKey: receipt.deliveryKey,
        scheduledAt: new Date(),
      }),
    );
    if (marked.outcome === 'conflict') {
      throw new Error('The queued turn scheduling receipt could not be committed');
    }
    return receipt.deliveryKey;
  };

  const schedule = async (turn: AgentQueuedTurnRecord): Promise<string> => {
    try {
      return await publish(turn);
    } catch (error) {
      loop?.wake();
      throw error;
    }
  };

  const recoverPass = withDetachedTelemetry((): Promise<{ repaired: number; idle: boolean }> => {
    if (recovery != null) {
      return recovery;
    }
    const task = (async () => {
      const reconciliationNow = new Date();
      const reconciliationClaimId = randomUUID();
      const activity = { found: false };
      const discoveries = await Promise.allSettled([
        runAsSystem(() => methods.findQueuedTurnsNeedingDelivery(recoveryLimit, activity)),
        runAsSystem(() =>
          methods.claimQueuedTurnsForAdmissionReconciliation(
            {
              claimId: reconciliationClaimId,
              claimBy: PROCESS_CLAIM_OWNER,
              now: reconciliationNow,
              leaseUntil: new Date(reconciliationNow.getTime() + RECONCILIATION_LEASE_MS),
              limit: recoveryLimit,
            },
            activity,
          ),
        ),
      ]);
      // A rejected discovery must not release the single-flight guard while
      // its sibling is still writing reconciliation leases in Mongo.
      const [deliveries, reconciliations] = discoveries;
      const turns = deliveries.status === 'fulfilled' ? deliveries.value : [];
      const quarantined = reconciliations.status === 'fulfilled' ? reconciliations.value : [];
      let repaired = 0;
      for (const turn of quarantined) {
        const deliveryKey = turn.deliveryKey;
        if (
          deliveryKey == null ||
          turn.reconciliationClaimId !== reconciliationClaimId ||
          turn.reconciliationClaimBy !== PROCESS_CLAIM_OWNER
        ) {
          continue;
        }
        const defer = async () => {
          const availableAt = new Date(
            Date.now() + reconciliationBackoff(turn.reconciliationAttempts),
          );
          const deferred = await runAsSystem(() =>
            methods.deferAgentQueuedTurnAdmissionReconciliation({
              user: turn.user,
              ...(turn.tenantId != null && { tenantId: turn.tenantId }),
              conversationId: turn.conversationId,
              queuedTurnId: turn.queuedTurnId,
              deliveryKey,
              claimId: reconciliationClaimId,
              claimBy: PROCESS_CLAIM_OWNER,
              availableAt,
            }),
          );
          if (deferred) {
            loop?.noteEligibleAt(availableAt);
          }
        };
        try {
          const isIndeterminate =
            turn.terminalReceipt?.outcome === 'dead' &&
            turn.terminalReceipt.failure?.code === 'ADMISSION_INDETERMINATE';
          if (turn.status === 'claimed' && !isIndeterminate) {
            const result = await runAsSystem(() =>
              methods.deadLetterAgentQueuedTurn({
                user: turn.user,
                ...(turn.tenantId != null && { tenantId: turn.tenantId }),
                conversationId: turn.conversationId,
                queuedTurnId: turn.queuedTurnId,
                deliveryKey,
                settledAt: new Date(),
                failure: {
                  code: 'ADMISSION_INDETERMINATE',
                  message: 'The queued turn provider admission owner disappeared',
                },
              }),
            );
            if (result.outcome === 'admission_indeterminate') {
              repaired += 1;
            }
            continue;
          }
          /** Where no evidence decides the admission: wait for it, until the last
           * moment a late receipt could still arrive. Past that the turn stops
           * fencing its lane; it is never re-sent and its owner decides. */
          const deferOrExpire = async () => {
            const startedAt = turn.admissionStartedAt?.getTime();
            if (startedAt == null || reconciliationNow.getTime() - startedAt < unconfirmedAfterMs) {
              await defer();
              return;
            }
            const expired = await runAsSystem(() =>
              methods.expireAgentQueuedTurnAdmission({
                user: turn.user,
                ...(turn.tenantId != null && { tenantId: turn.tenantId }),
                conversationId: turn.conversationId,
                queuedTurnId: turn.queuedTurnId,
                deliveryKey,
                claimId: reconciliationClaimId,
                claimBy: PROCESS_CLAIM_OWNER,
                startedBefore: new Date(reconciliationNow.getTime() - unconfirmedAfterMs),
                settledAt: new Date(),
              }),
            );
            if (expired) {
              repaired += 1;
              logger.warn(
                `[agentQueuedTurns] Gave up an unconfirmed admission: queuedTurnId=${turn.queuedTurnId} deliveryKey=${deliveryKey} conversationId=${turn.conversationId}`,
              );
            }
          };
          if (turn.admissionProtocolVersion === 2) {
            /** The provider may have been invoked before its Mongo receipt
             * became durable. Transient job evidence cannot decide that
             * boundary, so retain explicit indeterminate evidence and rotate
             * the work with bounded backoff until an exact late receipt
             * arrives or the window for one has passed. */
            await deferOrExpire();
            continue;
          }
          const admissionEvidence = await getGenerationAdmissionEvidence(
            turn.user.toString(),
            deliveryKey,
            turn.conversationId,
            turn.conversationId,
          );
          if (admissionEvidence == null) {
            await deferOrExpire();
            continue;
          }
          const settled = await runAsSystem(() =>
            methods.deadLetterAgentQueuedTurn({
              user: turn.user,
              ...(turn.tenantId != null && { tenantId: turn.tenantId }),
              conversationId: turn.conversationId,
              queuedTurnId: turn.queuedTurnId,
              deliveryKey,
              settledAt: new Date(),
              failure: turn.terminalReceipt?.failure ?? {
                code: 'ADMISSION_INDETERMINATE',
                message: 'The queued turn admission requires reconciliation',
              },
              admissionEvidence,
              reconciliationClaimId,
              reconciliationClaimBy: PROCESS_CLAIM_OWNER,
            }),
          );
          if (settled.outcome === 'admission_reconciled') {
            repaired += 1;
          }
        } catch (error) {
          await defer().catch(() => undefined);
          logger.warn(
            `[agentQueuedTurns] Failed to reconcile admission ${turn.queuedTurnId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      for (const turn of turns) {
        try {
          await publish(turn);
          repaired += 1;
        } catch (error) {
          logger.warn(
            `[agentQueuedTurns] Failed to repair delivery ${turn.queuedTurnId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      // Do not strand leases already acquired by the successful discovery just
      // because its independent sibling failed. Process them, then report failure.
      if (deliveries.status === 'rejected') throw deliveries.reason;
      if (reconciliations.status === 'rejected') throw reconciliations.reason;
      return { repaired, idle: !activity.found && turns.length === 0 && quarantined.length === 0 };
    })();
    recovery = task;
    void task.then(
      () => {
        if (recovery === task) {
          recovery = undefined;
        }
      },
      () => {
        if (recovery === task) {
          recovery = undefined;
        }
      },
    );
    return task;
  }, 'queue');
  const recover = async (): Promise<number> => (await recoverPass()).repaired;

  return {
    schedule,
    recover,
    initialize: (options = {}) => {
      if (initialization != null) {
        return initialization;
      }
      if (stopped || isShutdownInProgress()) {
        return Promise.resolve();
      }
      if (options.admissionUnconfirmedAfterMinutes != null) {
        unconfirmedAfterMs = options.admissionUnconfirmedAfterMinutes * 60_000;
      }
      const maxIdleIntervalMs = resolveIdleCeilingMs({
        intervalMs: recoveryIntervalMs,
        defaultMs:
          options.maxIdleIntervalMs ??
          Math.max(recoveryIntervalMs, DEFAULT_RECOVERY_MAX_IDLE_INTERVAL_MS),
        ceilingMs: options.idleCeilingMs,
      });
      const next = (async () => {
        loop = createIdleRecoveryLoop({
          intervalMs: recoveryIntervalMs,
          maxIdleIntervalMs,
          scan: async () => (await recoverPass()).idle,
          onError: withDetachedTelemetry((error: unknown) => {
            logger.warn('[agentQueuedTurns] Delivery recovery pass failed', error);
          }, 'queue'),
        });
        await runAsSystem(() => methods.ensureAgentQueuedTurnIndexes());
        if (!stopped && !isShutdownInProgress()) {
          await loop.start();
        }
      })();
      initialization = next.catch((error: unknown) => {
        if (!stopped && !isShutdownInProgress()) {
          initialization = undefined;
          loop = undefined;
        }
        throw error;
      });
      return initialization;
    },
    stop: async () => {
      stopped = true;
      await loop?.stop();
      await initialization?.catch(() => undefined);
      await recovery?.catch(() => undefined);
    },
  };
}

async function cancelAgentQueuedTurn(
  input: Parameters<AgentQueuedTurnMethods['cancelAgentQueuedTurn']>[0],
  deps: Pick<AgentQueuedTurnLifecycleDeps, 'methods' | 'retireDelivery' | 'getDelivery'>,
): ReturnType<AgentQueuedTurnMethods['cancelAgentQueuedTurn']> {
  const cancelled = await deps.methods.cancelAgentQueuedTurn(input);
  if (
    (cancelled.outcome !== 'cancelled' && cancelled.outcome !== 'already_cancelled') ||
    cancelled.turn.deliveryKey == null ||
    deps.retireDelivery == null
  ) {
    return cancelled;
  }
  const deliveryKey = cancelled.turn.deliveryKey;
  let retired = await deps.retireDelivery(
    deliveryKey,
    AGENT_QUEUED_TURN_SOURCE,
    'queued_turn_cancelled',
  );
  if (!retired) {
    retired = await deps.retireDelivery(
      deliveryKey,
      AGENT_QUEUED_TURN_SOURCE,
      'queued_turn_cancelled',
      { onlyIfDead: true },
    );
  }
  if (!retired && deps.getDelivery != null) {
    const fenced = await deps.methods.beginAgentQueuedTurnMissingDeliveryRetirement({
      deliveryKey,
    });
    if (fenced && (await deps.getDelivery(deliveryKey)) == null) {
      retired = await deps.methods.markAgentQueuedTurnMissingDeliveryRetired({ deliveryKey });
    }
  }
  if (retired) {
    await deps.methods.markAgentQueuedTurnDeliveryRetired({ deliveryKey });
  }
  return cancelled;
}

/** Owns the complete backend Agent queued-turn lifecycle while retaining
 * Mongo, trigger delivery, and generation execution as internal adapters. */
export function createAgentQueuedTurnLifecycle({
  methods,
  getGenerationJob,
  getGenerationEpoch,
  completeSteerHandoff,
  authorizeEphemeralRun,
  getSessionRunBudget,
  getSendLockMs,
  expedite,
  getGenerationAdmissionEvidence,
  enqueue,
  retireDelivery,
  getDelivery,
  now,
  claimBy,
  recoveryIntervalMs,
  recoveryLimit,
}: AgentQueuedTurnLifecycleDeps): AgentQueuedTurnLifecycle {
  const scheduler = createAgentQueuedTurnScheduler({
    methods,
    enqueue,
    getGenerationAdmissionEvidence,
    ...(recoveryIntervalMs != null && { recoveryIntervalMs }),
    ...(recoveryLimit != null && { recoveryLimit }),
  });
  return {
    prepareContinue: createAgentQueuedTurnResolver({
      methods,
      getGenerationJob,
      ...(getGenerationEpoch != null && { getGenerationEpoch }),
      ...(completeSteerHandoff != null && { completeSteerHandoff }),
      ...(authorizeEphemeralRun != null && { authorizeEphemeralRun }),
      ...(getSessionRunBudget != null && { getSessionRunBudget }),
      ...(getSendLockMs != null && { getSendLockMs }),
      ...(expedite != null && { expedite }),
      ...(now != null && { now }),
      ...(claimBy != null && { claimBy }),
    }),
    settleBeforeDeadLetter: createAgentQueuedTurnDeadLetterSettlement({
      methods,
      getGenerationAdmissionEvidence,
      ...(now != null && { now }),
    }),
    recordExecutionAdmission: (rawSource, input) =>
      settleAgentQueuedTurnExecutionAdmission(rawSource, input, methods),
    verifyExecutionAdmission: (rawSource, input) =>
      verifyAgentQueuedTurnExecutionAdmission(rawSource, input, methods),
    initialize: scheduler.initialize,
    stop: scheduler.stop,
    schedule: scheduler.schedule,
    cancel: (input) =>
      cancelAgentQueuedTurn(input, {
        methods,
        ...(retireDelivery != null && { retireDelivery }),
        ...(getDelivery != null && { getDelivery }),
      }),
    recover: scheduler.recover,
  };
}
