import { Schema } from 'mongoose';
import type { Model, Types } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

/** Where an item was published from: the author's conversation and message, and the artifact's
 * `identifier` attribute in it. */
export interface PublishedArtifactSourceRecord {
  conversationId: string;
  messageId: string;
  identifier?: string;
}

/** An item of the artifact library: its details and the number of its latest version. */
export interface PublishedArtifactRecord {
  _id: Types.ObjectId;
  title: string;
  description: string;
  type: string;
  author: Types.ObjectId;
  authorName: string;
  latestVersion: number;
  /** Size of the latest version's content, in bytes. */
  size: number;
  source: PublishedArtifactSourceRecord;
  tenantId?: string;
  createdAt: Date;
  updatedAt: Date;
}

/** One version of an item: a copy of the artifact's text as it was published. Never changed. */
export interface PublishedArtifactVersionRecord {
  _id: Types.ObjectId;
  artifact: Types.ObjectId;
  version: number;
  title: string;
  type: string;
  content: string;
  /** SHA-256 of the content, hex. */
  contentHash: string;
  size: number;
  identifier?: string;
  sourceConversationId: string;
  sourceMessageId: string;
  publishedBy: Types.ObjectId;
  tenantId?: string;
  createdAt: Date;
}

export function createPublishedArtifactModel(
  mongoose: typeof import('mongoose'),
): Model<PublishedArtifactRecord> {
  const existing = mongoose.models.PublishedArtifact as Model<PublishedArtifactRecord> | undefined;
  if (existing) return existing;
  const schema = new Schema<PublishedArtifactRecord>(
    {
      title: { type: String, required: true, trim: true },
      description: { type: String, default: '' },
      type: { type: String, required: true },
      author: { type: Schema.Types.ObjectId, ref: 'User', required: true },
      /** The author's display name when they published; `''` when they had none. */
      authorName: { type: String, default: '' },
      latestVersion: { type: Number, required: true, min: 1 },
      size: { type: Number, required: true, min: 0 },
      source: {
        conversationId: { type: String, required: true },
        messageId: { type: String, required: true },
        identifier: { type: String },
      },
      tenantId: { type: String, index: true },
    },
    { timestamps: true },
  );
  // A person's own items, newest first; and every item, for the management capability.
  schema.index({ tenantId: 1, author: 1, updatedAt: -1, _id: -1 });
  schema.index({ tenantId: 1, updatedAt: -1, _id: -1 });
  applyTenantIsolation(schema);
  return mongoose.model<PublishedArtifactRecord>('PublishedArtifact', schema);
}

export function createPublishedArtifactVersionModel(
  mongoose: typeof import('mongoose'),
): Model<PublishedArtifactVersionRecord> {
  const existing = mongoose.models.PublishedArtifactVersion as
    | Model<PublishedArtifactVersionRecord>
    | undefined;
  if (existing) return existing;
  const schema = new Schema<PublishedArtifactVersionRecord>(
    {
      artifact: { type: Schema.Types.ObjectId, ref: 'PublishedArtifact', required: true },
      version: { type: Number, required: true, min: 1 },
      title: { type: String, required: true },
      type: { type: String, required: true },
      content: { type: String, required: true },
      contentHash: { type: String, required: true },
      size: { type: Number, required: true, min: 0 },
      identifier: { type: String },
      sourceConversationId: { type: String, required: true },
      sourceMessageId: { type: String, required: true },
      publishedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
      tenantId: { type: String, index: true },
    },
    { timestamps: { createdAt: true, updatedAt: false } },
  );
  schema.index({ artifact: 1, version: -1 }, { unique: true });
  applyTenantIsolation(schema);
  return mongoose.model<PublishedArtifactVersionRecord>('PublishedArtifactVersion', schema);
}
