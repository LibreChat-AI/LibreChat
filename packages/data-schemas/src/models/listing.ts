import { Model } from 'mongoose';
import type {
  IInstallDocument,
  IListingDocument,
  IListingJobDocument,
  IListingBlobDocument,
  IListingReportDocument,
  IListingVersionDocument,
} from '~/types/marketplace';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import listingVersionSchema from '~/schema/listingVersion';
import listingReportSchema from '~/schema/listingReport';
import listingBlobSchema from '~/schema/listingBlob';
import listingJobSchema from '~/schema/listingJob';
import listingSchema from '~/schema/listing';
import installSchema from '~/schema/install';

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

export function createListingReportModel(
  mongoose: typeof import('mongoose'),
): Model<IListingReportDocument> {
  applyTenantIsolation(listingReportSchema);
  return (
    mongoose.models.ListingReport ||
    mongoose.model<IListingReportDocument>('ListingReport', listingReportSchema)
  );
}

export function createListingJobModel(
  mongoose: typeof import('mongoose'),
): Model<IListingJobDocument> {
  applyTenantIsolation(listingJobSchema);
  return (
    mongoose.models.ListingJob ||
    mongoose.model<IListingJobDocument>('ListingJob', listingJobSchema)
  );
}

export function createInstallModel(mongoose: typeof import('mongoose')): Model<IInstallDocument> {
  applyTenantIsolation(installSchema);
  return mongoose.models.Install || mongoose.model<IInstallDocument>('Install', installSchema);
}
