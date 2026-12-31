import { PermissionBits } from 'librechat-data-provider';
import type {
  ArtifactVersionSummary,
  LeanArtifactVersion,
  ArtifactSnapshot,
  LeanArtifact,
} from '@librechat/data-schemas';
import type {
  TArtifactVersionSummary,
  TArtifactVersion,
  TArtifactDetail,
  TArtifact,
} from 'librechat-data-provider';
import { readEmbeds } from './embed/declare';
import { readCalls } from './live/declare';

export function toArtifact(artifact: LeanArtifact, permissions: number): TArtifact {
  const { artifactId, title, description, kind, currentVersion, revision, archivedAt } = artifact;
  return {
    _id: artifact._id.toString(),
    artifactId,
    title,
    ...(description && { description }),
    kind,
    author: artifact.author.toString(),
    currentVersion,
    /** Says something about the content, which who only manages artifacts is not told. */
    ...(artifact.records && (permissions & PermissionBits.VIEW) !== 0 && { records: true }),
    ...(artifact.isLive && (permissions & PermissionBits.VIEW) !== 0 && { isLive: true }),
    ...(artifact.notedAt && (permissions & PermissionBits.VIEW) !== 0 && { isNoted: true }),
    ...(artifact.hidesNames && (permissions & PermissionBits.VIEW) !== 0 && { hidesNames: true }),
    revision,
    permissions,
    ...(archivedAt && { archivedAt: archivedAt.toISOString() }),
    createdAt: artifact.createdAt.toISOString(),
    updatedAt: artifact.updatedAt.toISOString(),
  };
}

export function toVersionSummary(version: ArtifactVersionSummary): TArtifactVersionSummary {
  const { number, entry, fileCount, totalSize, label } = version;
  return {
    number,
    entry,
    fileCount,
    totalSize,
    ...(label && { label }),
    createdBy: { user: version.createdBy.user.toString() },
    createdAt: version.createdAt.toISOString(),
  };
}

export function toVersion(version: LeanArtifactVersion): TArtifactVersion {
  return {
    ...toVersionSummary(version),
    files: version.files
      .filter(({ built }) => !built)
      .map(({ path, size, sha256 }) => ({ path, size, sha256 })),
    ...(version.live && { live: readCalls(version.live.calls) }),
    ...(version.embeds && { embeds: readEmbeds(version.embeds) }),
  };
}

export const toDetail = (
  { artifact, version }: ArtifactSnapshot,
  permissions: number,
): TArtifactDetail => ({
  artifact: toArtifact(artifact, permissions),
  version: toVersion(version),
});
