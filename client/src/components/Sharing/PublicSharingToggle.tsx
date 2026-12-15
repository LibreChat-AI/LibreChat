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
  /** Names the audience as the org. */
  orgScope?: boolean;
  className?: string;
}

/** One row: the audience, the access it gets while shared, and the switch. */
export default function PublicSharingToggle({
  isPublic,
  publicRole,
  onPublicToggle,
  onPublicRoleChange,
  resourceType = ResourceType.AGENT,
  orgScope = false,
  className,
}: PublicSharingToggleProps) {
  const localize = useLocalize();
  const label = localize(orgScope ? 'com_ui_share_everyone_in_org' : 'com_ui_share_everyone');

  return (
    <div className={className}>
      <div className="flex min-h-10 items-center justify-between gap-3 px-2">
        <Label htmlFor="share-everyone-toggle" variant="row" className="cursor-pointer">
          {label}
        </Label>
        <div className="flex shrink-0 items-center gap-3">
          {isPublic && (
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
