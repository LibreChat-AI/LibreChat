import { ResourceType } from 'librechat-data-provider';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

/** Finds a resource's ACL id from the id a route names it by, for types that differ. */
export type ResourceIdResolver = (id: string) => Promise<unknown>;

/** The app's resource ACL check: one resource, one permission bit, the id from a path param. */
export type CanAccessResource = (options: {
  resourceType: ResourceType;
  requiredPermission: number;
  resourceIdParam: string;
  idResolver?: ResourceIdResolver;
}) => RequestHandler;

/** The resource types whose permissions the generic permission routes read and change. */
const PERMISSION_ROUTE_TYPES: ReadonlySet<ResourceType> = new Set([
  ResourceType.AGENT,
  ResourceType.REMOTE_AGENT,
  ResourceType.PROMPTGROUP,
  ResourceType.MCPSERVER,
  ResourceType.SKILL,
  ResourceType.CODE_ENVIRONMENT,
  ResourceType.EVENT_CONNECTION,
  ResourceType.SHARED_LINK,
  ResourceType.LISTING,
]);

/**
 * The resource ACL check the generic permission routes (`/api/permissions/:resourceType/
 * :resourceId`) run before reading or changing a resource's grants: the caller must hold
 * `requiredPermission` on that resource. A type the routes do not serve is answered 400.
 */
export function createResourcePermissionAccess(deps: {
  canAccessResource: CanAccessResource;
  /** Resolvers for the types a route names by something other than their ACL id. */
  idResolvers?: Partial<Record<ResourceType, ResourceIdResolver>>;
}): (requiredPermission: number) => RequestHandler {
  return (requiredPermission) => (req: Request, res: Response, next: NextFunction) => {
    const resourceType = req.params.resourceType as ResourceType;
    if (!PERMISSION_ROUTE_TYPES.has(resourceType)) {
      res.status(400).json({
        error: 'Bad Request',
        message: `Unsupported resource type: ${resourceType}`,
      });
      return;
    }
    const idResolver = deps.idResolvers?.[resourceType];
    return deps.canAccessResource({
      resourceType,
      requiredPermission,
      resourceIdParam: 'resourceId',
      ...(idResolver && { idResolver }),
    })(req, res, next);
  };
}

/**
 * The `afterWrite` step the permission routes hand to a grant update, which runs while the
 * resource's lease is still held. A listing's `visibility` is derived from its ACL rows, so it is
 * recomputed there: concurrent updates of one listing are serialized by that lease, and each
 * recompute reads the rows its own write left. Other types keep `afterWrite` as it is.
 */
export function createPermissionUpdateHook(deps: {
  syncListingVisibility: (id: string) => Promise<unknown>;
}): (
  resourceType: string,
  resourceId: string,
  afterWrite?: () => Promise<void>,
) => (() => Promise<void>) | undefined {
  return (resourceType, resourceId, afterWrite) => {
    if (resourceType !== ResourceType.LISTING) {
      return afterWrite;
    }
    return async () => {
      try {
        await afterWrite?.();
      } finally {
        await deps.syncListingVisibility(resourceId);
      }
    };
  };
}
