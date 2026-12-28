import { z } from 'zod';
import type { Router } from 'express';
import type { GenerationJobManager } from '~/stream/GenerationJobManager';
import type { AuthenticatedRequest } from '../authority/context';
import type { RunAnswers, RunAsker } from './question';
import type { RunHandoverRequest } from './handover';
import type { EventRow } from './context';
import { createTriggerExecutionContext, restoreExecutionContext } from '../authority/context';
import { RunRefusal, runQuestion } from './question';
import { readResumeJob } from '~/schedules/resume';
import { recordOf, toRow } from '../events/row';
import { isTriggered } from '../chat/origin';

/** Where the web process takes the end of an event run, to post its answer back. */
export const RUN_ANSWER_PATH = '/api/agents/host/answer';

export const eventRowSchema: z.ZodType<EventRow> = z.object({
  subscription: z.string().min(1),
  key: z.string().min(1),
  occurredAt: z.number(),
});
const answerRequest = runQuestion.extend({ row: eventRowSchema });

/** Settles once the web process has taken the answer on. It posts it after that. */
export const createRunAnswer =
  (ask: RunAsker) =>
  async (row: EventRow): Promise<void> =>
    void (await ask(RUN_ANSWER_PATH, { row }));

export interface RunAnswerDependencies {
  /** Claims the answer on the run's row, for this process to post. */
  takeAnswer: (row: EventRow, owner: string) => Promise<void>;
}

/** A run ends before its answer is posted, so this question is not refused for a run that ended. */
export function addRunAnswerCall(
  router: Router,
  answer: RunAnswers,
  { takeAnswer }: RunAnswerDependencies,
): void {
  router.post(
    '/answer',
    answer(
      answerRequest,
      async ({ run }, { row }) => {
        const { event } = run;
        if (event?.subscription !== row.subscription || event.key !== row.key) {
          throw new RunRefusal('event_not_allowed', run.runId);
        }
        await takeAnswer(event, run.userId);
        return {};
      },
      { afterEnd: true },
    ),
  );
}

const isSignedIn = (req: RunHandoverRequest): req is RunHandoverRequest & AuthenticatedRequest =>
  req.user != null;

/**
 * Reads which event run a chat turn belongs to, for its ticket: from the delivery that starts it,
 * or from the paused job that a person resumes. Nothing where the run itself will refuse the turn.
 */
export function createEventRowReader(
  jobs: Pick<typeof GenerationJobManager, 'getJob'>,
): (req: RunHandoverRequest) => Promise<EventRow | undefined> {
  return async (req) => {
    if (!isSignedIn(req)) return undefined;
    try {
      if (isTriggered(req)) {
        const ref = recordOf(createTriggerExecutionContext(req));
        return ref && toRow(ref);
      }
      const conversationId: unknown = req.body?.conversationId;
      if (req.path !== '/resume' || typeof conversationId !== 'string') return undefined;
      const job = await readResumeJob(req, conversationId, jobs);
      const ref = recordOf(restoreExecutionContext(req, job?.metadata));
      return ref && toRow(ref);
    } catch {
      return undefined;
    }
  };
}
