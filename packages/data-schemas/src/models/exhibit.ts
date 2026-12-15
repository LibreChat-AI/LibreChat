import type { Model } from 'mongoose';
import type { IArtifact, IArtifactBlob, IArtifactVersion } from '~/types/exhibit';
import { artifactBlobSchema, artifactSchema, artifactVersionSchema } from '~/schema/exhibit';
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

export function createArtifactBlobModel(mongoose: typeof import('mongoose')): Model<IArtifactBlob> {
  applyTenantIsolation(artifactBlobSchema);
  return (
    mongoose.models.ArtifactBlob ||
    mongoose.model<IArtifactBlob>('ArtifactBlob', artifactBlobSchema)
  );
}
