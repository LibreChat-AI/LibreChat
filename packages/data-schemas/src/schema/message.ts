import mongoose, { Schema } from 'mongoose';
import type { IMessage } from '~/types/message';
import { agentA2AContextDefinition, agentFadingContextDefinition } from './fading';
import { shortenStoredErrors } from '~/utils/requestErrors';
import { contextEntrySchema } from './context';

const messageSchema: Schema<IMessage> = new Schema(
  {
    // Set on insertion only. Rewriting an old row must preserve evidence of legacy use.
    trashAware: { type: Boolean, default: true, select: false },
    generationWriteEpoch: { type: Number, select: false },
    messageId: {
      type: String,
      required: true,
      index: true,
      meiliIndex: true,
    },
    conversationId: {
      type: String,
      index: true,
      required: true,
      meiliIndex: true,
    },
    user: {
      type: String,
      index: true,
      required: true,
      default: null,
      meiliIndex: true,
    },
    model: {
      type: String,
      default: null,
    },
    endpoint: {
      type: String,
    },
    conversationSignature: {
      type: String,
    },
    clientId: {
      type: String,
    },
    invocationId: {
      type: Number,
    },
    parentMessageId: {
      type: String,
    },
    tokenCount: {
      type: Number,
    },
    summaryTokenCount: {
      type: Number,
    },
    sender: {
      type: String,
      meiliIndex: true,
    },
    text: {
      type: String,
      meiliIndex: true,
    },
    summary: {
      type: String,
    },
    chatCompletionReceipt: { type: mongoose.Schema.Types.Mixed, select: false },
    privateText: { type: String, select: false },
    responseFileReplay: { type: String, select: false },
    privacyRevision: { type: String },
    privateTextTokens: { type: [String], select: false, default: undefined },
    /** Server-written only (`saveMessage` metadata, `setMessageContextAnchor`); may hold memory
     *  text, so both stay out of ordinary reads, shares and forks. */
    contextUpdates: { type: [contextEntrySchema], select: false, default: undefined },
    contextAnchor: { type: [contextEntrySchema], select: false, default: undefined },
    isCreatedByUser: {
      type: Boolean,
      required: true,
      default: false,
    },
    isUserSubmitted: {
      type: Boolean,
    },
    artifactRevisions: { type: Object, default: undefined },
    userSubmittedPaths: {
      type: [String],
      default: undefined,
    },
    userSubmittedMessageFieldPaths: {
      type: [
        {
          _id: false,
          path: { type: String, required: true },
          field: {
            type: String,
            enum: ['answer', 'decision_response', 'decision_reason'],
            required: true,
          },
        },
      ],
      default: undefined,
    },
    isTemporary: {
      type: Boolean,
      default: false,
    },
    playgroundEdge: { type: String, select: false },
    playgroundSequence: { type: Number, select: false },
    playgroundTurn: { type: String, select: false },
    playgroundOrigin: { type: Boolean },
    checkpointReservation: {
      type: new Schema({ token: String, scope: String, until: Date }, { _id: false }),
      select: false,
    },
    snapshotOwner: {
      type: new Schema({ streamId: String, createdAt: Number, version: Number }, { _id: false }),
      select: false,
    },
    unfinished: {
      type: Boolean,
      default: false,
    },
    error: {
      type: Boolean,
      default: false,
    },
    finish_reason: {
      type: String,
    },
    feedback: {
      type: {
        rating: {
          type: String,
          enum: ['thumbsUp', 'thumbsDown'],
          required: true,
        },
        tag: {
          type: mongoose.Schema.Types.Mixed,
          required: false,
        },
        text: {
          type: String,
          required: false,
        },
      },
      default: undefined,
      required: false,
    },
    langfuseCentralTraceExportEnabled: { type: Boolean },
    langfuseSampled: {
      type: Boolean,
    },
    langfuseDestinationIds: {
      type: [String],
      default: undefined,
    },
    langfuseRunId: {
      type: String,
    },
    _meiliIndex: {
      type: Boolean,
      required: false,
      select: false,
      default: false,
    },
    attachmentReplay: {
      type: [
        {
          _id: false,
          fileId: { type: String, required: true },
          excluded: { type: Boolean, required: true },
          replayAfterMessageId: String,
        },
      ],
      default: undefined,
    },
    files: { type: [{ type: mongoose.Schema.Types.Mixed }], default: undefined },
    content: {
      type: [{ type: mongoose.Schema.Types.Mixed }],
      default: undefined,
      meiliIndex: true,
    },
    /** Server-written by `saveMessage`; encrypted reasoning, so it stays out of every ordinary read. */
    providerItems: { type: Schema.Types.Mixed, select: false },
    /* frontend components */
    iconURL: {
      type: String,
    },
    metadata: { type: mongoose.Schema.Types.Mixed },
    subagentContent: {
      type: {
        version: { type: Number, enum: [1], required: true },
        throughSequence: Number,
        deleted: { type: Boolean, default: undefined },
      },
      _id: false,
      select: false,
      default: undefined,
    },
    subagentTranscript: {
      type: {
        taskId: { type: String, required: true },
        mode: { type: String, enum: ['append', 'replace'], required: true },
        messagesJson: { type: String, required: true },
      },
      _id: false,
      select: false,
      default: undefined,
    },
    subagentActivityProjection: {
      type: {
        taskId: { type: String, required: true },
        version: { type: Number, enum: [1, 2], required: true },
        activityJson: { type: String, required: true },
        truncated: { type: Boolean, required: true },
      },
      _id: false,
      select: false,
      default: undefined,
    },
    /**
     * What started a turn no person sent: the event its delivery carried, who the run acts
     * for and, on a turn that reports background work, the event that began that run. The
     * server writes it from the run it verified. Read only where the owner's client reads.
     */
    trigger: {
      type: {
        event: {
          type: { type: String, required: true },
          occurredAt: { type: Date, required: true },
        },
        subject: {
          type: { kind: { type: String, required: true }, id: { type: String, required: true } },
          _id: false,
          default: undefined,
        },
        origin: {
          type: {
            event: {
              type: { type: String, required: true },
              occurredAt: { type: Date, required: true },
            },
          },
          _id: false,
          default: undefined,
        },
        /** What an outside event was about, on a turn an event subscription started. */
        detail: {
          type: {
            /** A pull request's repository and number; absent on any other item, which has `item`. */
            repo: String,
            number: Number,
            /** `issue` when the repository and number name an issue; absent for a pull request. */
            kind: { type: String, enum: ['issue'] },
            /** The item as its provider spells it, on an event that is not about a pull request. */
            item: String,
            actor: { type: String, required: true },
            bot: Boolean,
            url: String,
            title: String,
            state: String,
            text: String,
            sha: String,
            branch: String,
            labels: { type: [String], default: undefined },
            /** Members about another item carry its identity; others inherit the root's. */
            more: {
              type: [
                {
                  _id: false,
                  type: { type: String, required: true },
                  occurredAt: { type: Date, required: true },
                  repo: String,
                  number: Number,
                  kind: { type: String, enum: ['issue'] },
                  item: String,
                  actor: { type: String, required: true },
                  bot: Boolean,
                  url: String,
                  title: String,
                  state: String,
                  text: String,
                  sha: String,
                  branch: String,
                  labels: { type: [String], default: undefined },
                },
              ],
              default: undefined,
            },
          },
          _id: false,
          default: undefined,
        },
        /** What a sender posted, on a turn an event about no item started. */
        notice: {
          type: { kind: String, text: String, bytes: Number },
          _id: false,
          default: undefined,
        },
      },
      _id: false,
      select: false,
      default: undefined,
    },
    /** Bounded, display-safe identity for an event-authored child turn. */
    subagentTriggerProjection: {
      type: {
        version: { type: Number, enum: [1], required: true },
        eventType: { type: String, required: true },
        sourceType: { type: String, required: true },
        occurredAt: { type: Date, required: true },
        expectedActionToolName: { type: String },
      },
      _id: false,
      select: false,
      default: undefined,
    },
    /** Durable, server-only marker used to make detached retries at-most-once. */
    subagentTask: {
      type: {
        attemptKey: { type: String, required: true },
        parentRunId: { type: String },
        requestFingerprint: { type: String },
        status: {
          type: String,
          enum: ['running', 'completed', 'error', 'cancelled'],
          required: true,
        },
        resultClaim: {
          type: {
            kind: { type: String, enum: ['manual', 'wakeup'], required: true },
            claimId: { type: String, required: true },
            claimedAt: { type: Date, required: true },
          },
          _id: false,
          default: undefined,
        },
        controlReceipts: {
          type: [
            {
              invocationId: { type: String, required: true },
              fingerprint: { type: String, required: true },
              controlId: { type: String },
              action: {
                type: String,
                enum: ['steer', 'queue', 'interrupt', 'cancel', 'cancel_message'],
                required: true,
              },
              status: {
                type: String,
                enum: ['reserved', 'accepted', 'applied', 'rejected', 'failed'],
                required: true,
              },
              createdAt: { type: Date, required: true },
              updatedAt: { type: Date, required: true },
              boundary: { type: String, enum: ['preempt', 'tool', 'turn'] },
              reason: { type: String },
              message: { type: String },
              messageTruncated: { type: Boolean },
              _id: false,
            },
          ],
          default: undefined,
        },
      },
      _id: false,
      select: false,
      default: undefined,
    },
    contextMeta: {
      type: {
        calibrationRatio: { type: Number },
        encoding: { type: String },
        ...agentFadingContextDefinition,
        a2a: agentA2AContextDefinition,
      },
      _id: false,
      default: undefined,
    },
    attachments: { type: [{ type: mongoose.Schema.Types.Mixed }], default: undefined },
    /**
     * Skill names the user invoked manually via the `$` popover on this turn.
     * UI metadata only — `SkillPills` on the frontend renders these on
     * the user message bubble so the selection persists through reload and
     * shows in history. Runtime skill resolution lives separately on the
     * request body, not on the message itself.
     */
    manualSkills: { type: [String], default: undefined },
    /**
     * Skill names auto-primed on this turn because their frontmatter declares
     * `always-apply: true`. Persisted at turn time (not reconstructed on
     * render) because `Skill.alwaysApply` is mutable — if an admin flips the
     * flag off later, historical turns must still show the pinned badges on
     * the user bubble to preserve the audit trail of what actually ran.
     */
    alwaysAppliedSkills: { type: [String], default: undefined },
    /**
     * Verbatim excerpts the user quoted (via the "Add to chat" selection
     * popup) to reference on this turn. UI metadata only — `MessageQuotes`
     * renders these on the user bubble so the references persist through
     * reload and history. The excerpts are merged into the user message text
     * sent to the model at request time (counted in the user message token
     * count), so they are not duplicated into the stored `text`.
     */
    quotes: { type: [String], default: undefined },
    /** What plugins told the model along with this message. Only the server writes it. */
    pluginContext: {
      type: [{ _id: false, plugin: String, text: String, isStart: Boolean }],
      default: undefined,
    },
    /** The area of an image this user turn asks to change: the source file and the shapes. */
    imageEdit: { type: mongoose.Schema.Types.Mixed },
    /** Request-scoped reasoning selection used for this user turn. */
    reasoningOverride: {
      type: {
        key: {
          type: String,
          enum: ['reasoning_effort', 'effort', 'thinkingLevel', 'thinkingBudget'],
          required: true,
        },
        value: { type: mongoose.Schema.Types.Mixed, required: true },
      },
      _id: false,
      default: undefined,
    },
    /*
    attachments: {
      type: [
        {
          file_id: String,
          filename: String,
          filepath: String,
          expiresAt: Date,
          width: Number,
          height: Number,
          type: String,
          conversationId: String,
          messageId: {
            type: String,
            required: true,
          },
          toolCallId: String,
        },
      ],
      default: undefined,
    },
    */
    expiredAt: {
      type: Date,
    },
    addedConvo: {
      type: Boolean,
      default: undefined,
    },
    tenantId: {
      type: String,
      index: true,
    },
  },
  { timestamps: true },
);

messageSchema.index({ 'checkpointReservation.scope': 1 }, { sparse: true });
messageSchema.index({ expiredAt: 1 }, { expireAfterSeconds: 0 });
messageSchema.index({ createdAt: 1 });
messageSchema.index({ messageId: 1, user: 1, tenantId: 1 }, { unique: true });
messageSchema.index({ tenantId: 1, isTemporary: 1, createdAt: -1, _id: -1 });
/** Insights attributes assistant activity from the persisted top-level agent model. */
messageSchema.index({
  tenantId: 1,
  isTemporary: 1,
  isCreatedByUser: 1,
  model: 1,
  createdAt: -1,
  _id: -1,
});
messageSchema.index({
  tenantId: 1,
  isTemporary: 1,
  isCreatedByUser: 1,
  user: 1,
  createdAt: -1,
  _id: -1,
});

/**
 * Serves the conversation fetch ({conversationId, user} filter + createdAt
 * sort) and the deterministic child-thread view sort from the index alone;
 * without it Mongo fetches every full document in the conversation and sorts
 * them in memory. tenantId is deliberately not in the middle: untenanted
 * deployments issue no tenantId predicate, and a gap in the prefix would push
 * the sort back into memory for them.
 */
messageSchema.index({ conversationId: 1, user: 1, createdAt: 1, _id: 1 });

/** Bounds direct-child lookups when an interactive send follows an automatic wake-up. */
messageSchema.index({ conversationId: 1, user: 1, parentMessageId: 1 });

/**
 * Serves the cursor-paginated message read when sorted by `updatedAt`, the
 * default of `GET /api/messages`; the `createdAt` sort uses the index above.
 */
messageSchema.index({ conversationId: 1, user: 1, updatedAt: 1, _id: 1 });

/**
 * Serves the batched newest-task read for child threads. `user` is an equality
 * prefix and `conversationId` is the partition key, so Mongo/DocumentDB can
 * stream each partition newest-first without materializing an unbounded sort.
 */
messageSchema.index(
  { user: 1, conversationId: 1, createdAt: -1, _id: -1 },
  { name: 'subagent_thread_latest_message' },
);

/** Bounds parent-run completion snapshots without scanning a user's message history. */
messageSchema.index(
  { user: 1, 'subagentTask.parentRunId': 1, 'subagentTask.status': 1, updatedAt: -1, _id: -1 },
  {
    name: 'subagent_parent_run_status_updated',
    partialFilterExpression: { 'subagentTask.parentRunId': { $exists: true } },
  },
);

// index for MeiliSearch sync operations
messageSchema.index({ _meiliIndex: 1, isTemporary: 1, expiredAt: 1 });

// Tenant and owner are equality prefixes of the session event page.
messageSchema.index({ conversationId: 1, user: 1, tenantId: 1, createdAt: -1, _id: -1 });

/** Stored request errors read back in their short form. */
messageSchema.post(['find', 'findOne'], shortenStoredErrors);

export default messageSchema;
