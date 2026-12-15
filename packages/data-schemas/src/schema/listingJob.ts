import { Schema } from 'mongoose';
import type { IListingJobDocument } from '~/types/marketplace';
import { tenantIndex } from '~/utils/tenantIndex';

/**
 * Durable work for one listing, claimed by lease: a takedown, resumed from its step cursors, or
 * the activation of an approved MCP config whose commit failed.
 */
const listingJobSchema: Schema<IListingJobDocument> = new Schema<IListingJobDocument>(
  {
    listingId: { type: Schema.Types.ObjectId, ref: 'Listing', required: true },
    type: { type: String, enum: ['takedown', 'materialize'], required: true },
    state: {
      type: String,
      enum: ['pending', 'running', 'done', 'failed'],
      default: 'pending',
      required: true,
    },
    disableCopies: { type: Boolean, default: false },
    /** The moderator's reason, so the runner can hide the listing itself if the request did not. */
    reason: { type: String, maxlength: 4000 },
    /** Set when a takedown arrives while the job runs; the worker starts over when it finishes. */
    rerun: { type: Boolean },
    cursors: { type: Schema.Types.Mixed, default: {} },
    steps: { type: [String], default: [] },
    attempts: { type: Number, default: 0, min: 0 },
    nextAttemptAt: { type: Date, required: true },
    leaseUntil: { type: Date },
    leaseOwner: { type: String },
    lastError: { type: String, maxlength: 64 },
    tenantId: { type: String, index: true },
  },
  { timestamps: true, minimize: false },
);

tenantIndex(listingJobSchema, { tenantId: 1, listingId: 1, type: 1 }, { unique: true });
/**
 * The sweep claims due work across tenants as system work, so this index leads with the state
 * rather than the tenant; every other read of a job is by listing and leads with `tenantId`.
 */
listingJobSchema.index({ state: 1, nextAttemptAt: 1 });
/** The moderators' list of takedowns that have not finished, most recent first. */
tenantIndex(listingJobSchema, { tenantId: 1, state: 1, _id: -1 });

export default listingJobSchema;
