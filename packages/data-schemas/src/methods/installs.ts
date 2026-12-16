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
 * Marks listings whose install count is owed a recount. Written before an install row enters or
 * leaves the counted states, so a stop after the row write still leaves the marker for the sweep.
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
   * the install lock, so leaving markers younger than the lock keeps a recount from counting the
   * old state and clearing the marker before that row write lands.
   */
  before?: Date,
  attempts?: number,
): Promise<number> {
  const Listing = mongoose.models.Listing as Model<IListing>;
  const dirty = await Listing.find(
    { installsDirtyAt: before ? { $lt: before } : { $exists: true } },
    { installsDirtyAt: 1 },
  )
    .sort({ installsDirtyAt: 1 })
    .limit(limit)
    .read('primary')
    .lean<Array<Pick<IListing, 'installsDirtyAt'> & { _id: Types.ObjectId }>>();
  let settled = 0;
  let failure: unknown;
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
  const rows = await Install.find(
    { targetType, targetId: { $in: ids }, state: { $in: [...COUNTED_INSTALL_STATES] } },
    { listingId: 1 },
  )
    .read('primary')
    .lean<Array<Pick<IInstall, '_id' | 'listingId'>>>();
  if (rows.length === 0) {
    return;
  }
  /** The listings are marked before the rows go, so a stop in between still leaves the recount owed. */
  await markInstallsDirty(
    mongoose,
    rows.map((row) => row.listingId),
  );
  await Install.deleteMany({ _id: { $in: rows.map((row) => row._id) } });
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
    { targetId: 1, activatedBy: 1 },
  )
    .read('primary')
    .lean<Array<Pick<IInstall, '_id' | 'targetId' | 'activatedBy'>>>();
  const excluded = agentIds.map(toId).filter((id): id is Types.ObjectId => id !== null);
  let changed = false;
  for (const { _id, targetId, activatedBy } of rows) {
    const held = (activatedBy ?? []).filter((owner) => owners.has(owner));
    if (held.length === 0) {
      continue;
    }
    /** Pull only if another owner remains. Concurrent releases cannot both remove the last
     * owner, and an interruption leaves that owner discoverable until cleanup succeeds. */
    const owned = { _id, targetId, activatedBy: { $in: held } };
    const others = { activatedBy: { $elemMatch: { $nin: held } } };
    const release = { $pullAll: { activatedBy: held } };
    const shared = await Install.updateOne({ ...owned, $and: [others] }, release);
    if (shared.matchedCount || !(await Install.exists(owned).read('primary'))) {
      continue;
    }
    const skillId = targetId.toString();
    const used = await Agent.exists({
      author: userId,
      skills: skillId,
      _id: { $nin: excluded },
      'marketplace.listingId': { $exists: false },
    }).read('primary');
    if (used == null) {
      /** Only an override the activation wrote is turned off, so no state cap applies. */
      const key = `skillStates.${skillId}`;
      const { modifiedCount } = await User.updateOne(
        { _id: userId, [key]: { $exists: true } },
        { $set: { [key]: false } },
      );
      changed ||= modifiedCount > 0;
      /** A consumer that joined while this ran keeps the skill on, whichever write landed last. */
      if (
        modifiedCount > 0 &&
        (await Install.exists({ _id, targetId, ...others }).read('primary'))
      ) {
        await User.updateOne({ _id: userId }, { $set: { [key]: true } });
      }
    }
    await Install.updateOne(owned, release);
  }
  return changed;
}
