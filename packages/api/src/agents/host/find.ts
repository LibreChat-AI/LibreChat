import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import type { Router } from 'express';
import type { Located, LocateQuestion } from '../events/locate';
import type { RunAnswers, RunAsker } from './question';
import { RunQuestionError, runQuestion } from './question';

/** Where the web process takes an item that a run wants to follow, and looks it up. */
export const RUN_FIND_PATH = '/api/agents/host/find';

const locateQuestion = z.object({
  item: z.string().min(1).max(500),
  agentId: z.string().min(1).optional(),
});
const findRequest = runQuestion.extend(locateQuestion.shape);
const located: z.ZodType<Located> = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    reference: z.string(),
    through: z
      .object({
        subscription: z.string(),
        connection: z.string(),
        item: z.string(),
        label: z.string(),
        url: z.string().optional(),
      })
      .optional(),
  }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(['invalid', 'not_accessible', 'unavailable']),
  }),
]);

/** The run process's side. An answer that may come later reads like a provider's outage. */
export const createRunFind =
  (ask: RunAsker) =>
  async (question: LocateQuestion): Promise<Located> => {
    try {
      return located.parse(await ask(RUN_FIND_PATH, question));
    } catch (error) {
      if (!(error instanceof RunQuestionError) || !error.retryable) throw error;
      logger.warn('[agent host] An item could not be looked up', { code: error.code });
      return { ok: false, reason: 'unavailable' };
    }
  };

export interface RunFindDependencies {
  /** Looks an item up for a person, through their own subscriptions that allow following it. */
  locate: (
    user: { id: string; tenantId?: string; role?: string },
    question: LocateQuestion,
  ) => Promise<Located>;
}

/** Whose subscriptions count is read from the ticket. Nothing of a connection is sent back. */
export function addRunFindCall(
  router: Router,
  answer: RunAnswers,
  { locate }: RunFindDependencies,
): void {
  router.post(
    '/find',
    answer(findRequest, async ({ user }, { item, agentId }) =>
      locate(
        { id: user.id, tenantId: user.tenantId, role: user.role },
        { item, ...(agentId && { agentId }) },
      ),
    ),
  );
}
