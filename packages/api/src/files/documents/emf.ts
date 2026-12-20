import path from 'node:path';
import { DEFAULT_PPTX_METAFILE_LIMITS } from 'librechat-data-provider';
import type { ChildProcess } from 'node:child_process';
import type {
  MetafileConvertOptions,
  MetafileConverter,
  MetafileConverterSession,
  MetafileSessionOptions,
} from './metafiles';
import type { EmfWorkerJob, EmfWorkerMessage } from './emf-worker';
import { endWorker, forkWorker } from '~/utils/fork';

interface EmfWorkerSlot {
  worker: ChildProcess;
  ready: Promise<boolean>;
  settleReady: (ok: boolean) => void;
  isReady: boolean;
  active: boolean;
  dead: boolean;
  startupWaiters: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  ended?: Promise<void>;
}

/** The converter's JavaScript values. Its pictures are outside the heap: see `emf-guard.ts`. */
const HEAP_MB = 128;

/**
 * Processes alive at once, those being stopped included. As many as previews are rendered at once
 * (`OFFICE_HTML_CONCURRENCY`); a document beyond that keeps its pictures unconverted.
 */
const MAX_WORKERS = 2;

export interface WorkerMetafileConverterOptions {
  maxStartupMs?: number;
  maxIdleWorkers?: number;
  idleWorkerMs?: number;
}

export interface WorkerMetafileConverter extends MetafileConverter {
  openSession(options?: MetafileSessionOptions): Promise<MetafileConverterSession | null>;
  close(): Promise<void>;
}

/**
 * Runs EMF/WMF-to-SVG conversion in a reusable, terminable process so that
 * synchronous CPU work inside `emf-converter` cannot overrun `options.timeoutMs`
 * or block the API event loop, and a picture cannot use up the memory of the server:
 * it ends its own process and counts as unconvertible. Process startup is bounded separately from
 * `options.timeoutMs`, and idle process retention follows the configured limits.
 */
export function createWorkerMetafileConverter(
  workerPath: string,
  defaults: WorkerMetafileConverterOptions = {},
): WorkerMetafileConverter {
  const defaultStartupMs = defaults.maxStartupMs ?? DEFAULT_PPTX_METAFILE_LIMITS.maxStartupMs;
  const defaultMaxIdle = defaults.maxIdleWorkers ?? DEFAULT_PPTX_METAFILE_LIMITS.maxIdleWorkers;
  const defaultIdleMs = defaults.idleWorkerMs ?? DEFAULT_PPTX_METAFILE_LIMITS.idleWorkerMs;
  const slots = new Set<EmfWorkerSlot>();
  let closed = false;

  const retire = (slot: EmfWorkerSlot): void => {
    slot.dead = true;
    if (slot.idleTimer !== undefined) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = undefined;
    }
    slot.settleReady(false);
  };

  const remove = (slot: EmfWorkerSlot): void => {
    retire(slot);
    slots.delete(slot);
  };

  /** Resolves once the process is gone; until then it counts towards `MAX_WORKERS`. */
  const terminateSlot = (slot: EmfWorkerSlot): Promise<void> => {
    retire(slot);
    slot.ended ??= endWorker(slot.worker).then(() => remove(slot));
    return slot.ended;
  };

  const ref = ({ worker }: EmfWorkerSlot): void => {
    worker.ref();
    worker.channel?.ref();
  };

  const unref = ({ worker }: EmfWorkerSlot): void => {
    worker.unref();
    worker.channel?.unref();
  };

  /** Unlike a thread, a process would finish its picture after the server has exited. */
  const killAll = (): void => {
    for (const { worker } of slots) {
      worker.kill('SIGKILL');
    }
  };
  process.once('exit', killAll);

  const trimIdle = (maxIdle: number, keep?: EmfWorkerSlot): void => {
    let retained = 0;
    for (const slot of [...slots]) {
      if (slot === keep || slot.active || slot.dead || !slot.isReady) {
        continue;
      }
      if (retained < maxIdle) {
        retained++;
        continue;
      }
      void terminateSlot(slot);
    }
  };

  const park = (slot: EmfWorkerSlot, maxIdle: number, idleMs: number): Promise<void> => {
    if (closed || slot.dead || maxIdle <= 0 || idleMs <= 0) {
      trimIdle(Math.max(0, maxIdle), slot);
      return terminateSlot(slot);
    }
    trimIdle(maxIdle - 1, slot);
    slot.active = false;
    unref(slot);
    slot.idleTimer = setTimeout(() => {
      if (slot.active || slot.dead) {
        return;
      }
      void terminateSlot(slot);
    }, idleMs);
    slot.idleTimer.unref?.();
    return Promise.resolve();
  };

  const spawn = (active: boolean): EmfWorkerSlot | null => {
    if (closed || slots.size >= MAX_WORKERS) {
      return null;
    }
    let worker: ChildProcess;
    try {
      worker = forkWorker(workerPath, HEAP_MB);
    } catch {
      return null;
    }
    let resolveReady!: (ok: boolean) => void;
    let readySettled = false;
    const ready = new Promise<boolean>((resolve) => {
      resolveReady = resolve;
    });
    const onReadyMessage = (msg: EmfWorkerMessage): void => {
      if ('ready' in msg && msg.ready) {
        slot.isReady = true;
        settleReady(true);
      }
    };
    const settleReady = (ok: boolean): void => {
      if (readySettled) {
        return;
      }
      readySettled = true;
      worker.off('message', onReadyMessage);
      resolveReady(ok);
    };
    const slot: EmfWorkerSlot = {
      worker,
      ready,
      settleReady,
      isReady: false,
      active,
      dead: false,
      startupWaiters: 0,
    };
    worker.on('message', onReadyMessage);
    worker.on('error', () => void terminateSlot(slot));
    worker.on('exit', () => remove(slot));
    slots.add(slot);
    return slot;
  };

  const findIdleSlot = (): EmfWorkerSlot | undefined => {
    let booting: EmfWorkerSlot | undefined;
    for (const slot of slots) {
      if (slot.active || slot.dead) {
        continue;
      }
      if (slot.isReady) {
        return slot;
      }
      booting ??= slot;
    }
    return booting;
  };

  const acquire = (): EmfWorkerSlot | null => {
    if (closed) {
      return null;
    }
    const idle = findIdleSlot();
    if (idle) {
      if (idle.idleTimer !== undefined) {
        clearTimeout(idle.idleTimer);
        idle.idleTimer = undefined;
      }
      idle.active = true;
      ref(idle);
      return idle;
    }
    return spawn(true);
  };

  const waitForReady = async (
    slot: EmfWorkerSlot,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    if (slot.isReady) {
      return !closed && !signal?.aborted;
    }
    if (slot.dead || closed || signal?.aborted || timeoutMs <= 0) {
      return false;
    }
    slot.startupWaiters++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<boolean>((resolve) => {
        let done = false;
        const finish = (ok: boolean): void => {
          if (done) {
            return;
          }
          done = true;
          resolve(ok);
        };
        timer = setTimeout(() => finish(false), Math.max(1, Math.floor(timeoutMs)));
        timer.unref?.();
        if (signal) {
          onAbort = () => finish(false);
          signal.addEventListener('abort', onAbort, { once: true });
        }
        void slot.ready.then((ok) => finish(ok && !closed && !signal?.aborted));
      });
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      slot.startupWaiters--;
    }
  };

  const acquireReadySlot = async (
    startupMs: number,
    maxIdle: number,
    idleMs: number,
    signal?: AbortSignal,
  ): Promise<EmfWorkerSlot | null> => {
    if (closed || signal?.aborted || startupMs <= 0) {
      return null;
    }
    const slot = acquire();
    if (!slot) {
      return null;
    }
    if (!slot.isReady) {
      const ready = await waitForReady(slot, startupMs, signal);
      if (!ready || closed || slot.dead || signal?.aborted) {
        if (!slot.dead) {
          if (closed || (!slot.isReady && slot.startupWaiters === 0)) {
            await terminateSlot(slot);
          } else if (slot.isReady) {
            await park(slot, maxIdle, idleMs);
          } else {
            slot.active = false;
            unref(slot);
          }
        }
        return null;
      }
    }
    return slot;
  };

  const runOnSlot = (
    slot: EmfWorkerSlot,
    bytes: ArrayBuffer,
    options: MetafileConvertOptions,
    keepSlot: boolean,
    maxIdle: number,
    idleMs: number,
  ): Promise<string | null> => {
    const timeoutMs = Math.max(1, Math.floor(options.timeoutMs));
    return new Promise<string | null>((resolve) => {
      let settled = false;
      const cleanupListeners = (): void => {
        slot.worker.off('message', onMessage);
        slot.worker.off('error', onError);
        slot.worker.off('exit', onExit);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const finish = (svg: string | null, terminate: boolean): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        cleanupListeners();
        if (terminate || closed || slot.dead) {
          void terminateSlot(slot).finally(() => resolve(svg));
          return;
        }
        if (keepSlot) {
          resolve(svg);
          return;
        }
        void park(slot, maxIdle, idleMs).finally(() => resolve(svg));
      };

      const onMessage = (msg: EmfWorkerMessage): void => {
        if ('ready' in msg) {
          return;
        }
        finish(msg.ok ? msg.svg : null, false);
      };
      const onError = (): void => finish(null, true);
      const onExit = (): void => finish(null, true);
      const onAbort = (): void => finish(null, true);

      const timer = setTimeout(() => finish(null, true), timeoutMs);
      timer.unref?.();

      slot.worker.on('message', onMessage);
      slot.worker.once('error', onError);
      slot.worker.once('exit', onExit);
      options.signal?.addEventListener('abort', onAbort, { once: true });

      if (options.signal?.aborted) {
        finish(null, true);
        return;
      }

      try {
        const job: EmfWorkerJob = {
          bytes,
          idPrefix: options.idPrefix,
          maxRecords: options.maxRecords,
          maxCanvasDimension: options.maxCanvasDimension,
          maxSvgBytes: options.maxSvgBytes,
        };
        slot.worker.send(job);
      } catch {
        finish(null, true);
      }
    });
  };

  return {
    async openSession(options?: MetafileSessionOptions): Promise<MetafileConverterSession | null> {
      const startupMs = options?.timeoutMs ?? defaultStartupMs;
      const maxIdle = options?.maxIdleWorkers ?? defaultMaxIdle;
      const idleMs = options?.idleWorkerMs ?? defaultIdleMs;
      const slot = await acquireReadySlot(startupMs, maxIdle, idleMs, options?.signal);
      if (!slot) {
        return null;
      }
      let current: EmfWorkerSlot | null = slot;
      let sessionClosed = false;

      return {
        get alive(): boolean {
          return !sessionClosed && !closed && current !== null && !current.dead;
        },

        async toSvg(
          bytes: ArrayBuffer,
          convertOptions: MetafileConvertOptions,
        ): Promise<string | null> {
          if (sessionClosed || closed || convertOptions.signal?.aborted) {
            return null;
          }
          if (!current || current.dead) {
            return null;
          }
          return runOnSlot(current, bytes, convertOptions, true, maxIdle, idleMs);
        },

        async close(): Promise<void> {
          if (sessionClosed) {
            return;
          }
          sessionClosed = true;
          const held = current;
          current = null;
          if (!held || held.dead) {
            /* The next document may need the place of a process that is still being stopped. */
            await held?.ended;
            if (maxIdle <= 0 || idleMs <= 0) {
              trimIdle(0);
            }
            return;
          }
          await park(held, maxIdle, idleMs);
        },
      };
    },

    async toSvg(bytes: ArrayBuffer, options: MetafileConvertOptions): Promise<string | null> {
      const startupMs = options.startupTimeoutMs ?? defaultStartupMs;
      const maxIdle = options.maxIdleWorkers ?? defaultMaxIdle;
      const idleMs = options.idleWorkerMs ?? defaultIdleMs;
      const slot = await acquireReadySlot(startupMs, maxIdle, idleMs, options.signal);
      if (!slot) {
        return null;
      }
      return runOnSlot(slot, bytes, options, false, maxIdle, idleMs);
    },

    async close(): Promise<void> {
      closed = true;
      process.off('exit', killAll);
      await Promise.all([...slots].map((slot) => terminateSlot(slot)));
    },
  };
}

let defaultConverter: WorkerMetafileConverter | undefined;

function getDefaultConverter(): WorkerMetafileConverter {
  defaultConverter ??= createWorkerMetafileConverter(
    path.join(path.dirname(require.resolve('@librechat/api')), 'files/documents/emf-worker.cjs'),
  );
  return defaultConverter;
}

/** Default `emf-converter` adapter implementing {@link MetafileConverter} on a terminable process. */
export const emfMetafileConverter: MetafileConverter = {
  openSession: (options) => getDefaultConverter().openSession(options),
  toSvg: (bytes, options) => getDefaultConverter().toSvg(bytes, options),
};
