import type {
  CodeApprovalMode,
  CodeEnvironmentMode,
  CodeWorkspaceSelection,
  PluginNote,
  TConversationChannel,
  TSubagentThreadLineage,
} from 'librechat-data-provider';
import type { Document, Types } from 'mongoose';
import type { ICompactionSemanticIndexProjection } from './compaction';
import type { ManagedLane } from '~/methods/restoreAdmission';
import type { IContextEntry } from './context';

export const MAX_AGENT_EVENT_ACTOR_SKILLS = 64;
export const MAX_AGENT_EVENT_ACTOR_DISCOVERED_TOOLS = 128;
export const MAX_AGENT_EVENT_ACTOR_TOOL_NAME_LENGTH = 512;
export const MAX_AGENT_EVENT_ACTOR_SUMMARY_LENGTH = 1_000_000;
export const MAX_AGENT_EVENT_ACTOR_ENCODING_LENGTH = 128;
/** The longest id of a remote A2A agent, or of its context, that is stored. */
export const MAX_A2A_ID_LENGTH = 512;
/**
 * Provenance of a stored event-actor summary. States written before this
 * version kept only `{ text, tokenCount }`, so a round that failed or never
 * finished is indistinguishable from a checkpoint once persisted. A restore
 * requires the current version, which is what lets a warm continuation trust
 * the summary instead of rebuilding from durable history.
 */
export const AGENT_EVENT_ACTOR_SUMMARY_VERSION = 1;
/** How many files one conversation can leave out; keeps the list a bounded part of the document. */
export const MAX_EXCLUDED_FILES = 500;

/** The conversation's left-out files after a change, or why the change was not made. */
export type FileExclusionResult =
  | { ok: true; value: string[] }
  | { ok: false; error: { code: 'not_found' | 'limit_exceeded' } };

/** Branch and head commit the conversation's code lane last reported; null when it has none. */
export interface IConversationLaneGit {
  branch: string | null;
  head: string | null;
  /** `owner/name` of the lane's repository, as its worker registered it. */
  repo?: string;
  /** A pull request of `repo` a command's output linked to while the lane was on `branch`. Kept
   *  across later reports on the same branch and repository, dropped when either changes. */
  pullRequest?: number;
  /** Reserved sequence number; internal, never returned by `getConvoLaneGit`. */
  seq?: number;
}

export interface ISubagentThreadLease {
  token: string;
  taskId: string;
  expiresAt: Date;
}

/** Server-private route from one authenticated event source to a child actor thread. */
export interface IAgentEventBinding {
  bindingId: string;
  sourceKeyId: string;
  actorId: string;
}

export interface IAgentEventActorCheckpoint {
  threadId: string;
  checkpointId: string;
  checkpointNs: string;
}

export interface IAgentEventActorContextFingerprint {
  algorithm: 'sha256';
  version: number;
  digest: string;
}

export interface IAgentEventActorSkillIdentity {
  id: string;
  name: string;
  version: number;
  contentDigest?: string;
}

export interface IAgentEventActorSummary {
  text: string;
  tokenCount: number;
  /** {@link AGENT_EVENT_ACTOR_SUMMARY_VERSION}; absent on pre-version states. */
  version?: number;
}

/**
 * Latched context-fading tier from `@librechat/agents`. Every cap the SDK
 * applies to its provider-only projection of historical tool results derives
 * from it alone, so persisting it keeps that projection byte-stable across runs
 * for prefix-based provider prompt caches. Graph messages stay canonical.
 */
export interface IAgentFadingTier {
  /** Version 1 is readable but must not seed a version 2 SDK run. */
  v: 1 | 2;
  /** Token budget the caps derive from; never grows within a conversation. */
  budgetTokens: number;
  /** Whether observation masking has activated. */
  masked: boolean;
}

/** One agent's latched tier inside the persisted per-agent map. */
export interface IAgentFadingTierEntry extends IAgentFadingTier {
  agentId: string;
}

/**
 * Compact context state a run hands to its successor: calibration and the
 * latched fading tiers. Messages themselves are never part of it; the SDK keeps
 * graph history canonical and derives a provider-only projection per run.
 */
/** Ties a conversation to a remote A2A agent's own memory of it. */
export interface IAgentA2AContext {
  /** The configured runtime the id came from. Another one must never be sent it. */
  runtimeId: string;
  contextId: string;
}

export interface IAgentEventActorContextMeta {
  calibrationRatio: number;
  encoding?: string;
  /** Default agent's tier, kept for single-agent seeding. */
  fading?: IAgentFadingTier;
  /** Tiers keyed by agent ID, stored as entries so agent IDs never become field names. */
  fadingTiers?: IAgentFadingTierEntry[];
  /** Server-side only: stripped from what a browser receives. */
  a2a?: IAgentA2AContext;
}

/** Private committed checkpoint state for one event-bound child actor. */
export interface IAgentEventActorState {
  generation: number;
  checkpoint: IAgentEventActorCheckpoint;
  contextFingerprint?: IAgentEventActorContextFingerprint;
  /** Bounded semantic Skill set needed to validate a warm continuation without history. */
  skillManifest?: IAgentEventActorSkillIdentity[];
  /** Bounded run-evolved tool-search state needed to rebuild the next model binding. */
  discoveredToolNames?: string[];
  /** Active compaction summary, which the SDK keeps outside checkpointed graph messages. */
  summary?: IAgentEventActorSummary;
  /** Pruner calibration carried by ordinary turns on the parent response message. */
  contextMeta?: IAgentEventActorContextMeta;
  /** Bounded advisory guidance replayed without reading durable message history. */
  compactionSemanticIndex?: ICompactionSemanticIndexProjection;
  previousCheckpoint?: IAgentEventActorCheckpoint;
  /** Forces the next qualifying event to rebuild from durable message history. */
  requiresColdStart?: boolean;
}

export interface IAgentEventActorReconciliation {
  invocationId: string;
  /** New-protocol executions acquire the delivery-owned action admission CAS
   * before the external action may run. Absent only on mixed-version rows. */
  actionAdmitted?: boolean;
  status:
    | 'invocation_pending'
    | 'persistence_pending'
    | 'history_persisted'
    | 'commit_conflict'
    | 'commit_indeterminate'
    | 'persistence_failed'
    | 'settled';
  checkpoint: Omit<IAgentEventActorCheckpoint, 'checkpointId'> & { checkpointId?: string };
  action: { toolName: string; toolCallId?: string };
  error?: string;
  /** How a retained receipt reached `settled`. Absent on active lifecycle rows. */
  resolution?: 'checkpoint_verified' | 'action_compensated' | 'history_repaired';
  observedAt: Date;
}

/**
 * Durable fence covering one legacy-path turn from before its execution until
 * its history is persisted. While present, no fork may execute or commit — the
 * turn's messages are not yet durable, so any rebuild would be incomplete. A
 * crash leaves the token in place (fail-closed) until it is reclaimed.
 */
export interface IAgentEventActorLegacyTurn {
  token: string;
  startedAt: Date;
}

/** JSON-safe value retained inside SDK-issued event-actor evidence. */
export type TAgentEventActorEvent =
  | null
  | boolean
  | number
  | string
  | TAgentEventActorEvent[]
  | { [key: string]: TAgentEventActorEvent };

export interface IAgentEventActorInvocationReference {
  actorThreadId: string;
  invocationId: string;
  depth: number;
  continuation: 'warm' | 'cold';
  base: {
    actorThreadId: string;
    generation: number;
    checkpoint?: Omit<IAgentEventActorCheckpoint, 'checkpointId'> & { checkpointId?: string };
  };
  fork: Omit<IAgentEventActorCheckpoint, 'checkpointId'> & {
    checkpointId?: string;
    invocationId: string;
  };
}

/** Exact, signed SDK evidence for a paused invocation fork. */
export interface IAgentEventActorSuspensionEvidence {
  version: 1;
  suspensionId: string;
  attempt: number;
  issuedAt: number;
  expiresAt: number;
  invocation: IAgentEventActorInvocationReference;
  checkpoint: IAgentEventActorInvocationReference['fork'];
  interrupt: {
    id: string;
    payload: TAgentEventActorEvent;
  };
  suspensionDigest: string;
}

/**
 * Host-owned current suspension fence. SDK evidence authenticates the fork;
 * the mirrored action/job identity binds it to LibreChat's approval CAS.
 */
export interface IAgentEventActorSuspension {
  suspension: IAgentEventActorSuspensionEvidence;
  /** Host-side reason for suspension. Missing legacy values are human decisions. */
  kind?: 'human_decision' | 'internal_completion';
  /** Expected-action evidence already applied before a later re-pause. */
  appliedAction?: {
    toolName: string;
    toolCallId?: string;
  };
  /** Original delivery-handling generation retained across resumed generations. */
  handlingGenerationCreatedAt?: number;
  actionId: string;
  jobCreatedAt: number;
  /** Owned states fence legacy replicas; snapshot readers expose pending/claimed. */
  status: 'pending' | 'claimed' | 'pending_owned' | 'claimed_owned' | 'closed';
  resumeAttemptId?: string;
  outcome?: 'committed' | 'stale' | 'settled' | 'cancelled';
  closedAt?: Date;
  observedAt: Date;
}

export interface IAgentEventActorSnapshot {
  state: IAgentEventActorState | null;
  reconciliations: IAgentEventActorReconciliation[];
  legacyTurn: IAgentEventActorLegacyTurn | null;
  suspension: IAgentEventActorSuspension | null;
  /** Durable invalidation epoch. Every legacy-path event bumps it — including
   * for headless or already cold-marked actors, where the marker alone leaves
   * no CAS-visible trace — and the commit CAS requires the epoch observed at
   * preparation, so a stale fork can never commit state built from history
   * read before an intervening legacy turn. */
  epoch: number;
}

export interface IAgentEventBindingRecord {
  conversationId: string;
  agentId: string;
  tenantId?: string;
  isTemporary?: boolean;
  expiredAt?: Date;
  binding: IAgentEventBinding;
  lineage: TSubagentThreadLineage;
}

export interface IActiveSubagentThreadLease {
  conversationId: string;
  parentConversationId: string;
  taskId: string;
}

export interface ISubagentThreadReservation {
  conversation: IConversation;
  created: boolean;
}

export interface PlaygroundPublication {
  operation: string;
  owner: string;
  until: Date;
  published: boolean;
}

// @ts-ignore
export interface IConversation extends Document {
  sessionStarted?: boolean;
  startDue?: boolean;
  startNotes?: PluginNote[];
  importState?: 'pending' | 'cleaning';
  importDigest?: string;
  chatWriteReservations?: string[];
  chatPublishedTickets?: string[];
  chatMembershipRevision?: number;
  generationWriteEpoch?: number;
  playgroundSequence?: number;
  playgroundPublication?: PlaygroundPublication;
  playgroundReceipt?: {
    digest?: string;
    requestId: string;
    messageId: string;
    target: string;
    action: string;
    base: string | null;
  };
  fixedScheduleHold?: string;
  fixedScheduleClaim?: string;
  messageHistoryRevision?: string;
  messageDeletionInProgress?: string;
  conversationId: string;
  title?: string;
  titleSetByUser?: boolean;
  titleRevision?: number;
  titleDue?: boolean;
  user?: string;
  messages?: Types.ObjectId[];
  isTemporary?: boolean;
  // Fields provided by conversationPreset (adjust types as needed)
  endpoint?: string;
  endpointType?: string;
  model?: string;
  region?: string;
  chatGptLabel?: string;
  examples?: unknown[];
  modelLabel?: string;
  promptPrefix?: string;
  temperature?: number;
  top_p?: number;
  topP?: number;
  topK?: number;
  maxOutputTokens?: number;
  maxTokens?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  file_ids?: string[];
  resendImages?: boolean;
  promptCache?: boolean;
  promptCacheTtl?: '5m' | '1h';
  thinking?: boolean;
  thinkingBudget?: number;
  effort?: string;
  system?: string;
  resendFiles?: boolean;
  imageDetail?: string;
  agent_id?: string;
  codeApprovalMode?: CodeApprovalMode;
  /** When the owner last chose `codeApprovalMode` outside a turn; server-written only. */
  codeApprovalModeChangedAt?: Date;
  /** Private fence advanced when an admitted generation reads its decision. */
  codeEnvironmentRevision?: number;
  codeEnvironmentMode?: CodeEnvironmentMode;
  codeWorkspaces?: CodeWorkspaceSelection[];
  /** Exact tool names auto-approved for this conversation; server-written only. */
  toolApprovalAllows?: string[];
  /** Last lane branch and head a command reported; server-written only and excluded from reads. */
  laneGit?: IConversationLaneGit;
  /** Server-written anchor of the conversation's first context segment; excluded from reads. */
  contextAnchor?: IContextEntry[];
  /** Counter behind `laneGit.seq`; server-written only and excluded from reads. */
  laneGitSeq?: number;
  /** Moves and detaches of the workspace; fences lane reports from an earlier attachment. */
  codeAttachmentEpoch?: number;
  /** Private state used only by the opt-in managed restore binding contract. */
  codeRestoredLane?: ManagedLane & { environmentId: string };
  codeRestoreGrant?: { token: string; fingerprint: string };
  codeRunGrant?: { token: string; fingerprint: string };
  codeRestoreCommit?: string;
  /** Immutable primary persisted-agent attribution for Insights. */
  initial_agent_id?: string | null;
  subagentThread?: TSubagentThreadLineage;
  /** Internal execution fence. Excluded from ordinary conversation reads. */
  subagentThreadLease?: ISubagentThreadLease;
  /** Where a channel run started the conversation. Only the channel service writes it. */
  channel?: TConversationChannel;
  /** Internal event-source identity. Excluded from ordinary conversation reads. */
  agentEventBinding?: IAgentEventBinding;
  /** Internal event-actor checkpoint head. Excluded from ordinary conversation reads. */
  agentEventActor?: IAgentEventActorState;
  /** Prune work persisted atomically before the actor rotates its predecessor. */
  agentEventActorCleanup?: IAgentEventActorCheckpoint[];
  /** Private invocation proof: active lifecycle fences plus settled same-ID receipts. */
  agentEventActorReconciliations?: IAgentEventActorReconciliation[];
  /** Private invalidation epoch; see {@link IAgentEventActorSnapshot.epoch}. */
  agentEventActorEpoch?: number;
  /** Private in-flight legacy-turn fence; see {@link IAgentEventActorLegacyTurn}. */
  agentEventActorLegacyTurn?: IAgentEventActorLegacyTurn;
  /** Private current suspended invocation; see {@link IAgentEventActorSuspension}. */
  agentEventActorSuspension?: IAgentEventActorSuspension;
  instructions?: string;
  stop?: string[];
  isArchived?: boolean;
  /** Set when archived, cleared on unarchive; absent on chats archived before it existed. */
  archivedAt?: Date | null;
  pinned?: boolean;
  /** Derived per request from the shared-links collection; never persisted on the conversation. */
  isShared?: boolean;
  /** Derived per list request: this replica listed the row's code decision, so an absent decision
   *  means an ordinary chat rather than a server that does not say. Never persisted. */
  codeDecisionListed?: boolean;
  iconURL?: string;
  greeting?: string;
  spec?: string;
  tags?: string[];
  chatProjectId?: string | null;
  tools?: string[];
  maxContextTokens?: number;
  max_tokens?: number;
  reasoning_effort?: string;
  reasoning_summary?: string;
  reasoning_mode?: string;
  reasoning_context?: string;
  verbosity?: string;
  useResponsesApi?: boolean;
  web_search?: boolean;
  url_context?: boolean;
  disableStreaming?: boolean;
  fileTokenLimit?: number;
  // Additional fields
  files?: string[];
  /** Files of this conversation that later turns leave out: not sent to the model again and
   *  not handed to its tools. Bounded by `MAX_EXCLUDED_FILES`. */
  excludedFiles?: string[];
  retentionAligned?: boolean;
  retentionDeadline?: Date;
  retentionTags?: string[];
  expiredAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
  /** Set only when an assistant message is persisted, never by title generation or metadata edits. */
  lastResponseAt?: Date;
  /** Durable messageId of the assistant reply named by `lastResponseAt`. */
  lastResponseMessageId?: string;
  /** True only while `lastResponseAt` is the synthetic marker from "mark unread". */
  lastResponseIsManual?: boolean;
  /** True: manual reminder; false: real reply; absent: legacy/unknown intent. */
  isMarkedUnread?: boolean;
  /** Read acknowledgement; epoch is the explicit unseen-reply watermark. */
  lastSeenAt?: Date;
}

/**
 * A stored conversation's own fields as plain data, without Mongoose document members or its
 * message references. New contracts take and return this rather than the `IConversation` document
 * type. `model` is named by both and is the conversation's.
 */
export type ConversationRecord = Omit<IConversation, Exclude<keyof Document, 'model'> | 'messages'>;
