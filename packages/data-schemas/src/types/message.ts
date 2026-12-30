import type {
  PluginNote,
  TImageEdit,
  AttachmentReplayDecision,
  TFeedbackRating,
  TFeedbackTag,
  TReasoningOverride,
  UserSubmittedMessageFieldPath,
} from 'librechat-data-provider';
import type { Document } from 'mongoose';
import type { IAgentEventActorContextMeta } from './convo';
import type { IContextEntry } from './context';

export type SubagentTaskControlAction =
  | 'steer'
  | 'queue'
  | 'interrupt'
  | 'cancel'
  | 'cancel_message';

export type SubagentTaskControlReceiptStatus =
  | 'reserved'
  | 'accepted'
  | 'applied'
  | 'rejected'
  | 'failed';

export type SubagentTriggerProjection = {
  version: 1;
  eventType: string;
  sourceType: string;
  occurredAt: Date;
  expectedActionToolName?: string;
};

type MessageTriggerEvent = { type: string; occurredAt: Date };

type MessageTriggerFields = {
  actor: string;
  bot?: boolean;
  url?: string;
  title?: string;
  state?: string;
  text?: string;
  sha?: string;
  branch?: string;
  labels?: string[];
};

type MessageTriggerItem = { repo?: string; number?: number; kind?: 'issue'; item?: string };

/** What an outside event was about. See `tTriggerDetailSchema` for each field. */
export type MessageTriggerDetail = MessageTriggerFields &
  MessageTriggerItem & {
    more?: Array<MessageTriggerEvent & MessageTriggerFields & MessageTriggerItem>;
  };

/** What a sender posted, for an event about no item. See `tTriggerNoticeSchema`. */
export type MessageTriggerNotice = { kind?: string; text?: string; bytes?: number };

/** What started a turn no person sent. See `tMessageTriggerSchema` for the form a client reads. */
export type MessageTrigger = {
  event: MessageTriggerEvent;
  subject?: { kind: string; id: string };
  origin?: { event: MessageTriggerEvent };
  detail?: MessageTriggerDetail;
  notice?: MessageTriggerNotice;
};

/** Server-private durable receipt for one parent-to-child control invocation. */
export interface ISubagentTaskControlReceipt {
  invocationId: string;
  fingerprint: string;
  controlId?: string;
  action: SubagentTaskControlAction;
  status: SubagentTaskControlReceiptStatus;
  createdAt: Date;
  updatedAt: Date;
  boundary?: 'preempt' | 'tool' | 'turn';
  reason?: string;
  message?: string;
  messageTruncated?: boolean;
}

/** A stored file that a message names, and the place in its content that stands for it. */
export interface FilePlace {
  file_id: string;
  part: number;
}

// @ts-ignore
export interface IMessage extends Document {
  trashAware?: boolean;
  generationWriteEpoch?: number;
  /** Public content capture version and expected terminal watermark; never a transcript. */
  subagentContent?: { version: 1; throughSequence?: number; deleted?: boolean };
  messageId: string;
  conversationId: string;
  user: string;
  model?: string;
  endpoint?: string;
  conversationSignature?: string;
  clientId?: string;
  invocationId?: number;
  parentMessageId?: string | null;
  tokenCount?: number;
  summaryTokenCount?: number;
  sender?: string;
  text?: string;
  summary?: string;
  /** Owner-history projection only. */
  hasCheckpointSummary?: boolean;
  /** Authenticated ciphertext, available only through the owner-view read. */
  chatCompletionReceipt?: Record<string, unknown>;
  privateText?: string;
  /** Authenticated source envelope for owner-scoped Responses document continuations. */
  responseFileReplay?: string;
  privacyRevision?: string;
  privateTextTokens?: string[];
  /** Server-written context changes announced with this user message. */
  contextUpdates?: IContextEntry[];
  /** Server-written anchor of the segment that starts after this message's summary. */
  contextAnchor?: IContextEntry[];
  isCreatedByUser: boolean;
  /** True when the complete stored row came from outside the model. */
  isUserSubmitted?: boolean;
  /** JSON pointers to caller-authored fields in an otherwise mixed model response. */
  artifactRevisions?: Record<string, number>;
  userSubmittedPaths?: string[];
  /** Exact HITL message fields stored at caller-authored paths in a mixed response. */
  userSubmittedMessageFieldPaths?: UserSubmittedMessageFieldPath[];
  isTemporary?: boolean;
  unfinished?: boolean;
  playgroundEdge?: string;
  playgroundSequence?: number;
  playgroundTurn?: string;
  playgroundOrigin?: boolean;
  checkpointReservation?: { token: string; scope: string; until: Date };
  snapshotOwner?: { streamId: string; createdAt: number; version: number };
  error?: boolean;
  finish_reason?: string;
  feedback?: {
    rating: TFeedbackRating;
    tag: TFeedbackTag | undefined;
    text?: string;
  };
  langfuseCentralTraceExportEnabled?: boolean;
  langfuseSampled?: boolean;
  langfuseDestinationIds?: string[];
  /** The run whose trace this response reports, when that run's id is not the message's own (a failed turn's error row). */
  langfuseRunId?: string;
  _meiliIndex?: boolean;
  attachmentReplay?: AttachmentReplayDecision[];
  files?: unknown[];
  plugin?: {
    latest?: string;
    inputs?: unknown[];
    outputs?: string;
  };
  plugins?: unknown[];
  content?: unknown[];
  /**
   * Provider output items of this response, written by `saveMessage` and read only to replay
   * the response as it was sent: the items of its tool rounds by tool call id (OpenAI Responses
   * ids, status and encrypted reasoning), and the signed reasoning of its `think` parts by
   * `think:<content index>` with a hash of the part's text.
   */
  providerItems?: Record<string, unknown>;
  iconURL?: string;
  addedConvo?: boolean;
  metadata?: Record<string, unknown>;
  /** Server-private canonical message delta for durable subagent-thread continuation. */
  subagentTranscript?: {
    taskId: string;
    mode: 'append' | 'replace';
    messagesJson: string;
  };
  /** Server-private bounded rendering projection derived once at child settlement. */
  subagentActivityProjection?: {
    taskId: string;
    version: 1 | 2;
    activityJson: string;
    truncated: boolean;
  };
  /** Server-private durable idempotency marker for one detached subagent turn. */
  subagentTask?: {
    attemptKey: string;
    /** Parent response that initiated this exact child task. */
    parentRunId?: string;
    requestFingerprint?: string;
    status: 'running' | 'completed' | 'error' | 'cancelled';
    resultClaim?: {
      kind: 'manual' | 'wakeup';
      claimId: string;
      claimedAt: Date;
      /** Response generation that owns a manual delivery claim. */
      generationId?: string;
    };
    controlReceipts?: ISubagentTaskControlReceipt[];
  };
  subagentTriggerProjection?: SubagentTriggerProjection;
  trigger?: MessageTrigger;
  contextMeta?: Partial<IAgentEventActorContextMeta>;
  attachments?: unknown[];
  /** Skills the user invoked manually via the `$` popover on this turn. UI-only metadata for `SkillPills`. */
  manualSkills?: string[];
  /**
   * Skills auto-primed on this turn via `always-apply` frontmatter. Persisted
   * at turn time so pinned badges survive later flips of the skill's
   * `alwaysApply` flag — the audit trail follows what actually ran, not what
   * the current catalog says.
   */
  alwaysAppliedSkills?: string[];
  /** Verbatim excerpts the user quoted to reference on this turn. UI-only metadata for `MessageQuotes`. */
  quotes?: string[];
  /** Server-written: what plugins told the model along with this message. */
  pluginContext?: PluginNote[];
  /** The area of an image this user turn asks to change. */
  imageEdit?: TImageEdit;
  /** Request-scoped reasoning selection that produced this user turn. */
  reasoningOverride?: TReasoningOverride;
  expiredAt?: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
}
