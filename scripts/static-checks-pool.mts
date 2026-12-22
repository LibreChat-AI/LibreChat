/**
 * Concurrency and prerequisite-build coordination for `scripts/static-checks.mts`.
 */

export interface BuildResult {
  ok: boolean;
  output: string;
  failedScript?: string;
}

export interface ParsedConcurrency {
  concurrency?: number;
  error?: string;
}

/**
 * Resolves effective concurrency from `--concurrency`, `STATIC_CHECKS_CONCURRENCY`,
 * and `--serial`. Returns an error string on invalid or conflicting inputs.
 */
export function parseConcurrency(options: {
  flagValue: string | undefined;
  envValue: string | undefined;
  serial: boolean;
  defaultConcurrency: number;
}): ParsedConcurrency {
  if (options.serial && options.flagValue !== undefined) {
    return { error: '--serial and --concurrency cannot be combined' };
  }
  if (options.serial) {
    return { concurrency: 1 };
  }
  const raw = options.flagValue ?? options.envValue;
  if (raw === undefined || raw.trim() === '') {
    return { concurrency: Math.max(1, Math.floor(options.defaultConcurrency)) };
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    const source = options.flagValue !== undefined ? '--concurrency' : 'STATIC_CHECKS_CONCURRENCY';
    return { error: `${source} must be a positive integer, got "${raw}"` };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    const source = options.flagValue !== undefined ? '--concurrency' : 'STATIC_CHECKS_CONCURRENCY';
    return { error: `${source} must be a positive integer, got "${raw}"` };
  }
  return { concurrency: parsed };
}

/**
 * Bounded async semaphore capping active leaf subprocesses so nested parallelism
 * (checks plus multi-project typecheck/depcheck) cannot oversubscribe the host
 * or deadlock outer orchestration.
 */
export class ConcurrencyLimiter {
  #limit: number;
  #active = 0;
  #waiters: Array<() => void> = [];

  constructor(limit: number) {
    this.#limit = Math.max(1, Math.floor(limit));
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.#acquire();
    try {
      return await task();
    } finally {
      this.#release();
    }
  }

  #acquire(): Promise<void> {
    if (this.#active < this.#limit) {
      this.#active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.#waiters.push(() => {
        this.#active++;
        resolve();
      });
    });
  }

  #release(): void {
    this.#active--;
    const next = this.#waiters.shift();
    if (next) next();
  }
}

/**
 * Runs `worker` over `items` with up to `concurrency` tasks in flight and invokes
 * `onOrderedResult` strictly in input index order as head-of-line items complete.
 */
export async function runOrderedPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  onOrderedResult: (item: T, result: R, index: number) => void,
): Promise<void> {
  if (items.length === 0) return;
  const maxWorkers = Math.max(1, Math.min(Math.floor(concurrency), items.length));

  if (maxWorkers === 1) {
    for (let index = 0; index < items.length; index++) {
      const result = await worker(items[index], index);
      onOrderedResult(items[index], result, index);
    }
    return;
  }

  const results = new Map<number, R>();
  let nextToEmit = 0;
  let nextIndex = 0;

  const flush = (): void => {
    while (results.has(nextToEmit)) {
      const result = results.get(nextToEmit) as R;
      results.delete(nextToEmit);
      onOrderedResult(items[nextToEmit], result, nextToEmit);
      nextToEmit++;
    }
  };

  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      const result = await worker(items[index], index);
      results.set(index, result);
      flush();
    }
  };

  await Promise.all(Array.from({ length: maxWorkers }, () => runWorker()));
  flush();
}

/**
 * Deduplicates workspace build scripts and orders them according to `buildOrder`.
 */
export function planBuilds(
  requiredScripts: readonly string[],
  buildOrder: readonly string[],
): string[] {
  const wanted = new Set(requiredScripts);
  const ordered = buildOrder.filter((script) => wanted.has(script));
  const seen = new Set(ordered);
  for (const script of requiredScripts) {
    if (!seen.has(script)) {
      seen.add(script);
      ordered.push(script);
    }
  }
  return ordered;
}

/**
 * Runs each planned workspace build at most once before concurrent checks start,
 * preventing `dist/` write races. Independent sibling builds whose requested
 * dependencies in `buildDeps` have succeeded run concurrently up to `concurrency`;
 * if an upstream dependency fails, downstream dependents inherit its failure
 * without spawning broken builds while unrelated builds still run.
 */
export async function runPlannedBuilds(
  requiredScripts: readonly string[],
  buildOrder: readonly string[],
  buildDeps: Readonly<Record<string, readonly string[]>>,
  concurrency: number,
  execute: (script: string) => Promise<BuildResult>,
): Promise<Map<string, BuildResult>> {
  const plan = planBuilds(requiredScripts, buildOrder);
  const outcomes = new Map<string, BuildResult>();
  if (plan.length === 0) return outcomes;

  const plannedSet = new Set(plan);
  const maxWorkers = Math.max(1, Math.floor(concurrency));

  if (maxWorkers === 1) {
    for (const script of plan) {
      const failedDep = (buildDeps[script] ?? []).find(
        (dep) => plannedSet.has(dep) && outcomes.get(dep)?.ok === false,
      );
      if (failedDep) {
        outcomes.set(script, outcomes.get(failedDep) as BuildResult);
        continue;
      }
      const result = await execute(script);
      outcomes.set(
        script,
        result.ok ? result : { ...result, failedScript: result.failedScript ?? script },
      );
    }
    return outcomes;
  }

  const remaining = new Set(plan);
  while (remaining.size > 0) {
    let propagated = false;
    for (const script of [...remaining]) {
      const deps = (buildDeps[script] ?? []).filter((dep) => plannedSet.has(dep));
      const failedDep = deps.find((dep) => outcomes.get(dep)?.ok === false);
      if (failedDep) {
        outcomes.set(script, outcomes.get(failedDep) as BuildResult);
        remaining.delete(script);
        propagated = true;
      }
    }
    if (propagated) continue;

    const ready = plan.filter((script) => {
      if (!remaining.has(script)) return false;
      const deps = (buildDeps[script] ?? []).filter((dep) => plannedSet.has(dep));
      return deps.every((dep) => outcomes.get(dep)?.ok === true);
    });

    if (ready.length === 0) {
      throw new Error(`Cyclic build dependencies among: ${[...remaining].join(', ')}`);
    }

    const limiter = new ConcurrencyLimiter(maxWorkers);
    await Promise.all(
      ready.map((script) =>
        limiter.run(async () => {
          const result = await execute(script);
          outcomes.set(
            script,
            result.ok ? result : { ...result, failedScript: result.failedScript ?? script },
          );
          remaining.delete(script);
        }),
      ),
    );
  }

  return outcomes;
}
