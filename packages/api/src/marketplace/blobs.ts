import { logger, runAsSystem } from '@librechat/data-schemas';
import { isMarketplaceEnabled, getMarketplaceConfig } from 'librechat-data-provider';
import type { TMarketplaceConfigInput } from 'librechat-data-provider';
import type { DistributedLock } from '~/cache/lock';
import { getSafeErrorMetadata } from '~/utils/errors';

export interface BlobSweepDeps {
  db: {
    sweepUnreferencedListingBlobs(params: {
      olderThan: Date;
      limit: number;
      after?: string;
    }): Promise<{ deleted: number; next?: string }>;
  };
  /** Keeps replicas from sweeping at once. */
  lock: DistributedLock;
  intervalMs: number;
  graceMs: number;
  batchSize: number;
  /** Returns true once process shutdown has started, refusing new starts. */
  isShuttingDown?: () => boolean;
}

export interface BlobSweep {
  /** Examines one batch and returns how many blobs it deleted. */
  runOnce: () => Promise<number>;
  stop: () => Promise<void>;
}

/** Deletes listing text no version references, a bounded batch per tick, walking the collection by id. */
export function createBlobSweep(deps: BlobSweepDeps): BlobSweep {
  let after: string | undefined;
  let stopped = deps.isShuttingDown?.() === true;
  const inFlight = new Set<Promise<unknown>>();
  let timer: NodeJS.Timeout | undefined;
  const key = 'marketplace:blob-sweep';

  function track<T>(work: () => Promise<T>): Promise<T> {
    const promise = work();
    const settled = promise.then(
      () => undefined,
      () => undefined,
    );
    inFlight.add(settled);
    void settled.finally(() => {
      inFlight.delete(settled);
    });
    return promise;
  }

  function runOnce(): Promise<number> {
    if (stopped) {
      return Promise.resolve(0);
    }
    return track(async () => {
      const token = await deps.lock.acquire(key, Math.max(deps.intervalMs, 60_000));
      if (!token) {
        return 0;
      }
      try {
        const { deleted, next } = await runAsSystem(() =>
          deps.db.sweepUnreferencedListingBlobs({
            olderThan: new Date(Date.now() - deps.graceMs),
            limit: deps.batchSize,
            after,
          }),
        );
        after = next;
        return deleted;
      } finally {
        await deps.lock.release(key, token).catch(() => false);
      }
    });
  }

  const tick = (): void => {
    if (stopped || inFlight.size > 0) {
      return;
    }
    void runOnce().catch((error: unknown) => {
      logger.warn('[marketplace] blob sweep failed', getSafeErrorMetadata(error));
    });
  };

  if (!stopped) {
    timer = setInterval(tick, deps.intervalMs);
    timer.unref?.();
  }

  return {
    runOnce,
    async stop(): Promise<void> {
      stopped = true;
      if (timer != null) {
        clearInterval(timer);
        timer = undefined;
      }
      while (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
    },
  };
}

/** Starts the sweep when the marketplace is on and `marketplace.blobs.sweepIntervalMs` is set; off by default. */
export function startBlobSweep(
  config: { marketplace?: TMarketplaceConfigInput } | undefined,
  deps: Pick<BlobSweepDeps, 'db' | 'lock' | 'isShuttingDown'>,
): BlobSweep | null {
  if (!isMarketplaceEnabled(config) || deps.isShuttingDown?.()) {
    return null;
  }
  const { sweepIntervalMs, graceMs, batchSize } = getMarketplaceConfig(config?.marketplace).blobs;
  if (sweepIntervalMs <= 0) {
    return null;
  }
  return createBlobSweep({ ...deps, intervalMs: sweepIntervalMs, graceMs, batchSize });
}
