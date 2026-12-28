import { useMemo } from 'react';
import {
  ResourceType,
  PermissionBits,
  PermissionTypes,
  Permissions,
  SystemRoles,
} from 'librechat-data-provider';
import type { TSkill, TSkillSummary } from 'librechat-data-provider';
import useResourcePermissions from '~/hooks/useResourcePermissions';
import useHasAccess from '~/hooks/Roles/useHasAccess';
import { useAuthContext } from '~/hooks/AuthContext';

export interface SkillPermissions {
  /** Permission query is still resolving */
  isLoading: boolean;
  /** Caller is the original author */
  isOwner: boolean;
  /** Caller has the ADMIN system role */
  isAdmin: boolean;
  /** Caller can modify the skill body/description/name */
  canEdit: boolean;
  /** Caller can delete the skill entirely */
  canDelete: boolean;
  /** Caller can grant ACL access to other principals */
  canShare: boolean;
}

/**
 * Single source of truth for per-skill permission checks. Used by every
 * edit/delete/share/file-tree UI so the permission model stays consistent.
 *
 * Precedence: role SKILLS.CREATE is required to edit or delete a skill or its
 * files; within that, owner or admin has full control and otherwise ACL bits
 * from `useResourcePermissions` apply.
 */
export default function useSkillPermissions(
  skill: TSkill | TSkillSummary | undefined,
): SkillPermissions {
  const { user } = useAuthContext();
  const hasCreateAccess = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.CREATE,
  });
  const { hasPermission, isLoading } = useResourcePermissions(ResourceType.SKILL, skill?._id ?? '');

  return useMemo<SkillPermissions>(() => {
    const isOwner = skill != null && skill.author === user?.id;
    const isAdmin = user?.role === SystemRoles.ADMIN;
    const privileged = isOwner || isAdmin;

    return {
      isLoading,
      isOwner,
      isAdmin,
      canEdit: hasCreateAccess && (privileged || hasPermission(PermissionBits.EDIT)),
      canDelete: hasCreateAccess && (privileged || hasPermission(PermissionBits.DELETE)),
      canShare: privileged || hasPermission(PermissionBits.SHARE),
    };
  }, [skill, user?.id, user?.role, hasCreateAccess, hasPermission, isLoading]);
}
