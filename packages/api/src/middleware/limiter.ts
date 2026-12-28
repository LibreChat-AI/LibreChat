import { rateLimit } from 'express-rate-limit';
import type { Store, RateLimitRequestHandler } from 'express-rate-limit';
import type { ViolationTypes } from 'librechat-data-provider';
import type { Request, Response } from 'express';

export interface LimiterDependencies<Score extends string | number = string> {
  env: NodeJS.ProcessEnv;
  limiterCache: (namespace: string) => Store | undefined;
  removePorts: (req: Request) => string | undefined;
  logViolation: (
    req: Request,
    res: Response,
    type: ViolationTypes,
    details: {
      type: ViolationTypes;
      max: string | number;
      windowInMinutes: number;
      limiter?: string;
    },
    score?: Score,
  ) => Promise<void>;
}

interface Policy {
  namespace: string;
  window: string | number;
  /** A function reads the limit per request, so it can follow live config. */
  max: string | number | ((req: Request) => number);
  message?: (minutes: number) => string;
  type?: ViolationTypes;
  score?: string;
  limiter?: string;
  key?: (req: Request) => string | undefined;
  skip?: (req: Request) => boolean;
  /** Counts only requests that end in an error, such as lookups that found nothing. */
  onlyFailed?: boolean;
  /**
   * Counts only refused requests (4xx). Unlike `onlyFailed`, a server error (5xx) does not count,
   * so use it only where a 5xx never answers a wrong guess. The limiter's own 429 does not count
   * either: nothing was tried, and requests at the same moment would keep the address closed.
   */
  onlyRefused?: boolean;
  handler?: (req: Request, res: Response) => Promise<void>;
  redirect?: (req: Request, res: Response) => boolean;
}

export function createLimiter(
  deps: Pick<LimiterDependencies, 'limiterCache' | 'removePorts'> &
    Partial<Pick<LimiterDependencies, 'logViolation'>>,
  policy: Policy,
): RateLimitRequestHandler {
  const windowMs = Number(policy.window) * 60 * 1000;
  const windowInMinutes = windowMs / 60000;
  const message =
    policy.message?.(windowInMinutes) ??
    `Too many attempts, please try again after ${windowInMinutes} minute(s)`;
  return rateLimit({
    windowMs,
    max: typeof policy.max === 'function' ? policy.max : Number(policy.max),
    keyGenerator: (policy.key ?? deps.removePorts) as (req: Request) => string,
    store: deps.limiterCache(policy.namespace),
    ...(policy.skip && { skip: policy.skip }),
    ...((policy.onlyFailed || policy.onlyRefused) && { skipSuccessfulRequests: true }),
    ...(policy.onlyRefused && {
      requestWasSuccessful: (_req: Request, res: Response) =>
        res.statusCode < 400 || res.statusCode === 429 || res.statusCode >= 500,
    }),
    handler:
      policy.handler ??
      (async (req: Request, res: Response) => {
        if (policy.type && deps.logViolation) {
          const details = {
            type: policy.type,
            max: typeof policy.max === 'function' ? policy.max(req) : policy.max,
            windowInMinutes,
            ...(policy.limiter && { limiter: policy.limiter }),
          };
          await deps.logViolation(req, res, policy.type, details, policy.score);
        }
        if (policy.redirect?.(req, res)) {
          return;
        }
        res.status(429).json({ message });
      }),
  });
}
