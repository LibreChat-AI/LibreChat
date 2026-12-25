import { rateLimit } from 'express-rate-limit';
import type { AugmentedRequest, Store } from 'express-rate-limit';
import type { Request, RequestHandler } from 'express';
import { getRateLimitReset } from '~/utils/limiter';

export interface AgentRateLimiterOptions {
  /** Requests per window, as an env value carries it; falls back to `defaultMax`. */
  max?: string;
  /** Window length in minutes, as an env value carries it; defaults to 1. */
  window?: string;
  defaultMax: number;
  /** Shared counter store (e.g. Redis) from the caller; omitted, counts stay in this process. */
  store?: Store;
  /** The bucket a request counts against; `undefined` lets the request through uncounted. */
  key: (req: Request) => string | undefined;
  /** JSON body sent with the 429. */
  body: object;
}

function parse(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return value != null && value.trim() !== '' && Number.isFinite(parsed) && parsed > 0
    ? parsed
    : fallback;
}

/**
 * One rate-limit bucket for agent API routes. Over budget, the caller gets a JSON 429 with
 * `Retry-After` and no violation is recorded. Build it at startup, after `rateLimits` from
 * librechat.yaml has reached the environment: express-rate-limit rejects limiters created while a
 * request is being handled.
 */
export function createAgentRateLimiter({
  max,
  window,
  defaultMax,
  store,
  key,
  body,
}: AgentRateLimiterOptions): RequestHandler {
  const windowMs = parse(window, 1) * 60 * 1000;
  return rateLimit({
    windowMs,
    max: parse(max, defaultMax),
    skip: (req) => key(req) == null,
    handler: (req, res) => {
      const { retryAfterSeconds } = getRateLimitReset(
        (req as AugmentedRequest).rateLimit,
        windowMs,
      );
      res.set('Retry-After', String(retryAfterSeconds));
      res.status(429).type('application/json').json(body);
    },
    keyGenerator: (req) => key(req) ?? '',
    store,
  });
}
