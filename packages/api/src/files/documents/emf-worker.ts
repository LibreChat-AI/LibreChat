import { parentPort } from 'node:worker_threads';
import { convertMetafileToSvg } from 'emf-converter';

export interface EmfWorkerJob {
  bytes: ArrayBuffer;
  idPrefix: string;
  maxRecords: number;
  maxCanvasDimension: number;
}

export type EmfWorkerReply = { ok: true; svg: string | null } | { ok: false };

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
