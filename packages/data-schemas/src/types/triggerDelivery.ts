import type { ScheduleMCPOutcome } from 'librechat-data-provider';
import type { Document, Types } from 'mongoose';
import type { IAgentEventActorReconciliation } from './convo';

export type AgentTriggerDeliveryStatus =
  | 'staging'
  | 'capability_staging'
  /** A join-only delivery being published; a status older publishers never select. */
  | 'joining'
  | 'batched'
  | 'pending'
  | 'capability_pending'
  | 'leased'
  | 'capability_leased'
  | 'succeeded'
  | 'capability_dead'
  | 'dead';
export const AGENT_TRIGGER_WORKER_CAPABILITY_DETACHED_ACTION_V1 = 'event_actor_detached_action_v1';
export const AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_V1 =
  'background_tool_completion_v1';
export const AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_RECEIPT_V2 =
  'background_tool_completion_receipt_v2';
export const AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_BATCH_V3 =
  'background_tool_completion_batch_v3';
export const AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V1 = 'agent_queued_turn_v1';
export const AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V2 = 'agent_queued_turn_v2';
/** v3 workers prove a promoted steer's ownership before running its turn. */
export const AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V3 = 'agent_queued_turn_v3';
/** v4 workers run a model-only chat's turn from its frozen ephemeral run. */
export const AGENT_TRIGGER_WORKER_CAPABILITY_QUEUED_TURN_V4 = 'agent_queued_turn_v4';
export const AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_RUN_BUDGET_V1 = 'session_run_budget_v1';
export const AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_MESSAGE_V1 = 'session_message_v1';
export const AGENT_TRIGGER_WORKER_CAPABILITY_SESSION_START_V1 = 'session_start_v1';
export const AGENT_TRIGGER_WORKER_CAPABILITY_RESPONSES_V1 = 'responses_background_v1';
export const AGENT_TRIGGER_WORKER_CAPABILITY_SUBSCRIPTION_MANUAL_V1 = 'subscription_manual_v1';
export const AGENT_TRIGGER_WORKER_CAPABILITY_FIXED_SCHEDULE_V1 = 'fixed_schedule_v1';
export const AGENT_TRIGGER_WORKER_CAPABILITY_SUBSCRIPTION_MANUAL_V2 = 'subscription_manual_v2';
export const AGENT_TRIGGER_WORKER_CAPABILITY_RESPONSES_RESUME_V1 = 'responses_resume_v1';
/** Runs of a channel: the worker keeps their code apart from the other chats of the person. */
export const AGENT_TRIGGER_WORKER_CAPABILITY_RESPONSES_V2 = 'responses_background_v2';
export const AGENT_TRIGGER_WORKER_CAPABILITY_RESPONSES_RESUME_V2 = 'responses_resume_v2';
export const AGENT_BACKGROUND_TOOL_RESULT_STORAGE_MAX_CHARS: number = 64 * 1024;
export type AgentTriggerDeliveryOutcome = 'succeeded' | 'retry' | 'dead';

export interface AgentTriggerHandlingState {
  status: 'started' | 'applied' | 'completed_no_action' | 'failed' | 'cancelled';
  conversationId: string;
  streamId: string;
  generationCreatedAt: number;
  startedAt: Date;
  settledAt?: Date;
  error?: string;
  action?: {
    toolName: string;
    toolCallId?: string;
  };
}

/** Where the run a delivery started stands. */
export type AgentTriggerRunStatus = 'running' | 'paused' | 'succeeded' | 'failed' | 'cancelled';

/**
 * The run a delivery started, from its admission to how it ended. Kept apart from `handling`,
 * which orders an event actor's lane: this one orders nothing and only reports.
 */
export interface AgentTriggerRunState {
  status: AgentTriggerRunStatus;
  /** A stable code for a run that failed or was cancelled, never free text. */
  reason?: string;
  conversationId: string;
  /** When the run's generation job was created: which of the conversation's jobs it is. A
   *  paused run resumes in the same job. */
  generationCreatedAt?: number;
  startedAt: Date;
  endedAt?: Date;
  /** When the sweep last found the run still open. */
  checkedAt?: Date;
  /** Times the run was resumed. A turn's pause applies only while the run is on that turn. */
  turn?: number;
  /** The MCP servers the run's last reported turn went without, or was refused for. Absent
   *  when every server it selected loaded. */
  mcp?: ScheduleMCPOutcome[];
}

/** Private terminal proof for one delivery-owned event-actor invocation. */
export interface AgentEventActorReceipt {
  bindingId: string;
  resolution: 'checkpoint_verified' | 'action_compensated' | 'history_repaired';
  checkpoint: IAgentEventActorReconciliation['checkpoint'];
  action: {
    toolName: string;
    toolCallId?: string;
  };
  settledAt: Date;
}

/** Private launch authority for one delivery-owned detached expected action. */
export interface AgentEventActorDetachedAction {
  version: 1;
  invocationId: string;
  expectedToolName: string;
  toolName: string;
  toolCallId: string;
  /** Stable graph-turn identity, independent of retry allocation. */
  turnId: string;
  taskId: string;
  idempotencyKey: string;
  launchAttempt: number;
  status: 'reserved' | 'running' | 'launch_indeterminate' | 'succeeded' | 'failed' | 'cancelled';
  reservedAt: Date;
  observedAt: Date;
  /** A recovery fence, not relaunch authority. Expiry only permits the exact
   * launch to be marked indeterminate while late terminal proof remains valid. */
  recoveryAfter: Date;
  launchedAt?: Date;
  settledAt?: Date;
  result?: string;
  error?: string;
}

export interface AgentTriggerDeliveryFailure {
  code: string;
  message: string;
  certainty: 'definite' | 'ambiguous';
  retryable: boolean;
  attemptedAt: Date;
  status?: number;
}

/** Private terminal result produced before a background-completion delivery is
 * resolved. It is independent of the parent message projection because a fast
 * task can settle before that response row exists. */
export interface AgentBackgroundToolResultReceipt {
  status: 'completed' | 'error' | 'cancelled';
  output: string;
  settledAt: Date;
  resultClaim?: {
    kind: 'wakeup';
    claimId: string;
    claimedAt: Date;
    appliedAt?: Date;
    batchId?: string;
  };
}

export interface AgentTriggerDeliveryHistoryEntry {
  attempt: number;
  outcome: AgentTriggerDeliveryOutcome;
  at: Date;
  workerId: string;
  error?: AgentTriggerDeliveryFailure;
}

/**
 * How long a delivery may wait for its run to start. Only the worker that holds the delivery
 * writes it, always whole. It speaks for one requeue generation: a requeued delivery, also one
 * requeued by a server that does not know the field, starts its wait again.
 */
export interface AgentTriggerWait {
  /** The latest start. */
  by: Date;
  /** The `requeueCount` this was written for. */
  requeues: number;
  /** When its run was last refused for lack of a free place. */
  refusedAt?: Date;
  /** `attempts` as that refusal left it: proof that no attempt up to it started a run. */
  clear?: number;
  /** The `availableAt` it was put aside with; while both agree, a free place may wake it. */
  parkedUntil?: Date;
}

/** A delivery that waits for a run process, with its last settled attempt. */
export type AwayAgentTriggerDelivery = Pick<
  AgentTriggerDeliveryRecord,
  'deliveryKey' | 'attempts' | 'history' | 'wait'
>;

/**
 * Since when no run process took the run of a delivery. Like `wait` it is written by the worker
 * that holds the delivery, and speaks for one requeue generation.
 */
export interface AgentTriggerAway {
  since: Date;
  /** The `requeueCount` this was written for. */
  requeues: number;
}

/** The delivery queued last in a lane, and how its wait stands while it has one. */
export interface AgentTriggerLaneTail {
  status: AgentTriggerDeliveryStatus;
  settledAt?: Date;
  lastError?: AgentTriggerDeliveryFailure;
  /** Its latest start. */
  startBy?: Date;
  /** It is put aside until a place frees. */
  parked?: true;
}

export interface IAgentTriggerDelivery {
  _id?: Types.ObjectId;
  deliveryKey: string;
  fingerprint: string;
  orderingKey: string;
  /** Monotonic sequence allocated while holding the lane publication fence. */
  laneSequence: number;
  envelope: unknown;
  user: Types.ObjectId;
  tenantId?: string;
  status: AgentTriggerDeliveryStatus;
  /** Keeps a delivery invisible to pre-capability workers during rolling deploys. */
  requiredWorkerCapability?: string;
  /** Private lifecycle for capability-owned work. The outer delivery status
   * remains a legacy-known, nonclaimable compatibility shield. */
  capabilityStatus?: 'publishing' | 'pending' | 'leased' | 'dead';
  /** Canonical claim ordering timestamp. Old rows omit it and sort first. */
  claimAvailableAt?: Date;
  completionSettleUntil?: Date;
  capabilityLeaseBy?: string;
  capabilityLeaseUntil?: Date;
  capabilityClaimToken?: string;
  /** Durable liveness evidence for process-owned capability work. */
  producerLeaseUntil?: Date;
  /** Durable source of truth for a background completion. */
  backgroundToolResult?: AgentBackgroundToolResultReceipt;
  /** Receipt batching is separate from event-envelope coalescing. */
  backgroundToolResultBatch?: {
    batchId: string;
    dispatchCount: number;
    dispatchId?: string;
    releaseId?: string;
    proofCopiedAt?: Date;
    candidates: string[];
    members?: string[];
    appliedAt?: Date;
    releasing?: true;
  };
  /** Conversation-deletion fence preventing a late producer from restoring private output. */
  backgroundToolResultErasedAt?: Date;
  backgroundToolResultDeletionPendingAt?: Date;
  attempts: number;
  availableAt: Date;
  envelopeBytes?: number;
  coalesceKey?: string;
  coalesceFrom?: Date;
  coalesceUntil?: Date;
  /**
   * Join an open batch on the lane or be dropped: publication puts this delivery into the
   * lane tail's batch when the batch has not fired and its window is open, and otherwise
   * removes the staged row instead of queuing it as a turn of its own.
   */
  joinOnly?: boolean;
  batchSize?: number;
  batchBytes?: number;
  batchMemberIds?: Types.ObjectId[];
  batchRootId?: Types.ObjectId;
  batchRootRequeueCount?: number;
  batchMembersSettledAt?: Date;
  deadLetterExpiresAt?: Date;
  /** Keeps this binding lane serialized until its admitted child turn reaches
   *  an authoritative terminal handling outcome. */
  awaitTerminalHandling?: boolean;
  handling?: AgentTriggerHandlingState;
  /** The run this delivery started. Absent for one that started no run, or that a replica
   *  before this field admitted. */
  run?: AgentTriggerRunState;
  actorReceipt?: AgentEventActorReceipt;
  /** Durable launch identity; excluded from ordinary delivery reads. */
  actorDetachedAction?: AgentEventActorDetachedAction;
  /** Bounded audit trail for terminal attempts replaced by an explicit retry. */
  actorDetachedActionHistory?: AgentEventActorDetachedAction[];
  /** Delivery-owned serialization point acquired exactly once before an event
   * actor may invoke an external action. */
  actorActionAdmittedAt?: Date;
  /** Attempt identity that fences admission takeover and release. */
  actorActionAdmissionId?: string;
  /** Account-deletion fence that atomically closes action admission on this delivery. */
  actorActionAdmissionClosedAt?: Date;
  leaseBy?: string;
  leaseUntil?: Date;
  claimToken?: string;
  lastError?: AgentTriggerDeliveryFailure;
  result?: unknown;
  history?: AgentTriggerDeliveryHistoryEntry[];
  settledAt?: Date;
  expiresAt?: Date;
  requeueCount?: number;
  wait?: AgentTriggerWait;
  /** Set while its run waits for a run process, and left as it is by any other attempt. */
  away?: AgentTriggerAway;
  /** When its source wants the run to have started at the latest. */
  startBy?: Date;
  /** Fairness cursor for bounded recovery of rows stranded before lane publication. */
  stagingRecoveryAt?: Date;
  /** Durable proof that successful settlement still owes lane cleanup publication. */
  laneCleanupPendingAt?: Date;
  /** Readiness changed while a worker held this delivery; its next deferral re-checks at once. */
  wakeRequestedAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface IAgentTriggerDeliveryDocument
  extends Omit<IAgentTriggerDelivery, '_id'>,
    Document {}

export interface AgentTriggerDeliveryRecord
  extends Omit<IAgentTriggerDelivery, '_id' | 'createdAt' | 'user'> {
  id: string;
  user: string;
  createdAt: Date;
}

/** Owner-scoped projection safe for public delivery-status reads. */
export type AgentTriggerDeliveryStatusRecord = Pick<
  AgentTriggerDeliveryRecord,
  | 'deliveryKey'
  | 'status'
  | 'attempts'
  | 'availableAt'
  | 'createdAt'
  | 'settledAt'
  | 'result'
  | 'lastError'
  | 'handling'
  | 'run'
>;

/**
 * Administrative view of a dead delivery: identity, routing and failure metadata only.
 * The envelope's input and payload, results and failure text stay in the stored row.
 */
export interface AgentTriggerDeadLetter {
  id: string;
  /** Idempotency key, as the server logs name the delivery. */
  deliveryKey: string;
  user: string;
  source?: string;
  event?: string;
  agentId?: string;
  attempts: number;
  requeues: number;
  /** Failure code as stored; a caller decides whether it is safe to show. */
  code?: string;
  /** False once the delivery reached a generation or an event actor, where a second run could repeat work. */
  requeueable: boolean;
  /** False while a batch receipt or an external action of this delivery is still open. */
  dismissable: boolean;
  createdAt: Date;
  diedAt?: Date;
  expiresAt?: Date;
}

export interface AgentTriggerDeadLetterPage {
  letters: AgentTriggerDeadLetter[];
  total: number;
}

export interface IAgentTriggerLaneSequence {
  _id: string;
  value: number;
  user: Types.ObjectId;
  tenantId?: string;
  /** Latest delivery admitted to this lane. Used to reclaim inactive lane counters safely. */
  tailDeliveryId?: Types.ObjectId;
  /** Delivery currently owning the serialized sequence/publication step. */
  publisherDeliveryId?: Types.ObjectId;
  /** Requeue generation captured when this publisher reservation was acquired. */
  publisherRequeueCount?: number;
  publisherStartedAt?: Date;
  cleanupRequestedAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface IAgentTriggerLaneSequenceDocument
  extends Omit<IAgentTriggerLaneSequence, '_id'>,
    Document<string> {}

/** Durable proof that trigger payload cleanup must survive the deleting process. */
export interface IAgentTriggerUserPurge {
  _id: Types.ObjectId;
  fenceStartedAt: Date;
  tenantId?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface IAgentTriggerUserPurgeDocument
  extends Omit<IAgentTriggerUserPurge, '_id'>,
    Document {}

export interface AgentTriggerDeliveryClaim extends AgentTriggerDeliveryRecord {
  claimToken: string;
  leaseBy: string;
  leaseUntil: Date;
  status: 'leased' | 'capability_leased';
}

export interface AgentTriggerOrderingBlock {
  availableAt: Date;
  leaseUntil?: Date;
  reason?: 'active_handling';
  /** The blocking delivery's own latest start. */
  startBy?: Date;
  /** The blocking delivery is put aside until a place frees. */
  parked?: true;
}
