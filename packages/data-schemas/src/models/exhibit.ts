import type { Model } from 'mongoose';
import type {
  IArtifact,
  IArtifactBlob,
  IArtifactLink,
  IArtifactMarkup,
  IArtifactNote,
  IArtifactReport,
  IArtifactConsent,
  IArtifactVersion,
} from '~/types/exhibit';
import {
  artifactSchema,
  artifactBlobSchema,
  artifactLinkSchema,
  artifactMarkupSchema,
  artifactNoteSchema,
  artifactReportSchema,
  artifactConsentSchema,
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

export function createArtifactConsentModel(
  mongoose: typeof import('mongoose'),
): Model<IArtifactConsent> {
  applyTenantIsolation(artifactConsentSchema);
  return (
    mongoose.models.ArtifactConsent ||
    mongoose.model<IArtifactConsent>('ArtifactConsent', artifactConsentSchema)
  );
}

export function createArtifactMarkupModel(
  mongoose: typeof import('mongoose'),
): Model<IArtifactMarkup> {
  applyTenantIsolation(artifactMarkupSchema);
  return (
    mongoose.models.ArtifactMarkup ||
    mongoose.model<IArtifactMarkup>('ArtifactMarkup', artifactMarkupSchema)
  );
}

export function createArtifactNoteModel(mongoose: typeof import('mongoose')): Model<IArtifactNote> {
  applyTenantIsolation(artifactNoteSchema);
  return (
    mongoose.models.ArtifactNote ||
    mongoose.model<IArtifactNote>('ArtifactNote', artifactNoteSchema)
  );
}

export function createArtifactBlobModel(mongoose: typeof import('mongoose')): Model<IArtifactBlob> {
  applyTenantIsolation(artifactBlobSchema);
  return (
    mongoose.models.ArtifactBlob ||
    mongoose.model<IArtifactBlob>('ArtifactBlob', artifactBlobSchema)
  );
}

export function createArtifactLinkModel(mongoose: typeof import('mongoose')): Model<IArtifactLink> {
  applyTenantIsolation(artifactLinkSchema);
  return (
    mongoose.models.ArtifactLink ||
    mongoose.model<IArtifactLink>('ArtifactLink', artifactLinkSchema)
  );
}
