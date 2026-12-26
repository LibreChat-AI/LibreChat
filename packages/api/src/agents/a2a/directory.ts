import { logger } from '@librechat/data-schemas';
import { ErrorTypes } from 'librechat-data-provider';
import type { A2AAgentSummary, A2ARuntimeOptions } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import type { A2ABinding } from './context';
import { getA2ABinding, listA2AAgents } from './context';
import { getSafeErrorMetadata } from '~/utils/errors';
import { withTimeout } from '~/utils/promise';

export interface A2ADirectoryDeps {
  /** Reads a remote agent's card. It keeps a good one, and shares a request that is under way. */
  connect: (options: A2ARuntimeOptions) => Promise<A2AAgentSummary>;
}

type A2ADirectoryError = { code: string; retryAfterSeconds?: number };

type A2ADirectoryHandler = (
  req: ServerRequest & { params: { id: string } },
  res: Response<A2AAgentSummary | A2ADirectoryError>,
) => Promise<void>;

type CardReadResult =
  | { ok: true; agent: A2AAgentSummary }
  | { ok: false; retryAfterSeconds: number };

const secondsLeft = (until: number, now: number): number =>
  until > now ? Math.ceil((until - now) / 1000) : 0;

/** Says what a remote agent says of itself, for the person who is about to pick it. */
export function createA2ADirectory({ connect }: A2ADirectoryDeps): A2ADirectoryHandler {
  /** The agents that could not be used when last asked, and until when nobody asks them again. */
  const failed = new Map<string, number>();

  /** The card, with a limit on how long and how often anyone can make us ask for it. */
  async function readCard({ runtimeId, options }: A2ABinding): Promise<CardReadResult> {
    const key = `${runtimeId} ${options.card}`;
    const now = Date.now();
    const cachedUntil = failed.get(key) ?? 0;
    if (cachedUntil > now) {
      return { ok: false, retryAfterSeconds: secondsLeft(cachedUntil, now) };
    }
    try {
      const agent = await withTimeout(connect(options), options.checkTimeoutMs);
      failed.delete(key);
      return { ok: true, agent };
    } catch (error) {
      const failedAt = Date.now();
      const existingUntil = failed.get(key) ?? 0;
      const retryMs = Math.max(0, options.checkRetryMs);
      const until = existingUntil > failedAt ? existingUntil : failedAt + retryMs;
      if (until > failedAt) {
        failed.set(key, until);
      }
      logger.warn(
        `[a2a] The card of "${runtimeId}" could not be used`,
        getSafeErrorMetadata(error),
      );
      return { ok: false, retryAfterSeconds: secondsLeft(until, failedAt) };
    }
  }

  return async (req, res) => {
    const { id } = req.params;
    const endpoint = req.config?.endpoints?.agents;
    const listed = listA2AAgents(endpoint, req.user?.role).some((agent) => agent.id === id);
    const binding = listed
      ? getA2ABinding({ sdk_runtime: { id, protocolVersion: 1 } }, endpoint)
      : undefined;
    /** The same answer for one that does not exist and for one that the role may not use. */
    if (!binding) {
      res.status(404).json({ code: ErrorTypes.SDK_RUNTIME_UNAVAILABLE });
      return;
    }
    const result = await readCard(binding);
    if (!result.ok) {
      if (result.retryAfterSeconds > 0) {
        res.set('Retry-After', String(result.retryAfterSeconds));
        res.status(503).json({
          code: ErrorTypes.A2A_UNAVAILABLE,
          retryAfterSeconds: result.retryAfterSeconds,
        });
        return;
      }
      res.status(503).json({ code: ErrorTypes.A2A_UNAVAILABLE });
      return;
    }
    const { name, description, host } = result.agent;
    res.json({ name, description, host });
  };
}
