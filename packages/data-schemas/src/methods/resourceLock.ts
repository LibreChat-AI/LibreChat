import { registrationBootstrapSchema } from 'librechat-data-provider';
import type { RegistrationBootstrap } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { IResourceLock, ResourceLockAcquireData, ResourceLockReleaseData } from '~/types';
import { createIndexGate, IndexesNotReadyError } from '~/utils/gate';
import { withStoredLease } from '~/utils/lease';
import logger from '~/config/winston';

/** A stuck index build must surface as an error instead of hanging the request. */
const INDEX_BUILD_WAIT_MS = 2_000;
/** Timers can fire just before a build counts as stuck, so a retry waits until it does. */
const BOOTSTRAP_RETRY_MS = 50;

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

/** The database's time, so that leases do not depend on the clocks of the servers that hold them. */
export function createDatabaseClock(mongoose: typeof import('mongoose')): () => Promise<Date> {
  return async () => {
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
  };
}

export function createResourceLockMethods(
  mongoose: typeof import('mongoose'),
  readTime: () => Promise<Date> = createDatabaseClock(mongoose),
): {
  acquireResourceLock: (data: ResourceLockAcquireData) => Promise<boolean>;
  renewResourceLock: (data: ResourceLockAcquireData) => Promise<boolean>;
  releaseResourceLock: (data: ResourceLockReleaseData) => Promise<boolean>;
  withUserBootstrapLock: <T>(
    operation: (fence: () => Promise<void>) => Promise<T>,
    limits?: RegistrationBootstrap,
  ) => Promise<T>;
} {
  const ensureIndexes = createIndexGate(() => mongoose.models.ResourceLock as Model<IResourceLock>);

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
    try {
      await ensureIndexes({ waitMs, buildWaitMs: indexBuildWaitMs });
    } catch (error) {
      if (!(error instanceof IndexesNotReadyError)) {
        throw error;
      }
      const failure = new ResourceLockIndexesNotReadyError(waitMs);
      logger.error(`[ResourceLock] ${failure.message}`, { code: failure.code, waitMs });
      throw failure;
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

  /**
   * One readiness wait is capped so that a stuck index build gets replaced, but the bootstrap
   * deadline is longer: only a wait that used up the rest of it is final. Other errors are not
   * retried.
   */
  async function acquireBootstrapLock({
    readyWaitMs = 0,
    ...lock
  }: ResourceLockAcquireData): Promise<boolean> {
    const deadline = Date.now() + readyWaitMs;
    for (;;) {
      const left = Math.max(0, deadline - Date.now());
      try {
        return await acquireResourceLock({ ...lock, readyWaitMs: left });
      } catch (error) {
        if (!(error instanceof ResourceLockIndexesNotReadyError) || error.waitMs >= left) {
          throw error;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, BOOTSTRAP_RETRY_MS));
    }
  }

  function withUserBootstrapLock<T>(
    operation: (fence: () => Promise<void>) => Promise<T>,
    limits?: RegistrationBootstrap,
  ): Promise<T> {
    return withStoredLease(
      { ...locks, acquireResourceLock: acquireBootstrapLock },
      'user-bootstrap',
      operation,
      {
        busy: () =>
          Object.assign(new Error('Initial user provisioning is busy'), {
            code: 'USER_BOOTSTRAP_BUSY',
          }),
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
