import React from 'react';
import { Globe, Shield } from 'lucide-react';
import { ResourceType } from 'librechat-data-provider';
import { Switch, InfoHoverCard, ESide, Label } from '@librechat/client';
import type { AccessRoleIds } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import AccessRolesPicker from './AccessRolesPicker';
import { Collapse } from '~/components/ui';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

interface PublicSharingToggleProps {
  isPublic: boolean;
  publicRole?: AccessRoleIds;
  onPublicToggle: (isPublic: boolean) => void;
  onPublicRoleChange: (role: AccessRoleIds) => void;
  resourceType?: ResourceType;
  /** Names the audience as the org and states the current state under the label. */
  orgScope?: boolean;
  /** With `orgScope`, the off state names the people list above it as the audience. */
  withPeople?: boolean;
  className?: string;
}

const accessDescriptions: Partial<
  Record<
    ResourceType,
    | 'com_ui_agent'
    | 'com_ui_prompt'
    | 'com_ui_mcp_server'
    | 'com_ui_skill'
    | 'com_ui_library_artifact'
    | 'com_ui_shared_link'
    | 'com_ui_events_connection_resource'
  >
> = {
  [ResourceType.AGENT]: 'com_ui_agent',
  [ResourceType.PROMPTGROUP]: 'com_ui_prompt',
  [ResourceType.MCPSERVER]: 'com_ui_mcp_server',
  [ResourceType.REMOTE_AGENT]: 'com_ui_agent',
  [ResourceType.SKILL]: 'com_ui_skill',
  [ResourceType.ARTIFACT]: 'com_ui_library_artifact',
  [ResourceType.SHARED_LINK]: 'com_ui_shared_link',
  [ResourceType.EVENT_CONNECTION]: 'com_ui_events_connection_resource',
};

export default function PublicSharingToggle({
  isPublic,
  publicRole,
  onPublicToggle,
  onPublicRoleChange,
  resourceType = ResourceType.AGENT,
  orgScope = false,
  withPeople = false,
  className,
}: PublicSharingToggleProps) {
  const localize = useLocalize();

  const handleToggle = React.useCallback(
    (checked: boolean) => {
      onPublicToggle(checked);
    },
    [onPublicToggle],
  );

  let orgStateKey: TranslationKeys = 'com_ui_share_everyone_org_on';
  if (!isPublic) {
    orgStateKey = withPeople
      ? 'com_ui_share_everyone_org_off'
      : 'com_ui_share_everyone_org_off_private';
  }

  return (
    <div className={className}>
      {/* Main toggle section */}
      <div className="group relative rounded-lg">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div
              className={cn(
                'transition-colors duration-200',
                isPublic ? 'text-status-info' : 'text-text-secondary',
              )}
            >
              <Globe className="size-5" />
            </div>
            <div className="flex flex-col gap-0.5">
              <div className="flex items-center gap-2">
                <Label
                  htmlFor="share-everyone-toggle"
                  className="cursor-pointer text-sm font-medium"
                >
                  {localize(orgScope ? 'com_ui_share_everyone_org' : 'com_ui_share_everyone')}
                </Label>
                <InfoHoverCard
                  side={ESide.Top}
                  text={localize('com_ui_share_everyone_description_var', {
                    resource:
                      localize(accessDescriptions[resourceType] ?? 'com_ui_resource') ||
                      localize('com_ui_resource'),
                  })}
                />
              </div>
              {orgScope && (
                <span className="text-text-secondary text-xs">{localize(orgStateKey)}</span>
              )}
            </div>
          </div>
          <Switch
            id="share-everyone-toggle"
            checked={isPublic}
            onCheckedChange={handleToggle}
            aria-label={localize(orgScope ? 'com_ui_share_everyone_org' : 'com_ui_share_everyone')}
          />
        </div>
      </div>

      <Collapse open={isPublic} className="pt-4">
        <div className="flex items-center justify-between bg-transparent">
          <div className="flex items-center gap-3">
            <div className="text-status-info">
              <Shield className="size-5" />
            </div>
            <div className="flex flex-col gap-0.5">
              <Label htmlFor="permission-level" className="text-sm font-medium">
                {localize('com_ui_everyone_permission_level')}
              </Label>
            </div>
          </div>
          <div>
            <AccessRolesPicker
              id="permission-level"
              ariaLabel={localize('com_ui_everyone_permission_level')}
              resourceType={resourceType}
              selectedRoleId={publicRole}
              onRoleChange={onPublicRoleChange}
            />
          </div>
        </div>
      </Collapse>
    </div>
  );
}
