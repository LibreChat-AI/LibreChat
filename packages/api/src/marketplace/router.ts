import { Router } from 'express';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { Router as ExpressRouter, RequestHandler } from 'express';
import type { MarketplaceInstallRouterDeps } from './install';
import type { MarketplaceModerationDeps } from './moderation';
import type { MarketplacePublishRouterDeps } from './publish';
import type { AudienceDeps } from './audience';
import type { ListingReadDeps } from './read';
import { requireMarketplaceEnabled, safeRoleLookup } from './http';
import { createMarketplaceModerationRouter } from './moderation';
import { createMarketplaceInstallRouter } from './install';
import { createMarketplacePublishRouter } from './publish';
import { generateCheckAccess } from '~/middleware/access';
import { createMarketplaceBudget } from './limiter';
import { createListingReadHandlers } from './read';
import { createApplyAudience } from './audience';
import { queryString } from '~/utils/query';

export interface MarketplaceDeps
  extends ListingReadDeps,
    Omit<AudienceDeps, 'db'>,
    Omit<MarketplacePublishRouterDeps, 'applyAudience'>,
    Omit<MarketplaceInstallRouterDeps, 'db'>,
    Omit<MarketplaceModerationDeps, 'db' | 'applyAudience'> {
  db: AudienceDeps['db'] &
    MarketplacePublishRouterDeps['db'] &
    MarketplaceModerationDeps['db'] &
    MarketplaceInstallRouterDeps['db'];
}

/**
 * The marketplace API. Mount it after authentication and the app config middleware. Later
 * links add their routes here from their own files (publish, moderation, install).
 */
export function createMarketplaceRouter(deps: MarketplaceDeps): ExpressRouter {
  const router = Router();
  const read = createListingReadHandlers(deps);
  const applyAudience = createApplyAudience(deps);
  const canUse = generateCheckAccess({
    permissionType: PermissionTypes.MARKETPLACE,
    permissions: [Permissions.USE],
    getRoleByName: safeRoleLookup(deps.getRoleByName),
  });

  router.use(requireMarketplaceEnabled);
  router.use(canUse as unknown as RequestHandler);
  /** Installs, reports and searches spend their own per-user budgets before their handlers run. */
  const installBudget = createMarketplaceBudget(deps.limiter, {
    namespace: 'marketplace_install_user_limiter',
    max: ({ install }) => install.maxPerMinute,
  });
  const reportBudget = createMarketplaceBudget(deps.limiter, {
    namespace: 'marketplace_report_user_limiter',
    max: ({ moderation }) => moderation.reportsPerMinute,
  });
  const searchBudget = createMarketplaceBudget(deps.limiter, {
    namespace: 'marketplace_search_user_limiter',
    max: ({ browse }) => browse.searchesPerMinute,
    skip: (req) => !queryString(req.query.q as string | undefined),
  });
  router.post(['/listings/:id/install', '/listings/:id/install/update'], installBudget);
  router.delete('/listings/:id/install', installBudget);
  router.post('/listings/:id/report', reportBudget);
  router.get('/listings', searchBudget, read.list);
  router.get('/listings/:slug', read.detail);
  router.get('/promoted', read.promoted);
  router.use(createMarketplacePublishRouter({ ...deps, applyAudience }));
  router.use(createMarketplaceInstallRouter(deps));
  router.use(createMarketplaceModerationRouter({ ...deps, applyAudience }));
  return router;
}
