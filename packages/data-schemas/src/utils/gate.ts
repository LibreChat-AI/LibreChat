import type { IndexBuildOptions } from './retry';
import { buildIndexWithRetry, createIndexesWithRetry } from './retry';

/** Longest a request waits for an index build before it fails. */
const INDEX_WAIT_MS = 10_000;
/** Ceiling on the growing delay between replacements of a build that never settles. */
const MAX_STUCK_BUILD_MS = 60_000;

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

export interface IndexWait {
  /** Longest this caller waits. */
  waitMs?: number;
  /** Age at which a pending build counts as stuck, and how long it waits for a peer's build. */
  buildWaitMs?: number;
}

/**
 * Gates writes on a model's indexes. Callers share one build until it succeeds, fails or outlives
 * its deadline, after which the next caller replaces it. A caller rejects with
 * `IndexesNotReadyError` rather than waiting past its own deadline, so nothing is written
 * without the indexes.
 */
export function createIndexGate(
  model: () => Parameters<typeof createIndexesWithRetry>[0],
  options: IndexBuildOptions = {},
): (wait?: IndexWait) => Promise<void> {
  let pending: Promise<void> | null = null;
  /** When a build that is still pending counts as stuck; infinite once it succeeds. */
  let stuckAt = 0;
  let replacements = 0;

  function share(waitMs: number, buildWaitMs?: number): Promise<void> {
    if (pending && Date.now() < stuckAt) {
      return pending;
    }
    const target = model();
    const replaced = pending;
    if (replaced) {
      replacements += 1;
    }
    const stuckMs = Math.min((buildWaitMs ?? waitMs) * 2 ** replacements, MAX_STUCK_BUILD_MS);
    stuckAt = Date.now() + stuckMs;
    /** A replaced build must stop polling for a peer's build, or the loops would pile up. */
    const settings = { peerBuildDeadlineMs: buildWaitMs ?? stuckMs, ...options };
    let running: Promise<void>;
    /** Mongoose memoizes `init()`, so once a build has stalled, waiting for it would hang again. */
    if (replacements === 0) {
      running = createIndexesWithRetry(target, settings);
    } else {
      const rebuild = buildIndexWithRetry(
        async () => void (await target.createIndexes()),
        `createIndexes(${target.modelName})`,
        settings,
      );
      /** The replaced build may only be slow; its success still serves everyone waiting. */
      running = replaced ? Promise.race([rebuild, replaced.catch(() => rebuild)]) : rebuild;
    }
    const build: Promise<void> = running.then(
      () => {
        if (pending === build) {
          stuckAt = Infinity;
        }
      },
      (error) => {
        if (pending === build) {
          pending = null;
        }
        throw error;
      },
    );
    pending = build;
    return build;
  }

  return async function ready({ waitMs = INDEX_WAIT_MS, buildWaitMs }: IndexWait = {}) {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new IndexesNotReadyError(model().modelName, waitMs)), waitMs);
    });
    try {
      await Promise.race([share(waitMs, buildWaitMs), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
}
