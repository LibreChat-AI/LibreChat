import { MemoryStore } from 'express-rate-limit';
import type { RequestHandler, Request, Response } from 'express';
import type { OpenIDLogger } from '~/auth/openid/types';
import { createMemoizedConfigLoader } from '~/auth/openid/providerSession/config';
import { getSafeErrorMetadata } from '~/utils/errors';

export interface BackchannelLogoutLimiterConfig {
  rateLimit: { windowMs: number; max: number };
}

export interface CreateBackchannelLogoutLimiterDeps {
  getConfig: () => Promise<BackchannelLogoutLimiterConfig>;
  removePorts: (req: Request) => string | undefined;
  limiterCache: (prefix: string) => RejectionStore | undefined;
  logger?: Pick<OpenIDLogger, 'error'>;
}

/** The subset of an `express-rate-limit` store this limiter uses; `MemoryStore` and
 *  `RedisStore` both provide it. */
export interface RejectionStore {
  init(options: { windowMs: number }): void;
  get(key: string): Promise<{ totalHits: number; resetTime?: Date } | undefined>;
  increment(key: string): Promise<unknown>;
}

const REJECTED = 'backchannelLogoutRejected';

/** Counts a non-`4xx` answer against the limit when the request caused it, such as a `503` for a
 *  signing key that could not be checked yet. */
export function markRejection(res: Response): void {
  res.locals[REJECTED] = true;
}

/** A response that counts against the limit: a rejected request, but not a `429` (already
 *  over the limit) and not a `5xx` (the receiver could not finish, so the provider may retry),
 *  unless `markRejection` marked it. */
function isRejection(res: Response): boolean {
  if (res.locals[REJECTED] === true) {
    return true;
  }
  return res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 429;
}

/** Counts only rejected requests, and only when they finish. A provider sends every
 *  notification from a few addresses, so counting valid, pending or `5xx` deliveries would turn
 *  a mass sign-out or a database outage into `429` answers and lost logouts. The check and the
 *  increment are not atomic, so concurrent rejected requests can pass `max` by their number. */
function buildLimiter(
  deps: Omit<CreateBackchannelLogoutLimiterDeps, 'getConfig'>,
  config: BackchannelLogoutLimiterConfig,
): RequestHandler {
  const { windowMs, max } = config.rateLimit;
  const store: RejectionStore =
    deps.limiterCache('backchannel_logout_limiter') ?? new MemoryStore();
  store.init({ windowMs });

  return async (req, res, next) => {
    const key = deps.removePorts(req) ?? '';
    let current: { totalHits: number; resetTime?: Date } | undefined;
    try {
      current = await store.get(key);
    } catch (error) {
      /** A logout lost to a limiter outage cannot be recovered, so the request continues. */
      deps.logger?.error(
        '[backchannelLogoutLimiter] store unavailable',
        getSafeErrorMetadata(error),
      );
      next();
      return;
    }

    if (current && current.totalHits >= max) {
      if (current.resetTime) {
        const seconds = Math.max(Math.ceil((current.resetTime.getTime() - Date.now()) / 1000), 0);
        res.set('Retry-After', String(seconds));
      }
      res.status(429).json({ error: 'too_many_requests' });
      return;
    }

    res.once('finish', () => {
      if (!isRejection(res)) {
        return;
      }
      store.increment(key).catch((error: unknown) => {
        deps.logger?.error(
          '[backchannelLogoutLimiter] could not count a rejected request',
          getSafeErrorMetadata(error),
        );
      });
    });
    next();
  };
}

/** Builds the limiter once config loads, since the store fixes `windowMs` at initialization; a
 *  failed load is never cached, so the next request retries. */
export function createBackchannelLogoutLimiter(
  deps: CreateBackchannelLogoutLimiterDeps,
): RequestHandler {
  const getLimiter = createMemoizedConfigLoader(() =>
    deps.getConfig().then((config) => buildLimiter(deps, config)),
  );

  return async (req, res, next) => {
    const limiter = await getLimiter();
    limiter(req, res, next);
  };
}
