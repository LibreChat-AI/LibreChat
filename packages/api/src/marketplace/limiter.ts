import { ListingErrorCodes, getMarketplaceConfig } from 'librechat-data-provider';
import type { RateLimitRequestHandler } from 'express-rate-limit';
import type { TMarketplaceConfig } from 'librechat-data-provider';
import type { LimiterDependencies } from '~/middleware/limiter';
import type { MarketplaceRequest } from './http';
import { createLimiter } from '~/middleware/limiter';

/**
 * A per-user, per-minute budget for one group of marketplace requests. The budget is read from
 * the request's marketplace config on every request, so a tenant override applies at once.
 * `skip` leaves out requests that do not spend it.
 */
export function createMarketplaceBudget(
  deps: Pick<LimiterDependencies, 'limiterCache' | 'removePorts'>,
  options: {
    namespace: string;
    max: (config: TMarketplaceConfig) => number;
    skip?: (req: MarketplaceRequest) => boolean;
  },
): RateLimitRequestHandler {
  return createLimiter(deps, {
    namespace: options.namespace,
    window: 1,
    max: (req) =>
      options.max(getMarketplaceConfig((req as MarketplaceRequest).config?.config?.marketplace)),
    key: (req) => (req as typeof req & { user?: { id?: string } }).user?.id,
    ...(options.skip && { skip: (req) => options.skip?.(req as MarketplaceRequest) === true }),
    handler: async (_req, res) => {
      res.status(429).json({ code: ListingErrorCodes.LIMIT_REACHED });
    },
  });
}
