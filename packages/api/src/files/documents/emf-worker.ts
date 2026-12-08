import { parentPort } from 'node:worker_threads';
import { convertMetafileToSvg } from 'emf-converter';

export interface EmfWorkerJob {
  bytes: ArrayBuffer;
  idPrefix: string;
  maxRecords: number;
  maxCanvasDimension: number;
}

export type EmfWorkerReply = { ok: true; svg: string | null } | { ok: false };

export type EmfWorkerMessage = { ready: true } | EmfWorkerReply;

parentPort?.on('message', async (job: EmfWorkerJob) => {
  let reply: EmfWorkerReply;
  try {
    const svg = await convertMetafileToSvg(job.bytes, {
      idPrefix: job.idPrefix,
      maxRecords: job.maxRecords,
      maxCanvasDimension: job.maxCanvasDimension,
    });
    reply = { ok: true, svg: svg ?? null };
  } catch {
    reply = { ok: false };
  }
  parentPort?.postMessage(reply);
});

/* Warm emf-converter's optional canvas probe once at boot so startup does not
 * burn the per-file conversion time budget. */
void convertMetafileToSvg(new ArrayBuffer(0))
  .catch(() => null)
  .finally(() => {
    parentPort?.postMessage({ ready: true } satisfies EmfWorkerMessage);
  });
