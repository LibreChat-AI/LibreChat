import express from 'express';
import { logger } from '@librechat/data-schemas';
import {
  Permissions,
  ListingErrorCodes,
  getMarketplaceConfig,
  LISTING_KIND_PERMISSION,
  installListingRequestSchema,
  updateListingRequestSchema,
  uninstallListingRequestSchema,
} from 'librechat-data-provider';
import type { IRole, IUser } from '@librechat/data-schemas';
import type { Request, Response, Router } from 'express';
import type { InstallServiceDeps, InstallCaller, InstallResult } from './service';
import type { DistributedLock } from '~/cache/lock';
import type { ListingReadDeps } from '../read';
import type { MarketplaceUser } from '../http';
import type { ServerRequest } from '~/types';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createDistributedLock } from '~/cache/lock';
import { checkAccess } from '~/middleware/access';
import { createInstallService } from './service';
import { sendFailure } from '../http';

export interface MarketplaceInstallRouterDeps {
  db: InstallServiceDeps['db'];
  installers: InstallServiceDeps['installers'];
  checkPermission: InstallServiceDeps['checkPermission'];
  getRoleByName: (roleName: string, fieldsToSelect?: string | string[]) => Promise<IRole | null>;
  getUserPrincipals: ListingReadDeps['getUserPrincipals'];
  /** Serializes one user's install of one listing across replicas; in-process when omitted. */
  lock?: DistributedLock;
}

/**
 * `POST|GET|DELETE /listings/:id/install` and `POST /listings/:id/install/update`.
 * `createMarketplaceRouter` mounts it behind authentication, the app config middleware,
 * `requireMarketplaceEnabled` and the `MARKETPLACE.USE` check.
 */
export function createMarketplaceInstallRouter(deps: MarketplaceInstallRouterDeps): Router {
  const service = createInstallService({
    db: deps.db,
    installers: deps.installers,
    lock: deps.lock ?? createDistributedLock(),
    checkPermission: deps.checkPermission,
    canInstall: (req, kind) =>
      checkAccess({
        req: req as unknown as Request,
        user: req.user as IUser,
        permissionType: LISTING_KIND_PERMISSION[kind as keyof typeof LISTING_KIND_PERMISSION],
        permissions: [Permissions.USE, Permissions.CREATE],
        getRoleByName: deps.getRoleByName,
      }),
  });

  const callerOf = (request: Request): InstallCaller | null => {
    const req = request as ServerRequest;
    const user = req.user as (MarketplaceUser & { name?: string; username?: string }) | undefined;
    if (!user?.id) {
      return null;
    }
    return {
      req,
      user: { id: user.id, name: user.name ?? user.username, tenantId: user.tenantId },
      principals: async () =>
        (
          await deps.getUserPrincipals({
            userId: user.id,
            role: user.role,
            idOnTheSource: user.idOnTheSource,
          })
        ).map(({ principalType, principalId }) => ({
          principalType,
          principalId: principalId == null ? undefined : String(principalId),
        })),
      config: getMarketplaceConfig(req.config?.config?.marketplace),
    };
  };

  const respond = async (
    req: Request,
    res: Response,
    route: string,
    run: (caller: InstallCaller) => Promise<InstallResult | { ok: true }>,
  ): Promise<void> => {
    try {
      const caller = callerOf(req);
      if (!caller) {
        res.status(401).json({ message: 'Authentication required' });
        return;
      }
      const result = await run(caller);
      if (!result.ok) {
        sendFailure(res, result.error.code);
        return;
      }
      res.json('value' in result ? result.value : result);
    } catch (error) {
      logger.error(`[marketplaceInstall] ${route} failed`, getSafeErrorMetadata(error));
      res.status(500).json({ message: 'Server error' });
    }
  };

  const router = express.Router();
  router.param('id', (_req, res, next, value) => {
    if (/^[a-f0-9]{24}$/i.test(String(value))) {
      return next();
    }
    sendFailure(res, ListingErrorCodes.NOT_FOUND);
  });
  const id = (req: Request) => String(req.params.id).toLowerCase();

  router.get('/listings/:id/install', (req, res) =>
    respond(req, res, 'status', async (caller) => ({
      ok: true,
      value: await service.status(caller.user.id, id(req)),
    })),
  );

  router.post('/listings/:id/install', async (req, res) => {
    const body = installListingRequestSchema.safeParse(req.body);
    if (!body.success) {
      sendFailure(res, ListingErrorCodes.INVALID);
      return;
    }
    await respond(req, res, 'install', (caller) =>
      service.install(caller, id(req), body.data.idempotencyKey, body.data.versionId),
    );
  });

  router.post('/listings/:id/install/update', async (req, res) => {
    const body = updateListingRequestSchema.safeParse(req.body ?? {});
    if (!body.success) {
      sendFailure(res, ListingErrorCodes.INVALID);
      return;
    }
    await respond(req, res, 'update', (caller) =>
      service.update(caller, id(req), body.data.versionId),
    );
  });

  router.delete('/listings/:id/install', async (req, res) => {
    const body = uninstallListingRequestSchema.safeParse(req.body ?? {});
    if (!body.success) {
      sendFailure(res, ListingErrorCodes.INVALID);
      return;
    }
    await respond(req, res, 'uninstall', (caller) => service.uninstall(caller, id(req), body.data));
  });

  return router;
}
