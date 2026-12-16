import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { DraftAnswer, DraftResult, DraftJob } from './draft';
import { endWorker, forkWorker } from '~/utils/fork';

const IDLE_MS = 30_000;
/** Also what a config from a server of an older release gets, which lacks the setting. */
const START_MS = 15_000;

export interface CheckerOptions {
  /** Time the check of one text may take. */
  timeoutMs?: number;
  /** Calls running at once for this server. There is no queue: more are answered `busy`. */
  maxConcurrent?: number;
  /** Memory one call may use for the text and everything made from it. */
  heapMb?: number;
}

/**
 * `busy`: the server has no room for the check right now, or could not start a process in time.
 * `check_failed`: the content needed more time or memory than a call may use. Which of the two
 * ends a call first depends on the machine, so the same content must not get two answers.
 */
export type CheckerError = { code: 'busy' | 'check_failed' };

export type CheckerResult = DraftResult | { ok: false; error: CheckerError };

export interface CheckOptions {
  /** Time a process may take to start, which says nothing about the text. */
  startMs?: number;
  signal?: AbortSignal;
}

export interface DraftChecker {
  run: (job: DraftJob, options?: CheckOptions) => Promise<CheckerResult>;
  close: () => Promise<void>;
}

interface Slot {
  worker: ChildProcess;
  active: boolean;
  /** Whether the process has started and takes texts. */
  ready: boolean;
  idleTimer?: NodeJS.Timeout;
}

/**
 * Node aborts when its memory limit is reached. Windows has no signals and reports the exit code;
 * `SIGKILL` that we did not send comes from a system that is short of memory.
 */
const isOutOfMemory = (code: number | null, signal: NodeJS.Signals | null): boolean =>
  code === 134 || signal === 'SIGABRT' || signal === 'SIGKILL';

/**
 * Runs edits and syntax checks in processes of their own. The text comes from a model or from
 * another user, and a parser cannot be interrupted: on the main thread one hostile file would
 * hold up every request. A thread that overruns its memory limit can also end the server. Nothing
 * from the text is ever executed.
 */
export function createDraftChecker(
  workerPath: string,
  { timeoutMs = 2000, maxConcurrent = 4, heapMb = 128 }: CheckerOptions = {},
): DraftChecker {
  const slots = new Set<Slot>();
  let active = 0;
  let closed = false;

  const remove = (slot: Slot): Promise<void> => {
    clearTimeout(slot.idleTimer);
    slots.delete(slot);
    return endWorker(slot.worker);
  };

  const acquire = (): Slot => {
    for (const slot of slots) {
      if (!slot.active) {
        clearTimeout(slot.idleTimer);
        slot.active = true;
        slot.worker.ref();
        slot.worker.channel?.ref();
        return slot;
      }
    }
    const worker = forkWorker(workerPath, heapMb);
    const slot: Slot = { worker, active: true, ready: false };
    slots.add(slot);
    worker.on('exit', () => {
      clearTimeout(slot.idleTimer);
      slots.delete(slot);
    });
    return slot;
  };

  const release = (slot: Slot): void => {
    slot.active = false;
    slot.worker.unref();
    slot.worker.channel?.unref();
    slot.idleTimer = setTimeout(() => void remove(slot), IDLE_MS);
    slot.idleTimer.unref();
  };

  const execute = (
    slot: Slot,
    job: DraftJob,
    { startMs = START_MS, signal }: CheckOptions,
  ): Promise<CheckerResult> =>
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
        /** The slot counts as used until the process is really gone. */
        void remove(slot).then(done, done);
      };
      const fail = (code: CheckerError['code']): void =>
        settle(false, () => resolve({ ok: false, error: { code } }));
      const crash = (): void =>
        settle(false, () => reject(new Error('The artifact check stopped unexpectedly')));
      const limit = (): NodeJS.Timeout =>
        slot.ready
          ? setTimeout(() => fail('check_failed'), timeoutMs)
          : setTimeout(() => fail('busy'), startMs);
      const onMessage = (message: DraftAnswer): void => {
        if (message !== 'ready') {
          settle(true, () => resolve(message));
          return;
        }
        /** Sent before the process reads the text, so the text gets its full time and no more. */
        slot.ready = true;
        clearTimeout(timer);
        timer = limit();
      };
      /** A process that died while the text was being sent reports the broken pipe first. */
      const onError = (): void => {
        if (worker.pid === undefined) {
          crash();
        }
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null): void =>
        isOutOfMemory(code, signal) ? fail('check_failed') : crash();
      const onAbort = (): void =>
        settle(false, () => reject(new DOMException('Artifact check cancelled', 'AbortError')));
      let timer = limit();
      worker.on('message', onMessage);
      worker.on('error', onError);
      worker.once('exit', onExit);
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.send(job);
    });

  return {
    async run(job, options = {}) {
      options.signal?.throwIfAborted();
      if (closed || active >= maxConcurrent) {
        return { ok: false, error: { code: 'busy' } };
      }
      active++;
      try {
        return await execute(acquire(), job, options);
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
