import { parentPort } from 'node:worker_threads';
import { convertMetafileToSvg } from 'emf-converter';
import type { EmfWorkerJob, EmfWorkerMessage } from './emf-worker';

const reply = (message: EmfWorkerMessage): void => parentPort?.postMessage(message);

parentPort?.on('message', async ({ bytes, maxSvgBytes, ...options }: EmfWorkerJob) => {
  try {
    const svg = await convertMetafileToSvg(bytes, options);
    const fits = svg !== null && svg.length <= (maxSvgBytes ?? Infinity);
    reply({ ok: true, svg: fits ? svg : null });
  } catch {
    reply({ ok: false });
  }
});

/* The first call probes for a canvas, which should not count towards the time of a picture. */
void convertMetafileToSvg(new ArrayBuffer(0))
  .catch(() => null)
  .finally(() => reply({ ready: true }));
