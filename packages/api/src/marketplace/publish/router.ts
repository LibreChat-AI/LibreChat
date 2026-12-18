import express from 'express';
import { logger } from '@librechat/data-schemas';
import {
  Permissions,
  PermissionTypes,
  ListingErrorCodes,
  getMarketplaceConfig,
  publishListingRequestSchema,
  publishVersionRequestSchema,
} from 'librechat-data-provider';
import type { Request, RequestHandler, Response, Router } from 'express';
import type { IRole } from '@librechat/data-schemas';
import type { PublishDeps, PublishOutcome, PublishContext } from './service';
import type { LimiterDependencies } from '~/middleware/limiter';
import type { RecordAuditEntry } from '~/admin/audit';
import type { ServerRequest } from '~/types';
import { createMarketplacePublishLimiter } from './limiter';
import { generateCheckAccess } from '~/middleware/access';
import { createAdminAuditEmitter } from '~/admin/audit';
import { getSafeErrorMetadata } from '~/utils/errors';
import { sendFailure, safeRoleLookup } from '../http';
import { createPublishService } from './service';

export interface MarketplacePublishRouterDeps extends PublishDeps {
  getRoleByName: (roleName: string, fieldsToSelect?: string | string[]) => Promise<IRole | null>;
  limiter: Pick<LimiterDependencies, 'limiterCache' | 'removePorts'>;
  recordAuditEntry?: RecordAuditEntry;
}

/**
 * `POST /listings` and `POST /listings/:id/versions`. `createMarketplaceRouter` mounts it behind
 * authentication, the app config middleware and `requireMarketplaceEnabled`.
 */
export function createMarketplacePublishRouter(deps: MarketplacePublishRouterDeps): Router {
  const service = createPublishService(deps);
  const emitAudit = createAdminAuditEmitter({
    recordAuditEntry: deps.recordAuditEntry,
    logPrefix: '[marketplacePublish]',
  });
  const checkAccess = generateCheckAccess({
    permissionType: PermissionTypes.MARKETPLACE,
    permissions: [Permissions.PUBLISH],
    getRoleByName: safeRoleLookup(deps.getRoleByName),
  });
  const publishAccess: RequestHandler = (req, res, next) => {
    void checkAccess(req, res, next);
  };
  const limiter = createMarketplacePublishLimiter(deps.limiter);
  /** A dry run stores nothing, so previews spend their own larger budget, not the publish one. */
  const dryLimiter = createMarketplacePublishLimiter(deps.limiter, {
    namespace: 'marketplace_publish_dry_run_user_limiter',
    dryRun: true,
  });
  const limit: RequestHandler = (req, res, next) =>
    (req.body as { dryRun?: unknown } | undefined)?.dryRun === true
      ? dryLimiter(req, res, next)
      : limiter(req, res, next);

  const respond = async (
    req: Request,
    res: Response,
    run: (context: PublishContext) => Promise<PublishOutcome>,
  ): Promise<void> => {
    const request = req as ServerRequest;
    try {
      const user = request.user;
      if (!user?.id) {
        res.status(401).json({ message: 'Authentication required' });
        return;
      }
      const outcome = await run({
        req: request,
        user: { id: user.id, role: user.role },
        config: getMarketplaceConfig(request.config?.config?.marketplace),
        filters: request.config?.filters,
      });
      if (!outcome.ok) {
        const { code, findings, listingId } = outcome.error;
        sendFailure(res, code, {
          ...(findings ? { findings } : {}),
          ...(listingId ? { listingId } : {}),
        });
        return;
      }
      if ('preview' in outcome) {
        res.status(200).json(outcome.preview);
        return;
      }
      await emitAudit(request, {
        action: 'marketplace.publish',
        target: { type: 'listing', id: outcome.listing.id, name: outcome.listing.name },
        metadata: {
          version: outcome.value.version,
          reviewState: outcome.value.reviewState,
          listingState: outcome.value.listingState,
        },
      });
      res.status(201).json(outcome.value);
    } catch (error) {
      logger.error('[marketplacePublish] Publish failed', getSafeErrorMetadata(error));
      res.status(500).json({ message: 'Failed to publish listing' });
    }
  };

  const router = express.Router();

  router.post('/listings', limit, publishAccess, async (req, res) => {
    const body = publishListingRequestSchema.safeParse(req.body);
    if (!body.success) {
      sendFailure(res, ListingErrorCodes.INVALID);
      return;
    }
    await respond(req, res, (context) => service.first(context, body.data));
  });

  router.post('/listings/:id/versions', limit, publishAccess, async (req, res) => {
    const body = publishVersionRequestSchema.safeParse(req.body ?? {});
    if (!body.success) {
      sendFailure(res, ListingErrorCodes.INVALID);
      return;
    }
    await respond(req, res, (context) => service.next(context, String(req.params.id), body.data));
  });

  return router;
}
