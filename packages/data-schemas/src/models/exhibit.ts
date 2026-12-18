import type { Model } from 'mongoose';
import type { IArtifact, IArtifactBlob, IArtifactReport, IArtifactVersion } from '~/types/exhibit';
import {
  artifactSchema,
  artifactBlobSchema,
  artifactReportSchema,
  artifactVersionSchema,
} from '~/schema/exhibit';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';

export function createArtifactModel(mongoose: typeof import('mongoose')): Model<IArtifact> {
  applyTenantIsolation(artifactSchema);
  return mongoose.models.Artifact || mongoose.model<IArtifact>('Artifact', artifactSchema);
}

export function createArtifactVersionModel(
  mongoose: typeof import('mongoose'),
): Model<IArtifactVersion> {
  applyTenantIsolation(artifactVersionSchema);
  return (
    mongoose.models.ArtifactVersion ||
    mongoose.model<IArtifactVersion>('ArtifactVersion', artifactVersionSchema)
  );
}

export function createArtifactReportModel(
  mongoose: typeof import('mongoose'),
): Model<IArtifactReport> {
  applyTenantIsolation(artifactReportSchema);
  return (
    mongoose.models.ArtifactReport ||
    mongoose.model<IArtifactReport>('ArtifactReport', artifactReportSchema)
  );
}

export function createArtifactBlobModel(mongoose: typeof import('mongoose')): Model<IArtifactBlob> {
  applyTenantIsolation(artifactBlobSchema);
  return (
    mongoose.models.ArtifactBlob ||
    mongoose.model<IArtifactBlob>('ArtifactBlob', artifactBlobSchema)
  );
}
