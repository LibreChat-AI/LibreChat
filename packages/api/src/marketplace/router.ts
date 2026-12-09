import { Router } from 'express';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { Router as ExpressRouter, RequestHandler } from 'express';
import type { ListingReadDeps } from './read';
import { requireMarketplaceEnabled, safeRoleLookup } from './http';
import { generateCheckAccess } from '~/middleware/access';
import { createListingReadHandlers } from './read';

export interface MarketplaceDeps extends ListingReadDeps {
  getRoleByName: Parameters<typeof generateCheckAccess>[0]['getRoleByName'];
}

/**
 * The marketplace API. Mount it after authentication and the app config middleware. Later
 * links add their routes here from their own files (publish, moderation, install).
 */
export function createMarketplaceRouter(deps: MarketplaceDeps): ExpressRouter {
  const router = Router();
  const read = createListingReadHandlers(deps);
  const canUse = generateCheckAccess({
    permissionType: PermissionTypes.MARKETPLACE,
    permissions: [Permissions.USE],
    getRoleByName: safeRoleLookup(deps.getRoleByName),
  });

  router.use(requireMarketplaceEnabled);
  router.use(canUse as unknown as RequestHandler);
  router.get('/listings', read.list);
  router.get('/listings/:slug', read.detail);
  router.get('/promoted', read.promoted);
  return router;
}
