import { ResourceType, PermissionBits } from 'librechat-data-provider';
import { getTenantId, runAsSystem, tenantStorage, createMethods } from '@librechat/data-schemas';
import type { IUser, ShareMethods, SharedLinkAccessRecord } from '@librechat/data-schemas';
import type { Request, Response, NextFunction } from 'express';
import { AccessControlService } from '~/acl/accessControlService';
import { autoMigrateLegacyLink } from './service';
import { isEnabled } from '~/utils';

interface SharedLinkAccessRequest extends Request {
  shareResourceId?: string;
  shareTenantId?: string;
  shareConversationId?: string;
  shareOwnerId?: string;
}

export interface SharedLinkAccessDeps {
  mongoose: typeof import('mongoose');
  aclService?: AccessControlService;
  findActiveSharedLink?: ShareMethods['findActiveSharedLink'];
}

function isAutoMigrateEnabled(): boolean {
  // Fallback for legacy rows missed by the explicit shared-link permissions migration.
  const val = process.env.SHARED_LINKS_AUTO_MIGRATE;
  return val === undefined || isEnabled(val);
}

/** Who asks. */
export interface SharedLinkReader {
  id: string;
  role?: string;
  tenantId?: string;
}

/** A signed-in request and a user record differ in where they have the id. */
export function readerOf({
  id,
  _id,
  role,
  tenantId,
}: Partial<SharedLinkReader> & { _id?: { toString(): string } }): SharedLinkReader {
  return { id: id ?? _id?.toString() ?? '', role, tenantId };
}

export type SharedLinkAccess =
  | {
      ok: true;
      share: SharedLinkAccessRecord;
      /** Whether the link was shared with everyone. */
      isPublic: boolean;
    }
  | { ok: false; error: { status: 401 | 403 | 404; message?: string } };

export interface SharedLinkRules {
  /** Whether someone, or a visitor without an account, may read the chat behind a link. */
  open: (shareId: string, reader?: SharedLinkReader) => Promise<SharedLinkAccess>;
  /** Whether a link was shared with everyone. */
  isPublic: (resourceId: string) => Promise<boolean>;
}

const runWithTenant = <T>(tenantId: string | undefined, fn: () => Promise<T>): Promise<T> =>
  tenantId ? tenantStorage.run({ tenantId }, fn) : runAsSystem(fn);

/**
 * A public grant takes precedence even for a named reader. When checking a
 * prospective audience, the grant lookup asks about any reader besides the owner.
 */
export async function canReadChat(
  isPublic: boolean,
  signedIn: boolean,
  hasGrant: (permission: PermissionBits) => Promise<boolean>,
): Promise<boolean> {
  if (isPublic) {
    return signedIn || isEnabled(process.env.ALLOW_SHARED_LINKS_PUBLIC);
  }
  return signedIn && hasGrant(PermissionBits.VIEW);
}

/** The one access rule for chat links. The routes and the artifacts in a shared chat use it. */
export function createSharedLinkRules(deps: SharedLinkAccessDeps): SharedLinkRules {
  const { mongoose: mg } = deps;
  const aclService = deps.aclService ?? new AccessControlService(mg);
  const findActiveSharedLink = deps.findActiveSharedLink ?? createMethods(mg).findActiveSharedLink;

  const isPublic = (resourceId: string): Promise<boolean> =>
    aclService.hasPublicAccess({ resourceType: ResourceType.SHARED_LINK, resourceId });

  async function open(shareId: string, reader?: SharedLinkReader): Promise<SharedLinkAccess> {
    const refuse = (status: 401 | 403 | 404, message?: string): SharedLinkAccess => ({
      ok: false,
      error: { status, message },
    });
    const viewerTenantId = getTenantId();
    const findShare = () => findActiveSharedLink(shareId);
    // Resolve by the (globally unique, secret) shareId under the viewer's tenant
    // first, then fall back to a system-wide lookup so a share owned by another
    // tenant — e.g. a public link opened by an authenticated user from a
    // different tenant — still resolves. Access remains gated by the ACL check
    // below, which runs under the share's own tenant, so this only broadens the
    // lookup, never the authorization.
    let share = viewerTenantId ? await findShare() : await runAsSystem(findShare);
    if (!share && viewerTenantId) {
      share = await runAsSystem(findShare);
    }
    const resourceId = share?._id?.toString();
    if (!share || !resourceId) {
      return refuse(404, 'Shared link not found');
    }

    const found = share;
    return runWithTenant(found.tenantId, async () => {
      if ('isPublic' in found) {
        if (!isAutoMigrateEnabled()) {
          return refuse(403, 'Legacy shared link requires migration');
        }
        await autoMigrateLegacyLink(found);
      }

      const everyone = await isPublic(resourceId);
      const allowed = await canReadChat(everyone, !!reader, async (requiredPermission) => {
        if (!reader?.id) {
          return false;
        }
        return aclService.checkPermission({
          userId: reader.id,
          // A role applies only within the reader's own tenant, even without an ALS context.
          role: found.tenantId === reader.tenantId ? reader.role : null,
          resourceType: ResourceType.SHARED_LINK,
          resourceId,
          requiredPermission,
        });
      });
      if (!allowed) {
        return reader?.id ? refuse(403) : refuse(401, 'Authentication required');
      }
      return { ok: true, share: found, isPublic: everyone };
    });
  }

  return { open, isPublic };
}

export function createSharedLinkAccessMiddleware(deps: SharedLinkAccessDeps) {
  const { open } = createSharedLinkRules(deps);

  return async function canAccessSharedLink(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const { shareId } = req.params;
    if (!shareId) {
      res.status(400).json({ message: 'Missing shareId' });
      return;
    }

    const user = req.user as IUser | undefined;
    const access = await open(shareId, user && readerOf(user));
    if (!access.ok) {
      const { status, message } = access.error;
      if (message) {
        res.status(status).json({ message });
      } else {
        res.status(status).end();
      }
      return;
    }

    const { share } = access;
    /** What follows reads in the tenant of the link, whoever the viewer is. */
    await runWithTenant(share.tenantId, async () => {
      const sharedRequest = req as SharedLinkAccessRequest;
      sharedRequest.shareResourceId = share._id.toString();
      sharedRequest.shareTenantId = share.tenantId;
      sharedRequest.shareConversationId = share.conversationId;
      sharedRequest.shareOwnerId = share.user;
      next();
    });
  };
}
