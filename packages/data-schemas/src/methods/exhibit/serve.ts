import { Types } from 'mongoose';
import type { ArtifactStorage, ArtifactEmbed, ArtifactKind, ArtifactLive } from '~/types/exhibit';
import type { ExhibitReadMethods } from './read';
import { ARTIFACT_BUNDLE_ENTRY } from '~/schema/exhibit';

/** What a request without a session may read: one version, in the tenant it was issued for. */
export interface ServedArtifactKey {
  artifactId: string;
  /** Left out for the live version, whichever that is. */
  version?: number;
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
  version: number;
  title: string;
  kind: ArtifactKind;
  entry: string;
  files: ServedArtifactFile[];
  /** Set for a live version, whose page gets a stricter policy. */
  live?: ArtifactLive;
  embeds?: ArtifactEmbed[];
}

/** Small content itself, or where large content is stored. */
export type ServedArtifactContent = { content: string } | { storage: ArtifactStorage };

export interface ExhibitServeMethods {
  /**
   * A published version of an artifact that still exists. The tenant is compared here as well:
   * a read outside any tenant finds the artifacts of all of them. Of a kind that is built it has
   * the built files only: the sources are for people who may open the artifact in LibreChat.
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
    const isBuilt = artifact.kind === 'react';
    return {
      id: artifact._id.toString(),
      version: version.number,
      title: artifact.title,
      kind: artifact.kind,
      entry: isBuilt ? ARTIFACT_BUNDLE_ENTRY : version.entry,
      files: version.files
        .filter(({ built = false }) => built === isBuilt)
        .map(({ path, sha256, blobId }) => ({ path, sha256, contentId: blobId.toString() })),
      ...(version.live && { live: version.live }),
      ...(version.embeds && { embeds: version.embeds }),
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
