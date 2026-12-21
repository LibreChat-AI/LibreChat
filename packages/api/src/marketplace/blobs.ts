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
}

export interface BlobSweep {
  /** Examines one batch and returns how many blobs it deleted. */
  runOnce: () => Promise<number>;
  stop: () => void;
}

/** Deletes listing text no version references, a bounded batch per tick, walking the collection by id. */
export function createBlobSweep(deps: BlobSweepDeps): BlobSweep {
  let after: string | undefined;
  let running = false;
  const key = 'marketplace:blob-sweep';

  async function runOnce(): Promise<number> {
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
  }

  const timer = setInterval(() => {
    if (running) {
      return;
    }
    running = true;
    runOnce()
      .catch((error: unknown) =>
        logger.warn('[marketplace] blob sweep failed', getSafeErrorMetadata(error)),
      )
      .finally(() => {
        running = false;
      });
  }, deps.intervalMs);
  timer.unref?.();

  return { runOnce, stop: () => clearInterval(timer) };
}

/** Starts the sweep when the marketplace is on and `marketplace.blobs.sweepIntervalMs` is set; off by default. */
export function startBlobSweep(
  config: { marketplace?: TMarketplaceConfigInput } | undefined,
  deps: Pick<BlobSweepDeps, 'db' | 'lock'>,
): BlobSweep | null {
  if (!isMarketplaceEnabled(config)) {
    return null;
  }
  const { sweepIntervalMs, graceMs, batchSize } = getMarketplaceConfig(config?.marketplace).blobs;
  if (sweepIntervalMs <= 0) {
    return null;
  }
  return createBlobSweep({ ...deps, intervalMs: sweepIntervalMs, graceMs, batchSize });
}
