import mongoose, { Schema, Document, Types } from 'mongoose';
import type { ArtifactVersionRef } from 'librechat-data-provider';
import type { SharedFileSnapshot } from '~/types';

export interface ISharedLink extends Document {
  conversationId: string;
  title?: string;
  spec?: string;
  user?: string;
  messages?: Types.ObjectId[];
  shareId?: string;
  targetMessageId?: string;
  fixedMessageSet?: boolean;
  playgroundFence?: number;
  playgroundSnapshot?: {
    operation: string;
    parents: { messageId: string; parentMessageId: string }[];
  };
  publicParents?: { messageId: string; parentMessageId: string }[];
  expiredAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
  snapshotFiles?: boolean;
  fileSnapshots?: SharedFileSnapshot[];
  artifacts?: ArtifactVersionRef[];
  claim?: string;
  projectId?: string;
  author?: string;
  detached?: boolean;
}

/**
 * Immutable file snapshot embedded on a shared link. Captures the metadata the
 * share-scoped file routes need to stream/preview each referenced file without
 * consulting the original owner's live file ACL. References the original stored
 * object (no byte copy).
 */
const fileSnapshotSchema = new Schema<SharedFileSnapshot>(
  {
    file_id: { type: String, required: true },
    source: { type: String },
    storageKey: { type: String },
    filepath: { type: String },
    type: { type: String },
    filename: { type: String },
    bytes: { type: Number },
    width: { type: Number },
    height: { type: Number },
    model: { type: String },
    llmDeliveryPath: { type: String, enum: ['provider', 'text', 'none'] },
    previewRevision: { type: String },
    sourceDispatchedAt: { type: Number },
    tenantId: { type: String },
  },
  { _id: false },
);

const shareSchema: Schema<ISharedLink> = new Schema(
  {
    conversationId: {
      type: String,
      required: true,
    },
    title: {
      type: String,
      index: true,
    },
    spec: { type: String, select: false },
    user: {
      type: String,
      index: true,
    },
    playgroundFence: { type: Number, select: false },
    playgroundSnapshot: {
      type: new Schema(
        {
          operation: String,
          parents: [new Schema({ messageId: String, parentMessageId: String }, { _id: false })],
        },
        { _id: false },
      ),
      select: false,
    },
    publicParents: {
      type: [new Schema({ messageId: String, parentMessageId: String }, { _id: false })],
      default: undefined,
    },
    messages: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Message' }],
    shareId: {
      type: String,
      index: true,
    },
    fixedMessageSet: Boolean,
    targetMessageId: {
      type: String,
      required: false,
      index: true,
    },
    tenantId: {
      type: String,
      index: true,
    },
    expiredAt: {
      type: Date,
    },
    snapshotFiles: {
      type: Boolean,
    },
    fileSnapshots: {
      type: [fileSnapshotSchema],
      default: undefined,
    },
    artifacts: {
      type: [
        new Schema<ArtifactVersionRef>(
          {
            artifactId: { type: String, required: true },
            version: { type: Number, required: true },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    /** The key the link was created for (conversation, target message); see `createSharedLink`. */
    claim: {
      type: String,
      select: false,
    },
    /** Set on a chat that is shared with a chat project, see `methods/projectChats.ts`. */
    projectId: { type: String },
    author: { type: String },
    detached: { type: Boolean },
  },
  { timestamps: true },
);

shareSchema.index(
  { 'artifacts.artifactId': 1, tenantId: 1 },
  {
    partialFilterExpression: { 'artifacts.artifactId': { $exists: true } },
  },
);
shareSchema.index({ expiredAt: 1 }, { expireAfterSeconds: 0 });
shareSchema.index({ conversationId: 1, user: 1, targetMessageId: 1, tenantId: 1 });
/** The sidebar's "shared" filter asks the opposite question of the index above: which
 * conversations has THIS user shared. That leads with `conversationId`, so a user-scoped
 * lookup could not use it and would scan every link in the deployment. */
shareSchema.index({ user: 1, conversationId: 1 });
shareSchema.index({ updatedAt: -1 });
/** Chats shared with a project. Links have neither field, so the indexes hold none of them. */
shareSchema.index(
  { projectId: 1, createdAt: -1, _id: -1 },
  { partialFilterExpression: { projectId: { $exists: true } } },
);
shareSchema.index(
  { author: 1, projectId: 1 },
  { partialFilterExpression: { author: { $exists: true } } },
);
/**
 * One claimed link per key: a second create for the key fails its insert instead of racing. Links
 * made before the claim existed carry none. `createSharedLink` builds it too, for
 * `MONGO_AUTO_INDEX=false`.
 */
export const CLAIM_INDEX: Record<string, 1> = { user: 1, claim: 1 };
export const CLAIM_INDEX_OPTIONS: {
  unique: boolean;
  partialFilterExpression: Record<string, unknown>;
} = { unique: true, partialFilterExpression: { claim: { $exists: true } } };
shareSchema.index(CLAIM_INDEX, CLAIM_INDEX_OPTIONS);

export default shareSchema;
