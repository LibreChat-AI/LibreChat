import { rateLimit } from 'express-rate-limit';
import type { RateLimitRequestHandler, RateLimitInfo } from 'express-rate-limit';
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
  /**
   * Counts only requests that end in an error, such as lookups that found nothing. A request that
   * this limiter refuses itself looked nothing up and does not count, whatever its status.
   */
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

type LimitedRequest = Request & { rateLimit?: RateLimitInfo };

const isOver = ({ rateLimit: info }: LimitedRequest): boolean =>
  info != null && info.used > info.limit;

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
    ...((policy.onlyFailed || policy.onlyRefused) && { skipSuccessfulRequests: true }),
    ...(policy.onlyFailed && {
      requestWasSuccessful: (req: LimitedRequest, res: Response) =>
        isOver(req) || res.statusCode < 400,
    }),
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
