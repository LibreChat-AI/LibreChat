import { Buffer } from 'node:buffer';
import {
  RetentionMode,
  isForcedTemporaryRetention,
  UNSEEN_REPLY_WATERMARK,
  canonicalizeCodeWorkspaceSelections,
} from 'librechat-data-provider';
import type {
  AnyBulkWriteOperation,
  DeleteResult,
  QueryFilter,
  Model,
  Types,
  UpdateQuery,
} from 'mongoose';
import type { PluginNote, CodeApprovalMode, TConversationChannel } from 'librechat-data-provider';
import type { ClientSession, QueryOptions } from 'mongoose';
import type { SearchParams } from 'meilisearch';
import type {
  IAgentEventActorCheckpoint,
  IAgentEventActorReconciliation,
  IAgentEventActorSnapshot,
  IAgentEventActorState,
  IAgentEventActorSuspensionEvidence,
  IAgentEventBindingRecord,
  IAgentTriggerDeliveryDocument,
  AppConfig,
  FileExclusionResult,
  IActiveSubagentThreadLease,
  IContextEntry,
  IConversation,
  IMessage,
  ISharedLink,
  ISubagentThreadReservation,
  IUser,
} from '~/types';
import type { SchemaWithMeiliMethods } from '~/models/plugins/mongoMeili';
import type { ChatProjectAccessMethods } from './chatProjectAccess';
import type { FixedScheduleWrites } from './fixedSchedule';
import type { ChatPublication } from './chatPublication';
import type { MessageMethods } from './message';
import {
  MAX_EXCLUDED_FILES,
  MAX_AGENT_EVENT_ACTOR_DISCOVERED_TOOLS,
  MAX_AGENT_EVENT_ACTOR_ENCODING_LENGTH,
  MAX_AGENT_EVENT_ACTOR_SKILLS,
  MAX_AGENT_EVENT_ACTOR_SUMMARY_LENGTH,
  MAX_AGENT_EVENT_ACTOR_TOOL_NAME_LENGTH,
} from '~/types/convo';
import {
  closeResponseScopes,
  eraseResponseRecords,
  createResponseRetention,
  discoverResponseOwners,
  createResponseConversationReplacement,
} from './responseScope';
import {
  activeExpirationFilter,
  buildRetentionVisibilityFilter,
  createFallbackRetentionDate,
} from '~/utils/retention';
import {
  refreshChatProjectStatsForUser,
  updateChatProjectLastConversationForUser,
} from './chatProject';
import { createChatExpirationDate, createTempChatExpirationDate } from '~/utils/tempChatRetention';
import { MEILI_INTERNAL_FIELDS, withoutMeiliIndexing } from '~/models/plugins/mongoMeili';
import { createGenerationFenceStorage, getGenerationWrites } from './generationFence';
import { getTenantId, SYSTEM_TENANT_ID, runAsSystem } from '~/config/tenantContext';
import { isAgentFadingTier, isAgentFadingTierEntries } from '~/utils/fading';
import { isCompactionSemanticIndexProjection } from '~/types/compaction';
import { createChatProjectAccessMethods } from './chatProjectAccess';
import { prepareSubagentContentDeletion } from './subagentContent';
import { createChatPublicationMethods } from './chatPublication';
import { allowsLegacyProjection } from '~/common/legacySearch';
import { tenantRows } from '~/models/plugins/tenantIsolation';
import { tenantSafeBulkWrite } from '~/utils/tenantBulkWrite';
import { holdFiles, holdRows, holdScope } from './fileHolds';
import { createConversationRetention } from './retention';
import { runAfterTransaction } from '~/utils/postCommit';
import { isValidObjectIdString } from '~/utils/objectId';
import { FixedScheduleConflict } from './fixedSchedule';
import { decrementTagCounts } from './conversationTag';
import { fixedScheduleClaim } from './fixedSchedule';
import { missingDefaults } from '~/utils/defaults';
import { chatPlaceholder } from './responseTicket';
import { durableWrite } from '~/utils/durability';
import { recheckEntries } from './memoryErasure';
import { dropMarkup } from './exhibit/markup';
import logger from '~/config/winston';

const CHAT_PUBLICATION_FIELDS = [
  'importDigest',
  'importState',
  'chatWriteReservations',
  'chatPublishedTickets',
  'chatMembershipRevision',
];

const ACTOR_CHECKPOINT_FIELDS = [
  'agentEventActor',
  'messageDeletionInProgress',
  'playgroundPublication',
  'playgroundSequence',
  'playgroundReceipt',
  'messageHistoryRevision',
  'agentEventActorEpoch',
  'agentEventActorCleanup',
  'agentEventActorReconciliations',
  'agentEventActorSuspension',
] as const;

/** Removes each field and every dotted path beneath it, which Mongo reads as a write to the field. */
function stripFields(record: Record<string, unknown>, fields: readonly string[]): void {
  for (const key of Object.keys(record)) {
    if (fields.some((field) => key === field || key.startsWith(`${field}.`))) {
      delete record[key];
    }
  }
}

function stripActorCheckpointFields(record: Record<string, unknown>): void {
  stripFields(record, ACTOR_CHECKPOINT_FIELDS);
}

/** Written only by the lane methods, so no save, unset or import may reach them. */
const LANE_PRIVATE_FIELDS = [
  'laneGit',
  'laneGitSeq',
  'codeAttachmentEpoch',
  'codeRestoreGrant',
  'codeRunGrant',
  'codeRestoreCommit',
  'codeRestoredLane',
  /* Written once by the channel service through `stampConvoChannel`. */
  'channel',
] as const;

/** Written only by `setConvoContextAnchor`; may hold memory text. */
const CONTEXT_PRIVATE_FIELDS = ['contextAnchor'] as const;

/** The lane state a reader may see; the sequence number that fences writes stays private. */
export type ConvoLaneGitView = Omit<NonNullable<IConversation['laneGit']>, 'seq'>;

/** What a lane recorder needs to place and fence its writes, read once when its tool is created. */
export type ConvoLaneContext = {
  subagentThread?: IConversation['subagentThread'] | null;
  /** Counts the owner's moves and detaches of the workspace the report is written to (the visible
   *  root for a subagent thread); 0 until the first. */
  codeAttachmentEpoch: number;
};

const AGENT_EVENT_ACTOR_RECEIPT_RETENTION_MS = 90 * 24 * 60 * 60_000;
const MAX_AGENT_EVENT_ACTOR_SUSPENSION_BYTES = 64 * 1_024;
/** MeiliSearch's default `pagination.maxTotalHits` ceiling. */
const MEILI_SEARCH_LIMIT = 1000;
/** Ceiling for a single conversation page; the sidebar's largest request is 100. */
const MAX_CONVO_PAGE_SIZE = 100;
const DEFAULT_CONVO_PAGE_SIZE = 25;
const nextMonotonicStamp = (previous?: Date): Date => {
  const previousMs = previous?.getTime() ?? 0;
  return new Date(Math.max(Date.now(), Number.isFinite(previousMs) ? previousMs + 1 : 0));
};

const escapeMeiliFilterValue = (value: string): string =>
  value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

function validateAgentEventActorSuspension(
  conversationId: string,
  suspension: IAgentEventActorSuspensionEvidence,
  actionId: string,
  jobCreatedAt: number,
  previous?: AgentEventActorSettlementAuthority,
): void {
  const invocation = suspension?.invocation;
  const fork = invocation?.fork;
  const checkpoint = suspension?.checkpoint;
  if (
    suspension?.version !== 1 ||
    typeof suspension.suspensionId !== 'string' ||
    suspension.suspensionId.length === 0 ||
    !Number.isSafeInteger(suspension.attempt) ||
    suspension.attempt < 0 ||
    !Number.isSafeInteger(suspension.issuedAt) ||
    !Number.isSafeInteger(suspension.expiresAt) ||
    suspension.expiresAt <= suspension.issuedAt ||
    invocation?.actorThreadId !== conversationId ||
    fork?.threadId !== conversationId ||
    checkpoint?.threadId !== conversationId ||
    fork?.invocationId !== invocation?.invocationId ||
    checkpoint?.invocationId !== invocation?.invocationId ||
    checkpoint?.checkpointNs !== fork?.checkpointNs ||
    typeof suspension.interrupt?.id !== 'string' ||
    suspension.interrupt.id.length === 0 ||
    typeof suspension.suspensionDigest !== 'string' ||
    suspension.suspensionDigest.length === 0 ||
    typeof actionId !== 'string' ||
    actionId.length === 0 ||
    !Number.isSafeInteger(jobCreatedAt) ||
    jobCreatedAt < 0 ||
    (previous == null ? suspension.attempt !== 0 : suspension.attempt !== previous.attempt + 1)
  ) {
    throw new Error('Event actor suspension evidence is invalid');
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(suspension);
  } catch {
    throw new Error('Event actor suspension evidence is not JSON-safe');
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_AGENT_EVENT_ACTOR_SUSPENSION_BYTES) {
    throw new RangeError('Event actor suspension exceeds maximum payload size');
  }
}

type ReplyDates = Pick<IConversation, 'lastResponseAt' | 'updatedAt'>;

type ConversationUpdateResult = {
  value:
    | (IConversation & {
        _id: unknown;
        $isDefault: (path: string) => boolean;
        toObject: () => IConversation;
      })
    | null;
  lastErrorObject?: {
    updatedExisting?: boolean;
  };
};

export type SubagentThreadReadRecord = Pick<
  IConversation,
  | 'conversationId'
  | 'tenantId'
  | 'title'
  | 'agent_id'
  | 'updatedAt'
  | 'subagentThread'
  | 'subagentThreadLease'
> & {
  actorId?: string;
};

export type ParentSubagentThreadRecord = SubagentThreadReadRecord;

export type AgentEventActorCommitResult =
  | {
      status: 'committed';
      state: IAgentEventActorState;
      prunableCheckpoint?: IAgentEventActorCheckpoint;
    }
  | { status: 'stale'; state?: IAgentEventActorState };

export interface AgentEventActorSettlementAuthority {
  suspensionId: string;
  attempt: number;
  resumeAttemptId: string;
}

export interface AgentEventActorReconciliationStorageMetrics {
  pending: number;
  oldestPendingAgeSeconds: number;
}

const ARCHIVE_CONVERSATION_BATCH_SIZE = 500;
/**
 * How many chats of an archive-all batch take their retention at once. Fixed on purpose, like the
 * batch size and the project refresh beside it: it paces one request's own writes and changes
 * nothing about which chats are archived or how they are retained, so there is no behavior to
 * configure. Database load is already bounded by the connection pool (`MONGO_MAX_POOL_SIZE`, the
 * driver's 100 by default), and ten keeps one user's sweep from holding most of that pool.
 */
const ARCHIVE_RETENTION_CONCURRENCY = 10;
const PROJECT_STATS_REFRESH_CONCURRENCY = 10;
const PROJECT_STATS_REFRESH_MAX_PASSES = 2;
const PROJECT_DISCOVERY_MAX_ATTEMPTS = 3;

const subagentThreadReadRecord = (conversation: IConversation): SubagentThreadReadRecord => ({
  conversationId: conversation.conversationId,
  ...(conversation.tenantId == null ? {} : { tenantId: conversation.tenantId }),
  ...(conversation.title == null ? {} : { title: conversation.title }),
  ...(conversation.agent_id == null ? {} : { agent_id: conversation.agent_id }),
  ...(conversation.updatedAt == null ? {} : { updatedAt: conversation.updatedAt }),
  ...(conversation.subagentThread == null ? {} : { subagentThread: conversation.subagentThread }),
  ...(conversation.subagentThreadLease == null
    ? {}
    : { subagentThreadLease: conversation.subagentThreadLease }),
  ...(conversation.agentEventBinding?.actorId == null
    ? {}
    : { actorId: conversation.agentEventBinding.actorId }),
});

async function discoverProjectIds(
  Conversation: Model<IConversation>,
  filter: QueryFilter<IConversation>,
): Promise<string[]> {
  let lastError: unknown;
  for (let attempt = 0; attempt < PROJECT_DISCOVERY_MAX_ATTEMPTS; attempt++) {
    try {
      const currentProjectIds = await Conversation.distinct('chatProjectId', filter);
      return currentProjectIds.filter((projectId): projectId is string => Boolean(projectId));
    } catch (error) {
      lastError = error;
      logger.error('[archiveAllConvos] Conversations archived but project discovery failed', error);
    }
  }
  throw lastError;
}

/**
 * A project dropped here stays wrong forever: its chats are archived, so no retry of
 * archive-all can find them again to recompute against. The likeliest rejection is also
 * the most recoverable one, `refreshChatProjectStatsForUser` giving up after the project
 * changed under every compare-and-set attempt, so failures are collected and replayed
 * once the rest of the run has stopped competing with them.
 */
async function refreshChatProjectStatsInBatches(
  mongoose: typeof import('mongoose'),
  user: string,
  projectIds: Iterable<string>,
): Promise<void> {
  let pending = [...projectIds];
  for (let pass = 0; pass < PROJECT_STATS_REFRESH_MAX_PASSES && pending.length > 0; pass++) {
    const failed: string[] = [];
    for (let index = 0; index < pending.length; index += PROJECT_STATS_REFRESH_CONCURRENCY) {
      const batch = pending.slice(index, index + PROJECT_STATS_REFRESH_CONCURRENCY);
      const results = await Promise.allSettled(
        batch.map((projectId) => refreshChatProjectStatsForUser(mongoose, user, projectId)),
      );
      for (let resultIndex = 0; resultIndex < results.length; resultIndex++) {
        const result = results[resultIndex];
        if (result.status === 'rejected') {
          failed.push(batch[resultIndex]);
          logger.error(
            `[refreshChatProjectStatsInBatches] Failed to refresh project ${batch[resultIndex]}`,
            result.reason,
          );
        }
      }
    }
    pending = failed;
  }

  if (pending.length > 0) {
    logger.error(
      `[refreshChatProjectStatsInBatches] Left ${pending.length} project(s) unreconciled: ${pending.join(', ')}`,
    );
  }
}

type ArchiveCandidate = Pick<
  IConversation,
  '_id' | 'chatProjectId' | 'conversationId' | 'expiredAt' | 'tenantId'
>;

/** The retention an archive-all sweep gives the chats it archives, resolved once per sweep. */
type ArchiveRetention = { temporary: boolean; deadline: Date };

/** What every batch of one archive-all sweep shares. */
type ArchiveSweep = {
  user: string;
  filter: QueryFilter<IConversation>;
  archivedAt: Date;
  retention: ArchiveRetention | null;
};

/**
 * What the request's mode does to a chat it archives, mirroring `saveConvo`: under `all` a chat
 * without a deadline gets the general-chat one, under `ephemeral` a chat becomes temporary on the
 * temporary-chat deadline unless it already holds one. `null` when the mode leaves chats as they are.
 */
function resolveArchiveRetention(
  interfaceConfig?: AppConfig['interfaceConfig'],
): ArchiveRetention | null {
  const temporary = isForcedTemporaryRetention(interfaceConfig?.retentionMode);
  if (!temporary && interfaceConfig?.retentionMode !== RetentionMode.ALL) {
    return null;
  }
  try {
    return {
      temporary,
      deadline: temporary
        ? createTempChatExpirationDate(interfaceConfig)
        : createChatExpirationDate(interfaceConfig, false),
    };
  } catch (error) {
    logger.error('[archiveAllConvos] Error creating chat expiration date:', error);
    return { temporary, deadline: createFallbackRetentionDate() };
  }
}

/**
 * Runs `task` over `items`, a bounded slice at a time. Every task of a slice settles before a
 * failure is rethrown, so none is still writing once the sweep reports it.
 */
async function forEachInSlices<T>(items: T[], task: (item: T) => Promise<void>): Promise<void> {
  for (let index = 0; index < items.length; index += ARCHIVE_RETENTION_CONCURRENCY) {
    const results = await Promise.allSettled(
      items.slice(index, index + ARCHIVE_RETENTION_CONCURRENCY).map(task),
    );
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failure) {
      throw failure.reason;
    }
  }
}

export type ConversationTitleState = Pick<
  IConversation,
  'title' | 'titleSetByUser' | 'titleRevision'
>;

/** A conversation's code approval mode, and when its owner last chose it outside a turn. */
export interface StoredCodeApprovalMode {
  mode?: CodeApprovalMode;
  /** Epoch ms; absent when no choice was made outside a turn. */
  changedAt?: number;
}

type SaveConversationContext = {
  userId: string;
  isTemporary?: boolean;
  expiredAt?: Date;
  interfaceConfig?: AppConfig['interfaceConfig'];
  /** Approved title for this exact new session, including an error-only first turn. */
  initialSession?: { conversationId: string; title: string };
  /** New conversation expects an automatic title; stored on insert and cleared once titled or renamed. */
  titleDue?: boolean;
  /** A subscription fire must still be current at the first write, with this destination. */
  initialProject?: {
    id: string | null;
    conversationId: string;
    tenantId: string | null;
    verify: () => Promise<boolean>;
  };
  /** The project this request already opened for the user, so filing a new chat there needs no
   *  second access check. Set it only from a server-side access decision. */
  openedProjectId?: string;
};

type ConversationProjection = {
  /** Require this native message reference before returning the conversation. */
  requiredMessageRef?: string;
  chatPublicationTarget?: string;
  requiredChatTicket?: string;
  /** Omit message references from the MongoDB result, not from the stored conversation. */
  omitMessages?: boolean;
  /** Also read the turn context anchor (`select: false`). */
  contextAnchor?: boolean;
  /** Also read whether an automatic title is still owed (`select: false`). */
  titleDue?: boolean;
};

export interface ConversationMethods extends ReturnType<typeof createChatPublicationMethods> {
  getConvoFiles(conversationId: string, user?: string): Promise<string[]>;
  searchConversation(
    conversationId: string,
    fieldsToSelect?: string | null,
  ): Promise<IConversation | null>;
  saveConvo(
    ctx: SaveConversationContext,
    data: { conversationId: string; newConversationId?: string; [key: string]: unknown },
    metadata?: ConversationProjection & {
      context?: string;
      unsetFields?: Record<string, number>;
      noUpsert?: boolean;
      createdAtOnInsert?: Date;
      preserveUpdatedAt?: boolean;
      /** `initial` names only the conversation this save creates; a stored one keeps its title. */
      titleSource?: 'manual' | 'generated' | 'initial';
      /** Same-tenant persisted agent already resolved by the request layer. */
      initialAgentId?: string | null;
      /** `_id`s of messages this save just wrote. When present, they are appended with
       *  `$addToSet` and the O(n) read-and-rewrite of the `messages` array is skipped;
       *  every save without this option still rebuilds the array from the database. */
      /** Casts plain string ids, so callers outside this package need not name the id type. */
      appendMessageIds?: Array<Types.ObjectId | string>;
      chatPublication?: ChatPublication;
      /** Completes a background response. `fresh` fills the placeholder `target`; otherwise
       *  `target` is the stored chat, written only while it is unchanged since `updatedAt`. */
      responsePublication?: {
        token: string;
        target: string;
        fresh: boolean;
        updatedAt?: Date | null;
        /** The chat counts membership changes, so a running history rebuild must notice this. */
        tracked?: boolean;
      };
      /** Advance the reply version and clear the catch-up after persisting an assistant reply. */
      stampReply?: boolean;
      /** A chat that this save creates has yet to start: no turn of an agent comes with it. */
      startsLater?: boolean;
      /** Durable messageId paired atomically with a reply stamp. */
      replyMessageId?: string;
    },
  ): Promise<IConversation | { message: string } | null>;
  /**
   * Stamps forced-temporary retention onto an existing conversation and, optionally, some of its
   * messages, for writes that bypass the retention-aware save path. Reuses the stored deadline
   * rather than opening a new window, never upserts, never rewrites `messages`, and releases the
   * conversation's bookmark counts exactly once when it stops being visible.
   */
  stampForcedRetention(
    ctx: { userId: string; interfaceConfig?: AppConfig['interfaceConfig'] },
    target: { conversationId: string; messageIds?: string[] },
    proposed?: Date,
  ): Promise<Date | undefined>;
  setConvoCodeApprovalMode(
    user: string,
    conversationId: string,
    mode: CodeApprovalMode,
  ): Promise<void>;
  /**
   * Records the owner's choice made outside a turn, stamped so a turn already running reads it
   * and its own later writes leave it in place. False when the caller owns no such conversation.
   */
  changeConvoCodeApprovalMode(
    user: string,
    conversationId: string,
    mode: CodeApprovalMode,
  ): Promise<boolean>;
  /** The stored mode and when the owner last changed it outside a turn. */
  getConvoCodeApprovalMode(user: string, conversationId: string): Promise<StoredCodeApprovalMode>;
  /**
   * Records a turn's mode unless the owner changed it at or after `since` (epoch ms), so a
   * turn's late write never undoes a choice made while it ran. True when the mode was written.
   */
  recordTurnCodeApprovalMode(
    user: string,
    conversationId: string,
    mode: CodeApprovalMode,
    since: number,
  ): Promise<boolean>;
  setConvoPinned(
    user: string,
    conversationId: string,
    pinned: boolean,
  ): Promise<IConversation | null>;
  getConvoExcludedFiles(conversationId: string, user?: string): Promise<string[]>;
  /** Marks the channel thread a conversation came from; false when it carries a mark already. */
  stampConvoChannel(
    user: string,
    conversationId: string,
    channel: TConversationChannel,
  ): Promise<boolean>;
  setConvoFileExclusion(
    user: string,
    conversationId: string,
    fileIds: string[],
    excluded: boolean,
  ): Promise<FileExclusionResult>;
  appendConvoMessageReference(
    user: string,
    conversationId: string,
    messageId: string,
  ): Promise<IConversation | null>;
  getConvoCodeEnvironmentDecision(
    user: string,
    conversationId: string,
  ): Promise<Pick<
    IConversation,
    'conversationId' | 'codeEnvironmentMode' | 'codeWorkspaces' | 'codeEnvironmentRevision'
  > | null>;
  reserveConvoLaneGitSeq(user: string, conversationId: string): Promise<number | null>;
  getConvoLaneContext(user: string, conversationId: string): Promise<ConvoLaneContext | null>;
  setConvoLaneGit(input: {
    user: string;
    conversationId: string;
    laneGit: Pick<NonNullable<IConversation['laneGit']>, 'branch' | 'head'>;
    repo?: string;
    /** A pull request the command's output linked to; replaces the one recorded for the lane. */
    pullRequest?: number;
    /** Reserved with `reserveConvoLaneGitSeq` when the command settled. */
    seq: number;
    /** The workspace the command ran in; the write applies only while the chat is still on it. */
    workspace?: {
      environmentId: string;
      workspaceId: string;
      required?: boolean;
      /** The attachment epoch read when the tool was created; see `getConvoLaneContext`. */
      epoch?: number;
    };
  }): Promise<boolean>;
  getConvoLaneGit(
    user: string,
    conversationId: string,
  ): Promise<Omit<NonNullable<IConversation['laneGit']>, 'seq'> | null>;
  /** The anchor of the user's conversation's first context segment, or null when none is stored. */
  getConvoContextAnchor(user: string, conversationId: string): Promise<IContextEntry[] | null>;
  /**
   * Stores the anchor of the conversation's first context segment. A stored anchor is never
   * replaced: concurrent first turns cannot move one in use.
   * @returns whether the conversation now holds an anchor; false while it does not exist
   */
  setConvoContextAnchor(input: {
    user: string;
    conversationId: string;
    anchor: IContextEntry[];
  }): Promise<boolean>;
  getListedChatIds(user: string, ids: string[], tenantId?: string): Promise<string[]>;
  getConvosLaneGit(
    user: string,
    conversationIds: string[],
  ): Promise<Array<{ conversationId: string; laneGit: ConvoLaneGitView }>>;
  addConvoToolApprovalAllows(input: {
    user: string;
    conversationId: string;
    toolNames: string[];
    max: number;
  }): Promise<boolean>;
  readScheduleRetryCodeEnvironmentDecision(scope: {
    user: string;
    tenantId: string | null;
    conversationId: string;
  }): Promise<Pick<
    IConversation,
    'conversationId' | 'codeEnvironmentMode' | 'codeWorkspaces' | 'codeAttachmentEpoch'
  > | null>;
  readAdmittedConvoCodeEnvironmentDecision(
    user: string,
    conversationId: string,
  ): Promise<Pick<
    IConversation,
    'conversationId' | 'codeEnvironmentMode' | 'codeWorkspaces' | 'codeAttachmentEpoch'
  > | null>;
  replaceConvoCodeEnvironmentDecision(
    params: {
      user: string;
      conversationId: string;
      expected: Pick<
        IConversation,
        'codeEnvironmentMode' | 'codeWorkspaces' | 'codeEnvironmentRevision'
      >;
    } & (
      | {
          codeEnvironmentMode: 'attached';
          codeWorkspaces: NonNullable<IConversation['codeWorkspaces']>;
        }
      | { codeEnvironmentMode: 'without_attached'; codeWorkspaces?: undefined }
    ),
  ): Promise<IConversation | null>;
  bulkSaveConvos(
    conversations: Array<Record<string, unknown>>,
    importDigest?: string,
  ): Promise<unknown>;
  getConvosByCursor(
    user: string,
    options?: {
      cursor?: string | null;
      limit?: number;
      isArchived?: boolean;
      pinned?: boolean;
      tags?: string[];
      search?: string;
      sortBy?: string;
      sortDirection?: string;
      projectId?: string;
      updatedAfter?: Date;
      createdAfter?: Date;
      endpoints?: string[];
      hasFiles?: boolean;
      sharedOnly?: boolean;
    },
  ): Promise<{ conversations: IConversation[]; nextCursor: string | null }>;
  getConvosQueried(
    user: string,
    convoIds: Array<{ conversationId: string }> | null,
    cursor?: string | null,
    limit?: number,
  ): Promise<{
    conversations: IConversation[];
    nextCursor: string | null;
    convoMap: Record<string, unknown>;
  }>;
  getConvo(
    user: string,
    conversationId: string,
    options?: ConversationProjection,
  ): Promise<IConversation | null>;
  getSessionStartState(
    user: string,
    conversationId: string,
  ): Promise<Pick<IConversation, 'sessionStarted' | 'isTemporary' | 'expiredAt'> | null>;
  /** Whether the start of the chat is still due. True for one caller only, and only once. */
  claimSessionStart(user: string, conversationId: string): Promise<boolean>;
  /** Keeps what plugins said as the chat started. `findStartNotes` reads it. */
  saveStartNotes(user: string, conversationId: string, notes: PluginNote[]): Promise<void>;
  getConvoForDisplay(
    user: string,
    conversationId: string,
  ): Promise<(IConversation & { messageDeletionLocked?: boolean }) | null>;
  getConvoTitleState(user: string, conversationId: string): Promise<ConversationTitleState | null>;
  getSubagentThreadForParent(input: {
    user: string;
    parentConversationId: string;
    conversationId: string;
    tenantId?: string;
  }): Promise<SubagentThreadReadRecord | null>;
  listSubagentThreadsForParent(input: {
    user: string;
    parentConversationId: string;
    tenantId?: string;
    limit: number;
  }): Promise<ParentSubagentThreadRecord[]>;
  getAgentEventBinding(input: {
    user: string;
    bindingId: string;
    sourceKeyId: string;
    tenantId?: string;
  }): Promise<IAgentEventBindingRecord | null>;
  getOwnedAgentEventBinding(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
  }): Promise<IAgentEventBindingRecord | null>;
  getAgentEventActorSnapshot(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
  }): Promise<IAgentEventActorSnapshot | undefined>;
  commitAgentEventActorState(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    invocationId: string;
    action: IAgentEventActorReconciliation['action'];
    expected?: IAgentEventActorState;
    expectedEpoch: number;
    checkpoint: IAgentEventActorCheckpoint;
    contextFingerprint?: IAgentEventActorState['contextFingerprint'];
    skillManifest?: IAgentEventActorState['skillManifest'];
    discoveredToolNames?: IAgentEventActorState['discoveredToolNames'];
    summary?: IAgentEventActorState['summary'];
    contextMeta?: IAgentEventActorState['contextMeta'];
    compactionSemanticIndex?: IAgentEventActorState['compactionSemanticIndex'];
    settlementAuthority?: AgentEventActorSettlementAuthority;
  }): Promise<AgentEventActorCommitResult>;
  storeAgentEventActorSuspension(input: {
    expectedEpoch?: number;
    user: string;
    conversationId: string;
    tenantId?: string;
    suspension: IAgentEventActorSuspensionEvidence;
    kind?: 'human_decision' | 'internal_completion';
    appliedAction?: { toolName: string; toolCallId?: string };
    handlingGenerationCreatedAt?: number;
    actionId: string;
    jobCreatedAt: number;
    /** The segment applied its expected action before publishing this successor pause. */
    invalidateHead?: boolean;
    previous?: AgentEventActorSettlementAuthority;
  }): Promise<{ status: 'stored' | 'stale' }>;
  claimAgentEventActorSuspension(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    suspensionId: string;
    attempt: number;
    actionId: string;
    jobCreatedAt: number;
    resumeAttemptId: string;
  }): Promise<{ status: 'claimed' | 'stale' }>;
  settleAgentEventActorSuspension(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    suspensionId: string;
    attempt: number;
    resumeAttemptId: string;
    invocationId: string;
    checkpoint: IAgentEventActorReconciliation['checkpoint'];
  }): Promise<{ status: 'settled' | 'stale' }>;
  cancelAgentEventActorSuspension(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    suspensionId: string;
    attempt: number;
    invocationId: string;
    checkpoint: IAgentEventActorReconciliation['checkpoint'];
    /** Exact orphaned resume claim proven not to have entered provider execution. */
    claimedResumeAttemptId?: string;
  }): Promise<{ status: 'cancelled' | 'stale' }>;
  beginAgentEventActorLegacyTurn(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    token: string;
  }): Promise<boolean>;
  completeAgentEventActorLegacyTurn(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    token: string;
  }): Promise<boolean>;
  recordAgentEventActorReconciliation(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    reconciliation: IAgentEventActorReconciliation;
  }): Promise<boolean>;
  resolveAgentEventActorReconciliation(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    invocationId: string;
    checkpoint: IAgentEventActorReconciliation['checkpoint'];
    expectedActionAdmitted?: boolean;
    resolution:
      | 'checkpoint_verified'
      | 'action_compensated'
      | 'history_repaired'
      | 'invocation_abandoned';
  }): Promise<boolean>;
  clearAgentEventActorReconciliation(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    invocationId: string;
    checkpoint: IAgentEventActorReconciliation['checkpoint'];
    resolution: 'checkpoint_verified' | 'action_compensated' | 'history_repaired';
  }): Promise<boolean>;
  getAgentEventActorReconciliationStorageMetrics(
    now: Date,
  ): Promise<AgentEventActorReconciliationStorageMetrics>;
  expireLegacyAgentEventActorReceipts(
    now: Date,
    limit?: number,
    activity?: { found: boolean },
  ): Promise<number>;
  reserveSubagentThread(input: {
    user: string;
    conversationId: string;
    conversation: Partial<IConversation>;
    tenantId?: string;
  }): Promise<ISubagentThreadReservation>;
  acquireSubagentThreadLease(input: {
    user: string;
    conversationId: string;
    token: string;
    taskId: string;
    now: Date;
    expiresAt: Date;
    tenantId?: string;
  }): Promise<boolean>;
  renewSubagentThreadLease(input: {
    user: string;
    conversationId: string;
    token: string;
    now: Date;
    expiresAt: Date;
    tenantId?: string;
  }): Promise<boolean>;
  releaseSubagentThreadLease(input: {
    user: string;
    conversationId: string;
    token: string;
    tenantId?: string;
  }): Promise<boolean>;
  countActiveSubagentThreadLeases(input: {
    user: string;
    now: Date;
    tenantId?: string;
  }): Promise<number>;
  listActiveSubagentThreadLeases(input: {
    user: string;
    now: Date;
    tenantId?: string;
  }): Promise<IActiveSubagentThreadLease[]>;
  getConvoOwnership(
    user: string,
    conversationId: string,
    tenantId?: string | null,
  ): Promise<Pick<
    IConversation,
    | 'user'
    | 'tenantId'
    | 'subagentThread'
    | 'messageHistoryRevision'
    | 'playgroundSequence'
    | 'playgroundPublication'
  > | null>;
  getConvoRetention(
    user: string,
    conversationId: string,
  ): Promise<Pick<IConversation, 'expiredAt' | 'isTemporary'> | null>;
  getConvoTitle(user: string, conversationId: string): Promise<string | null>;
  markConvoSeen(
    user: string,
    conversationId: string,
    observedResponseAt?: Date,
  ): Promise<{ modified: boolean }>;
  markConvoUnread(
    user: string,
    conversationId: string,
  ): Promise<{
    modified: boolean;
    lastResponseAt?: Date;
    lastResponseMessageId?: string;
    lastResponseIsManual?: boolean;
    isMarkedUnread?: boolean;
  }>;
  stampConvoLastResponse(
    user: string,
    conversationId: string,
    responseMessageId: string,
  ): Promise<{ lastResponseAt: Date; lastResponseMessageId: string; updatedAt?: Date } | null>;
  deleteConvos(
    user: string,
    filter: QueryFilter<IConversation>,
    options?: {
      beforeWave?: (conversationIds: string[]) => Promise<void>;
      beforeDelete?: (conversationIds: string[]) => Promise<void>;
      allowEmpty?: boolean;
    },
  ): Promise<DeleteResult & { messages: DeleteResult; conversationIds: string[] }>;
  /** Applies the request's retention mode to each chat it archives, as archiving one chat does. */
  archiveAllConvos(
    user: string,
    interfaceConfig?: AppConfig['interfaceConfig'],
  ): Promise<{ archivedCount: number }>;
}

export interface ConversationMethodDeps
  extends Pick<MessageMethods, 'getMessages' | 'deleteMessages'>,
    FixedScheduleWrites {
  /**
   * The transactional finisher of earlier releases, kept so the mixed-version spec can play it;
   * no production caller.
   */
  saveSession?: ClientSession;
  /** Acknowledge the conversation write only once it survives a failover. */
  durable?: boolean;
  searchMessages?: MessageMethods['searchMessages'];
  deleteAgentQueuedTurns?: (
    user: string,
    conversations: Array<{ conversationId: string; tenantId?: string; allTenants?: true }>,
  ) => Promise<void>;
  eraseAgentTriggerDeliveryConversationResults?: (
    user: string,
    conversationIds: string[],
  ) => Promise<void>;
  prepareAgentTriggerConversationResultErasure?: (
    user: string,
    conversationIds: string[],
  ) => Promise<void>;
  /** Whether the deployment serves shared links; omitted means enabled. */
  allowSharedLinks?: boolean;
  /** Decides which projects a user may file chats in; omitted, groups are read uncached. */
  projectAccess?: Pick<ChatProjectAccessMethods, 'filterFilingProjects'>;
}

export function createConversationMethods(
  mongoose: typeof import('mongoose'),
  deps?: ConversationMethodDeps,
): ConversationMethods {
  const retainResponses = createResponseRetention(mongoose, deps?.saveSession);
  const { convertToTemporary, stampForcedRetention } = createConversationRetention(
    mongoose,
    deps?.saveSession,
    deps,
  );
  const allowSharedLinks = deps?.allowSharedLinks !== false;
  const projectAccess = deps?.projectAccess ?? createChatProjectAccessMethods(mongoose);
  const prepareResponseReplacement = createResponseConversationReplacement(mongoose);
  let legacyReceiptExpiryCursor: Types.ObjectId | undefined;

  /**
   * Stamps a real assistant reply with a strictly increasing server value.
   *
   * The read and write are a classic compare-and-set pair so this remains compatible with
   * DocumentDB: concurrent writers that read the same value retry against the winner and use
   * `max(now, previous + 1ms, updatedAt + 1ms)`. Advancing both versions makes the reply itself
   * distinguishable from a metadata-only promotion. Only a successful write supplies a stamp.
   */
  async function stampReplyWithCas(
    Conversation: Model<IConversation>,
    filter: QueryFilter<IConversation>,
    responseMessageId: string,
    projection?: Record<string, 0 | 1>,
    seed?: ReplyDates,
  ): Promise<{ stamp: Date; conversation: Partial<IConversation> } | null> {
    const replyFilter = { ...filter, isTemporary: { $ne: true } };
    for (;;) {
      // A missed comparison invalidates the saved dates. Every retry reads the winner.
      const current =
        seed ??
        (await Conversation.findOne(replyFilter)
          .select({ lastResponseAt: 1, updatedAt: 1 })
          .lean<ReplyDates | null>());
      seed = undefined;
      if (!current) {
        return null;
      }
      const previous = current.lastResponseAt;
      const latestActivity =
        current.updatedAt && (!previous || current.updatedAt > previous)
          ? current.updatedAt
          : previous;
      const stamp = nextMonotonicStamp(latestActivity);
      const casFilter: QueryFilter<IConversation> =
        previous == null
          ? {
              ...replyFilter,
              updatedAt: current.updatedAt ?? null,
              $or: [{ lastResponseAt: null }, { lastResponseAt: { $exists: false } }],
            }
          : { ...replyFilter, lastResponseAt: previous, updatedAt: current.updatedAt ?? null };
      const stamped = await Conversation.findOneAndUpdate(
        casFilter,
        {
          $set: {
            lastResponseAt: stamp,
            lastResponseMessageId: responseMessageId,
            isMarkedUnread: false,
            lastSeenAt: new Date(UNSEEN_REPLY_WATERMARK),
          },
          $unset: { lastResponseIsManual: '' },
          $max: { updatedAt: stamp },
        },
        { returnDocument: 'after', projection, timestamps: false },
      ).lean<Partial<IConversation> | null>();
      if (stamped) {
        return { stamp, conversation: stamped };
      }
    }
  }
  async function generationFilter(user: string, conversationId: string) {
    const fence = getGenerationWrites();
    if (!fence || fence.user !== user || fence.conversationId !== conversationId) return {};
    const target = await createGenerationFenceStorage(mongoose).reserveConversation(
      fence,
      fence.epoch,
    );
    return target ? { _id: target.id, generationWriteEpoch: fence.epoch } : null;
  }

  function getMessageMethods() {
    if (!deps) {
      throw new Error('Message methods not injected into conversation methods');
    }
    return deps;
  }

  function getVisibleConversationRetentionFilter(): QueryFilter<IConversation> {
    return buildRetentionVisibilityFilter<IConversation>();
  }

  /** Child threads are durable execution records, not user-navigable conversations. */
  function getHumanConversationFilter(): QueryFilter<IConversation> {
    return { subagentThread: { $exists: false } };
  }

  /**
   * Searches for a conversation by conversationId and returns a lean document with only conversationId and user.
   */
  /** `fieldsToSelect: null` returns the full document so one read can serve the whole request. */
  async function searchConversation(
    conversationId: string,
    fieldsToSelect: string | null = 'conversationId user',
  ) {
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      return await Conversation.findOne({ conversationId }, fieldsToSelect).lean<IConversation>();
    } catch (error) {
      logger.error('[searchConversation] Error searching conversation', error);
      throw new Error('Error searching conversation');
    }
  }

  /**
   * Retrieves a single conversation for a given user and conversation ID.
   */
  async function getConvo(user: string, conversationId: string, options?: ConversationProjection) {
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      const projection = `${options?.omitMessages ? '-messages ' : ''}+sessionStarted${
        options?.contextAnchor ? ' +contextAnchor' : ''
      }${options?.titleDue ? ' +titleDue' : ''}`;
      return await Conversation.findOne(
        {
          user,
          conversationId,
          ...(options?.requiredMessageRef && { messages: options.requiredMessageRef }),
          ...(options?.chatPublicationTarget && { _id: options.chatPublicationTarget }),
          ...(options?.requiredChatTicket && { chatPublishedTickets: options.requiredChatTicket }),
        },
        projection,
      ).lean<IConversation>();
    } catch (error) {
      logger.error('[getConvo] Error getting single conversation', error);
      throw new Error('Error getting single conversation');
    }
  }

  async function getSessionStartState(user: string, conversationId: string) {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    return Conversation.findOne({ user, conversationId })
      .select('sessionStarted isTemporary expiredAt -_id')
      .lean<Pick<IConversation, 'sessionStarted' | 'isTemporary' | 'expiredAt'>>();
  }

  async function claimSessionStart(user: string, conversationId: string): Promise<boolean> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const result = await Conversation.updateOne(
      { user, conversationId, startDue: true },
      { $unset: { startDue: '' } },
      { timestamps: false },
    );
    return result.modifiedCount === 1;
  }

  async function saveStartNotes(
    user: string,
    conversationId: string,
    notes: PluginNote[],
  ): Promise<void> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    await Conversation.updateOne(
      { user, conversationId },
      { $set: { startNotes: notes } },
      { timestamps: false },
    );
  }

  /** Expose the history-edit capability without returning private actor state to the browser. */
  async function getConvoForDisplay(user: string, conversationId: string) {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const stored = await Conversation.findOne({ user, conversationId })
      .select('+agentEventActor +agentEventActorSuspension')
      .lean<IConversation>();
    if (!stored) return null;
    const { agentEventActor, agentEventActorSuspension } = stored;
    delete stored.agentEventActor;
    delete stored.agentEventActorSuspension;
    const locked =
      agentEventActor?.checkpoint != null ||
      agentEventActor?.summary != null ||
      (agentEventActorSuspension != null && agentEventActorSuspension.status !== 'closed');
    return locked ? Object.assign(stored, { messageDeletionLocked: true }) : stored;
  }

  async function getConvoTitleState(
    user: string,
    conversationId: string,
  ): Promise<ConversationTitleState | null> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    return Conversation.findOne({ user, conversationId })
      .select('title titleSetByUser titleRevision -_id')
      .lean<ConversationTitleState>();
  }

  /** Resolves a child only through its owning parent and includes its private live lease. */
  async function getSubagentThreadForParent(input: {
    user: string;
    parentConversationId: string;
    conversationId: string;
    tenantId?: string;
  }): Promise<SubagentThreadReadRecord | null> {
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      const conversation = await Conversation.findOne({
        user: input.user,
        conversationId: input.conversationId,
        'subagentThread.parentConversationId': input.parentConversationId,
        ...subagentLeaseTenantFilter(input.tenantId),
        ...activeExpirationFilter<IConversation>(),
      })
        .select(
          'conversationId tenantId title agent_id updatedAt subagentThread +subagentThreadLease +agentEventBinding',
        )
        .lean<IConversation>();
      if (conversation == null) return null;
      return subagentThreadReadRecord(conversation);
    } catch (error) {
      logger.error('[getSubagentThreadForParent] Error getting child conversation', error);
      throw new Error('Error getting child conversation');
    }
  }

  /**
   * Lists bounded child metadata through immutable parent lineage. Private
   * event-delivery records are collapsed to actor identity inside this Module.
   */
  async function listSubagentThreadsForParent(input: {
    user: string;
    parentConversationId: string;
    tenantId?: string;
    limit: number;
  }): Promise<ParentSubagentThreadRecord[]> {
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      const conversations = await Conversation.find({
        user: input.user,
        'subagentThread.parentConversationId': input.parentConversationId,
        ...subagentLeaseTenantFilter(input.tenantId),
        ...activeExpirationFilter<IConversation>(),
      })
        .select(
          'conversationId tenantId title agent_id updatedAt subagentThread +subagentThreadLease +agentEventBinding',
        )
        .sort({ updatedAt: -1, conversationId: 1, _id: 1 })
        .limit(input.limit)
        .lean<IConversation[]>();
      return conversations.map(subagentThreadReadRecord);
    } catch (error) {
      logger.error('[listSubagentThreadsForParent] Error listing child conversations', error);
      throw new Error('Error listing child conversations');
    }
  }

  async function findAgentEventBinding(
    target: QueryFilter<IConversation>,
    tenantId?: string,
  ): Promise<IAgentEventBindingRecord | null> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const conversation = await Conversation.findOne({
      ...target,
      ...subagentLeaseTenantFilter(tenantId),
      ...activeExpirationFilter<IConversation>(),
    })
      .select(
        'conversationId agent_id tenantId isTemporary expiredAt subagentThread +agentEventBinding',
      )
      .lean<IConversation>();
    if (
      conversation?.agentEventBinding == null ||
      conversation.subagentThread == null ||
      typeof conversation.agent_id !== 'string'
    ) {
      return null;
    }
    return {
      conversationId: conversation.conversationId,
      agentId: conversation.agent_id,
      ...(conversation.tenantId == null ? {} : { tenantId: conversation.tenantId }),
      ...(conversation.isTemporary == null ? {} : { isTemporary: conversation.isTemporary }),
      ...(conversation.expiredAt == null ? {} : { expiredAt: conversation.expiredAt }),
      binding: conversation.agentEventBinding,
      lineage: conversation.subagentThread,
    };
  }

  /** Resolves an event target only when the API key, owner, and tenant all match. */
  async function getAgentEventBinding(input: {
    user: string;
    bindingId: string;
    sourceKeyId: string;
    tenantId?: string;
  }): Promise<IAgentEventBindingRecord | null> {
    return findAgentEventBinding(
      {
        user: input.user,
        'agentEventBinding.bindingId': input.bindingId,
        'agentEventBinding.sourceKeyId': input.sourceKeyId,
      },
      input.tenantId,
    );
  }

  /**
   * Resolves the binding of a conversation for the person who owns it, who has no API key to name.
   * `getConvo` leaves the binding out, so a conversation it returns never shows that it is bound.
   */
  async function getOwnedAgentEventBinding(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
  }): Promise<IAgentEventBindingRecord | null> {
    return findAgentEventBinding(
      { user: input.user, conversationId: input.conversationId },
      input.tenantId,
    );
  }

  function readableActorSuspension(
    suspension: IConversation['agentEventActorSuspension'],
  ): IAgentEventActorSnapshot['suspension'] {
    if (suspension == null) return null;
    if (suspension.status === 'pending_owned') return { ...suspension, status: 'pending' };
    if (suspension.status === 'claimed_owned') return { ...suspension, status: 'claimed' };
    return suspension;
  }

  /** Reads the private actor head and every fail-closed reconciliation marker. */
  async function getAgentEventActorSnapshot(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
  }): Promise<IAgentEventActorSnapshot | undefined> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const conversation = await Conversation.findOne({
      user: input.user,
      conversationId: input.conversationId,
      subagentThread: { $exists: true },
      agentEventBinding: { $exists: true },
      ...subagentLeaseTenantFilter(input.tenantId),
      ...activeExpirationFilter<IConversation>(),
    })
      .select(
        '+agentEventActor +agentEventActorReconciliations +agentEventActorEpoch +agentEventActorLegacyTurn +agentEventActorSuspension',
      )
      .lean<IConversation>();
    return conversation == null
      ? undefined
      : {
          state: conversation.agentEventActor ?? null,
          reconciliations: conversation.agentEventActorReconciliations ?? [],
          legacyTurn: conversation.agentEventActorLegacyTurn ?? null,
          suspension: readableActorSuspension(conversation.agentEventActorSuspension),
          epoch: conversation.agentEventActorEpoch ?? 0,
        };
  }

  /** Publishes one SDK-issued suspension, or atomically replaces its exact claimed predecessor. */
  async function storeAgentEventActorSuspension(input: {
    expectedEpoch?: number;
    user: string;
    conversationId: string;
    tenantId?: string;
    suspension: IAgentEventActorSuspensionEvidence;
    kind?: 'human_decision' | 'internal_completion';
    appliedAction?: { toolName: string; toolCallId?: string };
    handlingGenerationCreatedAt?: number;
    actionId: string;
    jobCreatedAt: number;
    invalidateHead?: boolean;
    previous?: AgentEventActorSettlementAuthority;
  }): Promise<{ status: 'stored' | 'stale' }> {
    validateAgentEventActorSuspension(
      input.conversationId,
      input.suspension,
      input.actionId,
      input.jobCreatedAt,
      input.previous,
    );
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const predecessor: QueryFilter<IConversation> =
      input.previous == null
        ? {
            $or: [
              { agentEventActorSuspension: { $exists: false } },
              { 'agentEventActorSuspension.status': 'closed' },
            ],
          }
        : {
            'agentEventActorSuspension.status': { $in: ['claimed', 'claimed_owned'] },
            'agentEventActorSuspension.suspension.suspensionId': input.previous.suspensionId,
            'agentEventActorSuspension.suspension.attempt': input.previous.attempt,
            'agentEventActorSuspension.resumeAttemptId': input.previous.resumeAttemptId,
          };
    const ownership = {
      messageDeletionInProgress: null,
      playgroundPublication: null,
      agentEventActorEpoch: input.expectedEpoch || null,
      user: input.user,
      conversationId: input.conversationId,
      subagentThread: { $exists: true },
      agentEventBinding: { $exists: true },
      agentEventActorReconciliations: {
        $elemMatch: {
          invocationId: input.suspension.invocation.invocationId,
          status: 'invocation_pending',
        },
      },
      ...subagentLeaseTenantFilter(input.tenantId),
      ...activeExpirationFilter<IConversation>(),
      ...predecessor,
    };
    const suspension = {
      suspension: input.suspension,
      kind: input.kind ?? 'human_decision',
      ...(input.appliedAction == null ? {} : { appliedAction: input.appliedAction }),
      handlingGenerationCreatedAt: input.handlingGenerationCreatedAt ?? input.jobCreatedAt,
      actionId: input.actionId,
      jobCreatedAt: input.jobCreatedAt,
      status: 'pending_owned' as const,
      observedAt: new Date(),
    };
    const storeUpdate = {
      $set: {
        agentEventActorSuspension: suspension,
        ...(input.invalidateHead === true ? { 'agentEventActor.requiresColdStart': true } : {}),
      },
    };
    let stored = await Conversation.findOneAndUpdate(
      {
        ...ownership,
        ...(input.invalidateHead === true ? { agentEventActor: { $exists: true } } : {}),
      },
      storeUpdate,
      { returnDocument: 'before', timestamps: false },
    )
      .select('_id')
      .lean<IConversation>();
    /** A headless actor is already guaranteed to cold-start; publish the
     * successor without manufacturing a partial canonical state. */
    if (stored == null && input.invalidateHead === true) {
      stored = await Conversation.findOneAndUpdate(
        { ...ownership, agentEventActor: { $exists: false } },
        {
          $set: {
            agentEventActorSuspension: suspension,
          },
        },
        { returnDocument: 'before', timestamps: false },
      )
        .select('_id')
        .lean<IConversation>();
    }
    return { status: stored == null ? 'stale' : 'stored' };
  }

  /** One resume attempt wins the canonical Conversation-side suspension fence. */
  async function claimAgentEventActorSuspension(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    suspensionId: string;
    attempt: number;
    actionId: string;
    jobCreatedAt: number;
    resumeAttemptId: string;
  }): Promise<{ status: 'claimed' | 'stale' }> {
    if (
      input.suspensionId.length === 0 ||
      !Number.isSafeInteger(input.attempt) ||
      input.attempt < 0 ||
      input.actionId.length === 0 ||
      !Number.isSafeInteger(input.jobCreatedAt) ||
      input.jobCreatedAt < 0 ||
      input.resumeAttemptId.length === 0
    ) {
      throw new Error('Event actor suspension claim is invalid');
    }
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const claimed = await Conversation.findOneAndUpdate(
      {
        user: input.user,
        conversationId: input.conversationId,
        subagentThread: { $exists: true },
        agentEventBinding: { $exists: true },
        'agentEventActorSuspension.status': { $in: ['pending', 'pending_owned'] },
        'agentEventActorSuspension.suspension.suspensionId': input.suspensionId,
        'agentEventActorSuspension.suspension.attempt': input.attempt,
        'agentEventActorSuspension.actionId': input.actionId,
        'agentEventActorSuspension.jobCreatedAt': input.jobCreatedAt,
        ...subagentLeaseTenantFilter(input.tenantId),
        ...activeExpirationFilter<IConversation>(),
      },
      {
        $set: {
          'agentEventActorSuspension.status': 'claimed_owned',
          'agentEventActorSuspension.resumeAttemptId': input.resumeAttemptId,
          'agentEventActorSuspension.observedAt': new Date(),
        },
        $unset: {
          'agentEventActorSuspension.outcome': 1,
          'agentEventActorSuspension.closedAt': 1,
        },
      },
      { returnDocument: 'before', timestamps: false },
    )
      .select('_id')
      .lean<IConversation>();
    return { status: claimed == null ? 'stale' : 'claimed' };
  }

  /** Closes a claimed no-action suspension while retaining one bounded retry receipt. */
  async function settleAgentEventActorSuspension(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    suspensionId: string;
    attempt: number;
    resumeAttemptId: string;
    invocationId: string;
    checkpoint: IAgentEventActorReconciliation['checkpoint'];
  }): Promise<{ status: 'settled' | 'stale' }> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const settled = await Conversation.findOneAndUpdate(
      {
        user: input.user,
        conversationId: input.conversationId,
        'agentEventActorSuspension.status': { $in: ['claimed', 'claimed_owned'] },
        'agentEventActorSuspension.suspension.suspensionId': input.suspensionId,
        'agentEventActorSuspension.suspension.attempt': input.attempt,
        'agentEventActorSuspension.resumeAttemptId': input.resumeAttemptId,
        agentEventActorReconciliations: {
          $elemMatch: {
            invocationId: input.invocationId,
            status: 'invocation_pending',
            'checkpoint.threadId': input.checkpoint.threadId,
            'checkpoint.checkpointNs': input.checkpoint.checkpointNs,
            ...(input.checkpoint.checkpointId == null
              ? { 'checkpoint.checkpointId': { $exists: false } }
              : { 'checkpoint.checkpointId': input.checkpoint.checkpointId }),
          },
        },
        ...subagentLeaseTenantFilter(input.tenantId),
      },
      {
        $set: {
          'agentEventActorSuspension.status': 'closed',
          'agentEventActorSuspension.outcome': 'settled',
          'agentEventActorSuspension.closedAt': new Date(),
          'agentEventActorSuspension.observedAt': new Date(),
        },
        $pull: {
          agentEventActorReconciliations: {
            invocationId: input.invocationId,
            status: 'invocation_pending',
            'checkpoint.threadId': input.checkpoint.threadId,
            'checkpoint.checkpointNs': input.checkpoint.checkpointNs,
            ...(input.checkpoint.checkpointId == null
              ? { 'checkpoint.checkpointId': { $exists: false } }
              : { 'checkpoint.checkpointId': input.checkpoint.checkpointId }),
          },
        },
      },
      { returnDocument: 'before', timestamps: false },
    )
      .select('_id')
      .lean<IConversation>();
    if (settled != null) {
      return { status: 'settled' };
    }
    const snapshot = await getAgentEventActorSnapshot(input);
    return snapshot?.suspension?.status === 'closed' &&
      snapshot.suspension.outcome === 'settled' &&
      snapshot.suspension.suspension.suspensionId === input.suspensionId &&
      snapshot.suspension.suspension.attempt === input.attempt &&
      snapshot.suspension.resumeAttemptId === input.resumeAttemptId
      ? { status: 'settled' }
      : { status: 'stale' };
  }

  /** Cancellation races resume through the same current-suspension predicate. */
  async function cancelAgentEventActorSuspension(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    suspensionId: string;
    attempt: number;
    invocationId: string;
    checkpoint: IAgentEventActorReconciliation['checkpoint'];
    claimedResumeAttemptId?: string;
  }): Promise<{ status: 'cancelled' | 'stale' }> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const suspensionOwner: QueryFilter<IConversation> =
      input.claimedResumeAttemptId == null
        ? { 'agentEventActorSuspension.status': { $in: ['pending', 'pending_owned'] } }
        : {
            'agentEventActorSuspension.status': { $in: ['claimed', 'claimed_owned'] },
            'agentEventActorSuspension.resumeAttemptId': input.claimedResumeAttemptId,
          };
    const cancelled = await Conversation.findOneAndUpdate(
      {
        user: input.user,
        conversationId: input.conversationId,
        ...suspensionOwner,
        'agentEventActorSuspension.suspension.suspensionId': input.suspensionId,
        'agentEventActorSuspension.suspension.attempt': input.attempt,
        agentEventActorReconciliations: {
          $elemMatch: {
            invocationId: input.invocationId,
            status: 'invocation_pending',
            'checkpoint.threadId': input.checkpoint.threadId,
            'checkpoint.checkpointNs': input.checkpoint.checkpointNs,
            ...(input.checkpoint.checkpointId == null
              ? { 'checkpoint.checkpointId': { $exists: false } }
              : { 'checkpoint.checkpointId': input.checkpoint.checkpointId }),
          },
        },
        ...subagentLeaseTenantFilter(input.tenantId),
      },
      {
        $set: {
          'agentEventActorSuspension.status': 'closed',
          'agentEventActorSuspension.outcome': 'cancelled',
          'agentEventActorSuspension.closedAt': new Date(),
          'agentEventActorSuspension.observedAt': new Date(),
        },
        $pull: {
          agentEventActorReconciliations: {
            invocationId: input.invocationId,
            status: 'invocation_pending',
            'checkpoint.threadId': input.checkpoint.threadId,
            'checkpoint.checkpointNs': input.checkpoint.checkpointNs,
            ...(input.checkpoint.checkpointId == null
              ? { 'checkpoint.checkpointId': { $exists: false } }
              : { 'checkpoint.checkpointId': input.checkpoint.checkpointId }),
          },
        },
      },
      { returnDocument: 'before', timestamps: false },
    )
      .select('_id')
      .lean<IConversation>();
    if (cancelled != null) {
      return { status: 'cancelled' };
    }
    const snapshot = await getAgentEventActorSnapshot(input);
    return snapshot?.suspension?.status === 'closed' &&
      snapshot.suspension.outcome === 'cancelled' &&
      snapshot.suspension.suspension.suspensionId === input.suspensionId &&
      snapshot.suspension.suspension.attempt === input.attempt
      ? { status: 'cancelled' }
      : { status: 'stale' };
  }

  /** Advances one actor head only when its complete prior identity still matches. */
  async function commitAgentEventActorState(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    invocationId: string;
    action: IAgentEventActorReconciliation['action'];
    expected?: IAgentEventActorState;
    expectedEpoch: number;
    checkpoint: IAgentEventActorCheckpoint;
    contextFingerprint?: IAgentEventActorState['contextFingerprint'];
    skillManifest?: IAgentEventActorState['skillManifest'];
    discoveredToolNames?: IAgentEventActorState['discoveredToolNames'];
    summary?: IAgentEventActorState['summary'];
    contextMeta?: IAgentEventActorState['contextMeta'];
    compactionSemanticIndex?: IAgentEventActorState['compactionSemanticIndex'];
    settlementAuthority?: AgentEventActorSettlementAuthority;
  }): Promise<AgentEventActorCommitResult> {
    if (input.checkpoint.threadId !== input.conversationId) {
      throw new Error('Event actor checkpoint changed its logical thread');
    }
    if ((input.skillManifest?.length ?? 0) > MAX_AGENT_EVENT_ACTOR_SKILLS) {
      throw new RangeError(`Event actor Skill manifest exceeds ${MAX_AGENT_EVENT_ACTOR_SKILLS}`);
    }
    if (
      (input.discoveredToolNames?.length ?? 0) > MAX_AGENT_EVENT_ACTOR_DISCOVERED_TOOLS ||
      input.discoveredToolNames?.some(
        (name) => name.length === 0 || name.length > MAX_AGENT_EVENT_ACTOR_TOOL_NAME_LENGTH,
      )
    ) {
      throw new RangeError('Event actor discovered-tool state is invalid');
    }
    if (
      input.summary != null &&
      (input.summary.text.length === 0 ||
        input.summary.text.length > MAX_AGENT_EVENT_ACTOR_SUMMARY_LENGTH ||
        !Number.isFinite(input.summary.tokenCount) ||
        input.summary.tokenCount < 0)
    ) {
      throw new RangeError('Event actor summary state is invalid');
    }
    if (
      input.contextMeta != null &&
      (!Number.isFinite(input.contextMeta.calibrationRatio) ||
        input.contextMeta.calibrationRatio < 0.5 ||
        input.contextMeta.calibrationRatio > 5 ||
        (input.contextMeta.encoding != null &&
          (input.contextMeta.encoding.length === 0 ||
            input.contextMeta.encoding.length > MAX_AGENT_EVENT_ACTOR_ENCODING_LENGTH)))
    ) {
      throw new RangeError('Event actor context calibration is invalid');
    }
    if (
      input.contextMeta?.fadingTiers != null &&
      !isAgentFadingTierEntries(input.contextMeta.fadingTiers)
    ) {
      throw new RangeError('Event actor context fading tiers are invalid');
    }
    if (input.contextMeta?.fading != null && !isAgentFadingTier(input.contextMeta.fading)) {
      throw new RangeError('Event actor context fading tier is invalid');
    }
    if (
      input.compactionSemanticIndex != null &&
      !isCompactionSemanticIndexProjection(input.compactionSemanticIndex)
    ) {
      throw new RangeError('Event actor compaction semantic index is invalid');
    }
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    /** A legacy turn against a headless or already cold-marked actor leaves
     * the head fields unchanged, so the CAS must also require the invalidation
     * epoch observed at preparation. `null` matches a document that has never
     * been invalidated. */
    const expectedFilter: QueryFilter<IConversation> = {
      messageDeletionInProgress: null,
      playgroundPublication: null,
      agentEventActorEpoch: input.expectedEpoch === 0 ? null : input.expectedEpoch,
      /** A legacy turn in flight has not yet persisted its messages, so no
       * fork rebuild can be complete — refuse the commit outright rather than
       * relying on the epoch, which only moves once that turn seals. */
      agentEventActorLegacyTurn: { $exists: false },
      ...(input.expected == null
        ? { agentEventActor: { $exists: false } }
        : {
            'agentEventActor.generation': input.expected.generation,
            'agentEventActor.checkpoint.threadId': input.expected.checkpoint.threadId,
            'agentEventActor.checkpoint.checkpointId': input.expected.checkpoint.checkpointId,
            'agentEventActor.checkpoint.checkpointNs': input.expected.checkpoint.checkpointNs,
            'agentEventActor.previousCheckpoint': input.expected.previousCheckpoint ?? {
              $exists: false,
            },
            ...(input.expected.contextFingerprint == null
              ? { 'agentEventActor.contextFingerprint': { $exists: false } }
              : {
                  'agentEventActor.contextFingerprint.algorithm':
                    input.expected.contextFingerprint.algorithm,
                  'agentEventActor.contextFingerprint.version':
                    input.expected.contextFingerprint.version,
                  'agentEventActor.contextFingerprint.digest':
                    input.expected.contextFingerprint.digest,
                }),
            ...(input.expected.skillManifest == null
              ? { 'agentEventActor.skillManifest': { $exists: false } }
              : { 'agentEventActor.skillManifest': input.expected.skillManifest }),
            ...(input.expected.discoveredToolNames == null
              ? { 'agentEventActor.discoveredToolNames': { $exists: false } }
              : { 'agentEventActor.discoveredToolNames': input.expected.discoveredToolNames }),
            ...(input.expected.summary == null
              ? { 'agentEventActor.summary': { $exists: false } }
              : { 'agentEventActor.summary': input.expected.summary }),
            ...(input.expected.contextMeta == null
              ? { 'agentEventActor.contextMeta': { $exists: false } }
              : { 'agentEventActor.contextMeta': input.expected.contextMeta }),
            ...(input.expected.compactionSemanticIndex == null
              ? { 'agentEventActor.compactionSemanticIndex': { $exists: false } }
              : {
                  'agentEventActor.compactionSemanticIndex': input.expected.compactionSemanticIndex,
                }),
            'agentEventActor.requiresColdStart':
              input.expected.requiresColdStart === true ? true : { $ne: true },
          }),
    };
    const settlementFilter: QueryFilter<IConversation> =
      input.settlementAuthority == null
        ? {}
        : {
            'agentEventActorSuspension.status': { $in: ['claimed', 'claimed_owned'] },
            'agentEventActorSuspension.suspension.suspensionId':
              input.settlementAuthority.suspensionId,
            'agentEventActorSuspension.suspension.attempt': input.settlementAuthority.attempt,
            'agentEventActorSuspension.resumeAttemptId': input.settlementAuthority.resumeAttemptId,
          };
    const nextState: IAgentEventActorState = {
      generation: (input.expected?.generation ?? 0) + 1,
      checkpoint: input.checkpoint,
      ...(input.contextFingerprint == null ? {} : { contextFingerprint: input.contextFingerprint }),
      ...(input.skillManifest == null ? {} : { skillManifest: input.skillManifest }),
      ...(input.discoveredToolNames == null
        ? {}
        : { discoveredToolNames: input.discoveredToolNames }),
      ...(input.summary == null ? {} : { summary: input.summary }),
      ...(input.contextMeta == null ? {} : { contextMeta: input.contextMeta }),
      ...(input.compactionSemanticIndex == null
        ? {}
        : { compactionSemanticIndex: input.compactionSemanticIndex }),
      ...(input.expected == null ? {} : { previousCheckpoint: input.expected.checkpoint }),
    };
    const previous = await Conversation.findOneAndUpdate(
      {
        user: input.user,
        conversationId: input.conversationId,
        subagentThread: { $exists: true },
        agentEventBinding: { $exists: true },
        agentEventActorReconciliations: {
          $elemMatch: {
            invocationId: input.invocationId,
            status: 'invocation_pending',
          },
        },
        ...subagentLeaseTenantFilter(input.tenantId),
        ...activeExpirationFilter<IConversation>(),
        ...expectedFilter,
        ...settlementFilter,
      },
      {
        $set: {
          agentEventActor: nextState,
          'agentEventActorReconciliations.$.status': 'persistence_pending',
          'agentEventActorReconciliations.$.checkpoint': input.checkpoint,
          'agentEventActorReconciliations.$.action': input.action,
          'agentEventActorReconciliations.$.observedAt': new Date(),
          ...(input.settlementAuthority == null
            ? {}
            : {
                'agentEventActorSuspension.status': 'closed',
                'agentEventActorSuspension.outcome': 'committed',
                'agentEventActorSuspension.closedAt': new Date(),
                'agentEventActorSuspension.observedAt': new Date(),
              }),
        },
        ...(input.expected?.previousCheckpoint == null
          ? {}
          : {
              $addToSet: { agentEventActorCleanup: input.expected.previousCheckpoint },
            }),
        $unset: { 'agentEventActorReconciliations.$.error': 1 },
      },
      { returnDocument: 'before', timestamps: false },
    )
      .select('+agentEventActor +agentEventActorSuspension')
      .lean<IConversation>();
    if (previous != null) {
      return {
        status: 'committed',
        state: nextState,
        ...(previous.agentEventActor?.previousCheckpoint == null
          ? {}
          : { prunableCheckpoint: previous.agentEventActor.previousCheckpoint }),
      };
    }
    if (input.settlementAuthority != null) {
      /** A resumed action must close its claim even when another head won.
       * The negative full-head predicate makes this mutually exclusive with
       * the commit CAS above; the retained closure is the ambiguous-reply receipt. */
      const closedStale = await Conversation.findOneAndUpdate(
        {
          user: input.user,
          conversationId: input.conversationId,
          subagentThread: { $exists: true },
          agentEventBinding: { $exists: true },
          agentEventActorReconciliations: {
            $elemMatch: {
              invocationId: input.invocationId,
              status: 'invocation_pending',
            },
          },
          ...subagentLeaseTenantFilter(input.tenantId),
          ...activeExpirationFilter<IConversation>(),
          ...settlementFilter,
          $nor: [expectedFilter],
        },
        {
          $set: {
            'agentEventActorSuspension.status': 'closed',
            'agentEventActorSuspension.outcome': 'stale',
            'agentEventActorSuspension.closedAt': new Date(),
            'agentEventActorSuspension.observedAt': new Date(),
          },
        },
        { returnDocument: 'before', timestamps: false },
      )
        .select('+agentEventActor +agentEventActorSuspension')
        .lean<IConversation>();
      if (closedStale != null) {
        return {
          status: 'stale',
          ...(closedStale.agentEventActor == null ? {} : { state: closedStale.agentEventActor }),
        };
      }
      const current = await getAgentEventActorSnapshot(input);
      const receipt = current?.suspension;
      const matchesAuthority =
        receipt?.suspension.suspensionId === input.settlementAuthority.suspensionId &&
        receipt?.suspension.attempt === input.settlementAuthority.attempt &&
        receipt?.resumeAttemptId === input.settlementAuthority.resumeAttemptId;
      if (matchesAuthority && receipt?.status === 'closed') {
        if (receipt.outcome === 'committed' && current?.state != null) {
          return { status: 'committed', state: current.state };
        }
        if (receipt.outcome === 'stale') {
          return {
            status: 'stale',
            ...(current?.state == null ? {} : { state: current.state }),
          };
        }
      }
      if (matchesAuthority) {
        throw new Error('Resumed event actor commit could not close its suspension fence');
      }
      return {
        status: 'stale',
        ...(current?.state == null ? {} : { state: current.state }),
      };
    }
    const current = await getAgentEventActorSnapshot(input);
    return {
      status: 'stale',
      ...(current?.state == null ? {} : { state: current.state }),
    };
  }

  /**
   * Opens the durable fence for one legacy-path turn BEFORE it executes. One
   * mutually exclusive classic update sets the token and, only when a valid
   * head exists, marks it cold — no partial fence state is externally visible.
   * Refuses while another legacy turn or fork lifecycle is active. Abandoned
   * legacy tokens are reclaimed through the bounded recovery operation before
   * admission is retried.
   */
  async function beginAgentEventActorLegacyTurn(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    token: string;
  }): Promise<boolean> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const ownership: QueryFilter<IConversation> = {
      user: input.user,
      conversationId: input.conversationId,
      subagentThread: { $exists: true },
      agentEventBinding: { $exists: true },
      agentEventActorLegacyTurn: { $exists: false },
      agentEventActorReconciliations: {
        $not: { $elemMatch: { status: { $ne: 'settled' } } },
      },
      ...subagentLeaseTenantFilter(input.tenantId),
      ...activeExpirationFilter<IConversation>(),
    };
    const legacyTurn = { token: input.token, startedAt: new Date() };
    /** DocumentDB does not support aggregation-pipeline updates. Split the
     * headful/headless shapes into mutually exclusive classic updates. A head
     * cannot appear between them without first creating an unresolved fork
     * lifecycle, which the shared ownership filter rejects. */
    const openedWithHead = await Conversation.findOneAndUpdate(
      { ...ownership, 'agentEventActor.generation': { $exists: true } },
      {
        $set: {
          agentEventActorLegacyTurn: legacyTurn,
          'agentEventActor.requiresColdStart': true,
        },
      },
      { returnDocument: 'after', timestamps: false },
    ).lean<IConversation>();
    if (openedWithHead != null) {
      return true;
    }
    const openedHeadless = await Conversation.findOneAndUpdate(
      { ...ownership, 'agentEventActor.generation': { $exists: false } },
      { $set: { agentEventActorLegacyTurn: legacyTurn } },
      { returnDocument: 'after', timestamps: false },
    ).lean<IConversation>();
    return openedHeadless != null;
  }

  /**
   * Closes the fence in ONE atomic write once the legacy turn's history is
   * durable: clears this exact token and advances the epoch together, so a
   * fork can never observe a cleared fence at an unchanged epoch. Matching the
   * token keeps a later turn's seal from closing an earlier turn's fence.
   */
  async function completeAgentEventActorLegacyTurn(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    token: string;
  }): Promise<boolean> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const sealed = await Conversation.findOneAndUpdate(
      {
        user: input.user,
        conversationId: input.conversationId,
        subagentThread: { $exists: true },
        agentEventBinding: { $exists: true },
        'agentEventActorLegacyTurn.token': input.token,
        ...subagentLeaseTenantFilter(input.tenantId),
        ...activeExpirationFilter<IConversation>(),
      },
      {
        $unset: { agentEventActorLegacyTurn: 1 },
        $inc: { agentEventActorEpoch: 1 },
      },
      { returnDocument: 'after', timestamps: false },
    ).lean<IConversation>();
    return sealed != null;
  }

  /** Acquires or advances one invocation lifecycle fence and blocks competing turns. */
  async function recordAgentEventActorReconciliation(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    reconciliation: IAgentEventActorReconciliation;
  }): Promise<boolean> {
    if (input.reconciliation.checkpoint.threadId !== input.conversationId) {
      throw new Error('Event actor reconciliation changed its logical thread');
    }
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const ownership = {
      user: input.user,
      conversationId: input.conversationId,
      subagentThread: { $exists: true },
      agentEventBinding: { $exists: true },
      ...subagentLeaseTenantFilter(input.tenantId),
      ...activeExpirationFilter<IConversation>(),
    };
    const existing = await Conversation.findOne(ownership)
      .select('+agentEventActorReconciliations')
      .lean<IConversation>();
    const journal = existing?.agentEventActorReconciliations ?? [];
    const current = journal.find((item) => item.invocationId === input.reconciliation.invocationId);
    if (current != null) {
      const confirmsActionAdmission =
        current.status === 'invocation_pending' &&
        current.actionAdmitted !== true &&
        input.reconciliation.status === 'invocation_pending' &&
        input.reconciliation.actionAdmitted === true &&
        current.checkpoint.threadId === input.reconciliation.checkpoint.threadId &&
        current.checkpoint.checkpointId === input.reconciliation.checkpoint.checkpointId &&
        current.checkpoint.checkpointNs === input.reconciliation.checkpoint.checkpointNs &&
        current.action.toolName === input.reconciliation.action.toolName &&
        current.action.toolCallId === input.reconciliation.action.toolCallId;
      const canTransition =
        confirmsActionAdmission ||
        (current?.status === 'invocation_pending' &&
          input.reconciliation.status !== 'invocation_pending') ||
        (current?.status === 'persistence_pending' &&
          (input.reconciliation.status === 'persistence_failed' ||
            input.reconciliation.status === 'history_persisted')) ||
        (current?.status === 'persistence_failed' &&
          input.reconciliation.status === 'history_persisted');
      const sameIdentity =
        current?.status === input.reconciliation.status &&
        current.actionAdmitted === input.reconciliation.actionAdmitted &&
        current.checkpoint.threadId === input.reconciliation.checkpoint.threadId &&
        current.checkpoint.checkpointId === input.reconciliation.checkpoint.checkpointId &&
        current.checkpoint.checkpointNs === input.reconciliation.checkpoint.checkpointNs &&
        current.action.toolName === input.reconciliation.action.toolName &&
        current.action.toolCallId === input.reconciliation.action.toolCallId;
      /** A pending record is an exclusive ownership fence, not an idempotent
       * receipt. A second executor must not inherit the first owner's claim. */
      if (input.reconciliation.status === 'invocation_pending' && !confirmsActionAdmission) {
        return false;
      }
      if (!canTransition) {
        return sameIdentity;
      }
      const transitioned = await Conversation.findOneAndUpdate(
        {
          ...ownership,
          agentEventActorReconciliations: {
            $elemMatch: {
              invocationId: input.reconciliation.invocationId,
              status: current!.status,
              ...(confirmsActionAdmission && {
                actionAdmitted: { $ne: true },
                'checkpoint.threadId': current.checkpoint.threadId,
                'checkpoint.checkpointNs': current.checkpoint.checkpointNs,
                ...(current.checkpoint.checkpointId == null
                  ? { 'checkpoint.checkpointId': { $exists: false } }
                  : { 'checkpoint.checkpointId': current.checkpoint.checkpointId }),
                'action.toolName': current.action.toolName,
                ...(current.action.toolCallId == null
                  ? { 'action.toolCallId': { $exists: false } }
                  : { 'action.toolCallId': current.action.toolCallId }),
              }),
            },
          },
        },
        { $set: { 'agentEventActorReconciliations.$': input.reconciliation } },
        { returnDocument: 'after', timestamps: false },
      )
        .select('+agentEventActorReconciliations')
        .lean<IConversation>();
      return transitioned != null;
    }
    /** Every post-acquisition state must transition the exact pending lifecycle.
     * Never recreate a marker after terminal recovery has already removed it. */
    if (input.reconciliation.status !== 'invocation_pending') {
      return false;
    }
    const recorded = await Conversation.findOneAndUpdate(
      {
        ...ownership,
        agentEventActorLegacyTurn: { $exists: false },
        agentEventActorReconciliations: {
          $not: { $elemMatch: { status: { $ne: 'settled' } } },
        },
        'agentEventActorReconciliations.invocationId': { $ne: input.reconciliation.invocationId },
      },
      { $push: { agentEventActorReconciliations: input.reconciliation } },
      { returnDocument: 'after', timestamps: false },
    )
      .select('+agentEventActorReconciliations')
      .lean<IConversation>();
    if (
      recorded?.agentEventActorReconciliations?.some(
        (item) => item.invocationId === input.reconciliation.invocationId,
      ) === true
    ) {
      return true;
    }
    /** Another writer won the same invocation fence while this write raced. */
    return false;
  }

  /** Resolves exactly one lifecycle after settlement, abandonment, or repair. */
  async function resolveAgentEventActorReconciliation(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    invocationId: string;
    checkpoint: IAgentEventActorReconciliation['checkpoint'];
    expectedActionAdmitted?: boolean;
    resolution:
      | 'checkpoint_verified'
      | 'action_compensated'
      | 'history_repaired'
      | 'invocation_abandoned';
  }): Promise<boolean> {
    if (input.checkpoint.threadId !== input.conversationId) {
      throw new Error('Event actor reconciliation changed its logical thread');
    }
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const exactCheckpoint: Record<string, unknown> = {
      invocationId: input.invocationId,
      'checkpoint.threadId': input.checkpoint.threadId,
      'checkpoint.checkpointNs': input.checkpoint.checkpointNs,
      ...(input.checkpoint.checkpointId == null
        ? { 'checkpoint.checkpointId': { $exists: false } }
        : { 'checkpoint.checkpointId': input.checkpoint.checkpointId }),
    };
    if (
      input.resolution === 'checkpoint_verified' &&
      (typeof input.checkpoint.checkpointId !== 'string' ||
        input.checkpoint.checkpointId.length === 0)
    ) {
      return false;
    }
    const owner = {
      user: input.user,
      conversationId: input.conversationId,
      subagentThread: { $exists: true },
      agentEventBinding: { $exists: true },
      ...subagentLeaseTenantFilter(input.tenantId),
      ...activeExpirationFilter<IConversation>(),
    };
    if (input.resolution === 'checkpoint_verified') {
      const settled = await Conversation.findOneAndUpdate(
        {
          ...owner,
          'agentEventActor.checkpoint.threadId': input.checkpoint.threadId,
          'agentEventActor.checkpoint.checkpointId': input.checkpoint.checkpointId!,
          'agentEventActor.checkpoint.checkpointNs': input.checkpoint.checkpointNs,
          agentEventActorReconciliations: {
            $elemMatch: { ...exactCheckpoint, status: 'history_persisted' },
          },
        },
        {
          $set: {
            'agentEventActorReconciliations.$.status': 'settled',
            'agentEventActorReconciliations.$.resolution': 'checkpoint_verified',
            'agentEventActorReconciliations.$.observedAt': new Date(),
          },
          $unset: { 'agentEventActorReconciliations.$.error': 1 },
        },
        { returnDocument: 'after', timestamps: false },
      )
        .select('+agentEventActorReconciliations')
        .lean<IConversation>();
      if (settled != null) {
        return true;
      }
      /** A verification retry may replay only a receipt that verification
       * itself settled. A compensated receipt must fail this resolve so the
       * caller re-reads and honors the compensation instead. */
      const replay = await Conversation.exists({
        ...owner,
        'agentEventActor.checkpoint.threadId': input.checkpoint.threadId,
        'agentEventActor.checkpoint.checkpointId': input.checkpoint.checkpointId!,
        'agentEventActor.checkpoint.checkpointNs': input.checkpoint.checkpointNs,
        agentEventActorReconciliations: {
          $elemMatch: { ...exactCheckpoint, status: 'settled', resolution: 'checkpoint_verified' },
        },
      });
      return replay != null;
    }
    let expectedAdmissionFilter: Record<string, unknown> = {};
    if (input.expectedActionAdmitted != null) {
      expectedAdmissionFilter = input.expectedActionAdmitted
        ? { actionAdmitted: true }
        : { actionAdmitted: { $ne: true } };
    }
    const checkpointFilter: Record<string, unknown> = {
      ...exactCheckpoint,
      ...(input.resolution === 'invocation_abandoned'
        ? {
            status: 'invocation_pending',
            ...expectedAdmissionFilter,
          }
        : {
            status: {
              $in: [
                'persistence_pending',
                'history_persisted',
                'commit_conflict',
                'commit_indeterminate',
                'persistence_failed',
              ],
            },
          }),
    };
    const ownership = {
      ...owner,
      agentEventActorReconciliations: { $elemMatch: checkpointFilter },
    };
    const mustRebuild =
      input.resolution === 'action_compensated' || input.resolution === 'history_repaired';
    if (!mustRebuild) {
      const abandoned = await Conversation.findOneAndUpdate(
        ownership,
        { $pull: { agentEventActorReconciliations: checkpointFilter } },
        { returnDocument: 'after', timestamps: false },
      )
        .select('+agentEventActorReconciliations')
        .lean<IConversation>();
      return abandoned != null;
    }
    /** Repair and compensation both act on an invocation whose action already
     * reached the outside world, so the receipt must survive as the durable
     * same-invocation tombstone. Deleting it would let a delayed duplicate
     * owner reacquire the same id and repeat that action. Compensation undoes
     * the effect; it does not re-authorize the delivery, so a legitimate retry
     * must arrive under a new invocation id. */
    const retainedReceipt = {
      'agentEventActorReconciliations.$.status': 'settled',
      'agentEventActorReconciliations.$.resolution': input.resolution,
      'agentEventActorReconciliations.$.observedAt': new Date(),
    };
    const resolved = await Conversation.findOneAndUpdate(
      { ...ownership, agentEventActor: { $exists: true } },
      { $set: { ...retainedReceipt, 'agentEventActor.requiresColdStart': true } },
      { returnDocument: 'after', timestamps: false },
    )
      .select('+agentEventActorReconciliations')
      .lean<IConversation>();
    if (resolved != null) {
      return true;
    }
    /** Compensation before a first committed head must retire the exact fence
     * without creating a partial actor state that cannot be resumed. */
    const resolvedWithoutHead = await Conversation.findOneAndUpdate(
      { ...ownership, agentEventActor: { $exists: false } },
      { $set: retainedReceipt },
      { returnDocument: 'after', timestamps: false },
    )
      .select('+agentEventActorReconciliations')
      .lean<IConversation>();
    if (resolvedWithoutHead != null) {
      return true;
    }
    /** A retried repair finds its own retained receipt already settled. */
    const replayed = await Conversation.exists({
      ...owner,
      agentEventActorReconciliations: {
        $elemMatch: { ...exactCheckpoint, status: 'settled', resolution: input.resolution },
      },
    });
    return replayed != null;
  }

  /** Removes an active lifecycle only after its terminal proof is durable elsewhere. */
  async function clearAgentEventActorReconciliation(input: {
    user: string;
    conversationId: string;
    tenantId?: string;
    invocationId: string;
    checkpoint: IAgentEventActorReconciliation['checkpoint'];
    resolution: 'checkpoint_verified' | 'action_compensated' | 'history_repaired';
  }): Promise<boolean> {
    if (input.checkpoint.threadId !== input.conversationId) {
      throw new Error('Event actor reconciliation changed its logical thread');
    }
    if (
      input.resolution === 'checkpoint_verified' &&
      (typeof input.checkpoint.checkpointId !== 'string' ||
        input.checkpoint.checkpointId.length === 0)
    ) {
      return false;
    }
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const exactCheckpoint = {
      invocationId: input.invocationId,
      'checkpoint.threadId': input.checkpoint.threadId,
      'checkpoint.checkpointNs': input.checkpoint.checkpointNs,
      ...(input.checkpoint.checkpointId == null
        ? { 'checkpoint.checkpointId': { $exists: false } }
        : { 'checkpoint.checkpointId': input.checkpoint.checkpointId }),
    };
    const owner = {
      user: input.user,
      conversationId: input.conversationId,
      subagentThread: { $exists: true },
      agentEventBinding: { $exists: true },
      ...subagentLeaseTenantFilter(input.tenantId),
      ...activeExpirationFilter<IConversation>(),
    };
    const activeStatuses =
      input.resolution === 'checkpoint_verified'
        ? ['history_persisted']
        : [
            'persistence_pending',
            'history_persisted',
            'commit_conflict',
            'commit_indeterminate',
            'persistence_failed',
          ];
    const lifecycle = {
      ...exactCheckpoint,
      $or: [
        { status: { $in: activeStatuses } },
        { status: 'settled', resolution: input.resolution },
      ],
    };
    const clearedWithHead = await Conversation.findOneAndUpdate(
      {
        ...owner,
        agentEventActor: { $exists: true },
        ...(input.resolution === 'checkpoint_verified' && {
          'agentEventActor.checkpoint.threadId': input.checkpoint.threadId,
          'agentEventActor.checkpoint.checkpointId': input.checkpoint.checkpointId,
          'agentEventActor.checkpoint.checkpointNs': input.checkpoint.checkpointNs,
        }),
        agentEventActorReconciliations: { $elemMatch: lifecycle },
      },
      {
        ...(input.resolution === 'checkpoint_verified'
          ? {}
          : { $set: { 'agentEventActor.requiresColdStart': true } }),
        $pull: { agentEventActorReconciliations: lifecycle },
      },
      { returnDocument: 'after', timestamps: false },
    )
      .select('+agentEventActorReconciliations')
      .lean<IConversation>();
    if (clearedWithHead != null) {
      return true;
    }
    if (input.resolution !== 'checkpoint_verified') {
      const clearedWithoutHead = await Conversation.findOneAndUpdate(
        {
          ...owner,
          agentEventActor: { $exists: false },
          agentEventActorReconciliations: { $elemMatch: lifecycle },
        },
        { $pull: { agentEventActorReconciliations: lifecycle } },
        { returnDocument: 'after', timestamps: false },
      )
        .select('+agentEventActorReconciliations')
        .lean<IConversation>();
      if (clearedWithoutHead != null) {
        return true;
      }
    }
    const conflict = await Conversation.exists({
      ...owner,
      agentEventActorReconciliations: { $elemMatch: { invocationId: input.invocationId } },
    });
    if (conflict != null) {
      return false;
    }
    return (await Conversation.exists(owner)) != null;
  }

  async function getAgentEventActorReconciliationStorageMetrics(
    now: Date,
  ): Promise<AgentEventActorReconciliationStorageMetrics> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const [row] = await Conversation.aggregate<{ pending: number; oldestObservedAt?: Date }>([
      {
        $match: {
          agentEventActorReconciliations: {
            $elemMatch: { status: { $ne: 'settled' } },
          },
        },
      },
      { $unwind: '$agentEventActorReconciliations' },
      { $match: { 'agentEventActorReconciliations.status': { $ne: 'settled' } } },
      {
        $group: {
          _id: null,
          pending: { $sum: 1 },
          oldestObservedAt: { $min: '$agentEventActorReconciliations.observedAt' },
        },
      },
    ]);
    const oldestObservedAt = row?.oldestObservedAt;
    return {
      pending: row?.pending ?? 0,
      oldestPendingAgeSeconds:
        oldestObservedAt == null
          ? 0
          : Math.max(0, (now.getTime() - oldestObservedAt.getTime()) / 1000),
    };
  }

  /** Bounded mixed-version cleanup for terminal receipts embedded by older
   * builds. New receipts expire through the delivery collection TTL index,
   * but dormant legacy conversations need an independent retirement path.
   * Each call reads one page and the next resumes after it, restarting at the
   * end. Only a page holding an expired receipt reports `activity`: a page of
   * live conversations is not work, and counting it would hold the caller's
   * idle back-off at its base interval for as long as the collection spans
   * more than one page, which is the whole walk. */
  async function expireLegacyAgentEventActorReceipts(
    now: Date,
    limit = 100,
    activity?: { found: boolean },
  ): Promise<number> {
    if (Number.isNaN(now.getTime())) {
      throw new TypeError('now must be a valid date');
    }
    const boundedLimit = Math.max(1, Math.min(Math.trunc(limit), 1_000));
    const cutoff = new Date(now.getTime() - AGENT_EVENT_ACTOR_RECEIPT_RETENTION_MS);
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const Delivery = mongoose.models.AgentTriggerDelivery as
      | Model<IAgentTriggerDeliveryDocument>
      | undefined;
    if (Delivery == null) {
      return 0;
    }
    /** Advance a bounded candidate page before querying delivery protection.
     * Reaching the end resets the cursor so newly expiry-eligible older rows
     * enter the next sweep without making any one pass collection-wide. */
    const candidates = await Conversation.find({
      ...(legacyReceiptExpiryCursor == null ? {} : { _id: { $gt: legacyReceiptExpiryCursor } }),
    })
      /** Pure inclusion, as an object. The string form
       * `'_id +agentEventActorReconciliations'` compiles to `{ _id: 1 }` plus a
       * `: 0` exclusion for every OTHER `select: false` sibling — the `+` token
       * only un-hides its field and `_id` alone does not make the projection
       * inclusive. MongoDB tolerates that mixed shape via the `_id` exception;
       * Amazon DocumentDB rejects it, which failed this sweep on every pass and
       * took the sequenced lane reclamation down with it. An explicit `1` for a
       * `select: false` path overrides the schema default, so nothing hidden
       * leaks and nothing extra is fetched. */
      .select({ _id: 1, agentEventActorReconciliations: 1 })
      .sort({ _id: 1 })
      .limit(boundedLimit)
      .lean<
        Array<Pick<IConversation, 'agentEventActorReconciliations'> & { _id: Types.ObjectId }>
      >();
    if (candidates.length === 0) {
      legacyReceiptExpiryCursor = undefined;
      return 0;
    }
    legacyReceiptExpiryCursor = candidates[candidates.length - 1]._id;
    const expiredInvocationIds = [
      ...new Set(
        candidates.flatMap((candidate) =>
          (candidate.agentEventActorReconciliations ?? [])
            .filter((receipt) => receipt.status === 'settled' && receipt.observedAt <= cutoff)
            .map((receipt) => receipt.invocationId),
        ),
      ),
    ];
    if (expiredInvocationIds.length === 0) return 0;
    if (activity != null) activity.found = true;
    const protectedInvocationIds = new Set(
      await Delivery.find({
        deliveryKey: { $in: expiredInvocationIds },
        $or: [{ handling: { $exists: false } }, { 'handling.status': 'started' }],
      }).distinct<string>('deliveryKey'),
    );
    const operations = candidates.flatMap((candidate) => {
      const removable = (candidate.agentEventActorReconciliations ?? [])
        .filter(
          (receipt) =>
            receipt.status === 'settled' &&
            receipt.observedAt <= cutoff &&
            !protectedInvocationIds.has(receipt.invocationId),
        )
        .map((receipt) => receipt.invocationId);
      return removable.length === 0
        ? []
        : [
            {
              updateOne: {
                filter: { _id: candidate._id },
                update: {
                  $pull: {
                    agentEventActorReconciliations: {
                      invocationId: { $in: removable },
                      status: 'settled',
                      observedAt: { $lte: cutoff },
                    },
                  },
                },
              },
            },
          ];
    }) as unknown as AnyBulkWriteOperation[];
    if (operations.length === 0) {
      return 0;
    }
    const result = await tenantSafeBulkWrite(Conversation, operations, {
      ordered: false,
      timestamps: false,
    });
    return result.modifiedCount;
  }

  /** Creates immutable child lineage exactly once without overwriting a concurrent winner. */
  async function reserveSubagentThread(input: {
    user: string;
    conversationId: string;
    conversation: Partial<IConversation>;
    tenantId?: string;
  }): Promise<ISubagentThreadReservation> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const filter = {
      user: input.user,
      conversationId: input.conversationId,
      ...(input.tenantId == null ? { tenantId: { $exists: false } } : { tenantId: input.tenantId }),
    };
    try {
      const result = (await Conversation.findOneAndUpdate(
        filter,
        {
          $setOnInsert: {
            ...input.conversation,
            user: input.user,
            conversationId: input.conversationId,
            messages: [],
          },
        },
        {
          returnDocument: 'after',
          upsert: true,
          includeResultMetadata: true,
          setDefaultsOnInsert: true,
        },
      ).select('+agentEventBinding')) as unknown as ConversationUpdateResult;
      if (result.value == null) {
        throw new Error('Unable to reserve the subagent thread.');
      }
      return {
        conversation: result.value.toObject(),
        created: result.lastErrorObject?.updatedExisting !== true,
      };
    } catch (error) {
      /** Concurrent upserts can race at the unique index. The document that won is
       * the reservation; callers still validate its immutable lineage before use. */
      if ((error as { code?: number }).code === 11000) {
        const existing = await Conversation.findOne(filter)
          .select('+agentEventBinding')
          .lean<IConversation>();
        if (existing != null) {
          return { conversation: existing, created: false };
        }
      }
      throw error;
    }
  }

  function subagentLeaseTenantFilter(tenantId?: string): QueryFilter<IConversation> {
    return tenantId == null ? { tenantId: { $exists: false } } : { tenantId };
  }

  /** Atomically claims one durable child thread across all API replicas. */
  async function acquireSubagentThreadLease(input: {
    user: string;
    conversationId: string;
    token: string;
    taskId: string;
    now: Date;
    expiresAt: Date;
    tenantId?: string;
  }): Promise<boolean> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const result = await Conversation.updateOne(
      {
        user: input.user,
        conversationId: input.conversationId,
        subagentThread: { $exists: true },
        ...subagentLeaseTenantFilter(input.tenantId),
        $or: [
          { subagentThreadLease: { $exists: false } },
          { 'subagentThreadLease.expiresAt': { $lte: input.now } },
          { 'subagentThreadLease.token': input.token },
        ],
      },
      {
        $set: {
          subagentThreadLease: {
            token: input.token,
            taskId: input.taskId,
            expiresAt: input.expiresAt,
          },
          /** Child threads are hidden from normal recents. Stamp the task start
           * explicitly so bounded parent discovery promotes real new activity;
           * automatic timestamps stay disabled for lease heartbeats/releases. */
          updatedAt: input.now,
        },
      },
      { timestamps: false },
    );
    return result.matchedCount === 1;
  }

  /** Renews only the unexpired lease owned by this exact task token. */
  async function renewSubagentThreadLease(input: {
    user: string;
    conversationId: string;
    token: string;
    now: Date;
    expiresAt: Date;
    tenantId?: string;
  }): Promise<boolean> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const result = await Conversation.updateOne(
      {
        user: input.user,
        conversationId: input.conversationId,
        ...subagentLeaseTenantFilter(input.tenantId),
        'subagentThreadLease.token': input.token,
        'subagentThreadLease.expiresAt': { $gt: input.now },
      },
      { $set: { 'subagentThreadLease.expiresAt': input.expiresAt } },
      { timestamps: false },
    );
    return result.matchedCount === 1;
  }

  /** Releases only the lease owned by this exact task token. */
  async function releaseSubagentThreadLease(input: {
    user: string;
    conversationId: string;
    token: string;
    tenantId?: string;
  }): Promise<boolean> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const result = await Conversation.updateOne(
      {
        user: input.user,
        conversationId: input.conversationId,
        ...subagentLeaseTenantFilter(input.tenantId),
        'subagentThreadLease.token': input.token,
      },
      { $unset: { subagentThreadLease: 1 } },
      { timestamps: false },
    );
    return result.modifiedCount === 1;
  }

  /** Counts live child execution fences while account deletion drains. */
  async function countActiveSubagentThreadLeases(input: {
    user: string;
    now: Date;
    tenantId?: string;
  }): Promise<number> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    return Conversation.countDocuments({
      user: input.user,
      ...subagentLeaseTenantFilter(input.tenantId),
      'subagentThreadLease.expiresAt': { $gt: input.now },
    });
  }

  /** Resolves only live task addresses so account-wide cancellation stays O(active tasks). */
  async function listActiveSubagentThreadLeases(input: {
    user: string;
    now: Date;
    tenantId?: string;
  }): Promise<IActiveSubagentThreadLease[]> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const conversations = await Conversation.find({
      user: input.user,
      ...subagentLeaseTenantFilter(input.tenantId),
      'subagentThreadLease.expiresAt': { $gt: input.now },
    })
      .select('conversationId subagentThread.parentConversationId +subagentThreadLease')
      .lean<
        Array<Pick<IConversation, 'conversationId' | 'subagentThread' | 'subagentThreadLease'>>
      >();
    return conversations.flatMap((conversation) => {
      const { conversationId } = conversation;
      const parentConversationId = conversation.subagentThread?.parentConversationId;
      const taskId = conversation.subagentThreadLease?.taskId;
      return typeof conversationId === 'string' &&
        conversationId !== '' &&
        typeof parentConversationId === 'string' &&
        parentConversationId !== '' &&
        typeof taskId === 'string' &&
        taskId !== ''
        ? [{ conversationId, parentConversationId, taskId }]
        : [];
    });
  }

  /**
   * Public-read probe: resolves ownership plus the child-thread discriminator
   * without materializing the full conversation document (preset spread +
   * message ObjectId array).
   */
  async function getConvoOwnership(user: string, conversationId: string, tenantId?: string | null) {
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      const tenantFilter =
        tenantId === undefined ? {} : subagentLeaseTenantFilter(tenantId ?? undefined);
      return await Conversation.findOne(
        {
          user,
          conversationId,
          ...tenantFilter,
          ...activeExpirationFilter<IConversation>(),
        },
        'user tenantId subagentThread messageHistoryRevision +playgroundSequence +playgroundPublication',
      ).lean<
        Pick<
          IConversation,
          | 'user'
          | 'tenantId'
          | 'subagentThread'
          | 'messageHistoryRevision'
          | 'playgroundSequence'
          | 'playgroundPublication'
        >
      >();
    } catch (error) {
      logger.error('[getConvoOwnership] Error checking conversation ownership', error);
      throw new Error('Error checking conversation ownership');
    }
  }

  /**
   * Retrieves only the retention deadline for a conversation.
   */
  async function getConvoRetention(
    user: string,
    conversationId: string,
  ): Promise<Pick<IConversation, 'expiredAt' | 'isTemporary'> | null> {
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      return await Conversation.findOne({ user, conversationId }, 'expiredAt isTemporary').lean<
        Pick<IConversation, 'expiredAt' | 'isTemporary'>
      >();
    } catch (error) {
      logger.error('[getConvoRetention] Error getting conversation retention fields', error);
      throw new Error('Error getting conversation retention fields');
    }
  }

  /**
   * Searches for a conversation by conversationId and returns associated file ids.
   * With `user`, none for a conversation that is not theirs.
   */
  async function getConvoFiles(conversationId: string, user?: string): Promise<string[]> {
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      const conversation = await Conversation.findOne(
        user == null ? { conversationId } : { conversationId, user },
        'files',
      ).lean<IConversation>();
      return conversation?.files ?? [];
    } catch (error) {
      logger.error('[getConvoFiles] Error getting conversation files', error);
      throw new Error('Error getting conversation files');
    }
  }

  /**
   * Saves a conversation to the database.
   */
  async function saveConvo(
    {
      userId,
      isTemporary,
      expiredAt,
      interfaceConfig,
      initialProject,
      initialSession,
      titleDue,
      openedProjectId,
    }: SaveConversationContext,
    {
      conversationId,
      newConversationId,
      ...convo
    }: {
      conversationId: string;
      newConversationId?: string;
      [key: string]: unknown;
    },
    metadata?: Parameters<ConversationMethods['saveConvo']>[2],
  ) {
    const claim = fixedScheduleClaim(deps);
    const fence = getGenerationWrites();
    const fenced = fence?.user === userId && fence.conversationId === conversationId;
    const reserved = fenced
      ? await createGenerationFenceStorage(mongoose).reserveConversation(fence, fence.epoch)
      : undefined;
    if (reserved === null) return null;
    const target = reserved?.id;
    const strictProject =
      initialProject?.conversationId === (newConversationId ?? conversationId) &&
      metadata?.noUpsert !== true
        ? initialProject
        : undefined;
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      const { getMessages } = getMessageMethods();

      if (metadata?.context) {
        logger.debug(`[saveConvo] ${metadata.context}`);
      }

      const appendMessageIds = metadata?.appendMessageIds;
      const update: Record<string, unknown> = { ...convo, user: userId };
      stripFields(update, CHAT_PUBLICATION_FIELDS);
      delete update.generationWriteEpoch;
      delete update.isTemporary;
      delete update.expiredAt;
      /* Read-state fields are server-owned. A stale marker must never be reintroduced by a
       * metadata save after a real reply cleared it. */
      delete update.lastResponseIsManual;
      delete update.isMarkedUnread;
      delete update.lastResponseAt;
      delete update.lastResponseMessageId;
      delete update.initial_agent_id;
      delete update.titleSetByUser;
      delete update.sessionStarted;
      delete update.startDue;
      delete update.startNotes;
      delete update.titleRevision;
      delete update.titleDue;
      if (metadata?.titleSource === 'manual') {
        update.titleSetByUser = true;
      }
      /* Remembered tool approvals are granted only by a validated resume. */
      delete update.toolApprovalAllows;
      /* The left-out files change one id at a time through `setConvoFileExclusion`; a save that
       * carries a copy of the list would put back what another tab just changed. */
      delete update.excludedFiles;
      stripFields(update, LANE_PRIVATE_FIELDS);
      stripFields(update, CONTEXT_PRIVATE_FIELDS);
      /** Ordinary saves may seed a decision, but only an explicit move may replace it. */
      const decisionOnInsert = {
        ...(convo.codeEnvironmentMode != null && {
          codeEnvironmentMode: convo.codeEnvironmentMode,
        }),
        ...(convo.codeWorkspaces != null && { codeWorkspaces: convo.codeWorkspaces }),
      };
      delete update.codeEnvironmentRevision;
      delete update.codeApprovalModeChangedAt;
      delete update.codeEnvironmentMode;
      delete update.codeWorkspaces;
      stripActorCheckpointFields(update);
      stripFields(update, [
        'retentionAligned',
        'retentionTags',
        'retentionDeadline',
        'fixedScheduleHold',
        'fixedScheduleClaim',
      ]);
      delete update.messages;
      const historyScope = { conversationId, user: userId };
      const readMembership = () =>
        Conversation.findOne(historyScope)
          .select({ _id: 1, chatMembershipRevision: 1 })
          .session(deps?.saveSession ?? null)
          .lean<Pick<IConversation, '_id' | 'chatMembershipRevision'>>();
      // Only full rebuilds take a versioned snapshot. Explicit native appends
      // and metadata-only writes never read the parent or the messages here.
      const readHistory = async (parent: Awaited<ReturnType<typeof readMembership>>) => ({
        parent,
        messages: await getMessages(historyScope, '_id'),
      });
      const replacingConversationId = newConversationId && newConversationId !== conversationId;
      let history: Awaited<ReturnType<typeof readHistory>> | undefined;
      if (appendMessageIds == null) {
        // Initial ID assignment inserts a distinct destination. Keep the original
        // message scan ahead of its authoritative source absence check.
        if (replacingConversationId) update.messages = await getMessages(historyScope, '_id');
        else history = await readHistory(await readMembership());
      }
      const unsetFields: Record<string, number> = { ...(metadata?.unsetFields ?? {}) };
      stripFields(unsetFields, CHAT_PUBLICATION_FIELDS);
      delete unsetFields.generationWriteEpoch;
      delete unsetFields.lastResponseIsManual;
      delete unsetFields.isMarkedUnread;
      delete unsetFields.lastResponseMessageId;
      delete unsetFields.lastResponseAt;
      delete unsetFields.initial_agent_id;
      delete unsetFields.titleSetByUser;
      delete unsetFields.sessionStarted;
      delete unsetFields.startDue;
      delete unsetFields.startNotes;
      delete unsetFields.titleRevision;
      delete unsetFields.titleDue;
      delete unsetFields.toolApprovalAllows;
      delete unsetFields.excludedFiles;
      stripFields(unsetFields, LANE_PRIVATE_FIELDS);
      stripFields(unsetFields, CONTEXT_PRIVATE_FIELDS);
      delete unsetFields.codeEnvironmentRevision;
      delete unsetFields.codeApprovalModeChangedAt;
      delete unsetFields.codeEnvironmentMode;
      delete unsetFields.codeWorkspaces;
      stripActorCheckpointFields(unsetFields);
      stripFields(unsetFields, [
        'retentionAligned',
        'retentionTags',
        'retentionDeadline',
        'fixedScheduleHold',
        'fixedScheduleClaim',
      ]);
      let chatProjectIdOnInsert: string | undefined;
      // Turn saves may seed a new conversation, never move or detach an existing one.
      const candidate = strictProject?.id ?? update.chatProjectId;
      delete update.chatProjectId;
      delete unsetFields.chatProjectId;
      if (strictProject == null && metadata?.noUpsert !== true && typeof candidate === 'string') {
        const filing = await projectAccess.filterFilingProjects(userId, [candidate], {
          opened: openedProjectId,
          session: deps?.saveSession,
        });
        if (filing.has(candidate)) {
          chatProjectIdOnInsert = candidate;
        }
      }

      if (newConversationId) {
        update.conversationId = newConversationId;
      }

      let retentionOnInsert: { expiredAt: Date; isTemporary: boolean } | undefined;
      const forcedTemporary = isForcedTemporaryRetention(interfaceConfig?.retentionMode);
      if (expiredAt instanceof Date && !Number.isNaN(expiredAt.getTime())) {
        if (forcedTemporary) {
          update.isTemporary = true;
        } else if (typeof isTemporary === 'boolean') {
          update.isTemporary = isTemporary;
        }
        update.expiredAt = expiredAt;
      } else if (forcedTemporary) {
        update.isTemporary = true;
        try {
          update.expiredAt = createTempChatExpirationDate(interfaceConfig);
        } catch (err) {
          logger.error('Error creating temporary chat expiration date:', err);
          logger.info(`---\`saveConvo\` context: ${metadata?.context}`);
          update.expiredAt = createFallbackRetentionDate();
        }
      } else if (interfaceConfig?.retentionMode === RetentionMode.ALL) {
        if (typeof isTemporary === 'boolean') {
          update.isTemporary = isTemporary;
        }
        if (
          typeof isTemporary === 'boolean' ||
          interfaceConfig.generalChatRetention === undefined
        ) {
          try {
            update.expiredAt = createChatExpirationDate(interfaceConfig, isTemporary);
          } catch (err) {
            logger.error('Error creating chat expiration date:', err);
            logger.info(`---\`saveConvo\` context: ${metadata?.context}`);
            update.expiredAt = createFallbackRetentionDate();
          }
        } else {
          try {
            retentionOnInsert = {
              expiredAt: createChatExpirationDate(interfaceConfig, false),
              isTemporary: false,
            };
          } catch (err) {
            logger.error('Error creating chat expiration date:', err);
            logger.info(`---\`saveConvo\` context: ${metadata?.context}`);
            retentionOnInsert = {
              expiredAt: createFallbackRetentionDate(),
              isTemporary: false,
            };
          }
        }
      } else if (isTemporary === true) {
        update.isTemporary = true;
        try {
          update.expiredAt = createTempChatExpirationDate(interfaceConfig);
        } catch (err) {
          logger.error('Error creating temporary chat expiration date:', err);
          logger.info(`---\`saveConvo\` context: ${metadata?.context}`);
          update.expiredAt = createFallbackRetentionDate();
        }
      } else if (isTemporary === false) {
        update.isTemporary = false;
        update.expiredAt = null;
      }

      const responseDeadline =
        update.expiredAt instanceof Date ? update.expiredAt : retentionOnInsert?.expiredAt;
      const retention =
        responseDeadline != null || interfaceConfig?.retentionMode === RetentionMode.ALL;
      const claimWrite =
        claim &&
        (() => claim({ user: userId, conversationId }, { retention, session: deps?.saveSession }));
      /** Files the conversation lists are made safe before it is saved, as for a message. */
      await holdFiles(
        mongoose,
        Array.isArray(update.files) ? (update.files as string[]) : [],
        holdScope(userId),
        { expiredAt: responseDeadline },
      );
      if (forcedTemporary && responseDeadline) {
        // Only the insert may set a deadline directly. Existing parents select a single
        // deadline through stampForcedRetention, even when two cached turns race.
        retentionOnInsert = { expiredAt: responseDeadline, isTemporary: true };
        delete update.expiredAt;
        delete update.isTemporary;
        delete unsetFields.expiredAt;
        delete unsetFields.isTemporary;
      }
      if ((!forcedTemporary && responseDeadline) || replacingConversationId) {
        const stored = await Conversation.findOne({ user: userId, conversationId })
          .session(deps?.saveSession ?? null)
          .select('tenantId expiredAt isTemporary')
          .lean<
            Pick<IConversation, 'tenantId' | 'expiredAt' | 'isTemporary'> & { _id: Types.ObjectId }
          >();
        const contextTenant = getTenantId();
        const responseOwner = {
          userId,
          tenantId:
            stored?.tenantId ?? (contextTenant === SYSTEM_TENANT_ID ? undefined : contextTenant),
        };
        // Conversation IDs are shared foreign keys for messages, approvals, jobs
        // and checkpoints. newConversationId assigns an initial ID, never renames
        // a persisted conversation independently of those resources.
        if (
          replacingConversationId &&
          (stored || !(await prepareResponseReplacement(responseOwner, conversationId)))
        ) {
          return { message: 'Conversation ID cannot be replaced after persistence.' };
        }
        const deadline = responseDeadline ?? stored?.expiredAt;
        if (deadline) {
          if (claimWrite) await claimWrite();
          await retainResponses(
            responseOwner,
            newConversationId || conversationId,
            stored?.expiredAt && stored.expiredAt < deadline ? stored.expiredAt : deadline,
          );
        }
        /* The write below would hide a stored chat while it still counted toward its bookmarks;
         * converting it first, as `stampForcedRetention` does, releases them once. */
        if (
          stored != null &&
          stored.isTemporary !== true &&
          update.isTemporary === true &&
          update.expiredAt instanceof Date
        ) {
          await convertToTemporary(userId, stored._id, update.expiredAt);
        }
      }

      const createdAtOnInsert =
        metadata?.createdAtOnInsert instanceof Date &&
        !Number.isNaN(metadata.createdAtOnInsert.getTime())
          ? metadata.createdAtOnInsert
          : undefined;
      /**
       * Metadata-only edits (pinning) must not read as activity: the sidebar orders
       * chats by `updatedAt`, so bumping it would hoist an untouched chat to Today.
       */
      const preserveUpdatedAt = metadata?.preserveUpdatedAt === true;
      const updatesArchiveState = typeof update.isArchived === 'boolean';
      if (!preserveUpdatedAt && (createdAtOnInsert || updatesArchiveState)) {
        update.updatedAt = new Date();
      }

      const timestampOptions: { timestamps?: false } = {};
      if (updatesArchiveState || createdAtOnInsert || preserveUpdatedAt) {
        timestampOptions.timestamps = false;
      }

      const canUpsert = metadata?.noUpsert !== true && metadata?.titleSource !== 'generated';
      const initialAgentId =
        canUpsert &&
        typeof metadata?.initialAgentId === 'string' &&
        metadata.initialAgentId.trim() !== ''
          ? metadata.initialAgentId
          : null;

      const titleOnInsert =
        canUpsert && initialSession?.conversationId === (newConversationId ?? conversationId)
          ? initialSession.title
          : undefined;
      const initialTitle =
        canUpsert && metadata?.titleSource === 'initial' && typeof update.title === 'string'
          ? update.title
          : undefined;
      if (titleOnInsert || metadata?.titleSource === 'initial') {
        delete update.title;
        delete unsetFields.title;
      }

      const setTitleDueOnInsert =
        titleDue === true &&
        !titleOnInsert &&
        !initialTitle &&
        metadata?.titleSource !== 'manual' &&
        metadata?.titleSource !== 'generated' &&
        update.isTemporary !== true &&
        retentionOnInsert?.isTemporary !== true;

      const buildOperation = (setFields: Record<string, unknown>) => {
        const operation: Record<string, unknown> = {
          $set: target ? { ...setFields, conversationId } : setFields,
        };
        if (metadata?.titleSource === 'manual') {
          operation.$inc = { titleRevision: 1 };
        }
        if (appendMessageIds != null && appendMessageIds.length > 0) {
          operation.$addToSet = { messages: { $each: appendMessageIds } };
        }
        /* Two responses can persist concurrently, and the older one can reach the write last.
         * `$max` keeps whichever stamp is later without a pipeline update, which the
         * DocumentDB targets rule out. */
        if (setFields.lastResponseAt instanceof Date) {
          const { lastResponseAt, ...withoutReplyStamp } = setFields;
          operation.$set = {
            ...withoutReplyStamp,
            isMarkedUnread: false,
            lastSeenAt: new Date(UNSEEN_REPLY_WATERMARK),
          };
          operation.$max = { lastResponseAt };
          operation.$unset = { lastResponseIsManual: '' };
        }
        if (Object.keys(unsetFields).length > 0) {
          operation.$unset = {
            ...(operation.$unset as Record<string, unknown> | undefined),
            ...unsetFields,
          };
        }
        if (metadata?.titleSource === 'manual' || metadata?.titleSource === 'generated') {
          operation.$unset = {
            ...(operation.$unset as Record<string, unknown> | undefined),
            titleDue: '',
          };
        }
        const createdAtForInsert = updatesArchiveState
          ? (createdAtOnInsert ??
            (!preserveUpdatedAt && update.updatedAt instanceof Date ? update.updatedAt : undefined))
          : createdAtOnInsert;
        operation.$setOnInsert = {
          initial_agent_id: initialAgentId,
          ...(initialTitle && { title: initialTitle }),
          ...(titleOnInsert && {
            title: titleOnInsert,
            titleSetByUser: true,
            sessionStarted: true,
          }),
          ...(metadata?.startsLater && { startDue: true }),
          ...(setTitleDueOnInsert && { titleDue: true }),
          ...decisionOnInsert,
          ...retentionOnInsert,
          ...(chatProjectIdOnInsert ? { chatProjectId: chatProjectIdOnInsert } : {}),
          ...(createdAtForInsert ? { createdAt: createdAtForInsert } : {}),
        };
        return operation;
      };

      const baseFilter = {
        ...(target && fence
          ? { _id: target, generationWriteEpoch: fence.epoch }
          : { conversationId, user: userId }),
        // Initial ID assignment must never match a source inserted after the
        // absence check. Upsert may create the new ID, but cannot rename that row.
        ...(replacingConversationId ? { _id: { $exists: false } } : {}),
        ...(metadata?.titleSource === 'generated' && {
          titleSetByUser: { $ne: true },
          title: { $in: [null, '', 'New Chat'] },
        }),
      };
      const projection = metadata?.omitMessages ? { messages: 0 as const } : undefined;
      const runUpdate = (
        filter: Record<string, unknown>,
        operation: Record<string, unknown>,
        upsert: boolean,
      ) => {
        const updateParent = (
          where: Record<string, unknown>,
          update: Record<string, unknown>,
          insert: boolean,
          materializing = false,
        ) =>
          Conversation.findOneAndUpdate(where, update, {
            returnDocument: 'after',
            upsert: insert,
            includeResultMetadata: true,
            projection,
            session: deps?.saveSession,
            ...(deps?.durable && { writeConcern: durableWrite(mongoose) }),
            ...timestampOptions,
            ...(materializing && {
              overwriteImmutable: true,
              timestamps: { createdAt: false, updatedAt: timestampOptions.timestamps !== false },
            }),
          }) as unknown as Promise<ConversationUpdateResult>;
        const write = async (
          where: Record<string, unknown>,
          changes: Record<string, unknown>,
          insert: boolean,
          materializing = false,
        ): Promise<ConversationUpdateResult> => {
          if (!history) return updateParent(where, changes, insert, materializing);
          // Each publication or rollback advances the revision only after the
          // rows that the next scan should observe are already durable. A late
          // scan cannot drop a completed append or restore a deleted reference.
          for (let attempt = 0; attempt < 4; attempt++) {
            const revision = history.parent?.chatMembershipRevision;
            const guarded = {
              ...where,
              ...(history.parent && where._id == null && { _id: history.parent._id }),
              chatMembershipRevision: revision ?? { $exists: false },
            };
            const next = {
              ...changes,
              $set: { ...(changes.$set as object), messages: history.messages },
            };
            let result: ConversationUpdateResult | undefined;
            try {
              result = await updateParent(guarded, next, insert && !history.parent, materializing);
              if (result.value) return result;
            } catch (error) {
              // A first native upsert can race a Chat-created parent at the
              // unique owner/tenant/conversation index. Recheck that identity.
              if (!insert || (error as { code?: number }).code !== 11000) throw error;
            }
            const current = await readMembership();
            if (
              String(current?._id) === String(history.parent?._id) &&
              current?.chatMembershipRevision === revision
            ) {
              if (result) return result;
              throw new Error('Conflicting conversation identity');
            }
            history = await readHistory(current);
          }
          throw new Error('Conversation membership changed during history rebuild');
        };
        const chat = metadata?.chatPublication;
        if (chat) {
          if (target && target !== chat.target)
            throw new Error('Conflicting Chat write destination');
          if (
            appendMessageIds?.length !== chat.messageRefs.length ||
            appendMessageIds.some((id, index) => String(id) !== chat.messageRefs[index])
          ) {
            throw new Error('Chat publication references do not match the reservation');
          }
          const owned = { _id: chat.target, chatWriteReservations: chat.token };
          // The terminal proof and membership change share the guarded parent write.
          operation.$addToSet = {
            ...(operation.$addToSet as object),
            chatPublishedTickets: chat.token,
          };
          operation.$inc = { ...(operation.$inc as object), chatMembershipRevision: 1 };
          const removeTicket = { chatWriteReservations: chat.token };
          if (!chat.fresh)
            return write({ ...filter, ...owned }, { ...operation, $pull: removeTicket }, false);
          if (target || replacingConversationId)
            throw new Error('Conflicting Chat write destination');
          const { $setOnInsert, $set, ...rest } = operation;
          const unsets = rest.$unset;
          return write(
            {
              ...owned,
              conversationId: 'chat-reservation:' + chat.token,
              user: { $exists: false },
            },
            {
              ...rest,
              $pull: removeTicket,
              $set: {
                createdAt: new Date(),
                ...(!(unsets && typeof unsets === 'object' && 'expiredAt' in unsets) && {
                  expiredAt: null,
                }),
                ...($setOnInsert as object),
                ...($set as object),
                conversationId,
              },
            },
            false,
            true,
          ).then((result) => {
            if (result.value)
              result.lastErrorObject = { ...result.lastErrorObject, updatedExisting: false };
            return result;
          });
        }
        const turn = metadata?.responsePublication;
        if (turn && !turn.fresh) {
          if (turn.tracked)
            operation.$inc = { ...(operation.$inc as object), chatMembershipRevision: 1 };
          return write(
            { ...filter, _id: turn.target, updatedAt: turn.updatedAt ?? null },
            operation,
            false,
          );
        }
        if (turn) {
          // What an upsert would have stored: insert-only fields, and no expiry of its own.
          const { $setOnInsert, $set, $unset, ...rest } = operation;
          const fields = {
            createdAt: new Date(),
            ...($setOnInsert as object),
            ...($set as object),
            conversationId,
          };
          return write(
            {
              _id: turn.target,
              conversationId: chatPlaceholder(turn.token),
              user: { $exists: false },
            },
            {
              ...rest,
              $set: fields,
              $unset: { ...($unset as object), ...(!('expiredAt' in fields) && { expiredAt: '' }) },
            },
            false,
            true,
          ).then((result) => {
            if (result.value)
              result.lastErrorObject = { ...result.lastErrorObject, updatedExisting: false };
            return result;
          });
        }
        if (!target) return write(filter, operation, upsert);
        const stored = { ...filter, conversationId, user: userId };
        // A row this generation already stored is no longer a placeholder.
        if (!upsert || reserved?.fresh === false) return write(stored, operation, false);
        return (async () => {
          const { $setOnInsert, $set, ...rest } = operation;
          const unset = rest.$unset;
          const fresh = await write(
            { ...filter, conversationId: `generation-reservation:${target}` },
            {
              ...rest,
              $set: {
                ...missingDefaults(Conversation, operation),
                createdAt: new Date(),
                // The placeholder's own expiry must not outlive it into the conversation.
                ...(!(unset && typeof unset === 'object' && 'expiredAt' in unset) && {
                  expiredAt: null,
                }),
                ...($setOnInsert as object),
                ...($set as object),
              },
            },
            false,
            true,
          );
          if (fresh.value) {
            fresh.lastErrorObject = { ...fresh.lastErrorObject, updatedExisting: false };
            return fresh;
          }
          return write(stored, operation, false);
        })();
      };

      // Keep the verification next to the upsert, after other awaited write preparation.
      if (strictProject != null) {
        const id = strictProject.id;
        if (id == null) {
          if (!(await strictProject.verify())) throw new Error('Event automation changed');
        } else {
          if (!isValidObjectIdString(id)) throw new Error('Project context unavailable');
          const [filing, verified] = await Promise.all([
            projectAccess.filterFilingProjects(userId, [id], {
              tenantId: strictProject.tenantId,
              session: deps?.saveSession,
            }),
            strictProject.verify(),
          ]);
          if (!filing.has(id) || !verified) throw new Error('Project context unavailable');
          chatProjectIdOnInsert = id;
        }
      }

      if (claimWrite) await claimWrite();
      if (target && !canUpsert) {
        Object.assign(baseFilter, { user: userId, conversationId });
      }
      let conversationResult: ConversationUpdateResult;
      if (update.isArchived === true) {
        /** DocumentDB documents no support for pipeline-form updates on any engine
         * version (`misc/documentdb/documentdb-compat.md`), so the stamp is applied
         * by compare-and-set instead of `$cond`. Matching on the flag is what keeps
         * it atomic: only the write that finds the chat unarchived stamps it, so a
         * duplicate or retried archive cannot move `archivedAt`, and an unarchive
         * that lands first is re-stamped rather than left bare. */
        const withoutStamp = { ...update };
        delete withoutStamp.archivedAt;
        const stamped = { ...withoutStamp, archivedAt: update.archivedAt ?? new Date() };

        const runArchiveWrites = async () => {
          const transitioned = await runUpdate(
            { ...baseFilter, isArchived: { $ne: true } },
            buildOperation(stamped),
            false,
          );
          if (transitioned.value) {
            return transitioned;
          }
          return runUpdate(
            { ...baseFilter, isArchived: true },
            buildOperation(withoutStamp),
            false,
          );
        };

        conversationResult = await runArchiveWrites();
        /** Both conditional writes miss when the flag flips between them: the chat was
         * already archived when the first ran and unarchived again before the second.
         * That is a live conversation, so confirm it is really gone before letting the
         * route answer 404, and retry the pair when it is not. */
        for (let attempt = 0; !conversationResult.value && attempt < 2; attempt++) {
          if (!(await Conversation.exists(baseFilter).session(deps?.saveSession ?? null))) {
            break;
          }
          conversationResult = await runArchiveWrites();
        }
        if (!conversationResult.value && canUpsert) {
          conversationResult = await runUpdate(baseFilter, buildOperation(stamped), true);
        }
        if (!conversationResult.value) {
          /** Alternating archive and unarchive requests can split every attempt, so
           * exhausting the retries still proves nothing about whether the chat exists.
           * Answer with its actual current state rather than reporting it missing. */
          const current = await Conversation.findOne(baseFilter, projection).session(
            deps?.saveSession ?? null,
          );
          if (current) {
            conversationResult = {
              value: current as unknown as ConversationUpdateResult['value'],
              lastErrorObject: { updatedExisting: true },
            };
          }
        }
      } else {
        conversationResult = await runUpdate(
          baseFilter,
          buildOperation(updatesArchiveState ? { ...update, archivedAt: null } : update),
          canUpsert,
        );
      }
      const conversation = conversationResult.value;
      const fenceFilter = target && fence ? { generationWriteEpoch: fence.epoch } : {};

      if (!conversation) {
        logger.debug('[saveConvo] Conversation not found, skipping update');
        return null;
      }
      if (reserved) reserved.fresh = false;

      if (forcedTemporary) {
        const deadline = await stampForcedRetention(
          { userId, interfaceConfig },
          { conversationId: conversation.conversationId },
          responseDeadline,
        );
        if (deadline) {
          conversation.isTemporary = true;
          conversation.expiredAt = deadline;
          conversation.tags = [];
        }
      }

      /** `$setOnInsert` only reaches a chat this save creates, yet a chat whose earlier turns never
       * involved a code-capable agent holds no decision either: without this fill its first
       * workspace choice is dropped and the next turn starts undecided again. The filter repeats
       * that absence, so a concurrent writer that decided first keeps its decision and a chat that
       * already holds one is never touched. Only a whole decision seeds a row, never bare
       * selections. */
      if (
        decisionOnInsert.codeEnvironmentMode != null &&
        conversation.codeEnvironmentMode == null &&
        (conversation.codeWorkspaces?.length ?? 0) === 0
      ) {
        const seeded = await Conversation.updateOne(
          {
            _id: conversation._id,
            ...fenceFilter,
            codeEnvironmentMode: { $in: [null] },
            $or: [{ codeWorkspaces: { $in: [null] } }, { codeWorkspaces: { $size: 0 } }],
          },
          { $set: decisionOnInsert },
          { timestamps: false, session: deps?.saveSession },
        );
        if (seeded.modifiedCount > 0) {
          Object.assign(conversation, decisionOnInsert);
        }
      }

      /** Reuse the saved row's chat type when callers omit it, preserving existing deadlines. */
      let backfilledExpiredAt = false;
      if (
        interfaceConfig?.retentionMode === RetentionMode.ALL &&
        interfaceConfig.generalChatRetention !== undefined &&
        typeof isTemporary !== 'boolean' &&
        conversation.expiredAt == null
      ) {
        const deadline = createChatExpirationDate(
          interfaceConfig,
          conversation.isTemporary === true,
        );
        if (claimWrite) await claimWrite();
        await retainResponses(
          { userId, tenantId: conversation.tenantId },
          conversationId,
          deadline,
        );
        const result = await Conversation.updateOne(
          {
            _id: conversation._id,
            ...fenceFilter,
            expiredAt: null,
            isTemporary: conversation.isTemporary === true ? true : { $ne: true },
          },
          { $set: { expiredAt: deadline } },
          { timestamps: false, session: deps?.saveSession },
        );
        if (result.modifiedCount > 0) {
          conversation.expiredAt = deadline;
          backfilledExpiredAt = true;
        }
      }

      /* Advance the version and reset catch-up atomically. The database CAS orders
       * concurrent replies even when their application hosts disagree about wall-clock time. */
      let replyStampApplied = false;
      if (metadata?.stampReply === true) {
        const responseMessageId = metadata.replyMessageId;
        if (typeof responseMessageId === 'string' && responseMessageId.length > 0) {
          try {
            const stamped = await stampReplyWithCas(
              Conversation,
              { _id: conversation._id, ...fenceFilter },
              responseMessageId,
              {
                lastResponseAt: 1,
                lastResponseMessageId: 1,
                lastResponseIsManual: 1,
                isMarkedUnread: 1,
                lastSeenAt: 1,
                updatedAt: 1,
              },
              // The stamp runs outside the save session and cannot assume its writes are visible.
              deps?.saveSession
                ? undefined
                : {
                    lastResponseAt: conversation.lastResponseAt,
                    updatedAt: conversation.updatedAt,
                  },
            );
            if (stamped) {
              /* The caller hands this document to the client as the turn's conversation, and the
               * seen acknowledgement is bound to the stamp it carries. */
              replyStampApplied = true;
              conversation.lastResponseAt = stamped.stamp;
              conversation.lastResponseMessageId = stamped.conversation.lastResponseMessageId;
              conversation.lastResponseIsManual = stamped.conversation.lastResponseIsManual;
              conversation.isMarkedUnread = stamped.conversation.isMarkedUnread;
              conversation.lastSeenAt = stamped.conversation.lastSeenAt;
              if (stamped.conversation.updatedAt) {
                conversation.updatedAt = stamped.conversation.updatedAt;
              }
            }
          } catch (error) {
            logger.error('[saveConvo] Failed to stamp persisted reply', error);
          }
        }
      }

      if (
        interfaceConfig?.retentionMode === RetentionMode.ALL &&
        typeof isTemporary !== 'boolean' &&
        (conversation.isTemporary == null ||
          (conversation.isTemporary === false && conversation.$isDefault('isTemporary')))
      ) {
        /* This backfill runs after the main write, so it needs the same timestamp
           suppression: otherwise the first pin or archive of a legacy chat under
           `RetentionMode.ALL` bumps `updatedAt` here and lands in Today anyway.
           A reply stamp is the same case for a different reason: the CAS above set `updatedAt`
           to the stamp deliberately, and an away tab that has never cached this conversation
           reads the two disagreeing as a metadata-only promotion, withholding the reply's
           chime and desktop notification. */
        await Conversation.updateOne(
          { _id: conversation._id, ...fenceFilter, isTemporary: { $ne: false } },
          { $set: { isTemporary: false } },
          {
            ...(preserveUpdatedAt || replyStampApplied ? { timestamps: false } : {}),
            session: deps?.saveSession,
          },
        );
        conversation.isTemporary = false;
      }

      /* The conversation and its reply stamp are durable by now, and the caller hands this
         document to the client as the turn's conversation. Project statistics are maintenance
         on a different collection: letting one of their failures reach the catch below would
         answer a successful save with an error, dropping the stamp from the terminal event and
         presenting a reply the user already watched arrive as unread on the next refresh. */
      const maintainProject = async () => {
        try {
          if (conversation.chatProjectId) {
            const isRetentionVisibilityUpdate =
              typeof update.isTemporary === 'boolean' ||
              update.expiredAt !== undefined ||
              backfilledExpiredAt ||
              Object.prototype.hasOwnProperty.call(convo, 'expiredAt') ||
              Object.prototype.hasOwnProperty.call(unsetFields, 'isTemporary') ||
              Object.prototype.hasOwnProperty.call(unsetFields, 'expiredAt');
            /**
             * Saving a conversation that is itself archived or retention-hidden (e.g.
             * renaming or title generation on an archived project chat) must recompute
             * stats rather than take the incremental fast path, otherwise the project's
             * lastConversationAt/Id would point at a chat the project workspace hides.
             */
            const isConversationHidden =
              conversation.isArchived === true ||
              conversation.isTemporary === true ||
              (conversation.expiredAt != null &&
                new Date(conversation.expiredAt).getTime() <= Date.now());
            const isNewConversation = conversationResult.lastErrorObject?.updatedExisting === false;
            const shouldRefreshProjectStats =
              isNewConversation ||
              typeof update.isArchived === 'boolean' ||
              Object.prototype.hasOwnProperty.call(unsetFields, 'isArchived') ||
              isRetentionVisibilityUpdate ||
              isConversationHidden;

            if (shouldRefreshProjectStats) {
              await refreshChatProjectStatsForUser(mongoose, userId, conversation.chatProjectId);
            } else if (!preserveUpdatedAt) {
              await updateChatProjectLastConversationForUser(
                mongoose,
                userId,
                conversation.chatProjectId,
                conversation,
              );
            }
          }
        } catch (error) {
          logger.error('[saveConvo] Failed to maintain project statistics', error);
        }
      };
      await runAfterTransaction(deps?.saveSession, maintainProject);

      return conversation.toObject();
    } catch (error) {
      if (deps?.saveSession || strictProject != null || error instanceof FixedScheduleConflict)
        throw error;
      // The owner of a durable write retries it and reports the cause.
      const duplicate = error instanceof mongoose.mongo.MongoServerError && error.code === 11000;
      if (deps?.durable && !duplicate) throw error;
      logger.error('[saveConvo] Error saving conversation', error);
      if (metadata?.context) {
        logger.info(`[saveConvo] ${metadata.context}`);
      }
      return { message: 'Error saving conversation' };
    }
  }

  async function setConvoCodeApprovalMode(
    user: string,
    conversationId: string,
    mode: CodeApprovalMode,
  ): Promise<void> {
    const scope = await generationFilter(user, conversationId);
    if (!scope) return;
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    await Conversation.updateOne(
      { conversationId, user, ...scope },
      { $set: { codeApprovalMode: mode } },
      { timestamps: false },
    );
  }

  async function changeConvoCodeApprovalMode(
    user: string,
    conversationId: string,
    mode: CodeApprovalMode,
  ): Promise<boolean> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const result = await Conversation.updateOne(
      { conversationId, user },
      { $set: { codeApprovalMode: mode, codeApprovalModeChangedAt: new Date() } },
      { timestamps: false },
    );
    return result.matchedCount > 0;
  }

  async function getConvoCodeApprovalMode(
    user: string,
    conversationId: string,
  ): Promise<StoredCodeApprovalMode> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const stored = await Conversation.findOne({ conversationId, user })
      .select('codeApprovalMode +codeApprovalModeChangedAt -_id')
      .lean<Pick<IConversation, 'codeApprovalMode' | 'codeApprovalModeChangedAt'>>();
    return {
      mode: stored?.codeApprovalMode ?? undefined,
      changedAt: stored?.codeApprovalModeChangedAt?.getTime(),
    };
  }

  async function recordTurnCodeApprovalMode(
    user: string,
    conversationId: string,
    mode: CodeApprovalMode,
    since: number,
  ): Promise<boolean> {
    const scope = await generationFilter(user, conversationId);
    if (!scope) return false;
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const result = await Conversation.updateOne(
      {
        conversationId,
        ...scope,
        user,
        $or: [
          { codeApprovalModeChangedAt: { $exists: false } },
          { codeApprovalModeChangedAt: { $lt: new Date(since) } },
        ],
      },
      { $set: { codeApprovalMode: mode } },
      { timestamps: false },
    );
    return result.modifiedCount > 0;
  }

  /**
   * Flips the pinned flag on its own rather than routing through `saveConvo`.
   *
   * Pinning is pure metadata: it moves no chat between projects, changes nothing the
   * project workspace hides, and opens no retention window, so none of `saveConvo`'s
   * tail work applies. Going direct drops the `getMessages` round trip and the rewrite
   * of the whole message-id array that a one-field toggle would otherwise pay for, and
   * `timestamps: false` keeps the sidebar ordering by real activity.
   *
   * Returns null when no conversation matched, so a pin can never insert one.
   */
  async function setConvoPinned(user: string, conversationId: string, pinned: boolean) {
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      return await Conversation.findOneAndUpdate(
        { conversationId, user },
        { $set: { pinned } },
        { returnDocument: 'after', timestamps: false },
      ).lean<IConversation>();
    } catch (error) {
      logger.error('[setConvoPinned] Error updating pinned state', error);
      throw new Error('Error updating pinned state');
    }
  }

  /**
   * The file ids a conversation leaves out of later turns; none for one that is not stored.
   * With `user`, none for a conversation that is not theirs either, which is what a request
   * answering a client must pass.
   */
  async function getConvoExcludedFiles(conversationId: string, user?: string): Promise<string[]> {
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      const conversation = await Conversation.findOne(
        user == null ? { conversationId } : { conversationId, user },
        'excludedFiles',
      ).lean<IConversation>();
      return conversation?.excludedFiles ?? [];
    } catch (error) {
      logger.error('[getConvoExcludedFiles] Error getting excluded files', error);
      throw new Error('Error getting excluded files');
    }
  }

  /**
   * Marks the channel thread a conversation came from. Only the first stamp lands, so a later
   * turn in another thread cannot move it, and `timestamps: false` keeps the sidebar order.
   */
  async function stampConvoChannel(
    user: string,
    conversationId: string,
    channel: TConversationChannel,
  ): Promise<boolean> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const result = await Conversation.updateOne(
      { conversationId, user, channel: { $exists: false } },
      { $set: { channel } },
      { timestamps: false },
    );
    return result.modifiedCount === 1;
  }

  /**
   * Leaves files out of a conversation's later turns, or takes them back in. One direction per
   * call, so each is a single atomic array update and two tabs changing different files cannot
   * overwrite each other. `timestamps: false` because choosing files is not activity and must
   * not reorder the sidebar.
   *
   * The list is bounded: an exclusion that would carry it past `MAX_EXCLUDED_FILES` matches no
   * document. The bound is on the list as it would be afterwards, so ids that are on it already
   * take no room and repeating a change that landed succeeds again. Only when nothing matched is
   * the conversation read again, to tell a full list from one that is not this user's or does
   * not exist.
   */
  async function setConvoFileExclusion(
    user: string,
    conversationId: string,
    fileIds: string[],
    excluded: boolean,
  ): Promise<FileExclusionResult> {
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      const options = {
        returnDocument: 'after',
        timestamps: false,
        projection: 'excludedFiles',
      } satisfies QueryOptions;
      if (!excluded) {
        const updated = await Conversation.findOneAndUpdate(
          { conversationId, user },
          { $pull: { excludedFiles: { $in: fileIds } } },
          options,
        ).lean<IConversation>();
        return updated == null
          ? { ok: false, error: { code: 'not_found' } }
          : { ok: true, value: updated.excludedFiles ?? [] };
      }
      const updated = await Conversation.findOneAndUpdate(
        {
          conversationId,
          user,
          $expr: {
            $lte: [
              { $size: { $setUnion: [{ $ifNull: ['$excludedFiles', []] }, fileIds] } },
              MAX_EXCLUDED_FILES,
            ],
          },
        },
        { $addToSet: { excludedFiles: { $each: fileIds } } },
        options,
      ).lean<IConversation>();
      if (updated != null) {
        return { ok: true, value: updated.excludedFiles ?? [] };
      }
      const exists = await Conversation.exists({ conversationId, user });
      return { ok: false, error: { code: exists == null ? 'not_found' : 'limit_exceeded' } };
    } catch (error) {
      logger.error('[setConvoFileExclusion] Error updating excluded files', error);
      throw new Error('Error updating excluded files');
    }
  }

  /**
   * Adds one message's id to a conversation's message list, and nothing else.
   *
   * A message write that failed, or that resolved falsy on a duplicate key it could not
   * re-read, leaves its row out of `messages`, and the bare `saveMessage` retries that
   * restore the row never add it. Going direct keeps the repair to what it is: no
   * `getMessages` round trip, no rewrite of the whole array, and no `$set` of fields the
   * caller never meant to touch. `timestamps: false` because repairing a reference is not
   * activity and must not reorder the sidebar.
   *
   * Takes the id as a string so callers stay free of the storage engine's own id type; the
   * cast to it happens here. Returns null when no conversation matched, so a repair can
   * never insert one.
   */
  async function appendConvoMessageReference(
    user: string,
    conversationId: string,
    messageId: string,
  ) {
    if (!isValidObjectIdString(messageId)) {
      logger.warn('[appendConvoMessageReference] Ignoring an unusable message id');
      return null;
    }
    try {
      const scope = await generationFilter(user, conversationId);
      if (!scope) return null;
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      return await Conversation.findOneAndUpdate(
        { conversationId, user, ...scope },
        { $addToSet: { messages: new mongoose.Types.ObjectId(messageId) } },
        { returnDocument: 'after', timestamps: false },
      ).lean<IConversation>();
    } catch (error) {
      logger.error('[appendConvoMessageReference] Error appending the message reference', error);
      throw new Error('Error appending the message reference');
    }
  }

  /** Internal snapshot for a transition. The revision is never exposed in ordinary chat reads. */
  async function getConvoCodeEnvironmentDecision(user: string, conversationId: string) {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    return Conversation.findOne({ user, conversationId })
      .select('conversationId codeEnvironmentMode codeWorkspaces +codeEnvironmentRevision')
      .lean<IConversation>();
  }

  /**
   * Call only AFTER publishing the generation's active job. Atomically advance the fence and
   * return the post-update decision in one round trip. A run that wins invalidates an in-flight
   * transition's revision; a transition that wins is observed by this read.
   */
  /**
   * Remember tools the owner approved for the rest of one conversation. Owner-scoped,
   * idempotent (`$addToSet`), and bounded: the write matches only while the stored list
   * plus the names it does not hold yet fits `max`, so concurrent resumes cannot grow it
   * past the cap and a name already stored costs no room. Returns whether it applied.
   */
  async function addConvoToolApprovalAllows({
    user,
    conversationId,
    toolNames,
    max,
  }: {
    user: string;
    conversationId: string;
    toolNames: string[];
    max: number;
  }): Promise<boolean> {
    const names = [...new Set(toolNames.filter((name) => typeof name === 'string' && name))];
    if (names.length === 0 || names.length > max) {
      return false;
    }
    const scope = await generationFilter(user, conversationId);
    if (!scope) return false;
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const result = await withoutMeiliIndexing(
      Conversation.updateOne(
        {
          user,
          conversationId,
          ...scope,
          $expr: {
            $lte: [
              { $size: { $setUnion: [{ $ifNull: ['$toolApprovalAllows', []] }, names] } },
              max,
            ],
          },
        },
        { $addToSet: { toolApprovalAllows: { $each: names } } },
        { timestamps: false },
      ),
    );
    return result.matchedCount === 1;
  }

  /**
   * Reserve the next lane report sequence number for an owner's conversation. The counter lives in
   * the database, so every replica draws from one order that no process clock can skew, and the
   * number is taken when a command settles, before its write is attempted. Resolves to null when
   * the conversation does not exist yet for this owner.
   */
  async function reserveConvoLaneGitSeq(
    user: string,
    conversationId: string,
  ): Promise<number | null> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const reserved = await withoutMeiliIndexing(
      Conversation.findOneAndUpdate(
        { user, conversationId, ...activeExpirationFilter<IConversation>() },
        { $inc: { laneGitSeq: 1 } },
        { returnDocument: 'after', timestamps: false },
      ),
    )
      .select('laneGitSeq')
      .lean<Pick<IConversation, 'laneGitSeq'> | null>();
    return reserved?.laneGitSeq ?? null;
  }

  /**
   * The route and attachment epoch a lane recorder needs, in one owner-scoped read. A subagent
   * thread's route names the visible conversation its lane belongs to. The epoch advances only
   * when the owner moves or detaches the workspace (never when a generation is admitted), so a
   * report captured before a move away and back to the same workspace still reads as stale.
   * Resolves to null for a conversation that does not exist yet, or is not this owner's.
   */
  async function getConvoLaneContext(
    user: string,
    conversationId: string,
  ): Promise<ConvoLaneContext | null> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const now = new Date();
    /**
     * The thread and its visible root in one operation, so the epoch cannot move between two
     * reads. The tenant plugin scopes only the base collection of an aggregate, never the joined
     * one, so the join is narrowed here to the same owner, tenant and visibility as the base row:
     * a root outside them reads as absent, exactly as it did when it was read on its own.
     */
    const [row] = await Conversation.aggregate<{
      subagentThread?: IConversation['subagentThread'] | null;
      codeAttachmentEpoch?: number;
      _root?: Array<{ codeAttachmentEpoch?: number }>;
    }>([
      { $match: { user, conversationId, ...activeExpirationFilter<IConversation>() } },
      {
        $lookup: {
          from: 'conversations',
          localField: 'subagentThread.rootConversationId',
          foreignField: 'conversationId',
          as: '_root',
        },
      },
      {
        $project: {
          subagentThread: 1,
          codeAttachmentEpoch: 1,
          _root: {
            $filter: {
              input: '$_root',
              as: 'r',
              cond: {
                $and: [
                  { $eq: ['$$r.user', user] },
                  { $eq: [{ $ifNull: ['$$r.tenantId', null] }, { $ifNull: ['$tenantId', null] }] },
                  {
                    $or: [
                      { $eq: [{ $ifNull: ['$$r.expiredAt', null] }, null] },
                      { $gt: ['$$r.expiredAt', now] },
                    ],
                  },
                ],
              },
            },
          },
        },
      },
      { $limit: 1 },
    ]);
    if (row == null) return null;
    const rootId = row.subagentThread?.rootConversationId;
    /** A thread's report is written to its visible root, so it is fenced by the root's epoch. */
    const fenced = rootId && rootId !== conversationId ? row._root?.[0] : row;
    return {
      subagentThread: row.subagentThread ?? null,
      codeAttachmentEpoch: fenced?.codeAttachmentEpoch ?? 0,
    };
  }

  /**
   * Record the branch and head a conversation's code lane last reported. Owner-scoped and fenced
   * by the sequence number reserved when the command settled: the write matches only while the
   * stored report carries a lower one, so a delayed older report, from this process or another
   * replica, can never replace a newer state. When the caller names the workspace the command ran
   * in, the write also matches only while the conversation is still attached to it, so a report
   * queued before a move or detach cannot bring the old workspace's lane back. A conversation
   * with no stored workspace (an agent default) accepts the report unless the caller requires a
   * recorded one. Server-written only: generic saves and imports cannot set it. An expired
   * temporary chat is treated as gone, here and in the reservation and the read, the way every
   * other owner-scoped conversation access treats it. Resolves to whether the write applied; false
   * means a newer report is already stored, the workspace no longer matches, or there is no such
   * conversation for this owner.
   */
  async function setConvoLaneGit({
    user,
    conversationId,
    laneGit,
    repo,
    pullRequest,
    seq,
    workspace,
  }: {
    user: string;
    conversationId: string;
    laneGit: Pick<NonNullable<IConversation['laneGit']>, 'branch' | 'head'>;
    repo?: string;
    pullRequest?: number;
    seq: number;
    workspace?: { environmentId: string; workspaceId: string; required?: boolean; epoch?: number };
  }): Promise<boolean> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const epochFence =
      workspace?.epoch == null
        ? []
        : [
            {
              codeAttachmentEpoch: workspace.epoch === 0 ? { $in: [null, 0] } : workspace.epoch,
            },
          ];
    const workspaceFence =
      workspace == null
        ? []
        : [
            ...epochFence,
            {
              $or: [
                {
                  codeWorkspaces: {
                    $elemMatch: {
                      environmentId: workspace.environmentId,
                      workspaceId: workspace.workspaceId,
                    },
                  },
                },
                ...(workspace.required === true
                  ? []
                  : [
                      {
                        codeEnvironmentMode: { $ne: 'without_attached' as const },
                        $or: [
                          { codeWorkspaces: { $exists: false } },
                          { codeWorkspaces: null },
                          { codeWorkspaces: { $size: 0 } },
                        ],
                      },
                    ]),
              ],
            },
          ];
    const fences: QueryFilter<IConversation>[] = [
      {
        $or: [
          { 'laneGit.seq': { $exists: false } },
          { 'laneGit.seq': null },
          { 'laneGit.seq': { $lt: seq } },
        ],
      },
      ...workspaceFence,
    ];
    const write = async (
      lane: QueryFilter<IConversation> | null,
      update: UpdateQuery<IConversation>,
    ): Promise<boolean> => {
      const result = await withoutMeiliIndexing(
        Conversation.updateOne(
          {
            user,
            conversationId,
            ...activeExpirationFilter<IConversation>(),
            $and: lane == null ? fences : [...fences, lane],
          },
          update,
          { timestamps: false },
        ),
      );
      return result.modifiedCount === 1;
    };
    const replaced = {
      branch: laneGit.branch,
      head: laneGit.head,
      ...(repo ? { repo } : {}),
      ...(pullRequest != null ? { pullRequest } : {}),
      seq,
    };
    if (pullRequest != null) return write(null, { $set: { laneGit: replaced } });
    /**
     * A report without a link keeps the one already recorded while the lane is still on that
     * branch and repository, and drops it otherwise. Plain updates rather than an aggregation
     * pipeline, which Amazon DocumentDB rejects: the first matches only the same lane and sets its
     * fields one by one, the second only another lane and replaces the whole state. A concurrent
     * write can move the stored lane between the two, so they are retried once.
     */
    const sameLane = { 'laneGit.branch': laneGit.branch, 'laneGit.repo': repo || null };
    for (let attempt = 0; attempt < 2; attempt++) {
      const kept = await write(sameLane, {
        $set: {
          'laneGit.branch': laneGit.branch,
          'laneGit.head': laneGit.head,
          'laneGit.seq': seq,
        },
      });
      if (kept) return true;
      if (await write({ $nor: [sameLane] }, { $set: { laneGit: replaced } })) return true;
    }
    return false;
  }

  async function getConvoContextAnchor(
    user: string,
    conversationId: string,
  ): Promise<IContextEntry[] | null> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const stored = await Conversation.findOne({ user, conversationId })
      .select('contextAnchor')
      .lean<Pick<IConversation, 'contextAnchor'> | null>();
    return stored?.contextAnchor ?? null;
  }

  async function setConvoContextAnchor({
    user,
    conversationId,
    anchor,
  }: {
    user: string;
    conversationId: string;
    anchor: IContextEntry[];
  }): Promise<boolean> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    /** Server-written once per segment, not a turn write: no schedule claim or generation fence. */
    const result = await withoutMeiliIndexing(
      Conversation.updateOne(
        { user, conversationId, contextAnchor: { $exists: false } },
        { $set: { contextAnchor: anchor } },
        { timestamps: false },
      ),
    );
    if (result.modifiedCount === 1) {
      await recheckEntries(mongoose, 'Conversation', { user, conversationId }, anchor);
      return true;
    }
    const anchored = await Conversation.exists({
      user,
      conversationId,
      contextAnchor: { $exists: true },
    });
    return anchored != null;
  }

  /** The last reported lane state, or null when the conversation has none or is not the owner's. */
  async function getConvoLaneGit(
    user: string,
    conversationId: string,
  ): Promise<Omit<NonNullable<IConversation['laneGit']>, 'seq'> | null> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const stored = await Conversation.findOne({
      user,
      conversationId,
      ...activeExpirationFilter<IConversation>(),
    })
      .select('laneGit')
      .lean<Pick<IConversation, 'laneGit'> | null>();
    if (stored?.laneGit == null) return null;
    const { branch, head, repo, pullRequest } = stored.laneGit;
    return {
      branch,
      head,
      ...(repo ? { repo } : {}),
      ...(pullRequest != null ? { pullRequest } : {}),
    };
  }

  /** A task may outlive its chat, or belong to a hidden thread. Check all candidates
   * together and read only their ids, never the embedded message list. */
  async function getListedChatIds(
    user: string,
    ids: string[],
    tenantId?: string,
  ): Promise<string[]> {
    if (!ids.length) return [];
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const rows = await Conversation.find({
      $and: [
        {
          user,
          conversationId: { $in: ids },
          isTemporary: { $ne: true },
        },
        tenantRows(tenantId),
        getHumanConversationFilter(),
        getVisibleConversationRetentionFilter(),
      ],
    })
      .select('conversationId -_id')
      .lean<Array<{ conversationId: string }>>();
    return rows.map(({ conversationId }) => conversationId);
  }

  /**
   * The last reported lane state of each of the owner's conversations that has one, in one query.
   * A conversation that is missing, expired, another owner's or has no lane is simply absent, so a
   * caller cannot tell them apart.
   */
  async function getConvosLaneGit(
    user: string,
    conversationIds: string[],
  ): Promise<Array<{ conversationId: string; laneGit: ConvoLaneGitView }>> {
    if (conversationIds.length === 0) return [];
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const stored = await Conversation.find({
      user,
      conversationId: { $in: conversationIds },
      laneGit: { $exists: true, $ne: null },
      ...activeExpirationFilter<IConversation>(),
    })
      .select('conversationId laneGit')
      .lean<Array<Pick<IConversation, 'conversationId' | 'laneGit'>>>();
    return stored.flatMap(({ conversationId, laneGit }) => {
      if (laneGit == null || conversationId == null) return [];
      const { branch, head, repo, pullRequest } = laneGit;
      return [
        {
          conversationId,
          laneGit: {
            branch,
            head,
            ...(repo ? { repo } : {}),
            ...(pullRequest != null ? { pullRequest } : {}),
          },
        },
      ];
    });
  }

  async function readScheduleRetryCodeEnvironmentDecision({
    user,
    tenantId,
    conversationId,
  }: Parameters<ConversationMethods['readScheduleRetryCodeEnvironmentDecision']>[0]) {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    // The tenant middleware also applies its own predicate; neither scope can replace the other.
    return Conversation.findOne({ user, conversationId, $and: [{ tenantId }] })
      .select('conversationId codeEnvironmentMode codeWorkspaces +codeAttachmentEpoch')
      .lean<IConversation>();
  }

  /**
   * The decision a run is admitted on, with the attachment epoch of that same document. The epoch
   * is `0` for a conversation never moved, so a lane report can be fenced by exactly the snapshot
   * the workspace came from instead of a second read that a move could slip between.
   */
  async function readAdmittedConvoCodeEnvironmentDecision(user: string, conversationId: string) {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const admitted = await withoutMeiliIndexing(
      Conversation.findOneAndUpdate(
        { user, conversationId },
        { $inc: { codeEnvironmentRevision: 1 } },
        { returnDocument: 'after', timestamps: false },
      ),
    )
      .select('conversationId codeEnvironmentMode codeWorkspaces +codeAttachmentEpoch')
      .lean<IConversation>();
    return admitted == null
      ? admitted
      : { ...admitted, codeAttachmentEpoch: admitted.codeAttachmentEpoch ?? 0 };
  }

  /**
   * Compare-and-swap for an owner's explicit replacement of a code-environment decision, whether
   * that attaches an environment, moves to another, or leaves attached execution behind.
   * The filter repeats the stored decision being replaced, so a writer that changed it first
   * leaves this update unmatched rather than overwritten. A missing and a null mode both
   * describe a legacy decision inferred from its selections. Leaving attached execution clears
   * the selections outright: a decision that kept them would read as attached again.
   */
  async function replaceConvoCodeEnvironmentDecision({
    user,
    conversationId,
    expected,
    codeEnvironmentMode,
    codeWorkspaces,
  }: {
    user: string;
    conversationId: string;
    expected: Pick<
      IConversation,
      'codeEnvironmentMode' | 'codeWorkspaces' | 'codeEnvironmentRevision'
    >;
  } & (
    | {
        codeEnvironmentMode: 'attached';
        codeWorkspaces: NonNullable<IConversation['codeWorkspaces']>;
      }
    | { codeEnvironmentMode: 'without_attached'; codeWorkspaces?: undefined }
  )) {
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      const primary = (selections: NonNullable<IConversation['codeWorkspaces']>): string =>
        JSON.stringify(
          canonicalizeCodeWorkspaceSelections(selections).map(
            ({ additionalWorkspaceIds: _additionalWorkspaceIds, ...selection }) => selection,
          ),
        );
      const preserveLane =
        codeEnvironmentMode === 'attached' &&
        expected.codeWorkspaces?.length &&
        primary(expected.codeWorkspaces) === primary(codeWorkspaces);
      return await Conversation.findOneAndUpdate(
        {
          conversationId,
          user,
          codeEnvironmentMode: expected.codeEnvironmentMode ?? { $in: [null] },
          codeWorkspaces: expected.codeWorkspaces ?? { $in: [null] },
          codeEnvironmentRevision: expected.codeEnvironmentRevision ?? { $in: [null] },
          codeRestoreGrant: { $exists: false },
          codeRunGrant: { $exists: false },
        },
        /** The reported lane belongs to the workspace being replaced, so it goes with it. */
        codeEnvironmentMode === 'attached'
          ? {
              $set: { codeEnvironmentMode, codeWorkspaces },
              $unset: {
                codeRestoreCommit: 1,
                ...(preserveLane ? {} : { laneGit: 1, codeRestoredLane: 1 }),
              },
              $inc: { codeEnvironmentRevision: 1, codeAttachmentEpoch: 1 },
            }
          : {
              $set: { codeEnvironmentMode },
              $unset: {
                codeWorkspaces: 1,
                laneGit: 1,
                codeRestoreCommit: 1,
                codeRestoredLane: 1,
              },
              $inc: { codeEnvironmentRevision: 1, codeAttachmentEpoch: 1 },
            },
        { returnDocument: 'after', timestamps: false },
      ).lean<IConversation>();
    } catch (error) {
      logger.error('[replaceConvoCodeEnvironmentDecision] Error moving code environment', error);
      throw new Error('Error moving code environment');
    }
  }

  /**
   * Saves multiple conversations in bulk.
   */
  async function bulkSaveConvos(
    conversations: Array<Record<string, unknown>>,
    importDigest?: string,
  ) {
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      await holdRows(
        mongoose,
        conversations.map((convo) => ({
          user: convo.user,
          expiredAt: convo.expiredAt,
          ids: Array.isArray(convo.files) ? (convo.files as string[]) : [],
        })),
      );

      /**
       * Validate project access before persisting (mirrors saveConvo). Bulk
       * paths like import/duplicate/fork can carry a chatProjectId the user may
       * not file chats in; persisting it would create an orphan assignment that
       * is hidden from both the project and the unassigned filter.
       */
      const candidates = new Map<string, Set<string>>();
      for (const convo of conversations) {
        if (
          typeof convo.user === 'string' &&
          typeof convo.chatProjectId === 'string' &&
          isValidObjectIdString(convo.chatProjectId)
        ) {
          const projectIds = candidates.get(convo.user) ?? new Set<string>();
          candidates.set(convo.user, projectIds.add(convo.chatProjectId));
        }
      }

      const filingProjects = new Set<string>();
      await Promise.all(
        [...candidates].map(async ([user, projectIds]) => {
          for (const id of await projectAccess.filterFilingProjects(user, [...projectIds])) {
            filingProjects.add(`${user}:${id}`);
          }
        }),
      );

      /**
       * Capture each conversation's existing project so a bulk move (import that
       * overwrites an existing (user, conversationId), duplicate/fork) also refreshes
       * the project it leaves, not just the one it joins. One batched read keeps this
       * O(1) in round-trips regardless of batch size.
       */
      const previousProjectByConversation = new Map<string, string>();
      const conversationPairs = conversations
        .filter((c) => typeof c.user === 'string' && typeof c.conversationId === 'string')
        .map((c) => ({ user: c.user as string, conversationId: c.conversationId as string }));
      if (conversationPairs.length > 0) {
        const existing = await Conversation.find(
          { $or: conversationPairs },
          'user conversationId chatProjectId',
        ).lean<Array<{ user: string; conversationId: string; chatProjectId?: string | null }>>();
        for (const doc of existing) {
          if (doc.chatProjectId) {
            previousProjectByConversation.set(
              `${doc.user}:${doc.conversationId}`,
              doc.chatProjectId,
            );
          }
        }
      }

      const affectedProjectStats = new Map<string, { user: string; projectId: string }>();
      const meiliModel = Conversation as Model<IConversation> &
        Partial<Pick<SchemaWithMeiliMethods, 'prepareBulkMeiliWrite' | 'enqueueBulkMeiliSync'>>;
      const meiliStamp = conversations.length > 0 ? meiliModel.prepareBulkMeiliWrite?.() : null;
      const bulkOps = conversations.map((convo) => {
        const { codeEnvironmentMode, codeWorkspaces, ...sanitized } = convo;
        /* Read state belongs to the reader who lived through the replies, so an import never
           carries one in: the rows arrive unseen-free and unread-free. */
        delete sanitized.lastResponseAt;
        delete sanitized.lastResponseMessageId;
        delete sanitized.lastResponseIsManual;
        delete sanitized.isMarkedUnread;
        delete sanitized.lastSeenAt;
        /* Pinning is explicit sidebar curation: copied or imported rows start unpinned,
           and upserts over an existing conversation preserve its pin state. */
        delete sanitized.pinned;
        delete sanitized.codeApprovalMode;
        delete sanitized.codeApprovalModeChangedAt;
        delete sanitized.initial_agent_id;
        delete sanitized.toolApprovalAllows;
        delete sanitized.startDue;
        delete sanitized.startNotes;
        delete sanitized.titleDue;
        stripFields(sanitized, CHAT_PUBLICATION_FIELDS);
        stripFields(sanitized, LANE_PRIVATE_FIELDS);
        stripFields(sanitized, CONTEXT_PRIVATE_FIELDS);
        stripFields(sanitized, MEILI_INTERNAL_FIELDS);
        delete sanitized.codeEnvironmentRevision;
        stripActorCheckpointFields(sanitized);
        stripFields(sanitized, [
          'retentionAligned',
          'retentionTags',
          'retentionDeadline',
          'fixedScheduleHold',
          'fixedScheduleClaim',
        ]);
        if (typeof sanitized.user === 'string' && typeof sanitized.chatProjectId === 'string') {
          if (filingProjects.has(`${sanitized.user}:${sanitized.chatProjectId}`)) {
            affectedProjectStats.set(`${sanitized.user}:${sanitized.chatProjectId}`, {
              user: sanitized.user,
              projectId: sanitized.chatProjectId,
            });
          } else {
            sanitized.chatProjectId = null;
          }
        }
        if (typeof sanitized.user === 'string' && typeof sanitized.conversationId === 'string') {
          const previousProjectId = previousProjectByConversation.get(
            `${sanitized.user}:${sanitized.conversationId}`,
          );
          const newProjectId =
            typeof sanitized.chatProjectId === 'string' ? sanitized.chatProjectId : null;
          if (previousProjectId && previousProjectId !== newProjectId) {
            affectedProjectStats.set(`${sanitized.user}:${previousProjectId}`, {
              user: sanitized.user,
              projectId: previousProjectId,
            });
          }
        }
        return {
          updateOne: {
            filter: {
              conversationId: sanitized.conversationId,
              user: sanitized.user,
            },
            update: {
              $set: meiliStamp ? { ...sanitized, ...meiliStamp } : sanitized,
              $setOnInsert: {
                startDue: true,
                initial_agent_id: null,
                ...(importDigest && { importDigest, importState: 'pending' }),
                ...(codeEnvironmentMode != null && { codeEnvironmentMode }),
                ...(codeWorkspaces != null && { codeWorkspaces }),
              },
            },
            upsert: true,
            timestamps: false,
          },
        };
      });

      const result = await tenantSafeBulkWrite(Conversation, bulkOps);
      if (meiliStamp) {
        const conversationIds = bulkOps
          .map((op) => op.updateOne.filter.conversationId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0);
        if (conversationIds.length > 0) {
          meiliModel.enqueueBulkMeiliSync?.(meiliStamp._meiliIndexVersion, conversationIds);
        }
      }
      await Promise.all(
        [...affectedProjectStats.values()].map(({ user, projectId }) =>
          refreshChatProjectStatsForUser(mongoose, user, projectId),
        ),
      );
      return result;
    } catch (error) {
      logger.error('[bulkSaveConvos] Error saving conversations in bulk', error);
      throw Object.assign(new Error('Failed to save conversations in bulk.'), { cause: error });
    }
  }

  /**
   * Flags which conversations on a page currently have an active shared link, in one
   * batched lookup instead of a query per row. The flag lives in another collection, so
   * it is derived per request rather than projected; a failure here degrades the badge
   * but must never fail the conversation list itself.
   */
  async function attachSharedFlags(user: string, conversations: IConversation[]): Promise<void> {
    const SharedLink = mongoose.models.SharedLink as Model<ISharedLink> | undefined;
    if (!SharedLink || conversations.length === 0) {
      return;
    }
    /* A deployment with shared links off serves no links and renders no badge, so the
       extra round trip on the sidebar's first page would buy nothing. */
    if (!allowSharedLinks) {
      return;
    }

    try {
      const shares = await SharedLink.find({
        user,
        conversationId: { $in: conversations.map((convo) => convo.conversationId) },
        ...activeExpirationFilter<ISharedLink>(),
      })
        .select('conversationId')
        .lean();

      const shared = new Set(shares.map((share) => share.conversationId));
      for (const convo of conversations) {
        convo.isShared = shared.has(convo.conversationId);
      }
    } catch (error) {
      logger.error('[attachSharedFlags] Error resolving shared conversations', error);
    }
  }

  /**
   * Retrieves conversations using cursor-based pagination.
   */
  async function getConvosByCursor(
    user: string,
    {
      cursor,
      limit = DEFAULT_CONVO_PAGE_SIZE,
      isArchived = false,
      pinned = false,
      tags,
      search,
      sortBy = 'updatedAt',
      sortDirection = 'desc',
      projectId,
      updatedAfter,
      createdAfter,
      endpoints,
      hasFiles,
      sharedOnly,
    }: {
      cursor?: string | null;
      limit?: number;
      isArchived?: boolean;
      pinned?: boolean;
      tags?: string[];
      search?: string;
      sortBy?: string;
      sortDirection?: string;
      projectId?: string;
      updatedAfter?: Date;
      createdAfter?: Date;
      endpoints?: string[];
      hasFiles?: boolean;
      sharedOnly?: boolean;
    } = {},
  ) {
    const Conversation = mongoose.models.Conversation as Model<IConversation> &
      Pick<SchemaWithMeiliMethods, 'meiliSearch'>;
    /* `.limit(0)` is "no limit" to MongoDB and a negative one caps to a single batch, so an
       unclamped page size hands the caller the whole collection rather than a page of it. */
    const pageSize = Number.isFinite(limit)
      ? Math.min(Math.max(Math.trunc(limit), 1), MAX_CONVO_PAGE_SIZE)
      : DEFAULT_CONVO_PAGE_SIZE;
    const filters: QueryFilter<IConversation>[] = [{ user }];
    if (isArchived) {
      filters.push({ isArchived: true });
    } else {
      /* `false` or missing, as two index points: a sorted list then merges two index-only
         scans. An `$exists: false` branch had to fetch its rows, and the merge ordered a
         fetched row with no title ahead of every other untitled row, so title-sorted pages
         repeated or skipped legacy chats. `$not: { $type: 'null' }` keeps an explicit null
         out, as before, and is checked after the merge. */
      filters.push({
        isArchived: { $in: [false, null], $not: { $type: 'null' } },
      });
    }

    if (pinned) {
      filters.push({ pinned: true });
    }

    if (Array.isArray(tags) && tags.length > 0) {
      /* Any tag match implies a first tag; naming it makes the partial tag index eligible. */
      filters.push({
        tags: { $in: tags },
        'tags.0': { $exists: true },
      });
    }

    if (projectId === 'unassigned') {
      /* `null` already matches a missing field; the `$exists` branch only made the planner
         fetch every row twice. */
      filters.push({ chatProjectId: null });
    } else if (projectId) {
      filters.push({ chatProjectId: projectId });
    }

    /* Ranges are half-open on purpose: the caller sends the start of the window it
       means, and "since midnight" must not depend on how the clock rounds. */
    if (updatedAfter instanceof Date && !Number.isNaN(updatedAfter.getTime())) {
      filters.push({ updatedAt: { $gte: updatedAfter } });
    }
    if (createdAfter instanceof Date && !Number.isNaN(createdAfter.getTime())) {
      filters.push({ createdAt: { $gte: createdAfter } });
    }

    if (Array.isArray(endpoints) && endpoints.length > 0) {
      filters.push({ endpoint: { $in: endpoints } });
    }

    const SharedLink = mongoose.models.SharedLink;
    if (sharedOnly && (!allowSharedLinks || !SharedLink)) {
      return { conversations: [], nextCursor: null };
    }

    filters.push(getVisibleConversationRetentionFilter());
    filters.push(getHumanConversationFilter());

    if (search) {
      try {
        const searchParams: SearchParams = {
          filter: `user = "${escapeMeiliFilterValue(user)}"`,
          limit: MEILI_SEARCH_LIMIT,
          attributesToRetrieve: ['conversationId', 'originalConversationId'],
        };
        const [convoResults, messageHits] = await Promise.all([
          Conversation.meiliSearch(search, searchParams),
          deps?.searchMessages
            ? deps
                .searchMessages(search, {
                  ...searchParams,
                  attributesToRetrieve: ['messageId', 'conversationId'],
                })
                .then(
                  (results) => (Array.isArray(results.hits) ? results.hits : []),
                  (error) => {
                    logger.error(
                      '[getConvosByCursor] Message search failed, using title matches only',
                      error,
                    );
                    return [];
                  },
                )
            : [],
        ]);
        const matchingIds = new Set<string>();
        for (const hit of convoResults.hits ?? []) {
          if (typeof hit.conversationId === 'string') {
            matchingIds.add(hit.conversationId);
          }
        }
        const pairs = new Map<string, Set<string>>();
        for (const { messageId, conversationId } of messageHits) {
          if (
            typeof messageId !== 'string' ||
            typeof conversationId !== 'string' ||
            matchingIds.has(conversationId)
          )
            continue;
          const ids = pairs.get(messageId) ?? new Set<string>();
          ids.add(conversationId);
          pairs.set(messageId, ids);
        }
        if (pairs.size) {
          try {
            const messages = await mongoose
              .model<IMessage>('Message')
              .find({
                user,
                messageId: { $in: [...pairs.keys()] },
                ...buildRetentionVisibilityFilter<IMessage>(),
                subagentTask: { $exists: false },
              })
              .select('messageId conversationId privacyRevision finish_reason -_id')
              .read('primary')
              .lean();
            for (const row of messages) {
              if (
                pairs.get(row.messageId)?.has(row.conversationId) &&
                allowsLegacyProjection(row)
              ) {
                matchingIds.add(row.conversationId);
              }
            }
          } catch {
            logger.warn('[getConvosByCursor] Message hydration failed, using title matches only');
          }
        }
        if (!matchingIds.size) {
          return { conversations: [], nextCursor: null };
        }
        filters.push({
          conversationId: { $in: [...matchingIds] },
        });
      } catch (error) {
        logger.error('[getConvosByCursor] Error during meiliSearch', error);
        throw new Error('Error during meiliSearch');
      }
    }

    const validSortFields = ['title', 'createdAt', 'updatedAt', 'archivedAt'];
    if (!validSortFields.includes(sortBy)) {
      throw new Error(
        `Invalid sortBy field: ${sortBy}. Must be one of ${validSortFields.join(', ')}`,
      );
    }
    const finalSortBy = sortBy;
    const finalSortDirection = sortDirection === 'asc' ? 'asc' : 'desc';
    /* `title` and `archivedAt` are both absent on plenty of rows, and BSON orders a
       missing field before every string and every date alike. The paging clauses below
       therefore treat them the same way; `createdAt`/`updatedAt` are always present. */
    const sortFieldIsNullable = finalSortBy === 'title' || finalSortBy === 'archivedAt';
    /* The archive view renders `archivedAt ?? createdAt`, so the legacy group, which
       shares a missing `archivedAt`, has to be ordered by the same `createdAt` the cell
       shows rather than by last activity, or its dates read out of order. */
    const secondaryField = finalSortBy === 'archivedAt' ? 'createdAt' : 'updatedAt';

    let cursorFilter: QueryFilter<IConversation> | null = null;
    if (cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString());
        const { primary, secondary, id } = decoded;
        if (
          (primary != null && typeof primary !== 'string') ||
          (primary == null && !sortFieldIsNullable) ||
          typeof secondary !== 'string' ||
          (id !== undefined && (typeof id !== 'string' || !isValidObjectIdString(id)))
        ) {
          throw new TypeError('Invalid conversation cursor fields');
        }
        const secondaryValue = new Date(secondary);
        const primaryValue =
          primary == null || finalSortBy === 'title' ? primary : new Date(primary);
        if (
          !Number.isFinite(secondaryValue.getTime()) ||
          (primaryValue instanceof Date && !Number.isFinite(primaryValue.getTime()))
        ) {
          throw new TypeError('Invalid conversation cursor date');
        }
        const descending = finalSortDirection !== 'asc';
        const op = descending ? '$lt' : '$gt';
        const sortsBySecondary = finalSortBy === secondaryField;
        const boundaryId =
          typeof id === 'string' && isValidObjectIdString(id)
            ? { [op]: new mongoose.Types.ObjectId(id) }
            : null;

        /* One clause per sort level, so the page boundary is exact. Titles and
           timestamps both repeat; `_id` is the only field guaranteed to break the
           tie, and without that last clause every row sharing the boundary's
           (sort field, updatedAt) pair is skipped instead of returned. */
        const clauses: QueryFilter<IConversation>[] = [];

        /* A title or an archive stamp can be absent, and BSON orders a missing field
           before every string and date while `$lt`/`$gt` never cross that type
           boundary. Those rows therefore need clauses of their own: their own tail
           when the boundary is one of them, and the whole group when a descending
           page runs past the last non-null value. */
        if (primary == null) {
          clauses.push({ [finalSortBy]: null, [secondaryField]: { [op]: secondaryValue } });
          if (boundaryId) {
            clauses.push({
              [finalSortBy]: null,
              [secondaryField]: secondaryValue,
              _id: boundaryId,
            });
          }
          if (!descending) {
            clauses.push({ [finalSortBy]: { $ne: null } });
          }
        } else {
          clauses.push({ [finalSortBy]: { [op]: primaryValue } });
          if (!sortsBySecondary) {
            clauses.push({
              [finalSortBy]: primaryValue,
              [secondaryField]: { [op]: secondaryValue },
            });
          }
          if (boundaryId) {
            clauses.push({
              [finalSortBy]: primaryValue,
              ...(sortsBySecondary ? {} : { [secondaryField]: secondaryValue }),
              _id: boundaryId,
            });
          }
          if (descending && sortFieldIsNullable) {
            clauses.push({ [finalSortBy]: null });
          }
        }

        cursorFilter = { $or: clauses };
        /* A disjunction yields no index bounds, so without this every later page rescanned
           the list from its top and discarded the rows already shown. Each clause above lies
           on one side of the boundary's sort value; stating that side as a plain range lets
           the scan start at the boundary. The descending missing-value group stays reachable. */
        const inclusive = descending ? '$lte' : '$gte';
        let range: QueryFilter<IConversation> | null = null;
        if (primary != null && (!descending || !sortFieldIsNullable)) {
          range = { [finalSortBy]: { [inclusive]: primaryValue } };
        } else if (primary != null) {
          /* `$lte` stops at its own type and an `$or` with the missing group gives no bounds;
             `$not: { $gt }` keeps both in one range that ends at the boundary. */
          range = { [finalSortBy]: { $not: { $gt: primaryValue } } };
        } else if (descending) {
          range = { [finalSortBy]: null, [secondaryField]: { [inclusive]: secondaryValue } };
        }
        if (range) {
          cursorFilter = { $and: [cursorFilter, range] };
        }
      } catch {
        logger.warn('[getConvosByCursor] Invalid cursor format, starting from beginning');
      }
      if (cursorFilter) {
        filters.push(cursorFilter);
      }
    }

    const query: QueryFilter<IConversation> = filters.length === 1 ? filters[0] : { $and: filters };

    try {
      const sortOrder: 1 | -1 = finalSortDirection === 'asc' ? 1 : -1;
      const sortObj: Record<string, 1 | -1> = { [finalSortBy]: sortOrder };

      if (finalSortBy !== secondaryField) {
        sortObj[secondaryField] = sortOrder;
      }
      sortObj._id = sortOrder;

      const fields =
        'conversationId endpoint title expiredAt retentionDeadline titleSetByUser titleRevision createdAt updatedAt archivedAt isArchived user model agent_id spec iconURL chatProjectId pinned lastResponseAt lastResponseMessageId lastResponseIsManual isMarkedUnread lastSeenAt codeEnvironmentMode codeWorkspaces channel';
      let convos: IConversation[];
      if (sharedOnly || hasFiles) {
        // DocumentDB 5.0 cannot correlate a lookup. Stream the sorted candidates and
        // intersect bounded batches, keeping the tenant in each foreign match.
        type Candidate = IConversation & { attached: boolean };
        const candidates = Conversation.aggregate<Candidate>([
          { $match: query },
          { $sort: sortObj },
          {
            $project: {
              ...Object.fromEntries(fields.split(' ').map((field) => [field, 1])),
              tenantId: 1,
              attached: {
                $cond: [{ $isArray: '$files' }, { $gt: [{ $size: '$files' }, 0] }, false],
              },
            },
          },
        ]).cursor({ batchSize: MAX_CONVO_PAGE_SIZE });
        const key = (row: Pick<IConversation, 'conversationId' | 'tenantId'>) =>
          JSON.stringify([row.conversationId, row.tenantId ?? null]);
        const matching = async (
          model: Model<IMessage> | Model<ISharedLink>,
          identities: { conversationId: string; tenantId: string | null }[],
          filter: Record<string, unknown>,
        ) => {
          const pipeline = [
            { $match: { user, $and: [{ $or: identities }, filter] } },
            { $group: { _id: { conversationId: '$conversationId', tenantId: '$tenantId' } } },
          ];
          const rows = await model.aggregate<{
            _id: Pick<IConversation, 'conversationId' | 'tenantId'>;
          }>(pipeline);
          return new Set(rows.map((row) => key(row._id)));
        };
        const active = activeExpirationFilter();
        const Message = mongoose.models.Message as Model<IMessage> | undefined;
        convos = [];
        try {
          while (convos.length <= pageSize) {
            const batch: Candidate[] = [];
            while (batch.length < MAX_CONVO_PAGE_SIZE) {
              const row = await candidates.next();
              if (!row) break;
              batch.push(row);
            }
            if (!batch.length) break;
            const identities = batch.map(({ conversationId, tenantId }) => ({
              conversationId,
              tenantId: tenantId ?? null,
            }));
            const [shares, messages] = await Promise.all([
              sharedOnly ? matching(SharedLink, identities, active) : null,
              hasFiles && Message
                ? matching(Message, identities, {
                    $or: [
                      { 'files.0': { $exists: true } },
                      { 'attachments.file_id': { $type: 'string' } },
                      { 'attachments.filepath': { $type: 'string', $gt: '' } },
                      { 'content.files.0': { $exists: true } },
                      { 'content.file.file_id': { $type: 'string' } },
                      { 'content.image_file.file_id': { $type: 'string' } },
                      { 'content.file_id': { $type: 'string' } },
                    ],
                  })
                : null,
            ]);
            for (const { attached, tenantId, ...row } of batch) {
              const id = key({ conversationId: row.conversationId, tenantId });
              if ((!shares || shares.has(id)) && (!hasFiles || attached || messages?.has(id))) {
                convos.push(row as IConversation);
                if (convos.length > pageSize) break;
              }
            }
            if (batch.length < MAX_CONVO_PAGE_SIZE) break;
          }
        } finally {
          await candidates.close();
        }
      } else {
        convos = await Conversation.find(query)
          .select(fields)
          .sort(sortObj)
          .limit(pageSize + 1)
          .lean<IConversation[]>();
      }

      let nextCursor: string | null = null;
      if (convos.length > pageSize) {
        convos.pop();
        const lastReturned = convos[convos.length - 1];
        const sortValues: Record<string, string | Date | null | undefined> = {
          title: lastReturned.title,
          createdAt: lastReturned.createdAt,
          updatedAt: lastReturned.updatedAt,
          archivedAt: lastReturned.archivedAt,
        };
        const primaryValue = sortValues[finalSortBy];

        /* A null primary is what tells the next page it is inside the missing-value
           group, so an absent stamp has to survive as null rather than collapse to
           the epoch, which would page from 1970 and replay the whole archive. */
        let primaryStr: string | null = null;
        if (finalSortBy === 'title') {
          primaryStr = typeof primaryValue === 'string' ? primaryValue : null;
        } else if (primaryValue != null) {
          primaryStr = new Date(primaryValue).toISOString();
        }
        const secondaryValueOut =
          secondaryField === 'createdAt' ? lastReturned.createdAt : lastReturned.updatedAt;
        const secondaryStr = new Date(secondaryValueOut ?? 0).toISOString();
        const composite = {
          primary: primaryStr,
          secondary: secondaryStr,
          id: String(lastReturned._id),
        };
        nextCursor = Buffer.from(JSON.stringify(composite)).toString('base64');
      }

      /* Stamped by the replica that selected the decision, so a row from one that predates it
         is told apart from an ordinary chat, which carries no decision either. */
      for (const convo of convos) {
        convo.codeDecisionListed = true;
      }

      if (sharedOnly) {
        for (const convo of convos) {
          convo.isShared = true;
        }
      } else {
        await attachSharedFlags(user, convos);
      }

      return { conversations: convos, nextCursor };
    } catch (error) {
      logger.error('[getConvosByCursor] Error getting conversations', error);
      throw new Error('Error getting conversations');
    }
  }

  /**
   * Fetches specific conversations by ID array with pagination.
   */
  async function getConvosQueried(
    user: string,
    convoIds: Array<{ conversationId: string }> | null,
    cursor: string | null = null,
    limit = 25,
  ) {
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      if (!convoIds?.length) {
        return { conversations: [], nextCursor: null, convoMap: {} };
      }

      const conversationIds = convoIds.map((convo) => convo.conversationId);

      const results = await Conversation.find({
        $and: [
          { user, conversationId: { $in: conversationIds } },
          getVisibleConversationRetentionFilter(),
          getHumanConversationFilter(),
        ],
      })
        /* Search only needs conversation metadata; the embedded `messages` id array can hold
           thousands of entries per conversation and is never read from these rows. */
        .select('-messages')
        .lean<IConversation[]>();

      results.sort(
        (a, b) => new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime(),
      );

      let filtered = results;
      if (cursor && cursor !== 'start') {
        const cursorDate = new Date(cursor);
        filtered = results.filter((convo) => new Date(convo.updatedAt ?? 0) < cursorDate);
      }

      const limited = filtered.slice(0, limit + 1);
      let nextCursor: string | null = null;
      if (limited.length > limit) {
        limited.pop();
        nextCursor = (limited[limited.length - 1].updatedAt as Date).toISOString();
      }

      await attachSharedFlags(user, limited);

      const convoMap: Record<string, unknown> = {};
      limited.forEach((convo) => {
        convoMap[convo.conversationId] = convo;
      });

      return { conversations: limited, nextCursor, convoMap };
    } catch (error) {
      logger.error('[getConvosQueried] Error getting conversations', error);
      throw new Error('Error fetching conversations');
    }
  }

  /**
   * Gets conversation title, returning 'New Chat' as default.
   */
  async function getConvoTitle(user: string, conversationId: string) {
    try {
      const convo = await getConvo(user, conversationId);
      if (convo && !convo.title) {
        return null;
      } else {
        return convo?.title || 'New Chat';
      }
    } catch (error) {
      logger.error('[getConvoTitle] Error getting conversation title', error);
      throw new Error('Error getting conversation title');
    }
  }

  /** The chats a deletion filter names, whether or not they still exist: all with messages for `{}`. */
  async function namedConversationIds(
    user: string,
    filter: QueryFilter<IConversation>,
  ): Promise<string[]> {
    const named = filter.conversationId as string | { $in?: string[] } | undefined;
    if (typeof named === 'string') return [named];
    if (named?.$in) return named.$in;
    if (Object.keys(filter).length > 0) return [];
    const Message = mongoose.models.Message as Model<IMessage>;
    const chats = await Message.aggregate<{ _id: string }>([
      { $match: { user } },
      { $group: { _id: '$conversationId' } },
    ]);
    return chats.map((chat) => chat._id);
  }

  /**
   * Deletes conversations and their associated messages for a given user and filter.
   */
  async function deleteConvos(
    user: string,
    filter: QueryFilter<IConversation>,
    options?: {
      /**
       * Runs for each wave while everything it owns still exists, its queued turns included, and
       * for the chats an earlier attempt left messages of after it removed their rows.
       */
      beforeWave?: (conversationIds: string[]) => Promise<void>;
      beforeDelete?: (conversationIds: string[]) => Promise<void>;
      /** Idempotent destructive-recovery mode. An empty selection is success, while
       * query, cascade, reconciliation, and deletion failures still propagate. */
      allowEmpty?: boolean;
    },
  ) {
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      const { deleteMessages, getMessages } = getMessageMethods();
      const userFilter = { ...filter, user };
      type DeletionConversation = Pick<
        IConversation,
        'conversationId' | 'tenantId' | 'chatProjectId' | 'tags'
      >;
      const retryCascadeOperation = async <T>(operation: () => PromiseLike<T> | T): Promise<T> => {
        let lastError: unknown;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            return await operation();
          } catch (error) {
            lastError = error;
            if (attempt < 3) {
              await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
            }
          }
        }
        throw lastError;
      };
      let conversations = await Conversation.find(userFilter)
        .select('conversationId tenantId chatProjectId tags')
        .lean<DeletionConversation[]>();
      if (options?.beforeWave) {
        const rows = new Set(conversations.map((conversation) => conversation.conversationId));
        const left = (await namedConversationIds(user, filter)).filter((id) => !rows.has(id));
        if (left.length > 0) await options.beforeWave(left);
      }
      const recoveryConversationIds: string[] = [];
      const recoveryResponseScopes: DeletionConversation[] = [];
      const responseGroups = (wave: DeletionConversation[]) => {
        const groups = new Map<string | undefined, string[]>();
        for (const conversation of wave) {
          const tenantId = conversation.tenantId || undefined;
          const ids = groups.get(tenantId) ?? [];
          ids.push(conversation.conversationId);
          groups.set(tenantId, ids);
        }
        return groups;
      };
      const closeResponses = async (wave: DeletionConversation[]) => {
        for (const [tenantId, ids] of responseGroups(wave))
          await closeResponseScopes(mongoose, { userId: user, tenantId }, ids);
      };
      const eraseResponses = async (wave: DeletionConversation[]) => {
        for (const [tenantId, ids] of responseGroups(wave))
          await eraseResponseRecords(mongoose, { userId: user, tenantId }, ids);
      };
      if (!conversations.length && typeof filter.conversationId === 'string') {
        // Authorized delayed reservations retain the globally unique user's actual tenant.
        // Fence it before probing legacy payloads, including when no response exists yet.
        const owner = isValidObjectIdString(user)
          ? await (mongoose.models.User as Model<IUser>).findById(user).select('tenantId').lean()
          : null;
        if (owner)
          await closeResponses([
            { conversationId: filter.conversationId, tenantId: owner.tenantId },
          ]);
        /** A prior attempt may have deleted the root before a descendant read failed.
         * Resume from immutable root lineage and retain the root id for message,
         * checkpoint, and tool cleanup. The message probe distinguishes that partial
         * commit from a conversation id that never existed. */
        const [descendants, rootMessages, responseOwners] = await Promise.all([
          retryCascadeOperation(() =>
            Conversation.find({
              user,
              'subagentThread.rootConversationId': filter.conversationId,
            })
              .select('conversationId tenantId chatProjectId tags')
              .lean<DeletionConversation[]>(),
          ),
          getMessages({ user, conversationId: filter.conversationId }, '_id', { limit: 1 }),
          discoverResponseOwners(mongoose, user, filter.conversationId),
        ]);
        for (const responseOwner of responseOwners) {
          recoveryResponseScopes.push({
            conversationId: filter.conversationId,
            tenantId: responseOwner.tenantId,
          });
        }
        if (
          descendants.length === 0 &&
          rootMessages.length === 0 &&
          recoveryResponseScopes.length === 0 &&
          options?.allowEmpty !== true
        ) {
          throw new Error('Conversation not found or already deleted.');
        }
        conversations = descendants;
        recoveryConversationIds.push(filter.conversationId);
      } else if (!conversations.length) {
        if (options?.allowEmpty === true) {
          return {
            acknowledged: true,
            deletedCount: 0,
            messages: { acknowledged: true, deletedCount: 0 },
            conversationIds: [],
          };
        }
        throw new Error('Conversation not found or already deleted.');
      }

      /**
       * Delete roots first, then walk their owner-scoped lineage. Apart from
       * making child threads share the parent's lifecycle, deleting each wave
       * before discovering the next closes the child-creation race: a creator
       * that started concurrently sees its parent disappear and rolls back,
       * while a child already committed is found by the next query.
       */
      const deletedConversations: DeletionConversation[] = [];
      const seen = new Set<string>();
      let pending = conversations;
      let acknowledged = true;
      let deletedCount = 0;
      /**
       * Deletes a wave and releases the bookmarks of the chats this call removed. Another delete
       * can take some of the wave first, and a single total cannot say which, so chats with the
       * same bookmarks are deleted together: each bookmark then loses exactly the number removed.
       * A failure is returned with the chats already gone, so the caller can finish those first.
       */
      const deleteWave = async (wave: DeletionConversation[]) => {
        const groups = new Map<string, { tags: string[]; ids: string[] }>();
        for (const { conversationId, tags } of wave) {
          if (!tags?.length) continue;
          const unique = [...new Set(tags)].sort();
          const key = JSON.stringify(unique);
          const group = groups.get(key) ?? { tags: unique, ids: [] };
          group.ids.push(conversationId);
          groups.set(key, group);
        }
        const total = { acknowledged: true, deletedCount: 0 };
        const gone = new Set<string>();
        /* Deleted by id alone, so none of a command's chats is left once it succeeds. */
        const remove = async (ids: string[]): Promise<number> => {
          const result = await Conversation.deleteMany({ user, conversationId: { $in: ids } });
          total.acknowledged &&= result.acknowledged;
          total.deletedCount += result.deletedCount;
          for (const id of ids) gone.add(id);
          return result.deletedCount;
        };
        try {
          for (const { tags, ids } of groups.values()) {
            const removed = await remove(ids);
            await decrementTagCounts(
              mongoose,
              user,
              tags.flatMap((tag) => new Array<string>(removed).fill(tag)),
            );
          }
          const rest = wave.filter(({ conversationId }) => !gone.has(conversationId));
          if (rest.length > 0) await remove(rest.map(({ conversationId }) => conversationId));
          return { ...total, removed: wave, failed: false as const };
        } catch (error) {
          const removed = wave.filter(({ conversationId }) => gone.has(conversationId));
          return { ...total, removed, failed: true as const, error };
        }
      };
      const reconcileDeletedWave = async (
        wave: DeletionConversation[],
        waveDeletedCount: number,
      ): Promise<void> => {
        if (waveDeletedCount === 0) {
          return;
        }

        /**
         * Commit derived metadata while the deleted documents are still available in
         * memory. Descendant discovery can fail after this point; deferring the
         * reconciliation until the whole walk completes would make the root's project
         * impossible to recover on a later retry.
         */
        const waveProjectIds = new Set(
          wave
            .map((conversation) => conversation.chatProjectId)
            .filter((projectId): projectId is string => Boolean(projectId)),
        );
        if (waveProjectIds.size > 0) {
          try {
            await refreshChatProjectStatsInBatches(mongoose, user, waveProjectIds);
          } catch (error) {
            logger.error('[deleteConvos] Conversations deleted but stats refresh failed', error);
          }
        }
      };
      let failure: { error: unknown } | undefined;
      while (pending.length > 0) {
        const wave = pending.filter((conversation) => !seen.has(conversation.conversationId));
        if (wave.length === 0) {
          break;
        }
        const waveIds = wave.map((conversation) => conversation.conversationId);
        await options?.beforeWave?.(waveIds);
        await closeResponses(wave);
        await deps?.deleteAgentQueuedTurns?.(
          user,
          wave.map((conversation) => ({
            conversationId: conversation.conversationId,
            ...(conversation.tenantId != null && { tenantId: conversation.tenantId }),
          })),
        );
        await options?.beforeDelete?.(waveIds);
        await deps?.prepareAgentTriggerConversationResultErasure?.(user, waveIds);
        await retryCascadeOperation(() =>
          prepareSubagentContentDeletion(mongoose, {
            user,
            conversationId: { $in: waveIds },
          }),
        );
        // Like subagent content, response erasure is an irreversible part of deletion intent.
        await eraseResponses(wave);
        const result = await deleteWave(wave);
        const removedIds = result.removed.map((conversation) => conversation.conversationId);
        if (result.deletedCount > 0) {
          /** A deleted conversation can be continued by nothing, so its watches end with it. A
           * watch left behind by a failure here refuses its next event and expires on its own. */
          try {
            await mongoose.models.AgentEventWatch?.deleteMany({
              user,
              conversationId: { $in: removedIds },
            });
          } catch (error) {
            logger.error('[deleteConvos] Watch removal deferred to expiry', error);
          }
          /** Result erasure is irreversible. Keep receipts intact when a
           * pre-delete hook or the conversation delete itself fails, so a
           * retained conversation cannot lose a receipt-only completion. */
          try {
            await deps?.eraseAgentTriggerDeliveryConversationResults?.(user, removedIds);
          } catch (error) {
            logger.error('[deleteConvos] Receipt erasure deferred to durable cleanup', error);
          }
        }
        acknowledged &&= result.acknowledged;
        deletedCount += result.deletedCount;
        await reconcileDeletedWave(result.removed, result.deletedCount);
        for (const conversation of result.removed) {
          seen.add(conversation.conversationId);
          deletedConversations.push(conversation);
        }
        if (result.failed) failure ??= result;
        pending = await retryCascadeOperation(() =>
          Conversation.find({
            user,
            'subagentThread.parentConversationId': { $in: removedIds },
          })
            .select('conversationId tenantId chatProjectId tags')
            .lean<DeletionConversation[]>(),
        );
      }

      const conversationIds = [
        ...recoveryConversationIds,
        ...deletedConversations.map((conversation) => conversation.conversationId),
      ];

      if (recoveryConversationIds.length > 0) {
        // Each command retains an explicit owner/partition predicate. Request tenant
        // middleware must not replace the partitions discovered by recovery.
        await runAsSystem(async () => {
          await closeResponses(recoveryResponseScopes);
          await eraseResponses(recoveryResponseScopes);
        });
        await deps?.deleteAgentQueuedTurns?.(
          user,
          recoveryConversationIds.map((conversationId) => ({
            conversationId,
            allTenants: true,
          })),
        );
        try {
          await deps?.eraseAgentTriggerDeliveryConversationResults?.(user, recoveryConversationIds);
        } catch (error) {
          logger.error('[deleteConvos] Receipt erasure deferred to durable cleanup', error);
        }
      }

      const deleteConvoResult: DeleteResult = { acknowledged, deletedCount };

      /**
       * Post-delete cleanup is best-effort: the conversations are already gone, so a
       * thrown error here would hide the deletion from the caller — dropping the
       * `conversationIds` that downstream cleanup (e.g. agent-checkpoint pruning)
       * needs, with no way to recover them on retry (the query finds nothing).
       */
      let deleteMessagesResult: DeleteResult = { acknowledged: false, deletedCount: 0 };
      try {
        deleteMessagesResult = await deleteMessages({
          conversationId: { $in: conversationIds },
          user,
        });
      } catch (error) {
        logger.error('[deleteConvos] Conversations deleted but message cleanup failed', error);
      }

      try {
        await mongoose.models.ToolApprovalGrant?.deleteMany({
          user,
          conversationId: { $in: conversationIds },
        });
      } catch {
        logger.warn('[deleteConvos] Remembered approval cleanup failed.');
      }

      try {
        await dropMarkup(mongoose, user, conversationIds);
      } catch (error) {
        logger.error('[deleteConvos] Artifact drawings deferred to the sweep', error);
      }

      if (failure) throw failure.error;

      // conversationIds lets callers run sibling cleanup that lives in higher layers
      // (e.g. pruning the conversations' durable agent checkpoints) without re-querying
      // documents that no longer exist.
      return { ...deleteConvoResult, messages: deleteMessagesResult, conversationIds };
    } catch (error) {
      logger.error('[deleteConvos] Error deleting conversations and messages', error);
      throw error;
    }
  }

  /**
   * Archives one batch of an archive-all sweep and resolves how many chats it archived. Under a
   * retention mode the archive write carries what archiving the chat alone would give it, so no
   * chat is archived without its retention, and the chat's responses take its deadline first, the
   * order `saveConvo` keeps.
   */
  async function archiveBatch(
    { user, filter, archivedAt, retention }: ArchiveSweep,
    conversations: ArchiveCandidate[],
    ids: Types.ObjectId[],
  ): Promise<number> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const claim = fixedScheduleClaim(deps);
    const retain = async (conversation: ArchiveCandidate, expiredAt: Date) => {
      try {
        if (claim)
          await claim({ user, conversationId: conversation.conversationId }, { retention: true });
      } catch (error) {
        if (error instanceof FixedScheduleConflict) return false;
        throw error;
      }
      await retainResponses(
        { userId: user, tenantId: conversation.tenantId },
        conversation.conversationId,
        expiredAt,
      );
      return true;
    };

    if (retention?.temporary) {
      /** One write per chat: converting releases the bookmarks of the document it replaced. */
      let converted = 0;
      await forEachInSlices(conversations, async (conversation) => {
        const expiredAt = conversation.expiredAt ?? retention.deadline;
        if (!(await retain(conversation, expiredAt))) return;
        const set = { isArchived: true, archivedAt };
        if (
          await convertToTemporary(user, conversation._id, expiredAt, {
            filter,
            set,
            recoverable: true,
          })
        ) {
          await stampForcedRetention(
            { userId: user, interfaceConfig: { retentionMode: RetentionMode.EPHEMERAL } },
            { conversationId: conversation.conversationId },
          );
          converted++;
        }
      });
      return converted;
    }

    let archived = 0;
    /** Under `all` a chat without a deadline gains the general-chat one; a held deadline stays. */
    const pending = retention ? conversations.filter(({ expiredAt }) => expiredAt == null) : [];
    const denied = new Set<Types.ObjectId>();
    if (retention && pending.length > 0) {
      await forEachInSlices(pending, async (conversation) => {
        if (!(await retain(conversation, retention.deadline))) denied.add(conversation._id);
      });
      const stamped = await Conversation.updateMany(
        {
          ...filter,
          _id: { $in: pending.flatMap(({ _id }) => (denied.has(_id) ? [] : [_id])) },
          expiredAt: null,
        },
        {
          $set: { isArchived: true, archivedAt, isTemporary: false, expiredAt: retention.deadline },
        },
        { timestamps: false },
      );
      archived += stamped.modifiedCount ?? 0;
    }
    const result = await Conversation.updateMany(
      { ...filter, _id: { $in: denied.size ? ids.filter((id) => !denied.has(id)) : ids } },
      { $set: { isArchived: true, archivedAt } },
      { timestamps: false },
    );
    return archived + (result.modifiedCount ?? 0);
  }

  /**
   * Archives every conversation the user can currently see in one pass. Temporary and
   * retention-expired conversations are left alone: they are already hidden from the
   * chat list, so archiving them would only resurrect them in the archived view.
   *
   * Each chat it archives gets the retention the request's mode gives a chat archived alone.
   */
  async function archiveAllConvos(user: string, interfaceConfig?: AppConfig['interfaceConfig']) {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const projectIds = new Set<string>();
    /** One stamp for the whole sweep so the archived view groups the run together
     * instead of fanning it out across however long the batching took, and so the
     * recovery below can find everything this call committed without holding an id
     * per conversation in memory. */
    const archivedAt = new Date();
    /** Resolved once, like `archivedAt`, so every chat the sweep stamps shares one deadline. */
    const retention = resolveArchiveRetention(interfaceConfig);
    let archivedCount = 0;
    /** A write whose result never came back may still have committed, so reconciliation
     * keys off the attempt rather than off `archivedCount`: a stepdown between commit and
     * acknowledgement would otherwise strand those chats with stale project counts, and no
     * retry can find them again because they no longer match the sweep filter. */
    let attemptedArchiveWrite = false;
    try {
      const filter = {
        user,
        $and: [
          { $or: [{ isArchived: false }, { isArchived: { $exists: false } }] },
          getVisibleConversationRetentionFilter(),
          getHumanConversationFilter(),
        ],
      };

      const snapshotBoundary = await Conversation.findOne(filter)
        .select('_id')
        .sort({ _id: -1 })
        .lean<Pick<IConversation, '_id'>>();
      if (!snapshotBoundary) {
        return { archivedCount: 0 };
      }

      let lastConversationId: Types.ObjectId | null = null;

      while (true) {
        const idRange = lastConversationId
          ? { $gt: lastConversationId, $lte: snapshotBoundary._id }
          : { $lte: snapshotBoundary._id };
        const conversations = await Conversation.find({ ...filter, _id: idRange })
          .select('_id chatProjectId conversationId expiredAt tenantId')
          .sort({ _id: 1 })
          .limit(ARCHIVE_CONVERSATION_BATCH_SIZE)
          .lean<ArchiveCandidate[]>();
        if (conversations.length === 0) {
          break;
        }

        const conversationIds: Types.ObjectId[] = [];
        for (const conversation of conversations) {
          conversationIds.push(conversation._id);
          if (conversation.chatProjectId) {
            projectIds.add(conversation.chatProjectId);
          }
        }
        lastConversationId = conversationIds[conversationIds.length - 1];

        /**
         * `timestamps: false` keeps each conversation's own `updatedAt`, so the archived
         * view stays sorted by real activity instead of collapsing onto the archive time.
         * `archivedAt` is still stamped: the filter only matches unarchived chats, so this
         * cannot move an existing stamp, and leaving it unset would drop the whole sweep
         * into the legacy group the archived table sorts and dates by `createdAt`.
         */
        attemptedArchiveWrite = true;
        const batchArchivedCount = await archiveBatch(
          { user, filter, archivedAt, retention },
          conversations,
          conversationIds,
        );
        archivedCount += batchArchivedCount;

        if (batchArchivedCount > 0) {
          const currentProjectIds = await discoverProjectIds(Conversation, {
            _id: { $in: conversationIds },
            user,
          });
          for (const projectId of currentProjectIds) {
            projectIds.add(projectId);
          }
        }
      }

      return { archivedCount };
    } catch (error) {
      logger.error('[archiveAllConvos] Error archiving conversations', error);
      throw error;
    } finally {
      /**
       * Best-effort, mirroring `deleteConvos`: committed batches are already archived, so
       * a stats failure must not hide that from the caller. Recover destination projects
       * first, because in-loop discovery can throw after a move and a retry cannot see
       * those already-archived chats. The sweep marker is what identifies them, so this
       * costs one indexed query rather than a per-conversation id list: history size
       * changes how much this reads, never how much it holds.
       */
      if (attemptedArchiveWrite) {
        try {
          const recoveredProjectIds = await discoverProjectIds(Conversation, {
            user,
            isArchived: true,
            archivedAt,
          });
          for (const projectId of recoveredProjectIds) {
            projectIds.add(projectId);
          }
        } catch (error) {
          logger.error(
            '[archiveAllConvos] Conversations archived but project recovery failed',
            error,
          );
        }
      }
      if (attemptedArchiveWrite && projectIds.size > 0) {
        try {
          await refreshChatProjectStatsInBatches(mongoose, user, projectIds);
        } catch (error) {
          logger.error('[archiveAllConvos] Conversations archived but stats refresh failed', error);
        }
      }
    }
  }

  /**
   * Records that the user has caught up with a conversation's newest message.
   *
   * `observedResponseAt` is the reply the client actually had on screen. Filtering on it keeps
   * the acknowledgement bound to that reply: if another device persisted a newer one in the
   * meantime, nothing matches and the indicator survives instead of being cleared for a message
   * nobody read. The stamp itself stays server-side, so no client clock is trusted.
   *
   * Deliberately bypasses `saveConvo`: this needs neither the message lookup nor the upsert,
   * and `timestamps: false` keeps `updatedAt` untouched so reading a conversation does not
   * reorder the sidebar.
   */
  async function markConvoSeen(user: string, conversationId: string, observedResponseAt?: Date) {
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      const filter: QueryFilter<IConversation> = { conversationId, user };
      if (observedResponseAt) {
        filter.lastResponseAt = { $lte: observedResponseAt };
      }
      /* Never earlier than the reply being acknowledged. The filter guarantees the stored
       * response is no newer than what the client observed, but across replicas the node
       * writing this can be behind the one that stamped the reply, and a catch-up older than
       * the response it acknowledges would read as unseen again on the next refetch. */
      const now = new Date();
      const lastSeenAt = observedResponseAt && observedResponseAt > now ? observedResponseAt : now;
      const result = await Conversation.updateOne(
        filter,
        { $set: { lastSeenAt }, $unset: { isMarkedUnread: '' } },
        { timestamps: false },
      );
      /* Matched, not modified: a retry of an acknowledgement that already landed writes the
       * same value back, which MongoDB reports as zero documents modified. The client reads
       * `modified: false` as a rejected stale acknowledgement and rolls its cache back to
       * unseen, so success has to mean "the observed reply is still the newest", which is
       * exactly what the filter matching does. */
      return { modified: result.matchedCount > 0 };
    } catch (error) {
      logger.error('[markConvoSeen] Error marking conversation seen', error);
      throw new Error('Error marking conversation seen');
    }
  }

  /**
   * Flags a conversation as unread again: the user explicitly wants the indicator back.
   *
   * A conversation that has never been replied to has no stamp for the dot to compare against,
   * so the flag stamps a strictly monotonic server value and records its source explicitly.
   * A real reply racing this write either wins first (and the clear-only path preserves it) or
   * sees the synthetic stamp and advances past it while clearing the marker.
   *
   * Classic operators only. Pipeline-form updates (and `$$REMOVE`) are unsupported on every
   * DocumentDB engine this project targets.
   */
  async function markConvoUnread(user: string, conversationId: string) {
    try {
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      const projection = {
        lastResponseAt: 1,
        lastResponseMessageId: 1,
        lastResponseIsManual: 1,
        isMarkedUnread: 1,
      };
      const stamped = await Conversation.findOneAndUpdate(
        {
          conversationId,
          user,
          $or: [{ lastResponseAt: null }, { lastResponseAt: { $exists: false } }],
        },
        {
          $set: { lastResponseAt: new Date(), lastResponseIsManual: true, isMarkedUnread: true },
          $unset: { lastSeenAt: '', lastResponseMessageId: '' },
        },
        { timestamps: false, returnDocument: 'after', projection },
      ).lean<
        Pick<
          IConversation,
          'lastResponseAt' | 'lastResponseMessageId' | 'lastResponseIsManual' | 'isMarkedUnread'
        >
      >();
      if (stamped) {
        return {
          modified: true,
          lastResponseAt: stamped.lastResponseAt,
          lastResponseMessageId: stamped.lastResponseMessageId,
          lastResponseIsManual: stamped.lastResponseIsManual === true,
          isMarkedUnread: stamped.isMarkedUnread,
        };
      }

      const cleared = await Conversation.findOneAndUpdate(
        { conversationId, user },
        { $set: { isMarkedUnread: true }, $unset: { lastSeenAt: '' } },
        { timestamps: false, returnDocument: 'after', projection },
      ).lean<
        Pick<
          IConversation,
          'lastResponseAt' | 'lastResponseMessageId' | 'lastResponseIsManual' | 'isMarkedUnread'
        >
      >();

      return cleared
        ? {
            modified: true,
            lastResponseAt: cleared.lastResponseAt,
            lastResponseMessageId: cleared.lastResponseMessageId,
            lastResponseIsManual: cleared.lastResponseIsManual === true,
            isMarkedUnread: cleared.isMarkedUnread,
          }
        : { modified: false };
    } catch (error) {
      logger.error('[markConvoUnread] Error marking conversation unread', error);
      throw new Error('Error marking conversation unread');
    }
  }

  /**
   * Stamps a persisted assistant reply for paths that save the message directly
   * (resumed runs and terminal abort re-saves) rather than through
   * BaseClient's saveConvo payload.
   *
   * The same compare-and-set write `saveConvo` uses advances the reply version and clears the
   * previous catch-up atomically. Every persisted reply advances beyond the stored version,
   * including concurrent replies and replies from hosts whose clocks are behind.
   *
   * `updatedAt` moves with it, exactly as BaseClient's reply path already does: a new reply is
   * real activity and belongs at the top of the sidebar. It is also what the away poll pages
   * by, so a stamp that left the order alone would hide replies to any conversation that had
   * fallen past the first page. Contrast `markConvoSeen`, where reading must not reorder.
   */
  async function stampConvoLastResponse(
    user: string,
    conversationId: string,
    responseMessageId: string,
  ) {
    try {
      const scope = await generationFilter(user, conversationId);
      if (!scope) return null;
      const Conversation = mongoose.models.Conversation as Model<IConversation>;
      const stamped = await stampReplyWithCas(
        Conversation,
        { conversationId, user, ...scope },
        responseMessageId,
        {
          conversationId: 1,
          chatProjectId: 1,
          createdAt: 1,
          updatedAt: 1,
          expiredAt: 1,
          lastResponseMessageId: 1,
        },
      );

      /* Moving `updatedAt` is only half of what `saveConvo` does for a project chat: the
       * workspace sorts on `ChatProject.lastConversationAt`, so lifting the conversation
       * while leaving its project behind would make the two views disagree. */
      if (stamped?.conversation.chatProjectId) {
        try {
          await updateChatProjectLastConversationForUser(
            mongoose,
            user,
            stamped.conversation.chatProjectId,
            stamped.conversation as IConversation,
          );
        } catch (error) {
          logger.error('[stampConvoLastResponse] Failed to update project activity', error);
        }
      }

      /* Return the exact server-side stamp that won the CAS. Callers that deliver a terminal
       * event can merge this into their read-state cache without inventing a browser timestamp. */
      return stamped
        ? {
            lastResponseAt: stamped.stamp,
            lastResponseMessageId: responseMessageId,
            ...(stamped.conversation.updatedAt
              ? { updatedAt: stamped.conversation.updatedAt }
              : {}),
          }
        : null;
    } catch (error) {
      logger.error('[stampConvoLastResponse] Error stamping conversation reply', error);
      throw new Error('Error stamping conversation reply');
    }
  }

  return {
    getConvoFiles,
    searchConversation,
    stampForcedRetention,
    saveConvo,
    setConvoPinned,
    setConvoCodeApprovalMode,
    changeConvoCodeApprovalMode,
    getConvoCodeApprovalMode,
    recordTurnCodeApprovalMode,
    getConvoExcludedFiles,
    stampConvoChannel,
    setConvoFileExclusion,
    appendConvoMessageReference,
    getConvoCodeEnvironmentDecision,
    addConvoToolApprovalAllows,
    reserveConvoLaneGitSeq,
    setConvoLaneGit,
    getConvoLaneGit,
    getConvoContextAnchor,
    setConvoContextAnchor,
    getListedChatIds,
    getConvosLaneGit,
    getConvoLaneContext,
    readScheduleRetryCodeEnvironmentDecision,
    readAdmittedConvoCodeEnvironmentDecision,
    replaceConvoCodeEnvironmentDecision,
    bulkSaveConvos,
    getConvosByCursor,
    getConvosQueried,
    ...createChatPublicationMethods(mongoose),
    getConvo,
    getSessionStartState,
    claimSessionStart,
    saveStartNotes,
    getConvoTitleState,
    getConvoForDisplay,
    getSubagentThreadForParent,
    listSubagentThreadsForParent,
    getAgentEventBinding,
    getOwnedAgentEventBinding,
    getAgentEventActorSnapshot,
    commitAgentEventActorState,
    storeAgentEventActorSuspension,
    claimAgentEventActorSuspension,
    settleAgentEventActorSuspension,
    cancelAgentEventActorSuspension,
    beginAgentEventActorLegacyTurn,
    completeAgentEventActorLegacyTurn,
    recordAgentEventActorReconciliation,
    resolveAgentEventActorReconciliation,
    clearAgentEventActorReconciliation,
    getAgentEventActorReconciliationStorageMetrics,
    expireLegacyAgentEventActorReceipts,
    reserveSubagentThread,
    acquireSubagentThreadLease,
    renewSubagentThreadLease,
    releaseSubagentThreadLease,
    countActiveSubagentThreadLeases,
    listActiveSubagentThreadLeases,
    getConvoOwnership,
    getConvoRetention,
    getConvoTitle,
    markConvoSeen,
    markConvoUnread,
    stampConvoLastResponse,
    deleteConvos,
    archiveAllConvos,
  };
}
