import type { IndexBuildOptions } from './retry';
import { buildIndexWithRetry, createIndexesWithRetry } from './retry';
import logger from '~/config/winston';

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

type Indexed = Parameters<typeof createIndexesWithRetry>[0];

export interface IndexWait {
  /** Longest this caller waits. */
  waitMs?: number;
  /** Age at which a pending build counts as stuck, and how long it waits for a peer's build. */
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
  /** When a build that is still pending counts as stuck; infinite once it succeeds. */
  let stuckAt = 0;
  let replacements = 0;
  const targets = () => [models()].flat();
  const names = (set: Indexed[]) => set.map((target) => target.modelName).join(', ');

  function share(waitMs: number, buildWaitMs?: number): Promise<void> {
    if (pending && Date.now() < stuckAt) {
      return pending;
    }
    const set = targets();
    const inTurn = async (build: (target: Indexed) => Promise<unknown>) => {
      for (const target of set) await build(target);
    };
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
      running = inTurn((target) => createIndexesWithRetry(target, settings));
    } else {
      const rebuild = buildIndexWithRetry(
        () => inTurn(async (target) => await target.createIndexes()),
        `createIndexes(${names(set)})`,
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
      timer = setTimeout(() => reject(new IndexesNotReadyError(names(targets()), waitMs)), waitMs);
    });
    try {
      await Promise.race([share(waitMs, buildWaitMs), timeout]);
    } finally {
      clearTimeout(timer);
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
  return async () => {
    try {
      await ready();
    } catch (error) {
      logger.warn(
        `[createOptionalIndexGate] Going on without ${model().modelName}: ${(error as Error).message}`,
      );
    }
  };
}
