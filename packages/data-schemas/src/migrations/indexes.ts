import { isDeepStrictEqual } from 'node:util';
import type { Collection, IndexSpecification, IndexDescriptionInfo } from 'mongodb';
import type { IndexDefinition, IndexOptions, Mongoose } from 'mongoose';
import { buildIndexWithRetry, readIndexes } from '~/utils/retry';
import { getTenantIndexMigrationHint } from './tenantIndexes';
import logger from '~/config/winston';

type DeclaredIndex = [keys: IndexDefinition, options?: IndexOptions];

/** A collection and the indexes it should have, in the shape of a Mongoose model. */
interface IndexOwner {
  schema: { indexes(): DeclaredIndex[]; options?: { autoIndex?: boolean } };
  collection: Pick<Collection, 'collectionName' | 'createIndex' | 'listIndexes' | 'findOne'>;
  /** Mongoose's memo of `init()`, which every explicit index build of a model waits for. */
  $init?: Promise<unknown>;
}

export interface IndexBuildResult {
  built: number;
  failed: number;
}

interface MissingIndexes {
  owner: IndexOwner;
  indexes: DeclaredIndex[];
}

/** What the build of an index needs of Mongoose: its models and the open connection. */
type Database = Pick<Mongoose, 'models' | 'connection'>;

/** The indexes that `KeyvMongo` builds for its collection of bans and violations, which has no model. */
const LOGS = 'logs';
const LOG_INDEXES: DeclaredIndex[] = [[{ key: 1 }], [{ expiresAt: 1 }, { expireAfterSeconds: 0 }]];

const BUILD_INDEXES_COMMAND = 'npm run migrate:indexes';

/** Longer than another server needs for the empty collections of a new installation. */
const RECHECK_MS = 60_000;
/** Ceiling on peer-build polling during non-blocking startup preparation of empty collections. */
const PREPARE_PEER_DEADLINE_MS = 60_000;

const DUPLICATE_KEY = 11000;
/** `IndexOptionsConflict` and `IndexKeySpecsConflict`. */
const CONFLICTS: unknown[] = [85, 86];

const CLOSED = new Set([
  'MongoClientClosedError',
  'MongoNotConnectedError',
  'MongoTopologyClosedError',
]);

const isClosed = (error: unknown): boolean => error instanceof Error && CLOSED.has(error.name);

const nameOf = ([keys, options]: DeclaredIndex): string =>
  options?.name ??
  Object.entries(keys)
    .map(([field, direction]) => `${field}_${direction}`)
    .join('_');

/**
 * Whether an index does what the declared one should. A unique one also serves where none has to be.
 * A collation is not compared: a collection can have one of its own, which its indexes take over.
 */
function serves(found: IndexDescriptionInfo, declared: IndexOptions = {}): boolean {
  return (
    (found.unique === true || !declared.unique) &&
    Boolean(found.sparse) === Boolean(declared.sparse) &&
    found.expireAfterSeconds === declared.expireAfterSeconds &&
    isDeepStrictEqual(found.partialFilterExpression, declared.partialFilterExpression)
  );
}

/** The declared indexes that a collection does not have. Reads their definitions, no documents. */
async function findMissing({ schema, collection }: IndexOwner): Promise<DeclaredIndex[]> {
  const found = await readIndexes(collection);
  const declared = schema.indexes();
  /** In order: `{ a: 1, b: 1 }` and `{ b: 1, a: 1 }` are two indexes. */
  const sameKeys = (a: object, b: object) =>
    isDeepStrictEqual(Object.entries(a), Object.entries(b));
  return declared.filter((index) => {
    const [keys, options] = index;
    /** Only their names tell apart indexes with the same keys. */
    const named = declared.filter(([other]) => sameKeys(other, keys)).length > 1;
    return !found.some(
      (other) =>
        sameKeys(other.key, keys) &&
        serves(other, options) &&
        (!named || other.name === nameOf(index)),
    );
  });
}

/** Never the text of the error: for a duplicate it holds the values. */
function explain([keys]: DeclaredIndex, collectionName: string, error: unknown): string {
  if (!(error instanceof Error)) return 'the database refused it';
  const { code, codeName } = error as { code?: number; codeName?: string };
  if (code === DUPLICATE_KEY) {
    const fields = Object.keys(keys).join(', ');
    return `more than one document has the same values in: ${fields}. Remove or change the duplicates, then run \`${BUILD_INDEXES_COMMAND}\``;
  }
  if (!CONFLICTS.includes(code)) {
    return `the database refused it (${codeName ?? code ?? error.name})`;
  }
  return (
    `an index with the same keys or the same name but other options is in the way. Drop that one, then run \`${BUILD_INDEXES_COMMAND}\`. ` +
    (getTenantIndexMigrationHint(collectionName, error) ?? '')
  ).trimEnd();
}

/** Builds one index after the other and goes on after one that cannot be built. */
async function build(
  { owner, indexes }: MissingIndexes,
  peerBuildDeadlineMs?: number,
): Promise<IndexBuildResult> {
  const { collection } = owner;
  const { collectionName } = collection;
  const result = { built: 0, failed: 0 };
  for (const index of indexes) {
    const [keys, options] = index;
    const name = nameOf(index);
    try {
      /** Without `background`, Amazon DocumentDB blocks the collection until the build is done. */
      await buildIndexWithRetry(
        () =>
          collection.createIndex(keys as IndexSpecification, {
            ...options,
            unique: Boolean(options?.unique),
            background: true,
          }),
        `createIndex(${collectionName}.${name})`,
        {
          logPermanentFailure: false,
          ...(peerBuildDeadlineMs != null ? { peerBuildDeadlineMs } : {}),
        },
      );
      result.built++;
    } catch (error) {
      if (isClosed(error)) throw error;
      result.failed++;
      logger.error(
        `[indexes] ${collectionName}: the index ${name} was not built: ${explain(index, collectionName, error)}`,
      );
    }
  }
  return result;
}

async function isEmpty({ collection }: IndexOwner): Promise<boolean> {
  const row = await collection.findOne({}, { projection: { _id: 1 }, readPreference: 'primary' });
  return row == null;
}

async function listMissing(owners: IndexOwner[]): Promise<MissingIndexes[]> {
  const all = await Promise.all(
    owners.map(async (owner) => ({ owner, indexes: await findMissing(owner) })),
  );
  return all.filter(({ indexes }) => indexes.length > 0);
}

/** Tells the operator once what is missing, after a second look: another server may be building. */
async function report(owners: IndexOwner[], recheckMs: number): Promise<void> {
  const first = await listMissing(owners);
  if (first.length === 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, recheckMs).unref());
  const missing = await listMissing(first.map(({ owner }) => owner));
  if (missing.length === 0) return;
  const indexes = missing.flatMap((entry) => entry.indexes);
  const unique = indexes.filter(([, options]) => options?.unique).length;
  const collections = missing
    .map(({ owner: { collection }, indexes }) => `${collection.collectionName} (${indexes.length})`)
    .join(', ');
  logger.warn(
    `[indexes] ${indexes.length} database indexes are missing, or have other options, in collections that already hold data: ${collections}. ` +
      (unique > 0
        ? `${unique} of them are unique: without them there can be, for example, two accounts with one address. `
        : '') +
      `They are not built at the start, because that can block a large collection. Run \`${BUILD_INDEXES_COMMAND}\` at a quiet time. See UPGRADING.md.`,
  );
}

function ownersOf({ models, connection }: Database): IndexOwner[] {
  const { db } = connection;
  if (!db) throw new Error('The database is not connected');
  return [
    ...Object.values(models),
    { schema: { indexes: () => LOG_INDEXES }, collection: db.collection(LOGS) },
  ];
}

/**
 * For a server on which Mongoose switched its automatic index builds off by itself: builds the
 * indexes of empty collections, and only reports those that a filled collection lacks.
 *
 * Resolves as soon as it is known which collections are empty, before the server writes its first
 * documents. `settled` resolves when the builds and the report are done, and never rejects.
 */
export async function prepareIndexes(
  database: Database,
  { recheckMs = RECHECK_MS }: { recheckMs?: number } = {},
): Promise<{ settled: Promise<void> }> {
  const managed = ownersOf(database).filter(({ schema }) => schema.options?.autoIndex !== false);
  const failed = (error: unknown) => {
    if (isClosed(error)) {
      logger.debug('[indexes] The connection closed before the indexes were checked');
      return;
    }
    const name = error instanceof Error ? error.name : 'unknown error';
    logger.warn(`[indexes] The database indexes could not be checked (${name})`);
  };
  /** One that cannot be read counts as filled, so nothing is built there. */
  const empty = await Promise.all(managed.map((owner) => isEmpty(owner).catch(() => false)));
  const builds = managed
    .filter((_, i) => empty[i])
    .map((owner) => {
      const done = build({ owner, indexes: owner.schema.indexes() }, PREPARE_PEER_DEADLINE_MS).then(
        () => undefined,
        failed,
      );
      owner.$init = done;
      return done;
    });
  const checked = report(
    managed.filter((_, i) => !empty[i]),
    recheckMs,
  ).catch(failed);
  return { settled: Promise.all([checked, ...builds]).then(() => undefined) };
}

/** Builds every index that is missing, one collection at a time. Can be run again. */
export async function buildMissingIndexes(database: Database): Promise<IndexBuildResult> {
  const total: IndexBuildResult = { built: 0, failed: 0 };
  for (const owner of ownersOf(database)) {
    const indexes = await findMissing(owner);
    if (indexes.length === 0) continue;
    const { collectionName } = owner.collection;
    logger.info(
      `[indexes] ${collectionName}: building ${indexes.length} (${indexes.map(nameOf).join(', ')})`,
    );
    const { built, failed } = await build({ owner, indexes });
    logger.info(`[indexes] ${collectionName}: ${built} built, ${failed} not built`);
    total.built += built;
    total.failed += failed;
  }
  logger.info(
    total.built + total.failed === 0
      ? '[indexes] No index is missing.'
      : `[indexes] Done: ${total.built} built, ${total.failed} not built.`,
  );
  return total;
}
