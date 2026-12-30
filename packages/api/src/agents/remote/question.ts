import type { AgentExecutionEnrollment } from './lifecycle';
import type { SafeErrorMetadata } from '~/utils/errors';
import { getSafeErrorMetadata } from '~/utils/errors';

export type QuestionExecution = Pick<
  AgentExecutionEnrollment,
  'signal' | 'track' | 'openAnswer' | 'announceChat'
>;

/** The question of a run, stored while the model works on its answer. */
export interface EarlyQuestion {
  /** Stores it, once, so that it is kept even if this server dies, and then tells open pages that
   *  its answer is on the way. Call when the model is about to answer. Does not throw: what fails
   *  here is left to the end of the run. Pages are told then too, as they read the chat again when
   *  a run they know of ends. `write` gives the id of the message that the run answers. */
  store(execution: QuestionExecution, write: () => Promise<string | undefined>): void;
  /** Whether it is stored, once that is known. Nothing for a run that never got to `store`. */
  stored(): Promise<boolean> | undefined;
}

export function createEarlyQuestion(options: {
  logger: { error: (message: string, metadata: SafeErrorMetadata) => void };
  logPrefix: string;
}): EarlyQuestion {
  let question: Promise<boolean> | undefined;
  const logged = (message: string) => (error: unknown) => {
    options.logger.error(`${options.logPrefix} ${message}`, getSafeErrorMetadata(error));
    return false;
  };
  return {
    stored: () => question,
    store(execution, write) {
      if (question || execution.signal.aborted) return;
      execution.openAnswer();
      const written = write();
      question = written.then(() => true, logged('Error storing the question early'));
      execution.track(
        written
          .catch(() => undefined)
          .then((id) => execution.announceChat(id))
          .catch(logged('Error announcing the question')),
      );
    },
  };
}
