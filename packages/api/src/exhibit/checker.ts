import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { DraftAnswer, DraftResult, DraftJob } from './draft';
import { endWorker, forkWorker } from '~/utils/fork';

const IDLE_MS = 30_000;
/** Also what a config from a server of an older release gets, which lacks the setting. */
const START_MS = 15_000;
/**
 * How long a limit that has passed still waits for an answer. When this process was held up, the
 * timer fires before an answer that is already there has been read.
 */
const LAST_LOOK_MS = 100;
const ATTEMPTS = 2;

type FailureReason =
  /** No place to check it got free in time. */
  | 'no_place'
  /** The process did not start in time. */
  | 'start'
  | 'time'
  | 'memory'
  | 'crash';

export interface CheckerOptions {
  /** Time the check of one text may take. */
  timeoutMs?: number;
  /** Calls running at once for this server. More wait for their turn. */
  maxConcurrent?: number;
  /** Memory one call may use for the text and everything made from it. */
  heapMb?: number;
  logger?: { warn: (message: string, details: CheckFailure) => void };
  isShuttingDown?: () => boolean;
}

/** One attempt without a verdict, for the log. Holds nothing of the content. */
export interface CheckFailure {
  reason: FailureReason;
  attempt: number;
  durationMs: number;
  bytes: number;
  files: number;
  edits: number;
  /** Whether the process was started for this call. */
  isFresh: boolean;
}

/**
 * Both say that there is no verdict, never that something is wrong with the content.
 * `busy`: the check could not begin in time. `check_failed`: it began and did not finish, twice.
 * Whether time or memory ends a call first depends on the machine, so that is only in the log.
 */
export type CheckerError = { code: 'busy' | 'check_failed' };

export type CheckerResult = DraftResult | { ok: false; error: CheckerError };

export interface CheckOptions {
  /**
   * Time until a check must have begun: until a place is free and its process has started. That
   * says nothing about the text.
   */
  startMs?: number;
  signal?: AbortSignal;
  /** Read stored edit sources only after a checker slot has been reserved. */
  loadSources?: (signal: AbortSignal) => Promise<Pick<DraftJob, 'sources' | 'binary'>>;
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
  exiting?: Promise<void>;
}

type Attempt = { result: DraftResult } | { failed: FailureReason; isFresh: boolean };

/**
 * Node aborts when its memory limit is reached. Windows has no signals and reports the exit code;
 * `SIGKILL` that we did not send comes from a system that is short of memory.
 */
const isOutOfMemory = (code: number | null, signal: NodeJS.Signals | null): boolean =>
  code === 134 || signal === 'SIGABRT' || signal === 'SIGKILL';

const cancelled = (): DOMException => new DOMException('Artifact check cancelled', 'AbortError');

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw cancelled();
  }
}

async function loadBeforeDeadline(
  load: NonNullable<CheckOptions['loadSources']>,
  remainingMs: number,
  signal?: AbortSignal,
  closeSignal?: AbortSignal,
) {
  const deadline = AbortSignal.timeout(Math.max(remainingMs, 0));
  const signals: AbortSignal[] = [deadline];
  if (signal) {
    signals.push(signal);
  }
  if (closeSignal) {
    signals.push(closeSignal);
  }
  const budget = AbortSignal.any(signals);
  let onAbort: () => void = () => undefined;
  try {
    budget.throwIfAborted();
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(budget.reason);
      budget.addEventListener('abort', onAbort, { once: true });
    });
    return await Promise.race([load(budget), aborted]);
  } catch (error) {
    throwIfCancelled(signal);
    if (deadline.aborted || closeSignal?.aborted) return undefined;
    throw error;
  } finally {
    budget.removeEventListener('abort', onAbort);
  }
}

/** Calls back after `ms` and a last look. Returns what stops it. */
function limit(ms: number, onPassed: () => void): () => void {
  let timer = setTimeout(() => {
    timer = setTimeout(onPassed, LAST_LOOK_MS);
  }, ms);
  return () => clearTimeout(timer);
}

/** Hands out `count` places in the order they were asked for. */
function createLine(count: number) {
  const waiting = new Set<(hasPlace: boolean) => void>();
  let taken = 0;
  return {
    enter: (ms: number, signal?: AbortSignal): Promise<boolean> => {
      if (taken < count) {
        taken++;
        return Promise.resolve(true);
      }
      return new Promise((resolve, reject) => {
        const leave = (): void => {
          stop();
          waiting.delete(settle);
          signal?.removeEventListener('abort', onAbort);
        };
        const settle = (hasPlace: boolean): void => {
          leave();
          resolve(hasPlace);
        };
        const onAbort = (): void => {
          leave();
          reject(cancelled());
        };
        const stop = limit(ms, () => settle(false));
        waiting.add(settle);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    /** Passes the place on to whoever waits longest. */
    leave: (): void => {
      const [next] = waiting;
      if (next) {
        next(true);
      } else {
        taken--;
      }
    },
    close: (): void => waiting.forEach((settle) => settle(false)),
  };
}

const sizeOf = ({ files, edits, sources }: DraftJob): number =>
  [
    ...files.map(({ content }) => content),
    ...edits.flatMap(({ old_text, new_text }) => [old_text, new_text]),
    ...sources.values(),
  ].reduce((total, text) => total + Buffer.byteLength(text), 0);

/**
 * Runs edits and syntax checks in processes of their own. The text comes from a model or from
 * another user, and a parser cannot be interrupted: on the main thread one hostile file would
 * hold up every request. A worker thread is not enough: `--max-old-space-size` on the server, which
 * our image sets, replaces the memory limit of its threads, and a thread that does overrun its
 * limit can end the server. Nothing from the text is ever executed.
 *
 * The limits are there for content that would never end, not to judge ordinary content. So an
 * attempt without a verdict is repeated once in a new process, as the fault may have been ours.
 */
export function createDraftChecker(
  workerPath: string,
  {
    timeoutMs = 2000,
    maxConcurrent = 4,
    heapMb = 128,
    logger,
    isShuttingDown = () => false,
  }: CheckerOptions = {},
): DraftChecker {
  const slots = new Set<Slot>();
  const pendingExits = new Set<Promise<void>>();
  const line = createLine(maxConcurrent);
  const closeController = new AbortController();
  let closed = false;
  const isClosed = (): boolean => closed || isShuttingDown();

  const remove = (slot: Slot): Promise<void> => {
    clearTimeout(slot.idleTimer);
    slots.delete(slot);
    if (slot.exiting == null) {
      const exiting = endWorker(slot.worker).finally(() => {
        pendingExits.delete(exiting);
      });
      slot.exiting = exiting;
      pendingExits.add(exiting);
    }
    return slot.exiting;
  };

  const takeIdle = (): Slot | undefined => {
    for (const slot of slots) {
      if (!slot.active) {
        clearTimeout(slot.idleTimer);
        slot.active = true;
        slot.worker.ref();
        slot.worker.channel?.ref();
        return slot;
      }
    }
    return undefined;
  };

  const start = (): Slot => {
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
    startMs: number,
    signal?: AbortSignal,
  ): Promise<Attempt> =>
    new Promise((resolve, reject) => {
      const { worker } = slot;
      const isFresh = !slot.ready;
      const settle = (keep: boolean, done: () => void): void => {
        stop();
        signal?.removeEventListener('abort', onAbort);
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
        if (keep && !isClosed()) {
          release(slot);
          done();
          return;
        }
        /** The slot counts as used until the process is really gone. */
        void remove(slot).then(done, done);
      };
      const fail = (failed: FailureReason): void =>
        settle(false, () => resolve({ failed, isFresh }));
      const watch = (): (() => void) =>
        slot.ready ? limit(timeoutMs, () => fail('time')) : limit(startMs, () => fail('start'));
      const onMessage = (message: DraftAnswer): void => {
        if (message !== 'ready') {
          settle(true, () => resolve({ result: message }));
          return;
        }
        /** Sent before the process reads the text, so the text gets its full time and no more. */
        slot.ready = true;
        stop();
        stop = watch();
      };
      /** A process that died while the text was being sent reports the broken pipe first. */
      const onError = (): void => {
        if (worker.pid === undefined) {
          fail('crash');
        }
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null): void =>
        fail(isOutOfMemory(code, signal) ? 'memory' : 'crash');
      const onAbort = (): void => settle(false, () => reject(cancelled()));
      let stop = watch();
      worker.on('message', onMessage);
      worker.on('error', onError);
      worker.once('exit', onExit);
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.send(job);
    });

  return {
    async run(job, { startMs = START_MS, signal, loadSources } = {}) {
      signal?.throwIfAborted();
      const askedAt = Date.now();
      const report = (reason: FailureReason, attempt: number, since: number, isFresh: boolean) =>
        logger?.warn('[exhibit] Artifact check gave no verdict', {
          reason,
          attempt,
          isFresh,
          bytes: sizeOf(job),
          files: job.files.length,
          edits: job.edits.length,
          durationMs: Date.now() - since,
        });
      if (isClosed()) {
        return { ok: false, error: { code: 'busy' } };
      }
      if (!(await line.enter(startMs, signal))) {
        if (!isClosed()) {
          report('no_place', 1, askedAt, false);
        }
        return { ok: false, error: { code: 'busy' } };
      }
      try {
        throwIfCancelled(signal);
        if (isClosed()) {
          return { ok: false, error: { code: 'busy' } };
        }
        if (loadSources) {
          const sources = await loadBeforeDeadline(
            loadSources,
            startMs - (Date.now() - askedAt),
            signal,
            closeController.signal,
          );
          if (!sources || isClosed()) return { ok: false, error: { code: 'busy' } };
          job = { ...job, ...sources };
        }
        for (let attempt = 1; attempt <= ATTEMPTS && !isClosed(); attempt++) {
          throwIfCancelled(signal);
          const since = Date.now();
          const slot = (attempt === 1 && takeIdle()) || start();
          /** The wait for a place counts, so that a call never waits for much longer than this. */
          const left = attempt === 1 ? Math.max(startMs - (since - askedAt), 0) : startMs;
          const outcome = await execute(slot, job, left, signal);
          if ('result' in outcome) {
            return outcome.result;
          }
          if (!isClosed()) {
            report(outcome.failed, attempt, since, outcome.isFresh);
          }
          /** Ending the process takes a moment. Without a verdict the caller may save unchecked. */
          throwIfCancelled(signal);
          if (outcome.failed === 'start') {
            return { ok: false, error: { code: 'busy' } };
          }
        }
        return { ok: false, error: { code: isClosed() ? 'busy' : 'check_failed' } };
      } finally {
        line.leave();
      }
    },
    async close() {
      closed = true;
      closeController.abort();
      line.close();
      while (slots.size > 0 || pendingExits.size > 0) {
        await Promise.all([...Array.from(slots, remove), ...Array.from(pendingExits)]);
      }
    },
  };
}

/** Path of the worker in the built package. */
export const draftWorkerPath = (): string =>
  path.join(path.dirname(require.resolve('@librechat/api')), 'exhibit/worker.cjs');
