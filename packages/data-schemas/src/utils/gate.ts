import type { IndexBuildOptions } from './retry';
import {
  settleIndexes,
  buildIndexWithRetry,
  createIndexesWithRetry,
  isIndexBuildInProgress,
  isTransientTopologyError,
} from './retry';
import logger from '~/config/winston';

/** Longest a request waits for an index build before it fails. */
const INDEX_WAIT_MS = 10_000;
/** Ceiling on the growing delay between replacements of a build that never settles. */
const MAX_STUCK_BUILD_MS = 60_000;
/** Exponential retry pauses for startup 40333 conflicts and transient topology faults; fixed internal pacing so startup recovers quickly without flooding MongoDB or adding an operator setting. */
const STARTUP_BACKOFF_BASE_MS = 200;
const STARTUP_BACKOFF_MAX_MS = 5_000;
/** Interval between reminder logs while a startup or background index build is still waiting; fixed as internal log throttling rather than a configurable timeout. */
const STARTUP_LOG_INTERVAL_MS = 60_000;

export class IndexesNotReadyError extends Error {
  readonly code = 'INDEXES_NOT_READY';

  constructor(
    readonly modelName: string,
    readonly waitMs: number,
  ) {
    super(`Indexes for ${modelName} not ready within ${waitMs}ms`);
    this.name = 'IndexesNotReadyError';
  }
}

type Indexed = Parameters<typeof createIndexesWithRetry>[0];

export interface IndexWait {
  /** Longest this caller waits. */
  waitMs?: number;
  /** Age at which a pending build counts as stuck, and how long it waits for a peer's build. */
  buildWaitMs?: number;
}

export function isRetryableIndexFailure(error: unknown): boolean {
  return (
    error instanceof IndexesNotReadyError ||
    isIndexBuildInProgress(error) ||
    isTransientTopologyError(error)
  );
}

/**
 * Gates writes on the indexes of a model, or of several built in turn. Callers share one build
 * until it succeeds, fails or outlives its deadline, after which the next caller replaces it. A
 * caller rejects with `IndexesNotReadyError` rather than waiting past its own deadline, so nothing
 * is written without the indexes.
 */
export function createIndexGate(
  models: () => Indexed | Indexed[],
  options: IndexBuildOptions = {},
): (wait?: IndexWait) => Promise<void> {
  let pending: Promise<void> | null = null;
  let settled = false;
  /** Active replacement waiters woken if an earlier slow attempt finishes first. */
  const waiters = new Set<() => void>();
  /** When a build that is still pending counts as stuck; infinite once it succeeds. */
  let stuckAt = 0;
  let currentStuckMs = 0;
  let replacements = 0;
  const targets = () => [models()].flat();
  const names = (set: Indexed[]) => set.map((target) => target.modelName).join(', ');

  function share(
    set: Indexed[],
    label: string,
    waitMs: number,
    buildWaitMs?: number,
  ): { build: Promise<void>; started: boolean } {
    if (settled) {
      return { build: Promise.resolve(), started: false };
    }
    if (pending && Date.now() < stuckAt) {
      return { build: pending, started: false };
    }
    const inTurn = async (build: (target: Indexed) => Promise<unknown>) => {
      for (const target of set) await build(target);
    };
    const replaced = pending;
    if (replaced) {
      replacements += 1;
    }
    const stuckMs =
      buildWaitMs === Infinity
        ? Infinity
        : Math.min((buildWaitMs ?? waitMs) * 2 ** replacements, MAX_STUCK_BUILD_MS);
    stuckAt = Date.now() + stuckMs;
    currentStuckMs = stuckMs;
    /** A replaced build must stop polling for a peer's build, or the loops would pile up. */
    const fallbackDeadline = Number.isFinite(stuckMs) ? stuckMs : 0;
    const settings = {
      peerBuildDeadlineMs: Number.isFinite(buildWaitMs) ? buildWaitMs : fallbackDeadline,
      ...options,
    };
    let running: Promise<void>;
    /** Mongoose memoizes `init()`, so once a build has stalled, waiting for it would hang again. */
    if (replacements === 0) {
      running = inTurn((target) => createIndexesWithRetry(target, settings));
    } else {
      const acceptExisting = settings.acceptExistingOnConflict !== false;
      const rebuild = buildIndexWithRetry(
        () => inTurn((target) => settleIndexes(target, acceptExisting)),
        `createIndexes(${label})`,
        settings,
      );
      /** The replaced build may only be slow; wake this attempt without leaving stale listeners. */
      let wake!: () => void;
      const earlierSuccess = new Promise<void>((resolve) => {
        wake = resolve;
        waiters.add(resolve);
      });
      running = Promise.race([rebuild, earlierSuccess]).finally(() => {
        waiters.delete(wake);
      });
    }
    const build: Promise<void> = running.then(
      () => {
        settled = true;
        stuckAt = Infinity;
        pending = null;
        for (const resolve of waiters) resolve();
        waiters.clear();
      },
      (error) => {
        if (pending === build) {
          pending = null;
        }
        throw error;
      },
    );
    pending = build;
    return { build, started: true };
  }

  return async function ready({ waitMs = INDEX_WAIT_MS, buildWaitMs }: IndexWait = {}) {
    if (settled) {
      return;
    }
    const set = targets();
    const label = names(set);
    const { build, started } = share(set, label, waitMs, buildWaitMs);
    if (settled) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        if (pending === build && (Date.now() >= stuckAt || (started && waitMs >= currentStuckMs))) {
          stuckAt = 0;
        }
        reject(new IndexesNotReadyError(label, waitMs));
      }, waitMs);
    });
    try {
      await Promise.race([build, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Waits until indexes exist or fail permanently: replaces once past a stuck init(), then awaits that attempt. */
export async function waitForIndexGate(
  gate: (wait?: IndexWait) => Promise<void>,
  getLabel: () => string,
  {
    buildWaitMs = INDEX_WAIT_MS,
    alreadyStalled = false,
    shouldStop,
    beforeRetry,
    unrefTimers = false,
  }: {
    buildWaitMs?: number;
    alreadyStalled?: boolean;
    shouldStop?: () => boolean;
    beforeRetry?: () => Promise<void>;
    unrefTimers?: boolean;
  } = {},
): Promise<void> {
  const startedAt = Date.now();
  let lastLogAt = startedAt;
  let replaced = alreadyStalled;
  let transientAttempts = 0;

  while (!shouldStop?.()) {
    if (beforeRetry) await beforeRetry();
    if (shouldStop?.()) return;
    /** Wakes once per log interval (6x buildWaitMs, capped at 60s) to emit progress without starting another build. */
    const waitMs = replaced ? Math.min(buildWaitMs * 6, STARTUP_LOG_INTERVAL_MS) : buildWaitMs;
    try {
      await gate({ waitMs, buildWaitMs: replaced ? Infinity : buildWaitMs });
      return;
    } catch (error) {
      if (!isRetryableIndexFailure(error)) {
        if (!shouldStop?.()) {
          logger.error(
            `[indexGate] Indexes for ${getLabel()} failed permanently: ${errorText(error)}`,
          );
        }
        throw error;
      }
      if (shouldStop?.()) return;
      const now = Date.now();
      if (now - lastLogAt >= STARTUP_LOG_INTERVAL_MS) {
        lastLogAt = now;
        logger.warn(
          `[indexGate] Still waiting for indexes of ${getLabel()} (${Math.round((now - startedAt) / 1000)}s elapsed; last error: ${errorText(error)})`,
        );
      }
      if (error instanceof IndexesNotReadyError) {
        replaced = true;
        continue;
      }
      const delayMs = Math.min(
        STARTUP_BACKOFF_BASE_MS * 2 ** transientAttempts++,
        STARTUP_BACKOFF_MAX_MS,
      );
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        if (unrefTimers) timer.unref?.();
      });
    }
  }
}

/** Startup gate with no total deadline while a build can still succeed; permanent errors fail at once. */
export function createStartupIndexGate(
  models: () => Indexed | Indexed[],
  options: IndexBuildOptions = {},
): (wait?: { buildWaitMs?: number }) => Promise<void> {
  const gate = createIndexGate(models, {
    peerBuildDeadlineMs: 0,
    logPermanentFailure: false,
    ...options,
  });
  const getLabel = () =>
    [models()]
      .flat()
      .map((target) => target.modelName)
      .join(', ');
  return ({ buildWaitMs = INDEX_WAIT_MS } = {}) =>
    waitForIndexGate(gate, getLabel, { buildWaitMs });
}

/**
 * For work that is never wrong without an index, only slower or, for an expiry index whose date
 * readers check themselves, keeping rows longer: waits as `createIndexGate` does, then logs and
 * goes on. A later call retries the build. It takes one index, so that one which cannot be built
 * never holds back another. Never use it for a unique index.
 */
export function createOptionalIndexGate(model: () => Indexed): () => Promise<void> {
  const ready = createIndexGate(model);
  let lastName = 'index';
  return async () => {
    try {
      lastName = model().modelName;
      await ready();
    } catch (error) {
      logger.warn(
        `[createOptionalIndexGate] Going on without ${lastName}: ${(error as Error).message}`,
      );
    }
  };
}
