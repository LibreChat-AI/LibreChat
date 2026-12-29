import { Schema } from 'mongoose';
import type {
  IArtifactLink,
  ArtifactSource,
  ArtifactOrigin,
  ArtifactEmbed,
  IArtifactVersion,
  IArtifactReport,
  IArtifactConsent,
  IArtifactMarkup,
  IArtifactNote,
  ArtifactMarkupElement,
  ArtifactMarkupMark,
  ArtifactReport,
  ArtifactStorage,
  IArtifactBlob,
  ArtifactLive,
  StoredArtifactRow,
  IArtifactFile,
  IArtifact,
} from '~/types/exhibit';

export const ARTIFACT_TITLE_MAX_LENGTH = 200;
export const ARTIFACT_DESCRIPTION_MAX_LENGTH = 2000;
export const ARTIFACT_LABEL_MAX_LENGTH = 100;
export const ARTIFACT_REASON_MAX_LENGTH = 200;
/** The built file that a browser opens first. */
export const ARTIFACT_BUNDLE_ENTRY = 'index.html';

const artifactSourceSchema: Schema<ArtifactSource> = new Schema<ArtifactSource>(
  {
    artifactId: { type: String, required: true },
    number: { type: Number, required: true },
  },
  { _id: false },
);

export const artifactSchema: Schema<IArtifact> = new Schema<IArtifact>(
  {
    artifactId: { type: String, required: true },
    author: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    title: { type: String, required: true, maxlength: ARTIFACT_TITLE_MAX_LENGTH },
    description: { type: String, maxlength: ARTIFACT_DESCRIPTION_MAX_LENGTH },
    kind: { type: String, enum: ['html', 'react', 'document', 'diagram'], required: true },
    currentVersion: { type: Number, required: true, default: 0 },
    isLive: { type: Boolean },
    records: { type: Boolean },
    recordRevision: { type: String },
    rows: {
      type: [
        new Schema<StoredArtifactRow>(
          {
            id: { type: String, required: true },
            revision: { type: String, required: true },
            json: { type: String, required: true },
          },
          { _id: false },
        ),
      ],
      default: undefined,
      select: false,
    },
    notedAt: { type: Date },
    hidesNames: { type: Boolean },
    readerCount: { type: Number },
    lastNumber: { type: Number, required: true, default: 0 },
    revision: { type: Number, required: true, default: 1 },
    archivedAt: { type: Date },
    copiedFrom: { type: artifactSourceSchema },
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
    built: { type: Boolean },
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
    toolchain: { type: String },
    live: {
      type: new Schema<ArtifactLive>(
        { calls: { type: String, required: true }, links: { type: [String], required: true } },
        { _id: false },
      ),
    },
    embeds: {
      type: [
        new Schema<ArtifactEmbed>(
          {
            name: { type: String, required: true },
            artifactId: { type: String, required: true },
            version: { type: Number },
            live: { type: Boolean },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    label: { type: String, maxlength: ARTIFACT_LABEL_MAX_LENGTH },
    linkedAt: { type: Date },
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

export const artifactReportSchema: Schema<IArtifactReport> = new Schema<IArtifactReport>(
  {
    artifactId: { type: String, required: true },
    number: { type: Number, required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    source: { type: String, enum: ['viewer', 'declined'], required: true },
    renderId: { type: String, required: true },
    status: {
      type: String,
      enum: ['ok', 'blank', 'errors', 'timeout', 'declined'],
      required: true,
    },
    errors: {
      type: [
        new Schema<ArtifactReport['errors'][number]>(
          { message: { type: String, required: true }, path: String, line: Number },
          { _id: false },
        ),
      ],
      required: true,
    },
    failedRequests: {
      type: [
        new Schema<ArtifactReport['failedRequests'][number]>(
          { url: { type: String, required: true }, reason: { type: String, required: true } },
          { _id: false },
        ),
      ],
      required: true,
    },
    violations: {
      type: [
        new Schema<ArtifactReport['violations'][number]>(
          { directive: { type: String, required: true }, url: String },
          { _id: false },
        ),
      ],
      required: true,
    },
    signals: {
      type: new Schema<NonNullable<ArtifactReport['signals']>>(
        {
          textLength: { type: Number, required: true },
          elements: { type: Number, required: true },
          emptyCanvases: { type: Number, required: true },
          overflows: { type: Boolean, required: true },
          firstContent: { type: Number },
        },
        { _id: false },
      ),
    },
    expiresAt: { type: Date, required: true },
    tenantId: { type: String },
  },
  /** `errors` is also a name that Mongoose uses on its documents. Rows are only read lean. */
  { timestamps: true, suppressReservedKeysWarning: true },
);

/** Starts with the artifact, so it also finds the reports that go with a deleted one. */
artifactReportSchema.index(
  { artifactId: 1, number: 1, user: 1, source: 1, tenantId: 1 },
  { unique: true },
);
/** Deleting an account. */
artifactReportSchema.index({ user: 1 });
artifactReportSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const artifactConsentSchema: Schema<IArtifactConsent> = new Schema<IArtifactConsent>(
  {
    artifactId: { type: String, required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    answers: {
      type: [
        {
          _id: false,
          page: { type: String, required: true },
          calls: [
            {
              _id: false,
              call: { type: String, required: true },
              seen: { type: String, required: true },
              isAllowed: { type: Boolean, required: true },
            },
          ],
          expiresAt: { type: Date, required: true },
        },
      ],
      required: true,
    },
    revision: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    tenantId: { type: String },
  },
  { timestamps: true },
);

/** Starts with the artifact, so it also finds the rows that go with a deleted one. */
artifactConsentSchema.index({ artifactId: 1, user: 1, tenantId: 1 }, { unique: true });
/** Deleting an account. */
artifactConsentSchema.index({ user: 1 });
artifactConsentSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const markupElementSchema: Schema<ArtifactMarkupElement> = new Schema<ArtifactMarkupElement>(
  { name: { type: String, required: true }, text: String },
  { _id: false },
);

const markupMarkSchema: Schema<ArtifactMarkupMark> = new Schema<ArtifactMarkupMark>(
  {
    type: { type: String, enum: ['pen', 'box', 'arrow', 'pin'], required: true },
    box: { type: [Number], required: true },
    element: { type: markupElementSchema },
    inside: { type: [markupElementSchema], default: undefined },
  },
  { _id: false },
);

export const artifactMarkupSchema: Schema<IArtifactMarkup> = new Schema<IArtifactMarkup>(
  {
    markupId: { type: String, required: true },
    artifactId: { type: String, required: true },
    number: { type: Number, required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    size: { type: [Number], required: true },
    marks: { type: [markupMarkSchema], required: true },
    chats: { type: [String], required: true },
    expiresAt: { type: Date },
    endsAt: { type: Date },
    checkAt: { type: Date },
    tenantId: { type: String },
  },
  { timestamps: true },
);

artifactMarkupSchema.index({ markupId: 1 }, { unique: true });
/** Deleting the artifact. */
artifactMarkupSchema.index({ artifactId: 1 });
/** Deleting a chat, or the account. */
artifactMarkupSchema.index({ user: 1, chats: 1 });
artifactMarkupSchema.index({ checkAt: 1 }, { sparse: true });
artifactMarkupSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
artifactMarkupSchema.index({ endsAt: 1 }, { expireAfterSeconds: 0 });

export const artifactNoteSchema: Schema<IArtifactNote> = new Schema<IArtifactNote>(
  {
    noteId: { type: String, required: true },
    artifactId: { type: String, required: true },
    number: { type: Number, required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    size: { type: [Number], required: true },
    type: { type: String, enum: ['pen', 'box', 'arrow', 'pin'], required: true },
    points: { type: [[Number]], required: true },
    scroll: { type: Number, required: true },
    isInPart: { type: Boolean },
    isFixed: { type: Boolean },
    note: { type: String },
    isNamed: { type: Boolean },
    reader: { type: Number },
    tenantId: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

artifactNoteSchema.index({ noteId: 1 }, { unique: true });
/** The list, and deleting the artifact. */
artifactNoteSchema.index({ artifactId: 1, _id: 1 });
/** How many one person has, and deleting the account. */
artifactNoteSchema.index({ user: 1, artifactId: 1 });

export const artifactLinkSchema: Schema<IArtifactLink> = new Schema<IArtifactLink>(
  {
    linkId: { type: String, required: true },
    artifactId: { type: String, required: true },
    version: { type: Number },
    publishedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    revision: { type: Number, required: true, default: 1 },
    expiresAt: { type: Date },
    endChosenAt: { type: Date, required: true },
    tenantId: { type: String },
  },
  { timestamps: true },
);

/** Across all tenants: whoever opens a link has nothing but this id. */
artifactLinkSchema.index({ linkId: 1 }, { unique: true });
artifactLinkSchema.index({ artifactId: 1, tenantId: 1 }, { unique: true });
/** Deleting an account. */
artifactLinkSchema.index({ publishedBy: 1 });
artifactLinkSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
