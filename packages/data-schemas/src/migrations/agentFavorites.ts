import type { AnyBulkWriteOperation } from 'mongodb';
import type { Connection } from 'mongoose';
import { buildIndexWithRetry } from '~/utils/retry';
import logger from '~/config/winston';

const DEFAULT_BATCH_SIZE = 500;
/**
 * Pause before the totals are checked again. A favourites write saves the user and then moves
 * the counter, so a write caught between the two when the totals were counted moves the counter
 * a moment after the backfill wrote them; the pause lets that increment land first.
 */
const DEFAULT_SETTLE_MS = 1_000;
/** Passes after which a backfill that keeps finding changes made while it ran gives up. */
const MAX_PASSES = 5;
/** Upper bound on the startup probe, in case it runs before the count index exists. */
const STARTUP_PROBE_MAX_TIME_MS = 5_000;
/** Separates the tenant from the agent id in a key; neither can contain it. */
const KEY_SEPARATOR = '\u0000';

const RAISED_AT_ONLY = { partialFilterExpression: { favoriteRaisedAt: { $exists: true } } };

/** The indexes the popular sort pages through, with the options the schema declares them with. */
const COUNT_INDEXES = [
  { key: { favoriteCount: -1, _id: 1 } },
  { key: { tenantId: 1, favoriteCount: -1, _id: 1 } },
  { key: { favoriteRaisedAt: 1 }, options: RAISED_AT_ONLY },
  { key: { tenantId: 1, favoriteRaisedAt: 1 }, options: RAISED_AT_ONLY },
] as const;

export interface AgentFavoriteBackfillResult {
  /** Agents whose stored count is missing or differs from what their users' favourites say. */
  pending: number;
  /** Agents written; zero on a dry run. */
  updated: number;
}

function countKey(tenantId: unknown, agentId: string): string {
  return `${typeof tenantId === 'string' ? tenantId : ''}${KEY_SEPARATOR}${agentId}`;
}

/**
 * Brings every agent's stored `favoriteCount` in line with the favourites users hold: fills
 * agents saved before the counter existed and repairs counts left stale by a writer that did
 * not maintain them (an older server during a rolling deploy, a raw collection write, a
 * favourites write whose counter update failed). Idempotent and resumable: every agent is read
 * and only the ones whose count differs are written, and each write is guarded by the count it
 * was computed against, so a favourite that lands in between (whose own update moved the count)
 * is skipped.
 *
 * The totals come from one pass over the users and the agents from another, so a favourite
 * saved between the two can leave an agent's count one off even though every write was
 * guarded. The backfill therefore reconciles again, from fresh totals, until a pass finds
 * nothing to write; live writes keep moving counts rather than racing the repair, so it
 * settles as soon as the favourites do. A count is the number of users in the agent's tenant
 * whose favourites name it; a user who lists an agent twice counts once.
 *
 * Runs across all tenants on the raw collections; the `_id` filter keeps every write on its
 * own agent, and `tenantId` is never written. `pending` is what the first pass found and
 * `updated` what every pass wrote, so a run that found nothing reports zero of both.
 */
export async function backfillAgentFavoriteCounts(
  connection: Connection,
  options: { batchSize?: number; dryRun?: boolean; settleMs?: number } = {},
): Promise<AgentFavoriteBackfillResult> {
  const result: AgentFavoriteBackfillResult = { pending: 0, updated: 0 };
  const agents = connection.db!.collection('agents');

  if (!options.dryRun) {
    /** Deployments running with `MONGO_AUTO_INDEX` off never build schema indexes, and without
     *  these the popular sort would sort in memory. Same specs and default names as the schema
     *  declaration, so this is a no-op where Mongoose already built them. */
    for (const { key, ...rest } of COUNT_INDEXES) {
      await buildIndexWithRetry(
        () => agents.createIndex(key, 'options' in rest ? rest.options : {}),
        `createIndex(agents.${Object.keys(key).join('_')})`,
      );
    }
  }

  for (let pass = 1; pass <= (options.dryRun ? 1 : MAX_PASSES); pass++) {
    const found = await reconcile(connection, options);
    result.updated += found.updated;
    if (pass === 1) {
      result.pending = found.pending;
    }
    if (found.pending === 0) {
      break;
    }
    if (found.updated > 0 && pass < MAX_PASSES && !options.dryRun) {
      await new Promise((resolve) => setTimeout(resolve, options.settleMs ?? DEFAULT_SETTLE_MS));
    }
    if (pass === MAX_PASSES) {
      logger.warn(
        '[AgentFavoriteCountMigration] Favourites kept changing while the backfill ran; run it again',
      );
    }
  }
  if (!options.dryRun) {
    logger.info(
      `[AgentFavoriteCountMigration] ${result.updated} of ${result.pending} agents updated`,
    );
  }
  return result;
}

/** One reconciliation: totals from the users, then every agent whose count differs. */
async function reconcile(
  connection: Connection,
  options: { batchSize?: number; dryRun?: boolean },
): Promise<AgentFavoriteBackfillResult> {
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
  const found: AgentFavoriteBackfillResult = { pending: 0, updated: 0 };
  const agents = connection.db!.collection('agents');

  /** Favourited agents only: every agent not in this map has no favourite at all. */
  const totals = new Map<string, number>();
  const holders = connection.db!.collection('users').aggregate<{
    _id: { tenantId?: string | null; agentId: unknown };
    count: number;
  }>([
    { $match: { 'favorites.agentId': { $exists: true } } },
    {
      $project: {
        tenantId: 1,
        agentIds: { $setUnion: [{ $ifNull: ['$favorites.agentId', []] }, []] },
      },
    },
    { $unwind: '$agentIds' },
    { $group: { _id: { tenantId: '$tenantId', agentId: '$agentIds' }, count: { $sum: 1 } } },
  ]);
  for await (const row of holders) {
    if (typeof row._id.agentId === 'string' && row._id.agentId.length > 0 && row.count > 0) {
      /** A missing, null and empty tenant are one tenant, but `$group` keeps them apart. */
      const key = countKey(row._id.tenantId, row._id.agentId);
      totals.set(key, (totals.get(key) ?? 0) + row.count);
    }
  }

  let batch: AnyBulkWriteOperation[] = [];
  const flush = async () => {
    if (batch.length === 0) {
      return;
    }
    // eslint-disable-next-line no-restricted-syntax -- offline all-tenant migration; `_id` filters keep each write on its own agent
    const written = await agents.bulkWrite(batch, { ordered: false });
    found.updated += written.modifiedCount;
    batch = [];
  };

  for await (const agent of agents.find(
    {},
    { projection: { _id: 1, id: 1, tenantId: 1, favoriteCount: 1 } },
  )) {
    const expected = totals.get(countKey(agent.tenantId, String(agent.id))) ?? 0;
    if (agent.favoriteCount === expected) {
      continue;
    }
    found.pending += 1;
    if (options.dryRun) {
      continue;
    }
    /** A raised count is stamped like any other rise, so a walk under way finds the agent. */
    const raised = expected > (typeof agent.favoriteCount === 'number' ? agent.favoriteCount : 0);
    batch.push({
      updateOne: {
        filter: {
          _id: agent._id,
          favoriteCount:
            agent.favoriteCount === undefined
              ? { $exists: false }
              : { $eq: agent.favoriteCount, $exists: true },
        },
        update: {
          $set: { favoriteCount: expected, ...(raised ? { favoriteRaisedAt: new Date() } : {}) },
        },
      },
    });
    if (batch.length >= batchSize) {
      await flush();
    }
  }
  await flush();
  return found;
}

/**
 * Logs a startup warning when an agent still lacks a stored favourite count, or holds a
 * negative one that a lost update left behind. Until
 * `npm run migrate:agent-favorite-counts` runs, the popular sort counts favourites from the
 * users on every page instead of paging through the stored count. A best-effort diagnostic: a
 * failed check is logged and never blocks startup.
 *
 * The count index is checked first, so the probe for a count-less agent only runs once the
 * index exists and it can seek it; `maxTimeMS` bounds it regardless.
 */
export async function warnOnUnbackfilledAgentFavoriteCounts(connection: Connection): Promise<void> {
  try {
    const agents = connection.db!.collection('agents');
    const indexes = await agents.indexes().catch((error: { codeName?: string }) => {
      /** No collection yet: no agent to count, nothing to migrate. */
      if (error?.codeName === 'NamespaceNotFound') {
        return null;
      }
      throw error;
    });
    if (indexes == null) {
      return;
    }
    const built = new Set(indexes.map((index) => JSON.stringify(index.key)));
    const unindexed = COUNT_INDEXES.some(({ key }) => !built.has(JSON.stringify(key)));
    const unmigrated =
      unindexed ||
      (await agents.findOne(
        { $or: [{ favoriteCount: { $exists: false } }, { favoriteCount: { $lt: 0 } }] },
        { projection: { _id: 1 }, maxTimeMS: STARTUP_PROBE_MAX_TIME_MS },
      )) != null;
    if (unmigrated) {
      logger.warn(
        '[AgentFavoriteCountMigration] Some agents lack a sound stored favourite count or its index; the popular marketplace sort counts favourites on every page until you run: npm run migrate:agent-favorite-counts',
      );
    }
  } catch (error) {
    logger.error(
      '[AgentFavoriteCountMigration] Failed to check the agent favourite count migration:',
      error,
    );
  }
}
