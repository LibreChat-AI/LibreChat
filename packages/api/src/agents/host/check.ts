import { z } from 'zod';
import express from 'express';
import { logger } from '@librechat/data-schemas';
import type { Request, Response, Router } from 'express';
import type { SubmissionCheck, SubmissionChecker, SubmissionVerdict } from '../hooks/submission';
import type { RunHostSettings } from './settings';
import { getSafeErrorMetadata } from '~/utils/errors';

/** Where a web process has a message checked by the programs of plugins, which run here only. */
export const SUBMISSION_PATH = '/api/agents/checks';

const checkSchema: z.ZodType<SubmissionCheck> = z
  .object({
    prompt: z.string(),
    sessionId: z.string().min(1),
    userId: z.string().optional(),
    canAsk: z.boolean(),
    sendUnchecked: z.boolean().optional(),
  })
  .strict();

const verdictSchema: z.ZodType<SubmissionVerdict> = z.union([
  z.object({
    ok: z.literal(true),
    context: z.array(z.object({ plugin: z.string(), text: z.string() })),
  }),
  z.object({
    ok: z.literal(false),
    code: z.literal('prompt_refused'),
    plugin: z.string(),
    reason: z.string(),
  }),
  z.object({
    ok: z.literal(false),
    code: z.literal('prompt_check_failed'),
    plugin: z.string(),
    canSend: z.boolean(),
    slow: z.boolean().optional(),
  }),
]);

/** The web process's side. Rejects when the agent host gives no answer in time. */
export function createSubmissionAsker({ host }: Pick<RunHostSettings, 'host'>): SubmissionChecker {
  return async (check, signal) => {
    const response = await fetch(new URL(SUBMISSION_PATH, host.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${host.token}` },
      body: JSON.stringify(check),
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`The agent host answered with status ${response.status}`);
    }
    return verdictSchema.parse(await response.json());
  };
}

/** The agent host's side, for holders of the service token only. It keeps nothing of a message. */
export function createSubmissionRouter(check: SubmissionChecker): Router {
  const router = express.Router();
  router.post(SUBMISSION_PATH, async (req: Request, res: Response) => {
    const parsed = checkSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: 'invalid_check' } });
      return;
    }
    const left = new AbortController();
    res.once('close', () => left.abort());
    try {
      res.json(await check(parsed.data, left.signal));
    } catch (error) {
      logger.error('[agent host] A message could not be checked', getSafeErrorMetadata(error));
      if (!res.headersSent) res.status(500).json({ error: { code: 'check_failed' } });
    }
  });
  return router;
}
