import { useContext } from 'react';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import useHasAccess from '~/hooks/Roles/useHasAccess';
import { useGetStartupConfig } from '~/data-provider';
import { AuthContext } from '~/hooks/AuthContext';

export const LIBRARY_PATH = '/workspace/artifacts';

/**
 * Whether this person has an artifact library. Nothing is allowed until both answers are there.
 * `publicLinks`: the server offers public links; the role decides whether this person makes one.
 */
export default function useLibraryAccess(): {
  loaded: boolean;
  canUse: boolean;
  publicLinks: boolean;
} {
  const auth = useContext(AuthContext);
  const { data: startup } = useGetStartupConfig();
  const mayUse = useHasAccess({
    permissionType: PermissionTypes.ARTIFACTS,
    permission: Permissions.USE,
  });
  const role = auth?.user?.role;
  const isRoleKnown = role != null && auth?.roles?.[role] != null;
  return {
    loaded: isRoleKnown && startup !== undefined,
    canUse: mayUse && startup?.exhibitsEnabled === true,
    publicLinks: startup?.exhibitsPublicLinks === true,
  };
}
