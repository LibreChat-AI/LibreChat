import { rateLimit } from 'express-rate-limit';
import type { RequestHandler, Request } from 'express';
import type { Store } from 'express-rate-limit';
import type { ServerRequest } from '~/types/http';

const WINDOW_MS = 60 * 1000;
const TENANTLESS = '~tenantless';

export interface DiscordManagementLimitSettings {
  /** Effective switch (channels and Discord both enabled); a disabled deployment never limits. */
  enabled: boolean;
  management: { readsPerMinute: number; writesPerMinute: number };
}

type Kind = 'reads' | 'writes';

function principal(req: Request): string | undefined {
  const user = (req as ServerRequest).user;
  const id = user?.id ?? user?._id?.toString();
  if (!id) return undefined;
  return `${user?.tenantId || TENANTLESS}:${id}`;
}

/**
 * Per-user ceilings on Discord management mutations and on reads that fan out to Discord.
 * Mount after JWT auth: a request without a user falls through so auth owns the 401. The
 * ceiling is read per request, so a config change applies without a restart, and an
 * unreadable config never becomes a 429 (the route reports that outage itself).
 */
export function createDiscordManagementLimiters(deps: {
  readSettings: () => Promise<DiscordManagementLimitSettings>;
  /** Shared counter store (e.g. Redis) per limiter; omitted, counts stay in this process. */
  store?: (name: Kind) => Store | undefined;
}): {
  reads: RequestHandler;
  writes: RequestHandler;
  inspect: RequestHandler;
  page: RequestHandler;
} {
  const create = (kind: Kind): RequestHandler => {
    const ceilings = new WeakMap<Request, number>();
    const field = kind === 'reads' ? 'readsPerMinute' : 'writesPerMinute';
    return rateLimit({
      windowMs: WINDOW_MS,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      skip: async (req) => {
        if (!principal(req)) return true;
        let ceiling: number;
        try {
          const settings = await deps.readSettings();
          if (!settings.enabled) return true;
          ceiling = settings.management[field];
        } catch {
          return true;
        }
        // express-rate-limit treats a ceiling of 0 as "block everything", so 0 skips instead.
        if (!Number.isSafeInteger(ceiling) || ceiling <= 0) return true;
        ceilings.set(req, ceiling);
        return false;
      },
      limit: (req) => ceilings.get(req) ?? 1,
      keyGenerator: (req) => principal(req) ?? '',
      handler: (_req, res) => {
        res.set('Cache-Control', 'no-store');
        res.status(429).json({ error: { code: 'rate_limited' } });
      },
      store: deps.store?.(kind),
      // A counter store outage never turns a management request into a 500: like an unreadable
      // config, it lets the request through and the route answers for itself.
      passOnStoreError: true,
    });
  };
  const reads = create('reads');
  const writes = create('writes');
  /** Binding reads reach Discord only with `inspect=true`; plain reads are database-only. */
  const inspect: RequestHandler = (req, res, next) =>
    req.query.inspect === 'true' ? reads(req, res, next) : next();
  /** Provider link pages reach Discord only for `:provider` = `discord`. */
  const page: RequestHandler = (req, res, next) =>
    req.params.provider === 'discord' ? reads(req, res, next) : next();
  return { reads, writes, inspect, page };
}
