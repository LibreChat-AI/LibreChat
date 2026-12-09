import { ListingErrorCodes, getMarketplaceConfig } from 'librechat-data-provider';
import type { RateLimitRequestHandler } from 'express-rate-limit';
import type { LimiterDependencies } from '~/middleware/limiter';
import type { MarketplaceRequest } from '../http';
import { createLimiter } from '~/middleware/limiter';

/**
 * Publishing is slow and writes several documents, so a user gets a short per-minute burst. The
 * limit is `marketplace.publish.maxPerMinute`, read from the request's config on every request.
 */
export function createMarketplacePublishLimiter(
  deps: Pick<LimiterDependencies, 'limiterCache' | 'removePorts'>,
): RateLimitRequestHandler {
  return createLimiter(deps, {
    namespace: 'marketplace_publish_user_limiter',
    window: 1,
    max: (req) =>
      getMarketplaceConfig((req as MarketplaceRequest).config?.config?.marketplace).publish
        .maxPerMinute,
    key: (req) => (req as typeof req & { user?: { id?: string } }).user?.id,
    handler: async (_req, res) => {
      res.status(429).json({ code: ListingErrorCodes.LIMIT_REACHED });
    },
  });
}
