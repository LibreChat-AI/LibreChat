import { randomUUID } from 'node:crypto';
import { logger, runAsSystem, tenantStorage } from '@librechat/data-schemas';
import {
  isMarketplaceEnabled,
  getMarketplaceConfig,
  TAKEDOWN_STEPS,
} from 'librechat-data-provider';
import type { TMarketplaceConfigInput } from 'librechat-data-provider';
import type { ListingJobRecord } from '@librechat/data-schemas';
import type { TakedownStep } from 'librechat-data-provider';
import type { DistributedLock } from '~/cache/lock';
import { getSafeErrorMetadata } from '~/utils/errors';

/** What a step sees of its job: the listing, the kind of takedown, and its own progress. */
export interface TakedownStepContext {
  /** Stable across requeues of the same listing's takedown, so state keyed by it survives a reset. */
  jobId: string;
  listingId: string;
  disableCopies: boolean;
  /** The last id this step finished, or undefined on its first run. */
  cursor?: string;
  /** Records progress so a retry resumes after `cursor`; false means the lease was lost. */
  save: (cursor: string) => Promise<boolean>;
}

/**
 * One takedown step. It must be idempotent and resumable from its cursor. A failure throws an
 * error whose `code` is a stable identifier; the job stores only that code.
 */
export type TakedownStepHandler = (context: TakedownStepContext) => Promise<void>;

export interface ListingJobRunnerDeps {
  /** The job store; plain ids in and out. */
  db: {
    claimListingJob(owner: string, leaseMs: number): Promise<ListingJobRecord | null>;
    saveListingJobCursor(params: {
      jobId: string;
      owner: string;
      step: string;
      cursor?: string;
      done?: boolean;
      leaseMs: number;
    }): Promise<boolean>;
    finishListingJob(params: {
      jobId: string;
      owner: string;
      error?: string;
      retryDelaysMs?: readonly number[];
      lockedRetryMinMs?: number;
      refund?: boolean;
    }): Promise<void>;
    hideListing(listingId: string, reason?: string): Promise<boolean>;
  };
  /** Serializes work on one listing across replicas; an in-process lock without Redis. */
  lock: DistributedLock;
  /**
   * Handlers by step. A step with no handler has nothing to do on this deployment yet: the
   * links that install copies and materialize MCP servers register theirs.
   */
  steps: Partial<Record<TakedownStep, TakedownStepHandler>>;
  /**
   * Runs a `materialize` job: applies an MCP listing's latest approved config after its approval's
   * commit failed. A throw retries the job; without it the job has nothing to do.
   */
  materialize?: (listingId: string) => Promise<void>;
  leaseMs?: number;
  intervalMs?: number;
  /** Delay before each retry of a failed job; their count is the number of attempts. */
  retryDelaysMs?: readonly number[];
  lockedRetryMinMs?: number;
  /** Returns true once process shutdown has started, refusing new starts. */
  isShuttingDown?: () => boolean;
}

const DEFAULT_LEASE_MS = 120_000;
const DEFAULT_INTERVAL_MS = 30_000;
const FALLBACK_ERROR = 'takedown_step_failed';

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[a-z0-9_]{1,64}$/i.test(code) ? code : FALLBACK_ERROR;
}

export interface ListingJobRunner {
  /** Claims and runs due jobs until none is left. Returns how many it finished or retried. */
  runOnce: () => Promise<number>;
  start: () => void;
  stop: () => Promise<void>;
}

/**
 * Runs takedown jobs. Each job is claimed by lease as system work, then processed inside its own
 * tenant under a per-listing lock, step by step in `TAKEDOWN_STEPS` order. A step already marked
 * done is skipped, so a retry resumes where the last attempt stopped.
 */
export function createListingJobRunner(deps: ListingJobRunnerDeps): ListingJobRunner {
  const leaseMs = deps.leaseMs ?? DEFAULT_LEASE_MS;
  const intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  const owner = `listing-jobs:${randomUUID()}`;
  let timer: NodeJS.Timeout | undefined;
  const inFlight = new Set<Promise<unknown>>();
  let stopped = false;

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

  /** `claimedAt` is taken before the claim, so the first deadline cannot outlast the claimed lease. */
  async function process(job: ListingJobRecord, claimedAt: number): Promise<void> {
    const listingId = job.listingId;
    const key = `marketplace:listing-job:${job.tenantId ?? ''}:${listingId}`;
    const token = await deps.lock.acquire(key, leaseMs);
    if (!token) {
      await deps.db.finishListingJob({
        jobId: job.id,
        owner,
        error: 'listing_locked',
        retryDelaysMs: deps.retryDelaysMs,
        lockedRetryMinMs: deps.lockedRetryMinMs,
        refund: true,
      });
      return;
    }
    /**
     * Keeps the lock and the job's lease alive while a step runs, however long it takes; the
     * steps' own cursor saves renew the lease too and report a lost one.
     */
    /** Set once a renewal finds the lock or the lease gone: another worker may own the job. */
    let lost = false;
    /** Until when a renewal has confirmed both the lock and the lease; a hung renewal cannot extend it. */
    let confirmed = claimedAt + leaseMs;
    const heartbeat = setInterval(
      () => {
        /** Once lost, the lock is left to expire so the job's new owner can take it. */
        if (lost) {
          clearInterval(heartbeat);
          return;
        }
        /** Each renewal marks the lease lost as it settles, so a hung one cannot hide the other's failure. */
        const started = Date.now();
        let renewed = 0;
        const watch = (renewal: Promise<unknown>) =>
          renewal.then(
            (value) => {
              if (value === false) {
                lost = true;
              } else if (++renewed === 2) {
                confirmed = Math.max(confirmed, started + leaseMs);
              }
            },
            (error: unknown) => {
              lost = true;
              logger.warn(
                '[marketplace] takedown lease renewal failed',
                getSafeErrorMetadata(error),
              );
            },
          );
        void watch(deps.lock.extend(key, token, leaseMs));
        void watch(deps.db.saveListingJobCursor({ jobId: job.id, owner, step: 'lease', leaseMs }));
      },
      Math.max(1_000, Math.floor(leaseMs / 3)),
    );
    heartbeat.unref?.();
    const finish = (error?: string) =>
      deps.db.finishListingJob({ jobId: job.id, owner, error, retryDelaysMs: deps.retryDelaysMs });
    try {
      /** Activation leaves the listing as it is: it only moves its server to the approved config. */
      if (job.type === 'materialize') {
        await deps.materialize?.(listingId);
        await finish();
        return;
      }
      /** The listing leaves browse before any step runs, even if the request stopped short. */
      await deps.db.hideListing(listingId, job.reason);
      for (const step of TAKEDOWN_STEPS) {
        if (job.steps?.includes(step)) {
          continue;
        }
        /** A worker that lost its lease starts no further step; the job's new owner runs it. */
        if (lost || Date.now() > confirmed) {
          return;
        }
        const handler = deps.steps[step];
        if (handler) {
          await handler({
            jobId: job.id,
            listingId,
            disableCopies: job.disableCopies === true,
            cursor: job.cursors?.[step],
            /** A lost lock or an unconfirmed lease reads as lost to the step, which then stops. */
            save: async (cursor) => {
              if (lost || Date.now() > confirmed) {
                return false;
              }
              const kept = await deps.db.saveListingJobCursor({
                jobId: job.id,
                owner,
                step,
                cursor,
                leaseMs,
              });
              /** A save the database refused means the job's lease went to another worker. */
              if (!kept) {
                lost = true;
              }
              return kept;
            },
          });
        }
        /** A handler that stopped on a lost lease left work behind: the step is not marked done. */
        if (lost || Date.now() > confirmed) {
          return;
        }
        const kept = await deps.db.saveListingJobCursor({
          jobId: job.id,
          owner,
          step,
          done: true,
          leaseMs,
        });
        if (!kept) {
          return;
        }
      }
      await finish();
    } catch (error) {
      logger.warn('[marketplace] listing job failed', {
        listingId,
        ...getSafeErrorMetadata(error),
      });
      await finish(errorCode(error));
    } finally {
      clearInterval(heartbeat);
      await deps.lock.release(key, token).catch(() => false);
    }
  }

  function runOnce(): Promise<number> {
    if (stopped) {
      return Promise.resolve(0);
    }
    return track(async () => {
      let handled = 0;
      for (;;) {
        if (stopped) {
          return handled;
        }
        const claimedAt = Date.now();
        const job = await runAsSystem(() => deps.db.claimListingJob(owner, leaseMs));
        if (!job) {
          return handled;
        }
        await tenantStorage.run({ tenantId: job.tenantId }, () => process(job, claimedAt));
        handled += 1;
      }
    });
  }

  function tick(): void {
    if (stopped || inFlight.size > 0) {
      return;
    }
    void runOnce().catch((error: unknown) => {
      logger.error('[marketplace] listing job sweep failed', getSafeErrorMetadata(error));
    });
  }

  return {
    runOnce,
    start() {
      if (stopped || timer != null || deps.isShuttingDown?.()) {
        return;
      }
      timer = setInterval(tick, intervalMs);
      timer.unref?.();
      tick();
    },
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

/**
 * Starts the takedown sweep when Marketplace v2 is on, and nothing otherwise, so a deployment
 * without the marketplace runs no extra timer or query.
 */
export function startListingJobs(
  config: { marketplace?: TMarketplaceConfigInput } | undefined,
  deps: ListingJobRunnerDeps,
): ListingJobRunner | null {
  if (!isMarketplaceEnabled(config) || deps.isShuttingDown?.()) {
    return null;
  }
  const { leaseMs, intervalMs, retryDelaysMs, lockedRetryMinMs } = getMarketplaceConfig(
    config?.marketplace,
  ).takedown;
  const runner = createListingJobRunner({
    leaseMs,
    intervalMs,
    retryDelaysMs,
    lockedRetryMinMs,
    ...deps,
  });
  runner.start();
  return runner;
}
