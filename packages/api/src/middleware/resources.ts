import { PrincipalType, ResourceType, getMarketplaceConfig } from 'librechat-data-provider';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { TMarketplaceConfigInput } from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import type { PermissionPlan } from '~/acl/audit';
import type { ServerRequest } from '~/types';
import { ResourceAccessDeniedError } from '~/acl/accessControlService';
import { runAuditedPermissionUpdate } from '~/acl/audit';

/** Finds a resource's ACL id from the id a route names it by, for types that differ. */
export type ResourceIdResolver = (id: string) => Promise<unknown>;

/** The app's resource ACL check: one resource, one permission bit, the id from a path param. */
export type CanAccessResource = (options: {
  resourceType: ResourceType;
  requiredPermission: number;
  resourceIdParam: string;
  idResolver?: ResourceIdResolver;
}) => RequestHandler;

/**
 * The resource types the app's generic resource check decides. A type left out here, such as a
 * project, is served only with a guard of its own: the generic check lets a capability holder
 * through, and managing projects must not reach their members.
 */
const PERMISSION_ROUTE_TYPES: ReadonlySet<ResourceType> = new Set([
  ResourceType.AGENT,
  ResourceType.REMOTE_AGENT,
  ResourceType.PROMPTGROUP,
  ResourceType.MCPSERVER,
  ResourceType.SKILL,
  ResourceType.PLUGIN,
  ResourceType.ARTIFACT,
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
  /** Checks for types that decide sharing themselves, run in place of `canAccessResource`. */
  guards?: Partial<Record<ResourceType, RequestHandler>>;
}): (requiredPermission: number) => RequestHandler {
  return (requiredPermission) => (req: Request, res: Response, next: NextFunction) => {
    const resourceType = req.params.resourceType as ResourceType;
    const guard = deps.guards?.[resourceType];
    if (guard) {
      return guard(req, res, next);
    }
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

/** One grant update's post-write work, see `createPermissionUpdateHook`. */
export interface PermissionUpdateStep {
  /**
   * Wraps the update's `beforeWrite`: when the plan revokes the PUBLIC grant of a listing, its
   * tenant visibility is lowered first, so a crash between the ACL write and the recompute cannot
   * leave the flag open over a grant that is gone.
   */
  before: <T extends PermissionPlan>(
    beforeWrite: (plan: T) => Promise<void>,
  ) => (plan: T) => Promise<void>;
  /** The `afterWrite` to hand to the grant update; it runs while the resource lease is held. */
  wrap: (afterWrite?: () => Promise<void>) => (() => Promise<void>) | undefined;
  /**
   * Call after the update returns. `afterWrite` failures are only logged by the update, so a
   * recompute that failed there is retried here, and a second failure throws: the request then
   * fails instead of answering 200 over a stale visibility. The retry needs no lease because the
   * recompute itself only lands on the revision it read (`syncListingVisibility`).
   */
  settle: () => Promise<void>;
  /**
   * Runs the whole update, then settles. When the update fails after the visibility was lowered
   * (an ACL write that threw), the recompute still runs so the listing is not left too narrow;
   * the update's own error is the one that propagates.
   */
  run: <T>(update: () => Promise<T>) => Promise<T>;
}

/**
 * Post-write work of the permission routes. A listing's `visibility` is derived from its ACL rows,
 * so it is recomputed inside the update's `afterWrite` step, which runs while the resource lease is
 * held: concurrent updates of one listing are serialized and each recompute reads the rows its own
 * write left. Other types keep `afterWrite` as it is and have nothing to settle.
 */
export function createPermissionUpdateHook(deps: {
  syncListingVisibility: (id: string, attempts?: number, fence?: string) => Promise<unknown>;
  preserveInstallGrants?: (type: ResourceType, id: string, users: string[]) => Promise<void>;
  lowerListingVisibility: (
    id: string,
    options: { ownerId?: string; durationMs: number },
  ) => Promise<string | undefined>;
}): (
  resourceType: string,
  resourceId: string,
  marketplace?: TMarketplaceConfigInput,
) => PermissionUpdateStep {
  return (resourceType, resourceId, marketplace) => {
    if (resourceType !== ResourceType.LISTING) {
      return {
        before: (beforeWrite) => async (plan) => {
          await beforeWrite(plan);
          if (
            !deps.preserveInstallGrants ||
            (resourceType !== ResourceType.PROMPTGROUP &&
              resourceType !== ResourceType.SKILL &&
              resourceType !== ResourceType.AGENT &&
              resourceType !== ResourceType.REMOTE_AGENT)
          ) {
            return;
          }
          const users = plan.aclChanges.flatMap(({ principal, previous }) =>
            previous && principal.type === PrincipalType.USER && principal.id ? [principal.id] : [],
          );
          if (users.length) {
            await deps.preserveInstallGrants(
              resourceType === ResourceType.REMOTE_AGENT ? ResourceType.AGENT : resourceType,
              resourceId,
              users,
            );
          }
        },
        wrap: (afterWrite) => afterWrite,
        settle: async () => undefined,
        run: (update) => update(),
      };
    }
    const { visibilitySyncAttempts: attempts, visibilityFenceMs } =
      getMarketplaceConfig(marketplace);
    let fence: string | undefined;
    let synced = false;
    const settle = async () => {
      if (!synced) {
        await deps.syncListingVisibility(resourceId, attempts, fence);
      }
    };
    return {
      before: (beforeWrite) => async (plan) => {
        const revokes = plan.aclChanges.some(
          (change) => change.action === 'removed' && change.principal.type === PrincipalType.PUBLIC,
        );
        await beforeWrite(plan);
        if (revokes) {
          fence = await deps.lowerListingVisibility(resourceId, {
            ownerId: plan.lease?.ownerId,
            durationMs: Math.max(visibilityFenceMs, plan.lease?.ttlMs ?? 0),
          });
        }
      },
      wrap: (afterWrite) => async () => {
        try {
          await afterWrite?.();
        } finally {
          await deps.syncListingVisibility(resourceId, attempts, fence);
          synced = true;
        }
      },
      settle,
      run: async (update) => {
        let result: Awaited<ReturnType<typeof update>>;
        try {
          result = await update();
        } catch (error) {
          await settle().catch(() => undefined);
          throw error;
        }
        await settle();
        return result;
      },
    };
  };
}

/** Write options the app's grant update takes from the route, beyond the principals it applies. */
export interface PermissionWriteOptions {
  maxWriteAttempts?: number;
  leaseTtlMs?: number;
  leaseWaitMs?: number;
  leasePollMs?: number;
  leaseIndexBuildWaitMs?: number;
  beforeWrite: (plan: PermissionPlan) => Promise<void>;
  afterWrite?: () => Promise<void>;
}

type AccessDeps = Pick<AllMethods, 'getUserPrincipals' | 'hasPermission'>;

/** What the app's resource check leaves on a request that a person's own grant let through. */
interface ResourceAccess {
  resourceType: ResourceType;
  resourceId: string;
  permission: number;
  userId: string;
}

/**
 * Checks the person's right again when it is the update's turn. Admins pass the route without a
 * grant and need none here.
 */
async function confirmAccess(
  { resourceAccess, user }: ServerRequest & { resourceAccess?: ResourceAccess },
  deps: AccessDeps,
): Promise<void> {
  if (!resourceAccess) {
    return;
  }
  const { resourceType, resourceId, permission, userId } = resourceAccess;
  const principals = await deps.getUserPrincipals({ userId, role: user?.role });
  if (!(await deps.hasPermission(principals, resourceType, resourceId, permission, true))) {
    throw new ResourceAccessDeniedError(resourceType);
  }
}

type AuditDeps = Parameters<typeof runAuditedPermissionUpdate>[0]['deps'];

/**
 * Runs one resource permission update: the audited write, with a listing's visibility kept in
 * step with its ACL rows (see `createPermissionUpdateHook`). The caller supplies the grant update
 * as `write`, which receives the options to forward.
 */
export function runPermissionUpdate<T>({
  req,
  resourceType,
  resourceId,
  listing,
  access,
  audit,
  write,
}: {
  req: ServerRequest;
  resourceType: ResourceType;
  resourceId: string;
  listing: Parameters<typeof createPermissionUpdateHook>[0];
  /** Given by a route that a person calls: their right is checked again before the first write. */
  access?: AccessDeps;
  audit: AuditDeps;
  write: (options: PermissionWriteOptions) => Promise<T>;
}): Promise<T> {
  const step = createPermissionUpdateHook(listing)(
    resourceType,
    resourceId,
    req.config?.config?.marketplace,
  );
  const permissions = req.config?.config?.permissions;
  return step.run(() =>
    runAuditedPermissionUpdate({
      req,
      resourceType,
      resourceId,
      deps: audit,
      update: (beforeWrite, afterWrite) => {
        const before = step.before(beforeWrite);
        return write({
          maxWriteAttempts: permissions?.maxWriteAttempts,
          leaseTtlMs: permissions?.leaseTtlMs,
          leaseWaitMs: permissions?.leaseWaitMs,
          leasePollMs: permissions?.leasePollMs,
          leaseIndexBuildWaitMs: permissions?.leaseIndexBuildWaitMs,
          beforeWrite: async (plan) => {
            if (access) {
              await confirmAccess(req, access);
            }
            await before(plan);
          },
          afterWrite: step.wrap(afterWrite),
        });
      },
    }),
  );
}
