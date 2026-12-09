import type { AnyBulkWriteOperation, Document } from 'mongodb';
import type { Connection } from 'mongoose';
import type { SearchTokenField } from '~/utils/search';
import {
  searchTokenIndexes,
  computeSearchTokenSet,
  buildSearchTokenFilter,
  USER_SEARCH_TOKEN_FIELDS,
  GROUP_SEARCH_TOKEN_FIELDS,
} from '~/utils/search';
import { buildIndexWithRetry } from '~/utils/retry';
import logger from '~/config/winston';

const DEFAULT_BATCH_SIZE = 500;
/** Upper bound on the startup probe, in case it runs before the token indexes exist. */
const STARTUP_PROBE_MAX_TIME_MS = 5_000;
/** A one-word query: the startup check plans the filter people search builds for it. */
const PLAN_PROBE_QUERY = 'a';

const SEARCH_TOKEN_COLLECTIONS: ReadonlyArray<{
  name: string;
  fields: readonly SearchTokenField[];
}> = [
  { name: 'users', fields: USER_SEARCH_TOKEN_FIELDS },
  { name: 'groups', fields: GROUP_SEARCH_TOKEN_FIELDS },
];

/** What the startup check found for one collection. */
interface SearchTokenCheck {
  name: string;
  /** Documents lack tokens, or the token indexes are missing. */
  pending: boolean;
  /** The server plans people search as a collection scan although the indexes exist. */
  scanned?: boolean;
  /** Amazon DocumentDB reports its query planner version in explain output. */
  version?: unknown;
}

export interface SearchTokenBackfillResult {
  /** Documents whose token fields are missing or no longer match their source, per collection. */
  pending: Record<string, number>;
  /** Documents written, per collection; zero on a dry run. */
  updated: Record<string, number>;
}

/** Index-bound: each branch seeks one token index on its missing-key bounds. */
function missingTokens(fields: readonly SearchTokenField[]): Document {
  return { $or: fields.map((field) => ({ [field.tokens]: { $exists: false } })) };
}

/** Whether any stage of an explain plan reads the whole collection. */
function scans(plan: unknown): boolean {
  if (plan == null || typeof plan !== 'object') {
    return false;
  }
  return Object.entries(plan).some(
    ([key, value]) => (key === 'stage' && value === 'COLLSCAN') || scans(value),
  );
}

function sameTokens(stored: unknown, expected: string[]): boolean {
  return (
    Array.isArray(stored) &&
    stored.length === expected.length &&
    stored.every((token, index) => token === expected[index])
  );
}

/**
 * Brings the search-token arrays on users and groups in line with their source
 * fields: fills documents saved before the tokens existed and repairs tokens
 * left stale by a writer that did not maintain them (an older server during a
 * rolling deploy, a raw collection write). Every document is read and only the
 * ones whose tokens differ are written, so it is idempotent and resumable; run
 * it again once a rollout completes. Each write is guarded by the source values
 * it was computed from, so a concurrent rename (whose own update already wrote
 * fresh tokens) is skipped. Runs across all tenants on the raw collections; the
 * `_id` filter keeps every write on its own document, and `tenantId` is never
 * written.
 */
export async function backfillSearchTokens(
  connection: Connection,
  options: { batchSize?: number; dryRun?: boolean } = {},
): Promise<SearchTokenBackfillResult> {
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
  const result: SearchTokenBackfillResult = { pending: {}, updated: {} };

  for (const { name, fields } of SEARCH_TOKEN_COLLECTIONS) {
    const collection = connection.db!.collection(name);
    if (!options.dryRun) {
      /** Deployments running with `MONGO_AUTO_INDEX` off never build schema indexes, and
       *  without these the token filters would scan the collection. Same specs and default
       *  names as the schema declaration, so this is a no-op where Mongoose already built them. */
      for (const field of fields) {
        for (const index of searchTokenIndexes(field)) {
          await buildIndexWithRetry(
            () => collection.createIndex(index),
            `createIndex(${name}.${Object.keys(index).join('_')})`,
          );
        }
      }
    }
    result.pending[name] = 0;
    result.updated[name] = 0;

    const projection = Object.fromEntries(
      fields.flatMap((field) => [
        [field.source, 1],
        [field.tokens, 1],
      ]),
    );
    let batch: AnyBulkWriteOperation[] = [];
    const flush = async () => {
      if (batch.length === 0) {
        return;
      }
      // eslint-disable-next-line no-restricted-syntax -- offline all-tenant migration; `_id` filters keep each write on its own document
      const written = await collection.bulkWrite(batch, { ordered: false });
      result.updated[name] += written.modifiedCount;
      batch = [];
    };

    for await (const doc of collection.find({}, { projection })) {
      const expected = computeSearchTokenSet(fields, doc);
      if (fields.every((field) => sameTokens(doc[field.tokens], expected[field.tokens]))) {
        continue;
      }
      result.pending[name] += 1;
      if (options.dryRun) {
        continue;
      }
      const guard = Object.fromEntries(
        fields.map((field) => [field.source, doc[field.source] ?? null]),
      );
      batch.push({ updateOne: { filter: { _id: doc._id, ...guard }, update: { $set: expected } } });
      if (batch.length >= batchSize) {
        await flush();
      }
    }
    await flush();
    if (!options.dryRun) {
      logger.info(
        `[SearchTokenMigration] ${name}: ${result.updated[name]} of ${result.pending[name]} documents updated`,
      );
    }
  }
  return result;
}

/**
 * Logs a startup warning when users or groups still lack search tokens. Those
 * documents stay findable through the slower unindexed fallback until
 * `npm run migrate:search-tokens` runs. A best-effort diagnostic: a failed
 * check is logged and never blocks startup.
 *
 * Also warns when the token indexes are missing: with `MONGO_AUTO_INDEX` off,
 * a database whose documents all received tokens from the schema middleware
 * still never builds them until the backfill runs.
 *
 * The indexes are checked first, so the probe for a token-less document only
 * runs once they exist and it can seek them; `maxTimeMS` bounds it regardless.
 *
 * Once they exist, it also asks the server to plan (not run) the filter people
 * search builds, and warns when that plan still scans the collection. Amazon
 * DocumentDB's query planner v1 uses an index for `$regex` only through
 * `hint()`, which names one index, so the multi-field word-prefix filter scans
 * there; planner v2 (cluster parameter `plannerVersion`) uses the indexes.
 */
export async function warnOnMissingSearchTokens(connection: Connection): Promise<void> {
  try {
    const checks = await Promise.all(
      SEARCH_TOKEN_COLLECTIONS.map(async ({ name, fields }): Promise<SearchTokenCheck | null> => {
        const collection = connection.db!.collection(name);
        const indexes = await collection.indexes().catch((error: { codeName?: string }) => {
          /** No collection yet: nothing to search, nothing to migrate. */
          if (error?.codeName === 'NamespaceNotFound') {
            return null;
          }
          throw error;
        });
        if (indexes == null) {
          return null;
        }
        const built = new Set(indexes.map((index) => JSON.stringify(index.key)));
        const unindexed = fields.some((field) =>
          searchTokenIndexes(field).some((index) => !built.has(JSON.stringify(index))),
        );
        /** Without the indexes the probes below would scan; the warning is already due. */
        if (unindexed) {
          return { name, pending: true };
        }
        const filter = buildSearchTokenFilter(fields, PLAN_PROBE_QUERY);
        /**
         * Planned, never run: one candidate index per `$or` branch leaves no trial to execute.
         * No `maxTimeMS`, since explain honours it only on the outer command, a form DocumentDB
         * does not document. Async, so a synchronous throw also lands in the `catch` below.
         */
        const plan = async () =>
          filter ? collection.find(filter).limit(1).explain('queryPlanner') : null;
        const [unmigrated, explain] = await Promise.all([
          collection.findOne(missingTokens(fields), {
            projection: { _id: 1 },
            maxTimeMS: STARTUP_PROBE_MAX_TIME_MS,
          }),
          /** An engine that cannot explain the filter still gets the token warning above. */
          plan().catch((error: unknown) => {
            logger.error(`[SearchTokenMigration] Failed to plan people search on ${name}:`, error);
            return null;
          }),
        ]);
        const planner: Document | undefined = explain?.queryPlanner;
        return {
          name,
          pending: unmigrated != null,
          scanned: scans(planner?.winningPlan),
          version: planner?.plannerVersion,
        };
      }),
    );
    const names = checks.flatMap((check) => (check?.pending ? [check.name] : []));
    if (names.length > 0) {
      logger.warn(
        `[SearchTokenMigration] Some ${names.join(' and ')} lack search tokens or their indexes; people search scans the collection until you run: npm run migrate:search-tokens`,
      );
    }
    const scanned = checks.flatMap((check) => (check?.scanned ? [check] : []));
    if (scanned.length > 0) {
      const version = scanned.find((check) => check.version != null)?.version;
      /**
       * The remedy is known only for DocumentDB planner v1. MongoDB 4.4 and older also report
       * planner version 1 and DocumentDB documents no cheaper identity signal, so the advice
       * names the engine it applies to instead of guessing it.
       */
      const remedy =
        version == null || version === 1
          ? ' If this is Amazon DocumentDB, its query planner v1 uses an index for $regex only with hint(): set the cluster parameter plannerVersion to 2.0.'
          : '';
      logger.warn(
        `[SearchTokenMigration] The database plans people search on ${scanned.map((check) => check.name).join(' and ')} as a collection scan although the search token indexes exist${version != null ? ` (query planner version ${version})` : ''}.${remedy}`,
      );
    }
  } catch (error) {
    logger.error('[SearchTokenMigration] Failed to check search token migration:', error);
  }
}
