import { parentPort } from 'node:worker_threads';
import type { DraftJob } from './draft';
import { prepareDraft } from './draft';

/** An exception ends the thread, which the pool reports without its text. */
parentPort?.on('message', (job: DraftJob) => {
  parentPort?.postMessage(prepareDraft(job));
});
