import { isIPv6, BlockList } from 'node:net';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import type { Store, RateLimitInfo, RateLimitRequestHandler } from 'express-rate-limit';
import type { Request, Response, RequestHandler } from 'express';
import type { ViolationTypes } from 'librechat-data-provider';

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
  handler?: (req: Request, res: Response) => Promise<void>;
  redirect?: (req: Request, res: Response) => boolean;
}

const DEFAULT_RANGE_FACTOR = 10;

/** IPv4 addresses in IPv6 form: mapped by a dual-stack socket, or translated by a NAT64 gateway. */
const ipv4Forms = new BlockList();
ipv4Forms.addSubnet('::ffff:0:0', 96, 'ipv6');
ipv4Forms.addSubnet('64:ff9b::', 96, 'ipv6');

/** The /56 an IPv6 address belongs to. IPv4 has no range, in either form. */
function ipv6Range(ip: string | undefined): string | undefined {
  if (!ip || !isIPv6(ip) || ipv4Forms.check(ip, 'ipv6')) {
    return undefined;
  }
  const range = ipKeyGenerator(ip);
  return range.includes('/') ? range : undefined;
}

const tooManyAttempts = (minutes: number): string =>
  `Too many attempts, please try again after ${minutes} minute(s)`;

export interface RangePolicy {
  namespace: string;
  window: string | number;
  /** The limit of a single address; the range allows `rateLimits.ipv6RangeFactor` times as many. */
  max: string | number;
  message?: (minutes: number) => string;
  skip?: (req: Request) => boolean;
  /** Counts only refused tries (4xx), so people who sign in normally never fill the range. */
  onlyFailed?: boolean;
}

/**
 * Counts requests per IPv6 range, next to the limit per address. Mount it after that limit, so a
 * single address adds no more than its own budget. A full range is refused without a violation:
 * bans stay with the address that earned them.
 */
export function createRangeLimiter(
  deps: Pick<LimiterDependencies, 'env' | 'limiterCache' | 'removePorts'>,
  policy: RangePolicy,
): RateLimitRequestHandler {
  const windowMs = Number(policy.window) * 60 * 1000;
  const message = (policy.message ?? tooManyAttempts)(windowMs / 60000);
  /** Read per request: a limiter can be built before librechat.yaml has set the factor. */
  const max = () => {
    const factor = Number(deps.env.IPV6_RANGE_LIMIT_FACTOR);
    return Math.ceil(Number(policy.max) * (factor >= 1 ? factor : DEFAULT_RANGE_FACTOR));
  };
  const rangeOf = (req: Request) => ipv6Range(deps.removePorts(req));
  return rateLimit({
    windowMs,
    max,
    skip: (req) => rangeOf(req) == null || policy.skip?.(req) === true,
    keyGenerator: rangeOf as (req: Request) => string,
    store: deps.limiterCache(`${policy.namespace}_range`),
    /** The `X-RateLimit-*` headers and `req.rateLimit` keep describing the address. */
    legacyHeaders: false,
    requestPropertyName: 'rangeLimit',
    ...(policy.onlyFailed && {
      skipSuccessfulRequests: true,
      requestWasSuccessful: (_req: Request, res: Response) =>
        res.statusCode < 400 || res.statusCode >= 500,
    }),
    handler: (req: Request & { rangeLimit?: RateLimitInfo }, res: Response) => {
      const reset = req.rangeLimit?.resetTime?.getTime() ?? Date.now() + windowMs;
      res.set('Retry-After', String(Math.max(1, Math.ceil((reset - Date.now()) / 1000))));
      res.status(429).json({ message });
    },
  });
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
