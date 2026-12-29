import { ResourceType } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type {
  UpdateArtifactInput,
  LeanArtifactVersion,
  LabelArtifactInput,
  ArtifactAudience,
  IArtifactVersion,
  ArtifactLimits,
  ArtifactResult,
  LeanArtifact,
  IArtifact,
} from '~/types/exhibit';
import type { ExhibitCollectMethods, ExhibitDeps } from './collect';
import type { ExhibitPublishMethods } from './publish';
import type { ExhibitConsentMethods } from './consent';
import type { ExhibitRecordMethods } from './records';
import type { ExhibitMarkupMethods } from './markup';
import type { ExhibitReportMethods } from './report';
import type { ExhibitServeMethods } from './serve';
import type { ExhibitNoteMethods } from './note';
import type { ExhibitLinkMethods } from './link';
import type { ExhibitReadMethods } from './read';
import { countLabelled, createExhibitReadMethods, visibleArtifact } from './read';
import { parseDescription, parseLabel, parseTitle } from './manifest';
import { createExhibitPublishMethods } from './publish';
import { createExhibitCollectMethods } from './collect';
import { createExhibitConsentMethods } from './consent';
import { createExhibitRecordMethods } from './records';
import { createExhibitMarkupMethods } from './markup';
import { createExhibitReportMethods } from './report';
import { audienceOf, isOnlyKeeper } from './audience';
import { createExhibitServeMethods } from './serve';
import { createExhibitNoteMethods } from './note';
import { createExhibitLinkMethods } from './link';

export interface ExhibitMethods
  extends ExhibitReadMethods,
    ExhibitPublishMethods,
    ExhibitCollectMethods,
    ExhibitServeMethods,
    ExhibitReportMethods,
    ExhibitConsentMethods,
    ExhibitMarkupMethods,
    ExhibitNoteMethods,
    ExhibitRecordMethods,
    ExhibitLinkMethods {
  /** How widely an artifact is shared. Takes the database id, which its grants are stored under. */
  getArtifactAudience: (id: string) => Promise<ArtifactAudience>;
  /**
   * Whether only this person decides what an MCP server does that a user has made. Takes the
   * database id. A server from the marketplace has nobody who can change it, so it is no one's.
   */
  isOnlyMCPServerKeeper: (serverId: string, userId: string) => Promise<boolean>;
  updateArtifact: (input: UpdateArtifactInput) => Promise<ArtifactResult<LeanArtifact>>;
  /** Repeating a call changes nothing, so this needs no expected revision. */
  setArtifactArchived: (artifactId: string, archived: boolean) => Promise<LeanArtifact | null>;
  labelArtifactVersion: (
    input: LabelArtifactInput,
    limits: Pick<ArtifactLimits, 'labelled'>,
  ) => Promise<ArtifactResult<LeanArtifactVersion>>;
}

export function createExhibitMethods(
  mongoose: typeof import('mongoose'),
  deps: ExhibitDeps,
): ExhibitMethods {
  const reads = createExhibitReadMethods(mongoose);

  async function getArtifactAudience(id: string): Promise<ArtifactAudience> {
    return audienceOf(await deps.findEntriesByResource(ResourceType.ARTIFACT, id));
  }

  async function isOnlyMCPServerKeeper(serverId: string, userId: string): Promise<boolean> {
    return isOnlyKeeper(await deps.findEntriesByResource(ResourceType.MCPSERVER, serverId), userId);
  }

  async function updateArtifact(input: UpdateArtifactInput): Promise<ArtifactResult<LeanArtifact>> {
    const { artifactId, expectedRevision } = input;
    const title = input.title === undefined ? undefined : parseTitle(input.title);
    if (title && !title.ok) {
      return title;
    }
    const description =
      input.description === undefined ? undefined : parseDescription(input.description);
    if (description && !description.ok) {
      return description;
    }

    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const updated = await Artifact.findOneAndUpdate(
      { ...visibleArtifact, artifactId, revision: expectedRevision },
      {
        $set: {
          ...(title && { title: title.value }),
          ...(description?.value && { description: description.value }),
        },
        ...(description?.value === '' && { $unset: { description: 1 } }),
        $inc: { revision: 1 },
      },
      { returnDocument: 'after' },
    ).lean<LeanArtifact>();
    if (updated) {
      return { ok: true, value: updated };
    }
    const current = await reads.getArtifact(artifactId);
    return {
      ok: false,
      error: current ? { code: 'revision_conflict', current } : { code: 'not_found' },
    };
  }

  async function setArtifactArchived(
    artifactId: string,
    archived: boolean,
  ): Promise<LeanArtifact | null> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const changed = await Artifact.findOneAndUpdate(
      { ...visibleArtifact, artifactId, archivedAt: { $exists: !archived } },
      archived ? { $set: { archivedAt: new Date() } } : { $unset: { archivedAt: 1 } },
      { returnDocument: 'after' },
    ).lean<LeanArtifact>();
    return changed ?? reads.getArtifact(artifactId);
  }

  async function labelArtifactVersion(
    input: LabelArtifactInput,
    limits: Pick<ArtifactLimits, 'labelled'>,
  ): Promise<ArtifactResult<LeanArtifactVersion>> {
    const { artifactId, number } = input;
    const label = input.label === null ? null : parseLabel(input.label);
    if (label && !label.ok) {
      return label;
    }
    const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    const snapshot = await reads.getArtifactSnapshot(artifactId, number);
    if (!snapshot) {
      return { ok: false, error: { code: 'version_not_found' } };
    }
    const addsLabel = label !== null && snapshot.version.label === undefined;
    if (addsLabel && (await countLabelled(mongoose, snapshot.artifact)) >= limits.labelled) {
      return { ok: false, error: { code: 'too_many_labels' } };
    }
    const updated = await ArtifactVersion.findOneAndUpdate(
      { artifactId, number },
      label ? { $set: { label: label.value } } : { $unset: { label: 1 } },
      { returnDocument: 'after' },
    ).lean<LeanArtifactVersion>();
    return updated
      ? { ok: true, value: updated }
      : { ok: false, error: { code: 'version_not_found' } };
  }

  return {
    ...reads,
    ...createExhibitPublishMethods(mongoose, reads),
    ...createExhibitCollectMethods(mongoose, deps),
    ...createExhibitServeMethods(reads),
    ...createExhibitReportMethods(mongoose),
    ...createExhibitConsentMethods(mongoose),
    ...createExhibitMarkupMethods(mongoose),
    ...createExhibitNoteMethods(mongoose),
    ...createExhibitRecordMethods(mongoose),
    ...createExhibitLinkMethods(mongoose, reads),
    updateArtifact,
    getArtifactAudience,
    isOnlyMCPServerKeeper,
    setArtifactArchived,
    labelArtifactVersion,
  };
}
