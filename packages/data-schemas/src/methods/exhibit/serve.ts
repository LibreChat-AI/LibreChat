import { Types } from 'mongoose';
import type { ArtifactStorage, ArtifactKind } from '~/types/exhibit';
import type { ExhibitReadMethods } from './read';

/** What a request without a session may read: one version, in the tenant it was issued for. */
export interface ServedArtifactKey {
  artifactId: string;
  version: number;
  tenantId?: string;
}

export interface ServedArtifactFile {
  path: string;
  sha256: string;
  contentId: string;
}

export interface ServedArtifact {
  /** The database id that grants refer to. */
  id: string;
  kind: ArtifactKind;
  entry: string;
  files: ServedArtifactFile[];
}

/** Small content itself, or where large content is stored. */
export type ServedArtifactContent = { content: string } | { storage: ArtifactStorage };

export interface ExhibitServeMethods {
  /**
   * A published version of an artifact that still exists. The tenant is compared here as well:
   * a read outside any tenant finds the artifacts of all of them.
   */
  getServedArtifact: (key: ServedArtifactKey) => Promise<ServedArtifact | null>;
  /** Content of a file that `getServedArtifact` returned. */
  getServedContent: (
    artifactId: string,
    file: ServedArtifactFile,
  ) => Promise<ServedArtifactContent | null>;
}

export function createExhibitServeMethods(
  reads: Pick<ExhibitReadMethods, 'getArtifactSnapshot' | 'getArtifactBlob'>,
): ExhibitServeMethods {
  async function getServedArtifact(key: ServedArtifactKey): Promise<ServedArtifact | null> {
    const found = await reads.getArtifactSnapshot(key.artifactId, key.version);
    if (!found || (found.artifact.tenantId ?? undefined) !== key.tenantId) {
      return null;
    }
    const { artifact, version } = found;
    return {
      id: artifact._id.toString(),
      kind: artifact.kind,
      entry: version.entry,
      files: version.files.map(({ path, sha256, blobId }) => ({
        path,
        sha256,
        contentId: blobId.toString(),
      })),
    };
  }

  async function getServedContent(
    artifactId: string,
    { contentId }: ServedArtifactFile,
  ): Promise<ServedArtifactContent | null> {
    const blob = await reads.getArtifactBlob(artifactId, new Types.ObjectId(contentId));
    if (blob?.storage) {
      return { storage: blob.storage };
    }
    return blob?.content === undefined ? null : { content: blob.content };
  }

  return { getServedArtifact, getServedContent };
}
