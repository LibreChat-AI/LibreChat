import { isDeepStrictEqual } from 'node:util';
import type { Collection, Document, IndexSpecification } from 'mongodb';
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

const DEFAULT_IGNORED_FIELDS: readonly string[] = ['_id', '__v', 'createdAt', 'updatedAt'];

interface SeedModel {
  modelName: string;
  collection: Pick<Collection<Document>, 'collectionName' | 'createIndex' | 'find'>;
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
  uniqueKeys: IndexSpecification;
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
  return (
    typeof error === 'object' &&
    error != null &&
    (error as { code?: unknown }).code === 11000 &&
    !('writeErrors' in error)
  );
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

const DEFAULT_REMEDIATION_HINT =
  'See UPGRADING.md and run `node config/repair-authorization-duplicates.js --dry-run` with writers paused so the unique index can be built.';

/**
 * Builds two index gates sharing one `createIndexGate` targeting only the collection's
 * compound unique index:
 * - Building only the compound unique index avoids code 85/86 conflicts with pre-tenancy
 *   single-field unique indexes (`name_1`, `accessRoleId_1`, `value_1`) during upgrades.
 * - `ensureSeedIndexes`: startup path with bounded retry across slow builds and DocumentDB
 *   40333 peer-build contention. On pre-existing E11000 duplicates, logs a clear read-only
 *   diagnostic once without deleting records or breaking startup.
 * - `ensureIndexes`: request-time path capped at 10s; if pre-existing duplicates block the
 *   unique index, reports once rather than blocking all writes across tenants.
 */
export function createSeedIndexGate(config: SeedIndexGateConfig): {
  ensureSeedIndexes: (wait?: SeedIndexWait) => Promise<SeedIndexResult>;
  ensureIndexes: () => Promise<void>;
} {
  const gate = createIndexGate(() => {
    const model = config.model();
    return collectionIndex(model.modelName, () => model.collection, config.uniqueKeys, {
      unique: true,
    });
  }, config.indexBuild);
  const ignored = new Set<string>([
    ...DEFAULT_IGNORED_FIELDS,
    ...(config.extraIgnoredFields ?? []),
  ]);
  const defaultBuildWaitMs = config.buildWaitMs ?? DEFAULT_BUILD_WAIT_MS;
  const defaultStartupWaitMs = config.startupWaitMs ?? DEFAULT_STARTUP_WAIT_MS;
  const remediationHint = config.remediationHint ?? DEFAULT_REMEDIATION_HINT;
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

  async function waitForIndexes(startupWaitMs: number, buildWaitMs: number): Promise<void> {
    const deadline = Date.now() + startupWaitMs;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new IndexesNotReadyError(config.model().modelName, startupWaitMs);
      }
      const waitMs = Math.min(left, buildWaitMs);
      try {
        await gate({ waitMs, buildWaitMs });
        return;
      } catch (error) {
        if (!(error instanceof IndexesNotReadyError) && !isIndexBuildInProgress(error)) {
          throw error;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new IndexesNotReadyError(config.model().modelName, startupWaitMs);
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(RETRY_SETTLE_MS, remaining)));
      }
    }
  }

  async function ensureSeedIndexes(wait: SeedIndexWait = {}): Promise<SeedIndexResult> {
    if (duplicateBlocked) {
      return { indexReady: false, duplicates: await duplicateBlocked };
    }
    const startupWaitMs = wait.startupWaitMs ?? defaultStartupWaitMs;
    const buildWaitMs = wait.buildWaitMs ?? defaultBuildWaitMs;

    try {
      await waitForIndexes(startupWaitMs, buildWaitMs);
      return { indexReady: true, duplicates: [] };
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
    }

    const duplicates = await reportOnce();
    if (duplicates.length === 0) {
      duplicateBlocked = null;
      await waitForIndexes(startupWaitMs, buildWaitMs);
      return { indexReady: true, duplicates: [] };
    }
    return { indexReady: false, duplicates };
  }

  async function ensureIndexes(): Promise<void> {
    if (duplicateBlocked) {
      await duplicateBlocked;
      return;
    }
    try {
      await gate({ waitMs: REQUEST_WAIT_MS });
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
      const duplicates = await reportOnce();
      if (duplicates.length === 0) {
        duplicateBlocked = null;
        await gate({ waitMs: REQUEST_WAIT_MS });
      }
    }
  }

  return { ensureSeedIndexes, ensureIndexes };
}
