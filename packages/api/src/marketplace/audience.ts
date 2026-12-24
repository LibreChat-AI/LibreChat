import { logger } from '@librechat/data-schemas';
import {
  SystemRoles,
  Permissions,
  ResourceType,
  PrincipalType,
  AccessRoleIds,
  PermissionBits,
  PermissionTypes,
  isMarketplaceEnabled,
  LISTING_KIND_PERMISSION,
} from 'librechat-data-provider';
import type { AudienceRequest, IRole } from '@librechat/data-schemas';
import type { PermissionWriteOptions } from '~/middleware/resources';
import type { RecordAuditEntry } from '~/admin/audit';
import type { ServerRequest } from '~/types';
import { runPermissionUpdate } from '~/middleware/resources';
import { resolveStrictAppConfig } from '~/app/service';
import { getSafeErrorMetadata } from '~/utils/errors';

type PermissionUpdate = Parameters<typeof runPermissionUpdate>[0];

export interface PermissionParams {
  userId: string;
  role?: string;
  /** The user's external id, `null` without one; left out, it is looked up again. */
  idOnTheSource?: string | null;
  resourceType: string;
  resourceId: string;
  requiredPermission: number;
}

export interface AudienceDeps {
  db: PermissionUpdate['listing'] & {
    getAudienceRequest: (versionId: string) => Promise<AudienceRequest | null>;
    syncListingVisibility: (
      id: string,
      attempts?: number,
      fence?: string,
      choice?: boolean,
    ) => Promise<unknown>;
  };
  getUserById: (
    id: string,
    fields: string,
  ) => Promise<{
    role?: string;
    tenantId?: string | null;
    idOnTheSource?: string | null;
    agentTriggerDeletionStartedAt?: Date | null;
  } | null>;
  /** The account check that sign-in uses. */
  isBanned: (userId: string) => Promise<boolean>;
  getRoleByName: (roleName: string, fieldsToSelect?: string | string[]) => Promise<IRole | null>;
  checkPermission: (params: PermissionParams) => Promise<boolean>;
  /** Read for the author: Marketplace can be off for some roles or users. */
  getAppConfig: Parameters<typeof resolveStrictAppConfig>[0];
  /** The grant write behind the permission routes; it reports a grant it could not make in `errors`. */
  updatePermissions: (
    params: PermissionWriteOptions & {
      resourceType: ResourceType;
      resourceId: string;
      updatedPrincipals: Array<{ type: PrincipalType; accessRoleId: AccessRoleIds }>;
      grantedBy: string;
    },
  ) => Promise<{ errors: unknown[] }>;
  recordAuditEntry?: RecordAuditEntry;
  recordAuditEntries?: PermissionUpdate['audit']['recordAuditEntries'];
}

/**
 * Shares the listing of a version just approved with all users, when its author asked for that and
 * may still do it. Answers whether that worked, or nothing when they no longer ask; it never
 * throws, because the approval it follows stands either way.
 */
export type ApplyAudience = (req: ServerRequest, versionId: string) => Promise<boolean | undefined>;

/** The fence of an account being deleted is only read when it is asked for. */
const ACCOUNT_FIELDS = 'role tenantId idOnTheSource +agentTriggerDeletionStartedAt';

/** Legacy rows without a tenant store nothing, `null` or an empty string: one and the same. */
const partition = (tenantId?: string | null): string | undefined => tenantId || undefined;

export function createApplyAudience(deps: AudienceDeps): ApplyAudience {
  const { db } = deps;

  /**
   * Whether the author could share the listing with everyone themselves right now: the rules the
   * permission routes hold a listing's public grant to, read for the author instead of the caller.
   */
  async function mayShare(author: string, { listing }: AudienceRequest, tenantId?: string) {
    const [user, banned] = await Promise.all([
      deps.getUserById(author, ACCOUNT_FIELDS),
      deps.isBanned(author),
    ]);
    const home = partition(listing.tenantId);
    if (
      banned ||
      !user ||
      user.agentTriggerDeletionStartedAt != null ||
      partition(user.tenantId) !== home ||
      partition(tenantId) !== home
    ) {
      return false;
    }
    const account = {
      id: author,
      role: user.role || SystemRoles.USER,
      tenantId: home,
      idOnTheSource: user.idOnTheSource ?? null,
    };
    const [config, role] = await Promise.all([
      resolveStrictAppConfig(deps.getAppConfig, account),
      deps.getRoleByName(account.role),
    ]);
    if (!isMarketplaceEnabled(config?.config)) {
      return false;
    }
    const permissions = role?.permissions;
    const marketplace = permissions?.[PermissionTypes.MARKETPLACE];
    const kind = permissions?.[LISTING_KIND_PERMISSION[listing.kind]] as
      | Partial<Record<Permissions, boolean>>
      | undefined;
    if (
      marketplace?.[Permissions.USE] !== true ||
      marketplace[Permissions.PUBLISH] !== true ||
      kind?.[Permissions.SHARE_PUBLIC] !== true
    ) {
      return false;
    }
    return deps.checkPermission({
      userId: author,
      role: account.role,
      idOnTheSource: account.idOnTheSource,
      resourceType: ResourceType.LISTING,
      resourceId: listing.id,
      requiredPermission: PermissionBits.SHARE,
    });
  }

  async function grant(
    req: ServerRequest,
    versionId: string,
    author: string,
    { chosenBy, listing: { id } }: AudienceRequest,
  ) {
    const result = await runPermissionUpdate({
      req,
      resourceType: ResourceType.LISTING,
      resourceId: id,
      listing: {
        ...db,
        /** Marked, so a grant that fails does not read as a later decision about the sharing. */
        syncListingVisibility: (listingId, attempts, fence) =>
          db.syncListingVisibility(listingId, attempts, fence, true),
      },
      audit: {
        recordAuditEntry: deps.recordAuditEntry ?? (async () => undefined),
        recordAuditEntries: deps.recordAuditEntries,
        logger,
      },
      write: (options) =>
        deps.updatePermissions({
          ...options,
          resourceType: ResourceType.LISTING,
          resourceId: id,
          updatedPrincipals: [
            { type: PrincipalType.PUBLIC, accessRoleId: AccessRoleIds.LISTING_VIEWER },
          ],
          grantedBy: author,
          beforeWrite: async (plan) => {
            /** Read again right before the write: a takedown or a change of sharing may have landed. */
            const current = await db.getAudienceRequest(versionId);
            if (!current?.asks || !current.live || current.chosenBy !== chosenBy) {
              throw new Error('Listing changed before its audience was applied');
            }
            await options.beforeWrite(plan);
          },
        }),
    });
    return result.errors.length === 0;
  }

  /** One attempt at the grant; a refusal and a failure both leave the listing as it was. */
  async function attempt(req: ServerRequest, versionId: string, request: AudienceRequest) {
    const { submittedBy, chosenBy, live } = request;
    if (!submittedBy || !chosenBy || !live) {
      return false;
    }
    try {
      /** The choice may be a collaborator's: it must not borrow the rights of the version's author. */
      const allowed = await Promise.all(
        [...new Set([submittedBy, chosenBy])].map((id) =>
          mayShare(id, request, req.user?.tenantId),
        ),
      );
      return allowed.every(Boolean) && (await grant(req, versionId, submittedBy, request));
    } catch (error) {
      logger.error('[marketplace] Could not apply the audience', getSafeErrorMetadata(error));
      return false;
    }
  }

  return async (req, versionId) => {
    try {
      const request = await db.getAudienceRequest(versionId);
      if (!request?.asks) {
        return undefined;
      }
      const shared = await attempt(req, versionId, request);
      if (!shared) {
        logger.warn('[marketplace] Approved without its all-users audience', { versionId });
      }
      return shared;
    } catch (error) {
      logger.error('[marketplace] Could not settle the audience', getSafeErrorMetadata(error));
      return false;
    }
  };
}
