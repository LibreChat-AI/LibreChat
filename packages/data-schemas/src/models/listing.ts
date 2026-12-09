import { Model } from 'mongoose';
import type {
  IListingDocument,
  IListingBlobDocument,
  IListingVersionDocument,
} from '~/types/marketplace';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import listingVersionSchema from '~/schema/listingVersion';
import listingBlobSchema from '~/schema/listingBlob';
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

export function createListingBlobModel(
  mongoose: typeof import('mongoose'),
): Model<IListingBlobDocument> {
  applyTenantIsolation(listingBlobSchema);
  return (
    mongoose.models.ListingBlob ||
    mongoose.model<IListingBlobDocument>('ListingBlob', listingBlobSchema)
  );
}
