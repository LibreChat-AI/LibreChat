import React from 'react';
import { Switch, Label } from '@librechat/client';
import { ResourceType } from 'librechat-data-provider';
import type { AccessRoleIds } from 'librechat-data-provider';
import AccessRolesPicker from './AccessRolesPicker';
import { useLocalize } from '~/hooks';

interface PublicSharingToggleProps {
  isPublic: boolean;
  publicRole?: AccessRoleIds;
  onPublicToggle: (isPublic: boolean) => void;
  onPublicRoleChange: (role: AccessRoleIds) => void;
  resourceType?: ResourceType;
  className?: string;
}

/** One row: the audience, the access it gets while shared, and the switch. */
export default function PublicSharingToggle({
  isPublic,
  publicRole,
  onPublicToggle,
  onPublicRoleChange,
  resourceType = ResourceType.AGENT,
  className,
}: PublicSharingToggleProps) {
  const localize = useLocalize();
  const label = localize('com_ui_share_all_users');

  return (
    <div className={className}>
      <div className="flex min-h-10 items-center justify-between gap-3 px-2">
        <Label htmlFor="share-everyone-toggle" variant="row" className="cursor-pointer">
          {label}
        </Label>
        <div className="flex shrink-0 items-center gap-3">
          {/* Everyone can only view a project: editors write instructions for all its chats. */}
          {isPublic && resourceType !== ResourceType.PROJECT && (
            <AccessRolesPicker
              id="permission-level"
              ariaLabel={localize('com_ui_everyone_permission_level')}
              resourceType={resourceType}
              selectedRoleId={publicRole}
              onRoleChange={onPublicRoleChange}
            />
          )}
          <Switch
            id="share-everyone-toggle"
            checked={isPublic}
            onCheckedChange={onPublicToggle}
            aria-label={label}
          />
        </div>
      </div>
    </div>
  );
}
