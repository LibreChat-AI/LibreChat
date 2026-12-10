import { useMemo, useState, useCallback } from 'react';
import {
  SystemRoles,
  roleDefaults,
  PermissionTypes,
  isSystemRoleName,
} from 'librechat-data-provider';
import type { TRole } from 'librechat-data-provider';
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

  const resolvePermissions = useCallback(
    (role: string, customData: TRole | null, type: PermissionTypes = permissionType) => {
      const isCustom = !isSystemRoleName(role);
      if (isCustom && customData?.permissions?.[type]) {
        return customData.permissions[type];
      }
      if (!isCustom && roles?.[role]?.permissions?.[type]) {
        return roles[role]?.permissions[type];
      }
      const defaults = !isCustom
        ? roleDefaults[role as SystemRoles]
        : roleDefaults[SystemRoles.USER];
      return defaults.permissions[type];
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
