import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { MetafileConvertOptions, MetafileConverter } from './metafiles';
import type { EmfWorkerJob, EmfWorkerReply } from './emf-worker';

/**
 * Runs EMF/WMF-to-SVG conversion in a terminable worker thread so synchronous
 * CPU work inside `emf-converter` cannot overrun `options.timeoutMs` or block
 * the API event loop. Terminates and awaits worker teardown before settling.
 */
export function createWorkerMetafileConverter(workerPath: string): MetafileConverter {
  return {
    toSvg: (bytes: ArrayBuffer, options: MetafileConvertOptions): Promise<string | null> => {
      const timeoutMs = Math.max(1, Math.floor(options.timeoutMs));
      return new Promise<string | null>((resolve) => {
        let worker: Worker;
        try {
          worker = new Worker(workerPath, { execArgv: [] });
        } catch {
          resolve(null);
          return;
        }
        let settled = false;
        const finish = (svg: string | null): void => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          void worker
            .terminate()
            .catch(() => undefined)
            .finally(() => resolve(svg));
        };
        const timer = setTimeout(() => finish(null), timeoutMs);
        timer.unref?.();

        worker.once('message', (reply: EmfWorkerReply) => {
          finish(reply.ok ? reply.svg : null);
        });
        worker.on('error', () => finish(null));
        worker.once('exit', () => finish(null));

        try {
          const copy = bytes.slice(0);
          const job: EmfWorkerJob = {
            bytes: copy,
            idPrefix: options.idPrefix,
            maxRecords: options.maxRecords,
            maxCanvasDimension: options.maxCanvasDimension,
          };
          worker.postMessage(job, [copy]);
        } catch {
          finish(null);
        }
      });
    },
  };
}

let defaultConverter: MetafileConverter | undefined;

function getDefaultConverter(): MetafileConverter {
  defaultConverter ??= createWorkerMetafileConverter(
    path.join(path.dirname(require.resolve('@librechat/api')), 'files/documents/emf-worker.cjs'),
  );
  return defaultConverter;
}

/** Default `emf-converter` adapter implementing {@link MetafileConverter} on a terminable worker. */
export const emfMetafileConverter: MetafileConverter = {
  toSvg: (bytes, options) => getDefaultConverter().toSvg(bytes, options),
};
