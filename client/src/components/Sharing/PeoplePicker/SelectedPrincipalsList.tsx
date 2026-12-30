import React from 'react';
import { X, ExternalLink } from 'lucide-react';
import { ResourceType, PrincipalType } from 'librechat-data-provider';
import { Label, Button, Checkbox, InfoHoverCard, TooltipAnchor } from '@librechat/client';
import type { TPrincipal, AccessRoleIds } from 'librechat-data-provider';
import type { RoleAction } from '~/components/Sharing/AccessRolesPicker';
import AccessRolesPicker from '~/components/Sharing/AccessRolesPicker';
import PrincipalAvatar from '~/components/Sharing/PrincipalAvatar';
import { RESOURCE_CONFIGS } from '~/utils/resources';
import { principalKey } from '../shareChanges';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

interface SelectedPrincipalsListProps {
  principles: TPrincipal[];
  onRemoveHandler: (principalKey: string) => void;
  onRoleChange?: (principalKey: string, newRoleId: AccessRoleIds) => void;
  onInsightsAccessChange?: (principalKey: string, enabled: boolean) => void;
  showInsightsAccess?: boolean;
  /** Whether the user can still grant this principal type; saved grants of a type they cannot keep their role locked. */
  canGrant?: (type: PrincipalType) => boolean;
  resourceType?: ResourceType;
  className?: string;
  /** What a member's role menu offers below the roles. */
  roleAction?: (principal: TPrincipal) => RoleAction | undefined;
}

function RolePicker({ locked, picker }: { locked: boolean; picker: React.ReactNode }) {
  const localize = useLocalize();
  if (!locked) {
    return picker;
  }
  return (
    <TooltipAnchor
      description={localize('com_ui_share_scope_locked')}
      side="top"
      render={<span tabIndex={0}>{picker}</span>}
    />
  );
}

export default function SelectedPrincipalsList({
  principles,
  onRemoveHandler,
  className,
  onRoleChange,
  onInsightsAccessChange,
  showInsightsAccess = false,
  canGrant,
  roleAction,
  resourceType = ResourceType.AGENT,
}: SelectedPrincipalsListProps) {
  const localize = useLocalize();

  /** A name shared by two rows keeps the email under it, so the two can be told apart. */
  const names = new Map<string, number>();
  for (const principal of principles) {
    const name = principal.name?.trim();
    if (name) {
      names.set(name, (names.get(name) ?? 0) + 1);
    }
  }

  return (
    <ul className={cn('space-y-2 max-sm:space-y-3', className)}>
      {principles.map((share) => {
        const name = share.name?.trim();
        const email = share.email?.trim() || undefined;
        const displayName = name || email || localize('com_ui_unknown');
        const subtitle = name && email && (names.get(name) ?? 0) > 1 ? email : undefined;
        const entra = share.source === 'entra';
        const ownerRoleId = RESOURCE_CONFIGS[resourceType]?.defaultOwnerRoleId;
        const isOwner = share.accessRoleId === ownerRoleId;
        const isSharedLink = resourceType === ResourceType.SHARED_LINK;
        const lockOwner = isSharedLink && isOwner;
        const shareKey = principalKey(share);
        const locked = canGrant?.(share.type) === false;
        const action = roleAction?.(share);
        const automaticInsights = share.isAdmin === true;
        const insightsId = `${shareKey}-insights`;
        return (
          <li
            key={`${shareKey}-principalList`}
            className="flex flex-wrap items-center gap-x-3 gap-y-2"
          >
            <PrincipalAvatar principal={share} size="md" />
            <div className="flex min-w-[5.5rem] flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:gap-4">
              <div className="min-w-0 flex-1">
                <TooltipAnchor
                  description={email ?? displayName}
                  side="top"
                  focusable={false}
                  render={
                    <div
                      dir={!name && email ? 'ltr' : 'auto'}
                      className="text-text-primary cursor-default truncate text-sm ltr:text-left rtl:text-right"
                    >
                      {displayName}
                    </div>
                  }
                />
                {(subtitle || entra) && (
                  <div className="text-text-secondary flex min-w-0 items-center gap-1.5 text-xs">
                    {subtitle && (
                      <span dir="ltr" className="min-w-0 truncate ltr:text-left rtl:text-right">
                        {subtitle}
                      </span>
                    )}
                    {entra && (
                      <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
                        <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                        <span>{localize('com_ui_azure_ad')}</span>
                      </span>
                    )}
                  </div>
                )}
              </div>
              {showInsightsAccess && onInsightsAccessChange && (
                <div className="flex shrink-0 items-center gap-2">
                  <Checkbox
                    id={insightsId}
                    checked={automaticInsights || share.viewInsights === true}
                    disabled={automaticInsights}
                    onCheckedChange={(checked) =>
                      onInsightsAccessChange(shareKey, checked === true)
                    }
                    aria-label={localize('com_ui_view_agent_insights')}
                  />
                  <Label
                    htmlFor={insightsId}
                    variant="option"
                    className="min-w-0 cursor-pointer truncate"
                  >
                    {localize('com_ui_insights')}
                  </Label>
                  {automaticInsights && (
                    <InfoHoverCard
                      className="any-pointer-coarse:me-1.5"
                      text={localize('com_ui_view_agent_insights_admin_description')}
                    />
                  )}
                </div>
              )}
            </div>
            {/* Wraps under the name on a narrow screen rather than squeezing it. */}
            <div className="ms-auto flex shrink-0 items-center gap-3">
              {lockOwner ? (
                <span className="text-text-secondary px-3 py-2 text-sm whitespace-nowrap">
                  {localize('com_ui_role_owner')}
                </span>
              ) : (
                <>
                  {!!share.accessRoleId && !!onRoleChange && (
                    <RolePicker
                      locked={locked && !action}
                      picker={
                        <AccessRolesPicker
                          resourceType={resourceType}
                          selectedRoleId={share.accessRoleId}
                          disabled={locked}
                          action={action}
                          onRoleChange={(newRole) => {
                            onRoleChange?.(shareKey, newRole);
                          }}
                          className="shrink-0"
                        />
                      }
                    />
                  )}
                  <Button
                    variant="ghost"
                    size="icon-button-sm"
                    onClick={() => onRemoveHandler(shareKey)}
                    className="shrink-0"
                    aria-label={localize('com_ui_remove_user', {
                      0: email && email !== displayName ? `${displayName} (${email})` : displayName,
                    })}
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </Button>
                </>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
