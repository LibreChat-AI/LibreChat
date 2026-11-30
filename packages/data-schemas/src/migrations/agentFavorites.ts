import type { AnyBulkWriteOperation } from 'mongodb';
import type { Connection } from 'mongoose';
import { buildIndexWithRetry } from '~/utils/retry';
import logger from '~/config/winston';

const DEFAULT_BATCH_SIZE = 500;
/** Upper bound on the startup probe, in case it runs before the count index exists. */
const STARTUP_PROBE_MAX_TIME_MS = 5_000;
/** Separates the tenant from the agent id in a key; neither can contain it. */
const KEY_SEPARATOR = '\u0000';

/** The indexes the popular sort pages through, under the names the schema declares. */
const COUNT_INDEXES = [
  { favoriteCount: -1, _id: 1 },
  { tenantId: 1, favoriteCount: -1, _id: 1 },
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
 * is skipped and the next run picks it up. Run it again once a rollout completes.
 *
 * A count is the number of users in the agent's tenant whose favourites name it; a user who
 * lists an agent twice counts once. Runs across all tenants on the raw collections; the `_id`
 * filter keeps every write on its own agent, and `tenantId` is never written.
 */
export async function backfillAgentFavoriteCounts(
  connection: Connection,
  options: { batchSize?: number; dryRun?: boolean } = {},
): Promise<AgentFavoriteBackfillResult> {
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
  const result: AgentFavoriteBackfillResult = { pending: 0, updated: 0 };
  const agents = connection.db!.collection('agents');

  if (!options.dryRun) {
    /** Deployments running with `MONGO_AUTO_INDEX` off never build schema indexes, and without
     *  these the popular sort would sort in memory. Same specs and default names as the schema
     *  declaration, so this is a no-op where Mongoose already built them. */
    for (const index of COUNT_INDEXES) {
      await buildIndexWithRetry(
        () => agents.createIndex(index),
        `createIndex(agents.${Object.keys(index).join('_')})`,
      );
    }
  }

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
      totals.set(countKey(row._id.tenantId, row._id.agentId), row.count);
    }
  }

  let batch: AnyBulkWriteOperation[] = [];
  const flush = async () => {
    if (batch.length === 0) {
      return;
    }
    // eslint-disable-next-line no-restricted-syntax -- offline all-tenant migration; `_id` filters keep each write on its own agent
    const written = await agents.bulkWrite(batch, { ordered: false });
    result.updated += written.modifiedCount;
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
    result.pending += 1;
    if (options.dryRun) {
      continue;
    }
    batch.push({
      updateOne: {
        filter: {
          _id: agent._id,
          favoriteCount:
            typeof agent.favoriteCount === 'number' ? agent.favoriteCount : { $exists: false },
        },
        update: { $set: { favoriteCount: expected } },
      },
    });
    if (batch.length >= batchSize) {
      await flush();
    }
  }
  await flush();
  if (!options.dryRun) {
    logger.info(
      `[AgentFavoriteCountMigration] ${result.updated} of ${result.pending} agents updated`,
    );
  }
  return result;
}

/**
 * Logs a startup warning when an agent still lacks a stored favourite count. Until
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
    const unindexed = COUNT_INDEXES.some((index) => !built.has(JSON.stringify(index)));
    const unmigrated =
      unindexed ||
      (await agents.findOne(
        { favoriteCount: { $exists: false } },
        { projection: { _id: 1 }, maxTimeMS: STARTUP_PROBE_MAX_TIME_MS },
      )) != null;
    if (unmigrated) {
      logger.warn(
        '[AgentFavoriteCountMigration] Some agents lack a stored favourite count or its index; the popular marketplace sort counts favourites on every page until you run: npm run migrate:agent-favorite-counts',
      );
    }
  } catch (error) {
    logger.error(
      '[AgentFavoriteCountMigration] Failed to check the agent favourite count migration:',
      error,
    );
  }
}
