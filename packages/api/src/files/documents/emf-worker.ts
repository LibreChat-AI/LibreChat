import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { convertMetafileToSvg } from 'emf-converter';
import type { EmfGuardData } from './emf-guard';

export interface EmfWorkerJob {
  bytes: ArrayBuffer;
  idPrefix: string;
  maxRecords: number;
  maxCanvasDimension: number;
  /** A longer result is dropped here, so that the server never has to hold it. */
  maxSvgBytes?: number;
}

export type EmfWorkerReply = { ok: true; svg: string | null } | { ok: false };

export type EmfWorkerMessage = { ready: true } | EmfWorkerReply;

/**
 * Memory a conversion may add to that of the idle process. Pictures that fit the default time
 * limit need up to 270 MB, garbage of earlier ones included.
 */
const MEMORY_BYTES = 384 * 1024 * 1024;

const busy = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
const setBusy = (value: 0 | 1): void => {
  Atomics.store(busy, 0, value);
  Atomics.notify(busy, 0);
};

process.on('message', async (job: EmfWorkerJob) => {
  let reply: EmfWorkerReply;
  setBusy(1);
  try {
    const svg = await convertMetafileToSvg(job.bytes, {
      idPrefix: job.idPrefix,
      maxRecords: job.maxRecords,
      maxCanvasDimension: job.maxCanvasDimension,
    });
    const fits = svg !== null && svg.length <= (job.maxSvgBytes ?? Infinity);
    reply = { ok: true, svg: fits ? svg : null };
  } catch {
    reply = { ok: false };
  }
  setBusy(0);
  process.send?.(reply);
});

/* Warm emf-converter's optional canvas probe once at boot so startup does not
 * burn the per-file conversion time budget. */
void convertMetafileToSvg(new ArrayBuffer(0))
  .catch(() => null)
  .finally(() => {
    const guard = new Worker(path.join(__dirname, 'emf-guard.cjs'), {
      workerData: {
        busy,
        baseBytes: process.memoryUsage.rss(),
        limitBytes: MEMORY_BYTES,
      } satisfies EmfGuardData,
    });
    guard.unref(); /* or it would keep the process alive after the server is gone */
    guard.once('online', () => process.send?.({ ready: true } satisfies EmfWorkerMessage));
  });
