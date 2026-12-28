import { rateLimit } from 'express-rate-limit';
import type { RateLimitRequestHandler } from 'express-rate-limit';
import type { Request, Response, RequestHandler } from 'express';
import type { ViolationTypes } from 'librechat-data-provider';
import type { RangePolicy, RangeDependencies } from './range';
import { createRangeLimiter, tooManyAttempts } from './range';

export interface LimiterDependencies<Score extends string | number = string>
  extends RangeDependencies {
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
  handler?: (req: Request, res: Response) => Promise<void>;
  redirect?: (req: Request, res: Response) => boolean;
}

/** `createLimiter` for a limit by address, followed by the counter for the address's IPv6 range. */
export function createAddressLimiter(
  deps: LimiterDependencies,
  policy: Omit<Policy, 'key' | 'max' | 'onlyFailed'> & Pick<RangePolicy, 'max'>,
): RequestHandler {
  const address = createLimiter(deps, policy);
  const range = createRangeLimiter(deps, policy);
  return (req, res, next) =>
    address(req, res, (error) => (error ? next(error) : range(req, res, next)));
}

export function createLimiter(
  deps: Pick<LimiterDependencies, 'limiterCache' | 'removePorts'> &
    Partial<Pick<LimiterDependencies, 'logViolation'>>,
  policy: Policy,
): RateLimitRequestHandler {
  const windowMs = Number(policy.window) * 60 * 1000;
  const windowInMinutes = windowMs / 60000;
  const message = (policy.message ?? tooManyAttempts)(windowInMinutes);
  return rateLimit({
    windowMs,
    max: typeof policy.max === 'function' ? policy.max : Number(policy.max),
    keyGenerator: (policy.key ?? deps.removePorts) as (req: Request) => string,
    store: deps.limiterCache(policy.namespace),
    ...(policy.skip && { skip: policy.skip }),
    ...(policy.onlyFailed && { skipSuccessfulRequests: true }),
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
