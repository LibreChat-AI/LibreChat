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
/** Default overall startup budget for one-shot startup index checks across stuck-build retries. */
const STARTUP_WAIT_MS = 30_000;
/** Brief pause before retrying a stalled or transient startup index build. */
const RETRY_SETTLE_MS = 50;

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

export interface StartupIndexWait {
  /** Overall startup wait budget across replacements and transient topology retries. */
  startupWaitMs?: number;
  /** Per-attempt wait before replacing a stalled build. */
  buildWaitMs?: number;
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
  let resolveReady!: () => void;
  /** Resolves once any attempt (original or replacement) finishes, avoiding chained races. */
  const firstSuccess = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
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
      return { build: firstSuccess, started: false };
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
    const stuckMs = Math.min((buildWaitMs ?? waitMs) * 2 ** replacements, MAX_STUCK_BUILD_MS);
    stuckAt = Date.now() + stuckMs;
    currentStuckMs = stuckMs;
    /** A replaced build must stop polling for a peer's build, or the loops would pile up. */
    const settings = { peerBuildDeadlineMs: buildWaitMs ?? stuckMs, ...options };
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
      /** The replaced build may only be slow; its success still serves everyone waiting. */
      running = Promise.race([rebuild, firstSuccess]);
    }
    const build: Promise<void> = running.then(
      () => {
        settled = true;
        stuckAt = Infinity;
        pending = firstSuccess;
        resolveReady();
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

/**
 * Bounded startup gate backed by `createIndexGate`. Retries stalled builds, DocumentDB 40333
 * conflicts, and transient primary failovers until `startupWaitMs` so a stuck `Model.init()`
 * is replaced without hanging startup forever or running without required unique indexes.
 */
export function createStartupIndexGate(
  models: () => Indexed | Indexed[],
  options: IndexBuildOptions = {},
): (wait?: StartupIndexWait) => Promise<void> {
  const gate = createIndexGate(models, options);
  const label = () =>
    [models()]
      .flat()
      .map((target) => target.modelName)
      .join(', ');
  return async function ensure({
    startupWaitMs = STARTUP_WAIT_MS,
    buildWaitMs = INDEX_WAIT_MS,
  }: StartupIndexWait = {}): Promise<void> {
    const deadline = Date.now() + startupWaitMs;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) throw new IndexesNotReadyError(label(), startupWaitMs);
      try {
        await gate({ waitMs: Math.min(left, buildWaitMs), buildWaitMs });
        return;
      } catch (error) {
        const retryable =
          error instanceof IndexesNotReadyError ||
          isIndexBuildInProgress(error) ||
          isTransientTopologyError(error);
        const remaining = deadline - Date.now();
        if (!retryable) throw error;
        if (remaining <= 0) throw new IndexesNotReadyError(label(), startupWaitMs);
        await new Promise((resolve) => setTimeout(resolve, Math.min(RETRY_SETTLE_MS, remaining)));
      }
    }
  };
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
