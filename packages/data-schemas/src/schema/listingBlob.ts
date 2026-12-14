import { Schema } from 'mongoose';
import type { IListingBlobDocument } from '~/types/marketplace';
import { tenantIndex } from '~/utils/tenantIndex';

/**
 * The text of a skill file snapshotted into a listing version. Content addressed and immutable:
 * a version points at `sha256`, never at the author's live file, so editing or deleting the
 * source cannot change what was reviewed.
 */
const listingBlobSchema: Schema<IListingBlobDocument> = new Schema<IListingBlobDocument>(
  {
    sha256: { type: String, required: true },
    bytes: { type: Number, required: true, min: 0 },
    /** May be empty: an empty bundled file is still a file. */
    content: { type: String, default: '' },
    tenantId: { type: String, index: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

tenantIndex(listingBlobSchema, { tenantId: 1, sha256: 1 }, { unique: true });

export default listingBlobSchema;
