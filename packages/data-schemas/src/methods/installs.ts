import { Types } from 'mongoose';
import { ResourceType } from 'librechat-data-provider';
import type { InstallState } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { IInstall, IListing } from '~/types';

import { createResourceLockMethods } from './resourceLock';
import { withStoredLease } from '~/utils/lease';
import logger from '~/config/winston';

/** An install row with plain string ids, so callers never see the storage engine's id type. */
export type InstallRecord = Omit<
  IInstall,
  '_id' | 'userId' | 'listingId' | 'versionId' | 'targetId'
> & {
  _id: string;
  userId: string;
  listingId: string;
  versionId: string;
  targetId: string;
};
export type InstalledRef = Pick<
  InstallRecord,
  'listingId' | 'targetType' | 'targetId' | 'state' | 'updating'
>;

type Id = string | Types.ObjectId;

type SkillLease = <T>(id: Id, work: (fence: () => Promise<void>) => Promise<T>) => Promise<T>;

/** Claims, activation and release of the same installed copy share one database lease. */
export function createSkillLease(mongoose: typeof import('mongoose')): SkillLease {
  const locks = createResourceLockMethods(mongoose);
  return (id, work) =>
    withStoredLease(locks, `listing-skill:${id}`, work, {
      busy: () => new Error('Skill activation in progress'),
      unavailable: () => {
        throw new Error('Skill activation lock unavailable');
      },
      releaseFailure: () => logger.warn('Could not release the skill activation lock'),
    });
}

export const toId = (id: Id): Types.ObjectId | null =>
  Types.ObjectId.isValid(id) ? new Types.ObjectId(id.toString()) : null;

/** States whose copy exists, so the listing's install count includes them. */
export const COUNTED_INSTALL_STATES: readonly InstallState[] = [
  'active',
  'needs_auth',
  'orphaned',
  'disabled',
];

/** Default compare-and-set budget for an install recount. */
const RECOUNT_ATTEMPTS = 5;

/** Sets a listing's install count to its counted install rows; see `recountListingInstalls`. */
export async function recountInstalls(
  mongoose: typeof import('mongoose'),
  listingId: Id,
  attempts: number = RECOUNT_ATTEMPTS,
): Promise<number> {
  const Install = mongoose.models.Install as Model<IInstall>;
  const Listing = mongoose.models.Listing as Model<IListing>;
  const id = toId(listingId);
  if (!id) {
    return 0;
  }
  for (let attempt = 0; attempt <= attempts; attempt++) {
    /** The stored value is read before the count, so a count taken after it is never older than what the write is conditioned on. */
    const listing = await Listing.findOne({ _id: id }, { stats: 1 })
      .read('primary')
      .lean<Pick<IListing, 'stats'>>();
    const count = await Install.countDocuments({
      listingId: id,
      state: { $in: [...COUNTED_INSTALL_STATES] },
    }).read('primary');
    const known = listing?.stats?.installs ?? 0;
    if (!listing || count === known) {
      return count;
    }
    /** Even the last write needs a confirming read before the caller clears its marker. */
    if (attempt === attempts) {
      break;
    }
    const now = new Date();
    /** Conditional on the value read, so a slower recount cannot overwrite a newer one with its stale count. */
    await Listing.updateOne(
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
  }
  /** Keep any pending marker when the stored count is still stale. */
  throw new Error('Listing install recount did not settle');
}

/**
 * Mark before a counted state change so a crash after the write leaves work for the sweep.
 * Mark again on completion in case a sweep consumed the first marker during a long write.
 */
export async function markInstallsDirty(
  mongoose: typeof import('mongoose'),
  listingIds: Id[],
): Promise<void> {
  const ids = listingIds.map(toId).filter((id): id is Types.ObjectId => id !== null);
  if (ids.length === 0) {
    return;
  }
  const Listing = mongoose.models.Listing as Model<IListing>;
  /** A marker is bookkeeping, not an edit by the owner, so it must not move their "mine" order. */
  await Listing.updateMany(
    { _id: { $in: ids } },
    { $set: { installsDirtyAt: new Date() } },
    { timestamps: false },
  );
}

/** A deleted group cannot authorize another DELETE, so record the cleanup before it goes. */
export async function markPromptCleanup(
  mongoose: typeof import('mongoose'),
  ids: Id[],
): Promise<void> {
  const Install = mongoose.models.Install as Model<IInstall>;
  await Install.updateMany(
    {
      targetType: ResourceType.PROMPTGROUP,
      targetId: { $in: ids },
      state: { $in: [...COUNTED_INSTALL_STATES] },
    },
    { $set: { promptCleanupAt: new Date() } },
    { timestamps: false },
  );
}

/** Only a missing group permits untracking. Rotate live targets so a slow delete cannot block the page. */
async function repairPromptCleanup(
  mongoose: typeof import('mongoose'),
  limit: number,
  before?: Date,
) {
  const Install = mongoose.models.Install as Model<IInstall>;
  const rows = await Install.find(
    {
      promptCleanupAt: before ? { $lt: before } : { $exists: true },
      targetType: ResourceType.PROMPTGROUP,
    },
    { targetId: 1 },
  )
    .sort({ promptCleanupAt: 1 })
    .limit(limit)
    .read('primary')
    .lean<Array<Pick<IInstall, 'targetId'>>>();
  if (!rows.length) {
    return;
  }
  const ids = rows.map((row) => row.targetId);
  const live = await mongoose.models.PromptGroup.find({ _id: { $in: ids } }, { _id: 1 })
    .read('primary')
    .lean<Array<{ _id: Types.ObjectId }>>();
  const present = new Set(live.map((group) => group._id.toString()));
  if (live.length) {
    await markPromptCleanup(
      mongoose,
      live.map((group) => group._id),
    );
  }
  await untrackInstalls(
    mongoose,
    ResourceType.PROMPTGROUP,
    ids.filter((id) => !present.has(id.toString())),
  );
}

/**
 * Recounts up to `limit` marked listings, oldest marker first. A marker is cleared only if it is
 * still the one read, so a transition marked during the recount is counted on the next sweep.
 * Every listing is tried; the first failure is raised after the page. Returns how many settled.
 */
export async function recountDirtyInstalls(
  mongoose: typeof import('mongoose'),
  limit: number,
  /**
   * Only markers set before this. A transition marks its listing and then writes its row within
   * the install lock. Skip recent markers to avoid counting transitions still in progress.
   */
  before?: Date,
  attempts?: number,
): Promise<number> {
  const Listing = mongoose.models.Listing as Model<IListing>;
  let failure: unknown;
  try {
    await repairPromptCleanup(mongoose, limit, before);
  } catch (error) {
    failure = error;
  }
  const dirty = await Listing.find(
    { installsDirtyAt: before ? { $lt: before } : { $exists: true } },
    { installsDirtyAt: 1 },
  )
    .sort({ installsDirtyAt: 1 })
    .limit(limit)
    .read('primary')
    .lean<Array<Pick<IListing, 'installsDirtyAt'> & { _id: Types.ObjectId }>>();
  let settled = 0;
  for (const { _id, installsDirtyAt } of dirty) {
    try {
      await recountInstalls(mongoose, _id, attempts);
      await Listing.updateOne(
        { _id, installsDirtyAt },
        { $unset: { installsDirtyAt: 1 } },
        { timestamps: false },
      );
      settled += 1;
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) {
    throw failure;
  }
  return settled;
}

/**
 * Deletes the counted install rows that point at copies deleted outside the marketplace, and
 * marks their listings for a recount. `pending` rows belong to the install flow and are left alone.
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
  const copies = {
    targetType,
    targetId: { $in: ids },
    state: { $in: [...COUNTED_INSTALL_STATES] },
  };
  const rows = await Install.find(copies, { listingId: 1 })
    .read('primary')
    .lean<Array<Pick<IInstall, '_id' | 'listingId'>>>();
  if (rows.length === 0) {
    return;
  }
  const listings = rows.map((row) => row.listingId);
  await markInstallsDirty(mongoose, listings);
  /** A reinstall may have moved the same row to a fresh copy since the read. */
  const result = await Install.deleteMany({ ...copies, _id: { $in: rows.map((row) => row._id) } });
  if (result.deletedCount) {
    await markInstallsDirty(mongoose, listings);
  }
}

/**
 * Releases the skills the agent copies `agentIds` keep switched on for the user: a marketplace
 * agent install records its copy on each dependency skill install it switched on, and the copy
 * holds the skill on for as long as it exists. Runs before the copies go, so a failure leaves them
 * for the retry. A skill left with no owner goes back off unless one of the user's own agents (not
 * a marketplace copy, and not one of `agentIds`) still binds it. Answers whether any skill state
 * changed, so the caller can refresh the user's cached document.
 */
export async function releaseSkillActivations(
  locked: SkillLease,
  mongoose: typeof import('mongoose'),
  userId: Id,
  agentIds: string[],
  /**
   * Skills the copies keep: everything else they hold is released. An update passes its new skill
   * set, so a release that failed before is retried by the next one whatever the copy binds now.
   */
  except?: string[],
): Promise<boolean> {
  if (agentIds.length === 0) {
    return false;
  }
  const kept = except?.map(toId).filter((id): id is Types.ObjectId => id !== null);
  const Install = mongoose.models.Install as Model<IInstall>;
  const Agent = mongoose.models.Agent as Model<{ author: Types.ObjectId; skills?: string[] }>;
  const User = mongoose.models.User as Model<{ skillStates?: Record<string, boolean> }>;
  const owners = new Set(agentIds);
  const rows = await Install.find(
    { userId, activatedBy: { $in: agentIds }, ...(kept && { targetId: { $nin: kept } }) },
    { targetId: 1 },
  )
    .read('primary')
    .lean<Array<Pick<IInstall, '_id' | 'targetId'>>>();
  const excluded = agentIds.map(toId).filter((id): id is Types.ObjectId => id !== null);
  let changed = false;
  for (const { _id, targetId } of rows) {
    const skillId = targetId.toString();
    const used = await Agent.exists({
      author: userId,
      skills: skillId,
      _id: { $nin: excluded },
      'marketplace.listingId': { $exists: false },
    }).read('primary');
    await locked(targetId, async (fence) => {
      /** Re-read after acquiring the lease. A claim or another release may have finished meanwhile. */
      const filter = { _id, userId, targetId, activatedBy: { $in: agentIds } };
      const row = await Install.findOne(filter, { activatedBy: 1 })
        .read('primary')
        .lean<Pick<IInstall, 'activatedBy'>>();
      if (!row) {
        return;
      }
      if (!used && row.activatedBy?.every((id) => owners.has(id))) {
        /** Keep the last owner until switch-off succeeds so an interrupted release can resume. */
        const key = `skillStates.${skillId}`;
        await fence();
        const { matchedCount } = await User.updateOne(
          { _id: userId, [key]: { $exists: true } },
          { $set: { [key]: false } },
        );
        /** A prior attempt may have switched it off before refreshing the cache. */
        changed ||= matchedCount > 0;
      }
      await fence();
      await Install.updateOne(filter, { $pullAll: { activatedBy: agentIds } });
    });
  }
  return changed;
}
