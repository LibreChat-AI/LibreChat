import { Model } from 'mongoose';
import type { IListingDocument, IListingVersionDocument } from '~/types/marketplace';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import listingVersionSchema from '~/schema/listingVersion';
import listingSchema from '~/schema/listing';

export function createListingModel(mongoose: typeof import('mongoose')): Model<IListingDocument> {
  applyTenantIsolation(listingSchema);
  return mongoose.models.Listing || mongoose.model<IListingDocument>('Listing', listingSchema);
}

export function createListingVersionModel(
  mongoose: typeof import('mongoose'),
): Model<IListingVersionDocument> {
  applyTenantIsolation(listingVersionSchema);
  return (
    mongoose.models.ListingVersion ||
    mongoose.model<IListingVersionDocument>('ListingVersion', listingVersionSchema)
  );
}
