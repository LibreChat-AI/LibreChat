import { logger, ResourceCapabilityMap } from '@librechat/data-schemas';
import {
  AccessRoleIds,
  Permissions,
  ResourceType,
  PrincipalType,
  isListingKind,
  isMarketplaceEnabled,
  PermissionTypes,
  getShareScopes,
  isShareScopeType,
  ListingErrorCodes,
  principalShareScope,
  LISTING_KIND_PERMISSION,
} from 'librechat-data-provider';
import type { ShareScope } from 'librechat-data-provider';
import type { NextFunction, Response } from 'express';
import type { IRole } from '@librechat/data-schemas';
import type { CapabilityUser, HasCapabilityFn } from './capabilities';
import type { RequestBody, ServerRequest } from '~/types/http';
import type { FixedOwner } from '~/acl/owner';
import { changesOwner } from '~/acl/owner';

type ShareResourcePermissions = Partial<Record<Permissions, boolean>>;

interface SharePermissionCache {
  cacheKey: string;
  resourcePerms: ShareResourcePermissions;
}

type ShareRequest = ServerRequest & {
  params: {
    resourceType?: string;
    resourceId?: string;
  };
  body: RequestBody & {
    public?: boolean;
    updated?: Array<{
      type?: string;
    }>;
  };
  sharePermissionContext?: SharePermissionCache;
  shareListingGates?: ListingGates;
  fixedOwner?: FixedOwner;
};

/** A role permission bit that allows one kind of share. */
interface ShareGate {
  permissionType: PermissionTypes;
  permission: Permissions;
}

interface ListingGates {
  resourceId: string;
  share: ShareGate;
  public: ShareGate;
  /** The listed kind's role permission, whose sharing scopes also bound who a grant may reach. */
  scopes: PermissionTypes;
}

interface ShareContext {
  user: CapabilityUser;
  resourceType: ResourceType;
  /** Sharing with people, groups or roles. */
  share: ShareGate;
  /** Sharing with everyone in the tenant. */
  public: ShareGate;
  /** Listings only: the permission type whose sharing scopes the granted principals must pass. */
  scopes?: PermissionTypes;
}

/** The listing fields the LISTING share policy reads. */
export interface ShareListing {
  kind: string;
  state: string;
  ownerId?: { toString(): string } | string;
}

export interface SharePolicyDeps {
  getRoleByName: (roleName: string, fieldsToSelect?: string | string[]) => Promise<IRole | null>;
  hasCapability: HasCapabilityFn;
  /**
   * Loads a marketplace listing for the LISTING share policy. Without it a listing cannot be
   * shared through the permission routes.
   */
  getListing?: (id: string) => Promise<ShareListing | null>;
  /**
   * Resolves the config of the requesting user, for the marketplace on/off switch. Without it
   * listing grants are not held to that switch.
   */
  loadConfig?: (user: NonNullable<ServerRequest['user']>) => Promise<ConfigLike | null | undefined>;
}

interface ListingPrincipal {
  type?: string;
  id?: unknown;
  accessRoleId?: string;
}

interface ListingShareBody {
  public?: unknown;
  publicAccessRoleId?: string;
  updated?: ListingPrincipal[];
  removed?: ListingPrincipal[];
}

type ConfigLike = { config?: Parameters<typeof isMarketplaceEnabled>[0] };

type ShareMiddleware = (
  req: ShareRequest,
  res: Response,
  next: NextFunction,
) => Promise<Response | void>;

const resourceToPermissionType: Record<ResourceType, PermissionTypes | undefined> = {
  [ResourceType.AGENT]: PermissionTypes.AGENTS,
  // Bot managers are granted only by installation admins through the dedicated workflow.
  [ResourceType.SLACK_BOT]: undefined,
  /** Environment sharing is capability-gated by MANAGE_CODE_ENVIRONMENTS.
   * RUN_CODE intentionally has no public-sharing bit, so public grants remain denied. */
  [ResourceType.CODE_ENVIRONMENT]: PermissionTypes.RUN_CODE,
  [ResourceType.PROMPTGROUP]: PermissionTypes.PROMPTS,
  [ResourceType.MCPSERVER]: PermissionTypes.MCP_SERVERS,
  [ResourceType.REMOTE_AGENT]: PermissionTypes.REMOTE_AGENTS,
  [ResourceType.SKILL]: PermissionTypes.SKILLS,
  [ResourceType.ARTIFACT]: PermissionTypes.ARTIFACTS,
  [ResourceType.PROJECT]: PermissionTypes.PROJECTS,
  [ResourceType.PLUGIN]: PermissionTypes.PLUGINS,
  [ResourceType.SHARED_LINK]: PermissionTypes.SHARED_LINKS,
  /** Connections are shared by whoever manages events (MANAGE_EVENTS); roles carry no share bit. */
  [ResourceType.EVENT_CONNECTION]: PermissionTypes.AGENT_EVENTS,
  /** Resolved per listing by `resolveListingGates`: the bits depend on the listing's kind. */
  [ResourceType.LISTING]: undefined,
};

/**
 * Resource types whose public sharing the management capability may also grant. A connection
 * starts shared with everyone, so whoever manages events must be able to share it that way
 * again after narrowing it; other types keep public sharing to the role's SHARE_PUBLIC alone.
 */
const publicByCapability: ReadonlySet<ResourceType> = new Set([ResourceType.EVENT_CONNECTION]);

/**
 * Resource types whose sharing with people is decided by the resource's own ACL alone: the
 * permission routes have already required the SHARE bit on it, and roles carry no share
 * permission for these types. Sharing with everyone stays with `publicByCapability`.
 */
const sharedByAcl: ReadonlySet<ResourceType> = new Set([ResourceType.EVENT_CONNECTION]);

/** Resource types whose grants can be revoked whatever the role may still share. */
const revocableWithoutRole: ReadonlySet<ResourceType> = new Set([
  ResourceType.LISTING,
  ResourceType.PROJECT,
]);

/**
 * Whether a role may make this update on a resource type with sharing scopes: each granted
 * principal needs its own scope (people for users, groups for groups and roles), public grants
 * are left to `checkSharePublicAccess`, and an update granting no principal needs any scope.
 */
function canShareScopes(
  perms: ShareResourcePermissions,
  updated: Array<{ type?: string }> | undefined,
): boolean {
  const scopes = getShareScopes(perms);
  const needed = new Set<ShareScope>();
  for (const principal of Array.isArray(updated) ? updated : []) {
    const scope = principalShareScope[principal?.type as PrincipalType];
    if (scope) {
      needed.add(scope);
    }
  }
  if (needed.size === 0) {
    return Object.values(scopes).some(Boolean);
  }
  return [...needed].every((scope) => scopes[scope]);
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * Whether the request adds or widens a grant, as opposed to only revoking grants. `public` is
 * read as truthy, the way the permissions controller reads it, so a string cannot slip a PUBLIC
 * grant past this check.
 */
export function grantsAccess(body?: { public?: unknown; updated?: unknown } | null): boolean {
  const { public: isPublic, updated } = body ?? {};
  return Boolean(isPublic) || (Array.isArray(updated) && updated.length > 0);
}

export function createSharePolicyMiddleware({
  getRoleByName,
  hasCapability,
  getListing,
  loadConfig,
}: SharePolicyDeps): {
  checkShareAccess: ShareMiddleware;
  checkSharePublicAccess: ShareMiddleware;
} {
  /**
   * The LISTING share policy. A listing is shared only while it is published, though grants can
   * always be revoked; sharing it with people needs the role's marketplace PUBLISH, and with
   * everyone in the tenant the SHARE_PUBLIC of the listing's kind. Resolved once per request.
   */
  function badRequest(res: Response, message: string): true {
    res.status(400).json({ error: 'Bad Request', code: ListingErrorCodes.FORBIDDEN, message });
    return true;
  }

  /**
   * Holds listing permission changes to the listing's own rules: the owner's row stays, everyone
   * in the tenant may only view, and grants need the marketplace to be on and usable.
   */
  async function refuseListingChange(
    req: ShareRequest,
    res: Response,
    listing: ShareListing,
  ): Promise<boolean> {
    const body = (req.body ?? {}) as ListingShareBody;
    const { public: isPublic, publicAccessRoleId } = body;
    const updates = Array.isArray(body.updated) ? body.updated : [];
    const removals = Array.isArray(body.removed) ? body.removed : [];
    const owner = listing.ownerId?.toString();
    if (owner != null) {
      const refusal = {
        error: 'Bad Request',
        code: ListingErrorCodes.FORBIDDEN,
        message: 'The listing owner permissions cannot be changed',
      };
      const keepRole = AccessRoleIds.LISTING_OWNER;
      if (changesOwner(updates, owner, keepRole) || changesOwner(removals, owner)) {
        res.status(400).json(refusal);
        return true;
      }
      req.fixedOwner = { id: owner, keepRole, refusal };
    }
    if (!grantsAccess(req.body)) {
      return false;
    }
    const publicRoles = [
      /** `public` without a role grants nothing (the controller adds no row), so only a given role is held. */
      ...(isPublic && publicAccessRoleId ? [publicAccessRoleId] : []),
      ...updates
        .filter((entry) => entry?.type === PrincipalType.PUBLIC)
        .map((entry) => entry.accessRoleId),
    ];
    if (publicRoles.some((role) => role !== AccessRoleIds.LISTING_VIEWER)) {
      return badRequest(res, 'A listing can be shared with everyone for viewing only');
    }
    const user = req.user;
    if (!user?.role) {
      return false;
    }
    if (loadConfig && !isMarketplaceEnabled((await loadConfig(user))?.config)) {
      res.status(404).json({
        error: 'Not Found',
        code: ListingErrorCodes.DISABLED,
        message: 'Marketplace is not enabled',
      });
      return true;
    }
    const role = await getRoleByName(user.role);
    if (role?.permissions?.[PermissionTypes.MARKETPLACE]?.[Permissions.USE] !== true) {
      res.status(403).json({
        error: 'Forbidden',
        code: ListingErrorCodes.FORBIDDEN,
        message: 'You do not have permission to use the marketplace',
      });
      return true;
    }
    return false;
  }

  async function resolveListingGates(
    req: ShareRequest,
    res: Response,
  ): Promise<ListingGates | null> {
    const resourceId = req.params.resourceId ?? '';
    const cached = req.shareListingGates;
    if (cached && cached.resourceId === resourceId) {
      return cached;
    }
    const listing = resourceId && getListing ? await getListing(resourceId) : null;
    if (!listing || !isListingKind(listing.kind)) {
      res.status(404).json({
        error: 'Not Found',
        code: ListingErrorCodes.NOT_FOUND,
        message: 'Listing not found',
      });
      return null;
    }
    if (listing.state !== 'published' && grantsAccess(req.body)) {
      res.status(409).json({
        error: 'Conflict',
        code: ListingErrorCodes.NOT_PUBLISHED,
        message: 'Only a published listing can be shared',
      });
      return null;
    }
    const denied = await refuseListingChange(req, res, listing);
    if (denied) {
      return null;
    }
    const gates: ListingGates = {
      resourceId,
      share: { permissionType: PermissionTypes.MARKETPLACE, permission: Permissions.PUBLISH },
      public: {
        permissionType: LISTING_KIND_PERMISSION[listing.kind],
        permission: Permissions.SHARE_PUBLIC,
      },
      scopes: LISTING_KIND_PERMISSION[listing.kind],
    };
    req.shareListingGates = gates;
    return gates;
  }

  async function getShareContext(
    req: ShareRequest,
    res: Response,
    action: string,
  ): Promise<ShareContext | null> {
    const { user } = req;
    const role = user?.role;
    if (!user || !role) {
      res.status(401).json({
        error: 'Unauthorized',
        message: 'Authentication required',
      });
      return null;
    }

    const capabilityUser: CapabilityUser = { id: user.id, role, tenantId: user.tenantId };
    const resourceType = req.params.resourceType as ResourceType | undefined;
    if (resourceType === ResourceType.LISTING) {
      const gates = await resolveListingGates(req, res);
      if (!gates) {
        return null;
      }
      return {
        user: capabilityUser,
        resourceType,
        share: gates.share,
        public: gates.public,
        scopes: gates.scopes,
      };
    }

    const permissionType = resourceType ? resourceToPermissionType[resourceType] : undefined;
    if (!resourceType || !permissionType) {
      res.status(400).json({
        error: 'Bad Request',
        message: `Unsupported resource type for ${action}: ${req.params.resourceType}`,
      });
      return null;
    }

    return {
      user: capabilityUser,
      resourceType,
      share: { permissionType, permission: Permissions.SHARE },
      public: { permissionType, permission: Permissions.SHARE_PUBLIC },
    };
  }

  async function getResourcePerms(
    req: ShareRequest,
    res: Response,
    context: ShareContext,
    permissionType: PermissionTypes,
  ): Promise<{
    user: CapabilityUser;
    resourceType: ResourceType;
    resourcePerms: ShareResourcePermissions;
  } | null> {
    const { user, resourceType } = context;
    const cacheKey = `${user.role}:${permissionType}`;
    const cached = req.sharePermissionContext;
    if (cached?.cacheKey === cacheKey) {
      return {
        user,
        resourceType,
        resourcePerms: cached.resourcePerms,
      };
    }

    const role = await getRoleByName(user.role);
    if (!role?.permissions) {
      res.status(403).json({
        error: 'Forbidden',
        message: 'No permissions configured for user role',
      });
      return null;
    }

    const resourcePerms = role.permissions[permissionType] ?? {};
    req.sharePermissionContext = {
      cacheKey,
      resourcePerms,
    };

    return {
      user,
      resourceType,
      resourcePerms,
    };
  }

  async function hasResourceManagementCapability(
    user: CapabilityUser,
    resourceType: ResourceType,
  ): Promise<boolean> {
    const capability = ResourceCapabilityMap[resourceType];
    if (!capability) {
      return false;
    }

    try {
      return await hasCapability(user, capability);
    } catch (error) {
      logger.warn(
        `[checkShareAccess] capability check failed, denying bypass: ${formatError(error)}`,
      );
      return false;
    }
  }

  async function checkShareAccess(
    req: ShareRequest,
    res: Response,
    next: NextFunction,
  ): Promise<Response | void> {
    try {
      const context = await getShareContext(req, res, 'sharing');
      if (!context) {
        return;
      }

      if (await hasResourceManagementCapability(context.user, context.resourceType)) {
        return next();
      }

      if (sharedByAcl.has(context.resourceType)) {
        return next();
      }

      /**
       * Revoking these grants needs no role permission: the route already required SHARE on the
       * resource, and whoever shared it can take that back after the role lost the right to share.
       */
      if (revocableWithoutRole.has(context.resourceType) && !grantsAccess(req.body)) {
        return next();
      }

      const result = await getResourcePerms(req, res, context, context.share.permissionType);
      if (!result) {
        return;
      }

      const { user, resourceType, resourcePerms } = result;
      /** Resource types with sharing scopes check each granted principal's scope; other gates check their one bit. */
      const canShare = isShareScopeType(context.share.permissionType)
        ? canShareScopes(resourcePerms, req.body?.updated)
        : resourcePerms[context.share.permission] === true;

      /** A listing grant must also respect the sharing scopes of the kind it lists. */
      const grantsScoped =
        Array.isArray(req.body?.updated) &&
        req.body.updated.some((principal) => principalShareScope[principal?.type as PrincipalType]);
      let canShareKind = true;
      if (canShare && context.scopes && grantsScoped) {
        const kind = await getResourcePerms(req, res, context, context.scopes);
        if (!kind) {
          return;
        }
        canShareKind = canShareScopes(kind.resourcePerms, req.body.updated);
      }

      if (!canShare || !canShareKind) {
        logger.warn(`[checkShareAccess][${user.id}] User denied SHARE for ${resourceType}`);
        return res.status(403).json({
          error: 'Forbidden',
          message: `You do not have permission to share ${resourceType} resources`,
        });
      }

      return next();
    } catch (error) {
      logger.error(`[checkShareAccess][${req.user?.id}] Error checking SHARE permission`, error);
      return res.status(500).json({
        error: 'Internal Server Error',
        message: 'Failed to check sharing permissions',
      });
    }
  }

  async function checkSharePublicAccess(
    req: ShareRequest,
    res: Response,
    next: NextFunction,
  ): Promise<Response | void> {
    try {
      const { public: isPublic, updated } = req.body;
      const updatesPublicPrincipal =
        Array.isArray(updated) &&
        updated.some((principal) => principal?.type === PrincipalType.PUBLIC);

      if (!isPublic && !updatesPublicPrincipal) {
        return next();
      }

      const context = await getShareContext(req, res, 'public sharing');
      if (!context) {
        return;
      }
      if (
        publicByCapability.has(context.resourceType) &&
        (await hasResourceManagementCapability(context.user, context.resourceType))
      ) {
        return next();
      }

      const result = await getResourcePerms(req, res, context, context.public.permissionType);
      if (!result) {
        return;
      }

      const { user, resourceType, resourcePerms } = result;
      const canSharePublic = resourcePerms[context.public.permission] === true;

      if (!canSharePublic) {
        logger.warn(
          `[checkSharePublicAccess][${user.id}] User denied SHARE_PUBLIC for ${resourceType}`,
        );
        return res.status(403).json({
          error: 'Forbidden',
          message: `You do not have permission to share ${resourceType} resources publicly`,
        });
      }

      return next();
    } catch (error) {
      logger.error(
        `[checkSharePublicAccess][${req.user?.id}] Error checking SHARE_PUBLIC permission`,
        error,
      );
      return res.status(500).json({
        error: 'Internal Server Error',
        message: 'Failed to check public sharing permissions',
      });
    }
  }

  return {
    checkShareAccess,
    checkSharePublicAccess,
  };
}
