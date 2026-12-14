import { Types } from 'mongoose';
import type { InstallState, ResourceType } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { IInstall, IListing } from '~/types';

type Id = string | Types.ObjectId;

export const toId = (id: Id): Types.ObjectId | null =>
  Types.ObjectId.isValid(id) ? new Types.ObjectId(id.toString()) : null;

/** States whose copy exists, so the listing's install count includes them. */
export const COUNTED_INSTALL_STATES: readonly InstallState[] = [
  'active',
  'needs_auth',
  'orphaned',
  'disabled',
];

/** Lost compare-and-set rounds a recount retries before settling for its last read. */
const RECOUNT_ATTEMPTS = 5;

/** Sets a listing's install count to its counted install rows; see `recountListingInstalls`. */
export async function recountInstalls(
  mongoose: typeof import('mongoose'),
  listingId: Id,
): Promise<number> {
  const Install = mongoose.models.Install as Model<IInstall>;
  const Listing = mongoose.models.Listing as Model<IListing>;
  const id = toId(listingId);
  if (!id) {
    return 0;
  }
  let count = 0;
  for (let attempt = 0; attempt < RECOUNT_ATTEMPTS; attempt++) {
    /** The stored value is read before the count, so a count taken after it is never older than what the write is conditioned on. */
    const listing = await Listing.findOne({ _id: id }, { stats: 1 })
      .read('primary')
      .lean<Pick<IListing, 'stats'>>();
    count = await Install.countDocuments({
      listingId: id,
      state: { $in: [...COUNTED_INSTALL_STATES] },
    }).read('primary');
    const known = listing?.stats?.installs ?? 0;
    if (!listing || count === known) {
      return count;
    }
    const now = new Date();
    /** Conditional on the value read, so a slower recount cannot overwrite a newer one with its stale count. */
    const result = await Listing.updateOne(
      { _id: id, 'stats.installs': known === 0 ? { $in: [0, null] } : known },
      {
        $set: {
          'stats.installs': count,
          /** A rise is what the popular walk's catch-up looks for. */
          ...(count > known && { installsRaisedAt: now }),
        },
      },
      /** A count is not an edit by the owner, so it must not move their "mine" order. */
      { timestamps: false },
    );
    /** A write is followed by another read and count: an overlapping recount that wrote the same value in between (A, B, A) would otherwise leave this stale count in place. */
    if (result.modifiedCount > 0 && attempt === RECOUNT_ATTEMPTS - 1) {
      return count;
    }
  }
  return count;
}

/**
 * Deletes the counted install rows that point at copies deleted outside the marketplace, and
 * recounts their listings. `pending` rows belong to the install flow and are left alone.
 */
export async function untrackInstalls(
  mongoose: typeof import('mongoose'),
  targetType: ResourceType,
  targetIds: Id[],
): Promise<void> {
  const ids = targetIds.map(toId).filter((id): id is Types.ObjectId => id !== null);
  if (ids.length === 0) {
    return;
  }
  const Install = mongoose.models.Install as Model<IInstall>;
  /** As in deleteUserInstalls: the rows leave the counted states, are recounted, and only then go, so a retry finds them again. */
  await Install.updateMany(
    { targetType, targetId: { $in: ids }, state: { $in: [...COUNTED_INSTALL_STATES] } },
    { $set: { state: 'failed' } },
  );
  const rows = await Install.find(
    { targetType, targetId: { $in: ids }, state: 'failed' },
    { listingId: 1 },
  )
    .read('primary')
    .lean<Array<Pick<IInstall, '_id' | 'listingId'>>>();
  if (rows.length === 0) {
    return;
  }
  const listings = new Map(rows.map((row) => [row.listingId.toString(), row.listingId]));
  let failure: unknown;
  for (const listingId of listings.values()) {
    try {
      await recountInstalls(mongoose, listingId);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) {
    throw failure;
  }
  await Install.deleteMany({ _id: { $in: rows.map((row) => row._id) }, state: 'failed' });
}
