import { setImmediate as nextTurn } from 'node:timers/promises';

/** Work that yields where its caller may pause, and returns its result. */
export type Steps<T> = Generator<void, T, void>;

/** How long a check works before it lets other requests run: far below what a person notices. */
const WORK_MS = 10;

/** Runs all steps at once. */
export function finish<T>(steps: Steps<T>): T {
  let step = steps.next();
  while (step.done !== true) step = steps.next();
  return step.value;
}

/** Runs the steps with pauses, in which other requests run. An aborted signal ends it there. */
export async function finishWithPauses<T>(steps: Steps<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  let resumed = performance.now();
  let step = steps.next();
  while (step.done !== true) {
    if (performance.now() - resumed >= WORK_MS) {
      await nextTurn();
      signal?.throwIfAborted();
      resumed = performance.now();
    }
    step = steps.next();
  }
  return step.value;
}
