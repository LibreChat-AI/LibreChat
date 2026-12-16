import type { DraftAnswer, DraftJob } from './draft';
import { prepareDraft } from './draft';

const answer = (message: DraftAnswer): void => {
  process.send?.(message);
};

/** An exception ends the process, which the checker reports without its text. */
process.on('message', (job: DraftJob) => answer(prepareDraft(job)));
answer('ready');
