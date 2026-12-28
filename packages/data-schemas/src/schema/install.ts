import { Schema } from 'mongoose';
import { INSTALL_STATES, LISTING_KINDS } from 'librechat-data-provider';
import type { IInstallDocument } from '~/types/marketplace';
import { tenantIndex } from '~/utils/tenantIndex';

/** A user's install of a listing; the copy it made is found by `targetId`. */
const installSchema: Schema<IInstallDocument> = new Schema<IInstallDocument>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    listingId: { type: Schema.Types.ObjectId, ref: 'Listing', required: true },
    versionId: { type: Schema.Types.ObjectId, ref: 'ListingVersion', required: true },
    targetType: { type: String, required: true },
    targetId: { type: Schema.Types.ObjectId, required: true },
    state: { type: String, enum: INSTALL_STATES, default: 'pending', required: true },
    error: {
      type: new Schema(
        { code: { type: String, maxlength: 64 }, kind: { type: String, enum: LISTING_KINDS } },
        { _id: false },
      ),
    },
    idempotencyKey: { type: String, required: true, maxlength: 128 },
    attempts: { type: Number, default: 1, min: 0 },
    /** Set before an update writes the copy and cleared with the version move; the repair sweep finishes an update that stopped between. */
    updating: { type: new Schema({ versionId: { type: String, maxlength: 64 } }, { _id: false }) },
    grantVersion: String,
    promptCleanupAt: Date,
    /** On a skill dependency's row: the agent copy ids that need it switched on. */
    activatedBy: { type: [String], default: undefined },
    /** On a parent row: the version id each dependency was shown to the user at, kept for the repair sweep. */
    dependencies: {
      type: [
        new Schema(
          {
            listingId: { type: String, maxlength: 64, required: true },
            versionId: { type: String, maxlength: 64, required: true },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    tenantId: { type: String, index: true },
  },
  { timestamps: true },
);

tenantIndex(installSchema, { tenantId: 1, userId: 1, listingId: 1 }, { unique: true });
/** Takedown and update fan-out walk a listing's installs by `_id`. */
tenantIndex(installSchema, { tenantId: 1, listingId: 1, state: 1 });
tenantIndex(installSchema, { tenantId: 1, listingId: 1, _id: 1 });
/** Deleting a prompt, agent or skill finds the installs of that copy. */
tenantIndex(installSchema, { tenantId: 1, targetType: 1, targetId: 1, state: 1 });
tenantIndex(installSchema, { tenantId: 1, state: 1, updatedAt: 1 });
/**
 * The repair sweep claims stale pending rows across tenants as system work, so it needs a
 * state-first index; `pending` rows are rare and short lived, which keeps this one small.
 */
installSchema.index(
  { state: 1, updatedAt: 1 },
  { partialFilterExpression: { state: { $eq: 'pending' } } },
);

/** The repair sweep also claims rows whose update stopped part way, across tenants. */
installSchema.index(
  { 'updating.versionId': 1, updatedAt: 1 },
  { partialFilterExpression: { 'updating.versionId': { $exists: true } } },
);

installSchema.index({ promptCleanupAt: 1 }, { sparse: true });

export default installSchema;
