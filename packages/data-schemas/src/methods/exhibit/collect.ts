import { nanoid } from 'nanoid';
import type { Model } from 'mongoose';
import type {
  LeanArtifactBlob,
  IArtifactVersion,
  IArtifactBlob,
  LeanArtifact,
  IArtifact,
} from '~/types/exhibit';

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
  /** Deletes the versions of a tombstoned artifact and makes its content due. Safe to repeat. */
  purgeArtifact: (artifact: LeanArtifact) => Promise<void>;
  listDeletedArtifacts: (limit: number) => Promise<LeanArtifact[]>;
  /** Purges again and drops the tombstone once no content is left. */
  finishArtifactDeletion: (artifact: LeanArtifact) => Promise<boolean>;
}

export function createExhibitCollectMethods(
  mongoose: typeof import('mongoose'),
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

  async function purgeArtifact({ artifactId, deletingAt }: LeanArtifact): Promise<void> {
    if (!deletingAt) {
      throw new Error('[exhibit] Only a tombstoned artifact can be purged');
    }
    const ArtifactVersion: Model<IArtifactVersion> = mongoose.models.ArtifactVersion;
    const ArtifactBlob: Model<IArtifactBlob> = mongoose.models.ArtifactBlob;
    await ArtifactVersion.deleteMany({ artifactId });
    /** A pending blob keeps its lease: its upload may still be running and would outlive the row. */
    await ArtifactBlob.updateMany(
      { artifactId, state: { $in: ['ready', 'condemned'] } },
      { $set: { checkAt: new Date() } },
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

  return {
    purgeArtifact,
    deferArtifactBlob,
    removeArtifactBlob,
    condemnArtifactBlob,
    listDeletedArtifacts,
    listDueArtifactBlobs,
    finishArtifactDeletion,
  };
}
