import { Schema } from 'mongoose';
import type {
  ArtifactOrigin,
  IArtifactVersion,
  ArtifactStorage,
  IArtifactBlob,
  IArtifactFile,
  IArtifact,
} from '~/types/exhibit';

export const ARTIFACT_TITLE_MAX_LENGTH = 200;
export const ARTIFACT_DESCRIPTION_MAX_LENGTH = 2000;
export const ARTIFACT_LABEL_MAX_LENGTH = 100;
export const ARTIFACT_REASON_MAX_LENGTH = 200;

export const artifactSchema: Schema<IArtifact> = new Schema<IArtifact>(
  {
    artifactId: { type: String, required: true },
    author: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    title: { type: String, required: true, maxlength: ARTIFACT_TITLE_MAX_LENGTH },
    description: { type: String, maxlength: ARTIFACT_DESCRIPTION_MAX_LENGTH },
    kind: { type: String, enum: ['html', 'react', 'document', 'diagram'], required: true },
    currentVersion: { type: Number, required: true, default: 0 },
    lastNumber: { type: Number, required: true, default: 0 },
    revision: { type: Number, required: true, default: 1 },
    archivedAt: { type: Date },
    checkAt: { type: Date },
    deletingAt: { type: Date },
    tenantId: { type: String },
  },
  { timestamps: true },
);

artifactSchema.index({ artifactId: 1, tenantId: 1 }, { unique: true });
artifactSchema.index({ tenantId: 1, updatedAt: -1, _id: -1 });
artifactSchema.index({ author: 1, updatedAt: -1, _id: -1 });
artifactSchema.index({ deletingAt: 1 }, { sparse: true });
artifactSchema.index({ checkAt: 1 }, { sparse: true });

const artifactFileSchema: Schema<IArtifactFile> = new Schema<IArtifactFile>(
  {
    path: { type: String, required: true },
    size: { type: Number, required: true },
    sha256: { type: String, required: true },
    blobId: { type: Schema.Types.ObjectId, ref: 'ArtifactBlob', required: true },
  },
  { _id: false },
);

const artifactOriginSchema: Schema<ArtifactOrigin> = new Schema<ArtifactOrigin>(
  {
    by: { type: String, enum: ['model', 'person'], required: true },
    model: { type: String },
    agentId: { type: String },
    conversationId: { type: String },
    messageId: { type: String },
    toolCallId: { type: String },
    reason: { type: String, maxlength: ARTIFACT_REASON_MAX_LENGTH },
  },
  { _id: false },
);

export const artifactVersionSchema: Schema<IArtifactVersion> = new Schema<IArtifactVersion>(
  {
    artifactId: { type: String, required: true },
    number: { type: Number, required: true },
    files: { type: [artifactFileSchema], required: true },
    entry: { type: String, required: true },
    fileCount: { type: Number, required: true },
    totalSize: { type: Number, required: true },
    label: { type: String, maxlength: ARTIFACT_LABEL_MAX_LENGTH },
    published: { type: Boolean, required: true, default: false },
    createdBy: {
      user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    },
    call: {
      type: new Schema<NonNullable<IArtifactVersion['call']>>(
        { key: { type: String, required: true }, base: { type: Number, required: true } },
        { _id: false },
      ),
    },
    origin: { type: artifactOriginSchema },
    tenantId: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

artifactVersionSchema.index({ artifactId: 1, number: 1, tenantId: 1 }, { unique: true });
/** Answers the two questions asked after each publish (dead rows, kept count) from the index alone. */
artifactVersionSchema.index({ artifactId: 1, published: 1, number: 1, tenantId: 1 });
/** One version per call, however often and on however many servers it runs. */
artifactVersionSchema.index(
  { artifactId: 1, 'call.key': 1, tenantId: 1 },
  { unique: true, partialFilterExpression: { 'call.key': { $exists: true } } },
);
/** The artifacts a conversation has worked on, and which of those versions became live. */
artifactVersionSchema.index(
  { 'origin.conversationId': 1, tenantId: 1, artifactId: 1, published: 1, number: 1 },
  { partialFilterExpression: { 'origin.conversationId': { $exists: true } } },
);
/** The collector's reference check. */
artifactVersionSchema.index({ 'files.blobId': 1 });

const artifactStorageSchema: Schema<ArtifactStorage> = new Schema<ArtifactStorage>(
  {
    source: { type: String, required: true },
    filepath: { type: String, required: true },
    storageKey: { type: String },
    storageRegion: { type: String },
    userId: { type: String, required: true },
  },
  { _id: false },
);

export const artifactBlobSchema: Schema<IArtifactBlob> = new Schema<IArtifactBlob>(
  {
    artifactId: { type: String, required: true },
    sha256: { type: String, required: true },
    size: { type: Number, required: true },
    content: { type: String },
    storage: { type: artifactStorageSchema },
    state: {
      type: String,
      enum: ['pending', 'ready', 'condemned', 'doomed'],
      required: true,
    },
    claim: { type: String },
    prior: { type: String, enum: ['pending', 'ready'] },
    checkAt: { type: Date },
    tenantId: { type: String },
  },
  { timestamps: true },
);

/** Not unique: two writers storing the same content at once keep a copy each, which is harmless. */
artifactBlobSchema.index({ artifactId: 1, sha256: 1 });
artifactBlobSchema.index({ checkAt: 1 }, { sparse: true });
