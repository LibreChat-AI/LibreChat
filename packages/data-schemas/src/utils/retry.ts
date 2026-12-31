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

type DeclaredIndex = [keys: object, options?: { unique?: boolean | [true, string] }];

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

/** MongoDB's code for a collection that is not there yet. */
const NAMESPACE_NOT_FOUND = 26;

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

/** The declared indexes that the database does not have, by their keys. */
export async function findMissingIndexes(model: IndexedModel): Promise<string[]> {
  const { schema, collection, modelName } = model;
  if (!schema || !collection) throw new Error(`The indexes of ${modelName} cannot be checked`);
  const found = await readIndexes(collection);
  const present = new Map(found.map(({ key, unique }) => [JSON.stringify(key), unique === true]));
  return schema
    .indexes()
    .map(([keys, options]) => ({ keys: JSON.stringify(keys), unique: Boolean(options?.unique) }))
    .filter(({ keys, unique }) => !present.has(keys) || (unique && !present.get(keys)))
    .map(({ keys }) => keys);
}

/** Builds the indexes of a model once, or checks them where this process may not build any. */
export async function settleIndexes(model: IndexedModel): Promise<void> {
  if (!checksOnly) {
    await model.createIndexes();
    return;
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
  await settleAutomaticIndexBuild(model);
  await buildIndexWithRetry(
    () => settleIndexes(model),
    `createIndexes(${model.modelName})`,
    options,
  );
}
