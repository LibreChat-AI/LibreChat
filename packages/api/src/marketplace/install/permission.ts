import { Permissions, LISTING_KIND_PERMISSION } from 'librechat-data-provider';
import type { IRole, IUser } from '@librechat/data-schemas';
import type { Request } from 'express';
import type { InstallServiceDeps } from './service';
import { checkAccess } from '~/middleware/access';

/** Whether the user's role holds the kind's `USE` and `CREATE`, for requests and the repair sweep alike. */
export function createInstallPermission(
  getRoleByName: (roleName: string, fieldsToSelect?: string | string[]) => Promise<IRole | null>,
): InstallServiceDeps['canInstall'] {
  return (req, kind) =>
    checkAccess({
      req: req as unknown as Request,
      user: req.user as IUser,
      permissionType: LISTING_KIND_PERMISSION[kind as keyof typeof LISTING_KIND_PERMISSION],
      permissions: [Permissions.USE, Permissions.CREATE],
      getRoleByName,
    });
}
