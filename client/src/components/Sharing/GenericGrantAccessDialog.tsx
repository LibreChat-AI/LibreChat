import React, { useState, useEffect } from 'react';
import { Link, CopyCheck } from 'lucide';
import { Share2Icon, Users, UserCheck, AlertCircle } from 'lucide-react';
import { AccessRoleIds, PrincipalType, ResourceType, SystemRoles } from 'librechat-data-provider';
import {
  Alert,
  Label,
  Button,
  Spinner,
  Skeleton,
  OGDialog,
  MorphIcon,
  OGDialogHeader,
  OGDialogFooter,
  OGDialogTitle,
  OGDialogDescription,
  OGDialogContent,
  OGDialogTrigger,
  TooltipAnchor,
  InfoHoverCard,
  useToastContext,
} from '@librechat/client';
import type { TPrincipal } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import {
  useResourcePermissionState,
  useCopyToClipboard,
  useAuthContext,
  useShareScopes,
  useLocalize,
} from '~/hooks';
import { computeShareChanges, dedupeNewShares, principalKey } from './shareChanges';
import UnifiedPeopleSearch from './PeoplePicker/UnifiedPeopleSearch';
import PublicSharingToggle from './PublicSharingToggle';
import { SelectedPrincipalsList } from './PeoplePicker';
import { MenuContainerContext } from './container';
import { permissionErrorKey } from './errors';
import { cn } from '~/utils';

const adminNames: Partial<Record<ResourceType, TranslationKeys>> = {
  [ResourceType.AGENT]: 'com_ui_share_admin_agents',
  [ResourceType.REMOTE_AGENT]: 'com_ui_share_admin_agents',
  [ResourceType.PROMPTGROUP]: 'com_ui_share_admin_prompts',
  [ResourceType.MCPSERVER]: 'com_ui_share_admin_mcp',
  [ResourceType.SKILL]: 'com_ui_share_admin_skills',
};

export default function GenericGrantAccessDialog({
  resourceName,
  resourceDbId,
  resourceId,
  resourceType,
  scopeType,
  onGrantAccess,
  disabled = false,
  buttonClassName,
  compact = false,
  canSharePublic: sharePublic,
  children,
  open,
  onOpenChange,
  triggerRef,
}: {
  resourceDbId?: string | null;
  resourceId?: string | null;
  resourceName?: string;
  resourceType: ResourceType;
  /** The resource type whose sharing scopes apply, when they differ from `resourceType` (a listing follows its kind). */
  scopeType?: ResourceType;
  onGrantAccess?: (shares: TPrincipal[], isPublic: boolean, publicRole?: AccessRoleIds) => void;
  disabled?: boolean;
  buttonClassName?: string;
  /** Draws the trigger as one of a bar's quiet icon actions, keeping its count. */
  compact?: boolean;
  /**
   * Lets the caller share with everyone where no role permission says so: a resource whose
   * sharing is held by a system capability (an event connection, by `manage:events`).
   */
  canSharePublic?: boolean;
  children?: React.ReactNode;
  /** Opens the dialog from elsewhere, such as a menu item, instead of its own trigger. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Where focus returns when a controlled dialog closes. */
  triggerRef?: React.RefObject<HTMLElement | null>;
}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { showToast } = useToastContext();
  const [isCopying, setIsCopying] = useState(false);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const controlled = open !== undefined;
  const isModalOpen = controlled ? open : uncontrolledOpen;
  const [menuContainer, setMenuContainer] = useState<HTMLElement | null>(null);
  const peopleSectionId = React.useId();
  const ownerErrorId = React.useId();
  const scopes = useShareScopes(scopeType ?? resourceType);
  const canSharePublic = scopes.everyone || sharePublic === true;
  const canEditAgentInsights =
    resourceType === ResourceType.AGENT && user?.role === SystemRoles.ADMIN;
  /** Agent admins keep every principal type whatever their role's sharing scopes say. */
  const canGrant = canEditAgentInsights ? undefined : scopes.canGrant;
  const typeFilter = canEditAgentInsights ? null : scopes.filter;
  const canManagePrincipals = canEditAgentInsights || scopes.types.length > 0;
  /** Sharing with specific people is off but sharing with everyone is on: say so instead of a dead picker. */
  const peopleUnavailable = scopes.scoped && !canManagePrincipals;
  const peopleOff = scopes.scoped && !canEditAgentInsights && !scopes.canGrant(PrincipalType.USER);
  const groupsOff =
    scopes.scoped &&
    !canEditAgentInsights &&
    !scopes.canGrant(PrincipalType.GROUP) &&
    !scopes.canGrant(PrincipalType.ROLE);
  const adminName = localize(adminNames[resourceType] ?? 'com_ui_share_admin_agents');

  /** Nothing grantable at all keeps the dialog closed, as before: it would have nothing to do. */
  const canUseShareDialog = canManagePrincipals || canSharePublic;

  const {
    config,
    permissionsData,
    isLoadingPermissions,
    isFetchingPermissions,
    permissionsError,
    refetchPermissions,
    updatePermissionsMutation,
    currentShares,
    currentIsPublic,
    currentPublicRole,
    isPublic,
    setIsPublic,
    publicRole,
    setPublicRole,
  } = useResourcePermissionState(resourceType, resourceDbId, isModalOpen);

  /** State for unified list of all shares (existing + newly added) */
  const [allShares, setAllShares] = useState<TPrincipal[]>([]);
  const [hasChanges, setHasChanges] = useState(false);
  const [defaultPermissionId, setDefaultPermissionId] = useState<AccessRoleIds | undefined>(
    config?.defaultViewerRoleId,
  );

  // Sync all shares with current shares when modal opens, marking existing vs new
  useEffect(() => {
    if (permissionsData && isModalOpen) {
      const shares = permissionsData.principals || [];
      setAllShares(shares.map((share) => ({ ...share, isExisting: true })));
      setHasChanges(false);
    }
  }, [permissionsData, isModalOpen]);

  const resourceUrl = config?.getResourceUrl ? config?.getResourceUrl(resourceId || '') : '';
  const copyResourceUrl = useCopyToClipboard({ text: resourceUrl });

  if (!resourceDbId) {
    return null;
  }

  // Don't render if user has no useful sharing permissions
  if (!canUseShareDialog) {
    return null;
  }

  if (!config) {
    console.error(`Unsupported resource type: ${resourceType}`);
    return null;
  }

  // Handler for adding users from search (immediate add to unified list)
  const handleAddFromSearch = (newShares: TPrincipal[]) => {
    const sharesToAdd = dedupeNewShares(allShares, newShares);
    if (!sharesToAdd.length) {
      return;
    }

    const sharesWithDefaults = sharesToAdd.map((share) => ({
      ...share,
      accessRoleId: defaultPermissionId || config?.defaultViewerRoleId,
      ...(canEditAgentInsights ? { viewInsights: false } : {}),
      isExisting: false, // Mark as newly added
    }));

    setAllShares((prev) => [...prev, ...sharesWithDefaults]);
    setHasChanges(true);
  };

  // Handler for removing individual shares
  const handleRemoveShare = (shareKey: string) => {
    setAllShares(allShares.filter((share) => principalKey(share) !== shareKey));
    setHasChanges(true);
  };

  // Handler for changing individual share permissions
  const handleRoleChange = (shareKey: string, newRole: string) => {
    setAllShares(
      allShares.map((share) =>
        principalKey(share) === shareKey
          ? { ...share, accessRoleId: newRole as AccessRoleIds }
          : share,
      ),
    );
    setHasChanges(true);
  };

  const handleInsightsChange = (shareKey: string, viewInsights: boolean) => {
    setAllShares(
      allShares.map((share) =>
        principalKey(share) === shareKey ? { ...share, viewInsights } : share,
      ),
    );
    setHasChanges(true);
  };

  // Handler for public access toggle
  const handlePublicToggle = (isPublicValue: boolean) => {
    setIsPublic(isPublicValue);
    setHasChanges(true);
    if (!isPublicValue) {
      setPublicRole(config?.defaultViewerRoleId);
    }
  };

  // Handler for public role change
  const handlePublicRoleChange = (role: string) => {
    setPublicRole(role as AccessRoleIds);
    setHasChanges(true);
  };

  // Save all changes (unified save handler)
  const handleSave = async () => {
    if (!allShares.length && !isPublic && !hasChanges) {
      return;
    }

    try {
      // Diff persisted shares against the working list. Keyed by stable `id`
      // (falling back to idOnTheSource) so the same principal is never simultaneously
      // granted and revoked — see computeShareChanges.
      const { updated, removed } = computeShareChanges(currentShares, allShares);

      const publicChanged = isPublic !== currentIsPublic;
      const publicRoleChanged = isPublic && publicRole !== currentPublicRole;
      const sendPublicUpdate = publicChanged || publicRoleChanged;

      await updatePermissionsMutation.mutateAsync({
        resourceType,
        resourceId: resourceDbId,
        data: {
          updated,
          removed,
          ...(sendPublicUpdate ? { public: isPublic } : {}),
          ...(sendPublicUpdate && isPublic ? { publicAccessRoleId: publicRole } : {}),
        },
      });

      if (onGrantAccess) {
        onGrantAccess(allShares, isPublic, publicRole);
      }

      showToast({
        message: localize('com_ui_permissions_updated_success'),
        status: 'success',
      });

      setHasChanges(false);
    } catch (error) {
      console.error('Error updating permissions:', error);
      showToast({
        message: localize(permissionErrorKey(error)),
        status: 'error',
      });
    }
  };

  const resetDraft = () => {
    const shares = permissionsData?.principals || [];
    setAllShares(shares.map((share) => ({ ...share, isExisting: true })));
    setDefaultPermissionId(config?.defaultViewerRoleId);
    setIsPublic(currentIsPublic);
    setPublicRole(currentPublicRole || config?.defaultViewerRoleId || '');
    setHasChanges(false);
  };

  const handleModalOpenChange = (next: boolean) => {
    if (!next) {
      resetDraft();
    }
    if (controlled) {
      onOpenChange?.(next);
      return;
    }
    setUncontrolledOpen(next);
  };

  // Validation and calculated values
  const totalCurrentShares = currentShares.length + (currentIsPublic ? 1 : 0);

  // Check if there's at least one owner (user, group, or public with owner role)
  const hasAtLeastOneOwner =
    allShares.some((share) => share.accessRoleId === config?.defaultOwnerRoleId) ||
    (isPublic && publicRole === config?.defaultOwnerRoleId);

  // Check if there are any changes to save
  const hasPublicChanges = isPublic !== currentIsPublic || publicRole !== currentPublicRole;
  const submitButtonActive = hasChanges || hasPublicChanges;

  // On permissions load failure, keep a compact trigger-sized button so the layout holds,
  // surfacing the error (and a retry on click) through a tooltip.
  if (permissionsError) {
    return (
      <TooltipAnchor
        description={localize('com_ui_permissions_failed_load')}
        render={
          <Button
            size="sm"
            variant="outline"
            type="button"
            disabled={disabled}
            onClick={() => refetchPermissions()}
            aria-label={localize('com_ui_permissions_failed_load')}
            className={cn('h-9', buttonClassName)}
          >
            <div className="text-text-destructive flex min-w-[2rem] items-center justify-center">
              <span className="flex h-6 w-6 items-center justify-center">
                {isFetchingPermissions ? (
                  <Spinner className="h-4 w-4" />
                ) : (
                  <AlertCircle className="icon-md h-4 w-4" aria-hidden="true" />
                )}
              </span>
            </div>
          </Button>
        }
      />
    );
  }

  const compactTrigger = (
    <Button
      size="sm"
      variant="ghost"
      aria-label={localize('com_ui_share_var', {
        0: config?.getShareMessage(resourceName, localize),
      })}
      type="button"
      disabled={disabled}
    >
      <Share2Icon className="size-4" aria-hidden="true" />
      {totalCurrentShares > 0 && <span className="tabular-nums">{totalCurrentShares}</span>}
    </Button>
  );

  const defaultTrigger = (
    <Button
      size="sm"
      variant="outline"
      aria-label={localize('com_ui_share_var', {
        0: config?.getShareMessage(resourceName, localize),
      })}
      type="button"
      disabled={disabled}
      className={cn('h-9', buttonClassName)}
    >
      <div className="text-status-info flex min-w-[2rem] items-center justify-center gap-2">
        <span className="flex h-6 w-6 items-center justify-center">
          <Share2Icon className="icon-md h-4 w-4" />
        </span>
        {totalCurrentShares > 0 && (
          <Label variant="secondary" className="cursor-pointer text-sm font-medium">
            {totalCurrentShares}
          </Label>
        )}
      </div>
    </Button>
  );
  let TriggerComponent: React.ReactNode = defaultTrigger;
  if (children) {
    TriggerComponent = children;
  } else if (compact) {
    TriggerComponent = compactTrigger;
  }

  const shareTitle = localize('com_ui_share_var', {
    0: config?.getShareMessage(resourceName, localize),
  });

  const dialog = (
    <OGDialog open={isModalOpen} onOpenChange={handleModalOpenChange} triggerRef={triggerRef} modal>
      {!controlled && <OGDialogTrigger asChild>{TriggerComponent}</OGDialogTrigger>}
      <OGDialogContent
        ref={setMenuContainer}
        className="flex max-h-[90dvh] w-11/12 max-w-5xl flex-col gap-0 overflow-visible p-0"
        onOpenAutoFocus={(event) => {
          /** Without the search, the first focusable control is the public hint, whose card
           *  would open over the notice; start on the switch it explains instead. */
          const toggle = canManagePrincipals
            ? null
            : document.getElementById('share-everyone-toggle');
          if (toggle) {
            event.preventDefault();
            toggle.focus();
          }
        }}
      >
        <OGDialogHeader className="shrink-0 py-5 ps-5 pe-14 text-start sm:ps-6">
          <div className="flex items-start gap-3">
            <div className="border-border-light bg-surface-secondary text-text-secondary flex size-10 shrink-0 items-center justify-center rounded-xl border">
              <Users className="size-5" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1 space-y-1">
              <TooltipAnchor
                description={shareTitle}
                side="bottom"
                focusable={false}
                render={
                  <OGDialogTitle
                    dir="auto"
                    className="cursor-default truncate text-xl leading-7 ltr:text-left rtl:text-right"
                  >
                    {shareTitle}
                  </OGDialogTitle>
                }
              />
              <OGDialogDescription className="sr-only">
                {localize('com_ui_share_access_description')}
              </OGDialogDescription>
            </div>
          </div>
        </OGDialogHeader>

        <div
          className="min-h-0 flex-1 overflow-y-auto px-5 py-3 sm:px-6 sm:py-4"
          aria-busy={isLoadingPermissions}
        >
          {(canManagePrincipals || peopleUnavailable) && (
            <section aria-labelledby={peopleSectionId} className="w-full min-w-0">
              <div className="flex items-center justify-between gap-3 px-1 pb-3">
                <h3
                  id={peopleSectionId}
                  className="text-text-primary flex min-w-0 items-center gap-2 text-sm font-semibold tracking-wide uppercase"
                >
                  <UserCheck className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
                  <span className="truncate">{localize('com_ui_user_group_permissions')}</span>
                </h3>
                <span className="bg-surface-tertiary text-text-secondary flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium">
                  {allShares.length}
                </span>
              </div>

              <div className="w-full space-y-3">
                {isLoadingPermissions ? (
                  <div className="space-y-2" aria-live="polite">
                    <span className="sr-only">{localize('com_ui_loading')}</span>
                    <Skeleton className="h-10 w-full rounded-lg" />
                    <Skeleton className="h-[3.875rem] w-full rounded-xl" />
                    <Skeleton className="h-[3.875rem] w-full rounded-xl" />
                  </div>
                ) : (
                  <>
                    {canManagePrincipals && (
                      <UnifiedPeopleSearch
                        onAddPeople={handleAddFromSearch}
                        label={localize('com_ui_search_people_placeholder')}
                        placeholder={localize('com_ui_search_people_placeholder')}
                        typeFilter={typeFilter}
                        excludeIds={allShares.map((s) => s.idOnTheSource)}
                      />
                    )}

                    {peopleUnavailable && (
                      <Alert role="status" variant="info">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium">
                            {localize('com_ui_share_people_disabled')}
                          </span>
                          <InfoHoverCard
                            icon="info"
                            label={localize('com_ui_share_people_disabled')}
                            content={localize('com_ui_share_people_disabled_hint', {
                              0: adminName,
                            })}
                          />
                        </div>
                      </Alert>
                    )}
                    {canManagePrincipals && peopleOff && (
                      <Alert role="status" variant="info">
                        {localize('com_ui_share_people_off_role')}
                      </Alert>
                    )}
                    {canManagePrincipals && groupsOff && (
                      <Alert role="status" variant="info">
                        {localize('com_ui_share_groups_off_role')}
                      </Alert>
                    )}

                    {!hasAtLeastOneOwner && hasChanges && (
                      <Alert id={ownerErrorId} variant="error">
                        {localize('com_ui_at_least_one_owner_required')}
                      </Alert>
                    )}

                    {allShares.length === 0 ? (
                      canManagePrincipals && (
                        <div className="border-border-light rounded-xl border border-dashed px-5 py-8 text-center">
                          <div className="bg-surface-tertiary text-text-secondary mx-auto flex size-10 items-center justify-center rounded-full">
                            <Users className="size-5" aria-hidden="true" />
                          </div>
                          <p className="text-text-primary mt-3 text-sm font-medium">
                            {localize('com_ui_no_individual_resource_access')}
                          </p>
                          <p className="text-text-secondary mt-1 text-xs">
                            {localize('com_ui_search_above_to_add_people')}
                          </p>
                        </div>
                      )
                    ) : (
                      <SelectedPrincipalsList
                        principles={allShares}
                        onRemoveHandler={handleRemoveShare}
                        resourceType={resourceType}
                        onRoleChange={(id, newRole) => handleRoleChange(id, newRole)}
                        canGrant={canGrant}
                        showInsightsAccess={canEditAgentInsights}
                        onInsightsAccessChange={handleInsightsChange}
                      />
                    )}
                  </>
                )}
              </div>

              {canSharePublic && (
                <div className="mt-4">
                  <PublicSharingToggle
                    isPublic={isPublic}
                    publicRole={publicRole}
                    onPublicToggle={handlePublicToggle}
                    onPublicRoleChange={handlePublicRoleChange}
                    resourceType={resourceType}
                    orgScope={scopes.scoped}
                    withPeople={canManagePrincipals}
                  />
                </div>
              )}
            </section>
          )}

          {canSharePublic && !canManagePrincipals && !peopleUnavailable && (
            <section className="w-full">
              <PublicSharingToggle
                isPublic={isPublic}
                publicRole={publicRole}
                onPublicToggle={handlePublicToggle}
                onPublicRoleChange={handlePublicRoleChange}
                resourceType={resourceType}
              />
            </section>
          )}
        </div>

        <div className="border-border-light bg-surface-dialog shrink-0 rounded-b-2xl border-t">
          <OGDialogFooter className="gap-3 px-4 py-4 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:space-x-0 sm:px-6">
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:flex-wrap">
              {resourceId && resourceUrl && (
                <TooltipAnchor
                  description={
                    isCopying
                      ? config?.getCopyUrlMessage(localize)
                      : localize('com_ui_copy_url_to_clipboard')
                  }
                  render={
                    <Button
                      variant="outline"
                      onClick={() => {
                        if (isCopying) return;
                        if (!copyResourceUrl(setIsCopying)) return;
                        showToast({
                          message: localize('com_ui_agent_url_copied'),
                          status: 'success',
                        });
                      }}
                      disabled={isCopying}
                      className={cn('shrink-0', isCopying ? 'cursor-default' : '')}
                      aria-label={localize('com_ui_copy_url_to_clipboard')}
                    >
                      <MorphIcon
                        icon={isCopying ? CopyCheck : Link}
                        size="var(--theme-icon-size, 1rem)"
                      />
                      {isCopying
                        ? config?.getCopyUrlMessage(localize)
                        : localize('com_ui_copy_url_to_clipboard')}
                    </Button>
                  }
                />
              )}
            </div>
            <Button
              variant="submit"
              onClick={handleSave}
              disabled={
                updatePermissionsMutation.isLoading ||
                !submitButtonActive ||
                (hasChanges && !hasAtLeastOneOwner)
              }
              className="w-full sm:w-auto"
              aria-label={localize('com_ui_save')}
              aria-describedby={hasChanges && !hasAtLeastOneOwner ? ownerErrorId : undefined}
            >
              {updatePermissionsMutation.isLoading ? (
                <div className="flex items-center gap-2">
                  <Spinner className="size-4" />
                  {localize('com_ui_saving')}
                </div>
              ) : (
                localize('com_ui_save')
              )}
            </Button>
          </OGDialogFooter>
        </div>
      </OGDialogContent>
    </OGDialog>
  );

  return (
    <MenuContainerContext.Provider value={menuContainer}>{dialog}</MenuContainerContext.Provider>
  );
}
