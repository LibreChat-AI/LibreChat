import type { TEphemeralAgent, TReasoningOverride } from 'librechat-data-provider';
import type { CodeApprovalMode, PluginNote } from 'librechat-data-provider';
import type { Document, Types } from 'mongoose';

export type AgentQueuedTurnStatus =
  | 'reserving'
  | 'queued'
  | 'claimed'
  | 'admitted'
  | 'cancelled'
  | 'dead';

export type AgentQueuedTurnDeliveryState =
  | 'pending'
  | 'publishing'
  | 'published'
  | 'retiring'
  | 'retired';

export interface AgentQueuedTurnFileRef {
  file_id: string;
  type?: string;
  filepath?: string;
  filename?: string;
  textPreview?: string;
  llmDeliveryPath?: 'provider' | 'text' | 'none';
  height?: number;
  width?: number;
  bytes?: number;
}

export interface AgentQueuedTurnFailure {
  code: string;
  message: string;
}

export interface AgentQueuedTurnTerminalReceipt {
  userMessageId?: string;
  responseMessageId?: string;
  outcome: 'admitted' | 'cancelled' | 'dead';
  settledAt: Date;
  admissionId?: string;
  admissionMode?: 'warm' | 'ordinary';
  generationId?: string;
  generationCreatedAt?: number;
  /** Effective predecessor consumed by this admission after queued-turn chaining. */
  effectivePredecessorCreatedAt?: number;
  /** Durable lineage node: the root-message identity or predecessor queued-turn identity. */
  lineagePredecessorId?: string;
  /** This admission consumed no predecessor generation boundary. */
  rootPredecessor?: true;
  /** Cancelled by its sender to send it at once, outside the queue. */
  resend?: true;
  failure?: AgentQueuedTurnFailure;
}

export interface IAgentQueuedTurn {
  _id?: Types.ObjectId;
  user: Types.ObjectId;
  tenantId?: string;
  conversationId: string;
  agentId: string;
  parentMessageId: string;
  clientRequestId: string;
  /** Encrypted browser session reference, read only during dispatch. */
  openidSession?: string;
  /** Server-only guard for a reviewed session delivery. */
  sessionTarget?: { document: string; revision: string | null; ceiling?: number };
  fingerprint: string;
  /** Immutable generation of the conversation lane that admitted this row. */
  laneId?: string;
  /** Assigned after the row is durably visible as `reserving`. */
  sequence?: number;
  /** Fences a reserving row to the lane writer allowed to assign its sequence. */
  reservationWriterId?: string;
  /** Bounded active-lane capacity token. Present only while queued/claimed. */
  activeSlot?: number;
  /** Unique durable admission-order reservation for one conversation lane. */
  admissionSlot?: boolean;
  status: AgentQueuedTurnStatus;
  priority: boolean;
  text: string;
  files?: AgentQueuedTurnFileRef[];
  quotes?: string[];
  /** What plugins tell the model along with the message. Set once they have read it. */
  pluginContext?: PluginNote[];
  manualSkills?: string[];
  /** Per-turn selection, absent on legacy queue rows. Not a permission grant. */
  codeApprovalMode?: CodeApprovalMode;
  /** When the mode was sent, where that was before the row was written: a promoted steer. */
  codeApprovalModeSentAt?: Date;
  reasoningOverride?: TReasoningOverride;
  expectedPredecessorCreatedAt?: number;
  /** Queued after its sender had stopped the predecessor, whose aborted end does not hold it. */
  afterStop?: boolean;
  attempts: number;
  availableAt: Date;
  deliveryKey?: string;
  deliveryState?: AgentQueuedTurnDeliveryState;
  scheduledAt?: Date;
  /** The unapplied steer this row was promoted from; absent on ordinary rows. */
  steerSource?: AgentQueuedTurnSteerSource;
  /** Present only in a model-only chat, which has no saved agent to run. */
  ephemeralRun?: AgentQueuedTurnEphemeralRun;
  claimId?: string;
  claimBy?: string;
  claimUntil?: Date;
  /** Durable proof that ordinary admission may have crossed the HTTP boundary. */
  admissionStartedAt?: Date;
  admissionId?: string;
  /** Effective predecessor durably fenced before provider admission begins. */
  admissionEffectivePredecessorCreatedAt?: number;
  /** Durable lineage node fenced with the effective predecessor. */
  admissionLineagePredecessorId?: string;
  /** Version 2 requires accepted and deduplicated execution responses to prove
   * the exact post-invocation source receipt. */
  admissionProtocolVersion?: 2;
  reconciliationAvailableAt?: Date;
  reconciliationClaimId?: string;
  reconciliationClaimBy?: string;
  reconciliationClaimUntil?: Date;
  reconciliationAttempts?: number;
  terminalReceipt?: AgentQueuedTurnTerminalReceipt;
  /** Set while no run process took the turn, which is queued again until one does. */
  waiting?: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * A row promoted from a steer its run accepted but never applied. The row is
 * the durable record of which steer it replaces, and of whether it owns that
 * steer's words: `handoffAt` is set only once the job store handed the parked
 * copy to this row, and a row without it may not run until that is proven.
 */
export interface AgentQueuedTurnSteerSource {
  steerId: string;
  clientSteerId: string;
  /** The generation that accepted the steer, which the hand-off is fenced to.
   * Not the row's queue epoch: a promoted row joins the ended run's lineage. */
  generationCreatedAt: number;
  handoffAt?: Date;
}

/**
 * What a turn in a model-only chat runs with, frozen when it is queued: the
 * endpoint, model spec and parsed model settings of the run it was queued
 * behind, and that run's tool toggles. It is replayed as that request's body,
 * which the chat route parses and authorizes again.
 */
export interface AgentQueuedTurnEphemeralRun {
  endpoint: string;
  endpointType?: string;
  spec?: string;
  /** The model and its parameters, as the chat route parsed them. */
  settings: Record<string, unknown>;
  ephemeralAgent?: TEphemeralAgent;
  /** The tools the run equipped when it was queued, its spec's defaults
   * included. Admission holds the turn if the user lost any of them. */
  tools: string[];
}

export interface IAgentQueuedTurnDocument extends Omit<IAgentQueuedTurn, '_id'>, Document {}

export interface IAgentQueuedTurnSequence {
  _id: string;
  user: Types.ObjectId;
  tenantId?: string;
  conversationId: string;
  /** Changes whenever a fully retired lane is recreated. */
  laneId: string;
  value: number;
  /** Visible reservation currently owning `value`; recovery completes it. */
  reservationId?: string;
  writerId?: string;
  writerUntil?: Date;
  retiredAt?: Date;
  expiresAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface IAgentQueuedTurnSequenceDocument
  extends Omit<IAgentQueuedTurnSequence, '_id'>,
    Document<string> {}

export interface AgentQueuedTurnRecord
  extends Omit<IAgentQueuedTurn, '_id' | 'createdAt' | 'sequence' | 'status'> {
  queuedTurnId: string;
  sequence: number;
  status: Exclude<AgentQueuedTurnStatus, 'reserving'>;
  createdAt: Date;
}

export type AgentQueuedTurnActiveRecord = Pick<
  AgentQueuedTurnRecord,
  | 'queuedTurnId'
  | 'conversationId'
  | 'agentId'
  | 'parentMessageId'
  | 'clientRequestId'
  | 'sequence'
  | 'activeSlot'
  | 'status'
  | 'priority'
  | 'text'
  | 'files'
  | 'quotes'
  | 'manualSkills'
  | 'codeApprovalMode'
  | 'reasoningOverride'
  | 'expectedPredecessorCreatedAt'
  | 'afterStop'
  | 'attempts'
  | 'availableAt'
  | 'deliveryKey'
  | 'deliveryState'
  | 'scheduledAt'
  | 'steerSource'
  | 'createdAt'
  | 'updatedAt'
  | 'terminalReceipt'
  | 'waiting'
>;

export interface AgentQueuedTurnClaim extends AgentQueuedTurnRecord {
  status: 'claimed';
  admissionSlot: true;
  claimId: string;
  claimBy: string;
  claimUntil: Date;
}
