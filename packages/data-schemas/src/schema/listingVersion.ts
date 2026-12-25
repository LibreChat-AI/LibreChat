import { Schema } from 'mongoose';
import { LISTING_AUDIENCES, LISTING_KINDS, LISTING_REVIEW_STATES } from 'librechat-data-provider';
import type { IListingVersionDocument } from '~/types/marketplace';
import { tenantIndex } from '~/utils/tenantIndex';

/** One immutable cut of a listing. Only the review fields change, and only while `pending`. */
const listingVersionSchema: Schema<IListingVersionDocument> = new Schema<IListingVersionDocument>(
  {
    listingId: { type: Schema.Types.ObjectId, ref: 'Listing', required: true },
    version: { type: Number, required: true, min: 1 },
    kind: { type: String, enum: LISTING_KINDS, required: true },
    submittedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    card: {
      type: new Schema(
        {
          name: { type: String, required: true, maxlength: 128 },
          summary: { type: String, default: '', maxlength: 512 },
          iconFileId: { type: String },
          category: { type: String, default: '', maxlength: 64 },
          tags: { type: [String], default: [] },
        },
        { _id: false },
      ),
      required: true,
    },
    payload: { type: Schema.Types.Mixed, required: true },
    files: {
      type: [
        new Schema(
          {
            path: { type: String, required: true },
            size: { type: Number, required: true, min: 0 },
            sha256: { type: String, required: true },
            storageKey: { type: String, required: true },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    payloadHash: { type: String, required: true },
    contentDigest: { type: String },
    requires: {
      type: [
        new Schema(
          {
            listingId: { type: Schema.Types.ObjectId, ref: 'Listing', required: true },
            minVersion: { type: Number, required: true, min: 1 },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    capabilities: { type: [String], default: [] },
    approvedTools: { type: [String], default: undefined },
    changelog: { type: String, maxlength: 4000 },
    audience: { type: String, enum: LISTING_AUDIENCES },
    audienceSeq: { type: Number },
    audienceRev: { type: Number },
    review: {
      state: { type: String, enum: LISTING_REVIEW_STATES, default: 'pending', required: true },
      reviewerId: { type: Schema.Types.ObjectId, ref: 'User' },
      at: { type: Date },
      notes: { type: String, maxlength: 4000 },
      selfApproved: { type: Boolean, default: false },
      landing: { type: Boolean },
    },
    scan: {
      blocked: { type: Boolean, default: false },
      warnings: {
        type: [
          new Schema(
            { path: { type: String, required: true }, rule: { type: String, required: true } },
            { _id: false },
          ),
        ],
        default: [],
      },
      acknowledgedAt: { type: Date },
      scannerVersion: { type: Number, default: 1 },
    },
    tenantId: { type: String, index: true },
  },
  { timestamps: true },
);

tenantIndex(listingVersionSchema, { tenantId: 1, listingId: 1, version: 1 }, { unique: true });
/** The moderation queue, oldest first; `_id` breaks ties so the page sort is served by the index. */
tenantIndex(listingVersionSchema, { tenantId: 1, 'review.state': 1, createdAt: 1, _id: 1 });
/** Which versions still point at a blob, so a discarded version removes only the unshared ones. */
tenantIndex(listingVersionSchema, { tenantId: 1, 'files.sha256': 1 });
/** The daily version cap: one user's submissions since a time. */
tenantIndex(listingVersionSchema, { tenantId: 1, submittedBy: 1, createdAt: 1 });
/** Finds the versions of a payload by hash, for the first-publish provenance check. */
tenantIndex(listingVersionSchema, { tenantId: 1, payloadHash: 1 });
/** One pending version per submitter and content: a repeated submission reuses it instead of queueing another. */
tenantIndex(
  listingVersionSchema,
  { tenantId: 1, listingId: 1, submittedBy: 1, contentDigest: 1 },
  {
    unique: true,
    partialFilterExpression: { 'review.state': 'pending', contentDigest: { $exists: true } },
  },
);
/** Approvals interrupted between the version and listing writes, so the queue can offer them again. */
tenantIndex(
  listingVersionSchema,
  { tenantId: 1, 'review.landing': 1, createdAt: 1, _id: 1 },
  { partialFilterExpression: { 'review.landing': true } },
);

export default listingVersionSchema;
