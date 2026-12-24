import { registrationBootstrapSchema } from 'librechat-data-provider';
import type { RegistrationBootstrap } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { IResourceLock, ResourceLockAcquireData, ResourceLockReleaseData } from '~/types';
import { buildIndexWithRetry, createIndexesWithRetry } from '~/utils/retry';
import { withStoredLease } from '~/utils/lease';
import logger from '~/config/winston';

/** A stuck index build must surface as an error instead of hanging the request. */
const INDEX_BUILD_WAIT_MS = 2_000;
/** Ceiling on the growing delay between replacements of a build that never settles. */
const MAX_STUCK_BUILD_MS = 60_000;

class ResourceLockIndexesNotReadyError extends Error {
  readonly code = 'RESOURCE_LOCK_INDEXES_NOT_READY';

  constructor(readonly waitMs: number) {
    super(`Lock indexes not ready within ${waitMs}ms`);
    this.name = 'ResourceLockIndexesNotReadyError';
  }
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error != null && (error as { code?: unknown }).code === 11000;
}

export function createResourceLockMethods(
  mongoose: typeof import('mongoose'),
  readTime = async (): Promise<Date> => {
    // $currentDate works on DocumentDB and FerretDB without update pipelines or admin privileges.
    const clocks = mongoose.connection.collection<{ _id: string; now: Date }>('resourceLockClocks');
    const clock = await clocks.findOneAndUpdate(
      { _id: 'lease' },
      { $currentDate: { now: true } },
      { upsert: true, returnDocument: 'after' },
    );
    if (!clock) {
      throw new Error('Database lease clock unavailable');
    }
    return clock.now;
  },
): {
  acquireResourceLock: (data: ResourceLockAcquireData) => Promise<boolean>;
  renewResourceLock: (data: ResourceLockAcquireData) => Promise<boolean>;
  releaseResourceLock: (data: ResourceLockReleaseData) => Promise<boolean>;
  withUserBootstrapLock: <T>(
    operation: (fence: () => Promise<void>) => Promise<T>,
    limits?: RegistrationBootstrap,
  ) => Promise<T>;
} {
  let indexesPromise: Promise<void> | null = null;
  /** When a build that is still pending counts as stuck; infinite once it succeeds. */
  let stuckAt = 0;
  let replacements = 0;

  /**
   * Shares one build until it settles or outlives its deadline; the next caller then replaces it.
   * Each replacement gets twice as long, so a stalled server does not collect pending builds.
   */
  function ensureIndexes(indexBuildWaitMs: number): Promise<void> {
    if (indexesPromise && Date.now() < stuckAt) {
      return indexesPromise;
    }
    const ResourceLock = mongoose.models.ResourceLock as Model<IResourceLock>;
    const options = { peerBuildDeadlineMs: indexBuildWaitMs };
    const replaced = indexesPromise;
    replacements = replaced ? replacements + 1 : 0;
    stuckAt = Date.now() + Math.min(indexBuildWaitMs * 2 ** replacements, MAX_STUCK_BUILD_MS);
    let running: Promise<void>;
    if (replaced) {
      /** Mongoose memoizes `init()`, so a replacement that waited for it would hang again. */
      const rebuild = buildIndexWithRetry(
        () => ResourceLock.createIndexes(),
        'createIndexes(ResourceLock)',
        options,
      );
      /** The replaced build may only be slow; its success still serves everyone waiting. */
      running = Promise.race([rebuild, replaced.catch(() => rebuild)]);
    } else {
      running = createIndexesWithRetry(ResourceLock, options);
    }
    const build: Promise<void> = running.then(
      () => {
        if (indexesPromise === build) {
          stuckAt = Infinity;
        }
      },
      (error) => {
        if (indexesPromise === build) {
          indexesPromise = null;
        }
        throw error;
      },
    );
    indexesPromise = build;
    return build;
  }

  /** Resolves false instead of waiting past the deadline on a stuck index build. */
  async function indexesReady(maxWaitMs: number, indexBuildWaitMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), maxWaitMs);
    });
    try {
      return await Promise.race([
        ensureIndexes(indexBuildWaitMs).then(() => true as const),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Existing rows keep their stored expiry. Clock-skew protection takes effect after old
   * writers stop and outstanding legacy leases are released or reach their stored expiry.
   *
   * Takes the lease for `key`, or takes over one whose holder let it expire.
   * Returns false on contention; throws if the indexes are not ready by the deadline.
   */
  async function acquireResourceLock({
    key,
    ownerId,
    ttlMs,
    readyWaitMs,
    indexBuildWaitMs = INDEX_BUILD_WAIT_MS,
  }: ResourceLockAcquireData): Promise<boolean> {
    const ResourceLock = mongoose.models.ResourceLock as Model<IResourceLock>;
    const waitMs = Math.min(readyWaitMs ?? indexBuildWaitMs, indexBuildWaitMs);
    if (!(await indexesReady(waitMs, indexBuildWaitMs))) {
      const error = new ResourceLockIndexesNotReadyError(waitMs);
      logger.error(`[ResourceLock] ${error.message}`, { code: error.code, waitMs });
      throw error;
    }
    const now = await readTime();
    const expiresAt = new Date(now.getTime() + ttlMs);
    try {
      await ResourceLock.create({ key, ownerId, expiresAt });
      return true;
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
    }
    const taken = await ResourceLock.findOneAndUpdate(
      { key, expiresAt: { $lte: now } },
      { $set: { ownerId, expiresAt } },
      { returnDocument: 'after' },
    ).lean();
    return taken != null;
  }

  /**
   * Extends the lease only while `ownerId` still holds it unexpired. A false result
   * means it was lost (expired or taken over) and the holder must not proceed.
   */
  async function renewResourceLock({
    key,
    ownerId,
    ttlMs,
  }: ResourceLockAcquireData): Promise<boolean> {
    const ResourceLock = mongoose.models.ResourceLock as Model<IResourceLock>;
    const now = await readTime();
    const renewed = await ResourceLock.findOneAndUpdate(
      { key, ownerId, expiresAt: { $gt: now } },
      /** $max keeps overlapping renewals from moving the expiry backwards. */
      { $max: { expiresAt: new Date(now.getTime() + ttlMs) } },
      { returnDocument: 'after' },
    ).lean();
    return renewed != null;
  }

  /** Releases the lease only for the owner that holds it; anyone else is a no-op. */
  async function releaseResourceLock({ key, ownerId }: ResourceLockReleaseData): Promise<boolean> {
    const ResourceLock = mongoose.models.ResourceLock as Model<IResourceLock>;
    const result = await ResourceLock.deleteOne({ key, ownerId });
    return result.deletedCount > 0;
  }

  const locks = { acquireResourceLock, renewResourceLock, releaseResourceLock };
  function withUserBootstrapLock<T>(
    operation: (fence: () => Promise<void>) => Promise<T>,
    limits?: RegistrationBootstrap,
  ): Promise<T> {
    return withStoredLease(
      locks,
      'user-bootstrap',
      operation,
      {
        busy: () => new Error('Initial user provisioning is busy'),
        unavailable: (cause?: unknown) => {
          throw Object.assign(new Error('Initial user provisioning lock is unavailable'), {
            cause,
          });
        },
        releaseFailure: () =>
          logger.warn('[ResourceLock] Could not release initial user provisioning lock'),
      },
      registrationBootstrapSchema.parse(limits ?? {}),
    );
  }

  return { ...locks, withUserBootstrapLock };
}

export type ResourceLockMethods = ReturnType<typeof createResourceLockMethods>;
