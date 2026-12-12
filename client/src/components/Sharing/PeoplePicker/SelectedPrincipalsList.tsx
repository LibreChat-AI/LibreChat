import React from 'react';
import { Users, X, ExternalLink } from 'lucide-react';
import { ResourceType, PrincipalType } from 'librechat-data-provider';
import { Button, Checkbox, InfoHoverCard, TooltipAnchor } from '@librechat/client';
import type { TPrincipal, AccessRoleIds } from 'librechat-data-provider';
import AccessRolesPicker from '~/components/Sharing/AccessRolesPicker';
import PrincipalAvatar from '~/components/Sharing/PrincipalAvatar';
import { RESOURCE_CONFIGS } from '~/utils/resources';
import { principalKey } from '../shareChanges';
import { useLocalize } from '~/hooks';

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
  className = '',
  onRoleChange,
  onInsightsAccessChange,
  showInsightsAccess = false,
  canGrant,
  resourceType = ResourceType.AGENT,
}: SelectedPrincipalsListProps) {
  const localize = useLocalize();

  const getPrincipalDisplayInfo = (principal: TPrincipal) => {
    const displayName = principal.name?.trim() || localize('com_ui_unknown');
    const email = principal.email?.trim() || undefined;
    const subtitle =
      email ||
      (principal.type === PrincipalType.GROUP && principal.memberCount != null
        ? localize('com_ui_group_member_count', { 0: principal.memberCount })
        : `${principal.type} (${principal.source || 'local'})`);

    return { displayName, subtitle, hasEmail: email !== undefined };
  };

  if (principles.length === 0) {
    return (
      <div className={`space-y-3 ${className}`}>
        <div className="border-border-light text-text-secondary rounded-lg border border-dashed py-8 text-center">
          <Users className="mx-auto mb-2 h-8 w-8 opacity-50" aria-hidden="true" />
          <p className="mt-1 text-xs">{localize('com_ui_search_above_to_add_all')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className={`space-y-3 ${className}`}>
      <div className="space-y-2">
        {principles.map((share) => {
          const { displayName, subtitle, hasEmail } = getPrincipalDisplayInfo(share);
          const ownerRoleId = RESOURCE_CONFIGS[resourceType]?.defaultOwnerRoleId;
          const isOwner = share.accessRoleId === ownerRoleId;
          const hasFixedOwner =
            resourceType === ResourceType.SHARED_LINK || resourceType === ResourceType.CHAT_PROJECT;
          const lockOwner = hasFixedOwner && isOwner;
          const shareKey = principalKey(share);
          const locked = canGrant?.(share.type) === false;
          const hasAutomaticInsightsAccess = share.isAdmin === true;
          const insightsDescription = localize(
            hasAutomaticInsightsAccess
              ? 'com_ui_view_agent_insights_admin_description'
              : 'com_ui_view_agent_insights_description',
          );
          return (
            <div
              key={`${shareKey}-principalList`}
              className="border-border-light flex flex-col gap-3 rounded-xl border bg-transparent p-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <PrincipalAvatar principal={share} size="md" />

                <div className="min-w-0 flex-1">
                  <TooltipAnchor
                    description={displayName}
                    side="top"
                    focusable={false}
                    render={
                      <div
                        dir="auto"
                        className="cursor-default truncate text-sm font-medium ltr:text-left rtl:text-right"
                      >
                        {displayName}
                      </div>
                    }
                  />
                  <div className="text-text-secondary flex min-w-0 items-center gap-1.5 text-xs">
                    <TooltipAnchor
                      description={subtitle}
                      side="top"
                      focusable={false}
                      render={
                        <span
                          dir={hasEmail ? 'ltr' : 'auto'}
                          className="min-w-0 cursor-default truncate ltr:text-left rtl:text-right"
                        >
                          {subtitle}
                        </span>
                      }
                    />
                    {share.source === 'entra' && (
                      <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
                        <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                        <span>{localize('com_ui_azure_ad')}</span>
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex w-full shrink-0 flex-wrap items-center justify-end gap-2 sm:w-auto sm:flex-nowrap">
                {showInsightsAccess && onInsightsAccessChange && (
                  <div className="me-auto flex min-w-0 items-center gap-2 sm:me-1">
                    <Checkbox
                      checked={hasAutomaticInsightsAccess || share.viewInsights === true}
                      disabled={hasAutomaticInsightsAccess}
                      onCheckedChange={(checked) =>
                        onInsightsAccessChange(shareKey, checked === true)
                      }
                      aria-label={localize('com_ui_view_agent_insights')}
                    />
                    <span className="text-text-secondary text-sm sm:whitespace-nowrap">
                      {localize('com_ui_view_agent_insights')}
                    </span>
                    <InfoHoverCard text={insightsDescription} />
                  </div>
                )}
                <div className="flex shrink-0 items-center gap-2">
                  {lockOwner ? (
                    <span className="text-text-secondary px-3 py-2 text-sm font-medium whitespace-nowrap">
                      {localize('com_ui_role_owner')}
                    </span>
                  ) : (
                    !!share.accessRoleId &&
                    !!onRoleChange && (
                      <RolePicker
                        locked={locked}
                        picker={
                          <AccessRolesPicker
                            resourceType={resourceType}
                            selectedRoleId={share.accessRoleId}
                            disabled={locked}
                            onRoleChange={(newRole) => {
                              onRoleChange?.(shareKey, newRole);
                            }}
                            className="shrink-0"
                          />
                        }
                      />
                    )
                  )}
                  {!lockOwner && (
                    <Button
                      variant="outline"
                      size="icon-button-sm"
                      onClick={() => onRemoveHandler(shareKey)}
                      className="shrink-0"
                      aria-label={localize('com_ui_remove_user', {
                        0: hasEmail ? `${displayName} (${subtitle})` : displayName,
                      })}
                    >
                      <X className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
