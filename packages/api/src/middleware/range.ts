import { isIPv6, BlockList } from 'node:net';
import { logger } from '@librechat/data-schemas';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import type { Request, Response, RequestHandler } from 'express';
import type { Store, RateLimitInfo } from 'express-rate-limit';

/** IPv4 addresses in IPv6 form: mapped by a dual-stack socket, or translated by a NAT64 gateway. */
const ipv4Forms = new BlockList();
ipv4Forms.addSubnet('::ffff:0:0', 96, 'ipv6');
ipv4Forms.addSubnet('64:ff9b::', 96, 'ipv6');
ipv4Forms.addSubnet('64:ff9b:1::', 48, 'ipv6');

/** The range an IPv6 address belongs to. IPv4 has none, in any of its forms. */
function ipv6Range(ip: string | undefined, prefix: number): string | undefined {
  if (!ip || !isIPv6(ip)) {
    return undefined;
  }
  /** A URL writes every spelling of an address the same way, so only its value decides. */
  const address = new URL(`http://[${ip.split('%')[0]}]`).hostname.slice(1, -1);
  return ipv4Forms.check(address, 'ipv6') ? undefined : ipKeyGenerator(address, prefix);
}

function parsePrefix(text: string): number | undefined {
  const prefix = Number(text);
  return Number.isInteger(prefix) && prefix >= 48 && prefix <= 64 ? prefix : undefined;
}

function parseFactor(text: string): number | undefined {
  const factor = text === 'false' ? 0 : Number(text);
  return factor === 0 || (factor >= 1 && Number.isFinite(factor)) ? factor : undefined;
}

/** `rateLimits.ipv6Range` from librechat.yaml arrives in the same variables, already checked. */
const settings = {
  IPV6_RANGE_PREFIX: { fallback: 56, parse: parsePrefix },
  IPV6_RANGE_SIGN_IN_FACTOR: { fallback: 10, parse: parseFactor },
  IPV6_RANGE_ACCOUNT_FACTOR: { fallback: 0, parse: parseFactor },
};

function readSetting(env: NodeJS.ProcessEnv, name: keyof typeof settings) {
  const { fallback, parse } = settings[name];
  const text = env[name]?.trim().toLowerCase();
  const value = text ? parse(text) : fallback;
  return { value: value ?? fallback, understood: value !== undefined };
}

/** Names each variable whose value is not understood. Call it once, when the server starts. */
export function checkRangeSettings(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(settings) as (keyof typeof settings)[]) {
    const { value, understood } = readSetting(env, name);
    if (!understood) {
      logger.warn(
        `[rateLimits] The value of ${name} is not understood. The default ${value} applies.`,
      );
    }
  }
}

/** Reports a refused range once per window and server, however often it is refused in it. */
function createReport(namespace: string): (range: string, limit: number, reset: number) => void {
  const reported = new Map<string, number>();
  return (range, limit, reset) => {
    const now = Date.now();
    for (const [key, end] of reported) {
      if (end <= now) {
        reported.delete(key);
      }
    }
    if (reported.has(range)) {
      return;
    }
    reported.set(range, reset);
    logger.warn(
      `[${namespace}] IPv6 range ${range} went over its limit of ${limit}. Its requests are refused while it is over the limit, until ${new Date(reset).toISOString()} at the latest.`,
    );
  };
}

export const tooManyAttempts = (minutes: number): string =>
  `Too many attempts, please try again after ${minutes} minute(s)`;

type RangeRequest = Request & { rangeLimit?: RateLimitInfo };

export interface RangeDependencies {
  env: NodeJS.ProcessEnv;
  limiterCache: (namespace: string) => Store | undefined;
  removePorts: (req: Request) => string | undefined;
}

export interface RangePolicy {
  namespace: string;
  window: string | number;
  /** The limit of a single address; a range allows this many times the factor. */
  max: string | number;
  message?: (minutes: number) => string;
  skip?: (req: Request) => boolean;
  /**
   * Counts only refused tries (4xx), so people who sign in normally do not fill the range. A
   * request that the full range itself refuses is no try and does not count either. These limits
   * follow `rateLimits.ipv6Range.signInFactor`, all others `accountFactor`.
   */
  onlyFailed?: boolean;
}

/**
 * Counts requests per IPv6 range, next to the limit per address. Mount it after that limit, so a
 * single address adds no more than its own budget. A full range is refused without a violation:
 * bans stay with the address that earned them. With a factor of 0 it lets everything through and
 * counts nothing. Build it at startup, after `rateLimits` from librechat.yaml has reached `env`.
 */
export function createRangeLimiter(deps: RangeDependencies, policy: RangePolicy): RequestHandler {
  const { env } = deps;
  const factor = policy.onlyFailed
    ? readSetting(env, 'IPV6_RANGE_SIGN_IN_FACTOR').value
    : readSetting(env, 'IPV6_RANGE_ACCOUNT_FACTOR').value;
  if (factor === 0) {
    return (_req, _res, next) => next();
  }
  const prefix = readSetting(env, 'IPV6_RANGE_PREFIX').value;
  const limit = Math.ceil(Number(policy.max) * factor);
  const windowMs = Number(policy.window) * 60 * 1000;
  const message = (policy.message ?? tooManyAttempts)(windowMs / 60000);
  const report = createReport(policy.namespace);
  const rangeOf = (req: Request) => ipv6Range(deps.removePorts(req), prefix);
  const isOver = (req: RangeRequest) => (req.rangeLimit?.used ?? 0) > limit;
  return rateLimit({
    windowMs,
    limit,
    skip: (req) => rangeOf(req) == null || policy.skip?.(req) === true,
    keyGenerator: rangeOf as (req: Request) => string,
    store: deps.limiterCache(`${policy.namespace}_range`),
    /** The `X-RateLimit-*` headers and `req.rateLimit` keep describing the address. */
    legacyHeaders: false,
    requestPropertyName: 'rangeLimit',
    ...(policy.onlyFailed && {
      skipSuccessfulRequests: true,
      requestWasSuccessful: (req: RangeRequest, res: Response) =>
        isOver(req) || res.statusCode < 400 || res.statusCode >= 500,
    }),
    handler: (req: RangeRequest, res: Response) => {
      const now = Date.now();
      const reset = req.rangeLimit?.resetTime?.getTime() ?? now + windowMs;
      const range = rangeOf(req);
      if (range) {
        report(range, limit, reset);
      }
      res.set('Retry-After', String(Math.max(1, Math.ceil((reset - now) / 1000))));
      res.status(429).json({ message });
    },
  });
}
