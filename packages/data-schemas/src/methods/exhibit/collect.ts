import { nanoid } from 'nanoid';
import { ResourceType } from 'librechat-data-provider';
import type { Model, QueryFilter, Types } from 'mongoose';
import type {
  LeanArtifactBlob,
  IArtifactVersion,
  IArtifactReport,
  IArtifactConsent,
  IArtifactMarkup,
  IArtifactNote,
  IArtifactBlob,
  IArtifactLink,
  LeanArtifact,
  IArtifact,
} from '~/types/exhibit';
import type { AclEntryMethods } from '~/methods/aclEntry';
import type { IAclEntry } from '~/types';
import { isValidObjectIdString } from '~/utils/objectId';
import { asTombstone } from './read';

/**
 * How long one collector may take to decide about a blob before another may start over.
 * Fixed because the decision is three small queries, whatever the installation: less time
 * would let collectors keep interrupting each other, and more only delays a crashed one.
 */
export const BLOB_CLAIM_MS: number = 2 * 60 * 1000;
/**
 * Wait before retrying an object the storage provider refused to delete. Fixed because
 * nothing waits for it: the content is already unreachable, and the retry only frees space.
 */
export const BLOB_RETRY_MS: number = 60 * 60 * 1000;
/** Longer than any writer runs, so a publish in progress when deletion started has ended. */
export const PURGE_DELAY_MS: number = 35 * 60 * 1000;

export type ExhibitDeps = Pick<
  AclEntryMethods,
  'deleteAclEntries' | 'findEntriesByResource' | 'getSoleOwnedResourceIds'
>;

type PurgedArtifact = Pick<LeanArtifact, '_id' | 'artifactId' | 'tenantId'>;

export interface ExhibitCollectMethods {
  /**
   * Content to examine now. An object stored in a region can only be deleted by a server of
   * that region, so content of regions other than `region` is left out.
   */
  listDueArtifactBlobs: (limit: number, region?: string) => Promise<LeanArtifactBlob[]>;
  /**
   * Decides about one due blob. Returns it only if nothing refers to it any more; the
   * caller then deletes the stored object, if any, and calls `removeArtifactBlob`.
   */
  condemnArtifactBlob: (blob: LeanArtifactBlob) => Promise<LeanArtifactBlob | null>;
  removeArtifactBlob: (blob: LeanArtifactBlob) => Promise<void>;
  /** Puts a blob whose object could not be deleted at the back of the queue. */
  deferArtifactBlob: (blob: LeanArtifactBlob) => Promise<void>;
  /**
   * Deletes the versions, reports, drawings, notes, grants and the public link of a tombstoned artifact and makes
   * its content due.
   * Safe to repeat.
   */
  purgeArtifact: (artifact: LeanArtifact) => Promise<void>;
  listDeletedArtifacts: (limit: number) => Promise<LeanArtifact[]>;
  /** New artifacts whose creation must have ended by now, with or without an owner. */
  listUncheckedArtifacts: (limit: number) => Promise<LeanArtifact[]>;
  /**
   * Deletes the artifact if nobody was ever given access: it cannot be opened, yet counts for
   * the person who created it. Does nothing if a repeat of that creation has started meanwhile.
   */
  checkArtifact: (artifact: LeanArtifact) => Promise<void>;
  /** Purges again and drops the tombstone once no content is left. */
  finishArtifactDeletion: (artifact: LeanArtifact) => Promise<boolean>;
  /**
   * Deletes the artifacts nobody but this user owns, and the ones they created that nobody
   * was ever granted, which is what a creation that died halfway leaves. Returns how many.
   * Also deletes their notes and drawings on and reports about artifacts of others, and the public links they made.
   */
  deleteUserArtifacts: (userId: string) => Promise<number>;
}

export function createExhibitCollectMethods(
  mongoose: typeof import('mongoose'),
  deps: ExhibitDeps,
): ExhibitCollectMethods {
  async function listDueArtifactBlobs(limit: number, region?: string): Promise<LeanArtifactBlob[]> {
    const ArtifactBlob: Model<IArtifactBlob> = mongoose.models.ArtifactBlob;
    return ArtifactBlob.find({
      checkAt: { $lte: new Date() },
      'storage.storageRegion': { $in: region ? [null, region] : [null] },
    })
      .sort({ checkAt: 1 })
      .limit(limit)
      .select('-content')
      .lean<LeanArtifactBlob[]>();
  }

  /**
   * A writer that leased the blob moved `checkAt`, so the first update fails and the blob
   * stays. Once condemned it cannot be leased, so no new reference can appear while the
   * versions are searched. Every later step needs this collector's token. `doomed` is
   * never undone: a collector that stalls after it can only repeat the same deletion.
   */
  async function condemnArtifactBlob(blob: LeanArtifactBlob): Promise<LeanArtifactBlob | null> {
    const ArtifactBlob: Model<IArtifactBlob> = mongoose.models.ArtifactBlob;
    const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    const { _id, checkAt, state } = blob;
    const claim = nanoid();
    const claimedUntil = new Date(Date.now() + BLOB_CLAIM_MS);
    const prior = state === 'pending' || state === 'ready' ? state : blob.prior;
    const claimed = await ArtifactBlob.findOneAndUpdate(
      { _id, checkAt, state },
      {
        $set: {
          claim,
          checkAt: claimedUntil,
          ...(state !== 'doomed' && { state: 'condemned', prior }),
        },
      },
      { returnDocument: 'after', projection: { content: 0 } },
    ).lean<LeanArtifactBlob>();
    if (!claimed || claimed.state === 'doomed') {
      return claimed;
    }

    const held = { _id, claim, state: 'condemned' as const };
    if (await ArtifactVersion.exists({ 'files.blobId': _id })) {
      const release = { $set: { state: prior }, $unset: { claim: 1, prior: 1 } };
      const released = await ArtifactBlob.updateOne(
        { ...held, checkAt: claimedUntil },
        { ...release, $unset: { ...release.$unset, checkAt: 1 } },
      );
      /** A version was dropped meanwhile and asked for another look: keep that date. */
      if (released.matchedCount === 0) {
        await ArtifactBlob.updateOne(held, release);
      }
      return null;
    }
    return ArtifactBlob.findOneAndUpdate(
      held,
      { $set: { state: 'doomed' } },
      { returnDocument: 'after', projection: { content: 0 } },
    ).lean<LeanArtifactBlob>();
  }

  async function removeArtifactBlob({ _id }: LeanArtifactBlob): Promise<void> {
    const ArtifactBlob: Model<IArtifactBlob> = mongoose.models.ArtifactBlob;
    await ArtifactBlob.deleteOne({ _id, state: 'doomed' });
  }

  async function deferArtifactBlob({ _id }: LeanArtifactBlob): Promise<void> {
    const ArtifactBlob: Model<IArtifactBlob> = mongoose.models.ArtifactBlob;
    await ArtifactBlob.updateOne(
      { _id, state: 'doomed' },
      { $set: { checkAt: new Date(Date.now() + BLOB_RETRY_MS) } },
    );
  }

  /** Names the tenant, because the sweep runs outside of any and an id is unique in its own only. */
  async function purgeCompanions(artifacts: PurgedArtifact[]): Promise<void> {
    const tenants = new Map<string | null, string[]>();
    for (const { artifactId, tenantId = null } of artifacts) {
      tenants.set(tenantId, [...(tenants.get(tenantId) ?? []), artifactId]);
    }
    const ArtifactReport: Model<IArtifactReport> = mongoose.models.ArtifactReport;
    const ArtifactLink: Model<IArtifactLink> = mongoose.models.ArtifactLink;
    const ArtifactConsent: Model<IArtifactConsent> = mongoose.models.ArtifactConsent;
    const ArtifactMarkup: Model<IArtifactMarkup> = mongoose.models.ArtifactMarkup;
    const ArtifactNote: Model<IArtifactNote> = mongoose.models.ArtifactNote;
    for (const [tenantId, ids] of tenants) {
      const filter = { artifactId: { $in: ids }, tenantId };
      await Promise.all([
        ArtifactLink.deleteMany(filter),
        ArtifactReport.deleteMany(filter),
        ArtifactConsent.deleteMany(filter),
        ArtifactMarkup.deleteMany(filter),
        ArtifactNote.deleteMany(filter),
      ]);
    }
  }

  async function purge(artifacts: PurgedArtifact[]): Promise<void> {
    const artifactId = { $in: artifacts.map((artifact) => artifact.artifactId) };
    const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    const ArtifactBlob: Model<IArtifactBlob> = mongoose.models.ArtifactBlob;
    await ArtifactVersion.deleteMany({ artifactId });
    await purgeCompanions(artifacts);
    /** A pending blob keeps its lease: its upload may still be running and would outlive the row. */
    await ArtifactBlob.updateMany(
      { artifactId, state: { $in: ['ready', 'condemned'] } },
      { $set: { checkAt: new Date() } },
    );
    await deps.deleteAclEntries({
      resourceType: ResourceType.ARTIFACT,
      resourceId: { $in: artifacts.map(({ _id }) => _id) },
    });
  }

  async function purgeArtifact(artifact: LeanArtifact): Promise<void> {
    if (!artifact.deletingAt) {
      throw new Error('[exhibit] Only a tombstoned artifact can be purged');
    }
    await purge([artifact]);
  }

  async function listUncheckedArtifacts(limit: number): Promise<LeanArtifact[]> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    return Artifact.find({ checkAt: { $lte: new Date() } })
      .sort({ checkAt: 1 })
      .limit(limit)
      .lean<LeanArtifact[]>();
  }

  /** A repeated creation moves `checkAt` before it grants, so one of the two always loses. */
  async function checkArtifact({ _id, checkAt }: LeanArtifact): Promise<void> {
    if (!checkAt) {
      throw new Error('[exhibit] Only an artifact that is due for a check can be checked');
    }
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const AclEntry: Model<IAclEntry> = mongoose.models.AclEntry;
    const granted = await AclEntry.exists({ resourceType: ResourceType.ARTIFACT, resourceId: _id });
    await Artifact.updateOne(
      { _id, checkAt },
      granted ? { $unset: { checkAt: 1 } } : asTombstone(),
      { timestamps: false },
    );
  }

  async function listDeletedArtifacts(limit: number): Promise<LeanArtifact[]> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    return Artifact.find({ deletingAt: { $lte: new Date(Date.now() - PURGE_DELAY_MS) } })
      .sort({ deletingAt: 1 })
      .limit(limit)
      .lean<LeanArtifact[]>();
  }

  async function finishArtifactDeletion(artifact: LeanArtifact): Promise<boolean> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const ArtifactBlob: Model<IArtifactBlob> = mongoose.models.ArtifactBlob;
    await purgeArtifact(artifact);
    const { _id, artifactId, deletingAt } = artifact;
    if (await ArtifactBlob.exists({ artifactId })) {
      /** Sends it to the back of the queue, so one that cannot finish holds up nothing else. */
      await Artifact.updateOne({ _id, deletingAt }, { $set: { deletingAt: new Date() } });
      return false;
    }
    await Artifact.deleteOne({ _id, deletingAt });
    return true;
  }

  /** Artifacts this user created that have no grant at all, not even one to someone else. */
  async function findUngranted(author: Types.ObjectId): Promise<Types.ObjectId[]> {
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const AclEntry: Model<IAclEntry> = mongoose.models.AclEntry;
    const authored = await Artifact.find({ author })
      .select('_id')
      .lean<Pick<LeanArtifact, '_id'>[]>();
    if (authored.length === 0) {
      return [];
    }
    const ids = authored.map(({ _id }) => _id);
    const granted = await AclEntry.distinct('resourceId', {
      resourceType: ResourceType.ARTIFACT,
      resourceId: { $in: ids },
    });
    const known = new Set(granted.map(String));
    return ids.filter((id) => !known.has(id.toString()));
  }

  async function deleteUserArtifacts(userId: string): Promise<number> {
    if (!isValidObjectIdString(userId)) {
      return 0;
    }
    const user = new mongoose.Types.ObjectId(userId);
    const ArtifactReport: Model<IArtifactReport> = mongoose.models.ArtifactReport;
    const ArtifactLink: Model<IArtifactLink> = mongoose.models.ArtifactLink;
    const ArtifactConsent: Model<IArtifactConsent> = mongoose.models.ArtifactConsent;
    const ArtifactMarkup: Model<IArtifactMarkup> = mongoose.models.ArtifactMarkup;
    const ArtifactNote: Model<IArtifactNote> = mongoose.models.ArtifactNote;
    const [owned, ungranted] = await Promise.all([
      deps.getSoleOwnedResourceIds(user, ResourceType.ARTIFACT),
      findUngranted(user),
      ArtifactReport.deleteMany({ user }),
      ArtifactConsent.deleteMany({ user }),
      ArtifactMarkup.deleteMany({ user }),
      ArtifactNote.deleteMany({ user }),
      ArtifactLink.deleteMany({ publishedBy: user }),
    ]);
    const ids = [...owned, ...ungranted];
    if (ids.length === 0) {
      return 0;
    }
    const Artifact: Model<IArtifact> = mongoose.models.Artifact;
    const filter: QueryFilter<IArtifact> = { _id: { $in: ids } };
    await Artifact.updateMany({ ...filter, deletingAt: { $exists: false } }, asTombstone());
    /** Includes ones tombstoned earlier, so a retry finishes what a failed attempt began. */
    const artifacts = await Artifact.find(filter)
      .select('_id artifactId tenantId')
      .lean<PurgedArtifact[]>();
    await purge(artifacts);
    return artifacts.length;
  }

  return {
    purgeArtifact,
    checkArtifact,
    deleteUserArtifacts,
    deferArtifactBlob,
    removeArtifactBlob,
    condemnArtifactBlob,
    listDeletedArtifacts,
    listDueArtifactBlobs,
    listUncheckedArtifacts,
    finishArtifactDeletion,
  };
}
