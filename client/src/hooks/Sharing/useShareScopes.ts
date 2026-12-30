import { useMemo } from 'react';
import {
  ShareScope,
  ResourceType,
  Permissions,
  PrincipalType,
  PermissionTypes,
  getShareScopes,
  isShareScopeType,
} from 'librechat-data-provider';
import { useAuthContext, useHasAccess } from '~/hooks';

type Grantable = PrincipalType.USER | PrincipalType.GROUP | PrincipalType.ROLE;

const permissionTypes: Partial<Record<ResourceType, PermissionTypes>> = {
  [ResourceType.AGENT]: PermissionTypes.AGENTS,
  [ResourceType.PROMPTGROUP]: PermissionTypes.PROMPTS,
  [ResourceType.MCPSERVER]: PermissionTypes.MCP_SERVERS,
  [ResourceType.REMOTE_AGENT]: PermissionTypes.REMOTE_AGENTS,
  [ResourceType.SKILL]: PermissionTypes.SKILLS,
  [ResourceType.ARTIFACT]: PermissionTypes.ARTIFACTS,
  [ResourceType.PROJECT]: PermissionTypes.PROJECTS,
  [ResourceType.PLUGIN]: PermissionTypes.PLUGINS,
  [ResourceType.SHARED_LINK]: PermissionTypes.SHARED_LINKS,
};

/**
 * What the signed-in user can actually grant on one resource type: a principal type is
 * grantable when its sharing scope is on and the directory lookup that finds it is allowed.
 * Resources outside the scope model (shared links, event connections) keep the lookup-only
 * gating they had, and share with everyone through `SHARE_PUBLIC` or the caller's say.
 */
export default function useShareScopes(resourceType: ResourceType) {
  const { user, roles } = useAuthContext();
  const permissionType = permissionTypes[resourceType];
  const scoped = permissionType != null && isShareScopeType(permissionType);
  const canViewUsers = useHasAccess({
    permissionType: PermissionTypes.PEOPLE_PICKER,
    permission: Permissions.VIEW_USERS,
  });
  const canViewGroups = useHasAccess({
    permissionType: PermissionTypes.PEOPLE_PICKER,
    permission: Permissions.VIEW_GROUPS,
  });
  const canViewRoles = useHasAccess({
    permissionType: PermissionTypes.PEOPLE_PICKER,
    permission: Permissions.VIEW_ROLES,
  });
  const flags = permissionType
    ? roles?.[user?.role ?? '']?.permissions?.[permissionType]
    : undefined;

  return useMemo(() => {
    const scopes = scoped
      ? getShareScopes(flags)
      : {
          [ShareScope.PEOPLE]: true,
          [ShareScope.GROUPS]: true,
          [ShareScope.EVERYONE]: flags?.[Permissions.SHARE_PUBLIC] === true,
        };
    const types: Grantable[] = [];
    if (scopes[ShareScope.PEOPLE] && canViewUsers) {
      types.push(PrincipalType.USER);
    }
    if (scopes[ShareScope.GROUPS] && canViewGroups) {
      types.push(PrincipalType.GROUP);
    }
    if (scopes[ShareScope.GROUPS] && canViewRoles) {
      types.push(PrincipalType.ROLE);
    }
    return {
      /** The resource has per-scope role permissions, so a missing scope is worth explaining. */
      scoped,
      types,
      everyone: scopes[ShareScope.EVERYONE],
      /** Search filter for the grantable types; `null` means no filtering (all three). */
      filter: types.length === 3 ? null : types,
      canGrant: (type: PrincipalType) => (types as PrincipalType[]).includes(type),
      /** The role can share this resource some way, so the share action is worth offering. */
      canShare: types.length > 0 || scopes[ShareScope.EVERYONE],
    };
  }, [scoped, flags, canViewUsers, canViewGroups, canViewRoles]);
}
