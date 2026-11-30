import type { FilterQuery, Model, Types } from 'mongoose';
import type { IAgent } from '~/types';
import logger from '~/config/winston';

/** The agent ids a user's favourites name, once each: the same distinct-user rule the counter keeps. */
export function favoritedAgentIds(favorites: unknown): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(favorites)) {
    return ids;
  }
  for (const favorite of favorites) {
    const agentId = (favorite as { agentId?: unknown } | null)?.agentId;
    if (typeof agentId === 'string' && agentId.length > 0) {
      ids.add(agentId);
    }
  }
  return ids;
}

/**
 * The agents of one tenant. A user without a tenant, or with an empty one, favourites the agents
 * that have none, in whichever form they record it: absent, null or empty, which is what the
 * tenant plugin itself treats as the one tenantless partition.
 */
function tenantScope(tenantId: string | null | undefined): Record<string, unknown> {
  return typeof tenantId === 'string' && tenantId !== ''
    ? { tenantId }
    : { tenantId: { $in: [null, ''] } };
}

/**
 * A failed counter update leaves the stored ranking trusting a total that is wrong, and a retry
 * cannot repair it because the favourites it would compare are already saved. The agents the
 * update would have moved lose their counter instead: that takes them out of the stored
 * ranking, so the sort counts from the users until `backfillAgentFavoriteCounts` restores them,
 * and startup warns that it is due. That is the recovery. When even this write fails nothing
 * can vouch for those counters, and the original failure reaches the caller.
 */
async function invalidateCounts(
  Agent: Model<IAgent>,
  filter: FilterQuery<IAgent>,
  failure: unknown,
): Promise<void> {
  try {
    await Agent.updateMany(filter, { $unset: { favoriteCount: '' } }, { timestamps: false });
  } catch {
    throw failure;
  }
  logger.error(
    '[agentFavorites] Could not update agent favourite counts; the agents involved are counted from the users until `npm run migrate:agent-favorite-counts` repairs them',
    failure,
  );
}

/** Ids in `from` that `other` lacks. */
function without(from: Set<string>, other: Set<string>): string[] {
  return [...from].filter((id) => !other.has(id));
}

/**
 * Moves the stored `favoriteCount` of every agent a favourites change added or removed, one
 * user at a time: the change is the difference between the user's favourites before and after
 * one write, so a repeat of the same write moves nothing.
 *
 * Only agents that already carry a counter move. One without it has not been through
 * `backfillAgentFavoriteCounts` yet, and counting from nothing would store a total that is
 * wrong, not merely stale; the popular sort keeps counting such agents itself until they
 * have been backfilled.
 *
 * An increase also stamps `favoriteRaisedAt`: the popular walk uses it to find the agents that
 * climbed past a cursor between two of its pages.
 *
 * Every change is an unconditional `$inc`, so the changes commute: a user's add and remove
 * that finish out of order still sum to the right total. A counter can therefore dip below
 * zero for the moment between the two, and one left there by a failed update is not ranked
 * by: the sort counts from the users while any counter in scope is negative, until the
 * backfill repairs it.
 *
 * `updatedAt` stays put: it orders the "recent" list and is not a favourites concern.
 *
 * The user's write has already succeeded when this runs. A failed update is recovered by taking
 * the agents out of the stored ranking (see `invalidateCounts`) and only fails the caller when
 * that is not possible either.
 */
export async function adjustAgentFavoriteCounts(
  Agent: Model<IAgent> | undefined,
  tenantId: string | null | undefined,
  change: { before: Set<string>; after: Set<string> },
): Promise<void> {
  if (!Agent) {
    return;
  }
  const added = without(change.after, change.before);
  const removed = without(change.before, change.after);
  if (added.length === 0 && removed.length === 0) {
    return;
  }
  /** Agent ids repeat across tenants, and a user favourites only agents of their own. */
  const scope = tenantScope(tenantId);
  try {
    await Promise.all([
      added.length > 0
        ? Agent.updateMany(
            { ...scope, id: { $in: added }, favoriteCount: { $exists: true } },
            { $inc: { favoriteCount: 1 }, $set: { favoriteRaisedAt: new Date() } },
            { timestamps: false },
          )
        : undefined,
      removed.length > 0
        ? Agent.updateMany(
            { ...scope, id: { $in: removed }, favoriteCount: { $exists: true } },
            { $inc: { favoriteCount: -1 } },
            { timestamps: false },
          )
        : undefined,
    ]);
  } catch (error) {
    await invalidateCounts(Agent, { ...scope, id: { $in: [...added, ...removed] } }, error);
  }
}

/**
 * Takes `holders` off an agent's counter after a cleanup unpinned it from that many users
 * without touching the agent itself. Same rules as `adjustAgentFavoriteCounts`: an agent
 * without a counter stays that way, the change is an unconditional `$inc`, and a failure is
 * recovered the same way.
 */
export async function releaseAgentFavorites(
  Agent: Model<IAgent> | undefined,
  agentId: Types.ObjectId | string,
  holders: number,
): Promise<void> {
  if (!Agent || !(holders > 0)) {
    return;
  }
  try {
    await Agent.updateOne(
      { _id: agentId, favoriteCount: { $exists: true } },
      { $inc: { favoriteCount: -holders } },
      { timestamps: false },
    );
  } catch (error) {
    await invalidateCounts(Agent, { _id: agentId }, error);
  }
}
