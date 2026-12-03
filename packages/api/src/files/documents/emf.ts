import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { MetafileConvertOptions, MetafileConverter } from './metafiles';
import type { EmfWorkerJob, EmfWorkerMessage } from './emf-worker';

const IDLE_WORKER_TIMEOUT_MS = 30_000;
const MAX_IDLE_WORKERS = 1;

interface EmfWorkerSlot {
  worker: Worker;
  ready: Promise<boolean>;
  settleReady: (ok: boolean) => void;
  isReady: boolean;
  active: boolean;
  dead: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export interface WorkerMetafileConverter extends MetafileConverter {
  prepare(): Promise<boolean>;
  close(): Promise<void>;
}

function waitForReady(slot: EmfWorkerSlot, signal?: AbortSignal): Promise<boolean> {
  if (slot.isReady) {
    return Promise.resolve(true);
  }
  if (slot.dead || signal?.aborted) {
    return Promise.resolve(false);
  }
  if (!signal) {
    return slot.ready;
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => resolve(false);
    signal.addEventListener('abort', onAbort, { once: true });
    void slot.ready.then((ok) => {
      signal.removeEventListener('abort', onAbort);
      resolve(ok && !signal.aborted);
    });
  });
}

/**
 * Runs EMF/WMF-to-SVG conversion in a reusable, terminable worker thread so
 * synchronous CPU work inside `emf-converter` cannot overrun `options.timeoutMs`
 * or block the API event loop. Worker startup and module loading complete before
 * the conversion timer starts, and healthy idle workers stay warm for reuse.
 */
export function createWorkerMetafileConverter(workerPath: string): WorkerMetafileConverter {
  const slots = new Set<EmfWorkerSlot>();
  let closed = false;

  const remove = (slot: EmfWorkerSlot): void => {
    slot.dead = true;
    if (slot.idleTimer !== undefined) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = undefined;
    }
    slots.delete(slot);
    slot.settleReady(false);
  };

  const terminateSlot = (slot: EmfWorkerSlot): Promise<void> => {
    remove(slot);
    slot.worker.unref();
    return slot.worker
      .terminate()
      .then(() => undefined)
      .catch(() => undefined);
  };

  const park = (slot: EmfWorkerSlot): void => {
    if (closed || slot.dead) {
      void terminateSlot(slot);
      return;
    }
    let idleReadyCount = 0;
    for (const other of slots) {
      if (other !== slot && !other.active && !other.dead && other.isReady) {
        idleReadyCount++;
      }
    }
    if (idleReadyCount >= MAX_IDLE_WORKERS) {
      void terminateSlot(slot);
      return;
    }
    slot.active = false;
    slot.worker.unref();
    slot.idleTimer = setTimeout(() => {
      if (slot.active || slot.dead) {
        return;
      }
      void terminateSlot(slot);
    }, IDLE_WORKER_TIMEOUT_MS);
    slot.idleTimer.unref?.();
  };

  const spawn = (active: boolean): EmfWorkerSlot | null => {
    if (closed) {
      return null;
    }
    let worker: Worker;
    try {
      worker = new Worker(workerPath, { execArgv: [] });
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
    };
    worker.on('message', onReadyMessage);
    worker.on('error', () => remove(slot));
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
      idle.worker.ref();
      return idle;
    }
    return spawn(true);
  };

  return {
    async prepare(): Promise<boolean> {
      if (closed) {
        return false;
      }
      const existing = findIdleSlot();
      if (existing) {
        return (await existing.ready) && !closed;
      }
      const slot = spawn(false);
      if (!slot) {
        return false;
      }
      const ok = await slot.ready;
      if (ok && !slot.active && !slot.dead && slot.idleTimer === undefined) {
        park(slot);
      }
      return ok && !closed;
    },

    async toSvg(bytes: ArrayBuffer, options: MetafileConvertOptions): Promise<string | null> {
      if (closed || options.signal?.aborted) {
        return null;
      }
      const timeoutMs = Math.max(1, Math.floor(options.timeoutMs));
      const slot = acquire();
      if (!slot) {
        return null;
      }

      if (!slot.isReady) {
        const ready = await waitForReady(slot, options.signal);
        if (!ready || closed || slot.dead || options.signal?.aborted) {
          if (!slot.dead) {
            if (closed || (!ready && !options.signal?.aborted)) {
              await terminateSlot(slot);
            } else if (slot.isReady) {
              park(slot);
            } else {
              slot.active = false;
              slot.worker.unref();
              void slot.ready.then((ok) => {
                if (ok && !slot.active && !slot.dead && slot.idleTimer === undefined) {
                  park(slot);
                }
              });
            }
          }
          return null;
        }
      }

      return await new Promise<string | null>((resolve) => {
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
          park(slot);
          resolve(svg);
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
          const copy = bytes.slice(0);
          const job: EmfWorkerJob = {
            bytes: copy,
            idPrefix: options.idPrefix,
            maxRecords: options.maxRecords,
            maxCanvasDimension: options.maxCanvasDimension,
          };
          slot.worker.postMessage(job, [copy]);
        } catch {
          finish(null, true);
        }
      });
    },

    async close(): Promise<void> {
      closed = true;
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

/** Default `emf-converter` adapter implementing {@link MetafileConverter} on a terminable worker. */
export const emfMetafileConverter: MetafileConverter = {
  prepare: () => getDefaultConverter().prepare(),
  toSvg: (bytes, options) => getDefaultConverter().toSvg(bytes, options),
};
