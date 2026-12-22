import { Schema } from 'mongoose';
import type { IListingReportDocument } from '~/types/marketplace';
import { tenantIndex } from '~/utils/tenantIndex';

/** One report per user per listing; a second report from the same user updates the first. */
const listingReportSchema: Schema<IListingReportDocument> = new Schema<IListingReportDocument>(
  {
    listingId: { type: Schema.Types.ObjectId, ref: 'Listing', required: true },
    versionId: { type: Schema.Types.ObjectId, ref: 'ListingVersion' },
    reporterId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    reason: { type: String, required: true, maxlength: 64 },
    note: { type: String, maxlength: 2000 },
    state: { type: String, enum: ['open', 'resolved'], default: 'open', required: true },
    tenantId: { type: String, index: true },
  },
  { timestamps: true },
);

tenantIndex(listingReportSchema, { tenantId: 1, listingId: 1, reporterId: 1 }, { unique: true });
tenantIndex(listingReportSchema, { tenantId: 1, state: 1, createdAt: 1 });
/** One listing's open reports, newest first, for the moderators' reported list. */
tenantIndex(listingReportSchema, { tenantId: 1, listingId: 1, state: 1, updatedAt: -1, _id: -1 });
/** Account erasure looks up and removes one user's reports; leading with `reporterId` serves both scoped and single-tenant queries. */
listingReportSchema.index({ reporterId: 1, tenantId: 1, listingId: 1 });

export default listingReportSchema;
