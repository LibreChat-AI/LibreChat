import { ListingErrorCodes, getMarketplaceConfig } from 'librechat-data-provider';
import type { RateLimitRequestHandler } from 'express-rate-limit';
import type { LimiterDependencies } from '~/middleware/limiter';
import type { MarketplaceRequest } from '../http';
import { createLimiter } from '~/middleware/limiter';

/**
 * Publishing is slow and writes several documents, so a user gets a short per-minute burst. The
 * limit is `marketplace.publish.maxPerMinute`, read from the request's config on every request.
 *
 * A dry run stores nothing but still validates and scans, so it has its own budget of
 * `publish.dryRunMultiple` times the publish limit under a separate namespace.
 */

export function createMarketplacePublishLimiter(
  deps: Pick<LimiterDependencies, 'limiterCache' | 'removePorts'>,
  options: { namespace?: string; dryRun?: boolean } = {},
): RateLimitRequestHandler {
  const { namespace = 'marketplace_publish_user_limiter', dryRun = false } = options;
  return createLimiter(deps, {
    namespace,
    window: 1,
    max: (req) => {
      const { publish } = getMarketplaceConfig(
        (req as MarketplaceRequest).config?.config?.marketplace,
      );
      return publish.maxPerMinute * (dryRun ? publish.dryRunMultiple : 1);
    },
    key: (req) => (req as typeof req & { user?: { id?: string } }).user?.id,
    handler: async (_req, res) => {
      res.status(429).json({ code: ListingErrorCodes.LIMIT_REACHED });
    },
  });
}
