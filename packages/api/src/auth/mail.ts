import { logger } from '@librechat/data-schemas';
import type { registerShutdownTask } from '../app/shutdown';
import { getSafeErrorMetadata } from '../utils/errors';
import { waitMinimum } from './answer';

/** How long a shutdown waits for mails that are still being sent. */
const FINISH_MS = 10_000;

export interface MailWork {
  /** Runs work that no answer waits for. An error thrown at once rejects like any other. */
  run: <T>(work: () => Promise<T>) => Promise<T>;
  /** Gives the answer after the minimum time, whatever the work does. */
  answer: <T>(answer: T, work: () => Promise<unknown>, title: string) => Promise<T>;
}

/** Keeps the mails that are still being sent, so a shutdown can let them finish. */
export function createMailWork(
  onShutdown: typeof registerShutdownTask,
  finishMs: number = FINISH_MS,
): MailWork {
  const pending = new Set<Promise<unknown>>();

  const run: MailWork['run'] = (work) => {
    const running = Promise.resolve().then(work);
    const done = () => pending.delete(running);
    pending.add(running);
    running.then(done, done);
    return running;
  };

  onShutdown('mails being sent', async () => {
    if (!pending.size) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, finishMs);
    });
    await Promise.race([Promise.allSettled(pending), late]);
    clearTimeout(timer);
    if (pending.size) {
      logger.warn(`[mail] ${pending.size} not sent before the shutdown`);
    }
  });

  return {
    run,
    answer: async (answer, work, title) => {
      run(work).catch((error) => logger.error(title, getSafeErrorMetadata(error)));
      await waitMinimum();
      return answer;
    },
  };
}
