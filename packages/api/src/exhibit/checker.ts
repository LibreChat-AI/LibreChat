import path from 'node:path';
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { DraftJob, DraftResult } from './draft';

const IDLE_MS = 30_000;

export interface CheckerOptions {
  /** Time one call may take, the start of a process included. */
  timeoutMs?: number;
  /** Calls running at once for this server. There is no queue: more are answered `busy`. */
  maxConcurrent?: number;
  /** Memory one call may use for the text and everything made from it. */
  heapMb?: number;
}

/**
 * `check_failed`: the content needed more time or memory than a call may use. Which of the two
 * ends a call first depends on the machine, so the same content must not get two answers.
 */
export type CheckerError = { code: 'busy' | 'check_failed' };

export type CheckerResult = DraftResult | { ok: false; error: CheckerError };

export interface DraftChecker {
  run: (job: DraftJob, signal?: AbortSignal) => Promise<CheckerResult>;
  close: () => Promise<void>;
}

interface Slot {
  worker: ChildProcess;
  active: boolean;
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
 * hold up every request. A worker thread is not enough: `--max-old-space-size` on the server, which
 * our image sets, replaces the memory limit of its threads, and a thread that does overrun its
 * limit can end the server. Nothing from the text is ever executed.
 */
export function createDraftChecker(
  workerPath: string,
  { timeoutMs = 2000, maxConcurrent = 4, heapMb = 128 }: CheckerOptions = {},
): DraftChecker {
  const slots = new Set<Slot>();
  let active = 0;
  let closed = false;

  const remove = (slot: Slot): Promise<void> => {
    const { worker } = slot;
    clearTimeout(slot.idleTimer);
    slots.delete(slot);
    if (worker.exitCode !== null || worker.signalCode !== null || worker.pid === undefined) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      worker.once('exit', () => resolve());
      worker.kill('SIGKILL');
    });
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
    const worker = fork(workerPath, [], {
      /** It only parses text, so it gets none of the secrets of this process. */
      env: {},
      execArgv: [`--max-old-space-size=${heapMb}`, '--max-semi-space-size=8'],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const slot: Slot = { worker, active: true };
    slots.add(slot);
    /** Without a listener, an idle process that fails would end this one. */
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
    slot.worker.channel?.unref();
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
        /** The slot counts as used until the process is really gone. */
        void remove(slot).then(done, done);
      };
      const fail = (code: CheckerError['code']): void =>
        settle(false, () => resolve({ ok: false, error: { code } }));
      const crash = (): void =>
        settle(false, () => reject(new Error('The artifact check stopped unexpectedly')));
      const onMessage = (result: DraftResult): void => settle(true, () => resolve(result));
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
      const timer = setTimeout(() => fail('check_failed'), timeoutMs);
      worker.once('message', onMessage);
      worker.on('error', onError);
      worker.once('exit', onExit);
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.send(job);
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
