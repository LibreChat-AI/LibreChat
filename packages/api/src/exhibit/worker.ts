import type { DraftJob } from './draft';
import { prepareDraft } from './draft';

/** An exception ends the process, which the checker reports without its text. */
process.on('message', (job: DraftJob) => {
  process.send?.(prepareDraft(job));
});
