import { Schema } from 'mongoose';
import {
  ResourceType,
  LISTING_KINDS,
  LISTING_STATES,
  LISTING_VISIBILITIES,
} from 'librechat-data-provider';
import type { IListingDocument } from '~/types/marketplace';
import { LISTING_SEARCH_TOKEN_FIELDS, searchTokenIndexes } from '~/utils/search';
import { tenantIndex } from '~/utils/tenantIndex';

const cardSchema = new Schema(
  {
    name: { type: String, required: true, maxlength: 128 },
    summary: { type: String, default: '', maxlength: 512 },
    iconFileId: { type: String },
    category: { type: String, default: '', maxlength: 64 },
    tags: { type: [String], default: [] },
  },
  { _id: false },
);

/**
 * A marketplace listing. Search tokens are written by the listing methods whenever the card
 * changes (`listingSearchTokens`), so every writer, including a bulk backfill, stamps them the
 * same way.
 */
const listingSchema: Schema<IListingDocument> = new Schema<IListingDocument>(
  {
    kind: { type: String, enum: LISTING_KINDS, required: true },
    slug: { type: String, required: true, maxlength: 96 },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    source: {
      type: new Schema(
        {
          type: { type: String, enum: Object.values(ResourceType), required: true },
          id: { type: Schema.Types.ObjectId, required: true },
        },
        { _id: false },
      ),
      default: undefined,
    },
    state: { type: String, enum: LISTING_STATES, default: 'draft', required: true },
    visibility: { type: String, enum: LISTING_VISIBILITIES, default: 'private', required: true },
    /** Bumped by every visibility write, so a recompute that read older ACL rows cannot land. */
    visibilityRev: { type: Number, default: 0 },
    /** Set while a write that may revoke the PUBLIC grant is under way; see `lowerListingVisibility`. */
    visibilityFencedAt: { type: Date },
    visibilityFenceId: { type: String },
    visibilityFenceUntil: { type: Date },
    audienceCount: { type: Number },
    audienceMoves: { type: Number },
    latestVersionId: { type: Schema.Types.ObjectId, ref: 'ListingVersion' },
    latestVersion: { type: Number, min: 1 },
    landingFence: { type: [Schema.Types.ObjectId], default: undefined },
    card: { type: cardSchema, required: true },
    stats: {
      installs: { type: Number, default: 0, min: 0 },
      reports: { type: Number, default: 0, min: 0 },
    },
    /** When `stats.installs` last went up; the popular walk's catch-up reads it, never `updatedAt`. */
    installsRaisedAt: { type: Date },
    /** Set before an install row enters or leaves the counted states; the repair sweep recounts and clears it. */
    installsDirtyAt: { type: Date },
    promoted: { type: Boolean, default: false },
    promotedRank: { type: Number },
    materializedId: { type: Schema.Types.ObjectId },
    /** mcpServer only: the version whose config the server runs; behind `latestVersion` after a failed commit. */
    materializedVersion: { type: Number },
    /** mcpServer only: a binding change whose credential reset has not finished; a retry runs it again. */
    credentialResetPending: { type: Boolean },
    publishedAt: { type: Date },
    removedAt: { type: Date },
    removedReason: { type: String, maxlength: 1024 },
    erased: { type: Boolean },
    unlistedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    unlistedByModerator: { type: Boolean },
    tenantId: { type: String, index: true },
  },
  { timestamps: true },
);

for (const field of LISTING_SEARCH_TOKEN_FIELDS) {
  listingSchema.add({ [field.tokens]: { type: [String], default: undefined, select: false } });
  for (const index of searchTokenIndexes(field)) {
    listingSchema.index(index);
  }
}

for (const option of ['toJSON', 'toObject'] as const) {
  listingSchema.set(option, {
    transform(_doc, ret) {
      const out = ret as unknown as Record<string, unknown>;
      for (const field of LISTING_SEARCH_TOKEN_FIELDS) {
        delete out[field.tokens];
      }
      return out;
    },
  });
}

tenantIndex(listingSchema, { tenantId: 1, slug: 1 }, { unique: true });
/** All-kind browse, newest and popular. */
tenantIndex(listingSchema, { tenantId: 1, state: 1, visibility: 1, publishedAt: -1, _id: -1 });
tenantIndex(listingSchema, { tenantId: 1, state: 1, visibility: 1, 'stats.installs': -1, _id: -1 });
/** Per-kind browse, newest and popular. */
tenantIndex(listingSchema, {
  tenantId: 1,
  state: 1,
  visibility: 1,
  kind: 1,
  publishedAt: -1,
  _id: -1,
});
tenantIndex(listingSchema, {
  tenantId: 1,
  state: 1,
  visibility: 1,
  kind: 1,
  'stats.installs': -1,
  _id: -1,
});
/** Category browse, newest and popular; omits uncategorized rows and filters kind residually. */
tenantIndex(
  listingSchema,
  {
    tenantId: 1,
    state: 1,
    visibility: 1,
    'card.category': 1,
    publishedAt: -1,
    _id: -1,
  },
  { partialFilterExpression: { 'card.category': { $gt: '' } } },
);
tenantIndex(
  listingSchema,
  {
    tenantId: 1,
    state: 1,
    visibility: 1,
    'card.category': 1,
    'stats.installs': -1,
    _id: -1,
  },
  { partialFilterExpression: { 'card.category': { $gt: '' } } },
);
tenantIndex(
  listingSchema,
  { tenantId: 1, state: 1, promoted: 1, promotedRank: 1, _id: 1 },
  { partialFilterExpression: { promoted: { $eq: true } } },
);
/** Owner's own listings, newest edit first; `_id` makes the cursor's tie break part of the scan. */
tenantIndex(listingSchema, { tenantId: 1, ownerId: 1, updatedAt: -1, _id: -1 });
/** The ACL-shared id set walks `_id` and reads each sort key from the index, without fetching documents. */
tenantIndex(listingSchema, {
  tenantId: 1,
  state: 1,
  _id: 1,
  publishedAt: -1,
  'stats.installs': -1,
});
/** Only listings ever installed carry the field, so the catch-up index stays small. */
tenantIndex(
  listingSchema,
  { tenantId: 1, installsRaisedAt: 1 },
  { partialFilterExpression: { installsRaisedAt: { $exists: true } } },
);
tenantIndex(
  listingSchema,
  { tenantId: 1, visibilityFencedAt: 1 },
  { partialFilterExpression: { visibilityFencedAt: { $exists: true } } },
);
/** Only listings with a recount owed carry the field, so the sweep's index stays small. */
tenantIndex(
  listingSchema,
  { tenantId: 1, installsDirtyAt: 1 },
  { partialFilterExpression: { installsDirtyAt: { $exists: true } } },
);
/** The moderators' reported list, most reported first. */
tenantIndex(listingSchema, { tenantId: 1, 'stats.reports': -1, _id: 1 });
tenantIndex(
  listingSchema,
  { tenantId: 1, 'source.type': 1, 'source.id': 1 },
  { unique: true, partialFilterExpression: { 'source.id': { $exists: true } } },
);

export default listingSchema;
