import { isDeepStrictEqual } from 'node:util';
import type {
  Collection,
  IndexDescriptionInfo,
  CreateIndexesOptions,
  IndexSpecification,
} from 'mongodb';
import logger from '~/config/winston';

interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitter?: boolean;
  retryableErrors?: string[];
  onRetry?: (error: Error, attempt: number, delayMs: number) => void;
  /** When false, suppresses the permanent-failure error log so callers that handle the error log once. */
  logPermanentFailure?: boolean;
  /** When false, lets the caller handle code 13/85/8000 inspection instead of listing indexes here. */
  acceptExistingOnConflict?: boolean;
}

/**
 * What Amazon DocumentDB answers when two servers create the same index in the same instant.
 * The second text can also mean a lasting name clash, so both get the limited attempts of
 * `retryWithBackoff` rather than the open wait for a running build.
 */
const SAME_INDEX_RACES = [
  'Non-unique',
  'internal namespace name generated from requested index is same',
];

const DEFAULT_OPTIONS: Required<Omit<RetryOptions, 'onRetry'>> = {
  maxAttempts: 5,
  baseDelayMs: 100,
  maxDelayMs: 10_000,
  jitter: true,
  retryableErrors: [
    'deadlock',
    'lock timeout',
    'write conflict',
    'ECONNRESET',
    ...SAME_INDEX_RACES,
  ],
  logPermanentFailure: true,
  acceptExistingOnConflict: true,
};

/**
 * Executes an async operation with exponential backoff + jitter retry
 * on transient errors (deadlocks, connection resets, lock timeouts).
 *
 * Designed for FerretDB/DocumentDB operations where concurrent index
 * creation or bulk writes can trigger PostgreSQL-level deadlocks.
 */
export async function retryWithBackoff<T>(
  operation: () => Promise<T>,
  label: string,
  options: RetryOptions = {},
): Promise<T> {
  const {
    maxAttempts = DEFAULT_OPTIONS.maxAttempts,
    baseDelayMs = DEFAULT_OPTIONS.baseDelayMs,
    maxDelayMs = DEFAULT_OPTIONS.maxDelayMs,
    jitter = DEFAULT_OPTIONS.jitter,
    retryableErrors = DEFAULT_OPTIONS.retryableErrors,
    logPermanentFailure = true,
  } = options;

  /** Negated comparisons, so a NaN option is rejected rather than skipping every attempt. */
  if (!(maxAttempts >= 1) || !(baseDelayMs >= 0) || !(maxDelayMs >= 0)) {
    throw new Error(
      `[retryWithBackoff] Invalid options: maxAttempts must be >= 1, delays must be non-negative`,
    );
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (err: unknown) {
      const message = (err as Error)?.message ?? String(err);
      const isRetryable = retryableErrors.some((pattern) =>
        message.toLowerCase().includes(pattern.toLowerCase()),
      );

      if (!isRetryable || attempt === maxAttempts) {
        if (logPermanentFailure) {
          logger.error(
            `[retryWithBackoff] ${label} failed permanently after ${attempt} attempt(s): ${message}`,
          );
        }
        throw err;
      }

      const exponentialDelay = baseDelayMs * Math.pow(2, attempt - 1);
      const jitterMs = jitter ? Math.random() * baseDelayMs : 0;
      const delayMs = Math.min(exponentialDelay + jitterMs, maxDelayMs);

      logger.warn(
        `[retryWithBackoff] ${label} attempt ${attempt}/${maxAttempts} failed (${message}), retrying in ${Math.round(delayMs)}ms`,
      );

      if (options.onRetry) {
        const normalizedError = err instanceof Error ? err : new Error(String(err));
        options.onRetry(normalizedError, attempt, delayMs);
      }

      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error(
    `[retryWithBackoff] ${label} exhausted ${maxAttempts} attempt(s) without an outcome`,
  );
}

type DeclaredIndexOptions = {
  unique?: boolean | [true, string];
  sparse?: boolean;
  expireAfterSeconds?: number;
  partialFilterExpression?: object;
  collation?: object;
};

type DeclaredIndex = [keys: object, options?: DeclaredIndexOptions];

export interface IndexedModel {
  createIndexes: () => Promise<unknown>;
  init?: () => Promise<unknown>;
  modelName: string;
  /** What `createIndexes` builds and where, for a process that only checks that it is there. */
  schema?: { indexes: () => DeclaredIndex[] };
  collection?: Pick<Collection, 'listIndexes'>;
}

/** An index is not there, in a process that may not build it. */
export class MissingIndexError extends Error {
  readonly code = 'INDEX_MISSING';

  constructor(
    readonly modelName: string,
    readonly indexes: string[],
  ) {
    super(`${modelName} has no index ${indexes.join(', ')}`);
    this.name = 'MissingIndexError';
  }
}

let checksOnly = false;

/**
 * Has this process check indexes where it would build them, because its database login may not
 * build any. Another process builds them first (`buildRunStorage`).
 */
export function checkIndexesOnly(only = true): void {
  checksOnly = only;
}

/** Whether this process leaves indexes as they are. */
export const leavesIndexes = (): boolean => checksOnly;

const NAMESPACE_NOT_FOUND = 26;
const PERMANENT_INDEX_CODES = new Set([13, 67, 85, 86, 303]);
const TRANSIENT_TOPOLOGY_CODES = new Set([
  6, 7, 89, 91, 189, 9001, 10107, 11600, 11602, 13435, 13436,
]);
const TRANSIENT_NETWORK_NAMES = new Set([
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoServerSelectionError',
  'MongoPoolClearedError',
  'PoolClearedOnNetworkError',
]);
const TRANSIENT_ERROR_LABELS = ['RetryableWriteError', 'ResetPool', 'PoolRequestedRetry'];
const CLOSED_CLIENT_NAMES = new Set([
  'MongoClientClosedError',
  'MongoNotConnectedError',
  'MongoTopologyClosedError',
]);
const warnedTtlDiffs = new Set<string>();

type CommandDb = { command: (cmd: Record<string, unknown>) => Promise<Record<string, unknown>> };
type InspectableCollection = Pick<Collection, 'listIndexes'> & {
  collectionName?: string;
  db?: CommandDb;
  conn?: { db?: CommandDb };
};

/** True when MongoDB/Atlas rejected an index command for lack of authorization. */
export function isUnauthorizedIndexError(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return (
    code === 13 ||
    (code === 8000 &&
      typeof message === 'string' &&
      /not authorized|not allowed|unauthorized/i.test(message))
  );
}

/** True when `createIndex` failed for a permanent reason (auth, invalid/conflicting spec, limit). */
export function isPermanentIndexError(error: unknown): boolean {
  const { code } = (error ?? {}) as { code?: unknown };
  return (
    (typeof code === 'number' && PERMANENT_INDEX_CODES.has(code)) || isUnauthorizedIndexError(error)
  );
}

/** True when a failover, shutdown, or transient network blip interrupted an index command. */
export function isTransientTopologyError(error: unknown): boolean {
  if (typeof error !== 'object' || error == null) return false;
  const err = error as {
    name?: unknown;
    code?: unknown;
    hasErrorLabel?: (label: string) => boolean;
    errorLabels?: unknown;
  };
  if (typeof err.name === 'string' && TRANSIENT_NETWORK_NAMES.has(err.name)) return true;
  if (typeof err.code === 'number' && TRANSIENT_TOPOLOGY_CODES.has(err.code)) return true;
  if (typeof err.hasErrorLabel === 'function') {
    return TRANSIENT_ERROR_LABELS.some((label) => err.hasErrorLabel!(label));
  }
  return (
    Array.isArray(err.errorLabels) &&
    err.errorLabels.some((label) => TRANSIENT_ERROR_LABELS.includes(label as string))
  );
}

const isPermissionOrNameConflict = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === 85 || isUnauthorizedIndexError(error);

/** Whether a completed index satisfies the declared keys and enforcement options. */
export function servesIndex(
  found: IndexDescriptionInfo,
  keys: object,
  options: DeclaredIndexOptions = {},
  modelName?: string,
): boolean {
  if (
    found.hidden === true ||
    !found.key ||
    typeof found.key !== 'object' ||
    !isDeepStrictEqual(Object.entries(found.key), Object.entries(keys)) ||
    (Boolean(options.unique) && found.unique !== true) ||
    Boolean(found.sparse) !== Boolean(options.sparse) ||
    !isDeepStrictEqual(found.partialFilterExpression, options.partialFilterExpression)
  ) {
    return false;
  }
  /** Compare collation only when the index declares one; collections may have a default collation. */
  if (options.collation != null) {
    const foundCollation = found.collation as Record<string, unknown> | undefined;
    if (
      foundCollation == null ||
      !Object.entries(options.collation).every(([k, v]) => isDeepStrictEqual(foundCollation[k], v))
    ) {
      return false;
    }
  }
  if (options.expireAfterSeconds == null) return found.expireAfterSeconds == null;
  if (typeof found.expireAfterSeconds !== 'number') return false;
  if (found.expireAfterSeconds !== options.expireAfterSeconds) {
    const key = `${modelName ?? ''}:${JSON.stringify(keys)}:${found.expireAfterSeconds}:${options.expireAfterSeconds}`;
    if (!warnedTtlDiffs.has(key)) {
      warnedTtlDiffs.add(key);
      logger.warn(
        `[indexes] ${modelName ?? 'collection'} TTL index ${JSON.stringify(keys)} has expireAfterSeconds=${found.expireAfterSeconds} in the database (configured ${options.expireAfterSeconds}); treating as ready`,
      );
    }
  }
  return true;
}

/** The indexes of a collection, none where it is not there yet. */
export async function readIndexes(
  collection: Pick<Collection, 'listIndexes'>,
): Promise<IndexDescriptionInfo[]> {
  try {
    return await collection.listIndexes().toArray();
  } catch (error) {
    if ((error as { code?: number }).code === NAMESPACE_NOT_FOUND) return [];
    throw error;
  }
}

/** Completed indexes only where the server reports in-progress builds through `listIndexes`. */
async function readCompletedIndexes(
  collection: InspectableCollection,
): Promise<IndexDescriptionInfo[]> {
  const db = collection.db ?? collection.conn?.db;
  const name = collection.collectionName;
  if (db && typeof db.command === 'function' && name) {
    for (const flag of ['includeIndexBuildInfo', 'includeBuildUUIDs'] as const) {
      try {
        const { cursor } = (await db.command({ listIndexes: name, [flag]: true })) as {
          cursor?: { id?: unknown; firstBatch?: Record<string, unknown>[] };
        };
        const done = cursor?.id == null || Number(cursor.id) === 0;
        if (cursor && Array.isArray(cursor.firstBatch) && done) {
          return flag === 'includeIndexBuildInfo'
            ? cursor.firstBatch
                .filter((e) => e.indexBuildInfo == null)
                .map((e) => (e.spec ?? e) as IndexDescriptionInfo)
            : (cursor.firstBatch.filter(
                (e) => e.buildUUID == null,
              ) as unknown as IndexDescriptionInfo[]);
        }
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        const errName = (error as { name?: unknown } | null)?.name;
        if (code === NAMESPACE_NOT_FOUND) return [];
        if (
          isUnauthorizedIndexError(error) ||
          isTransientTopologyError(error) ||
          (typeof errName === 'string' && CLOSED_CLIENT_NAMES.has(errName))
        ) {
          throw error;
        }
        continue;
      }
    }
  }
  return readIndexes(collection);
}

/** The declared indexes that the database does not have, by their keys. */
export async function findMissingIndexes(model: IndexedModel): Promise<string[]> {
  const { schema, collection, modelName } = model;
  if (!schema || !collection) throw new Error(`The indexes of ${modelName} cannot be checked`);
  const found = await readCompletedIndexes(collection as InspectableCollection);
  return schema
    .indexes()
    .filter(
      ([keys, options]) =>
        !found.some((existing) => servesIndex(existing, keys, options, modelName)),
    )
    .map(([keys]) => JSON.stringify(keys));
}

/** Builds the indexes of a model once, or checks them where this process may not build any. */
export async function settleIndexes(model: IndexedModel, acceptExisting = true): Promise<void> {
  if (!checksOnly) {
    try {
      await model.createIndexes();
      return;
    } catch (error) {
      if (acceptExisting && isPermissionOrNameConflict(error) && model.schema && model.collection) {
        const missing = await findMissingIndexes(model).catch((checkError: unknown) => {
          if (isTransientTopologyError(checkError)) throw checkError;
          return null;
        });
        if (missing !== null && missing.length === 0) return;
      }
      throw error;
    }
  }
  const missing = await findMissingIndexes(model);
  if (missing.length > 0) throw new MissingIndexError(model.modelName, missing);
}

export interface IndexBuildOptions extends RetryOptions {
  /** Interval between attempts while another build holds the collection. */
  peerBuildPollMs?: number;
  /** Longest wait for another build to finish; unbounded when omitted. */
  peerBuildDeadlineMs?: number;
}

/** Amazon DocumentDB rejects a createIndex that arrives while another build on the
 * same collection is running (code 40333), where MongoDB would serialize it. */
const INDEX_BUILD_ALREADY_IN_PROGRESS = 40333;
const INDEX_BUILD_IN_PROGRESS_MESSAGE = 'index build in progress';
const DEFAULT_PEER_BUILD_POLL_MS = 5_000;

export function isIndexBuildInProgress(error: unknown): boolean {
  const candidate = error as { code?: number; message?: string } | null;
  if (candidate?.code === INDEX_BUILD_ALREADY_IN_PROGRESS) {
    return true;
  }
  return (candidate?.message ?? '').toLowerCase().includes(INDEX_BUILD_IN_PROGRESS_MESSAGE);
}

/** Whether another server's work on the same collection refused this build, so that it is worth another try. */
export function isIndexBuildOvertaken(error: Error): boolean {
  return (
    isIndexBuildInProgress(error) || SAME_INDEX_RACES.some((text) => error.message.includes(text))
  );
}

/**
 * Mongoose starts every compiled model's automatic index build in the background
 * as soon as its connection opens. An explicit build issued while that one is
 * still running is a second concurrent build of the same collection, which
 * single-build engines reject outright. Letting the automatic build settle first
 * keeps the two from overlapping; if it failed, the explicit build below is the
 * retry, so its outcome is deliberately ignored here.
 */
async function settleAutomaticIndexBuild(model: IndexedModel): Promise<void> {
  if (model.init == null) {
    return;
  }
  await model.init().catch(() => undefined);
}

/**
 * Runs one index build, waiting while another process (a peer replica booting
 * the same release) holds the collection's single index build slot. A peer's
 * build time is data-dependent, so the wait polls rather than backs off: the
 * caller cannot become ready without the index, and giving up only restarts it
 * into the same wait. The deadline counts from the first conflict rather than
 * from the first attempt — a builder that admits one long build before
 * reporting another's conflict has not been waiting on anyone yet, so it always
 * gets a rerun. Every other error propagates at once.
 */
async function buildWhenCollectionFree<T>(
  build: () => Promise<T>,
  label: string,
  options: IndexBuildOptions,
): Promise<T> {
  const pollMs = options.peerBuildPollMs ?? DEFAULT_PEER_BUILD_POLL_MS;
  let waitingSince: number | undefined;
  for (;;) {
    try {
      return await build();
    } catch (error: unknown) {
      if (!isIndexBuildInProgress(error)) {
        throw error;
      }
      if (waitingSince == null) {
        waitingSince = Date.now();
      }
      const elapsedMs = Date.now() - waitingSince;
      if (options.peerBuildDeadlineMs != null && elapsedMs >= options.peerBuildDeadlineMs) {
        throw error;
      }
      logger.warn(
        `[buildIndexWithRetry] ${label} is waiting for another index build on the collection to finish (${Math.round(elapsedMs / 1000)}s elapsed, next attempt in ${pollMs}ms)`,
      );
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}

/**
 * Runs an index build with peer-build polling and transient-error retry, for a
 * caller that holds a raw driver collection or a third-party builder rather
 * than a Mongoose model. `build` is re-invoked until it settles, so it must be
 * idempotent — which every `createIndex` of an existing spec is.
 * Use this (or `createIndexesWithRetry`) instead of a raw `createIndex` on
 * FerretDB or DocumentDB; the static guard in `methods/documentdb.spec.ts`
 * rejects a raw call outside this module.
 */
export async function buildIndexWithRetry<T>(
  build: () => Promise<T>,
  label: string,
  options: IndexBuildOptions = {},
): Promise<T> {
  return await retryWithBackoff(
    () => buildWhenCollectionFree(build, label, options),
    label,
    options,
  );
}

/**
 * One index of a raw driver collection, in the shape `createIndexGate` builds. Its `createIndexes`
 * is a raw call, so only the gate or the helpers here run it.
 */
export function collectionIndex(
  name: string,
  collection: () => Pick<Collection, 'createIndex' | 'listIndexes'>,
  keys: IndexSpecification & object,
  options?: CreateIndexesOptions,
): IndexedModel {
  return {
    modelName: name,
    createIndexes: () => collection().createIndex(keys, options),
    schema: { indexes: () => [[keys, options]] },
    get collection() {
      return collection();
    },
  };
}

/**
 * Creates all indexes for a Mongoose model with deadlock retry.
 * Use this instead of raw `model.createIndexes()` on FerretDB or DocumentDB.
 */
export async function createIndexesWithRetry(
  model: IndexedModel,
  options: IndexBuildOptions = {},
): Promise<void> {
  const acceptExisting = options.acceptExistingOnConflict !== false;
  await settleAutomaticIndexBuild(model);
  await buildIndexWithRetry(
    () => settleIndexes(model, acceptExisting),
    `createIndexes(${model.modelName})`,
    options,
  );
}
