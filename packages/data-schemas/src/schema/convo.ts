import { Schema } from 'mongoose';
import {
  MAX_COMPACTION_SEMANTIC_INDEX_ENTRIES,
  MAX_COMPACTION_SEMANTIC_INDEX_IDENTITY_LENGTH,
  MAX_COMPACTION_SEMANTIC_INDEX_SOURCE_CONTENT_INDEX,
  MAX_COMPACTION_SEMANTIC_INDEX_TEXT_LENGTH,
  isCompactionSemanticIndexProjection,
} from '~/types/compaction';
import {
  MAX_AGENT_EVENT_ACTOR_DISCOVERED_TOOLS,
  MAX_AGENT_EVENT_ACTOR_ENCODING_LENGTH,
  MAX_AGENT_EVENT_ACTOR_SKILLS,
  MAX_AGENT_EVENT_ACTOR_SUMMARY_LENGTH,
  MAX_AGENT_EVENT_ACTOR_TOOL_NAME_LENGTH,
} from '~/types/convo';
import { agentA2AContextDefinition, agentFadingContextDefinition } from './fading';
import { conversationPreset } from './defaults';
import { contextEntrySchema } from './context';
import { limitTitle } from '~/utils/string';
import { IConversation } from '~/types';

/**
 * Runs for documents and updates alike, so for imports, forks and renames too. Mongoose also runs
 * it on what a query looks for, which stays as it is: longer titles may be stored already.
 */
function setTitle(this: { op?: unknown } | undefined, title: unknown): unknown {
  const op = this?.op;
  const isSearch = typeof op === 'string' && !/update|replace/i.test(op);
  return typeof title === 'string' && !isSearch ? limitTitle(title) : title;
}

/** The SDK signs the evidence, so what is read back must be exactly what was stored: without
 *  `minimize: false` Mongoose drops empty objects, such as the arguments of a call without any. */
const eventActorSuspensionSchema = new Schema(
  {
    suspension: { type: Schema.Types.Mixed, required: true },
    kind: {
      type: String,
      enum: ['human_decision', 'internal_completion'],
      default: 'human_decision',
    },
    appliedAction: {
      type: {
        toolName: { type: String, required: true },
        toolCallId: { type: String, default: undefined },
      },
      _id: false,
      default: undefined,
    },
    handlingGenerationCreatedAt: { type: Number, min: 0, default: undefined },
    actionId: { type: String, required: true },
    jobCreatedAt: { type: Number, required: true },
    status: {
      type: String,
      enum: ['pending', 'claimed', 'pending_owned', 'claimed_owned', 'closed'],
      required: true,
    },
    resumeAttemptId: { type: String, default: undefined },
    outcome: {
      type: String,
      enum: ['committed', 'stale', 'settled', 'cancelled'],
      default: undefined,
    },
    closedAt: { type: Date, default: undefined },
    observedAt: { type: Date, required: true },
  },
  { _id: false, minimize: false },
);

const convoSchema: Schema<IConversation> = new Schema(
  {
    importState: { type: String, select: false, enum: ['pending', 'cleaning'] },
    importDigest: { type: String, select: false },
    chatWriteReservations: { type: [String], select: false, default: undefined },
    chatPublishedTickets: { type: [String], select: false, default: undefined },
    chatMembershipRevision: { type: Number, select: false },
    generationWriteEpoch: { type: Number, select: false },
    conversationId: {
      type: String,
      required: true,
      index: true,
      meiliIndex: true,
    },
    title: {
      type: String,
      default: 'New Chat',
      meiliIndex: true,
      set: setTitle,
    },
    titleSetByUser: { type: Boolean },
    titleRevision: { type: Number },
    /** The chat's first turn expected an automatic title and has not received one yet. */
    titleDue: { type: Boolean, select: false },
    playgroundSequence: { type: Number, select: false },
    playgroundPublication: {
      type: new Schema(
        { operation: String, owner: String, until: Date, published: Boolean },
        { _id: false },
      ),
      select: false,
    },
    playgroundReceipt: {
      type: new Schema(
        {
          requestId: String,
          digest: String,
          messageId: String,
          target: String,
          action: String,
          base: { type: String, default: null },
        },
        { _id: false },
      ),
      select: false,
    },
    fixedScheduleHold: { type: String, select: false },
    fixedScheduleClaim: { type: String, select: false },
    messageHistoryRevision: { type: String },
    sessionStarted: { type: Boolean, select: false },
    /** The chat has history but no turn of its own yet, so plugins have not seen it start. */
    startDue: { type: Boolean, select: false },
    /** What plugins said as a stored chat started, kept for a first turn that fails. */
    startNotes: {
      type: [{ _id: false, plugin: String, text: String, isStart: Boolean }],
      select: false,
      default: undefined,
    },
    messageDeletionInProgress: { type: String, select: false },
    user: {
      type: String,
      index: true,
      meiliIndex: true,
    },
    messages: [{ type: Schema.Types.ObjectId, ref: 'Message' }],
    isTemporary: {
      type: Boolean,
      default: false,
    },
    ...conversationPreset,
    codeEnvironmentRevision: { type: Number, select: false },
    codeApprovalModeChangedAt: { type: Date, select: false },
    codeRestoreGrant: {
      type: new Schema({ token: String, fingerprint: String }, { _id: false }),
      select: false,
    },
    codeRunGrant: {
      type: new Schema({ token: String, fingerprint: String }, { _id: false }),
      select: false,
    },
    codeRestoreCommit: { type: String, select: false },
    codeRestoredLane: {
      type: new Schema(
        {
          environmentId: String,
          controlPlane: String,
          worker: String,
          pairing: String,
          checkout: String,
          incarnation: String,
        },
        { _id: false },
      ),
      select: false,
    },
    /** Exact tool names the owner chose to auto-approve for this conversation.
     *  Server-written only, through `addConvoToolApprovalAllows`. */
    toolApprovalAllows: { type: [String], default: undefined },
    /** Branch and head of the code lane, as the worker last reported them. Server-written only,
     *  through `setConvoLaneGit`, and excluded from ordinary conversation reads. */
    laneGit: {
      type: {
        branch: { type: String, default: null },
        head: { type: String, default: null },
        repo: { type: String, default: undefined },
        /** Pull request number a command's output linked to on this branch and repository. */
        pullRequest: { type: Number, default: undefined },
        /** Sequence number reserved when the command settled; fences out an older report. */
        seq: { type: Number, default: undefined },
      },
      _id: false,
      default: undefined,
      select: false,
    },
    /** Counter that issues `laneGit.seq`, shared by every replica. Server-written only, through
     *  `reserveConvoLaneGitSeq`, and excluded from ordinary conversation reads. */
    laneGitSeq: { type: Number, default: undefined, select: false },
    /** Counts the owner's moves and detaches of the conversation's workspace. A lane report
     *  carries the value read when its tool was created and applies only while it still matches,
     *  so moving away and back cannot revive an older report. Server-written only. */
    codeAttachmentEpoch: { type: Number, default: undefined, select: false },
    /** Context the first segment's system prompt is rendered from. Server-written only, through
     *  `setConvoContextAnchor`; may hold memory text, so it stays out of ordinary reads. */
    contextAnchor: { type: [contextEntrySchema], select: false, default: undefined },
    agent_id: {
      type: String,
    },
    initial_agent_id: {
      type: String,
      default: undefined,
      select: false,
    },
    subagentThread: {
      type: {
        rootConversationId: { type: String, required: true },
        parentConversationId: { type: String, required: true },
        parentMessageId: { type: String, required: true },
        parentToolCallId: { type: String, required: true },
        parentAgentId: { type: String },
        subagentType: { type: String, required: true },
        subagentKind: { type: String, enum: ['agent', 'graph'], required: true },
        depth: { type: Number, min: 1, required: true },
      },
      _id: false,
      default: undefined,
    },
    /** Mongo-backed continuation lease shared by every API replica. */
    subagentThreadLease: {
      type: {
        token: { type: String, required: true },
        taskId: { type: String, required: true },
        expiresAt: { type: Date, required: true },
      },
      _id: false,
      default: undefined,
      select: false,
    },
    /** Where a channel run started the conversation; written once by the channel service. */
    channel: {
      type: {
        provider: { type: String, required: true },
        teamId: { type: String, required: true },
        channelId: { type: String, required: true },
        threadTs: String,
        name: String,
        url: String,
      },
      _id: false,
      default: undefined,
    },
    /** Authenticated event sources address child actors through this opaque binding.
     * The source never supplies the stored agent/thread target during delivery. */
    agentEventBinding: {
      type: {
        bindingId: { type: String, required: true },
        sourceKeyId: { type: String, required: true },
        actorId: { type: String, required: true },
      },
      _id: false,
      default: undefined,
      select: false,
    },
    /** Committed event-actor state. Invocation forks live in the checkpointer;
     * only the current and previous committed identities live with the binding. */
    agentEventActor: {
      type: {
        generation: { type: Number, min: 1, required: true },
        checkpoint: {
          type: {
            threadId: { type: String, required: true },
            checkpointId: { type: String, required: true },
            checkpointNs: { type: String, required: true },
          },
          _id: false,
          required: true,
        },
        contextFingerprint: {
          type: {
            algorithm: { type: String, enum: ['sha256'], required: true },
            version: { type: Number, min: 1, required: true },
            digest: { type: String, required: true },
          },
          _id: false,
          default: undefined,
        },
        skillManifest: {
          type: [
            {
              id: { type: String, required: true },
              name: { type: String, required: true },
              version: { type: Number, min: 1, required: true },
              contentDigest: { type: String, default: undefined },
              _id: false,
            },
          ],
          default: undefined,
          validate: {
            validator: (skills: unknown[]) => skills.length <= MAX_AGENT_EVENT_ACTOR_SKILLS,
            message: `Event actor Skill manifest exceeds ${MAX_AGENT_EVENT_ACTOR_SKILLS}`,
          },
        },
        discoveredToolNames: {
          type: [{ type: String, maxlength: MAX_AGENT_EVENT_ACTOR_TOOL_NAME_LENGTH }],
          default: undefined,
          validate: {
            validator: (names: unknown[]) => names.length <= MAX_AGENT_EVENT_ACTOR_DISCOVERED_TOOLS,
            message: `Event actor discovered-tool state exceeds ${MAX_AGENT_EVENT_ACTOR_DISCOVERED_TOOLS}`,
          },
        },
        summary: {
          type: {
            text: {
              type: String,
              required: true,
              maxlength: MAX_AGENT_EVENT_ACTOR_SUMMARY_LENGTH,
            },
            tokenCount: { type: Number, min: 0, required: true },
            version: { type: Number, min: 1 },
          },
          _id: false,
          default: undefined,
        },
        contextMeta: {
          type: {
            calibrationRatio: { type: Number, min: 0.5, max: 5, required: true },
            encoding: {
              type: String,
              maxlength: MAX_AGENT_EVENT_ACTOR_ENCODING_LENGTH,
              default: undefined,
            },
            ...agentFadingContextDefinition,
            a2a: agentA2AContextDefinition,
          },
          _id: false,
          default: undefined,
        },
        compactionSemanticIndex: {
          type: {
            version: { type: Number, enum: [1], required: true },
            entries: {
              type: [
                {
                  type: {
                    type: String,
                    enum: ['tool_intent', 'tool_outcome', 'activity_phase', 'reasoning_label'],
                    required: true,
                  },
                  sourceMessageId: {
                    type: String,
                    minlength: 1,
                    maxlength: MAX_COMPACTION_SEMANTIC_INDEX_IDENTITY_LENGTH,
                    required: true,
                  },
                  sourceContentIndex: {
                    type: Number,
                    min: 0,
                    max: MAX_COMPACTION_SEMANTIC_INDEX_SOURCE_CONTENT_INDEX,
                    required: true,
                  },
                  revision: { type: Number, min: 0, required: true },
                  status: { type: String, enum: ['committed', 'pending'], required: true },
                  text: {
                    type: String,
                    maxlength: MAX_COMPACTION_SEMANTIC_INDEX_TEXT_LENGTH,
                  },
                  redacted: { type: Boolean, default: undefined },
                  toolCallId: {
                    type: String,
                    minlength: 1,
                    maxlength: MAX_COMPACTION_SEMANTIC_INDEX_IDENTITY_LENGTH,
                    default: undefined,
                  },
                  reasoningStepId: {
                    type: String,
                    minlength: 1,
                    maxlength: MAX_COMPACTION_SEMANTIC_INDEX_IDENTITY_LENGTH,
                    default: undefined,
                  },
                  _id: false,
                },
              ],
              validate: {
                validator: (entries: unknown[]) =>
                  entries.length <= MAX_COMPACTION_SEMANTIC_INDEX_ENTRIES,
                message: `Compaction semantic index exceeds ${MAX_COMPACTION_SEMANTIC_INDEX_ENTRIES} entries`,
              },
            },
            providedEntryCount: { type: Number, min: 0, default: undefined },
          },
          _id: false,
          default: undefined,
          validate: {
            validator: isCompactionSemanticIndexProjection,
            message: 'Compaction semantic index projection is invalid',
          },
        },
        previousCheckpoint: {
          type: {
            threadId: { type: String, required: true },
            checkpointId: { type: String, required: true },
            checkpointNs: { type: String, required: true },
          },
          _id: false,
          default: undefined,
        },
        requiresColdStart: { type: Boolean, default: undefined },
      },
      _id: false,
      default: undefined,
      select: false,
    },
    /** Fail-closed invocation proof. Active records block later turns through checkpoint,
     * history, and outcome settlement; settled receipts no longer block new IDs but keep
     * delayed owners from reacquiring an invocation that already applied its action. */
    agentEventActorCleanup: {
      type: [
        {
          threadId: { type: String, required: true },
          checkpointId: { type: String, required: true },
          checkpointNs: { type: String, required: true },
          _id: false,
        },
      ],
      default: undefined,
      select: false,
    },
    agentEventActorReconciliations: {
      type: [
        {
          invocationId: { type: String, required: true },
          actionAdmitted: { type: Boolean, default: undefined },
          status: {
            type: String,
            enum: [
              'invocation_pending',
              'persistence_pending',
              'history_persisted',
              'commit_conflict',
              'commit_indeterminate',
              'persistence_failed',
              'settled',
            ],
            required: true,
          },
          checkpoint: {
            type: {
              threadId: { type: String, required: true },
              checkpointId: { type: String, default: undefined },
              checkpointNs: { type: String, required: true },
            },
            _id: false,
            required: true,
          },
          action: {
            type: {
              toolName: { type: String, required: true },
              toolCallId: { type: String, default: undefined },
            },
            _id: false,
            required: true,
          },
          error: { type: String, default: undefined },
          resolution: {
            type: String,
            enum: ['checkpoint_verified', 'action_compensated', 'history_repaired'],
            default: undefined,
          },
          observedAt: { type: Date, required: true },
          _id: false,
        },
      ],
      default: undefined,
      select: false,
    },
    /** Bumped by every legacy-path event so a concurrently prepared fork can
     * never commit past an invalidation the head fields alone cannot show. */
    agentEventActorEpoch: {
      type: Number,
      default: undefined,
      select: false,
    },
    /** In-flight legacy turn. Blocks fork execution and commit until the
     * turn's history is durable; a crash leaves it set, failing closed. */
    agentEventActorLegacyTurn: {
      type: {
        token: { type: String, required: true },
        startedAt: { type: Date, required: true },
      },
      _id: false,
      default: undefined,
      select: false,
    },
    /** Current SDK-issued suspended invocation. The signed evidence remains
     * opaque/Mixed so its exact versioned JSON shape survives round trips;
     * mirrored host fields provide bounded CAS predicates. */
    agentEventActorSuspension: {
      type: eventActorSuspensionSchema,
      default: undefined,
      select: false,
    },
    tags: {
      type: [String],
      default: [],
      meiliIndex: true,
    },
    chatProjectId: {
      type: String,
      default: null,
      index: true,
    },
    files: {
      type: [String],
    },
    excludedFiles: {
      type: [String],
      default: undefined,
    },
    retentionDeadline: { type: Date, select: false },
    retentionTags: { type: [String], select: false, default: undefined },
    retentionAligned: { type: Boolean, select: false },
    expiredAt: {
      type: Date,
    },
    tenantId: {
      type: String,
      index: true,
    },
    pinned: {
      type: Boolean,
    },
    /**
     * When the chat was filed away. Absent on conversations archived before this field
     * existed, and on every unarchived one, so readers fall back to `createdAt`.
     */
    archivedAt: {
      type: Date,
    },
    lastResponseAt: {
      type: Date,
    },
    /** Durable messageId of the assistant reply named by lastResponseAt. */
    lastResponseMessageId: {
      type: String,
    },
    /** True only for the synthetic unread marker; real replies clear this field. */
    lastResponseIsManual: {
      type: Boolean,
    },
    isMarkedUnread: {
      type: Boolean,
    },
    lastSeenAt: {
      type: Date,
    },
  },
  { timestamps: true },
);

convoSchema.index(
  { user: 1, tenantId: 1, importDigest: 1 },
  { unique: true, partialFilterExpression: { importDigest: { $type: 'string' } } },
);
convoSchema.index({ expiredAt: 1 }, { expireAfterSeconds: 0 });
convoSchema.index({ createdAt: 1, updatedAt: 1 });
convoSchema.index({ conversationId: 1, user: 1, tenantId: 1 }, { unique: true });
convoSchema.index({ tenantId: 1, isTemporary: 1, createdAt: -1, _id: -1 });
/** Insights attributes new conversations by an immutable primary agent and falls back
 * to the mutable agent field only for legacy rows where the primary field is absent. */
convoSchema.index({ tenantId: 1, isTemporary: 1, initial_agent_id: 1, createdAt: -1, _id: -1 });
convoSchema.index({ tenantId: 1, isTemporary: 1, agent_id: 1, createdAt: -1, _id: -1 });
convoSchema.index({ user: 1, _id: 1 });
convoSchema.index({ user: 1, chatProjectId: 1, updatedAt: -1, _id: -1 });
convoSchema.index({ user: 1, chatProjectId: 1, createdAt: -1, _id: -1 });
/** The archive view pages by `archivedAt`, then `createdAt`, then `_id`; the middle key
 * carries the legacy group, whose rows all share a missing `archivedAt`. */
convoSchema.index({ user: 1, isArchived: 1, archivedAt: -1, createdAt: -1, _id: -1 });

/** Sidebar list indexes for the active/archive filters: each sort carries its secondary
 * key and `_id` tie-breaker so MongoDB can serve the cursor order without an in-memory sort. */
convoSchema.index({ user: 1, isArchived: 1, updatedAt: -1, _id: -1 });
convoSchema.index({ user: 1, isArchived: 1, createdAt: -1, updatedAt: -1, _id: -1 });
convoSchema.index({ user: 1, isArchived: 1, title: 1, updatedAt: 1, _id: 1 });

/** The endpoint facet, on the default sort. Without `endpoint` in the key MongoDB has
 * to fetch every document in the user's list order just to discard it, so a filter that
 * matches few rows reads the whole list; with it the scan stays inside the index.
 * Date-range facets need no index of their own: they are a bound on the sort key the
 * indexes above already lead with. */
convoSchema.index({ user: 1, isArchived: 1, endpoint: 1, updatedAt: -1, _id: -1 });

convoSchema.index({ 'playgroundPublication.until': 1 }, { sparse: true });
convoSchema.index(
  { user: 1, 'playgroundReceipt.messageId': 1 },
  { partialFilterExpression: { 'playgroundPublication.published': true } },
);

/** The bookmark filter pages one tag by `updatedAt`. Partial on rows that carry a tag, so the
 *  untagged majority never writes to it; the list query names the same `tags.0` predicate. */
convoSchema.index(
  { user: 1, tags: 1, updatedAt: -1, _id: -1 },
  { partialFilterExpression: { 'tags.0': { $exists: true } } },
);

/** The sidebar's pinned section filters on user + pinned and pages by `updatedAt`. */
convoSchema.index({ user: 1, pinned: 1, updatedAt: -1, _id: -1 });

/** The default chats list, and the away poll that reads its first page every thirty seconds
 *  for the unseen indicators, filter on user alone and page by `updatedAt`. Neither of the
 *  `updatedAt` indexes above can serve them: a compound index only provides the sort when the
 *  keys before it are pinned by equality, and those two pin `chatProjectId` and `pinned`. */
convoSchema.index({ user: 1, updatedAt: -1, _id: -1 });

convoSchema.index({ user: 1, isTemporary: 1, expiredAt: 1 });
/** Owner-scoped child-thread cascade lookup used when a parent is deleted. */
convoSchema.index({ user: 1, 'subagentThread.parentConversationId': 1 });
convoSchema.index({ user: 1, 'subagentThreadLease.expiresAt': 1 });
convoSchema.index(
  { 'agentEventBinding.bindingId': 1 },
  { unique: true, sparse: true, name: 'agent_event_binding_unique' },
);
convoSchema.index(
  {
    'agentEventActorReconciliations.status': 1,
    'agentEventActorReconciliations.observedAt': 1,
  },
  { sparse: true, name: 'agent_event_actor_reconciliation_metrics' },
);
// index for MeiliSearch sync operations
convoSchema.index({ _meiliIndex: 1, isTemporary: 1, expiredAt: 1 });

// Bounded candidate pages for owner-scoped session inspection.
convoSchema.index({ user: 1, tenantId: 1, endpoint: 1, _id: -1 });

export default convoSchema;
