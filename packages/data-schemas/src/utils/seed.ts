import { isDeepStrictEqual } from 'node:util';
import type { Collection, Document, IndexDescriptionInfo } from 'mongodb';
import type { IndexBuildOptions } from './retry';
import { collectionIndex, isIndexBuildInProgress } from './retry';
import { createIndexGate, IndexesNotReadyError } from './gate';
import { runAsSystem } from '~/config/tenantContext';
import logger from '~/config/winston';

/**
 * Startup seeding runs before `getAppConfig` loads `librechat.yaml`, so these bounds are
 * code defaults matching `createIndexGate`'s `INDEX_WAIT_MS` and `MAX_STUCK_BUILD_MS`.
 */
const DEFAULT_BUILD_WAIT_MS = 10_000;
const DEFAULT_STARTUP_WAIT_MS = 60_000;
const REQUEST_WAIT_MS = 10_000;
/** Timers can fire slightly before a build counts as stuck, so wait briefly before replacing it. */
const RETRY_SETTLE_MS = 50;
const TRANSIENT_BASE_DELAY_MS = 200;
const TRANSIENT_MAX_DELAY_MS = 2_000;

const DEFAULT_IGNORED_FIELDS: readonly string[] = ['_id', '__v', 'createdAt', 'updatedAt'];

/**
 * MongoDB / DocumentDB error codes where `createIndex` cannot succeed by retrying:
 * - 13: Unauthorized (restricted readWrite account without createIndex privilege)
 * - 67: CannotCreateIndex (unsupported index specification)
 * - 85: IndexOptionsConflict (index already exists with different name or options)
 * - 86: IndexKeySpecsConflict (index with same name has different keys or options)
 * - 303: DocumentDB unsupported index option
 */
const NON_TRANSIENT_INDEX_ERROR_CODES = new Set<number>([13, 67, 85, 86, 303]);

/**
 * Passing topology / failover / network errors during a primary change or brief read-only
 * moment where retrying `listIndexes` / `createIndex` can succeed once a primary is writable.
 */
const TRANSIENT_TOPOLOGY_ERROR_CODES = new Set<number>([
  6, // HostUnreachable
  7, // HostNotFound
  89, // NetworkTimeout
  91, // ShutdownInProgress
  189, // PrimarySteppedDown
  9001, // SocketException
  10107, // NotWritablePrimary
  11600, // InterruptedAtShutdown
  11602, // InterruptedDueToReplStateChange
  13435, // NotPrimaryNoSecondaryOk
  13436, // NotPrimaryOrSecondary
]);

const NAMESPACE_NOT_FOUND_CODE = 26;
const UNAUTHORIZED_CODE = 13;
const ATLAS_ERROR_CODE = 8000;

interface SeedModel {
  modelName: string;
  collection: Pick<Collection<Document>, 'collectionName' | 'createIndex' | 'find' | 'listIndexes'>;
}

export interface DuplicateGroupReport {
  collection: string;
  label: string;
  tenantId: string | null;
  count: number;
  identical: boolean;
}

export interface SeedIndexResult {
  indexReady: boolean;
  duplicates: DuplicateGroupReport[];
}

export interface SeedIndexWait {
  startupWaitMs?: number;
  buildWaitMs?: number;
}

export interface SeedIndexGateConfig {
  /** Returns the Mongoose model whose compound unique index gates writes. */
  model: () => SeedModel;
  /** Exact key specification of the compound unique index (built without colliding with legacy single-field indexes). */
  uniqueKeys: Record<string, 1>;
  /** Extracts the unique-index key tuple matching MongoDB's unique index on the collection. */
  duplicateKey: (doc: Record<string, unknown>) => unknown[];
  /** Human-readable identifier for a duplicate group, logged when pre-existing duplicates block index creation. */
  describeGroup: (doc: Record<string, unknown>) => string;
  /** Remediation hint appended to the duplicate log line. */
  remediationHint?: string;
  /** Additional top-level metadata fields ignored when reporting whether duplicate copies have identical content. */
  extraIgnoredFields?: readonly string[];
  /** Per-attempt wait before replacing a stalled index build. */
  buildWaitMs?: number;
  /** Overall startup wait budget across retries when index builds take long. */
  startupWaitMs?: number;
  /** Options forwarded to `createIndexGate`. */
  indexBuild?: IndexBuildOptions;
  /**
   * Optional primary-read check used only when `ensureSeedIndexes` times out with
   * `IndexesNotReadyError` (for example, a degraded replica set where an unreachable voting
   * secondary stalls `createIndex` commit quorum). When it returns `true`, all defaults
   * already exist so startup logs one warning and continues instead of failing closed.
   */
  hasExistingDefaults?: () => Promise<boolean>;
}

function getErrorCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error == null) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'number' ? code : undefined;
}

/**
 * Normalizes a field value for unique-index duplicate grouping so BSON ObjectIds
 * do not collide with plain strings when serialized.
 */
export function indexKeyValue(value: unknown): unknown {
  if (
    typeof value === 'object' &&
    value != null &&
    '_bsontype' in value &&
    (value as { _bsontype?: unknown })._bsontype === 'ObjectId' &&
    'toHexString' in value &&
    typeof (value as { toHexString?: unknown }).toHexString === 'function'
  ) {
    return { $oid: (value as { toHexString: () => string }).toHexString() };
  }
  return value ?? null;
}

/** True when a single-document write or `createIndex` failed with MongoDB duplicate key (11000). */
export function isDuplicateKeyError(error: unknown): boolean {
  return getErrorCode(error) === 11000 && !('writeErrors' in (error as object));
}

/**
 * True when an `ordered: false` bulk write failed solely because every errored operation hit
 * E11000 (duplicate key) with no write-concern error, meaning every key in the batch now exists.
 */
export function isDuplicateKeyBulkError(error: unknown): boolean {
  if (typeof error !== 'object' || error == null) {
    return false;
  }
  const candidate = error as {
    code?: unknown;
    writeErrors?: unknown;
    writeConcernError?: unknown;
    result?: { getWriteConcernError?: () => unknown };
  };
  if (candidate.writeConcernError != null || candidate.result?.getWriteConcernError?.() != null) {
    return false;
  }
  if (Array.isArray(candidate.writeErrors)) {
    return (
      candidate.writeErrors.length > 0 &&
      candidate.writeErrors.every(
        (entry) =>
          typeof entry === 'object' &&
          entry != null &&
          (entry as { code?: unknown }).code === 11000,
      )
    );
  }
  return candidate.code === 11000;
}

function isAtlasUnauthorizedError(error: unknown): boolean {
  if (getErrorCode(error) !== ATLAS_ERROR_CODE) {
    return false;
  }
  const message = String((error as { message?: unknown }).message ?? '').toLowerCase();
  return (
    message.includes('not authorized') ||
    message.includes('not allowed') ||
    message.includes('unauthorized')
  );
}

/** Whether the login lacks the right for a command, as opposed to any other failure. */
export const isUnauthorizedError = (error: unknown): boolean =>
  getErrorCode(error) === 13 || isAtlasUnauthorizedError(error);

function isNonTransientIndexError(error: unknown): boolean {
  const code = getErrorCode(error);
  return (
    (code !== undefined && NON_TRANSIENT_INDEX_ERROR_CODES.has(code)) ||
    isAtlasUnauthorizedError(error)
  );
}

function isTransientTopologyError(error: unknown): boolean {
  const code = getErrorCode(error);
  if (code !== undefined && TRANSIENT_TOPOLOGY_ERROR_CODES.has(code)) {
    return true;
  }
  if (typeof error !== 'object' || error == null) {
    return false;
  }
  const candidate = error as {
    hasErrorLabel?: (label: string) => boolean;
    errorLabels?: unknown;
  };
  if (typeof candidate.hasErrorLabel === 'function') {
    return candidate.hasErrorLabel('RetryableWriteError') || candidate.hasErrorLabel('ResetPool');
  }
  if (Array.isArray(candidate.errorLabels)) {
    return candidate.errorLabels.some(
      (label) => label === 'RetryableWriteError' || label === 'ResetPool',
    );
  }
  return false;
}

/**
 * True when `index` enforces full, unconditional uniqueness over the exact same set of key fields
 * as `requiredKeys`, regardless of the index name or key direction/order. Excludes sparse,
 * partial, and collation-specific indexes because they do not enforce full uniqueness.
 */
function enforcesUniqueConstraint(
  index: IndexDescriptionInfo,
  requiredFields: ReadonlySet<string>,
): boolean {
  if (
    index.unique !== true ||
    index.sparse ||
    index.partialFilterExpression ||
    index.collation ||
    ('buildUUID' in index && (index as { buildUUID?: unknown }).buildUUID != null) ||
    !index.key ||
    typeof index.key !== 'object'
  ) {
    return false;
  }
  const entries = Object.entries(index.key);
  if (entries.length !== requiredFields.size) {
    return false;
  }
  return entries.every(
    ([field, direction]) => requiredFields.has(field) && (direction === 1 || direction === -1),
  );
}

/**
 * Checks via `listIndexes` whether an equivalent full unique index already exists on `collection`,
 * regardless of who created it or what name it carries. Returns `false` when the collection does
 * not exist yet (code 26) or when the account cannot run `listIndexes` (code 13), so callers fall
 * through to `createIndex`.
 */
async function hasEquivalentUniqueIndex(
  model: SeedModel,
  requiredFields: ReadonlySet<string>,
): Promise<boolean> {
  const { collection } = model;
  if (typeof collection.listIndexes !== 'function') {
    return false;
  }
  try {
    const indexes = await collection.listIndexes().toArray();
    return indexes.some((index) => enforcesUniqueConstraint(index, requiredFields));
  } catch (error) {
    const code = getErrorCode(error);
    if (
      code === NAMESPACE_NOT_FOUND_CODE ||
      code === UNAUTHORIZED_CODE ||
      isAtlasUnauthorizedError(error)
    ) {
      return false;
    }
    throw error;
  }
}

function stripIgnoredFields(
  doc: Record<string, unknown>,
  ignored: ReadonlySet<string>,
): Record<string, unknown> {
  const stripped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(doc)) {
    if (!ignored.has(key)) {
      stripped[key] = value;
    }
  }
  return stripped;
}

/**
 * Read-only inspection when building a unique index fails with E11000 on an existing database.
 * Never deletes or merges documents at startup (see `UPGRADING.md` and
 * `config/repair-authorization-duplicates.js`, which require paused writers and archiving).
 * Logs one clear line per duplicate group naming the collection and record identifier.
 */
async function reportDuplicates(
  model: SeedModel,
  duplicateKey: (doc: Record<string, unknown>) => unknown[],
  describeGroup: (doc: Record<string, unknown>) => string,
  ignored: ReadonlySet<string>,
  remediationHint: string,
): Promise<DuplicateGroupReport[]> {
  return runAsSystem(async () => {
    const collection = model.collection;
    const docs = await collection.find({}).sort({ _id: 1 }).toArray();

    const groups = new Map<string, typeof docs>();
    for (const doc of docs) {
      const key = JSON.stringify(duplicateKey(doc));
      const existing = groups.get(key);
      if (existing) {
        existing.push(doc);
      } else {
        groups.set(key, [doc]);
      }
    }

    const duplicates: DuplicateGroupReport[] = [];
    for (const group of groups.values()) {
      if (group.length <= 1) {
        continue;
      }
      const baseline = stripIgnoredFields(group[0], ignored);
      const identical = group
        .slice(1)
        .every((other) => isDeepStrictEqual(baseline, stripIgnoredFields(other, ignored)));

      const rawTenant = group[0].tenantId;
      const tenantId = typeof rawTenant === 'string' && rawTenant.length > 0 ? rawTenant : null;
      const report: DuplicateGroupReport = {
        collection: collection.collectionName,
        label: describeGroup(group[0]),
        tenantId,
        count: group.length,
        identical,
      };
      duplicates.push(report);

      const tenantSuffix = tenantId ? ` (tenant "${tenantId}")` : '';
      const contentNote = identical ? 'identical content' : 'differing content';
      logger.error(
        `[seed] Collection "${report.collection}" has ${report.count} duplicate documents (${contentNote}) for ${report.label}${tenantSuffix}; leaving all copies untouched. ${remediationHint}`,
      );
    }

    return duplicates;
  });
}

function logNonTransientIndexFailure(
  collectionName: string,
  uniqueKeys: Record<string, 1>,
  error: unknown,
): void {
  const code = getErrorCode(error);
  const codeName =
    typeof error === 'object' &&
    error != null &&
    typeof (error as { codeName?: unknown }).codeName === 'string'
      ? (error as { codeName: string }).codeName
      : 'IndexError';
  const keyNames = Object.keys(uniqueKeys).join(', ');
  logger.warn(
    `[seed] Could not create unique index (${keyNames}) on "${collectionName}" (${codeName}, code ${code ?? 'unknown'}); continuing without creating it so startup and writes proceed as before.`,
  );
}

const DEFAULT_REMEDIATION_HINT =
  'See UPGRADING.md and run `node config/repair-authorization-duplicates.js --dry-run` with writers paused so the unique index can be built.';

/**
 * Builds two index gates sharing one `createIndexGate` targeting only the collection's
 * compound unique index:
 * - Calls `createIndex` first so any in-progress build is joined and awaited until it commits
 *   (avoiding `listIndexes` treating an unfinished index build as ready).
 * - Building only the compound unique index avoids code 85/86 conflicts with pre-tenancy
 *   single-field unique indexes (`name_1`, `accessRoleId_1`, `value_1`) during upgrades.
 * - Transient failures (stalled builds, DocumentDB 40333 contention, primary stepdown / failover)
 *   are retried up to the deadline so empty-DB concurrent starts keep their uniqueness guarantee.
 * - On non-transient failures (code 13 Unauthorized, Atlas code 8000 unauthorized, codes 85/86
 *   option/spec conflicts, code 67/303), falls back to `listIndexes`: if an equivalent full unique
 *   index already exists under any name, proceeds quietly without needing `createIndex`; otherwise
 *   logs one clear warning once per process and allows startup and writes to proceed as before.
 * - On E11000 from pre-existing duplicates, runs a read-only scan once per process, logs one clear
 *   error line per duplicate group without deleting anything, and allows startup and writes to proceed.
 */
export function createSeedIndexGate(config: SeedIndexGateConfig): {
  ensureSeedIndexes: (wait?: SeedIndexWait) => Promise<SeedIndexResult>;
  ensureIndexes: () => Promise<void>;
} {
  const requiredFields = new Set<string>(Object.keys(config.uniqueKeys));
  const gate = createIndexGate(
    () => {
      const model = config.model();
      return collectionIndex(model.modelName, () => model.collection, config.uniqueKeys, {
        unique: true,
      });
    },
    { logPermanentFailure: false, ...config.indexBuild },
  );
  const ignored = new Set<string>([
    ...DEFAULT_IGNORED_FIELDS,
    ...(config.extraIgnoredFields ?? []),
  ]);
  const defaultBuildWaitMs = config.buildWaitMs ?? DEFAULT_BUILD_WAIT_MS;
  const defaultStartupWaitMs = config.startupWaitMs ?? DEFAULT_STARTUP_WAIT_MS;
  const remediationHint = config.remediationHint ?? DEFAULT_REMEDIATION_HINT;

  let indexVerified = false;
  let nonTransientBlocked = false;
  let duplicateBlocked: Promise<DuplicateGroupReport[]> | null = null;

  function reportOnce(): Promise<DuplicateGroupReport[]> {
    if (!duplicateBlocked) {
      const pending = reportDuplicates(
        config.model(),
        config.duplicateKey,
        config.describeGroup,
        ignored,
        remediationHint,
      ).catch((error) => {
        if (duplicateBlocked === pending) {
          duplicateBlocked = null;
        }
        throw error;
      });
      duplicateBlocked = pending;
    }
    return duplicateBlocked;
  }

  function withTimeout<T>(promise: Promise<T>, waitMs: number, modelName: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new IndexesNotReadyError(modelName, waitMs)), waitMs);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  async function waitForIndexes(startupWaitMs: number, buildWaitMs: number): Promise<void> {
    const deadline = Date.now() + startupWaitMs;
    let transientAttempts = 0;

    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new IndexesNotReadyError(config.model().modelName, startupWaitMs);
      }

      try {
        const waitMs = Math.min(left, buildWaitMs);
        await gate({ waitMs, buildWaitMs });
        indexVerified = true;
        return;
      } catch (error) {
        const isTimeout = error instanceof IndexesNotReadyError;
        const isPeerBuild = isIndexBuildInProgress(error);
        const isTopology = isTransientTopologyError(error);
        if (!isTimeout && !isPeerBuild && !isTopology) {
          throw error;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new IndexesNotReadyError(config.model().modelName, startupWaitMs);
        }
        const delayMs = isTopology
          ? Math.min(TRANSIENT_BASE_DELAY_MS * 2 ** transientAttempts, TRANSIENT_MAX_DELAY_MS)
          : RETRY_SETTLE_MS;
        if (isTopology) {
          transientAttempts += 1;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, remaining)));
      }
    }
  }

  async function resolveNonTransientFailure(
    error: unknown,
    inspectWaitMs: number,
  ): Promise<boolean> {
    const model = config.model();
    try {
      if (
        await withTimeout(
          hasEquivalentUniqueIndex(model, requiredFields),
          inspectWaitMs,
          model.modelName,
        )
      ) {
        indexVerified = true;
        return true;
      }
    } catch {
      // Inspection failed (e.g. timeout or transient error); fall through to warning and continue.
    }
    if (!nonTransientBlocked) {
      nonTransientBlocked = true;
      const { collection } = model;
      logNonTransientIndexFailure(collection.collectionName, config.uniqueKeys, error);
    }
    return false;
  }

  async function ensureSeedIndexes(wait: SeedIndexWait = {}): Promise<SeedIndexResult> {
    if (indexVerified) {
      return { indexReady: true, duplicates: [] };
    }
    if (nonTransientBlocked) {
      return { indexReady: false, duplicates: [] };
    }
    if (duplicateBlocked) {
      return { indexReady: false, duplicates: await duplicateBlocked };
    }

    const startupWaitMs = wait.startupWaitMs ?? defaultStartupWaitMs;
    const buildWaitMs = wait.buildWaitMs ?? defaultBuildWaitMs;

    try {
      await waitForIndexes(startupWaitMs, buildWaitMs);
      return { indexReady: true, duplicates: [] };
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        const duplicates = await reportOnce();
        if (duplicates.length === 0) {
          duplicateBlocked = null;
          await waitForIndexes(startupWaitMs, buildWaitMs);
          return { indexReady: true, duplicates: [] };
        }
        return { indexReady: false, duplicates };
      }
      if (isNonTransientIndexError(error)) {
        const indexReady = await resolveNonTransientFailure(error, buildWaitMs);
        return { indexReady, duplicates: [] };
      }
      if (error instanceof IndexesNotReadyError && config.hasExistingDefaults) {
        const model = config.model();
        const defaultsPresent = await withTimeout(
          config.hasExistingDefaults(),
          buildWaitMs,
          model.modelName,
        ).catch(() => false);
        if (defaultsPresent) {
          const { collection } = model;
          const keyNames = Object.keys(config.uniqueKeys).join(', ');
          logger.warn(
            `[seed] Timed out waiting for unique index (${keyNames}) on "${collection.collectionName}" after ${startupWaitMs}ms; defaults already exist so startup is continuing without blocking.`,
          );
          return { indexReady: false, duplicates: [] };
        }
      }
      throw error;
    }
  }

  async function ensureIndexes(): Promise<void> {
    if (indexVerified || nonTransientBlocked) {
      return;
    }
    if (duplicateBlocked) {
      await duplicateBlocked;
      return;
    }
    try {
      await waitForIndexes(REQUEST_WAIT_MS, REQUEST_WAIT_MS);
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        const duplicates = await reportOnce();
        if (duplicates.length === 0) {
          duplicateBlocked = null;
          await waitForIndexes(REQUEST_WAIT_MS, REQUEST_WAIT_MS);
        }
        return;
      }
      if (isNonTransientIndexError(error)) {
        await resolveNonTransientFailure(error, REQUEST_WAIT_MS);
        return;
      }
      throw error;
    }
  }

  return { ensureSeedIndexes, ensureIndexes };
}
