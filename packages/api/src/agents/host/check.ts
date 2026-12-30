import { z } from 'zod';
import express from 'express';
import { DEFAULT_PLUGIN_GUARD_FAILURE } from 'librechat-data-provider';
import { logger, getTenantId, tenantStorage } from '@librechat/data-schemas';
import type { Request, Response, Router } from 'express';
import type { HostedSubmission, SubmissionHost, SubmissionVerdict } from '../hooks/source';
import type { RunHostSettings } from './settings';
import { acceptPlugins, describePlugins } from './plugins';
import { checkSubmissionHere } from '../hooks/submission';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createExitSignal } from '~/app/shutdown';

/** Where a web process has a message checked by the programs of plugins, which run here only. */
export const SUBMISSION_PATH = '/api/agents/checks';

/** Older peers use the same strict JSON body and exchange no guard settings. */
const FAILURE_HEADER = 'x-lc-plugins-on-guard-failure';

/** As much as the agent host takes. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;

interface Asked extends HostedSubmission {
  tenantId?: string;
}

const checkSchema: z.ZodType<Asked> = z
  .object({
    prompt: z.string(),
    sessionId: z.string().min(1),
    userId: z.string().optional(),
    tenantId: z.string().optional(),
    hooks: z.array(z.string()).min(1),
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

async function readAnswer({ body }: globalThis.Response): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  const reader = body?.getReader();
  let size = 0;
  for (let next = await reader?.read(); next?.value; next = await reader?.read()) {
    size += next.value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader?.cancel();
      throw new Error(`The answer of the agent host is longer than ${MAX_ANSWER_BYTES} bytes`);
    }
    chunks.push(next.value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * The web process's side. Asks once, because a plugin's program may have run although its answer
 * was lost. Rejects when there is none in time, and for every answer but a verdict.
 */
export function createSubmissionAsker({ host }: Pick<RunHostSettings, 'host'>): SubmissionHost {
  return async (check, signal, onGuardFailure = DEFAULT_PLUGIN_GUARD_FAILURE) => {
    const response = await fetch(new URL(SUBMISSION_PATH, host.url), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${host.token}`,
        ...describePlugins(),
        [FAILURE_HEADER]: onGuardFailure,
      },
      body: JSON.stringify({ ...check, tenantId: getTenantId() }),
      redirect: 'error',
      signal,
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error(`The agent host answered with status ${response.status}`);
    }
    return verdictSchema.parse(await readAnswer(response));
  };
}

/**
 * The agent host's side, for holders of the service token only. It keeps nothing of a message. A
 * program ends when nobody waits for it any more, and before a shutdown forces the exit.
 */
export function createSubmissionRouter(): Router {
  const router = express.Router();
  const exiting = createExitSignal();
  router.post(SUBMISSION_PATH, async (req: Request, res: Response) => {
    const parsed = checkSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: 'invalid_check' } });
      return;
    }
    const { tenantId, ...check } = parsed.data;
    const left = new AbortController();
    res.once('close', () => left.abort());
    try {
      const signal = AbortSignal.any([left.signal, exiting]);
      const verdict = acceptPlugins(req.headers)
        ? await tenantStorage.run({ tenantId, userId: check.userId }, async () =>
            checkSubmissionHere(check, signal, req.get(FAILURE_HEADER)),
          )
        : undefined;
      if (verdict === undefined) {
        logger.warn(
          '[agent host] Message check declined. Match the plugins and agentPlugins guard settings on both servers.',
        );
        res.status(409).json({ error: { code: 'plugins_differ' } });
        return;
      }
      res.json(verdict);
    } catch (error) {
      logger.error('[agent host] A message could not be checked', getSafeErrorMetadata(error));
      if (!res.headersSent) res.status(500).json({ error: { code: 'check_failed' } });
    }
  });
  return router;
}
