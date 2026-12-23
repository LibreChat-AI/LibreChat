import { useMemo, useState, useCallback } from 'react';
import {
  SystemRoles,
  roleDefaults,
  PermissionTypes,
  isSystemRoleName,
} from 'librechat-data-provider';
import type { Permissions, TRole } from 'librechat-data-provider';
import { useGetRole, useListRoles } from '~/data-provider';
import { useAuthContext } from './AuthContext';

export function useRoleSelector(permissionType: PermissionTypes) {
  const { user, roles } = useAuthContext();
  const [selectedRole, setSelectedRole] = useState<string>(SystemRoles.USER);

  const { data: roleList } = useListRoles({
    enabled: user?.role === SystemRoles.ADMIN,
  });

  const isSelectedCustomRole = !isSystemRoleName(selectedRole);

  const {
    data: customRoleData = null,
    isLoading: isCustomRoleLoading,
    isError: isCustomRoleError,
  } = useGetRole(isSelectedCustomRole ? selectedRole : '_', { enabled: isSelectedCustomRole });

  /**
   * The flags the server applies: a role only holds what is stored on it, so a type with nothing
   * stored has no flags. The defaults stand in for a built-in role only until it has loaded.
   */
  const resolvePermissions = useCallback(
    (
      role: string,
      customData: TRole | null,
      type: PermissionTypes = permissionType,
    ): Partial<Record<Permissions, boolean>> => {
      if (!isSystemRoleName(role)) {
        return customData?.permissions?.[type] ?? {};
      }
      const stored = roles?.[role] ?? roleDefaults[role as SystemRoles];
      return stored.permissions?.[type] ?? {};
    },
    [roles, permissionType],
  );

  const defaultValues = useMemo(
    () => resolvePermissions(selectedRole, customRoleData),
    [resolvePermissions, selectedRole, customRoleData],
  );

  /** The lookups sharing depends on, which live on the people picker rather than the resource */
  const pickerPermissions = useMemo(
    () => resolvePermissions(selectedRole, customRoleData, PermissionTypes.PEOPLE_PICKER),
    [resolvePermissions, selectedRole, customRoleData],
  );

  const availableRoleNames = useMemo(() => {
    const names = roleList?.roles?.map((r) => r.name);
    return names?.length ? names : [SystemRoles.USER, SystemRoles.ADMIN];
  }, [roleList]);

  const roleDropdownItems = useMemo(
    () => availableRoleNames.map((role) => ({ label: role, onClick: () => setSelectedRole(role) })),
    [availableRoleNames],
  );

  return {
    selectedRole,
    setSelectedRole,
    isSelectedCustomRole,
    isCustomRoleLoading,
    isCustomRoleError,
    defaultValues,
    pickerPermissions,
    roleDropdownItems,
  };
}
