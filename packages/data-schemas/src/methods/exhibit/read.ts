import type { Model, QueryFilter, Types } from 'mongoose';
import type {
  LeanArtifactVersion,
  ArtifactSnapshot,
  IArtifactVersion,
  LeanArtifactBlob,
  IArtifactBlob,
  LeanArtifact,
  IArtifact,
} from '~/types/exhibit';

/** Rows a reader may see: the first version is live and deletion has not started. */
export const visibleArtifact: QueryFilter<IArtifact> = {
  currentVersion: { $gt: 0 },
  deletingAt: { $exists: false },
};

/**
 * A version counts as published when it is live or has been live before. The flag
 * is written when the next version is prepared, so the live row may still lack it,
 * and a row with neither property belongs to a writer that lost or crashed.
 */
export function isVersionPublished(
  version: Pick<IArtifactVersion, 'number' | 'published'>,
  artifact: Pick<IArtifact, 'currentVersion'>,
): boolean {
  return version.published || version.number === artifact.currentVersion;
}

export interface ExhibitReadMethods {
  getArtifact: (artifactId: string) => Promise<LeanArtifact | null>;
  /** One published version of an artifact that is already loaded. */
  getArtifactVersion: (
    artifact: Pick<IArtifact, 'artifactId' | 'currentVersion'>,
    number: number,
  ) => Promise<LeanArtifactVersion | null>;
  /** An artifact with its live version, or with version `number`, which costs one round trip less. */
  getArtifactSnapshot: (artifactId: string, number?: number) => Promise<ArtifactSnapshot | null>;
  getArtifactBlob: (artifactId: string, blobId: Types.ObjectId) => Promise<LeanArtifactBlob | null>;
}

export function createExhibitReadMethods(mongoose: typeof import('mongoose')): ExhibitReadMethods {
  async function getArtifact(artifactId: string): Promise<LeanArtifact | null> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    return Artifact.findOne({ ...visibleArtifact, artifactId }).lean<LeanArtifact>();
  }

  async function findVersion(
    artifactId: string,
    number: number,
  ): Promise<LeanArtifactVersion | null> {
    const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    return ArtifactVersion.findOne({ artifactId, number }).lean<LeanArtifactVersion>();
  }

  async function getArtifactVersion(
    artifact: Pick<IArtifact, 'artifactId' | 'currentVersion'>,
    number: number,
  ): Promise<LeanArtifactVersion | null> {
    const version = await findVersion(artifact.artifactId, number);
    return version && isVersionPublished(version, artifact) ? version : null;
  }

  async function getArtifactSnapshot(
    artifactId: string,
    number?: number,
  ): Promise<ArtifactSnapshot | null> {
    if (number === undefined) {
      const artifact = await getArtifact(artifactId);
      const version = artifact && (await findVersion(artifactId, artifact.currentVersion));
      return artifact && version ? { artifact, version } : null;
    }
    const [artifact, version] = await Promise.all([
      getArtifact(artifactId),
      findVersion(artifactId, number),
    ]);
    return artifact && version && isVersionPublished(version, artifact)
      ? { artifact, version }
      : null;
  }

  async function getArtifactBlob(
    artifactId: string,
    blobId: Types.ObjectId,
  ): Promise<LeanArtifactBlob | null> {
    const ArtifactBlob: Model<IArtifactBlob> = mongoose.models.ArtifactBlob;
    return ArtifactBlob.findOne({ _id: blobId, artifactId }).lean<LeanArtifactBlob>();
  }

  return {
    getArtifact,
    getArtifactBlob,
    getArtifactVersion,
    getArtifactSnapshot,
  };
}
