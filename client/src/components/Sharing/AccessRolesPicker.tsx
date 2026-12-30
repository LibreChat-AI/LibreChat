import React, { useContext } from 'react';
import * as Ariakit from '@ariakit/react';
import { ChevronDown } from 'lucide-react';
import { AccessRoleIds, ResourceType } from 'librechat-data-provider';
import { useGetAccessRolesQuery } from 'librechat-data-provider/react-query';
import { DropdownPopup, Skeleton, disabledFillClasses } from '@librechat/client';
import type { AccessRole } from 'librechat-data-provider';
import type * as t from '~/common';
import { cn, getRoleLocalizationKeys, RESOURCE_CONFIGS } from '~/utils';
import { useGetStartupConfig } from '~/data-provider';
import { MenuContainerContext } from './container';
import { useLocalize } from '~/hooks';

const ROLE_IDS: readonly AccessRoleIds[] = Object.values(AccessRoleIds);
const rankOf = ({ accessRoleId }: AccessRole): number => {
  const rank = ROLE_IDS.indexOf(accessRoleId);
  return rank === -1 ? ROLE_IDS.length : rank;
};
/** Who may do more comes later. The server lists a role that is new to a deployment last. */
const byRank = (a: AccessRole, b: AccessRole): number => rankOf(a) - rankOf(b);

interface AccessRolesPickerProps {
  id?: string;
  ariaLabel?: string;
  resourceType?: ResourceType;
  selectedRoleId?: AccessRoleIds;
  onRoleChange: (roleId: AccessRoleIds) => void;
  disabled?: boolean;
  className?: string;
}

export default function AccessRolesPicker({
  id,
  ariaLabel,
  resourceType = ResourceType.AGENT,
  selectedRoleId = AccessRoleIds.AGENT_VIEWER,
  onRoleChange,
  disabled = false,
  className = '',
}: AccessRolesPickerProps) {
  const localize = useLocalize();
  const menuContainer = useContext(MenuContainerContext);
  const menuId = React.useId();
  const [isOpen, setIsOpen] = React.useState(false);
  const { data: config } = useGetStartupConfig();
  const { data: accessRoles, isLoading: rolesLoading } = useGetAccessRolesQuery(resourceType);

  /** Helper function to get localized role name and description */
  const getLocalizedRoleInfo = (roleId: AccessRoleIds) => {
    const keys = getRoleLocalizationKeys(roleId);
    return {
      name: localize(keys.name),
      description: localize(keys.description),
    };
  };

  const ownerRoleId = RESOURCE_CONFIGS[resourceType]?.defaultOwnerRoleId;
  const isOffered = ({ accessRoleId }: AccessRole): boolean => {
    if (accessRoleId === AccessRoleIds.ARTIFACT_COMMENTER) {
      /** Where notes cannot be kept it would be the same as a viewer. */
      return config?.exhibitsNotes === true || accessRoleId === selectedRoleId;
    }
    /** A project has one owner, who is never made by sharing it. */
    const hasFixedOwner =
      resourceType === ResourceType.SHARED_LINK || resourceType === ResourceType.PROJECT;
    return !hasFixedOwner || accessRoleId !== ownerRoleId;
  };
  const filteredRoles = (accessRoles ?? []).filter(isOffered).sort(byRank);

  const selectedRole = accessRoles?.find((role) => role.accessRoleId === selectedRoleId);
  const selectedRoleInfo = selectedRole ? getLocalizedRoleInfo(selectedRole.accessRoleId) : null;

  if (rolesLoading || !accessRoles) {
    return <Skeleton className="h-10 w-24 rounded-lg" />;
  }

  /* With one role to give there is nothing to choose: it is said, not offered as a menu. */
  if (filteredRoles.length === 1 && filteredRoles[0].accessRoleId === selectedRoleId) {
    return (
      <span
        id={id}
        className={cn('text-text-secondary px-3 py-2 text-sm whitespace-nowrap', className)}
      >
        {selectedRoleInfo?.name}
      </span>
    );
  }

  const dropdownItems: t.MenuItemProps[] = filteredRoles.map((role: AccessRole) => {
    const localizedInfo = getLocalizedRoleInfo(role.accessRoleId);
    return {
      id: role.accessRoleId,
      label: localizedInfo.name,
      onClick: () => {
        onRoleChange(role.accessRoleId);
        setIsOpen(false);
      },
      render: (props) => (
        <button {...props}>
          <div className="flex flex-col items-start gap-0.5 text-start">
            <span className="text-text-primary font-medium">{localizedInfo.name}</span>
            <span className="text-text-secondary text-xs">{localizedInfo.description}</span>
          </div>
        </button>
      ),
    };
  });

  return (
    <div className={className}>
      <DropdownPopup
        menuId={`access-roles-menu-${menuId}`}
        isOpen={isOpen}
        setIsOpen={setIsOpen}
        trigger={
          <Ariakit.MenuButton
            id={id}
            disabled={disabled}
            aria-label={
              ariaLabel || selectedRoleInfo?.description || localize('com_ui_role_select')
            }
            className={cn(
              'border-border-control hover:bg-surface-hover popup-open:bg-surface-hover flex h-10 items-center justify-between gap-2 rounded-lg border bg-transparent px-3 text-sm transition-colors sm:min-w-[7.75rem]',
              'disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent',
              disabledFillClasses,
            )}
          >
            <span className="whitespace-nowrap">
              {selectedRoleInfo?.name || localize('com_ui_select')}
            </span>
            <ChevronDown className="text-text-secondary h-4 w-4" aria-hidden="true" />
          </Ariakit.MenuButton>
        }
        items={dropdownItems}
        className="w-[min(17.5rem,90vw)]"
        portal={menuContainer != null}
        portalElement={menuContainer}
      />
    </div>
  );
}
