import _ from 'lodash';
import { randomUUID } from 'crypto';
import { parseTextParts } from 'librechat-data-provider';
import { MeiliSearch, MeiliSearchTimeOutError } from 'meilisearch';
import type {
  CallbackWithoutResultAndOptionalError,
  QueryFilter,
  Document,
  Schema,
  Query,
  Types,
  Model,
} from 'mongoose';
import type { SearchResponse, SearchParams, Index, MeiliSearchErrorInfo } from 'meilisearch';
import type { IConversation, IMessage } from '~/types';
import { buildRetentionVisibilityFilter, legacyPermanentExpirationFilter } from '~/utils/retention';
import { allowsLegacyProjection, legacySearchWithheldFilter } from '~/common/legacySearch';
import { shortenStoredErrors } from '~/utils/requestErrors';
import { runAfterTransaction } from '~/utils/postCommit';
import { tenantStorage } from '~/config/tenantContext';
import logger from '~/config/meiliLogger';

/** Internal per-query bypass for writes to non-searchable bookkeeping fields. A WeakSet keeps
 * this marker out of driver options and stored data. Other model middleware still runs. */
const queriesWithoutMeiliIndexing = new WeakSet<object>();
export function withoutMeiliIndexing<T extends object>(query: T): T {
  queriesWithoutMeiliIndexing.add(query);
  return query;
}

interface MongoMeiliOptions {
  host: string;
  apiKey: string;
  indexName: string;
  primaryKey: string;
  mongoose: typeof import('mongoose');
  syncBatchSize?: number;
  syncDelayMs?: number;
  taskWaitTimeoutMs?: number;
  /** Documents carrying this path remain in MongoDB but are excluded from search. */
  excludeFromIndexPath?: string;
}

interface MeiliIndexable {
  [key: string]: unknown;
  _meiliIndex?: boolean;
  _meiliIndexAttempted?: boolean;
  _meiliIndexVersion?: string;
  _meiliIndexSchemaVersion?: number;
  _meiliCleanupVersion?: number;
}

interface SyncProgress {
  lastSyncedId?: string;
  totalProcessed: number;
  totalDocuments: number;
  pendingIndexing: number;
  pendingCleanup: number;
  isComplete: boolean;
}

interface _DocumentWithMeiliIndex extends Document {
  _meiliIndex?: boolean;
  _meiliIndexAttempted?: boolean;
  _meiliIndexVersion?: string;
  _meiliIndexSchemaVersion?: number;
  _meiliCleanupVersion?: number;
  isTemporary?: boolean;
  expiredAt?: Date | null;
  preprocessObjectForIndex?: () => Record<string, unknown>;
  addObjectToMeili?: (next: CallbackWithoutResultAndOptionalError) => Promise<void>;
  updateObjectToMeili?: (next: CallbackWithoutResultAndOptionalError) => Promise<void>;
  deleteObjectFromMeili?: (next: CallbackWithoutResultAndOptionalError) => Promise<void>;
  postSaveHook?: (next: CallbackWithoutResultAndOptionalError) => Promise<void>;
  postUpdateHook?: (next: CallbackWithoutResultAndOptionalError) => Promise<void> | void;
  postRemoveHook?: (next: CallbackWithoutResultAndOptionalError) => Promise<void> | void;
}

export type DocumentWithMeiliIndex = _DocumentWithMeiliIndex & IConversation & Partial<IMessage>;

export const MEILI_INTERNAL_FIELDS = [
  '_meiliIndex',
  '_meiliIndexAttempted',
  '_meiliIndexVersion',
  '_meiliIndexSchemaVersion',
  '_meiliCleanupVersion',
] as const;

export interface BulkMeiliWriteStamp {
  _meiliIndex: false;
  _meiliIndexAttempted: true;
  _meiliIndexVersion: string;
}

export interface SchemaWithMeiliMethods extends Model<DocumentWithMeiliIndex> {
  prepareBulkMeiliWrite(): BulkMeiliWriteStamp | null;
  enqueueBulkMeiliSync(version: string, primaryKeys: readonly string[]): void;
  syncWithMeili(): Promise<void>;
  getSyncProgress(): Promise<SyncProgress>;
  processSyncBatch(
    index: Index<MeiliIndexable>,
    documents: Array<Record<string, unknown> & { _id: Types.ObjectId }>,
  ): Promise<void>;
  cleanupExcludedMeiliIndex(scope?: { user: string; conversationId: string }): Promise<void>;
  cleanupMeiliIndex(
    index: Index<MeiliIndexable>,
    primaryKey: string,
    batchSize: number,
    delayMs: number,
  ): Promise<void>;
  cleanupOwnerlessMeiliIndex(): Promise<void>;
  cleanupExpiredMeiliIndex(limit: number, fence: () => Promise<boolean>): Promise<void>;
  setMeiliIndexSettings(settings: Record<string, unknown>): Promise<unknown>;
  meiliSearch(
    q: string,
    params?: SearchParams,
    populate?: boolean,
  ): Promise<SearchResponse<MeiliIndexable, Record<string, unknown>>>;
}

// Environment flags
/**
 * Flag to indicate if search is enabled based on environment variables.
 */
const searchEnabled = process.env.SEARCH != null && process.env.SEARCH.toLowerCase() === 'true';

/**
 * Flag to indicate if MeiliSearch is enabled based on required environment variables.
 */
const meiliEnabled =
  process.env.MEILI_HOST != null && process.env.MEILI_MASTER_KEY != null && searchEnabled;

/**
 * Get sync configuration from environment variables
 */
const getSyncConfig = () => ({
  batchSize: parseInt(process.env.MEILI_SYNC_BATCH_SIZE || '100', 10),
  delayMs: parseInt(process.env.MEILI_SYNC_DELAY_MS || '100', 10),
});

const hasSchemaPath = (schema: Schema, path: string): boolean =>
  Object.prototype.hasOwnProperty.call(schema.obj, path);

/** Bump when the indexed document shape or projection changes. */
export const MEILI_INDEX_SCHEMA_VERSION = 1;

const explicitTemporaryFlagKey = 'meiliExplicitTemporaryFlag';
const previouslyIndexedFlagKey = 'meiliPreviouslyIndexed';
const meiliCleanupVersion = 1;
const meiliRequestTimeoutMs = 10_000;
const meiliDefaultTaskWaitTimeoutMs = 60_000;
const meiliTaskWaitIntervalMs = 100;
const meiliTaskWaitMaxIntervalMs = 1_000;
const meiliWriteMaxAttempts = 3;
const meiliRetryBaseDelayMs = 250;
const meiliVersionReconcileMaxAttempts = 3;
// Additive metadata: leave the schema marker unchanged to avoid a full reindex.
const expiryField = '_retentionExpiresAt';
/** Matches documents indexed before `user` joined the projection. */
const ownerlessFilter = 'user NOT EXISTS OR user IS NULL OR user IS EMPTY';
const completeDetachedOperation: CallbackWithoutResultAndOptionalError = () => undefined;

class MeiliTaskFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MeiliTaskFailedError';
  }
}

const isMeiliTimeoutError = (error: unknown): boolean =>
  (typeof MeiliSearchTimeOutError === 'function' && error instanceof MeiliSearchTimeOutError) ||
  (error instanceof Error && error.name === 'MeiliSearchTimeOutError');

const parsePositiveInt = (value: unknown): number | undefined => {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
};

const getTaskWaitTimeoutMs = (overrideMs?: number): number =>
  parsePositiveInt(overrideMs) ??
  parsePositiveInt(process.env.MEILI_TASK_WAIT_TIMEOUT_MS) ??
  meiliDefaultTaskWaitTimeoutMs;

const createTaskTimeoutError = (timeoutMs: number, taskUid: number): Error => {
  const message = `timeout of ${timeoutMs}ms has exceeded on process ${taskUid} when waiting a task to be resolved.`;
  if (typeof MeiliSearchTimeOutError === 'function') {
    return new MeiliSearchTimeOutError(message);
  }
  const error = new Error(message);
  error.name = 'MeiliSearchTimeOutError';
  return error;
};

const waitForMeiliTask = async (
  client: MeiliSearch,
  taskUid: number,
  timeoutMs: number,
): Promise<Awaited<ReturnType<MeiliSearch['waitForTask']>>> => {
  const startedAt = Date.now();
  let accountedMs = 0;
  let intervalMs = meiliTaskWaitIntervalMs;
  let chunks = 0;

  while (true) {
    const elapsedMs = Math.max(Date.now() - startedAt, accountedMs);
    const remainingMs = timeoutMs - elapsedMs;
    if (remainingMs <= 0) {
      throw createTaskTimeoutError(timeoutMs, taskUid);
    }

    const chunkTimeoutMs = Math.min(remainingMs, meiliRequestTimeoutMs);
    chunks += 1;
    try {
      return await client.waitForTask(taskUid, {
        timeOutMs: chunkTimeoutMs,
        intervalMs: Math.min(intervalMs, chunkTimeoutMs),
      });
    } catch (error) {
      if (!isMeiliTimeoutError(error)) {
        throw error;
      }
      accountedMs = Math.max(Date.now() - startedAt, accountedMs + chunkTimeoutMs);
      if (accountedMs >= timeoutMs) {
        throw chunks === 1 ? error : createTaskTimeoutError(timeoutMs, taskUid);
      }
      intervalMs = Math.min(intervalMs * 2, meiliTaskWaitMaxIntervalMs);
    }
  }
};

const retryDetachedMeiliWrite = async (
  submit: () => Promise<{ taskUid: number } | null>,
  wait: (taskUid: number) => Promise<void>,
  context: string,
): Promise<void> => {
  let lastError: unknown;
  for (let attempt = 0; attempt < meiliWriteMaxAttempts; attempt++) {
    let enqueued: { taskUid: number } | null;
    try {
      enqueued = await submit();
    } catch (error) {
      lastError = error;
      if (attempt + 1 < meiliWriteMaxAttempts) {
        logger.warn(`${context} Retrying detached Meili write`, error);
        await new Promise((resolve) =>
          setTimeout(resolve, meiliRetryBaseDelayMs * Math.pow(2, attempt)),
        );
        continue;
      }
      throw lastError;
    }

    if (enqueued == null) {
      return;
    }

    try {
      await wait(enqueued.taskUid);
      return;
    } catch (error) {
      if (!(error instanceof MeiliTaskFailedError)) {
        throw error;
      }
      lastError = error;
      if (attempt + 1 < meiliWriteMaxAttempts) {
        logger.warn(`${context} Retrying detached Meili write`, error);
        await new Promise((resolve) =>
          setTimeout(resolve, meiliRetryBaseDelayMs * Math.pow(2, attempt)),
        );
      }
    }
  }
  throw lastError;
};

type DetachedOperation = () => Promise<void> | void;

const createDetachedMeiliRunner = () => {
  const pending = new Map<string, { settled: Promise<void>; refreshKey?: string }>();

  return (
    key: string,
    operation: DetachedOperation,
    context: string,
    refreshKey?: string,
  ): void => {
    const previous = pending.get(key);
    // A queued refresh reads the latest committed state when it starts. Coalesce
    // only adjacent refreshes for the same document and read scope.
    if (refreshKey !== undefined && previous?.refreshKey === refreshKey) {
      return;
    }

    const run = () => {
      const entry = pending.get(key);
      if (entry?.settled === settled) {
        entry.refreshKey = undefined;
      }
      return operation();
    };
    const settled = (previous?.settled ?? Promise.resolve())
      .then(run)
      .catch((error) => {
        logger.error(context, error);
      })
      .finally(() => {
        if (pending.get(key)?.settled === settled) {
          pending.delete(key);
        }
      });
    pending.set(key, { settled, refreshKey });
  };
};

// Match query equality on legacy arrays as well as scalar fields.
const matchesFlag = (field: string, value: boolean | number) => ({
  $cond: [
    { $isArray: field },
    { $in: [value, field] },
    { $eq: [{ $ifNull: [field, null] }, value] },
  ],
});

const buildRetentionIndexableQuery = (schema: Schema): QueryFilter<unknown> => {
  if (hasSchemaPath(schema, 'isTemporary')) {
    return buildRetentionVisibilityFilter();
  }
  if (hasSchemaPath(schema, 'expiredAt')) {
    return legacyPermanentExpirationFilter();
  }
  return {};
};

const buildIndexableQuery = (
  schema: Schema,
  excludeFromIndexPath?: string,
): QueryFilter<unknown> => {
  const retentionFilter = buildRetentionIndexableQuery(schema);

  if (excludeFromIndexPath == null) {
    return retentionFilter;
  }

  return {
    $and: [retentionFilter, { [excludeFromIndexPath]: { $exists: false } }],
  };
};

/**
 * Excluded documents that may still hold a Meili entry. The legacy branch matches a
 * `_meiliCleanupVersion` that is absent or null, written as a null equality rather than
 * `$exists: false` so `meili_excluded_legacy_cleanup_v4` can serve it: a partial index
 * accepts null equality and rejects `$exists: false`, and the planner only reaches a
 * partial index through a predicate that implies its filter.
 */
export const buildExcludedIndexedQuery = (
  excludeFromIndexPath?: string,
): QueryFilter<unknown> | null => {
  if (excludeFromIndexPath == null) {
    return null;
  }

  return {
    [excludeFromIndexPath]: { $exists: true },
    $or: [
      { _meiliIndex: true },
      { _meiliIndexAttempted: true },
      { _meiliIndex: false, _meiliCleanupVersion: null },
    ],
  };
};

const isExcludedFromIndex = (doc: DocumentWithMeiliIndex, excludeFromIndexPath?: string): boolean =>
  excludeFromIndexPath != null && !_.isNil(_.get(doc, excludeFromIndexPath));

const hasActiveExpiration = (expiredAt?: Date | null): boolean =>
  _.isNil(expiredAt) || new Date(expiredAt).getTime() > Date.now();

/**
 * `isTemporary` defaults to `false` on the schema, so hydrated legacy documents
 * can appear non-temporary even when the field is absent from MongoDB. `$isDefault`
 * lets us distinguish that schema default from an explicit stored flag, and
 * `$locals` carries the pre-save answer into post hooks after Mongoose mutates
 * document state.
 */
const hasExplicitTemporaryFlag = (doc: DocumentWithMeiliIndex): boolean =>
  typeof doc.$locals?.[explicitTemporaryFlagKey] === 'boolean'
    ? (doc.$locals[explicitTemporaryFlagKey] as boolean)
    : doc.isTemporary != null && !doc.$isDefault('isTemporary');

const captureExplicitTemporaryFlag = (doc: DocumentWithMeiliIndex): void => {
  doc.$locals[explicitTemporaryFlagKey] = doc.isTemporary != null && !doc.$isDefault('isTemporary');
};

/**
 * Index only retained non-temporary records whose flag was explicitly stored,
 * plus legacy permanent records that have no retention deadline. Legacy records
 * with an expiration are treated as temporary and stay out of search.
 */
const isIndexableDocument = (doc: DocumentWithMeiliIndex, excludeFromIndexPath?: string): boolean =>
  !isExcludedFromIndex(doc, excludeFromIndexPath) &&
  ((doc.isTemporary === false &&
    hasExplicitTemporaryFlag(doc) &&
    hasActiveExpiration(doc.expiredAt)) ||
    (!hasExplicitTemporaryFlag(doc) && _.isNil(doc.expiredAt)));

/**
 * Validates the required options for configuring the mongoMeili plugin.
 */
const validateOptions = (options: Partial<MongoMeiliOptions>): void => {
  const requiredKeys: (keyof MongoMeiliOptions)[] = ['host', 'apiKey', 'indexName', 'primaryKey'];
  requiredKeys.forEach((key) => {
    if (!options[key]) {
      throw new Error(`Missing mongoMeili Option: ${key}`);
    }
  });
};

/**
 * Helper function to process documents in batches with rate limiting
 */
const processBatch = async <T>(
  items: T[],
  batchSize: number,
  delayMs: number,
  processor: (batch: T[]) => Promise<void>,
): Promise<void> => {
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    await processor(batch);

    // Add delay between batches to prevent overwhelming resources
    if (i + batchSize < items.length && delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
};

/**
 * Factory function to create a MeiliMongooseModel class which extends a Mongoose model.
 * This class contains static and instance methods to synchronize and manage the MeiliSearch index
 * corresponding to the MongoDB collection.
 *
 * @param config - Configuration object.
 * @param config.index - The MeiliSearch index object.
 * @param config.attributesToIndex - List of attributes to index.
 * @param config.primaryKey - The primary key field for MeiliSearch document operations.
 * @param config.syncOptions - Sync configuration options.
 * @returns A class definition that will be loaded into the Mongoose schema.
 */
const createMeiliMongooseModel = ({
  mongoose,
  client,
  index,
  getIndexableQuery,
  getExcludedIndexedQuery,
  protectMessages,
  excludeFromIndexPath,
  attributesToIndex,
  primaryKey,
  syncOptions,
  taskWaitTimeoutMs,
  runDetachedMeiliOperation,
  getOperationKey,
}: {
  mongoose: typeof import('mongoose');
  client: MeiliSearch;
  index: Index<MeiliIndexable>;
  getIndexableQuery: () => QueryFilter<unknown>;
  getExcludedIndexedQuery: () => QueryFilter<unknown> | null;
  protectMessages: boolean;
  excludeFromIndexPath?: string;
  attributesToIndex: string[];
  primaryKey: string;
  syncOptions: { batchSize: number; delayMs: number };
  taskWaitTimeoutMs?: number;
  runDetachedMeiliOperation: ReturnType<typeof createDetachedMeiliRunner>;
  getOperationKey: (doc: DocumentWithMeiliIndex) => string;
}) => {
  const syncConfig = { ...getSyncConfig(), ...syncOptions };
  const protectionFields = protectMessages ? ['privacyRevision', 'finish_reason'] : [];
  const hasExpiry = attributesToIndex.includes('expiredAt');
  const selection = [
    ...attributesToIndex,
    ...protectionFields,
    '+_meiliIndex',
    '+_meiliIndexAttempted',
    '+_meiliIndexVersion',
    '+_meiliIndexSchemaVersion',
    'isTemporary',
    'unfinished',
    ...(excludeFromIndexPath == null ? [] : [`+${excludeFromIndexPath}`]),
  ].join(' ');
  let expiryReady = false;

  const waitForTask = async (
    taskUid: number,
    options: {
      label?: string;
      timeoutMs?: number;
      ignoreIndexNotFound?: boolean;
    } = {},
  ): Promise<void> => {
    const {
      label = 'Meili cleanup task',
      timeoutMs = getTaskWaitTimeoutMs(taskWaitTimeoutMs),
      ignoreIndexNotFound = false,
    } = options;
    try {
      const task = await waitForMeiliTask(client, taskUid, timeoutMs);
      const taskError = task.error as MeiliSearchErrorInfo | null | undefined;
      if (
        task.status !== 'succeeded' &&
        !(ignoreIndexNotFound && taskError?.code === 'index_not_found')
      ) {
        throw new MeiliTaskFailedError(`${label} ${taskUid} ended with ${task.status}`);
      }
    } catch (error) {
      if (ignoreIndexNotFound && (error as { code?: string })?.code === 'index_not_found') {
        return;
      }
      throw error;
    }
  };

  function projectExpiry(object: Record<string, unknown>): Record<string, unknown> {
    const expiredAt = object.expiredAt;
    delete object.expiredAt;
    if (expiredAt instanceof Date || typeof expiredAt === 'string') {
      const deadline = new Date(expiredAt).getTime();
      if (Number.isFinite(deadline)) object[expiryField] = deadline;
    }
    return object;
  }

  function formatObjectForIndex(raw: Record<string, unknown>): Record<string, unknown> {
    const object = _.omitBy(_.pick(raw, attributesToIndex), (_v, k) => k.startsWith('$'));

    if (
      object.conversationId &&
      typeof object.conversationId === 'string' &&
      object.conversationId.includes('|')
    ) {
      object.conversationId = object.conversationId.replace(/\|/g, '--');
    }

    if (object.content && Array.isArray(object.content)) {
      /** Search indexes the full conversational record, steered words included. */
      if (object.content.length > 0 || !object.text) {
        object.text = parseTextParts(object.content, false, { includeSteer: true });
      }
      delete object.content;
    }

    return projectExpiry(object);
  }

  const isNonIndexable = (doc: DocumentWithMeiliIndex): boolean =>
    !isIndexableDocument(doc, excludeFromIndexPath) ||
    Boolean(doc.unfinished) ||
    (protectMessages &&
      !allowsLegacyProjection({
        privacyRevision: doc.privacyRevision,
        finish_reason: doc.finish_reason,
      }));

  const loadLatestDocument = async (
    doc: DocumentWithMeiliIndex,
  ): Promise<DocumentWithMeiliIndex | null> => {
    const model = doc.constructor as Model<DocumentWithMeiliIndex>;
    return await model.findById(doc._id).select(selection).exec();
  };

  const getMeiliDocumentId = (doc: DocumentWithMeiliIndex): string => {
    const raw = String(doc[primaryKey as keyof DocumentWithMeiliIndex]);
    return primaryKey === 'conversationId' && raw.includes('|') ? raw.replace(/\|/g, '--') : raw;
  };

  const retryDeleteDocument = (doc: DocumentWithMeiliIndex, context: string): Promise<void> =>
    retryDetachedMeiliWrite(
      () => index.deleteDocument(getMeiliDocumentId(doc)),
      (taskUid) => waitForTask(taskUid),
      context,
    );

  /**
   * Submit a versioned snapshot and acknowledge only the MongoDB write that
   * produced it. If another replica wins the race, enqueue the latest snapshot
   * after the stale Meili task so task ordering converges on current Mongo data.
   */
  const syncVersionedDocument = async (
    initialDoc: DocumentWithMeiliIndex,
    initialMode: 'add' | 'update',
  ): Promise<void> => {
    let doc = initialDoc;
    let mode = initialMode;

    for (let attempt = 0; attempt < meiliVersionReconcileMaxAttempts; attempt++) {
      const version = doc._meiliIndexVersion;
      if (!version) {
        throw new Error('Missing _meiliIndexVersion for detached Meili write');
      }

      if (isNonIndexable(doc)) {
        await retryDeleteDocument(doc, '[mongoMeili] Failed to remove a non-indexable document.');
        // eslint-disable-next-line no-restricted-syntax -- versioned internal bookkeeping must not re-enter document middleware
        const cleanup = await doc.collection.updateOne(
          { _id: doc._id as Types.ObjectId, _meiliIndexVersion: version },
          {
            $set: { _meiliCleanupVersion: meiliCleanupVersion },
            $unset: { _meiliIndex: '', _meiliIndexAttempted: '' },
          },
        );
        if (cleanup.matchedCount > 0) {
          return;
        }
      } else {
        const object = doc.preprocessObjectForIndex!();
        if (mode === 'update' && doc.expiredAt == null && hasExpiry) {
          // A merge must clear the old deadline when the row becomes permanent.
          object[expiryField] = null;
        }
        await retryDetachedMeiliWrite(
          () =>
            mode === 'update'
              ? index.updateDocuments([object], { primaryKey })
              : index.addDocuments([object], { primaryKey }),
          (taskUid) => waitForTask(taskUid, { label: 'Meili write task' }),
          '[mongoMeili] Failed to submit a document to Meili.',
        );
        // eslint-disable-next-line no-restricted-syntax -- versioned internal bookkeeping must not re-enter document middleware
        const acknowledgement = await doc.collection.updateOne(
          { _id: doc._id as Types.ObjectId, _meiliIndexVersion: version },
          {
            $set: {
              _meiliIndex: true,
              _meiliCleanupVersion: meiliCleanupVersion,
              _meiliIndexSchemaVersion: MEILI_INDEX_SCHEMA_VERSION,
            },
          },
        );
        if (acknowledgement.matchedCount > 0) {
          return;
        }
      }

      const latestDoc = await loadLatestDocument(doc);
      if (!latestDoc) {
        await retryDeleteDocument(
          doc,
          '[mongoMeili] Failed to remove a concurrently deleted document.',
        );
        return;
      }
      doc = latestDoc;
      mode = 'add';
    }

    // eslint-disable-next-line no-restricted-syntax -- versioned internal bookkeeping must not re-enter document middleware
    await doc.collection.updateOne(
      { _id: doc._id as Types.ObjectId, _meiliIndexVersion: doc._meiliIndexVersion },
      { $set: { _meiliIndex: false, _meiliIndexAttempted: true } },
    );
    throw new Error('Meili indexing did not converge after concurrent MongoDB writes');
  };

  const reconcileRacedBulkDocs = async (
    model: SchemaWithMeiliMethods,
    docs: DocumentWithMeiliIndex[],
    version: string,
  ): Promise<void> => {
    const ids = docs.map((doc) => doc._id as Types.ObjectId);
    const stillMatched = await model
      .find({ _id: { $in: ids }, _meiliIndexVersion: version })
      .select('_id')
      .lean<Array<{ _id: Types.ObjectId }>>();
    const matchedIds = new Set(stillMatched.map((item) => String(item._id)));

    for (const doc of docs) {
      if (matchedIds.has(String(doc._id))) {
        continue;
      }
      runDetachedMeiliOperation(
        getOperationKey(doc),
        async () => {
          const latestDoc = await loadLatestDocument(doc);
          if (!latestDoc) {
            await retryDeleteDocument(
              doc,
              '[mongoMeili] Failed to remove a concurrently deleted document.',
            );
            return;
          }
          if (latestDoc._meiliIndexVersion) {
            await syncVersionedDocument(latestDoc, 'add');
          }
        },
        '[mongoMeili] Detached bulk race reconciliation failed:',
      );
    }
  };

  class MeiliMongooseModel {
    static prepareBulkMeiliWrite(): BulkMeiliWriteStamp | null {
      if (!meiliEnabled) {
        return null;
      }
      return {
        _meiliIndex: false,
        _meiliIndexAttempted: true,
        _meiliIndexVersion: new mongoose.Types.ObjectId().toString(),
      };
    }

    static enqueueBulkMeiliSync(
      this: SchemaWithMeiliMethods,
      version: string,
      primaryKeys: readonly string[],
    ): void {
      if (!meiliEnabled || !version || primaryKeys.length === 0) {
        return;
      }
      const uniqueKeys = [...new Set(primaryKeys.filter((key) => key.length > 0))];
      if (uniqueKeys.length === 0) {
        return;
      }
      const tenantContext = tenantStorage.getStore();
      const { batchSize, delayMs } = syncConfig;

      const runBulk = async (): Promise<void> => {
        try {
          await processBatch(uniqueKeys, batchSize, delayMs, async (chunk) => {
            const docs = await this.find({
              [primaryKey]: { $in: chunk },
              _meiliIndexVersion: version,
            })
              .select(selection)
              .exec();
            if (docs.length === 0) {
              return;
            }

            const indexableDocs: DocumentWithMeiliIndex[] = [];
            const nonIndexableDocs: DocumentWithMeiliIndex[] = [];
            for (const doc of docs) {
              if (isNonIndexable(doc)) {
                nonIndexableDocs.push(doc);
              } else {
                indexableDocs.push(doc);
              }
            }

            if (nonIndexableDocs.length > 0) {
              const deleteIds = nonIndexableDocs.map((doc) => getMeiliDocumentId(doc));
              await retryDetachedMeiliWrite(
                async () => {
                  try {
                    return await index.deleteDocuments(deleteIds);
                  } catch (error) {
                    if ((error as { code?: string })?.code === 'index_not_found') {
                      return null;
                    }
                    throw error;
                  }
                },
                (taskUid) => waitForTask(taskUid, { ignoreIndexNotFound: true }),
                '[mongoMeili] Failed to remove non-indexable bulk documents.',
              );
              const nonIndexableIds = nonIndexableDocs.map((doc) => doc._id as Types.ObjectId);
              // eslint-disable-next-line no-restricted-syntax -- versioned internal bookkeeping must not re-enter document middleware
              const cleanup = await this.collection.updateMany(
                { _id: { $in: nonIndexableIds }, _meiliIndexVersion: version },
                {
                  $set: { _meiliCleanupVersion: meiliCleanupVersion },
                  $unset: { _meiliIndex: '', _meiliIndexAttempted: '' },
                },
              );
              if (cleanup.matchedCount < nonIndexableDocs.length) {
                await reconcileRacedBulkDocs(this, nonIndexableDocs, version);
              }
            }

            if (indexableDocs.length > 0) {
              const objects = indexableDocs.map((doc) => doc.preprocessObjectForIndex!());
              await retryDetachedMeiliWrite(
                () => index.addDocuments(objects, { primaryKey }),
                (taskUid) => waitForTask(taskUid, { label: 'Meili write task' }),
                '[mongoMeili] Failed to submit bulk documents to Meili.',
              );
              const indexableIds = indexableDocs.map((doc) => doc._id as Types.ObjectId);
              // eslint-disable-next-line no-restricted-syntax -- versioned internal bookkeeping must not re-enter document middleware
              const acknowledgement = await this.collection.updateMany(
                { _id: { $in: indexableIds }, _meiliIndexVersion: version },
                {
                  $set: {
                    _meiliIndex: true,
                    _meiliCleanupVersion: meiliCleanupVersion,
                    _meiliIndexSchemaVersion: MEILI_INDEX_SCHEMA_VERSION,
                  },
                },
              );
              if (acknowledgement.matchedCount < indexableDocs.length) {
                await reconcileRacedBulkDocs(this, indexableDocs, version);
              }
            }
          });
        } catch (error) {
          logger.error('[mongoMeili] Detached bulk indexing failed:', error);
        }
      };

      void Promise.resolve().then(() =>
        tenantContext ? tenantStorage.run(tenantContext, runBulk) : runBulk(),
      );
    }

    /**
     * Get the current sync progress
     */
    static async getSyncProgress(this: SchemaWithMeiliMethods): Promise<SyncProgress> {
      const indexableQuery = getIndexableQuery();
      const excludedIndexedQuery = getExcludedIndexedQuery();
      const indexed = matchesFlag('$_meiliIndex', true);
      const current = matchesFlag('$_meiliIndexSchemaVersion', MEILI_INDEX_SCHEMA_VERSION);
      const attempted = matchesFlag('$_meiliIndexAttempted', true);
      const pending = { $cond: [indexed, { $not: [current] }, attempted] };
      type Counts = Pick<SyncProgress, 'totalDocuments' | 'totalProcessed' | 'pendingIndexing'>;

      const [[counts], pendingCleanup] = await Promise.all([
        this.aggregate<Counts>([
          { $match: indexableQuery },
          {
            $group: {
              _id: null,
              totalDocuments: { $sum: 1 },
              totalProcessed: { $sum: { $cond: [{ $and: [indexed, current] }, 1, 0] } },
              pendingIndexing: {
                $sum: { $cond: [pending, 1, 0] },
              },
            },
          },
        ]),
        excludedIndexedQuery == null
          ? Promise.resolve(0)
          : this.countDocuments(excludedIndexedQuery),
      ]);

      const { totalDocuments = 0, totalProcessed = 0, pendingIndexing = 0 } = counts ?? {};
      return {
        totalProcessed,
        totalDocuments,
        pendingIndexing,
        pendingCleanup,
        isComplete: totalProcessed === totalDocuments && pendingCleanup === 0,
      };
    }

    /**
     * Synchronizes data between the MongoDB collection and the MeiliSearch index by
     * incrementally indexing only non-temporary documents that are unindexed or stale.
     * */
    static async syncWithMeili(this: SchemaWithMeiliMethods): Promise<void> {
      const startTime = Date.now();
      const { batchSize, delayMs } = syncConfig;

      const collectionName = primaryKey === 'messageId' ? 'messages' : 'conversations';
      logger.info(
        `[syncWithMeili] Starting sync for ${collectionName} with batch size ${batchSize}`,
      );

      // Get approximate total count for raw estimation, the sync should not overcome this number
      // eslint-disable-next-line no-restricted-syntax -- a collection-wide estimate is the quantity wanted here: it bounds a full-index sync and only feeds a progress log, so a tenant-scoped count would be wrong, not just unnecessary.
      const approxTotalCount = await this.estimatedDocumentCount();
      logger.info(
        `[syncWithMeili] Approximate total number of all ${collectionName}: ${approxTotalCount}`,
      );

      try {
        // First, handle documents that need to be removed from Meili
        logger.info(`[syncWithMeili] Starting cleanup of Meili index ${index.uid} before sync`);
        await this.cleanupMeiliIndex(index, primaryKey, batchSize, delayMs);
        logger.info(`[syncWithMeili] Completed cleanup of Meili index: ${index.uid}`);
      } catch (error) {
        logger.error('[syncWithMeili] Error during cleanup Meili before sync:', error);
        throw error;
      }

      let processedCount = 0;
      let hasMore = true;

      while (hasMore) {
        const indexableQuery = getIndexableQuery();
        const query: QueryFilter<unknown> = {
          $and: [
            indexableQuery,
            {
              $or: [
                { _meiliIndex: { $ne: true } },
                {
                  _meiliIndex: true,
                  _meiliIndexSchemaVersion: { $ne: MEILI_INDEX_SCHEMA_VERSION },
                },
              ],
            },
          ],
        };

        try {
          const documents = await this.find(query)
            .select([...attributesToIndex, ...protectionFields, '_meiliIndex'].join(' '))
            .limit(batchSize)
            .lean<Array<Record<string, unknown> & { _id: Types.ObjectId }>>();

          // Check if there are more documents to process
          if (documents.length === 0) {
            logger.info('[syncWithMeili] No more documents to process');
            break;
          }

          // Process the batch
          await this.processSyncBatch(index, documents);
          processedCount += documents.length;
          logger.info(`[syncWithMeili] Processed: ${processedCount}`);

          if (documents.length < batchSize) {
            hasMore = false;
          }

          // Add delay to prevent overwhelming resources
          if (hasMore && delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
        } catch (error) {
          logger.error('[syncWithMeili] Error processing documents batch:', error);
          throw error;
        }
      }

      const duration = Date.now() - startTime;
      logger.info(
        `[syncWithMeili] Completed sync for ${collectionName}. Processed ${processedCount} documents in ${duration}ms`,
      );
    }

    /**
     * Process a batch of documents for syncing
     */
    static async processSyncBatch(
      this: SchemaWithMeiliMethods,
      index: Index<MeiliIndexable>,
      documents: Array<Record<string, unknown> & { _id: Types.ObjectId }>,
    ): Promise<void> {
      if (documents.length === 0) {
        return;
      }

      if (protectMessages) {
        const allowed: typeof documents = [];
        const withheld: string[] = [];
        for (const doc of documents) {
          if (
            allowsLegacyProjection({
              privacyRevision: doc.privacyRevision,
              finish_reason: doc.finish_reason,
            })
          )
            allowed.push(doc);
          else withheld.push(String(doc[primaryKey]));
        }
        if (withheld.length) {
          const deletion = await index.deleteDocuments(withheld);
          await waitForTask(deletion.taskUid);
        }
        documents = allowed;
        if (!documents.length) return;
      }

      // Format documents for MeiliSearch
      const formattedDocs = documents.map((doc) => formatObjectForIndex(doc));

      try {
        const docsIds = documents.map((doc) => doc._id);
        await this.updateMany(
          { _id: { $in: docsIds } },
          { $set: { _meiliIndexAttempted: true } },
          { timestamps: false },
        );

        // Add documents to MeiliSearch
        await index.addDocumentsInBatches(formattedDocs, undefined, { primaryKey });

        // Update MongoDB to mark documents as indexed.
        // { timestamps: false } prevents Mongoose from touching updatedAt, preserving
        // original conversation/message timestamps (fixes sidebar chronological sort).
        await this.updateMany(
          { _id: { $in: docsIds } },
          {
            $set: {
              _meiliIndex: true,
              _meiliCleanupVersion: meiliCleanupVersion,
              _meiliIndexSchemaVersion: MEILI_INDEX_SCHEMA_VERSION,
            },
          },
          { timestamps: false },
        );
      } catch (error) {
        logger.error('[processSyncBatch] Error processing batch:', error);
        throw error;
      }
    }

    /**
     * Remove documents that are intentionally excluded from search without
     * scanning the complete Meili index. The Mongo marker is cleared only
     * after Meili confirms deletion, so interrupted cleanup is retried.
     */
    static async cleanupExcludedMeiliIndex(
      this: SchemaWithMeiliMethods,
      scope?: { user: string; conversationId: string },
    ): Promise<void> {
      const excludedIndexedQuery = scope
        ? {
            ...scope,
            isTemporary: true,
            $or: [
              { _meiliIndex: true },
              { _meiliIndexAttempted: true },
              { _meiliIndex: false, _meiliCleanupVersion: null },
            ],
          }
        : getExcludedIndexedQuery();
      if (excludedIndexedQuery == null) {
        return;
      }

      if (scope) {
        // An older detached indexing task must re-read the converted row before it
        // can acknowledge a stale snapshot after this deletion.
        await this.updateMany(
          excludedIndexedQuery,
          { $set: { _meiliIndexVersion: randomUUID() } },
          { timestamps: false },
        );
      }
      const { batchSize, delayMs } = syncConfig;
      while (true) {
        const pendingExcludedDocuments = await this.find(excludedIndexedQuery)
          .select(primaryKey)
          .limit(batchSize)
          .lean<Array<Record<string, unknown>>>();
        if (pendingExcludedDocuments.length === 0) {
          break;
        }

        const pendingIds = pendingExcludedDocuments.map(
          (doc: Record<string, unknown>) => doc[primaryKey],
        );
        const deletion = await index.deleteDocuments(pendingIds.map(String));
        await waitForTask(deletion.taskUid);
        await this.updateMany(
          { ...excludedIndexedQuery, [primaryKey]: { $in: pendingIds } },
          {
            $set: { _meiliCleanupVersion: meiliCleanupVersion },
            $unset: { _meiliIndex: '', _meiliIndexAttempted: '' },
          },
          { timestamps: false },
        );

        if (pendingExcludedDocuments.length < batchSize) {
          break;
        }
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    }

    /**
     * Clean up documents in MeiliSearch that no longer exist in MongoDB
     */
    static async cleanupMeiliIndex(
      this: SchemaWithMeiliMethods,
      index: Index<MeiliIndexable>,
      primaryKey: string,
      batchSize: number,
      delayMs: number,
    ): Promise<void> {
      try {
        await this.cleanupExcludedMeiliIndex();

        let offset = 0;
        let moreDocuments = true;

        while (moreDocuments) {
          const batch = await index.getDocuments({ limit: batchSize, offset });
          if (batch.results.length === 0) {
            moreDocuments = false;
            break;
          }

          const meiliIds = batch.results.map((doc) => doc[primaryKey]);
          const query: Record<string, unknown> = {};
          query[primaryKey] = { $in: meiliIds };

          const existingDocs = await this.find({ ...query, ...getIndexableQuery() })
            .select(primaryKey)
            .lean<Array<Record<string, unknown>>>();

          const existingIds = new Set(
            existingDocs.map((doc: Record<string, unknown>) => doc[primaryKey]),
          );

          // Delete documents that don't exist in MongoDB
          const toDelete = meiliIds.filter((id) => !existingIds.has(id));
          if (toDelete.length > 0) {
            const deletion = await index.deleteDocuments(toDelete.map(String));
            await waitForTask(deletion.taskUid);
            await this.updateMany(
              { [primaryKey]: { $in: toDelete } },
              {
                $set: { _meiliCleanupVersion: meiliCleanupVersion },
                $unset: { _meiliIndex: '', _meiliIndexAttempted: '' },
              },
              { timestamps: false },
            );
            logger.debug(`[cleanupMeiliIndex] Deleted ${toDelete.length} orphaned documents`);
          }
          // if fetch documents request returns less documents than limit, all documents are processed
          if (batch.results.length < batchSize) {
            break;
          }

          offset += batchSize - toDelete.length;

          // Add delay between batches
          if (delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
        }
      } catch (error) {
        logger.error('[cleanupMeiliIndex] Error during cleanup:', error);
      }
    }

    /** The index carries the deadline so MongoDB TTL cannot erase the cleanup candidate. */
    static async cleanupExpiredMeiliIndex(
      limit: number,
      fence: () => Promise<boolean>,
    ): Promise<void> {
      if (!meiliEnabled || !hasExpiry) return;
      try {
        if (!expiryReady) {
          const settings = await index.getSettings();
          const fields = settings.filterableAttributes ?? [];
          const missing = ['user', expiryField, primaryKey].filter(
            (field) => !fields.includes(field),
          );
          if (missing.length > 0) {
            if (!(await fence())) return;
            const update = await index.updateSettings({
              filterableAttributes: [...fields, ...missing],
            });
            await waitForTask(update.taskUid, { timeoutMs: meiliRequestTimeoutMs });
          }
          expiryReady = true;
        }
        const due = `${expiryField} <= ${Date.now()}`;
        const { results } = await index.getDocuments({ filter: due, fields: [primaryKey], limit });
        if (results.length === 0) return;
        // Meili primary keys are integers or strings of alphanumerics, underscores and hyphens.
        const ids = results.map((doc) => String(doc[primaryKey] ?? ''));
        if (!ids.every((id) => /^[a-zA-Z0-9_-]+$/.test(id))) {
          throw new Error(`Invalid primary key in ${index.uid} expiry batch`);
        }
        if (!(await fence())) return;
        // Recheck expiry in the deletion task itself, after any replacement queued ahead of it.
        const deletion = await index.deleteDocuments({
          filter: `${due} AND ${primaryKey} IN [${ids.map((id) => JSON.stringify(id)).join(',')}]`,
        });
        await waitForTask(deletion.taskUid, { timeoutMs: meiliRequestTimeoutMs });
      } catch (error) {
        expiryReady = false;
        if ((error as { code?: string }).code !== 'index_not_found') throw error;
      }
    }

    /**
     * Reconciles documents indexed before `user` joined the projection, which no
     * user-scoped search can return. One whose MongoDB record is still indexable and
     * owned is queued for reindexing rather than deleted, so the next sync replaces it
     * with its owner; the rest are deleted. Skipped until `user` is filterable, which
     * the filter needs, or while the index does not exist.
     */
    static async cleanupOwnerlessMeiliIndex(this: SchemaWithMeiliMethods): Promise<void> {
      const { batchSize, delayMs } = syncConfig;
      let offset = 0;
      let deleted = 0;
      let requeued = 0;
      let previousPage: string | undefined;
      let expectedTotal: number | undefined;

      let settings: Awaited<ReturnType<typeof index.getSettings>>;
      try {
        settings = await index.getSettings();
      } catch (error) {
        if ((error as { code?: string }).code === 'index_not_found') {
          return;
        }
        throw error;
      }
      if (!settings.filterableAttributes?.includes('user')) {
        return;
      }

      /**
       * Marks the owned, indexable records among `ids` for the next sync. A fresh
       * version makes an in-flight write's acknowledgement miss, so that writer
       * reloads and submits the document again instead of marking it indexed.
       */
      const requeue = async (ids: string[]): Promise<Set<string>> => {
        const owned = await this.find({
          $and: [getIndexableQuery(), { [primaryKey]: { $in: ids }, user: { $nin: [null, ''] } }],
        })
          .select(primaryKey)
          .lean<Array<Record<string, unknown> & { _id: Types.ObjectId }>>();
        if (owned.length > 0) {
          await this.updateMany(
            { _id: { $in: owned.map((doc) => doc._id) } },
            {
              $set: {
                _meiliIndex: false,
                _meiliIndexAttempted: true,
                _meiliIndexVersion: randomUUID(),
              },
            },
            { timestamps: false },
          );
          requeued += owned.length;
        }
        return new Set(owned.map((doc: Record<string, unknown>) => String(doc[primaryKey])));
      };

      while (true) {
        const batch = await index.getDocuments({
          filter: ownerlessFilter,
          fields: [primaryKey],
          limit: batchSize,
          offset,
        });
        /** Documents repaired by concurrent saves leave the filter and shift later ones back. */
        const shortfall = expectedTotal == null ? 0 : expectedTotal - batch.total;
        expectedTotal = batch.total;
        if (shortfall > 0 && offset > 0) {
          offset = Math.max(0, offset - shortfall);
          previousPage = undefined;
          continue;
        }
        if (batch.results.length === 0) {
          break;
        }

        const ids = batch.results.map((doc) => String(doc[primaryKey]));
        const page = `${offset}:${ids.join(',')}`;
        if (page === previousPage) {
          throw new Error(`Ownerless cleanup of ${index.uid} made no progress`);
        }
        previousPage = page;

        const owned = await requeue(ids);
        const orphans = ids.filter((id) => !owned.has(id));
        if (orphans.length > 0) {
          const deletion = await index.deleteDocuments(orphans);
          await waitForTask(deletion.taskUid);
          deleted += orphans.length;
          expectedTotal -= orphans.length;
          /** A record that became indexable meanwhile may have lost a fresh document. */
          await requeue(orphans);
        }

        if (batch.results.length < batchSize) {
          break;
        }
        offset += owned.size;
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }

      if (deleted > 0 || requeued > 0) {
        logger.info(
          `[cleanupOwnerlessMeiliIndex] ${index.uid}: deleted ${deleted} orphaned and queued ${requeued} owned documents for reindexing`,
        );
      }
    }

    /**
     * Updates settings for the MeiliSearch index
     */
    static async setMeiliIndexSettings(settings: Record<string, unknown>): Promise<unknown> {
      return await index.updateSettings(settings);
    }

    /**
     * Searches the MeiliSearch index and optionally populates results
     */
    static async meiliSearch(
      this: SchemaWithMeiliMethods,
      q: string,
      params: SearchParams,
      populate: boolean,
    ): Promise<SearchResponse<MeiliIndexable, Record<string, unknown>>> {
      const data = await index.search(q, params);

      if (populate) {
        const query: Record<string, unknown> = {};
        query[primaryKey] = _.map(data.hits, (hit) => hit[primaryKey]);

        const projection = Object.keys(this.schema.obj).reduce<Record<string, number>>(
          (results, key) => {
            if (!key.startsWith('$') && this.schema.path(key)?.options?.select !== false) {
              results[key] = 1;
            }
            return results;
          },
          { _id: 1, __v: 1 },
        );

        const hitsFromMongoose = await this.find(query, projection).lean();

        const populatedHits = data.hits.map((hit) => {
          const queryObj: Record<string, unknown> = {};
          queryObj[primaryKey] = hit[primaryKey];
          const originalHit = _.find(hitsFromMongoose, (item) => {
            const typedItem = item as Record<string, unknown>;
            return typedItem[primaryKey] === hit[primaryKey];
          });

          const merged = {
            ...(originalHit && typeof originalHit === 'object' ? originalHit : {}),
            ...hit,
          };
          shortenStoredErrors(merged);
          return merged;
        });
        data.hits = populatedHits;
      }

      return data;
    }

    /**
     * Preprocesses the current document for indexing
     */
    preprocessObjectForIndex(this: DocumentWithMeiliIndex): Record<string, unknown> {
      return formatObjectForIndex(this.toJSON() as Record<string, unknown>);
    }

    /** Adds the current document to the MeiliSearch index. */
    async addObjectToMeili(
      this: DocumentWithMeiliIndex,
      next: CallbackWithoutResultAndOptionalError,
    ): Promise<void> {
      if (!this._meiliIndexVersion) {
        return next();
      }
      try {
        await syncVersionedDocument(this, 'add');
      } catch (error) {
        logger.error('[addObjectToMeili] Error adding document to Meili:', error);
        return next();
      }
      next();
    }

    /**
     * Updates the current document in the MeiliSearch index
     */
    async updateObjectToMeili(
      this: DocumentWithMeiliIndex,
      next: CallbackWithoutResultAndOptionalError,
    ): Promise<void> {
      if (!this._meiliIndexVersion) {
        return next();
      }
      try {
        await syncVersionedDocument(this, 'update');
        next();
      } catch (error) {
        logger.error('[updateObjectToMeili] Error updating document in Meili:', error);
        return next();
      }
    }

    /**
     * Deletes the current document from the MeiliSearch index.
     *
     * @returns {Promise<void>}
     */
    async deleteObjectFromMeili(
      this: DocumentWithMeiliIndex,
      next: CallbackWithoutResultAndOptionalError,
    ): Promise<void> {
      try {
        await index.deleteDocument(String(this[primaryKey as keyof DocumentWithMeiliIndex]));
        next();
      } catch (error) {
        logger.error('[deleteObjectFromMeili] Error deleting document from Meili:', error);
        return next();
      }
    }

    /**
     * Post-save hook to synchronize the document with MeiliSearch.
     *
     * If the document is already indexed (i.e. `_meiliIndex` is true), it updates it;
     * otherwise, it adds the document to the index.
     */
    postSaveHook(
      this: DocumentWithMeiliIndex,
      next: CallbackWithoutResultAndOptionalError,
    ): Promise<void> {
      if (this.$locals?.[previouslyIndexedFlagKey] === true || this._meiliIndex) {
        return this.updateObjectToMeili!(next);
      }
      return this.addObjectToMeili!(next);
    }

    /**
     * Post-update hook to update the document in MeiliSearch.
     *
     * This hook is triggered after a document update, ensuring that changes are
     * propagated to the MeiliSearch index if the document is indexed.
     */
    postUpdateHook(
      this: DocumentWithMeiliIndex,
      next: CallbackWithoutResultAndOptionalError,
    ): void {
      if (this._meiliIndex) {
        this.updateObjectToMeili!(next);
      } else {
        next();
      }
    }

    /**
     * Post-remove hook to delete the document from MeiliSearch.
     *
     * This hook is triggered after a document is removed, ensuring that the document
     * is also removed from the MeiliSearch index if it was previously indexed.
     */
    postRemoveHook(
      this: DocumentWithMeiliIndex,
      next: CallbackWithoutResultAndOptionalError,
    ): void {
      if (this._meiliIndex) {
        this.deleteObjectFromMeili!(next);
      } else {
        next();
      }
    }
  }

  return MeiliMongooseModel;
};

/**
 * Mongoose plugin to synchronize MongoDB collections with a MeiliSearch index.
 *
 * This plugin:
 *   - Validates the provided options.
 *   - Adds a `_meiliIndex` field to the schema to track indexing status.
 *   - Sets up a MeiliSearch client and creates an index if it doesn't already exist.
 *   - Loads class methods for syncing, searching, and managing documents in MeiliSearch.
 *   - Registers Mongoose hooks (post-save, post-update, post-remove, etc.) to maintain index consistency.
 *
 * @param schema - The Mongoose schema to which the plugin is applied.
 * @param options - Configuration options.
 * @param options.host - The MeiliSearch host.
 * @param options.apiKey - The MeiliSearch API key.
 * @param options.indexName - The name of the MeiliSearch index.
 * @param options.primaryKey - The primary key field for indexing.
 * @param options.syncBatchSize - Batch size for sync operations.
 * @param options.syncDelayMs - Delay between batches in milliseconds.
 * @param options.excludeFromIndexPath - Presence of this path makes a document non-searchable.
 */
export default function mongoMeili(schema: Schema, options: MongoMeiliOptions): void {
  const mongoose = options.mongoose;
  validateOptions(options);

  // Add _meiliIndex field to the schema to track if a document has been indexed in MeiliSearch.
  schema.add({
    _meiliIndex: {
      type: Boolean,
      required: false,
      select: false,
      default: false,
    },
    _meiliIndexAttempted: {
      type: Boolean,
      required: false,
      select: false,
    },
    _meiliIndexVersion: {
      type: String,
      required: false,
      select: false,
    },
    _meiliIndexSchemaVersion: {
      type: Number,
      required: false,
      select: false,
    },
    _meiliCleanupVersion: {
      type: Number,
      required: false,
      select: false,
      default: meiliCleanupVersion,
    },
  });

  if (options.excludeFromIndexPath != null) {
    schema.index(
      { _meiliIndex: 1, [options.primaryKey]: 1 },
      {
        name: 'meili_excluded_indexed_cleanup_v3',
        partialFilterExpression: {
          [options.excludeFromIndexPath]: { $exists: true },
          _meiliIndex: { $eq: true },
        },
      },
    );
    schema.index(
      { _meiliIndexAttempted: 1, [options.primaryKey]: 1 },
      {
        name: 'meili_excluded_attempted_cleanup_v3',
        partialFilterExpression: {
          [options.excludeFromIndexPath]: { $exists: true },
          _meiliIndexAttempted: { $eq: true },
        },
      },
    );
    /* Serves the legacy branch of `buildExcludedIndexedQuery`. MongoDB rewrites
     * `$exists: false` into `$not`, which no `partialFilterExpression` accepts, so the
     * unstamped state is expressed as a null equality: it admits an absent or null
     * `_meiliCleanupVersion` and keeps every already-stamped document out, which is what
     * bounds this index to the shrinking legacy population rather than to every
     * excluded document ever written. Cleanup stamps the version, and the document
     * leaves the index. */
    schema.index(
      { _meiliIndex: 1, _meiliCleanupVersion: 1, [options.primaryKey]: 1 },
      {
        name: 'meili_excluded_legacy_cleanup_v4',
        partialFilterExpression: {
          [options.excludeFromIndexPath]: { $exists: true },
          _meiliIndex: { $eq: false },
          _meiliCleanupVersion: { $eq: null },
        },
      },
    );
  }

  const { host, apiKey, indexName, primaryKey } = options;
  const privateExcludedPath =
    options.excludeFromIndexPath != null &&
    schema.path(options.excludeFromIndexPath)?.options?.select === false
      ? options.excludeFromIndexPath
      : undefined;
  const queriesWithInjectedPrivatePath = new WeakSet<object>();
  const findOneAndUpdateVersions = new WeakMap<object, string>();
  const syncOptions = {
    batchSize: options.syncBatchSize || getSyncConfig().batchSize,
    delayMs: options.syncDelayMs || getSyncConfig().delayMs,
  };

  const client = new MeiliSearch({ host, apiKey, timeout: meiliRequestTimeoutMs });
  const runDetachedMeiliOperation = createDetachedMeiliRunner();
  const getOperationKey = (doc: DocumentWithMeiliIndex): string =>
    `${indexName}:${String(doc[primaryKey as keyof DocumentWithMeiliIndex] ?? doc._id)}`;

  /** Create index only if it doesn't exist */
  const index = client.index<MeiliIndexable>(indexName);

  (async () => {
    try {
      await index.getRawInfo();
      logger.debug(`[mongoMeili] Index ${indexName} already exists`);
    } catch (error) {
      const errorCode = (error as { code?: string })?.code;
      if (errorCode === 'index_not_found') {
        try {
          logger.info(`[mongoMeili] Creating new index: ${indexName}`);
          const enqueued = await client.createIndex(indexName, { primaryKey });
          const task = await client.waitForTask(enqueued.taskUid, {
            timeOutMs: 10000,
            intervalMs: 100,
          });
          logger.debug(`[mongoMeili] Index ${indexName} creation task:`, task);
          if (task.status !== 'succeeded') {
            const taskError = task.error as MeiliSearchErrorInfo | null;
            if (taskError?.code === 'index_already_exists') {
              logger.debug(`[mongoMeili] Index ${indexName} was created by another instance`);
            } else {
              logger.warn(`[mongoMeili] Index ${indexName} creation failed:`, taskError);
            }
          } else {
            logger.info(`[mongoMeili] Successfully created index: ${indexName}`);
          }
        } catch (createError) {
          if (isMeiliTimeoutError(createError)) {
            logger.warn(`[mongoMeili] Timed out waiting for index ${indexName} creation`);
          } else {
            logger.warn(`[mongoMeili] Error creating index ${indexName}:`, createError);
          }
        }
      } else {
        logger.error(`[mongoMeili] Error checking index ${indexName}:`, error);
      }
    }

    try {
      const settings = await index.getSettings();
      const fields = settings.filterableAttributes ?? [];
      if (!fields.includes('user')) {
        await index.updateSettings({ filterableAttributes: [...fields, 'user'] });
      }
    } catch (settingsError) {
      logger.error(`[mongoMeili] Error updating index settings for ${indexName}:`, settingsError);
    }
  })();

  // Collect attributes from the schema that should be indexed
  const attributesToIndex: string[] = [
    ...Object.entries(schema.obj).reduce<string[]>((results, [key, value]) => {
      const schemaValue = value as { meiliIndex?: boolean };
      return schemaValue.meiliIndex ? [...results, key] : results;
    }, []),
  ];

  // CRITICAL: Always include 'user' field for proper filtering
  // This ensures existing deployments can filter by user after migration
  if (schema.obj.user && !attributesToIndex.includes('user')) {
    attributesToIndex.push('user');
    logger.debug(`[mongoMeili] Added 'user' field to ${indexName} index attributes`);
  }

  if (hasSchemaPath(schema, 'expiredAt')) {
    attributesToIndex.push('expiredAt');
  }

  const protectMessages = indexName === 'messages';
  const withheldQuery = legacySearchWithheldFilter();
  const indexable = () => {
    const query = buildIndexableQuery(schema, options.excludeFromIndexPath);
    return protectMessages ? { $and: [query, { $nor: [withheldQuery] }] } : query;
  };
  const excluded = () => {
    const query = buildExcludedIndexedQuery(options.excludeFromIndexPath);
    if (!protectMessages) return query;
    const pending = {
      $and: [
        withheldQuery,
        {
          $or: [
            { _meiliIndex: true },
            { _meiliIndexAttempted: true },
            { _meiliIndex: false, _meiliCleanupVersion: null },
          ],
        },
      ],
    };
    return query ? { $or: [query, pending] } : pending;
  };

  schema.loadClass(
    createMeiliMongooseModel({
      mongoose,
      client,
      index,
      getIndexableQuery: indexable,
      getExcludedIndexedQuery: excluded,
      protectMessages,
      excludeFromIndexPath: options.excludeFromIndexPath,
      attributesToIndex,
      primaryKey,
      syncOptions,
      taskWaitTimeoutMs: options.taskWaitTimeoutMs,
      runDetachedMeiliOperation,
      getOperationKey,
    }),
  );

  // Register Mongoose hooks
  schema.pre('save', function (this: DocumentWithMeiliIndex) {
    if (hasSchemaPath(schema, 'isTemporary')) {
      captureExplicitTemporaryFlag(this);
    }
    this.$locals[previouslyIndexedFlagKey] = this._meiliIndex === true;
    if (
      isIndexableDocument(this, options.excludeFromIndexPath) ||
      this._meiliIndex === true ||
      this._meiliIndexAttempted === true
    ) {
      this._meiliIndexVersion = new mongoose.Types.ObjectId().toString();
      this._meiliIndex = false;
      this._meiliIndexAttempted = true;
      this.markModified('_meiliIndexVersion');
      this.markModified('_meiliIndex');
      this.markModified('_meiliIndexAttempted');
    }
  });

  schema.post('save', function (doc: DocumentWithMeiliIndex) {
    if (typeof doc.postSaveHook === 'function') {
      runDetachedMeiliOperation(
        getOperationKey(doc),
        () => doc.postSaveHook!(completeDetachedOperation),
        '[mongoMeili] Detached post-save indexing failed:',
      );
    }
  });

  schema.pre('findOneAndUpdate', function () {
    if (queriesWithoutMeiliIndexing.has(this)) {
      return;
    }
    const query = this as Query<unknown, unknown>;
    if (meiliEnabled) {
      const version = new mongoose.Types.ObjectId().toString();
      query.set({
        _meiliIndex: false,
        _meiliIndexAttempted: true,
        _meiliIndexVersion: version,
      });
      findOneAndUpdateVersions.set(query, version);
    }
    if (privateExcludedPath != null) {
      const projection = query.projection() as Record<string, unknown> | null;
      const entries = Object.entries(projection ?? {});
      const isInclusion = (value: unknown) => value === 1 || value === true;
      const callerRequestedPrivatePath = entries.some(
        ([path, included]) =>
          isInclusion(included) &&
          (path === privateExcludedPath ||
            path === `+${privateExcludedPath}` ||
            path.startsWith(`${privateExcludedPath}.`)),
      );
      if (!callerRequestedPrivatePath) {
        /** Appending `+path` to an `_id`-only projection makes Mongoose emit
         * `{ _id: 1 }` plus `: 0` for every other `select: false` sibling —
         * rejected by Amazon DocumentDB and returning full documents on
         * MongoDB. A bare inclusion keeps the projection pure inclusion while
         * `post('findOneAndUpdate')` still strips the injected path. */
        const idOnly =
          entries.length > 0 &&
          entries.some(([path, value]) => path === '_id' && isInclusion(value)) &&
          entries.every(
            ([path, value]) => (path === '_id' || path.startsWith('+')) && isInclusion(value),
          );
        query.select(idOnly ? privateExcludedPath : `+${privateExcludedPath}`);
        queriesWithInjectedPrivatePath.add(query);
      }
    }
  });

  schema.post('updateOne', function (doc: DocumentWithMeiliIndex) {
    if (typeof doc.postUpdateHook === 'function') {
      runDetachedMeiliOperation(
        getOperationKey(doc),
        () => doc.postUpdateHook!(completeDetachedOperation),
        '[mongoMeili] Detached post-update indexing failed:',
      );
    }
  });

  schema.post('deleteOne', function (doc: DocumentWithMeiliIndex) {
    if (typeof doc.postRemoveHook === 'function') {
      runDetachedMeiliOperation(
        getOperationKey(doc),
        () => doc.postRemoveHook!(completeDetachedOperation),
        '[mongoMeili] Detached post-remove indexing failed:',
      );
    }
  });

  // Pre-deleteMany hook: remove corresponding documents from MeiliSearch when multiple documents are deleted.
  schema.pre('deleteMany', async function () {
    if (!meiliEnabled) {
      return;
    }

    try {
      const conditions = this.getFilter();
      const { batchSize, delayMs } = syncOptions;

      if (Object.prototype.hasOwnProperty.call(schema.obj, 'messages')) {
        const convoIndex = client.index('convos');
        const deletedConvos = await mongoose
          .model('Conversation')
          .find(conditions)
          .select('conversationId')
          .lean();

        // Process deletions in batches
        await processBatch(deletedConvos, batchSize, delayMs, async (batch) => {
          const promises = batch.map((convo: Record<string, unknown>) =>
            convoIndex.deleteDocument(convo.conversationId as string),
          );
          await Promise.all(promises);
        });
      }

      if (Object.prototype.hasOwnProperty.call(schema.obj, 'messageId')) {
        const messageIndex = client.index('messages');
        const deletedMessages = await mongoose
          .model('Message')
          .find(conditions)
          .select('messageId')
          .lean();

        // Process deletions in batches
        await processBatch(deletedMessages, batchSize, delayMs, async (batch) => {
          const promises = batch.map((message: Record<string, unknown>) =>
            messageIndex.deleteDocument(message.messageId as string),
          );
          await Promise.all(promises);
        });
      }
    } catch (error) {
      if (meiliEnabled) {
        logger.error(
          '[MeiliMongooseModel.deleteMany] There was an issue deleting conversation indexes upon deletion. Next startup may trigger syncing.',
          error,
        );
      }
    }
  });

  // Post-findOneAndUpdate hook
  schema.post(
    'findOneAndUpdate',
    function (res: DocumentWithMeiliIndex | { value: DocumentWithMeiliIndex | null } | null) {
      // `saveConvo` issues `findOneAndUpdate` with `includeResultMetadata: true`, so
      // the hook receives the raw `{ value, ok, lastErrorObject }` result instead of
      // the document. Unwrap `value` so indexing runs for that path too.
      let doc: DocumentWithMeiliIndex | null;
      if (res instanceof mongoose.Document) {
        doc = res;
      } else if (res != null && 'value' in res) {
        doc = res.value;
      } else {
        doc = res;
      }
      if (doc != null && privateExcludedPath != null && queriesWithInjectedPrivatePath.has(this)) {
        if (doc instanceof mongoose.Document) {
          doc.set(privateExcludedPath, undefined);
        } else {
          _.unset(doc, privateExcludedPath);
        }
      }

      const version = findOneAndUpdateVersions.get(this);
      if (!meiliEnabled || !doc || !version) {
        return;
      }

      const { _id } = doc;
      const key = getOperationKey(doc);
      const query = this as Query<unknown, DocumentWithMeiliIndex>;
      const { model } = query;
      const { session } = query.getOptions();

      void runAfterTransaction(session ?? undefined, async () => {
        runDetachedMeiliOperation(
          key,
          async () => {
            const latestDoc = await model
              .findById(_id)
              .select(
                [
                  '+_meiliIndex',
                  '+_meiliIndexAttempted',
                  '+_meiliIndexVersion',
                  ...(privateExcludedPath == null ? [] : [`+${privateExcludedPath}`]),
                ].join(' '),
              )
              .exec();
            await latestDoc?.addObjectToMeili?.(completeDetachedOperation);
          },
          '[mongoMeili] Detached findOneAndUpdate indexing failed:',
          `${String(_id)}:${tenantStorage.getStore()?.tenantId ?? ''}`,
        );
      });
    },
  );
}
