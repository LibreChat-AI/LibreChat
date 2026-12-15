import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { DraftJob, DraftResult } from './draft';

const IDLE_MS = 30_000;
const HEAP_MB = 128;

export interface CheckerOptions {
  /** Time one call may take, the start of a thread included. */
  timeoutMs?: number;
  /** Calls running at once in this process. There is no queue: more are answered `busy`. */
  maxConcurrent?: number;
}

/** `check_failed`: the content needed more memory than a thread may use. */
export type CheckerError = { code: 'busy' | 'check_timeout' | 'check_failed' };

export type CheckerResult = DraftResult | { ok: false; error: CheckerError };

export interface DraftChecker {
  run: (job: DraftJob, signal?: AbortSignal) => Promise<CheckerResult>;
  close: () => Promise<void>;
}

interface Slot {
  worker: Worker;
  active: boolean;
  idleTimer?: NodeJS.Timeout;
}

const isOutOfMemory = (error: Error): boolean =>
  'code' in error && error.code === 'ERR_WORKER_OUT_OF_MEMORY';

/**
 * Runs edits and syntax checks on worker threads. The text comes from a model or from another
 * user, and a parser cannot be interrupted: on the main thread one hostile file would hold up
 * every request of the process. Nothing from the text is ever executed.
 */
export function createDraftChecker(
  workerPath: string,
  { timeoutMs = 2000, maxConcurrent = 4 }: CheckerOptions = {},
): DraftChecker {
  const slots = new Set<Slot>();
  let active = 0;
  let closed = false;

  const remove = (slot: Slot): Promise<number> => {
    clearTimeout(slot.idleTimer);
    slots.delete(slot);
    return slot.worker.terminate();
  };

  const acquire = (): Slot => {
    for (const slot of slots) {
      if (!slot.active) {
        clearTimeout(slot.idleTimer);
        slot.active = true;
        slot.worker.ref();
        return slot;
      }
    }
    const worker = new Worker(workerPath, {
      /** It only parses text, so it gets none of the secrets of this process. */
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: HEAP_MB },
    });
    const slot: Slot = { worker, active: true };
    slots.add(slot);
    /** An idle thread that dies must not take the process with it. */
    worker.on('error', () => undefined);
    worker.on('exit', () => {
      clearTimeout(slot.idleTimer);
      slots.delete(slot);
    });
    return slot;
  };

  const release = (slot: Slot): void => {
    slot.active = false;
    slot.worker.unref();
    slot.idleTimer = setTimeout(() => void remove(slot), IDLE_MS);
    slot.idleTimer.unref();
  };

  const execute = (slot: Slot, job: DraftJob, signal?: AbortSignal): Promise<CheckerResult> =>
    new Promise((resolve, reject) => {
      const { worker } = slot;
      const settle = (keep: boolean, done: () => void): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
        if (keep && !closed) {
          release(slot);
          done();
          return;
        }
        /** The slot counts as used until the thread is really gone. */
        void remove(slot).then(done, done);
      };
      const fail = (code: CheckerError['code']): void =>
        settle(false, () => resolve({ ok: false, error: { code } }));
      const crash = (): void =>
        settle(false, () => reject(new Error('The artifact check stopped unexpectedly')));
      const onMessage = (result: DraftResult): void => settle(true, () => resolve(result));
      const onError = (error: Error): void =>
        isOutOfMemory(error) ? fail('check_failed') : crash();
      const onExit = (): void => crash();
      const onAbort = (): void =>
        settle(false, () => reject(new DOMException('Artifact check cancelled', 'AbortError')));
      const timer = setTimeout(() => fail('check_timeout'), timeoutMs);
      worker.once('message', onMessage);
      worker.once('error', onError);
      worker.once('exit', onExit);
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.postMessage(job);
    });

  return {
    async run(job, signal) {
      signal?.throwIfAborted();
      if (closed || active >= maxConcurrent) {
        return { ok: false, error: { code: 'busy' } };
      }
      active++;
      try {
        return await execute(acquire(), job, signal);
      } finally {
        active--;
      }
    },
    async close() {
      closed = true;
      await Promise.all(Array.from(slots, remove));
    },
  };
}

/** Path of the worker in the built package. */
export const draftWorkerPath = (): string =>
  path.join(path.dirname(require.resolve('@librechat/api')), 'exhibit/worker.cjs');
