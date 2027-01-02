import { createHash, randomUUID } from 'node:crypto';
import { reasoningOverrideSchema } from 'librechat-data-provider';
import {
  Constants,
  CODE_APPROVAL_MODES,
  MAX_FILE_TEXT_PREVIEW_LENGTH,
} from 'librechat-data-provider';
import type { CodeApprovalMode, PluginNote } from 'librechat-data-provider';
import type { TReasoningOverride } from 'librechat-data-provider';
import type { QueryFilter, Model, Types } from 'mongoose';
import type {
  AgentQueuedTurnActiveRecord,
  AgentQueuedTurnClaim,
  AgentQueuedTurnFailure,
  AgentQueuedTurnFileRef,
  AgentQueuedTurnRecord,
  AgentQueuedTurnSteerSource,
  AgentQueuedTurnEphemeralRun,
  IAgentQueuedTurn,
  IAgentQueuedTurnDocument,
  IAgentQueuedTurnSequence,
  IAgentQueuedTurnSequenceDocument,
} from '~/types/queuedTurn';
import type { IConversation, IMongoFile } from '~/types';
import { holdFiles, NOT_DELETING_FILTER, RECHECK_MS } from './fileHolds';
import { keepMarkup, mentionedMarkup } from './exhibit/markup';
import { createStartupIndexGate } from '~/utils/gate';
import { fileUsageUpdate } from './file';
import logger from '~/config/winston';

const DUPLICATE_KEY = 11000;
const MAX_FILES = 20;
const MAX_QUOTES = 10;
const MAX_QUOTE_LENGTH = 1500;
const MAX_MANUAL_SKILLS = 32;
const MAX_TEXT_LENGTH = 32_768;
export const MAX_ACTIVE_AGENT_QUEUED_TURNS = 100;
const LANE_WRITER_LEASE_MS = 30_000;
const LANE_WRITER_RETRY_MS = 5;
const LANE_WRITER_RETRIES = LANE_WRITER_LEASE_MS / LANE_WRITER_RETRY_MS;
const RETIRED_LANE_RETENTION_MS = 24 * 60 * 60_000;
const ROOT_LINEAGE_PREDECESSOR_PREFIX = 'root:';
const CLAIM_LANE_INDEX = 'agent_queued_turn_claim_lane';
const ADMISSION_STARTED_LANE_INDEX = 'agent_queued_turn_admission_started_lane';
const ACTIVE_CAPACITY_INDEX = 'agent_queued_turn_active_capacity';
const NAMESPACE_EXISTS = 48;
const STEER_CLAIM_BY = 'steer';
const STEER_ENQUEUING_BY = 'steer:enqueuing';
const STEER_UNCERTAIN_FAILURE = {
  code: 'STEER_DELIVERY_UNCERTAIN',
  message: 'Delivery could not be confirmed. Review this message before sending it again.',
};

/** A turn that waits for its sender because the run before it was stopped. */
const HELD_BY_STOP = {
  status: 'dead' as const,
  'terminalReceipt.failure.code': 'PREDECESSOR_ABORTED',
};

/** The turns ahead of one sent after a stop that this same stop holds. A turn held before
 * the stopped run began belongs to an earlier stop and proves nothing about this one. */
const heldByStopOf = (runCreatedAt: number, sequence: number | undefined) => ({
  ...HELD_BY_STOP,
  sequence: { $lt: sequence ?? Number.MAX_SAFE_INTEGER },
  'terminalReceipt.settledAt': { $gte: new Date(runCreatedAt) },
});

interface DuplicateKeyError {
  code?: number;
}

interface DuplicateAdmissionLane {
  _id: {
    tenantId?: string | null;
    user: Types.ObjectId;
    conversationId: string;
    laneId: string;
  };
  count: number;
}

export class AgentQueuedTurnConflictError extends Error {
  constructor(clientRequestId: string) {
    super(`Agent queued turn idempotency conflict: ${clientRequestId}`);
    this.name = 'AgentQueuedTurnConflictError';
  }
}

export class AgentQueuedTurnCapacityError extends Error {
  constructor() {
    super(`Agent queued turn capacity is limited to ${MAX_ACTIVE_AGENT_QUEUED_TURNS}`);
    this.name = 'AgentQueuedTurnCapacityError';
  }
}

export class AgentQueuedTurnLaneRetiredError extends Error {
  constructor() {
    super('Agent queued turn conversation is being deleted');
    this.name = 'AgentQueuedTurnLaneRetiredError';
  }
}

export class AgentQueuedTurnFilesUnavailableError extends Error {
  constructor(readonly retryable = false) {
    super(
      retryable
        ? 'Could not retain attachments'
        : 'One or more attached files are no longer available',
    );
    this.name = 'AgentQueuedTurnFilesUnavailableError';
  }
}

class AgentQueuedTurnLaneMissingError extends Error {
  constructor() {
    super('Agent queued turn lane is missing');
    this.name = 'AgentQueuedTurnLaneMissingError';
  }
}

class AgentQueuedTurnLaneGenerationError extends Error {
  constructor() {
    super('Agent queued turn belongs to a retired lane generation');
    this.name = 'AgentQueuedTurnLaneGenerationError';
  }
}

interface AgentQueuedTurnLaneWriter {
  writerId: string;
  laneId: string;
}

export interface AgentQueuedTurnOwnerScope {
  user: Types.ObjectId;
  tenantId?: string;
}

type AgentQueuedTurnUserRef = Types.ObjectId | string;
type AgentQueuedTurnOwnerRef = Omit<AgentQueuedTurnOwnerScope, 'user'> & {
  user: AgentQueuedTurnUserRef;
};
type AgentQueuedTurnClaimFenceRef = Omit<AgentQueuedTurnClaimFence, 'user'> & {
  user: AgentQueuedTurnUserRef;
};

export interface AgentQueuedTurnConversationScope extends AgentQueuedTurnOwnerScope {
  conversationId: string;
}

export interface AgentQueuedTurnDeletionTarget {
  conversationId: string;
  tenantId?: string;
  /** Recovery for a conversation row that was already deleted cannot recover
   * its tenant. User + conversation identity is still sufficient to purge it. */
  allTenants?: true;
}

export interface EnqueueAgentQueuedTurnInput extends AgentQueuedTurnConversationScope {
  agentId: string;
  parentMessageId: string;
  clientRequestId: string;
  openidSession?: string;
  sessionTarget?: IAgentQueuedTurn['sessionTarget'];
  text: string;
  files?: readonly AgentQueuedTurnFileRef[];
  quotes?: readonly string[];
  /** What plugins added when they read the message. Not part of what the sender asked for. */
  pluginContext?: readonly PluginNote[];
  manualSkills?: readonly string[];
  codeApprovalMode?: CodeApprovalMode;
  /** When the mode was sent, for a turn that is written later than its message was sent. */
  codeApprovalModeSentAt?: Date;
  /** Internal publication fence, committed with approval-bearing and promoted rows. */
  deliveryReservation?: { queuedTurnId: string; deliveryKey: string };
  reasoningOverride?: TReasoningOverride;
  expectedPredecessorCreatedAt?: number;
  /** The sender had already stopped the predecessor when this turn was queued. */
  afterStop?: boolean;
  priority?: boolean;
  availableAt?: Date;
  /** Marks the row as promoted from an unapplied steer. Written with the row,
   * so no promoted row ever exists without naming its source. */
  steerSource?: Omit<AgentQueuedTurnSteerSource, 'handoffAt'>;
  /** The model-only run this row replays; it requires a versioned reservation. */
  ephemeralRun?: AgentQueuedTurnEphemeralRun;
  /** When true, require every attached file to still exist and not be deleting right before write. */
  requireLiveFiles?: boolean;
}

/** A queue lineage's root: every turn queued behind one run shares this pair.
 * A lineage opened by a root admission has no epoch, and its turns carry none. */
export interface AgentQueuedTurnLineage {
  parentMessageId: string;
  expectedPredecessorCreatedAt?: number;
}

/** Plain identifiers, so callers outside data-schemas need no Mongoose types. */
export interface AgentQueuedTurnPrecedenceInput {
  userId: string;
  tenantId?: string;
  conversationId: string;
  now: Date;
}

export interface AgentQueuedTurnClaimFence extends AgentQueuedTurnConversationScope {
  queuedTurnId: string;
  claimId: string;
  claimBy: string;
}

export type CancelAgentQueuedTurnResult =
  | { outcome: 'cancelled' | 'already_cancelled'; turn: AgentQueuedTurnRecord }
  | { outcome: 'not_cancellable'; turn: AgentQueuedTurnRecord }
  | { outcome: 'not_found'; turn: null };

export type ReleaseAgentQueuedTurnResult =
  | { outcome: 'released' | 'dead'; turn: AgentQueuedTurnRecord }
  | { outcome: 'conflict'; turn: AgentQueuedTurnRecord | null };

export type AdmitAgentQueuedTurnResult =
  | { outcome: 'admitted' | 'already_admitted'; turn: AgentQueuedTurnRecord }
  | { outcome: 'conflict'; turn: AgentQueuedTurnRecord | null };

export type DeadLetterAgentQueuedTurnResult =
  | {
      outcome: 'dead' | 'already_terminal' | 'admission_reconciled';
      turn: AgentQueuedTurnRecord;
    }
  | { outcome: 'admission_indeterminate'; turn: AgentQueuedTurnRecord }
  | { outcome: 'missing'; turn: null }
  | { outcome: 'conflict'; turn: AgentQueuedTurnRecord };

export type ScheduleAgentQueuedTurnResult =
  | { outcome: 'scheduled' | 'already_scheduled'; turn: AgentQueuedTurnRecord }
  | { outcome: 'conflict'; turn: AgentQueuedTurnRecord | null };

export type ReserveAgentQueuedTurnDeliveryResult =
  | { outcome: 'reserved' | 'already_reserved'; turn: AgentQueuedTurnRecord }
  | { outcome: 'conflict'; turn: AgentQueuedTurnRecord | null };

export type ClaimAgentQueuedTurnResult =
  | { outcome: 'acquired' | 'replayed'; claim: AgentQueuedTurnClaim }
  | { outcome: 'blocked'; claim: null }
  | { outcome: 'missing'; claim: null };

export type BeginAgentQueuedTurnAdmissionResult =
  | {
      outcome: 'started' | 'already_started' | 'retired' | 'order_unavailable';
      turn: AgentQueuedTurnRecord;
    }
  | { outcome: 'conflict'; turn: AgentQueuedTurnRecord | null };

export interface AgentQueuedTurnAdmissionEvidence {
  generationId?: string;
  generationCreatedAt: number;
}

export interface AgentQueuedTurnPredecessor {
  lineagePredecessorId: string;
  effectivePredecessorCreatedAt?: number;
}

function getRootLineagePredecessorId(parentMessageId: string): string {
  return `${ROOT_LINEAGE_PREDECESSOR_PREFIX}${createHash('sha256')
    .update(requireBoundedString(parentMessageId, Constants.MAX_RESPONSE_MESSAGE_ID_LENGTH))
    .digest('base64url')}`;
}

function isRootLineagePredecessorId(lineagePredecessorId: string): boolean {
  return lineagePredecessorId.startsWith(ROOT_LINEAGE_PREDECESSOR_PREFIX);
}

export interface ClaimAgentQueuedTurnReconciliationInput {
  claimId: string;
  claimBy: string;
  now: Date;
  leaseUntil: Date;
  limit?: number;
}

export interface AgentQueuedTurnMethods {
  getQueuedOpenIDSession: (input: {
    userId: string;
    tenantId?: string;
    conversationId: string;
    queuedTurnId: string;
    claimId: string;
    claimBy: string;
    admissionId: string;
  }) => Promise<{ openidSession: string; clientRequestId: string } | null>;
  ensureAgentQueuedTurnIndexes: () => Promise<void>;
  enqueueAgentQueuedTurn: (
    input: EnqueueAgentQueuedTurnInput,
  ) => Promise<{ turn: AgentQueuedTurnRecord; replayed: boolean }>;
  getAgentQueuedTurnByClientRequestId: (
    input: AgentQueuedTurnConversationScope & { clientRequestId: string },
  ) => Promise<AgentQueuedTurnRecord | null>;
  listActiveAgentQueuedTurns: (
    input: AgentQueuedTurnConversationScope & { limit?: number },
  ) => Promise<AgentQueuedTurnActiveRecord[]>;
  listAgentQueuedTurnReceipts: (
    input: AgentQueuedTurnConversationScope & { clientRequestIds?: readonly string[] },
  ) => Promise<AgentQueuedTurnActiveRecord[]>;
  findQueuedTurnsNeedingDelivery: (
    limit?: number,
    activity?: { found: boolean },
  ) => Promise<AgentQueuedTurnRecord[]>;
  claimQueuedTurnsForAdmissionReconciliation: (
    input: ClaimAgentQueuedTurnReconciliationInput,
    activity?: { found: boolean },
  ) => Promise<AgentQueuedTurnRecord[]>;
  deferAgentQueuedTurnAdmissionReconciliation: (
    input: AgentQueuedTurnConversationScope & {
      queuedTurnId: string;
      deliveryKey: string;
      claimId: string;
      claimBy: string;
      availableAt: Date;
    },
  ) => Promise<boolean>;
  /**
   * Ends an admission that stayed indeterminate past `startedBefore` (no late
   * receipt can still arrive for it). The row becomes an ordinary dead row,
   * failure `ADMISSION_UNCONFIRMED`: it no longer fences the lane, it is never
   * re-sent, and its owner can dismiss it. Only the reconciliation claim holder
   * may expire it. `true` when this call expired the row.
   */
  expireAgentQueuedTurnAdmission: (
    input: AgentQueuedTurnConversationScope & {
      queuedTurnId: string;
      deliveryKey: string;
      claimId: string;
      claimBy: string;
      startedBefore: Date;
      settledAt: Date;
    },
  ) => Promise<boolean>;
  reserveAgentQueuedTurnDelivery: (
    input: AgentQueuedTurnConversationScope & {
      queuedTurnId: string;
      deliveryKey: string;
    },
  ) => Promise<ReserveAgentQueuedTurnDeliveryResult>;
  markQueuedTurnScheduled: (
    input: AgentQueuedTurnConversationScope & {
      queuedTurnId: string;
      deliveryKey: string;
      scheduledAt?: Date;
    },
  ) => Promise<ScheduleAgentQueuedTurnResult>;
  /**
   * The queue lineage (root parent and root epoch) a generation belongs to:
   * that of the queued turn it was admitted from, else that of turns already
   * queued directly against it. The epoch is absent for a lineage a root
   * admission opened. Null when the generation has no queue lineage yet.
   */
  getAgentQueuedTurnGenerationLineage: (
    input: AgentQueuedTurnConversationScope & { generationCreatedAt: number },
  ) => Promise<AgentQueuedTurnLineage | null>;
  /** Records that a not-yet-admitted promoted row now solely owns its steer's
   * words. Returns whether the row carries that mark afterwards. */
  confirmAgentQueuedTurnSourceHandoff: (
    input: AgentQueuedTurnConversationScope & { queuedTurnId: string; at?: Date },
  ) => Promise<boolean>;
  cancelAgentQueuedTurn: (
    input: AgentQueuedTurnOwnerRef & {
      queuedTurnId: string;
      conversationId?: string;
      settledAt?: Date;
      resend?: boolean;
      steerClaimId?: string;
    },
  ) => Promise<CancelAgentQueuedTurnResult>;
  getAgentQueuedTurnResentAt: (input: AgentQueuedTurnConversationScope) => Promise<Date | null>;
  claimNextAgentQueuedTurn: (
    input: AgentQueuedTurnConversationScope & {
      queuedTurnId: string;
      claimId: string;
      claimBy: string;
      now: Date;
      leaseUntil: Date;
      /** The conversation's latest run, when it was stopped. */
      abortedRunCreatedAt?: number;
    },
  ) => Promise<ClaimAgentQueuedTurnResult>;
  claimAgentQueuedTurnForSteer: (
    input: AgentQueuedTurnClaimFenceRef & { leaseUntil: Date },
  ) => Promise<
    | {
        outcome: 'claimed';
        availableAt: Date;
        held?: { settledAt: Date; failure: AgentQueuedTurnFailure };
      }
    | { outcome: 'invalid' | 'not_found' | 'already_handled' | 'blocked' | 'not_steerable' }
  >;
  confirmAgentQueuedTurnSteerLease: (
    input: AgentQueuedTurnClaimFenceRef & { now?: Date; leaseUntil: Date },
  ) => Promise<boolean>;
  /** Whether a queued user turn owns the conversation's next admission. */
  hasPendingAgentQueuedTurn: (input: AgentQueuedTurnPrecedenceInput) => Promise<boolean>;
  releaseAgentQueuedTurn: (
    input: AgentQueuedTurnClaimFenceRef &
      (
        | { disposition: 'retry'; availableAt: Date; waiting?: true }
        | {
            disposition: 'dead';
            settledAt: Date;
            failure: AgentQueuedTurnFailure;
          }
      ),
  ) => Promise<ReleaseAgentQueuedTurnResult>;
  beginAgentQueuedTurnAdmission: (
    input: AgentQueuedTurnClaimFence & {
      admissionId: string;
      startedAt: Date;
      admissionProtocolVersion?: 2;
      /** The conversation's latest generation, settled when the caller read it. */
      settledGenerationCreatedAt?: number;
    },
  ) => Promise<BeginAgentQueuedTurnAdmissionResult>;
  markAgentQueuedTurnAdmitted: (
    input: AgentQueuedTurnClaimFence & {
      admissionId: string;
      admissionMode: 'warm' | 'ordinary';
      generationId?: string;
      generationCreatedAt?: number;
      userMessageId?: string;
      responseMessageId?: string;
      effectivePredecessorCreatedAt?: number;
      lineagePredecessorId?: string;
      settledAt: Date;
    },
  ) => Promise<AdmitAgentQueuedTurnResult>;
  hasAgentQueuedTurnAdmissionReceipt: (
    input: AgentQueuedTurnConversationScope & {
      queuedTurnId: string;
      admissionId: string;
      generationId: string;
      generationCreatedAt: number;
      effectivePredecessorCreatedAt?: number;
      lineagePredecessorId?: string;
    },
  ) => Promise<boolean>;
  deadLetterAgentQueuedTurn: (
    input: AgentQueuedTurnConversationScope & {
      queuedTurnId: string;
      deliveryKey: string;
      settledAt: Date;
      failure: AgentQueuedTurnFailure;
      admissionEvidence?: AgentQueuedTurnAdmissionEvidence;
      reconciliationClaimId?: string;
      reconciliationClaimBy?: string;
    },
  ) => Promise<DeadLetterAgentQueuedTurnResult>;
  getEffectiveAgentQueuedTurnPredecessor: (
    input: AgentQueuedTurnConversationScope & {
      sequence: number;
      rootParentMessageId: string;
      expectedPredecessorCreatedAt?: number;
      allowLegacyPredecessorInference?: boolean;
    },
  ) => Promise<AgentQueuedTurnPredecessor | null>;
  deleteAgentQueuedTurns: (
    input: AgentQueuedTurnOwnerScope & { conversationId?: string },
  ) => Promise<number>;
  prepareAgentQueuedTurnConversationDeletion: (input: {
    user: Types.ObjectId;
    targets: readonly AgentQueuedTurnDeletionTarget[];
    settledAt?: Date;
  }) => Promise<string[]>;
  deletePreparedAgentQueuedTurnConversations: (input: {
    user: Types.ObjectId;
    targets: readonly AgentQueuedTurnDeletionTarget[];
  }) => Promise<number>;
  markAgentQueuedTurnDeliveryRetired: (input: { deliveryKey: string }) => Promise<boolean>;
  beginAgentQueuedTurnMissingDeliveryRetirement: (input: {
    deliveryKey: string;
  }) => Promise<boolean>;
  markAgentQueuedTurnMissingDeliveryRetired: (input: { deliveryKey: string }) => Promise<boolean>;
  deleteQueuedTurnsForUser: (userId: string) => Promise<number>;
  deleteAllAgentQueuedTurnsForUser: (input: { user: Types.ObjectId }) => Promise<number>;
}

function tenantScope(tenantId: string | undefined):
  | { tenantId: string }
  | {
      tenantId: { $exists: false };
    } {
  return tenantId == null ? { tenantId: { $exists: false } } : { tenantId };
}

function ownerScope(input: AgentQueuedTurnOwnerScope) {
  return { user: input.user, ...tenantScope(input.tenantId) };
}

function ownerFields(input: AgentQueuedTurnOwnerScope) {
  return {
    user: input.user,
    ...(input.tenantId != null && { tenantId: input.tenantId }),
  };
}

function conversationScope(input: AgentQueuedTurnConversationScope) {
  return {
    ...ownerScope(input),
    conversationId: requireBoundedString(input.conversationId, 256),
  };
}

function conversationFields(input: AgentQueuedTurnConversationScope) {
  return {
    ...ownerFields(input),
    conversationId: requireBoundedString(input.conversationId, 256),
  };
}

function deletionScope(input: {
  user: Types.ObjectId;
  targets: readonly AgentQueuedTurnDeletionTarget[];
}) {
  const targets = input.targets.map((target) => {
    const conversationId = requireBoundedString(target.conversationId, 256);
    if (target.allTenants === true) {
      return { conversationId };
    }
    return { conversationId, ...tenantScope(target.tenantId) };
  });
  if (targets.length === 0) {
    throw new TypeError('Agent queued turn deletion requires at least one conversation');
  }
  return { user: input.user, $or: targets };
}

function requireBoundedString(value: string, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new TypeError('Agent queued turn value must be a string');
  }
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > maxLength) {
    throw new TypeError('Agent queued turn value has an invalid length');
  }
  return normalized;
}

function normalizeOptionalString(value: string | undefined, maxLength: number): string | undefined {
  if (value == null) {
    return undefined;
  }
  return requireBoundedString(value, maxLength);
}

function normalizeDeliveryPath(
  value: AgentQueuedTurnFileRef['llmDeliveryPath'],
): AgentQueuedTurnFileRef['llmDeliveryPath'] {
  if (value == null) {
    return undefined;
  }
  const normalized = requireBoundedString(value, 32);
  if (normalized !== 'provider' && normalized !== 'text' && normalized !== 'none') {
    throw new TypeError('Agent queued turn file delivery path is invalid');
  }
  return normalized;
}

function normalizeFiles(files: readonly AgentQueuedTurnFileRef[] | undefined) {
  if (files == null || files.length === 0) {
    return undefined;
  }
  if (files.length > MAX_FILES) {
    throw new TypeError('Agent queued turn has too many files');
  }
  const seen = new Set<string>();
  const normalized: AgentQueuedTurnFileRef[] = [];
  for (const file of files) {
    const fileId = requireBoundedString(file.file_id, 256);
    if (seen.has(fileId)) {
      continue;
    }
    seen.add(fileId);
    const textPreview = file.textPreview;
    if (
      textPreview != null &&
      (typeof textPreview !== 'string' || textPreview.length > MAX_FILE_TEXT_PREVIEW_LENGTH)
    ) {
      throw new TypeError('Agent queued turn file preview has an invalid length');
    }
    normalized.push({
      file_id: fileId,
      ...(textPreview != null && { textPreview }),
      ...(normalizeOptionalString(file.type, 256) != null && {
        type: normalizeOptionalString(file.type, 256),
      }),
      ...(normalizeOptionalString(file.filepath, 2048) != null && {
        filepath: normalizeOptionalString(file.filepath, 2048),
      }),
      ...(normalizeOptionalString(file.filename, 1024) != null && {
        filename: normalizeOptionalString(file.filename, 1024),
      }),
      ...(normalizeDeliveryPath(file.llmDeliveryPath) != null && {
        llmDeliveryPath: normalizeDeliveryPath(file.llmDeliveryPath),
      }),
      ...(file.height != null && {
        height: requireNonnegativeNumber(file.height),
      }),
      ...(file.width != null && {
        width: requireNonnegativeNumber(file.width),
      }),
      ...(file.bytes != null && {
        bytes: requireNonnegativeNumber(file.bytes),
      }),
    });
  }
  return normalized.length === 0 ? undefined : normalized;
}

function requireNonnegativeNumber(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError('Agent queued turn file metadata must be nonnegative');
  }
  return value;
}

function normalizeQuotes(quotes: readonly string[] | undefined) {
  if (quotes == null || quotes.length === 0) {
    return undefined;
  }
  const normalized: string[] = [];
  for (const quote of quotes) {
    if (typeof quote !== 'string') {
      throw new TypeError('Agent queued turn quote must be a string');
    }
    const trimmed = quote.trim();
    if (trimmed.length === 0) {
      continue;
    }
    normalized.push(trimmed.slice(0, MAX_QUOTE_LENGTH));
    if (normalized.length >= MAX_QUOTES) {
      break;
    }
  }
  return normalized.length === 0 ? undefined : normalized;
}

function normalizeManualSkills(manualSkills: readonly string[] | undefined) {
  if (manualSkills == null || manualSkills.length === 0) {
    return undefined;
  }
  if (manualSkills.length > MAX_MANUAL_SKILLS) {
    throw new TypeError('Agent queued turn has too many manual skills');
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const skill of manualSkills) {
    const name = requireBoundedString(skill, 256);
    if (seen.has(name)) {
      continue;
    }
    seen.add(name);
    normalized.push(name);
  }
  return normalized.length === 0 ? undefined : normalized;
}

function normalizeText(text: string): string {
  if (typeof text !== 'string') {
    throw new TypeError('Agent queued turn text must be a string');
  }
  const normalized = text.trim();
  if (normalized.length > MAX_TEXT_LENGTH) {
    throw new TypeError('Agent queued turn text is too long');
  }
  return normalized;
}

function normalizeReasoningOverride(
  reasoningOverride: TReasoningOverride | undefined,
): TReasoningOverride | undefined {
  if (reasoningOverride == null) {
    return undefined;
  }
  return reasoningOverrideSchema.parse(reasoningOverride);
}

function normalizePredecessor(value: number | undefined): number | undefined {
  if (value == null) {
    return undefined;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('Agent queued turn predecessor epoch must be a nonnegative integer');
  }
  return value;
}

function requireCodeApprovalMode(mode: CodeApprovalMode): CodeApprovalMode {
  if (!CODE_APPROVAL_MODES.includes(mode)) {
    throw new TypeError('Agent queued turn coding approval mode is invalid');
  }
  return mode;
}

function normalizeSteerSource(
  source: NonNullable<EnqueueAgentQueuedTurnInput['steerSource']>,
): Omit<AgentQueuedTurnSteerSource, 'handoffAt'> {
  const generationCreatedAt = normalizePredecessor(source.generationCreatedAt);
  if (generationCreatedAt == null) {
    throw new TypeError('Agent queued turn steer source requires its generation');
  }
  return {
    steerId: requireBoundedString(source.steerId, 128),
    clientSteerId: requireBoundedString(source.clientSteerId, 128),
    generationCreatedAt,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeEphemeralRun(run: AgentQueuedTurnEphemeralRun): AgentQueuedTurnEphemeralRun {
  if (
    !isPlainObject(run.settings) ||
    (run.ephemeralAgent != null && !isPlainObject(run.ephemeralAgent)) ||
    !Array.isArray(run.tools) ||
    run.tools.length > 64
  ) {
    throw new TypeError('Agent queued turn ephemeral run is invalid');
  }
  return {
    endpoint: requireBoundedString(run.endpoint, 256),
    ...(run.endpointType != null && { endpointType: requireBoundedString(run.endpointType, 256) }),
    ...(run.spec != null && { spec: requireBoundedString(run.spec, 256) }),
    settings: run.settings,
    ...(run.ephemeralAgent != null && { ephemeralAgent: run.ephemeralAgent }),
    tools: run.tools.map((tool) => requireBoundedString(tool, 256)),
  };
}

function normalizeEnqueue(input: EnqueueAgentQueuedTurnInput) {
  const normalized = {
    agentId: requireBoundedString(input.agentId, 256),
    parentMessageId: requireBoundedString(
      input.parentMessageId,
      Constants.MAX_RESPONSE_MESSAGE_ID_LENGTH,
    ),
    clientRequestId: requireBoundedString(input.clientRequestId, 128),
    text: normalizeText(input.text),
    files: normalizeFiles(input.files),
    quotes: normalizeQuotes(input.quotes),
    ...(input.pluginContext != null && {
      pluginContext: input.pluginContext.map(({ plugin, text }) => ({ plugin, text })),
    }),
    manualSkills: normalizeManualSkills(input.manualSkills),
    ...(input.codeApprovalMode != null && {
      codeApprovalMode: requireCodeApprovalMode(input.codeApprovalMode),
    }),
    ...(input.codeApprovalModeSentAt != null && {
      codeApprovalModeSentAt: input.codeApprovalModeSentAt,
    }),
    reasoningOverride: normalizeReasoningOverride(input.reasoningOverride),
    expectedPredecessorCreatedAt: normalizePredecessor(input.expectedPredecessorCreatedAt),
    priority: input.priority === true,
    ...(input.sessionTarget != null && { sessionTarget: input.sessionTarget }),
    ...(input.steerSource != null && { steerSource: normalizeSteerSource(input.steerSource) }),
    ...(input.ephemeralRun != null && { ephemeralRun: normalizeEphemeralRun(input.ephemeralRun) }),
  };
  if (normalized.text.length === 0 && normalized.files == null && normalized.quotes == null) {
    throw new TypeError('Agent queued turn must contain text, a file, or a quote');
  }
  return normalized;
}

function fingerprint(payload: ReturnType<typeof normalizeEnqueue>): string {
  /** Display metadata is not user intent; retries must survive mixed-version replicas. */
  /** The run settings, the notes and the time are the server's, not what the user asked for. */
  const {
    ephemeralRun: _run,
    pluginContext: _notes,
    codeApprovalModeSentAt: _sentAt,
    ...intent
  } = payload;
  const stableIntent = {
    ...intent,
    files: payload.files?.map(
      ({ llmDeliveryPath: _deliveryPath, textPreview: _preview, ...file }) => file,
    ),
  };
  return createHash('sha256').update(JSON.stringify(stableIntent)).digest('base64url');
}

function laneKey(input: AgentQueuedTurnConversationScope): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.tenantId ?? null,
        input.user.toString(),
        requireBoundedString(input.conversationId, 256),
      ]),
    )
    .digest('base64url');
}

function effectiveDeliveryState(turn: IAgentQueuedTurn) {
  if (turn.deliveryState != null) {
    return turn.deliveryState;
  }
  if (turn.deliveryKey == null) {
    return 'pending' as const;
  }
  if (turn.scheduledAt == null) {
    return 'publishing' as const;
  }
  return 'published' as const;
}

/** Claim order: priority rows first, then ascending sequence. */
function precedes(
  row: Pick<IAgentQueuedTurn, 'priority' | 'sequence'>,
  other: Pick<IAgentQueuedTurn, 'priority' | 'sequence'>,
): boolean {
  if (row.priority !== other.priority) {
    return row.priority === true;
  }
  return (row.sequence ?? Number.MAX_SAFE_INTEGER) < (other.sequence ?? Number.MAX_SAFE_INTEGER);
}

function toRecord(turn: IAgentQueuedTurn): AgentQueuedTurnRecord {
  if (
    turn._id == null ||
    turn.createdAt == null ||
    turn.sequence == null ||
    turn.status === 'reserving'
  ) {
    throw new Error('Agent queued turn is missing its durable identity');
  }
  return {
    queuedTurnId: turn._id.toString(),
    user: turn.user,
    ...(turn.tenantId != null && { tenantId: turn.tenantId }),
    conversationId: turn.conversationId,
    agentId: turn.agentId,
    parentMessageId: turn.parentMessageId,
    clientRequestId: turn.clientRequestId,
    fingerprint: turn.fingerprint,
    ...(turn.sessionTarget != null && { sessionTarget: turn.sessionTarget }),
    ...(turn.laneId != null && { laneId: turn.laneId }),
    sequence: turn.sequence,
    ...(turn.activeSlot != null && { activeSlot: turn.activeSlot }),
    ...(turn.admissionSlot === true && { admissionSlot: true }),
    status: turn.status,
    priority: turn.priority,
    text: turn.text,
    ...(turn.files != null && { files: turn.files }),
    ...(turn.quotes != null && { quotes: turn.quotes }),
    ...(turn.pluginContext != null && { pluginContext: turn.pluginContext }),
    ...(turn.manualSkills != null && { manualSkills: turn.manualSkills }),
    ...(turn.codeApprovalMode != null && { codeApprovalMode: turn.codeApprovalMode }),
    ...(turn.codeApprovalModeSentAt != null && {
      codeApprovalModeSentAt: turn.codeApprovalModeSentAt,
    }),
    ...(turn.reasoningOverride != null && { reasoningOverride: turn.reasoningOverride }),
    ...(turn.expectedPredecessorCreatedAt != null && {
      expectedPredecessorCreatedAt: turn.expectedPredecessorCreatedAt,
    }),
    ...(turn.afterStop === true && { afterStop: true }),
    attempts: turn.attempts,
    availableAt: turn.availableAt,
    ...(turn.deliveryKey != null && { deliveryKey: turn.deliveryKey }),
    deliveryState: effectiveDeliveryState(turn),
    ...(turn.scheduledAt != null && { scheduledAt: turn.scheduledAt }),
    ...(turn.steerSource != null && { steerSource: turn.steerSource }),
    ...(turn.ephemeralRun != null && { ephemeralRun: turn.ephemeralRun }),
    ...(turn.claimId != null && { claimId: turn.claimId }),
    ...(turn.claimBy != null && { claimBy: turn.claimBy }),
    ...(turn.claimUntil != null && { claimUntil: turn.claimUntil }),
    ...(turn.admissionId != null && { admissionId: turn.admissionId }),
    ...(turn.admissionStartedAt != null && { admissionStartedAt: turn.admissionStartedAt }),
    ...(turn.admissionEffectivePredecessorCreatedAt != null && {
      admissionEffectivePredecessorCreatedAt: turn.admissionEffectivePredecessorCreatedAt,
    }),
    ...(turn.admissionLineagePredecessorId != null && {
      admissionLineagePredecessorId: turn.admissionLineagePredecessorId,
    }),
    ...(turn.admissionProtocolVersion != null && {
      admissionProtocolVersion: turn.admissionProtocolVersion,
    }),
    ...(turn.reconciliationAvailableAt != null && {
      reconciliationAvailableAt: turn.reconciliationAvailableAt,
    }),
    ...(turn.reconciliationClaimId != null && {
      reconciliationClaimId: turn.reconciliationClaimId,
    }),
    ...(turn.reconciliationClaimBy != null && {
      reconciliationClaimBy: turn.reconciliationClaimBy,
    }),
    ...(turn.reconciliationClaimUntil != null && {
      reconciliationClaimUntil: turn.reconciliationClaimUntil,
    }),
    ...(turn.reconciliationAttempts != null && {
      reconciliationAttempts: turn.reconciliationAttempts,
    }),
    ...(turn.terminalReceipt != null && {
      terminalReceipt: turn.terminalReceipt,
    }),
    ...(turn.waiting === true && { waiting: true as const }),
    createdAt: turn.createdAt,
    ...(turn.updatedAt != null && { updatedAt: turn.updatedAt }),
  };
}

function toActiveRecord(turn: IAgentQueuedTurn): AgentQueuedTurnActiveRecord {
  const record = toRecord(turn);
  return {
    queuedTurnId: record.queuedTurnId,
    conversationId: record.conversationId,
    agentId: record.agentId,
    parentMessageId: record.parentMessageId,
    clientRequestId: record.clientRequestId,
    sequence: record.sequence,
    ...(record.activeSlot != null && { activeSlot: record.activeSlot }),
    status: record.status,
    priority: record.priority,
    text: record.text,
    ...(record.files != null && { files: record.files }),
    ...(record.quotes != null && { quotes: record.quotes }),
    ...(record.manualSkills != null && { manualSkills: record.manualSkills }),
    ...(record.codeApprovalMode != null && { codeApprovalMode: record.codeApprovalMode }),
    ...(record.reasoningOverride != null && { reasoningOverride: record.reasoningOverride }),
    ...(record.expectedPredecessorCreatedAt != null && {
      expectedPredecessorCreatedAt: record.expectedPredecessorCreatedAt,
    }),
    ...(record.afterStop === true && { afterStop: true }),
    attempts: record.attempts,
    availableAt: record.availableAt,
    ...(record.deliveryKey != null && { deliveryKey: record.deliveryKey }),
    ...(record.deliveryState != null && { deliveryState: record.deliveryState }),
    ...(record.scheduledAt != null && { scheduledAt: record.scheduledAt }),
    ...(record.steerSource != null && { steerSource: record.steerSource }),
    createdAt: record.createdAt,
    ...(record.updatedAt != null && { updatedAt: record.updatedAt }),
    ...(record.terminalReceipt != null && { terminalReceipt: record.terminalReceipt }),
    ...(record.waiting === true && { waiting: true }),
  };
}

function requireClaim(turn: IAgentQueuedTurn | null): AgentQueuedTurnClaim | null {
  if (
    turn == null ||
    turn.status !== 'claimed' ||
    turn.admissionSlot !== true ||
    turn.claimId == null ||
    turn.claimBy == null ||
    turn.claimUntil == null
  ) {
    return null;
  }
  return toRecord(turn) as AgentQueuedTurnClaim;
}

export function createAgentQueuedTurnMethods(
  mongoose: typeof import('mongoose'),
): AgentQueuedTurnMethods {
  const Turn = () => mongoose.models.AgentQueuedTurn as Model<IAgentQueuedTurnDocument>;
  const Sequence = () =>
    mongoose.models.AgentQueuedTurnSequence as Model<IAgentQueuedTurnSequenceDocument>;
  const localLaneTails = new Map<string, Promise<void>>();

  async function serializeLocalLane<T>(
    input: AgentQueuedTurnConversationScope,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = laneKey(input);
    const previous = localLaneTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => current);
    localLaneTails.set(key, tail);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (localLaneTails.get(key) === tail) {
        localLaneTails.delete(key);
      }
    }
  }

  /** Pre-fence replicas could start two admissions after the first owner moved
   * to a legacy dead shell. Such a lane has no reconstructible total order.
   * Retire it and terminalize every nonterminal row before installing the
   * unique fence so upgrades remain available without guessing at ordering. */
  async function quarantineDuplicateAdmissionLanes(): Promise<number> {
    const lanes = await Turn().aggregate<DuplicateAdmissionLane>([
      {
        $match: {
          $or: [{ status: 'claimed' }, { admissionStartedAt: { $exists: true } }],
        },
      },
      {
        $group: {
          _id: {
            tenantId: '$tenantId',
            user: '$user',
            conversationId: '$conversationId',
            laneId: '$laneId',
          },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
    ]);
    for (const lane of lanes) {
      const scopeInput: AgentQueuedTurnConversationScope = {
        user: lane._id.user,
        ...(lane._id.tenantId != null && { tenantId: lane._id.tenantId }),
        conversationId: requireBoundedString(lane._id.conversationId, 256),
      };
      const scope = conversationScope(scopeInput);
      const laneId = requireBoundedString(lane._id.laneId, 128);
      const settledAt = new Date();
      await Sequence().updateOne(
        { _id: laneKey(scopeInput), ...scope },
        {
          $set: { retiredAt: settledAt },
          $setOnInsert: { ...conversationFields(scopeInput), laneId, value: 0 },
          $unset: {
            reservationId: 1,
            writerId: 1,
            writerUntil: 1,
            expiresAt: 1,
          },
        },
        { upsert: true },
      );
      await Turn().updateMany(
        {
          ...scope,
          laneId,
          $or: [
            { status: { $in: ['reserving', 'queued', 'claimed'] } },
            { admissionStartedAt: { $exists: true } },
          ],
        },
        {
          $set: {
            status: 'dead',
            terminalReceipt: {
              outcome: 'dead',
              settledAt,
              failure: {
                code: 'QUEUED_TURN_ADMISSION_ORDER_UNAVAILABLE',
                message:
                  'Multiple queued turns crossed the admission boundary without a durable order. Delete or replace this conversation before continuing.',
              },
            },
          },
          $unset: {
            activeSlot: 1,
            admissionSlot: 1,
            claimId: 1,
            claimBy: 1,
            claimUntil: 1,
            admissionId: 1,
            admissionStartedAt: 1,
            admissionEffectivePredecessorCreatedAt: 1,
            admissionLineagePredecessorId: 1,
            admissionProtocolVersion: 1,
            reconciliationAvailableAt: 1,
            reconciliationClaimId: 1,
            reconciliationClaimBy: 1,
            reconciliationClaimUntil: 1,
          },
        },
      );
    }
    return lanes.length;
  }

  const ensureTurnIndexes = createStartupIndexGate(() => Turn());
  const ensureSequenceIndexes = createStartupIndexGate(() => Sequence());

  async function ensureAgentQueuedTurnIndexes(): Promise<void> {
    for (const model of [Turn(), Sequence()]) {
      await model.createCollection().catch((error: unknown) => {
        if ((error as DuplicateKeyError).code !== NAMESPACE_EXISTS) {
          throw error;
        }
      });
    }
    const indexNames = new Set((await Turn().listIndexes()).map((index) => index.name));
    if (!indexNames.has(CLAIM_LANE_INDEX) || !indexNames.has(ADMISSION_STARTED_LANE_INDEX)) {
      for (let attempt = 0; ; attempt++) {
        await quarantineDuplicateAdmissionLanes();
        try {
          await ensureTurnIndexes();
          break;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (
            attempt >= 4 ||
            (error as DuplicateKeyError).code !== DUPLICATE_KEY ||
            (!message.includes(CLAIM_LANE_INDEX) && !message.includes(ADMISSION_STARTED_LANE_INDEX))
          ) {
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
        }
      }
    } else {
      await ensureTurnIndexes();
    }
    await ensureSequenceIndexes();
  }

  async function acquireLaneWriter(
    input: AgentQueuedTurnConversationScope,
    createIfMissing = true,
  ): Promise<AgentQueuedTurnLaneWriter> {
    const _id = laneKey(input);
    const scope = conversationScope(input);
    const writerId = randomUUID();
    const insertedLaneId = randomUUID();
    for (let attempt = 0; attempt < LANE_WRITER_RETRIES; attempt++) {
      const now = new Date();
      const lane = await Sequence()
        .findOneAndUpdate(
          {
            _id,
            ...scope,
            retiredAt: { $exists: false },
            $or: [{ writerId: { $exists: false } }, { writerUntil: { $lte: now } }],
          },
          {
            $set: {
              writerId,
              writerUntil: new Date(now.getTime() + LANE_WRITER_LEASE_MS),
            },
            $setOnInsert: { ...conversationFields(input), laneId: insertedLaneId, value: 0 },
          },
          { returnDocument: 'after', upsert: createIfMissing },
        )
        .lean<IAgentQueuedTurnSequence>()
        .catch((error: unknown) => {
          if ((error as DuplicateKeyError).code === DUPLICATE_KEY) {
            return null;
          }
          throw error;
        });
      if (lane?.writerId === writerId) {
        if (lane.laneId == null) {
          throw new Error('Agent queued turn lane is missing its generation');
        }
        if (lane.laneId === insertedLaneId && lane.value === 0) {
          const predecessor = await Turn()
            .findOne({ ...scope, sequence: { $exists: true } })
            .sort({ sequence: -1 })
            .select('sequence')
            .lean<Pick<IAgentQueuedTurn, 'sequence'>>();
          if (predecessor?.sequence != null && predecessor.sequence > 0) {
            await Sequence().updateOne(
              { _id, ...scope, writerId, laneId: insertedLaneId },
              { $max: { value: predecessor.sequence } },
            );
          }
        }
        return { writerId, laneId: lane.laneId };
      }
      const retired = await Sequence().exists({ _id, ...scope, retiredAt: { $exists: true } });
      if (retired != null) {
        throw new AgentQueuedTurnLaneRetiredError();
      }
      if (!createIfMissing && (await Sequence().exists({ _id, ...scope })) == null) {
        throw new AgentQueuedTurnLaneMissingError();
      }
      await new Promise((resolve) => setTimeout(resolve, LANE_WRITER_RETRY_MS));
    }
    throw new Error('Agent queued turn lane writer lease did not become available');
  }

  async function releaseLaneWriter(
    input: AgentQueuedTurnConversationScope,
    writerId: string,
  ): Promise<void> {
    await Sequence().updateOne(
      { _id: laneKey(input), ...conversationScope(input), writerId },
      { $unset: { writerId: 1, writerUntil: 1 } },
    );
  }

  async function repairLaneReservation(
    input: AgentQueuedTurnConversationScope,
    writer: AgentQueuedTurnLaneWriter,
  ): Promise<void> {
    const _id = laneKey(input);
    const scope = conversationScope(input);
    const liveWriter = {
      _id,
      ...scope,
      writerId: writer.writerId,
      writerUntil: { $gt: new Date() },
      retiredAt: { $exists: false },
    };
    const lane = await Sequence().findOne(liveWriter).lean<IAgentQueuedTurnSequence>();
    if (lane == null) {
      const retired = await Sequence().exists({ _id, ...scope, retiredAt: { $exists: true } });
      if (retired != null) {
        throw new AgentQueuedTurnLaneRetiredError();
      }
      throw new Error('Agent queued turn lane writer lease was lost');
    }
    if (lane.laneId !== writer.laneId) {
      throw new AgentQueuedTurnLaneGenerationError();
    }
    if (lane.reservationId != null) {
      await Turn().updateOne(
        {
          ...scope,
          _id: lane.reservationId,
          laneId: writer.laneId,
          status: 'reserving',
          sequence: { $exists: false },
        },
        { $set: { reservationWriterId: writer.writerId } },
      );
      await Turn().updateOne(
        {
          ...scope,
          _id: lane.reservationId,
          laneId: writer.laneId,
          status: 'reserving',
          sequence: { $exists: false },
          reservationWriterId: writer.writerId,
        },
        {
          $set: { status: 'queued', sequence: lane.value },
          $unset: { reservationWriterId: 1 },
        },
      );
      await Sequence().updateOne(
        { ...liveWriter, reservationId: lane.reservationId },
        { $unset: { reservationId: 1 } },
      );
      return;
    }
    const head = await Turn()
      .findOne({
        ...scope,
        laneId: writer.laneId,
        status: 'reserving',
        sequence: { $exists: false },
      })
      .sort({ createdAt: 1, _id: 1 })
      .lean<IAgentQueuedTurn>();
    if (head?._id == null) {
      return;
    }
    const reservationId = head._id.toString();
    const owned = await Turn().updateOne(
      {
        ...scope,
        _id: reservationId,
        laneId: writer.laneId,
        status: 'reserving',
        sequence: { $exists: false },
      },
      { $set: { reservationWriterId: writer.writerId } },
    );
    if (owned.matchedCount !== 1) {
      return;
    }
    const claimed = await Sequence()
      .findOneAndUpdate(
        { ...liveWriter, reservationId: { $exists: false } },
        { $inc: { value: 1 }, $set: { reservationId } },
        { returnDocument: 'after' },
      )
      .lean<IAgentQueuedTurnSequence>();
    if (claimed == null) {
      return;
    }
    const assigned = await Turn().updateOne(
      {
        ...scope,
        _id: reservationId,
        laneId: writer.laneId,
        status: 'reserving',
        sequence: { $exists: false },
        reservationWriterId: writer.writerId,
      },
      {
        $set: { status: 'queued', sequence: claimed.value },
        $unset: { reservationWriterId: 1 },
      },
    );
    await Sequence().updateOne(
      { ...liveWriter, reservationId, value: claimed.value },
      assigned.modifiedCount === 1
        ? { $unset: { reservationId: 1 } }
        : { $inc: { value: -1 }, $unset: { reservationId: 1 } },
    );
  }

  /** Finish reservations oldest-first. The lane record durably names the row
   * that owns its next value, so another process can complete either half. */
  async function finalizeVisibleReservation(
    target: IAgentQueuedTurn,
    writer: AgentQueuedTurnLaneWriter,
  ): Promise<AgentQueuedTurnRecord> {
    if (target._id == null) {
      throw new Error('Agent queued turn reservation is missing its durable identity');
    }
    const scopeInput: AgentQueuedTurnConversationScope = {
      user: target.user,
      ...(target.tenantId != null && { tenantId: target.tenantId }),
      conversationId: target.conversationId,
    };
    const scope = conversationScope(scopeInput);
    const targetId = target._id.toString();
    if (target.laneId !== writer.laneId) {
      throw new AgentQueuedTurnLaneGenerationError();
    }
    for (let repair = 0; repair <= MAX_ACTIVE_AGENT_QUEUED_TURNS; repair++) {
      await repairLaneReservation(scopeInput, writer);
      const current = await Turn()
        .findOne({ ...scope, _id: targetId })
        .lean<IAgentQueuedTurn>();
      if (current == null) {
        throw new Error('Agent queued turn reservation disappeared');
      }
      if (current.status !== 'reserving') {
        return toRecord(current);
      }
    }
    throw new Error('Agent queued turn reservation repair exceeded lane capacity');
  }

  async function enqueueAgentQueuedTurn(
    input: EnqueueAgentQueuedTurnInput,
  ): Promise<{ turn: AgentQueuedTurnRecord; replayed: boolean }> {
    const scope = conversationScope(input);
    const normalized = normalizeEnqueue(input);
    if (input.codeApprovalMode != null && input.deliveryReservation == null) {
      throw new TypeError('Approval snapshots require a versioned delivery reservation');
    }
    if (input.steerSource != null && input.deliveryReservation == null) {
      throw new TypeError('Promoted steers require a versioned delivery reservation');
    }
    if (input.ephemeralRun != null && input.deliveryReservation == null) {
      throw new TypeError('Ephemeral runs require a versioned delivery reservation');
    }
    if (input.sessionTarget != null && input.deliveryReservation == null) {
      throw new TypeError('Session turns require a versioned delivery reservation');
    }
    const requestFingerprint = fingerprint(normalized);
    const existing = await Turn()
      .findOne({ ...scope, clientRequestId: normalized.clientRequestId })
      .lean<IAgentQueuedTurn>();
    if (existing != null) {
      if (existing.fingerprint !== requestFingerprint) {
        throw new AgentQueuedTurnConflictError(normalized.clientRequestId);
      }
      if (existing.status !== 'reserving') {
        return { turn: toRecord(existing), replayed: true };
      }
    }

    return serializeLocalLane(input, async () => {
      const writer = await acquireLaneWriter(input);
      try {
        const replay = await Turn()
          .findOne({ ...scope, clientRequestId: normalized.clientRequestId })
          .lean<IAgentQueuedTurn>();
        if (replay != null) {
          if (replay.fingerprint !== requestFingerprint) {
            throw new AgentQueuedTurnConflictError(normalized.clientRequestId);
          }
          return {
            turn:
              replay.status === 'reserving'
                ? await finalizeVisibleReservation(replay, writer)
                : toRecord(replay),
            replayed: true,
          };
        }

        const firstSlot =
          createHash('sha256').update(normalized.clientRequestId).digest().readUInt32BE(0) %
          MAX_ACTIVE_AGENT_QUEUED_TURNS;
        const usedSlots = new Set(
          (await Turn().distinct('activeSlot', {
            ...scope,
            activeSlot: { $exists: true },
          })) as number[],
        );
        if (usedSlots.size >= MAX_ACTIVE_AGENT_QUEUED_TURNS) {
          throw new AgentQueuedTurnCapacityError();
        }

        const ids = [...new Set(normalized.files?.map((file) => file.file_id))];
        const owner = { user: String(input.user), tenantId: input.tenantId ?? null };
        const File = mongoose.models.File as Model<IMongoFile> | undefined;
        const live = { ...owner, file_id: { $in: ids }, trashedAt: null, ...NOT_DELETING_FILTER };
        const uploads = input.requireLiveFiles && ids.length > 0;
        const use = uploads
          ? createHash('sha256')
              .update(laneKey(input))
              .update(normalized.clientRequestId)
              .digest('base64url')
          : undefined;
        if (ids.length > 0) {
          const Conversation = mongoose.models.Conversation as Model<IConversation> | undefined;
          try {
            const conversation = await Conversation?.findOne({
              ...owner,
              conversationId: input.conversationId,
            })
              .select('expiredAt')
              .lean<Pick<IConversation, 'expiredAt'>>();
            await holdFiles(mongoose, ids, owner, { expiredAt: conversation?.expiredAt });
            if (uploads && File) {
              if ((await File.countDocuments(live)) !== ids.length) {
                throw new AgentQueuedTurnFilesUnavailableError();
              }
              // Replace the upload TTL with a provisional hold. If only part of the batch
              // succeeds or insertion fails, releaseHeldFiles rechecks every real reference
              // before dating the unused uploads. Never restore a TTL on a concurrent send.
              const hold = new Date(Date.now() + RECHECK_MS);
              await File.updateMany(
                { ...live, expiresAt: { $ne: null }, expiredAt: null, retentionHold: null },
                { $unset: { expiresAt: 1 }, $set: { retentionHold: hold, queuedUploadHold: hold } },
                { timestamps: false },
              );
              // A batch can stop between two files. Keep each increment with the receipt
              // key until the durable turn itself can answer every replay.
              const used = await File.updateMany(
                { ...live, queuedUses: { $ne: use } },
                { ...fileUsageUpdate(1), $addToSet: { queuedUses: use } },
                { timestamps: false },
              );
              if (
                used.matchedCount !== ids.length &&
                (await File.countDocuments({ ...live, queuedUses: use })) !== ids.length
              ) {
                throw new AgentQueuedTurnFilesUnavailableError();
              }
            }
          } catch (error) {
            if (error instanceof AgentQueuedTurnFilesUnavailableError) {
              throw error;
            }
            throw new AgentQueuedTurnFilesUnavailableError(true);
          }
          if (uploads && File == null) {
            throw new AgentQueuedTurnFilesUnavailableError();
          }
        }
        await keepMarkup(mongoose, [
          {
            user: input.user,
            conversationId: input.conversationId,
            ids: mentionedMarkup(normalized),
          },
        ]);
        for (let offset = 0; offset < MAX_ACTIVE_AGENT_QUEUED_TURNS; offset++) {
          const activeSlot = (firstSlot + offset) % MAX_ACTIVE_AGENT_QUEUED_TURNS;
          if (usedSlots.has(activeSlot)) {
            continue;
          }
          try {
            const created = await Turn().create({
              ...conversationFields(input),
              ...normalized,
              // Randomized server-side state is outside the replay fingerprint.
              openidSession: input.openidSession,
              /** Outside it too: a replica that does not know the field must still
               * recognize a retry instead of refusing it as a different turn. */
              ...(input.afterStop === true && { afterStop: true }),
              fingerprint: requestFingerprint,
              laneId: writer.laneId,
              activeSlot,
              status: 'reserving',
              attempts: 0,
              availableAt: input.availableAt ?? new Date(),
              deliveryState: input.deliveryReservation != null ? 'publishing' : 'pending',
              ...(input.deliveryReservation != null && {
                _id: requireBoundedString(input.deliveryReservation.queuedTurnId, 128),
                deliveryKey: requireBoundedString(input.deliveryReservation.deliveryKey, 128),
              }),
              reservationWriterId: writer.writerId,
            });
            if (uploads && File) {
              if ((await File.countDocuments(live)) !== ids.length) {
                const refused = await Turn().deleteOne({
                  _id: created._id,
                  status: 'reserving',
                  reservationWriterId: writer.writerId,
                });
                if (refused.deletedCount === 1) {
                  throw new AgentQueuedTurnFilesUnavailableError();
                }
              }
              await File.updateMany(
                { ...live, queuedUses: use },
                { $pull: { queuedUses: use } },
                { timestamps: false },
              ).catch(() => {
                logger.warn('[queuedTurns] Deferred file usage receipt cleanup');
              });
              // Preserve any hold that a dated chat or another writer has placed.
              await File.updateMany(
                {
                  ...live,
                  queuedUploadHold: { $ne: null },
                  expiredAt: null,
                  $expr: { $eq: ['$retentionHold', '$queuedUploadHold'] },
                },
                { $unset: { retentionHold: 1, queuedUploadHold: 1 } },
                { timestamps: false },
              ).catch(() => {
                // The reservation itself keeps this hold alive until settlement.
                logger.warn('[queuedTurns] Deferred provisional file hold cleanup');
              });
            }
            return {
              turn: await finalizeVisibleReservation(created.toObject(), writer),
              replayed: false,
            };
          } catch (error) {
            if ((error as DuplicateKeyError).code !== DUPLICATE_KEY) {
              throw error;
            }
            usedSlots.add(activeSlot);
            const racedReplay = await Turn()
              .findOne({ ...scope, clientRequestId: normalized.clientRequestId })
              .lean<IAgentQueuedTurn>();
            if (racedReplay != null) {
              if (racedReplay.fingerprint !== requestFingerprint) {
                throw new AgentQueuedTurnConflictError(normalized.clientRequestId);
              }
              return {
                turn:
                  racedReplay.status === 'reserving'
                    ? await finalizeVisibleReservation(racedReplay, writer)
                    : toRecord(racedReplay),
                replayed: true,
              };
            }
          }
        }
        throw new AgentQueuedTurnCapacityError();
      } finally {
        await releaseLaneWriter(input, writer.writerId);
      }
    });
  }

  async function listActiveAgentQueuedTurns(
    input: AgentQueuedTurnConversationScope & { limit?: number },
  ): Promise<AgentQueuedTurnActiveRecord[]> {
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 100) {
      throw new TypeError('Agent queued turn list limit must be between 1 and 100');
    }
    const turns = await Turn()
      .find({
        ...conversationScope(input),
        status: { $in: ['queued', 'claimed'] },
      })
      .sort({ priority: -1, sequence: 1 })
      .limit(limit)
      .lean<IAgentQueuedTurn[]>();
    return turns.map(toActiveRecord);
  }

  async function ensureEffectiveAdmissionBoundary(
    turn: IAgentQueuedTurn,
  ): Promise<IAgentQueuedTurn> {
    if (
      turn._id == null ||
      turn.sequence == null ||
      turn.status !== 'admitted' ||
      turn.terminalReceipt?.outcome !== 'admitted'
    ) {
      return turn;
    }
    const rootPredecessorCreatedAt = normalizePredecessor(turn.expectedPredecessorCreatedAt);
    if (
      turn.terminalReceipt.lineagePredecessorId != null &&
      (turn.terminalReceipt.effectivePredecessorCreatedAt != null ||
        (isRootLineagePredecessorId(turn.terminalReceipt.lineagePredecessorId) &&
          turn.terminalReceipt.rootPredecessor === true))
    ) {
      return turn;
    }
    const resolvedPredecessor = await getEffectiveAgentQueuedTurnPredecessor({
      user: turn.user,
      ...(turn.tenantId != null && { tenantId: turn.tenantId }),
      conversationId: turn.conversationId,
      sequence: turn.sequence,
      rootParentMessageId: turn.parentMessageId,
      ...(rootPredecessorCreatedAt != null && {
        expectedPredecessorCreatedAt: rootPredecessorCreatedAt,
      }),
    });
    if (resolvedPredecessor === null) {
      return turn;
    }
    const effectivePredecessorCreatedAt = resolvedPredecessor.effectivePredecessorCreatedAt;
    await Turn().updateOne(
      {
        _id: turn._id,
        status: 'admitted',
        'terminalReceipt.outcome': 'admitted',
        $or: [
          { 'terminalReceipt.effectivePredecessorCreatedAt': { $exists: false } },
          { 'terminalReceipt.lineagePredecessorId': { $exists: false } },
          { 'terminalReceipt.rootPredecessor': { $exists: false } },
        ],
      },
      {
        $set: {
          ...(effectivePredecessorCreatedAt != null && {
            'terminalReceipt.effectivePredecessorCreatedAt': effectivePredecessorCreatedAt,
          }),
          'terminalReceipt.lineagePredecessorId': resolvedPredecessor.lineagePredecessorId,
          ...(effectivePredecessorCreatedAt == null &&
            isRootLineagePredecessorId(resolvedPredecessor.lineagePredecessorId) && {
              'terminalReceipt.rootPredecessor': true,
            }),
        },
      },
    );
    return {
      ...turn,
      terminalReceipt: {
        ...turn.terminalReceipt,
        ...(effectivePredecessorCreatedAt != null && { effectivePredecessorCreatedAt }),
        lineagePredecessorId: resolvedPredecessor.lineagePredecessorId,
        ...(effectivePredecessorCreatedAt == null &&
          isRootLineagePredecessorId(resolvedPredecessor.lineagePredecessorId) && {
            rootPredecessor: true as const,
          }),
      },
    };
  }

  async function listAgentQueuedTurnReceipts(
    input: AgentQueuedTurnConversationScope & { clientRequestIds?: readonly string[] },
  ): Promise<AgentQueuedTurnActiveRecord[]> {
    const clientRequestIds = [
      ...new Set((input.clientRequestIds ?? []).map((value) => requireBoundedString(value, 128))),
    ];
    if (clientRequestIds.length > MAX_ACTIVE_AGENT_QUEUED_TURNS) {
      throw new TypeError(
        `Agent queued turn receipt lookup is limited to ${MAX_ACTIVE_AGENT_QUEUED_TURNS} ids`,
      );
    }
    const scope = conversationScope(input);
    const readReceipts = () =>
      Promise.all([
        Turn()
          .find({ ...scope, status: { $in: ['queued', 'claimed'] } })
          .sort({ priority: -1, sequence: 1 })
          .limit(MAX_ACTIVE_AGENT_QUEUED_TURNS)
          .lean<IAgentQueuedTurn[]>(),
        Turn()
          .find({ ...scope, status: 'dead' })
          .sort({ sequence: -1 })
          .limit(MAX_ACTIVE_AGENT_QUEUED_TURNS)
          .lean<IAgentQueuedTurn[]>(),
        clientRequestIds.length === 0
          ? Promise.resolve([])
          : Turn()
              .find({ ...scope, clientRequestId: { $in: clientRequestIds } })
              .limit(clientRequestIds.length)
              .lean<IAgentQueuedTurn[]>(),
      ]);
    let [active, dead, known] = await readReceipts();
    const now = new Date();
    if ([...active, ...dead].some((turn) => isExpiredSteerClaim(turn, now))) {
      await recoverExpiredSteerClaims(scope, now);
      [active, dead, known] = await readReceipts();
    }
    const turns = new Map<string, IAgentQueuedTurn>();
    for (const turn of [...active, ...dead, ...known]) {
      if (turn._id != null) {
        turns.set(turn._id.toString(), turn);
      }
    }
    const repaired = await Promise.all([...turns.values()].map(ensureEffectiveAdmissionBoundary));
    return repaired
      .filter((turn) => turn.sequence != null)
      .sort(
        (left, right) =>
          Number(right.priority) - Number(left.priority) ||
          (left.sequence ?? Number.MAX_SAFE_INTEGER) - (right.sequence ?? Number.MAX_SAFE_INTEGER),
      )
      .map(toActiveRecord);
  }

  async function getAgentQueuedTurnByClientRequestId(
    input: AgentQueuedTurnConversationScope & { clientRequestId: string },
  ): Promise<AgentQueuedTurnRecord | null> {
    const filter = {
      ...conversationScope(input),
      clientRequestId: requireBoundedString(input.clientRequestId, 128),
    };
    const turn = await Turn().findOne(filter).lean<IAgentQueuedTurn>();
    if (turn?.status !== 'reserving') {
      return turn == null ? null : toRecord(await ensureEffectiveAdmissionBoundary(turn));
    }
    // Wait for the original writer, then recover an interrupted reservation just as enqueue does.
    return serializeLocalLane(input, async () => {
      const writer = await acquireLaneWriter(input, false);
      try {
        const current = await Turn().findOne(filter).lean<IAgentQueuedTurn>();
        if (current == null) {
          return null;
        }
        return current.status === 'reserving'
          ? await finalizeVisibleReservation(current, writer)
          : toRecord(await ensureEffectiveAdmissionBoundary(current));
      } finally {
        await releaseLaneWriter(input, writer.writerId);
      }
    });
  }

  async function cancelAgentQueuedTurn(
    input: AgentQueuedTurnOwnerRef & {
      queuedTurnId: string;
      conversationId?: string;
      settledAt?: Date;
      /** The sender takes the turn out of the queue to send it at once. */
      resend?: boolean;
      /** Steer handoff fence: only this claim may cancel while `steer:enqueuing` is active. */
      steerClaimId?: string;
    },
  ): Promise<CancelAgentQueuedTurnResult> {
    const settledAt = input.settledAt ?? new Date();
    if (!mongoose.Types.ObjectId.isValid(input.user)) return { outcome: 'not_found', turn: null };
    const scope = {
      ...ownerScope({ ...input, user: new mongoose.Types.ObjectId(input.user) }),
      ...(input.conversationId != null && {
        conversationId: requireBoundedString(input.conversationId, 256),
      }),
    };
    const steerFence =
      input.steerClaimId != null
        ? [
            { claimBy: { $ne: STEER_ENQUEUING_BY } },
            { claimId: requireBoundedString(input.steerClaimId, 128) },
          ]
        : [
            { claimBy: { $ne: STEER_ENQUEUING_BY } },
            { claimUntil: { $lte: settledAt } },
            { claimUntil: { $exists: false } },
          ];
    const turn = await Turn()
      .findOneAndUpdate(
        {
          ...scope,
          _id: input.queuedTurnId,
          status: { $in: ['queued', 'claimed', 'dead'] },
          admissionStartedAt: { $exists: false },
          $or: steerFence,
        },
        {
          $set: {
            status: 'cancelled',
            terminalReceipt: {
              outcome: 'cancelled',
              settledAt,
              ...(input.resend === true && { resend: true }),
            },
          },
          $unset: {
            activeSlot: 1,
            admissionSlot: 1,
            claimId: 1,
            claimBy: 1,
            claimUntil: 1,
          },
        },
        { returnDocument: 'after' },
      )
      .lean<IAgentQueuedTurn>();
    if (turn != null) {
      // A publisher or retirement worker can advance a keyed receipt after cancellation.
      if (turn.deliveryKey != null) {
        return { outcome: 'cancelled', turn: toRecord(turn) };
      }
      const state = await Turn()
        .findOneAndUpdate(
          {
            _id: turn._id,
            status: 'cancelled',
            deliveryKey: { $exists: false },
          },
          { $set: { deliveryState: 'retired' } },
          { returnDocument: 'after' },
        )
        .lean<IAgentQueuedTurn>();
      return { outcome: 'cancelled', turn: toRecord(state ?? turn) };
    }
    const current = await Turn()
      .findOne({ ...scope, _id: input.queuedTurnId })
      .lean<IAgentQueuedTurn>();
    if (current == null) {
      return { outcome: 'not_found', turn: null };
    }
    if (current.status === 'cancelled') {
      return { outcome: 'already_cancelled', turn: toRecord(current) };
    }
    return { outcome: 'not_cancellable', turn: toRecord(current) };
  }

  /** When a sender last took a turn of this conversation out of the queue to send it at once. */
  async function getAgentQueuedTurnResentAt(
    input: AgentQueuedTurnConversationScope,
  ): Promise<Date | null> {
    const turn = await Turn()
      .findOne(
        { ...conversationScope(input), status: 'cancelled', 'terminalReceipt.resend': true },
        { terminalReceipt: 1 },
      )
      .sort({ 'terminalReceipt.settledAt': -1 })
      .lean<Pick<IAgentQueuedTurn, 'terminalReceipt'>>();
    return turn?.terminalReceipt?.settledAt ?? null;
  }

  async function findQueuedTurnsNeedingDelivery(
    limit = 100,
    activity?: { found: boolean },
  ): Promise<AgentQueuedTurnRecord[]> {
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 1000) {
      throw new TypeError('Agent queued turn recovery limit must be between 1 and 1000');
    }
    const reservations = await Turn()
      .find({ status: 'reserving' })
      .sort({ createdAt: 1, _id: 1 })
      .limit(limit)
      .lean<IAgentQueuedTurn[]>();
    if (activity != null && reservations.length > 0) activity.found = true;
    for (const reservation of reservations) {
      const scopeInput: AgentQueuedTurnConversationScope = {
        user: reservation.user,
        ...(reservation.tenantId != null && { tenantId: reservation.tenantId }),
        conversationId: reservation.conversationId,
      };
      try {
        await serializeLocalLane(scopeInput, async () => {
          const writer = await acquireLaneWriter(scopeInput, false);
          try {
            await finalizeVisibleReservation(reservation, writer);
          } finally {
            await releaseLaneWriter(scopeInput, writer.writerId);
          }
        });
      } catch (error) {
        if (
          !(error instanceof AgentQueuedTurnLaneRetiredError) &&
          !(error instanceof AgentQueuedTurnLaneMissingError) &&
          !(error instanceof AgentQueuedTurnLaneGenerationError)
        ) {
          throw error;
        }
        await Turn().updateOne(
          { _id: reservation._id, status: 'reserving' },
          {
            $set: {
              status: 'cancelled',
              deliveryState: 'retired',
              terminalReceipt: {
                outcome: 'cancelled',
                settledAt: new Date(),
                failure: {
                  code: 'OWNER_DRAINED',
                  message: 'Queued turn owner was drained',
                },
              },
            },
            $unset: { activeSlot: 1, reservationWriterId: 1 },
          },
        );
        continue;
      }
    }
    const turns = await Turn()
      .find({
        $or: [
          {
            status: 'queued',
            $or: [
              { deliveryState: { $in: ['pending', 'publishing'] } },
              { deliveryState: { $exists: false }, scheduledAt: { $exists: false } },
            ],
          },
          { status: { $in: ['cancelled', 'dead'] }, deliveryState: 'publishing' },
          {
            status: { $in: ['cancelled', 'dead'] },
            deliveryKey: { $exists: true },
            deliveryState: { $exists: false },
          },
        ],
      })
      .sort({ availableAt: 1, sequence: 1, _id: 1 })
      .limit(limit)
      .lean<IAgentQueuedTurn[]>();
    return turns.map(toRecord);
  }

  async function claimQueuedTurnsForAdmissionReconciliation(
    input: ClaimAgentQueuedTurnReconciliationInput,
    activity?: { found: boolean },
  ): Promise<AgentQueuedTurnRecord[]> {
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 1000) {
      throw new TypeError('Agent queued turn reconciliation limit must be between 1 and 1000');
    }
    const claimId = requireBoundedString(input.claimId, 128);
    const claimBy = requireBoundedString(input.claimBy, 256);
    if (
      !Number.isFinite(input.now.getTime()) ||
      !Number.isFinite(input.leaseUntil.getTime()) ||
      input.leaseUntil <= input.now
    ) {
      throw new TypeError('Agent queued turn reconciliation lease is invalid');
    }
    const eligible: QueryFilter<IAgentQueuedTurnDocument> = {
      admissionId: { $exists: true },
      admissionStartedAt: { $exists: true },
      deliveryKey: { $exists: true },
      $and: [
        {
          $or: [
            {
              status: 'dead',
              'terminalReceipt.outcome': 'dead',
              'terminalReceipt.failure.code': 'ADMISSION_INDETERMINATE',
            },
            {
              status: 'claimed',
              'terminalReceipt.outcome': 'dead',
              'terminalReceipt.failure.code': 'ADMISSION_INDETERMINATE',
            },
            { status: 'claimed', claimUntil: { $lte: input.now } },
          ],
        },
        {
          $or: [
            { reconciliationAvailableAt: { $lte: input.now } },
            { reconciliationAvailableAt: { $exists: false } },
          ],
        },
        {
          $or: [
            { reconciliationClaimUntil: { $lte: input.now } },
            { reconciliationClaimUntil: { $exists: false } },
          ],
        },
      ],
    };
    const candidates = await Turn()
      .find({
        ...eligible,
      })
      .sort({ reconciliationAvailableAt: 1, admissionStartedAt: 1, _id: 1 })
      .limit(limit)
      .select('_id')
      .lean<IAgentQueuedTurn[]>();
    if (candidates.length === 0) {
      return [];
    }
    if (activity != null) activity.found = true;
    await Turn().updateMany(
      {
        ...eligible,
        _id: { $in: candidates.flatMap((turn) => (turn._id == null ? [] : [turn._id])) },
      },
      {
        $set: {
          reconciliationClaimId: claimId,
          reconciliationClaimBy: claimBy,
          reconciliationClaimUntil: input.leaseUntil,
        },
        $inc: { reconciliationAttempts: 1 },
      },
    );
    const turns = await Turn()
      .find({ reconciliationClaimId: claimId, reconciliationClaimBy: claimBy })
      .sort({ reconciliationAvailableAt: 1, admissionStartedAt: 1, _id: 1 })
      .lean<IAgentQueuedTurn[]>();
    return turns.map(toRecord);
  }

  async function deferAgentQueuedTurnAdmissionReconciliation(
    input: AgentQueuedTurnConversationScope & {
      queuedTurnId: string;
      deliveryKey: string;
      claimId: string;
      claimBy: string;
      availableAt: Date;
    },
  ): Promise<boolean> {
    if (!Number.isFinite(input.availableAt.getTime())) {
      throw new TypeError('Agent queued turn reconciliation availability is invalid');
    }
    const result = await Turn().updateOne(
      {
        ...conversationScope(input),
        _id: input.queuedTurnId,
        deliveryKey: requireBoundedString(input.deliveryKey, 128),
        status: { $in: ['claimed', 'dead'] },
        'terminalReceipt.failure.code': 'ADMISSION_INDETERMINATE',
        reconciliationClaimId: requireBoundedString(input.claimId, 128),
        reconciliationClaimBy: requireBoundedString(input.claimBy, 256),
      },
      {
        $set: { reconciliationAvailableAt: input.availableAt },
        $unset: {
          reconciliationClaimId: 1,
          reconciliationClaimBy: 1,
          reconciliationClaimUntil: 1,
        },
      },
    );
    return result.modifiedCount === 1;
  }

  async function expireAgentQueuedTurnAdmission(
    input: AgentQueuedTurnConversationScope & {
      queuedTurnId: string;
      deliveryKey: string;
      claimId: string;
      claimBy: string;
      startedBefore: Date;
      settledAt: Date;
    },
  ): Promise<boolean> {
    if (
      !Number.isFinite(input.startedBefore.getTime()) ||
      !Number.isFinite(input.settledAt.getTime())
    ) {
      throw new TypeError('Agent queued turn admission expiry is invalid');
    }
    const result = await Turn().updateOne(
      {
        ...conversationScope(input),
        _id: input.queuedTurnId,
        deliveryKey: requireBoundedString(input.deliveryKey, 128),
        status: { $in: ['claimed', 'dead'] },
        'terminalReceipt.failure.code': 'ADMISSION_INDETERMINATE',
        admissionStartedAt: { $lte: input.startedBefore },
        reconciliationClaimId: requireBoundedString(input.claimId, 128),
        reconciliationClaimBy: requireBoundedString(input.claimBy, 256),
      },
      {
        $set: {
          status: 'dead',
          terminalReceipt: {
            outcome: 'dead',
            settledAt: input.settledAt,
            failure: {
              code: 'ADMISSION_UNCONFIRMED',
              message: 'The queued turn could not be confirmed as delivered',
            },
          },
        },
        $unset: {
          activeSlot: 1,
          admissionSlot: 1,
          claimId: 1,
          claimBy: 1,
          claimUntil: 1,
          admissionId: 1,
          admissionStartedAt: 1,
          admissionEffectivePredecessorCreatedAt: 1,
          admissionLineagePredecessorId: 1,
          admissionProtocolVersion: 1,
          reconciliationAvailableAt: 1,
          reconciliationClaimId: 1,
          reconciliationClaimBy: 1,
          reconciliationAttempts: 1,
        },
      },
    );
    return result.modifiedCount === 1;
  }

  async function reserveAgentQueuedTurnDelivery(
    input: AgentQueuedTurnConversationScope & {
      queuedTurnId: string;
      deliveryKey: string;
    },
  ): Promise<ReserveAgentQueuedTurnDeliveryResult> {
    const scope = conversationScope(input);
    const deliveryKey = requireBoundedString(input.deliveryKey, 128);
    const turn = await Turn()
      .findOneAndUpdate(
        {
          ...scope,
          _id: input.queuedTurnId,
          status: { $in: ['queued', 'claimed'] },
          $or: [{ deliveryState: 'pending' }, { deliveryState: { $exists: false } }],
          deliveryKey: { $exists: false },
        },
        { $set: { deliveryKey, deliveryState: 'publishing' } },
        { returnDocument: 'after' },
      )
      .lean<IAgentQueuedTurn>();
    if (turn != null) {
      return { outcome: 'reserved', turn: toRecord(turn) };
    }
    const current = await Turn()
      .findOne({ ...scope, _id: input.queuedTurnId })
      .lean<IAgentQueuedTurn>();
    if (
      current?.deliveryKey === deliveryKey &&
      (current.deliveryState == null ||
        current.deliveryState === 'publishing' ||
        current.deliveryState === 'published')
    ) {
      return { outcome: 'already_reserved', turn: toRecord(current) };
    }
    return { outcome: 'conflict', turn: current == null ? null : toRecord(current) };
  }

  async function markQueuedTurnScheduled(
    input: AgentQueuedTurnConversationScope & {
      queuedTurnId: string;
      deliveryKey: string;
      scheduledAt?: Date;
    },
  ): Promise<ScheduleAgentQueuedTurnResult> {
    const deliveryKey = requireBoundedString(input.deliveryKey, 128);
    const scope = { ...conversationScope(input), _id: input.queuedTurnId };
    const turn = await Turn()
      .findOneAndUpdate(
        {
          ...scope,
          deliveryKey,
          $or: [{ deliveryState: 'publishing' }, { deliveryState: { $exists: false } }],
          scheduledAt: { $exists: false },
        },
        {
          $set: {
            scheduledAt: input.scheduledAt ?? new Date(),
            deliveryState: 'published',
          },
        },
        { returnDocument: 'after' },
      )
      .lean<IAgentQueuedTurn>();
    if (turn != null) {
      return { outcome: 'scheduled', turn: toRecord(turn) };
    }
    let current = await Turn().findOne(scope).lean<IAgentQueuedTurn>();
    // Older cancellations could restore 'publishing' over a committed receipt.
    // Legacy receipts can also carry a date without an explicit state.
    // Keep its original date and never undo a concurrent retirement.
    if (
      current?.status === 'cancelled' &&
      current.deliveryKey === deliveryKey &&
      (current.deliveryState === 'publishing' || current.deliveryState == null) &&
      current.scheduledAt != null
    ) {
      await Turn().updateOne(
        {
          ...scope,
          status: 'cancelled',
          deliveryKey,
          deliveryState: current.deliveryState ?? null,
          scheduledAt: current.scheduledAt,
        },
        { $set: { deliveryState: 'published' } },
      );
      current = await Turn().findOne(scope).lean<IAgentQueuedTurn>();
    }
    if (
      current?.scheduledAt != null &&
      current.deliveryKey === deliveryKey &&
      current.deliveryState === 'published'
    ) {
      return { outcome: 'already_scheduled', turn: toRecord(current) };
    }
    return {
      outcome: 'conflict',
      turn: current == null ? null : toRecord(current),
    };
  }

  async function confirmAgentQueuedTurnSourceHandoff(
    input: AgentQueuedTurnConversationScope & { queuedTurnId: string; at?: Date },
  ): Promise<boolean> {
    const scope = { ...conversationScope(input), _id: input.queuedTurnId };
    const confirmed = await Turn().updateOne(
      {
        ...scope,
        status: { $in: ['queued', 'claimed'] },
        steerSource: { $exists: true },
        'steerSource.handoffAt': { $exists: false },
      },
      { $set: { 'steerSource.handoffAt': input.at ?? new Date() } },
    );
    if (confirmed.modifiedCount === 1) {
      return true;
    }
    const current = await Turn()
      .findOne(scope)
      .select({ steerSource: 1 })
      .lean<Pick<IAgentQueuedTurn, 'steerSource'>>();
    return current?.steerSource?.handoffAt != null;
  }

  /** Settles what was queued before the stop that `turn` was sent after, once that stop is
   * known to have ended the run: from the run itself, or from a turn the stop already holds.
   * Those turns wait for their sender, so they neither keep back a turn sent after the stop
   * nor run on their own behind it. A stop that failed settles nothing. */
  async function holdTurnsBeforeStop(
    laneScope: QueryFilter<IAgentQueuedTurnDocument>,
    turn: IAgentQueuedTurn,
    settledAt: Date,
    abortedRunCreatedAt: number | undefined,
  ): Promise<void> {
    const runCreatedAt = turn.expectedPredecessorCreatedAt;
    if (runCreatedAt == null) {
      return;
    }
    const isStopped =
      (abortedRunCreatedAt != null && abortedRunCreatedAt >= runCreatedAt) ||
      (await Turn().exists({ ...laneScope, ...heldByStopOf(runCreatedAt, turn.sequence) })) != null;
    if (!isStopped) {
      return;
    }
    await Turn().updateMany(
      {
        ...laneScope,
        status: 'queued',
        sequence: { $lt: turn.sequence },
        afterStop: { $ne: true },
        priority: { $ne: true },
      },
      {
        $set: {
          status: 'dead',
          terminalReceipt: {
            outcome: 'dead',
            settledAt,
            failure: {
              code: HELD_BY_STOP['terminalReceipt.failure.code'],
              message: 'The preceding generation was aborted. Review this turn before sending it.',
            },
          },
        },
        $unset: { activeSlot: 1 },
      },
    );
  }

  async function claimNextAgentQueuedTurn(
    input: AgentQueuedTurnConversationScope & {
      queuedTurnId: string;
      claimId: string;
      claimBy: string;
      now: Date;
      leaseUntil: Date;
      /** The conversation's latest run, when it was stopped. */
      abortedRunCreatedAt?: number;
    },
  ): Promise<ClaimAgentQueuedTurnResult> {
    const claimId = requireBoundedString(input.claimId, 128);
    const claimBy = requireBoundedString(input.claimBy, 256);
    if (input.leaseUntil.getTime() <= input.now.getTime()) {
      throw new TypeError('Agent queued turn lease must end after claim time');
    }
    const scope = conversationScope(input);
    let expected = await Turn()
      .findOne({ ...scope, _id: input.queuedTurnId })
      .lean<IAgentQueuedTurn>();
    if (expected?.status === 'claimed' && isExpiredSteerClaim(expected, input.now)) {
      await recoverExpiredSteerClaims(scope, input.now);
      expected = await Turn()
        .findOne({ ...scope, _id: input.queuedTurnId })
        .lean<IAgentQueuedTurn>();
    }
    if (
      expected == null ||
      expected.laneId == null ||
      (expected.status !== 'queued' && expected.status !== 'claimed')
    ) {
      return { outcome: 'missing', claim: null };
    }
    const laneScope = { ...scope, laneId: expected.laneId };
    const laneExists = await Sequence().exists({
      _id: laneKey(input),
      ...scope,
      laneId: expected.laneId,
      retiredAt: { $exists: false },
    });
    if (laneExists == null) {
      return { outcome: 'missing', claim: null };
    }
    const competingFilter: QueryFilter<IAgentQueuedTurnDocument> = {
      ...laneScope,
      _id: { $ne: input.queuedTurnId },
      $or: [
        { admissionSlot: true },
        // Pre-slot replicas and rows still expose their admission owner through
        // the claimed status. Keep that legacy shell inside the same boundary.
        { status: 'claimed' },
        {
          status: 'dead',
          'terminalReceipt.outcome': 'dead',
          'terminalReceipt.failure.code': 'ADMISSION_INDETERMINATE',
        },
      ],
    };
    const competingReservation = await Turn()
      .findOne(competingFilter)
      .select({ claimBy: 1, claimUntil: 1 })
      .lean<Pick<IAgentQueuedTurn, 'claimBy' | 'claimUntil'>>();
    if (competingReservation != null) {
      if (!isExpiredSteerClaim(competingReservation, input.now)) {
        return { outcome: 'blocked', claim: null };
      }
      await recoverExpiredSteerClaims(scope, input.now);
      if ((await Turn().exists(competingFilter)) != null) {
        return { outcome: 'blocked', claim: null };
      }
    }
    if (
      expected.status === 'claimed' &&
      expected.claimId === claimId &&
      expected.claimBy === claimBy &&
      expected.claimUntil != null &&
      expected.claimUntil.getTime() > input.now.getTime()
    ) {
      if (expected.admissionSlot !== true) {
        const migrated = await Turn()
          .findOneAndUpdate(
            {
              ...laneScope,
              _id: input.queuedTurnId,
              status: 'claimed',
              claimId,
              claimBy,
              admissionSlot: { $exists: false },
            },
            { $set: { admissionSlot: true } },
            { returnDocument: 'after' },
          )
          .lean<IAgentQueuedTurn>()
          .catch((error: unknown) => {
            if ((error as DuplicateKeyError).code === DUPLICATE_KEY) {
              return null;
            }
            throw error;
          });
        const migratedClaim = requireClaim(migrated);
        return migratedClaim == null
          ? { outcome: 'blocked', claim: null }
          : { outcome: 'replayed', claim: migratedClaim };
      }
      const replayedClaim = requireClaim(expected);
      if (replayedClaim != null) {
        return { outcome: 'replayed', claim: replayedClaim };
      }
    }

    const unfinishedReservation = await Turn().exists({ ...laneScope, status: 'reserving' });
    if (unfinishedReservation != null) {
      return { outcome: 'blocked', claim: null };
    }
    const afterStop = expected.afterStop === true;
    if (afterStop && expected.status === 'queued') {
      await holdTurnsBeforeStop(laneScope, expected, input.now, input.abortedRunCreatedAt);
    }
    const head =
      expected.status === 'claimed'
        ? expected
        : await Turn()
            .findOne({
              ...laneScope,
              /** A claimed turn is still the head: it can fail between this read and the claim. */
              status: { $in: ['queued', 'claimed', 'dead'] },
              ...(afterStop && { $nor: [HELD_BY_STOP] }),
            })
            .sort({ priority: -1, sequence: 1 })
            .lean<IAgentQueuedTurn>();
    if (
      head == null ||
      head._id?.toString() !== input.queuedTurnId ||
      head.availableAt.getTime() > input.now.getTime() ||
      (head.status === 'claimed' &&
        head.claimUntil != null &&
        head.claimUntil.getTime() > input.now.getTime())
    ) {
      return { outcome: 'blocked', claim: null };
    }

    const turn = await Turn()
      .findOneAndUpdate(
        {
          ...laneScope,
          _id: input.queuedTurnId,
          availableAt: { $lte: input.now },
          $or: [
            { status: 'queued', admissionSlot: { $exists: false } },
            {
              status: 'claimed',
              claimBy: { $ne: STEER_ENQUEUING_BY },
              claimUntil: { $lte: input.now },
              admissionStartedAt: { $exists: false },
            },
          ],
        },
        {
          $set: {
            status: 'claimed',
            admissionSlot: true,
            claimId,
            claimBy,
            claimUntil: input.leaseUntil,
          },
          $inc: { attempts: 1 },
          $unset: { terminalReceipt: 1 },
        },
        { returnDocument: 'after', sort: { priority: -1, sequence: 1 } },
      )
      .lean<IAgentQueuedTurn>()
      .catch((error: unknown) => {
        if ((error as DuplicateKeyError).code === DUPLICATE_KEY) {
          return null;
        }
        throw error;
      });
    const acquired = requireClaim(turn);
    if (acquired != null) {
      return { outcome: 'acquired', claim: acquired };
    }
    const racedReplay = await Turn()
      .findOne({
        ...laneScope,
        _id: input.queuedTurnId,
        status: 'claimed',
        admissionSlot: true,
        claimId,
        claimBy,
        claimUntil: { $gt: input.now },
      })
      .lean<IAgentQueuedTurn>();
    const racedClaim = requireClaim(racedReplay);
    return racedClaim == null
      ? { outcome: 'blocked', claim: null }
      : { outcome: 'replayed', claim: racedClaim };
  }

  function isExpiredSteerClaim(
    turn: Pick<IAgentQueuedTurn, 'claimBy' | 'claimUntil'>,
    now: Date,
  ): boolean {
    return (
      (turn.claimBy === STEER_CLAIM_BY || turn.claimBy === STEER_ENQUEUING_BY) &&
      turn.claimUntil != null &&
      turn.claimUntil.getTime() <= now.getTime()
    );
  }

  async function recoverExpiredSteerClaims(
    scope: ReturnType<typeof conversationScope>,
    now: Date,
  ): Promise<void> {
    await Promise.all([
      Turn().updateMany(
        { ...scope, status: 'claimed', claimBy: STEER_CLAIM_BY, claimUntil: { $lte: now } },
        {
          $set: { status: 'queued' },
          $unset: { admissionSlot: 1, claimId: 1, claimBy: 1, claimUntil: 1 },
        },
      ),
      Turn().updateMany(
        { ...scope, status: 'dead', claimBy: STEER_CLAIM_BY, claimUntil: { $lte: now } },
        { $unset: { claimId: 1, claimBy: 1, claimUntil: 1 } },
      ),
      Turn().updateMany(
        {
          ...scope,
          status: { $in: ['claimed', 'dead'] },
          claimBy: STEER_ENQUEUING_BY,
          claimUntil: { $lte: now },
        },
        {
          $set: {
            status: 'dead',
            terminalReceipt: { outcome: 'dead', settledAt: now, failure: STEER_UNCERTAIN_FAILURE },
          },
          $unset: { activeSlot: 1, admissionSlot: 1, claimId: 1, claimBy: 1, claimUntil: 1 },
        },
      ),
    ]);
  }

  async function confirmAgentQueuedTurnSteerLease(
    input: AgentQueuedTurnClaimFenceRef & { now?: Date; leaseUntil: Date },
  ): Promise<boolean> {
    if (!mongoose.Types.ObjectId.isValid(input.queuedTurnId)) return false;
    if (!mongoose.Types.ObjectId.isValid(input.user)) return false;
    const scope = conversationScope({ ...input, user: new mongoose.Types.ObjectId(input.user) });
    const res = await Turn().updateOne(
      {
        ...scope,
        _id: input.queuedTurnId,
        status: { $in: ['claimed', 'dead'] },
        claimId: requireBoundedString(input.claimId, 128),
        claimBy: requireBoundedString(input.claimBy, 256),
        claimUntil: { $gt: input.now ?? new Date() },
      },
      { $set: { claimBy: STEER_ENQUEUING_BY, claimUntil: input.leaseUntil } },
    );
    return res.modifiedCount === 1;
  }

  async function claimAgentQueuedTurnForSteer(
    input: AgentQueuedTurnClaimFenceRef & { leaseUntil: Date },
  ): ReturnType<AgentQueuedTurnMethods['claimAgentQueuedTurnForSteer']> {
    if (!mongoose.Types.ObjectId.isValid(input.queuedTurnId)) return { outcome: 'invalid' };
    if (!mongoose.Types.ObjectId.isValid(input.user)) return { outcome: 'not_found' };
    const scope = conversationScope({ ...input, user: new mongoose.Types.ObjectId(input.user) });
    const lease = {
      claimId: requireBoundedString(input.claimId, 128),
      claimBy: requireBoundedString(input.claimBy, 256),
      claimUntil: input.leaseUntil,
    };
    const queued = await Turn()
      .findOneAndUpdate(
        {
          ...scope,
          _id: input.queuedTurnId,
          status: 'queued',
          admissionSlot: { $exists: false },
          admissionStartedAt: { $exists: false },
        },
        { $set: { status: 'claimed', admissionSlot: true, ...lease } },
        { returnDocument: 'before' },
      )
      .lean<IAgentQueuedTurn>()
      .catch((e: unknown) =>
        (e as DuplicateKeyError).code === DUPLICATE_KEY ? null : Promise.reject(e),
      );
    if (queued != null) {
      return { outcome: 'claimed', availableAt: queued.availableAt };
    }
    const now = new Date();
    const dead = await Turn()
      .findOneAndUpdate(
        {
          ...scope,
          _id: input.queuedTurnId,
          status: 'dead',
          claimBy: { $ne: STEER_ENQUEUING_BY },
          admissionStartedAt: { $exists: false },
          'terminalReceipt.failure': { $exists: true },
          'terminalReceipt.failure.code': { $ne: 'ADMISSION_INDETERMINATE' },
          $or: [{ claimUntil: { $exists: false } }, { claimUntil: { $lte: now } }],
        },
        { $set: lease },
        { returnDocument: 'before' },
      )
      .lean<IAgentQueuedTurn>();
    if (dead != null && dead.terminalReceipt?.failure != null) {
      return {
        outcome: 'claimed',
        availableAt: dead.availableAt,
        held: { settledAt: dead.terminalReceipt.settledAt, failure: dead.terminalReceipt.failure },
      };
    }
    const cur = await Turn()
      .findOne({ ...scope, _id: input.queuedTurnId })
      .select({
        status: 1,
        claimBy: 1,
        claimUntil: 1,
        admissionStartedAt: 1,
        'terminalReceipt.failure.code': 1,
      })
      .lean<
        Pick<
          IAgentQueuedTurn,
          'status' | 'claimBy' | 'claimUntil' | 'admissionStartedAt' | 'terminalReceipt'
        >
      >();
    if (!cur) return { outcome: 'not_found' };
    const checkNow = new Date();
    if (isExpiredSteerClaim(cur, checkNow)) {
      await recoverExpiredSteerClaims(scope, checkNow);
      return { outcome: 'blocked' };
    }
    if (cur.status === 'queued') return { outcome: 'blocked' };
    if (
      cur.status === 'dead' &&
      cur.admissionStartedAt == null &&
      cur.terminalReceipt?.failure?.code !== 'ADMISSION_INDETERMINATE'
    ) {
      return cur.claimUntil != null && cur.claimUntil.getTime() > checkNow.getTime()
        ? { outcome: 'already_handled' }
        : { outcome: 'blocked' };
    }
    return ['claimed', 'cancelled', 'admitted'].includes(cur.status)
      ? { outcome: 'already_handled' }
      : { outcome: 'not_steerable' };
  }

  /**
   * True while a claim is admitting a queued turn under an unexpired lease, or
   * while the lane head is a due `queued` row that `claimNextAgentQueuedTurn`
   * could acquire. Rows that need recovery or a user decision (a reservation,
   * an expired claim, an indeterminate admission, a dead row ahead of the
   * head) block that head and answer false, so callers never wait on them.
   * Turns a stop holds block the ones queued before it, not one sent after it.
   * Such a turn counts from behind the blocked head only once that stop holds
   * a turn: until then nothing shows that its claim would go past the head.
   *
   * The reads are ordered so that no blocker is older than the turn it blocks.
   * The active lane is read first, in one query over the capacity index. Its
   * key (`activeSlot`) is held unchanged from reservation until a terminal
   * state, so a row moving between `queued` and `claimed` in either direction
   * is read exactly once, in one state or the other. Blockers are read only
   * after that, and only for a due head. A blocker that has already cleared (a
   * dismissed dead row, a finished reservation, a renewed claim) is therefore
   * never what answers false, and a lane with no due head costs one read.
   *
   * The answer holds for the instant of the last read. A turn that becomes
   * admissible afterwards arrives after the caller and is ordered by the
   * generation predecessor fence, as any later send is.
   */
  async function hasPendingAgentQueuedTurn(
    input: AgentQueuedTurnPrecedenceInput,
  ): Promise<boolean> {
    if (!(input.now instanceof Date) || !Number.isFinite(input.now.getTime())) {
      throw new TypeError('Agent queued turn precedence requires a valid time');
    }
    if (!mongoose.Types.ObjectId.isValid(input.userId)) {
      return false;
    }
    const scope = conversationScope({
      user: new mongoose.Types.ObjectId(input.userId),
      ...(input.tenantId != null && { tenantId: input.tenantId }),
      conversationId: input.conversationId,
    });
    type LaneRow = Pick<
      IAgentQueuedTurn,
      | 'status'
      | 'priority'
      | 'sequence'
      | 'availableAt'
      | 'claimUntil'
      | 'afterStop'
      | 'expectedPredecessorCreatedAt'
    >;
    const readActiveLane = () =>
      Turn()
        .find({ ...scope, activeSlot: { $exists: true } })
        .select(
          'status priority sequence availableAt claimUntil afterStop expectedPredecessorCreatedAt',
        )
        .lean<LaneRow[]>();
    /** The hint only pins the stable key. When it is refused (the index is
     * not built yet, or an engine rejects the hint), a planner-chosen read
     * is still correct apart from that narrow transition window, and a
     * genuine outage fails this second read too. */
    const active = await readActiveLane()
      .hint(ACTIVE_CAPACITY_INDEX)
      .catch(() => readActiveLane());
    const now = input.now.getTime();
    let head: LaneRow | undefined;
    let afterStop: LaneRow | undefined;
    for (const row of active) {
      if (row.status === 'claimed' && row.claimUntil != null && row.claimUntil.getTime() > now) {
        return true;
      }
      if (row.status !== 'queued') {
        continue;
      }
      if (head == null || precedes(row, head)) {
        head = row;
      }
      if (row.afterStop === true && (afterStop == null || precedes(row, afterStop))) {
        afterStop = row;
      }
    }
    if (head == null || head.availableAt.getTime() > now) {
      return false;
    }
    const isBlocked = async (row: LaneRow): Promise<boolean> => {
      const earlier = { sequence: { $lt: row.sequence ?? Number.MAX_SAFE_INTEGER } };
      const blocker = await Turn().exists({
        ...scope,
        ...(row.afterStop === true && { $nor: [HELD_BY_STOP] }),
        $or: [
          { status: 'reserving' },
          { status: 'claimed', claimUntil: { $not: { $gt: input.now } } },
          { status: 'dead', 'terminalReceipt.failure.code': 'ADMISSION_INDETERMINATE' },
          {
            status: 'dead',
            ...(row.priority === true
              ? { priority: true, ...earlier }
              : { $or: [{ priority: true }, earlier] }),
          },
        ],
      });
      return blocker != null;
    };
    if (!(await isBlocked(head))) {
      return true;
    }
    return (
      afterStop?.expectedPredecessorCreatedAt != null &&
      afterStop !== head &&
      head.priority !== true &&
      afterStop.availableAt.getTime() <= now &&
      (await Turn().exists({
        ...scope,
        ...heldByStopOf(afterStop.expectedPredecessorCreatedAt, afterStop.sequence),
      })) != null &&
      !(await isBlocked(afterStop))
    );
  }

  async function releaseAgentQueuedTurn(
    input: AgentQueuedTurnClaimFenceRef &
      (
        | { disposition: 'retry'; availableAt: Date; waiting?: true }
        | {
            disposition: 'dead';
            settledAt: Date;
            failure: AgentQueuedTurnFailure;
          }
      ),
  ): Promise<ReleaseAgentQueuedTurnResult> {
    if (!mongoose.Types.ObjectId.isValid(input.user)) return { outcome: 'conflict', turn: null };
    const scope = conversationScope({ ...input, user: new mongoose.Types.ObjectId(input.user) });
    const fence = {
      ...scope,
      _id: input.queuedTurnId,
      status:
        input.disposition === 'dead'
          ? ({ $in: ['claimed', 'dead'] } as const)
          : ('claimed' as const),
      claimId: requireBoundedString(input.claimId, 128),
      claimBy: requireBoundedString(input.claimBy, 256),
    };
    const update =
      input.disposition === 'retry'
        ? {
            $set: {
              status: 'queued',
              availableAt: input.availableAt,
              ...(input.waiting && { waiting: true }),
            },
            $unset: {
              ...(!input.waiting && { waiting: 1 }),
              claimId: 1,
              claimBy: 1,
              claimUntil: 1,
              admissionSlot: 1,
              admissionId: 1,
              admissionStartedAt: 1,
              admissionEffectivePredecessorCreatedAt: 1,
              admissionLineagePredecessorId: 1,
              admissionProtocolVersion: 1,
              terminalReceipt: 1,
            },
          }
        : {
            $set: {
              status: 'dead',
              terminalReceipt: {
                outcome: 'dead',
                settledAt: input.settledAt,
                failure: {
                  code: requireBoundedString(input.failure.code, 128),
                  message: requireBoundedString(input.failure.message, 2048),
                },
              },
            },
            $unset: {
              activeSlot: 1,
              admissionSlot: 1,
              claimId: 1,
              claimBy: 1,
              claimUntil: 1,
              admissionId: 1,
              admissionStartedAt: 1,
              admissionEffectivePredecessorCreatedAt: 1,
              admissionLineagePredecessorId: 1,
              admissionProtocolVersion: 1,
            },
          };
    const turn = await Turn()
      .findOneAndUpdate(fence, update, { returnDocument: 'after' })
      .lean<IAgentQueuedTurn>();
    if (turn != null) {
      return {
        outcome: input.disposition === 'retry' ? 'released' : 'dead',
        turn: toRecord(turn),
      };
    }
    const current = await Turn()
      .findOne({ ...scope, _id: input.queuedTurnId })
      .lean<IAgentQueuedTurn>();
    return {
      outcome: 'conflict',
      turn: current == null ? null : toRecord(current),
    };
  }

  async function beginAgentQueuedTurnAdmission(
    input: AgentQueuedTurnClaimFence & {
      admissionId: string;
      startedAt: Date;
      admissionProtocolVersion?: 2;
      settledGenerationCreatedAt?: number;
    },
  ): Promise<BeginAgentQueuedTurnAdmissionResult> {
    const admissionId = requireBoundedString(input.admissionId, 128);
    const settledGenerationCreatedAt = normalizePredecessor(input.settledGenerationCreatedAt);
    if (!Number.isFinite(input.startedAt.getTime())) {
      throw new TypeError('Agent queued turn admission start is invalid');
    }
    const retireObsoleteClaim = async (): Promise<AgentQueuedTurnRecord | null> => {
      const retired = await Turn()
        .findOneAndUpdate(
          {
            ...conversationScope(input),
            _id: input.queuedTurnId,
            status: 'claimed',
            claimId: requireBoundedString(input.claimId, 128),
            claimBy: requireBoundedString(input.claimBy, 256),
            admissionStartedAt: { $exists: false },
          },
          {
            $set: {
              status: 'cancelled',
              terminalReceipt: {
                outcome: 'cancelled',
                settledAt: input.startedAt,
                failure: {
                  code: 'LANE_RETIRED',
                  message: 'The queued turn belongs to a retired conversation lane',
                },
              },
            },
            $unset: {
              activeSlot: 1,
              admissionSlot: 1,
              claimId: 1,
              claimBy: 1,
              claimUntil: 1,
            },
          },
          { returnDocument: 'after' },
        )
        .lean<IAgentQueuedTurn>();
      return retired == null ? null : toRecord(retired);
    };
    return serializeLocalLane(input, async () => {
      let writer: AgentQueuedTurnLaneWriter;
      try {
        writer = await acquireLaneWriter(input, false);
      } catch (error) {
        if (
          error instanceof AgentQueuedTurnLaneRetiredError ||
          error instanceof AgentQueuedTurnLaneMissingError
        ) {
          const retired = await retireObsoleteClaim();
          if (retired != null) {
            return { outcome: 'retired', turn: retired };
          }
          const current = await Turn()
            .findOne({ ...conversationScope(input), _id: input.queuedTurnId })
            .lean<IAgentQueuedTurn>();
          return {
            outcome: 'conflict',
            turn: current == null ? null : toRecord(current),
          };
        }
        throw error;
      }
      try {
        const current = await Turn()
          .findOne({ ...conversationScope(input), _id: input.queuedTurnId })
          .lean<IAgentQueuedTurn>();
        if (
          current?.status === 'claimed' &&
          current.claimId === input.claimId &&
          current.claimBy === input.claimBy &&
          current.admissionSlot === true &&
          current.deliveryKey === admissionId &&
          current.deliveryState === 'published' &&
          current.laneId === writer.laneId &&
          current.admissionId === admissionId &&
          current.admissionStartedAt != null
        ) {
          return { outcome: 'already_started', turn: toRecord(current) };
        }
        if (
          current?.status === 'claimed' &&
          current.claimId === input.claimId &&
          current.claimBy === input.claimBy &&
          current.admissionStartedAt == null &&
          current.laneId !== writer.laneId
        ) {
          const retired = await retireObsoleteClaim();
          if (retired != null) {
            return { outcome: 'retired', turn: retired };
          }
        }
        if (
          current?.status !== 'claimed' ||
          current.claimId !== input.claimId ||
          current.claimBy !== input.claimBy ||
          current.admissionSlot !== true ||
          current.deliveryKey !== admissionId ||
          current.deliveryState !== 'published' ||
          current.laneId !== writer.laneId ||
          current.admissionId != null ||
          current.sequence == null
        ) {
          return {
            outcome: 'conflict',
            turn: current == null ? null : toRecord(current),
          };
        }

        const rootPredecessorCreatedAt = normalizePredecessor(current.expectedPredecessorCreatedAt);
        const resolvedPredecessor =
          current.sessionTarget != null
            ? {
                effectivePredecessorCreatedAt: rootPredecessorCreatedAt,
                lineagePredecessorId: getRootLineagePredecessorId(current.parentMessageId),
              }
            : await getEffectiveAgentQueuedTurnPredecessor({
                user: current.user,
                ...(current.tenantId != null && { tenantId: current.tenantId }),
                conversationId: current.conversationId,
                sequence: current.sequence,
                rootParentMessageId: current.parentMessageId,
                ...(rootPredecessorCreatedAt != null && {
                  expectedPredecessorCreatedAt: rootPredecessorCreatedAt,
                }),
                allowLegacyPredecessorInference: true,
              });
        if (resolvedPredecessor === null) {
          const dead = await Turn()
            .findOneAndUpdate(
              {
                ...conversationScope(input),
                _id: input.queuedTurnId,
                status: 'claimed',
                claimId: requireBoundedString(input.claimId, 128),
                claimBy: requireBoundedString(input.claimBy, 256),
                admissionSlot: true,
                deliveryKey: admissionId,
                deliveryState: 'published',
                laneId: writer.laneId,
                admissionId: { $exists: false },
              },
              {
                $set: {
                  status: 'dead',
                  terminalReceipt: {
                    outcome: 'dead',
                    settledAt: input.startedAt,
                    failure: {
                      code: 'QUEUED_TURN_ADMISSION_ORDER_UNAVAILABLE',
                      message:
                        'The queued turn admission order could not be reconstructed safely. Review this turn before sending it.',
                    },
                  },
                },
                $unset: {
                  activeSlot: 1,
                  admissionSlot: 1,
                  claimId: 1,
                  claimBy: 1,
                  claimUntil: 1,
                },
              },
              { returnDocument: 'after' },
            )
            .lean<IAgentQueuedTurn>();
          if (dead != null) {
            return { outcome: 'order_unavailable', turn: toRecord(dead) };
          }
          const conflicted = await Turn()
            .findOne({ ...conversationScope(input), _id: input.queuedTurnId })
            .lean<IAgentQueuedTurn>();
          return {
            outcome: 'conflict',
            turn: conflicted == null ? null : toRecord(conflicted),
          };
        }
        /** The lineage knows only queued turns. A message sent outside the queue is newer than
         * all of them, and a fence on an older generation would refuse this turn for good. */
        const effectivePredecessorCreatedAt =
          current.sessionTarget == null && resolvedPredecessor.effectivePredecessorCreatedAt != null
            ? (settledGenerationCreatedAt ?? resolvedPredecessor.effectivePredecessorCreatedAt)
            : resolvedPredecessor.effectivePredecessorCreatedAt;
        const turn = await Turn()
          .findOneAndUpdate(
            {
              ...conversationScope(input),
              _id: input.queuedTurnId,
              status: 'claimed',
              claimId: requireBoundedString(input.claimId, 128),
              claimBy: requireBoundedString(input.claimBy, 256),
              admissionSlot: true,
              deliveryKey: admissionId,
              deliveryState: 'published',
              laneId: writer.laneId,
              admissionId: { $exists: false },
            },
            {
              $set: {
                admissionId,
                admissionStartedAt: input.startedAt,
                ...(effectivePredecessorCreatedAt != null && {
                  admissionEffectivePredecessorCreatedAt: effectivePredecessorCreatedAt,
                }),
                admissionLineagePredecessorId: resolvedPredecessor.lineagePredecessorId,
                ...(input.admissionProtocolVersion != null && {
                  admissionProtocolVersion: input.admissionProtocolVersion,
                }),
              },
            },
            { returnDocument: 'after' },
          )
          .lean<IAgentQueuedTurn>();
        if (turn != null) {
          return { outcome: 'started', turn: toRecord(turn) };
        }
        const raced = await Turn()
          .findOne({ ...conversationScope(input), _id: input.queuedTurnId })
          .lean<IAgentQueuedTurn>();
        if (
          raced?.status === 'claimed' &&
          raced.claimId === input.claimId &&
          raced.claimBy === input.claimBy &&
          raced.admissionSlot === true &&
          raced.deliveryKey === admissionId &&
          raced.deliveryState === 'published' &&
          raced.laneId === writer.laneId &&
          raced.admissionId === admissionId &&
          raced.admissionStartedAt != null &&
          raced.admissionEffectivePredecessorCreatedAt === effectivePredecessorCreatedAt &&
          raced.admissionLineagePredecessorId === resolvedPredecessor.lineagePredecessorId
        ) {
          return { outcome: 'already_started', turn: toRecord(raced) };
        }
        return {
          outcome: 'conflict',
          turn: raced == null ? null : toRecord(raced),
        };
      } finally {
        await releaseLaneWriter(input, writer.writerId);
      }
    });
  }

  async function markAgentQueuedTurnAdmitted(
    input: AgentQueuedTurnClaimFence & {
      admissionId: string;
      admissionMode: 'warm' | 'ordinary';
      generationId?: string;
      generationCreatedAt?: number;
      userMessageId?: string;
      responseMessageId?: string;
      effectivePredecessorCreatedAt?: number;
      lineagePredecessorId?: string;
      settledAt: Date;
    },
  ): Promise<AdmitAgentQueuedTurnResult> {
    const admissionId = requireBoundedString(input.admissionId, 128);
    const generationId = normalizeOptionalString(input.generationId, 256);
    const generationCreatedAt = normalizePredecessor(input.generationCreatedAt);
    const effectivePredecessorCreatedAt = normalizePredecessor(input.effectivePredecessorCreatedAt);
    const lineagePredecessorId = normalizeOptionalString(input.lineagePredecessorId, 128);
    const turn = await Turn()
      .findOneAndUpdate(
        {
          ...conversationScope(input),
          _id: input.queuedTurnId,
          deliveryKey: admissionId,
          deliveryState: 'published',
          admissionId,
          admissionStartedAt: { $exists: true },
          ...(effectivePredecessorCreatedAt != null
            ? { admissionEffectivePredecessorCreatedAt: effectivePredecessorCreatedAt }
            : { admissionEffectivePredecessorCreatedAt: { $exists: false } }),
          ...(lineagePredecessorId != null
            ? { admissionLineagePredecessorId: lineagePredecessorId }
            : { admissionLineagePredecessorId: { $exists: false } }),
          $or: [
            {
              status: 'claimed',
              claimId: requireBoundedString(input.claimId, 128),
              claimBy: requireBoundedString(input.claimBy, 256),
            },
            {
              status: 'dead',
              'terminalReceipt.outcome': 'dead',
              'terminalReceipt.failure.code': 'ADMISSION_INDETERMINATE',
            },
            {
              status: 'claimed',
              'terminalReceipt.outcome': 'dead',
              'terminalReceipt.failure.code': 'ADMISSION_INDETERMINATE',
            },
          ],
        },
        {
          $set: {
            status: 'admitted',
            terminalReceipt: {
              outcome: 'admitted',
              settledAt: input.settledAt,
              admissionId,
              admissionMode: input.admissionMode,
              ...(input.userMessageId && { userMessageId: input.userMessageId }),
              ...(input.responseMessageId && { responseMessageId: input.responseMessageId }),
              ...(generationId != null && { generationId }),
              ...(generationCreatedAt != null && { generationCreatedAt }),
              ...(effectivePredecessorCreatedAt != null && { effectivePredecessorCreatedAt }),
              ...(lineagePredecessorId != null && { lineagePredecessorId }),
              ...(effectivePredecessorCreatedAt == null &&
                lineagePredecessorId != null &&
                isRootLineagePredecessorId(lineagePredecessorId) && {
                  rootPredecessor: true,
                }),
            },
          },
          $unset: {
            activeSlot: 1,
            admissionSlot: 1,
            claimId: 1,
            claimBy: 1,
            claimUntil: 1,
            admissionId: 1,
            admissionStartedAt: 1,
            admissionEffectivePredecessorCreatedAt: 1,
            admissionLineagePredecessorId: 1,
            admissionProtocolVersion: 1,
            reconciliationAvailableAt: 1,
            reconciliationClaimId: 1,
            reconciliationClaimBy: 1,
            reconciliationClaimUntil: 1,
          },
        },
        { returnDocument: 'after' },
      )
      .lean<IAgentQueuedTurn>();
    if (turn != null) {
      return { outcome: 'admitted', turn: toRecord(turn) };
    }
    const current = await Turn()
      .findOne({ ...conversationScope(input), _id: input.queuedTurnId })
      .lean<IAgentQueuedTurn>();
    if (
      current?.status === 'admitted' &&
      current.terminalReceipt?.outcome === 'admitted' &&
      current.terminalReceipt.admissionId === admissionId
    ) {
      return { outcome: 'already_admitted', turn: toRecord(current) };
    }
    return {
      outcome: 'conflict',
      turn: current == null ? null : toRecord(current),
    };
  }

  const getQueuedOpenIDSession: AgentQueuedTurnMethods['getQueuedOpenIDSession'] = async (
    input,
  ) => {
    const row = await Turn()
      .findOne({
        ...conversationScope({ ...input, user: new mongoose.Types.ObjectId(input.userId) }),
        _id: input.queuedTurnId,
        status: 'claimed',
        claimId: input.claimId,
        claimBy: input.claimBy,
        admissionSlot: true,
        admissionId: input.admissionId,
        deliveryKey: input.admissionId,
        deliveryState: 'published',
        admissionStartedAt: { $exists: true },
      })
      .select('clientRequestId +openidSession')
      .lean<Pick<IAgentQueuedTurn, 'openidSession' | 'clientRequestId'>>();
    return row?.openidSession
      ? { openidSession: row.openidSession, clientRequestId: row.clientRequestId }
      : null;
  };

  async function hasAgentQueuedTurnAdmissionReceipt(
    input: AgentQueuedTurnConversationScope & {
      queuedTurnId: string;
      admissionId: string;
      generationId: string;
      generationCreatedAt: number;
      effectivePredecessorCreatedAt?: number;
      lineagePredecessorId?: string;
    },
  ): Promise<boolean> {
    const generationCreatedAt = normalizePredecessor(input.generationCreatedAt);
    const effectivePredecessorCreatedAt = normalizePredecessor(input.effectivePredecessorCreatedAt);
    const lineagePredecessorId = normalizeOptionalString(input.lineagePredecessorId, 128);
    if (generationCreatedAt == null) {
      throw new TypeError('Agent queued turn admission generation is invalid');
    }
    return (
      (await Turn().exists({
        ...conversationScope(input),
        _id: input.queuedTurnId,
        status: 'admitted',
        'terminalReceipt.outcome': 'admitted',
        'terminalReceipt.admissionId': requireBoundedString(input.admissionId, 128),
        'terminalReceipt.generationId': requireBoundedString(input.generationId, 256),
        'terminalReceipt.generationCreatedAt': generationCreatedAt,
        ...(effectivePredecessorCreatedAt != null && {
          'terminalReceipt.effectivePredecessorCreatedAt': effectivePredecessorCreatedAt,
        }),
        ...(lineagePredecessorId != null && {
          'terminalReceipt.lineagePredecessorId': lineagePredecessorId,
        }),
      })) != null
    );
  }

  async function deadLetterAgentQueuedTurn(
    input: AgentQueuedTurnConversationScope & {
      queuedTurnId: string;
      deliveryKey: string;
      settledAt: Date;
      failure: AgentQueuedTurnFailure;
      admissionEvidence?: AgentQueuedTurnAdmissionEvidence;
      reconciliationClaimId?: string;
      reconciliationClaimBy?: string;
    },
  ): Promise<DeadLetterAgentQueuedTurnResult> {
    const scope = conversationScope(input);
    const deliveryKey = requireBoundedString(input.deliveryKey, 128);
    if (input.admissionEvidence != null) {
      const generationId = normalizeOptionalString(input.admissionEvidence.generationId, 256);
      const generationCreatedAt = normalizePredecessor(input.admissionEvidence.generationCreatedAt);
      if (generationCreatedAt == null) {
        throw new TypeError('Agent queued turn admission evidence is invalid');
      }
      const admission = await Turn()
        .findOne({
          ...scope,
          _id: input.queuedTurnId,
          deliveryKey,
          admissionId: deliveryKey,
          admissionStartedAt: { $exists: true },
        })
        .select({
          sequence: 1,
          parentMessageId: 1,
          expectedPredecessorCreatedAt: 1,
          admissionEffectivePredecessorCreatedAt: 1,
          admissionLineagePredecessorId: 1,
          admissionProtocolVersion: 1,
        })
        .lean<IAgentQueuedTurn>();
      let effectivePredecessorCreatedAt = normalizePredecessor(
        admission?.admissionEffectivePredecessorCreatedAt,
      );
      let lineagePredecessorId = normalizeOptionalString(
        admission?.admissionLineagePredecessorId,
        128,
      );
      if (admission?.sequence != null) {
        const rootPredecessorCreatedAt = normalizePredecessor(
          admission.expectedPredecessorCreatedAt,
        );
        const resolvedPredecessor = await getEffectiveAgentQueuedTurnPredecessor({
          user: input.user,
          ...(input.tenantId != null && { tenantId: input.tenantId }),
          conversationId: input.conversationId,
          sequence: admission.sequence,
          rootParentMessageId: admission.parentMessageId,
          ...(rootPredecessorCreatedAt != null && {
            expectedPredecessorCreatedAt: rootPredecessorCreatedAt,
          }),
        });
        const lineageConflict =
          resolvedPredecessor === null ||
          (lineagePredecessorId != null &&
            lineagePredecessorId !== resolvedPredecessor.lineagePredecessorId) ||
          (effectivePredecessorCreatedAt != null &&
            effectivePredecessorCreatedAt !== resolvedPredecessor.effectivePredecessorCreatedAt);
        if (lineageConflict) {
          effectivePredecessorCreatedAt = undefined;
          lineagePredecessorId = undefined;
        } else {
          effectivePredecessorCreatedAt = resolvedPredecessor.effectivePredecessorCreatedAt;
          lineagePredecessorId = resolvedPredecessor.lineagePredecessorId;
        }
      }
      /** GenerationJob evidence predates the source-receipt protocol. For v2,
       * only the exact late source callback may prove provider admission. */
      const reconciled =
        admission?.admissionProtocolVersion === 2 || lineagePredecessorId == null
          ? null
          : await Turn()
              .findOneAndUpdate(
                {
                  ...scope,
                  _id: input.queuedTurnId,
                  deliveryKey,
                  admissionId: deliveryKey,
                  admissionStartedAt: { $exists: true },
                  ...(input.reconciliationClaimId != null && {
                    reconciliationClaimId: requireBoundedString(input.reconciliationClaimId, 128),
                  }),
                  ...(input.reconciliationClaimBy != null && {
                    reconciliationClaimBy: requireBoundedString(input.reconciliationClaimBy, 256),
                  }),
                  $or: [
                    { status: 'claimed' },
                    {
                      status: 'dead',
                      'terminalReceipt.outcome': 'dead',
                      'terminalReceipt.failure.code': 'ADMISSION_INDETERMINATE',
                    },
                  ],
                },
                {
                  $set: {
                    status: 'admitted',
                    terminalReceipt: {
                      outcome: 'admitted',
                      settledAt: input.settledAt,
                      admissionId: deliveryKey,
                      admissionMode: 'ordinary',
                      ...(generationId != null && { generationId }),
                      generationCreatedAt,
                      ...(effectivePredecessorCreatedAt != null && {
                        effectivePredecessorCreatedAt,
                      }),
                      lineagePredecessorId,
                      ...(effectivePredecessorCreatedAt == null &&
                        isRootLineagePredecessorId(lineagePredecessorId) && {
                          rootPredecessor: true,
                        }),
                    },
                  },
                  $unset: {
                    activeSlot: 1,
                    admissionSlot: 1,
                    claimId: 1,
                    claimBy: 1,
                    claimUntil: 1,
                    admissionId: 1,
                    admissionStartedAt: 1,
                    admissionEffectivePredecessorCreatedAt: 1,
                    admissionLineagePredecessorId: 1,
                    admissionProtocolVersion: 1,
                    reconciliationAvailableAt: 1,
                    reconciliationClaimId: 1,
                    reconciliationClaimBy: 1,
                    reconciliationClaimUntil: 1,
                  },
                },
                { returnDocument: 'after' },
              )
              .lean<IAgentQueuedTurn>();
      if (reconciled != null) {
        return { outcome: 'admission_reconciled', turn: toRecord(reconciled) };
      }
    }
    const turn = await Turn()
      .findOneAndUpdate(
        {
          ...scope,
          _id: input.queuedTurnId,
          deliveryKey,
          status: { $in: ['queued', 'claimed'] },
          admissionStartedAt: { $exists: false },
        },
        {
          $set: {
            status: 'dead',
            terminalReceipt: {
              outcome: 'dead',
              settledAt: input.settledAt,
              failure: {
                code: requireBoundedString(input.failure.code, 128),
                message: requireBoundedString(input.failure.message, 2048),
              },
            },
          },
          $unset: {
            activeSlot: 1,
            admissionSlot: 1,
            claimId: 1,
            claimBy: 1,
            claimUntil: 1,
          },
        },
        { returnDocument: 'after' },
      )
      .lean<IAgentQueuedTurn>();
    if (turn != null) {
      return { outcome: 'dead', turn: toRecord(turn) };
    }
    const current = await Turn()
      .findOne({ ...scope, _id: input.queuedTurnId })
      .lean<IAgentQueuedTurn>();
    if (current == null) {
      return { outcome: 'missing', turn: null };
    }
    if (
      current.status === 'claimed' &&
      current.deliveryKey === deliveryKey &&
      current.admissionStartedAt != null &&
      current.terminalReceipt?.failure?.code !== 'ADMISSION_INDETERMINATE'
    ) {
      const quarantined = await Turn()
        .findOneAndUpdate(
          {
            ...scope,
            _id: input.queuedTurnId,
            deliveryKey,
            status: 'claimed',
            admissionId: deliveryKey,
            admissionStartedAt: { $exists: true },
          },
          {
            $set: {
              status: 'claimed',
              reconciliationAvailableAt: input.settledAt,
              reconciliationAttempts: 0,
              terminalReceipt: {
                outcome: 'dead',
                settledAt: input.settledAt,
                failure: {
                  code: 'ADMISSION_INDETERMINATE',
                  message: 'The queued turn may have been admitted and requires reconciliation',
                },
              },
            },
            $unset: {
              claimId: 1,
              claimBy: 1,
              claimUntil: 1,
              reconciliationClaimId: 1,
              reconciliationClaimBy: 1,
              reconciliationClaimUntil: 1,
            },
          },
          { returnDocument: 'after' },
        )
        .lean<IAgentQueuedTurn>();
      if (quarantined != null) {
        return { outcome: 'admission_indeterminate', turn: toRecord(quarantined) };
      }
    }
    if (
      ['admitted', 'cancelled', 'dead'].includes(current.status) ||
      (current.status === 'claimed' &&
        current.terminalReceipt?.outcome === 'dead' &&
        current.terminalReceipt.failure?.code === 'ADMISSION_INDETERMINATE')
    ) {
      return { outcome: 'already_terminal', turn: toRecord(current) };
    }
    return { outcome: 'conflict', turn: toRecord(current) };
  }

  async function getAgentQueuedTurnGenerationLineage(
    input: AgentQueuedTurnConversationScope & { generationCreatedAt: number },
  ): Promise<AgentQueuedTurnLineage | null> {
    const generationCreatedAt = normalizePredecessor(input.generationCreatedAt);
    if (generationCreatedAt == null) {
      throw new TypeError('Agent queued turn lineage generation is invalid');
    }
    const scope = conversationScope(input);
    type LineageRow = Pick<IAgentQueuedTurn, 'parentMessageId' | 'expectedPredecessorCreatedAt'>;
    const [admitted, queued] = await Promise.all([
      Turn()
        .findOne({
          ...scope,
          status: 'admitted',
          'terminalReceipt.outcome': 'admitted',
          'terminalReceipt.generationCreatedAt': generationCreatedAt,
        })
        .select({ parentMessageId: 1, expectedPredecessorCreatedAt: 1 })
        .lean<LineageRow>(),
      Turn()
        .findOne({
          ...scope,
          status: { $in: ['queued', 'claimed'] },
          expectedPredecessorCreatedAt: generationCreatedAt,
        })
        .sort({ sequence: 1 })
        .select({ parentMessageId: 1, expectedPredecessorCreatedAt: 1 })
        .lean<LineageRow>(),
    ]);
    const root = admitted ?? queued;
    if (root == null) {
      return null;
    }
    const rootEpoch = normalizePredecessor(root.expectedPredecessorCreatedAt);
    return {
      parentMessageId: root.parentMessageId,
      ...(rootEpoch != null && { expectedPredecessorCreatedAt: rootEpoch }),
    };
  }

  async function getEffectiveAgentQueuedTurnPredecessor(
    input: AgentQueuedTurnConversationScope & {
      sequence: number;
      rootParentMessageId: string;
      expectedPredecessorCreatedAt?: number;
      allowLegacyPredecessorInference?: boolean;
    },
  ): Promise<AgentQueuedTurnPredecessor | null> {
    if (!Number.isSafeInteger(input.sequence) || input.sequence <= 0) {
      throw new TypeError('Agent queued turn sequence must be a positive integer');
    }
    const rootEpoch = normalizePredecessor(input.expectedPredecessorCreatedAt);
    const rootParentMessageId = requireBoundedString(
      input.rootParentMessageId,
      Constants.MAX_RESPONSE_MESSAGE_ID_LENGTH,
    );
    const rootLineagePredecessorId = getRootLineagePredecessorId(rootParentMessageId);
    const predecessors = await Turn()
      .find({
        ...conversationScope(input),
        sequence: { $ne: input.sequence },
        ...(rootEpoch == null
          ? { expectedPredecessorCreatedAt: { $exists: false } }
          : { expectedPredecessorCreatedAt: rootEpoch }),
        parentMessageId: rootParentMessageId,
        status: 'admitted',
        'terminalReceipt.outcome': 'admitted',
      })
      .select({ sequence: 1, terminalReceipt: 1 })
      .lean<IAgentQueuedTurn[]>();
    /** Queued-turn identities define lineage; timestamps are payload evidence,
     * never graph nodes. One legacy row may be inserted at the proven tail
     * while the caller owns admission. Missing output evidence, branches, and
     * disconnected rows remain fail-closed. */
    const edges = new Map<string, { queuedTurnId: string; generationCreatedAt: number }>();
    const legacyRows: { queuedTurnId: string; generationCreatedAt: number }[] = [];
    for (const turn of predecessors) {
      const queuedTurnId = turn._id?.toString();
      const generationCreatedAt = normalizePredecessor(turn.terminalReceipt?.generationCreatedAt);
      if (queuedTurnId == null || generationCreatedAt == null) {
        return null;
      }
      const lineagePredecessorId = normalizeOptionalString(
        turn.terminalReceipt?.lineagePredecessorId,
        128,
      );
      if (lineagePredecessorId == null) {
        legacyRows.push({ queuedTurnId, generationCreatedAt });
        continue;
      }
      if (edges.has(lineagePredecessorId)) {
        return null;
      }
      edges.set(lineagePredecessorId, { queuedTurnId, generationCreatedAt });
    }
    if (
      legacyRows.length > 0 &&
      (input.allowLegacyPredecessorInference !== true || legacyRows.length > 1)
    ) {
      return null;
    }
    let lineagePredecessorId = rootLineagePredecessorId;
    let effectivePredecessorCreatedAt = rootEpoch;
    let traversed = 0;
    const visited = new Set<string>();
    const advanceExactEdges = () => {
      while (edges.has(lineagePredecessorId)) {
        const edge = edges.get(lineagePredecessorId) as {
          queuedTurnId: string;
          generationCreatedAt: number;
        };
        if (visited.has(edge.queuedTurnId)) {
          return false;
        }
        visited.add(edge.queuedTurnId);
        lineagePredecessorId = edge.queuedTurnId;
        effectivePredecessorCreatedAt = edge.generationCreatedAt;
        traversed += 1;
      }
      return true;
    };
    if (!advanceExactEdges()) {
      return null;
    }
    if (legacyRows.length === 1) {
      const legacy = legacyRows[0];
      if (visited.has(legacy.queuedTurnId)) {
        return null;
      }
      visited.add(legacy.queuedTurnId);
      lineagePredecessorId = legacy.queuedTurnId;
      effectivePredecessorCreatedAt = legacy.generationCreatedAt;
      traversed += 1;
      if (!advanceExactEdges()) {
        return null;
      }
    }
    if (traversed !== predecessors.length) {
      return null;
    }
    return {
      lineagePredecessorId,
      ...(effectivePredecessorCreatedAt != null && { effectivePredecessorCreatedAt }),
    };
  }

  async function deleteAgentQueuedTurns(
    input: AgentQueuedTurnOwnerScope & { conversationId?: string },
  ): Promise<number> {
    const scope = {
      ...ownerScope(input),
      ...(input.conversationId != null && {
        conversationId: requireBoundedString(input.conversationId, 256),
      }),
    };
    const [turns] = await Promise.all([Turn().deleteMany(scope), Sequence().deleteMany(scope)]);
    return turns.deletedCount;
  }

  async function retireConversationLane(
    user: Types.ObjectId,
    target: AgentQueuedTurnDeletionTarget,
    retiredAt: Date,
  ): Promise<void> {
    if (target.allTenants === true) {
      const lanes = await Sequence()
        .find({ user, conversationId: requireBoundedString(target.conversationId, 256) })
        .select('tenantId')
        .lean<IAgentQueuedTurnSequence[]>();
      for (const lane of lanes) {
        await retireConversationLane(
          user,
          {
            conversationId: target.conversationId,
            ...(lane.tenantId != null && { tenantId: lane.tenantId }),
          },
          retiredAt,
        );
      }
      return;
    }
    const input: AgentQueuedTurnConversationScope = {
      user,
      ...(target.tenantId != null && { tenantId: target.tenantId }),
      conversationId: target.conversationId,
    };
    const _id = laneKey(input);
    const scope = conversationScope(input);
    return serializeLocalLane(input, async () => {
      let writer: AgentQueuedTurnLaneWriter;
      try {
        writer = await acquireLaneWriter(input);
      } catch (error) {
        if (error instanceof AgentQueuedTurnLaneRetiredError) {
          return;
        }
        throw error;
      }
      try {
        const admissionInFlight = await Turn().exists({
          ...scope,
          admissionStartedAt: { $exists: true },
        });
        if (admissionInFlight != null) {
          throw new Error('Agent queued turn admission must settle before conversation deletion');
        }
        const retired = await Sequence().updateOne(
          { _id, ...scope, writerId: writer.writerId, retiredAt: { $exists: false } },
          {
            $set: {
              retiredAt,
              expiresAt: new Date(retiredAt.getTime() + RETIRED_LANE_RETENTION_MS),
            },
            $unset: { writerId: 1, writerUntil: 1 },
          },
        );
        if (retired.modifiedCount !== 1) {
          throw new Error('Agent queued turn lane retirement fence was lost');
        }
      } finally {
        await releaseLaneWriter(input, writer.writerId);
      }
    });
  }

  async function prepareAgentQueuedTurnConversationDeletion(input: {
    user: Types.ObjectId;
    targets: readonly AgentQueuedTurnDeletionTarget[];
    settledAt?: Date;
  }): Promise<string[]> {
    const scope = deletionScope(input);
    const settledAt = input.settledAt ?? new Date();
    for (const target of input.targets) {
      await retireConversationLane(input.user, target, settledAt);
    }
    await Turn().updateMany(
      {
        $and: [
          scope,
          {
            $or: [
              { status: { $in: ['reserving', 'queued'] } },
              { status: 'claimed', admissionStartedAt: { $exists: false } },
            ],
          },
        ],
      },
      {
        $set: {
          status: 'cancelled',
          terminalReceipt: {
            outcome: 'cancelled',
            settledAt,
            failure: {
              code: 'OWNER_DRAINED',
              message: 'Queued turn owner was drained',
            },
          },
        },
        $unset: {
          activeSlot: 1,
          admissionSlot: 1,
          reservationWriterId: 1,
          claimId: 1,
          claimBy: 1,
          claimUntil: 1,
          admissionId: 1,
          admissionStartedAt: 1,
        },
      },
    );
    await Promise.all([
      Turn().updateMany(
        { ...scope, status: 'cancelled', deliveryKey: { $exists: false } },
        { $set: { deliveryState: 'retired' } },
      ),
      Turn().updateMany(
        {
          ...scope,
          status: { $in: ['admitted', 'cancelled', 'dead'] },
          deliveryKey: { $exists: true },
          deliveryState: { $exists: false },
        },
        { $set: { deliveryState: 'published' } },
      ),
    ]);
    const turns = await Turn()
      .find({
        ...scope,
        status: { $in: ['admitted', 'cancelled', 'dead'] },
        deliveryKey: { $exists: true },
        deliveryState: { $ne: 'retired' },
      })
      .select('deliveryKey')
      .lean<Array<Pick<IAgentQueuedTurn, 'deliveryKey'>>>();
    return [
      ...new Set(turns.flatMap((turn) => (turn.deliveryKey == null ? [] : [turn.deliveryKey]))),
    ];
  }

  async function deletePreparedAgentQueuedTurnConversations(input: {
    user: Types.ObjectId;
    targets: readonly AgentQueuedTurnDeletionTarget[];
  }): Promise<number> {
    const scope = deletionScope(input);
    const blocker = await Turn().exists({
      $and: [
        scope,
        {
          $or: [
            { deliveryKey: { $exists: true }, deliveryState: { $ne: 'retired' } },
            { status: { $in: ['reserving', 'queued', 'claimed'] } },
            { admissionStartedAt: { $exists: true } },
          ],
        },
      ],
    });
    if (blocker != null) {
      throw new Error('Agent queued turn deliveries must retire before conversation deletion');
    }
    const turns = await Turn().deleteMany(scope);
    return turns.deletedCount;
  }

  async function markAgentQueuedTurnDeliveryRetired(input: {
    deliveryKey: string;
  }): Promise<boolean> {
    const deliveryKey = requireBoundedString(input.deliveryKey, 128);
    const result = await Turn().updateOne(
      {
        deliveryKey,
        status: { $in: ['admitted', 'cancelled', 'dead'] },
      },
      { $set: { deliveryState: 'retired' } },
    );
    if (result.modifiedCount === 1) {
      return true;
    }
    const achieved = await Turn().exists({
      deliveryKey,
      deliveryState: 'retired',
    });
    return achieved != null;
  }

  /** Freezes a terminal source before probing another collection for an aged
   * delivery receipt. A scheduler can only advance `publishing` to
   * `published`, so it can never cross this fence after the absence read. */
  async function beginAgentQueuedTurnMissingDeliveryRetirement(input: {
    deliveryKey: string;
  }): Promise<boolean> {
    const deliveryKey = requireBoundedString(input.deliveryKey, 128);
    const result = await Turn().updateOne(
      {
        deliveryKey,
        status: { $in: ['admitted', 'cancelled', 'dead'] },
        deliveryState: 'published',
      },
      { $set: { deliveryState: 'retiring' } },
    );
    if (result.modifiedCount === 1) {
      return true;
    }
    return (
      (await Turn().exists({
        deliveryKey,
        status: { $in: ['admitted', 'cancelled', 'dead'] },
        deliveryState: 'retiring',
      })) != null
    );
  }

  /** A retirement-fenced source proves that its delivery was durably created
   * before the absence read. Once that delivery has aged out, absence is
   * terminal proof rather than permission to publish the payload again. */
  async function markAgentQueuedTurnMissingDeliveryRetired(input: {
    deliveryKey: string;
  }): Promise<boolean> {
    const deliveryKey = requireBoundedString(input.deliveryKey, 128);
    const result = await Turn().updateOne(
      {
        deliveryKey,
        status: { $in: ['admitted', 'cancelled', 'dead'] },
        deliveryState: 'retiring',
      },
      { $set: { deliveryState: 'retired' } },
    );
    if (result.modifiedCount === 1) {
      return true;
    }
    return (
      (await Turn().exists({
        deliveryKey,
        status: { $in: ['admitted', 'cancelled', 'dead'] },
        deliveryState: 'retired',
      })) != null
    );
  }

  async function deleteQueuedTurnsForUser(userId: string) {
    return deleteAllAgentQueuedTurnsForUser({ user: new mongoose.Types.ObjectId(userId) });
  }

  async function deleteAllAgentQueuedTurnsForUser(input: {
    user: Types.ObjectId;
  }): Promise<number> {
    const [turns] = await Promise.all([
      Turn().deleteMany({ user: input.user }),
      Sequence().deleteMany({ user: input.user }),
    ]);
    return turns.deletedCount;
  }

  return {
    ensureAgentQueuedTurnIndexes,
    enqueueAgentQueuedTurn,
    getAgentQueuedTurnByClientRequestId,
    listActiveAgentQueuedTurns,
    listAgentQueuedTurnReceipts,
    findQueuedTurnsNeedingDelivery,
    claimQueuedTurnsForAdmissionReconciliation,
    deferAgentQueuedTurnAdmissionReconciliation,
    expireAgentQueuedTurnAdmission,
    reserveAgentQueuedTurnDelivery,
    markQueuedTurnScheduled,
    confirmAgentQueuedTurnSourceHandoff,
    getAgentQueuedTurnGenerationLineage,
    cancelAgentQueuedTurn,
    getAgentQueuedTurnResentAt,
    claimNextAgentQueuedTurn,
    claimAgentQueuedTurnForSteer,
    confirmAgentQueuedTurnSteerLease,
    hasPendingAgentQueuedTurn,
    beginAgentQueuedTurnAdmission,
    releaseAgentQueuedTurn,
    markAgentQueuedTurnAdmitted,
    getQueuedOpenIDSession,
    hasAgentQueuedTurnAdmissionReceipt,
    deadLetterAgentQueuedTurn,
    getEffectiveAgentQueuedTurnPredecessor,
    deleteAgentQueuedTurns,
    prepareAgentQueuedTurnConversationDeletion,
    deletePreparedAgentQueuedTurnConversations,
    markAgentQueuedTurnDeliveryRetired,
    beginAgentQueuedTurnMissingDeliveryRetirement,
    markAgentQueuedTurnMissingDeliveryRetired,
    deleteQueuedTurnsForUser,
    deleteAllAgentQueuedTurnsForUser,
  };
}
