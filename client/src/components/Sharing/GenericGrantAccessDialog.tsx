import React, { useState, useEffect } from 'react';
import { Link, CopyCheck } from 'lucide';
import { Share2Icon, AlertCircle } from 'lucide-react';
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
  useToastContext,
} from '@librechat/client';
import type { TPrincipal } from 'librechat-data-provider';
import {
  useResourcePermissionState,
  useCopyToClipboard,
  useAuthContext,
  useShareScopes,
  useLocalize,
} from '~/hooks';
import { computeShareChanges, dedupeNewShares, principalKey } from './shareChanges';
import UnifiedPeopleSearch from './PeoplePicker/UnifiedPeopleSearch';
import { useProductTracking } from '~/Providers/TrackingContext';
import PublicSharingToggle from './PublicSharingToggle';
import { SelectedPrincipalsList } from './PeoplePicker';
import { MenuContainerContext } from './container';
import { permissionErrorKey } from './errors';
import { cn } from '~/utils';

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
  notice,
  extra,
  open,
  onOpenChange,
  triggerRef,
  sharedWith,
}: {
  resourceDbId?: string | null;
  resourceId?: string | null;
  resourceName?: string;
  resourceType: ResourceType;
  /** Listings use the sharing scopes of their underlying kind. */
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
  /** A note the dialog shows above the people it is shared with. */
  notice?: React.ReactNode;
  /** A section of the resource's own below the people, which saves by itself. */
  extra?: React.ReactNode;
  /** Opens the dialog from elsewhere, such as a menu item, instead of its own trigger. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Where focus returns when a controlled dialog closes. */
  triggerRef?: React.RefObject<HTMLElement | null>;
  /** How many it is shared with besides its owner, where the caller knows. The list of them is then
   *  loaded when the dialog opens, and not for the button. */
  sharedWith?: number;
}) {
  const localize = useLocalize();
  const track = useProductTracking();
  const { user } = useAuthContext();
  const { showToast } = useToastContext();
  const [isCopying, setIsCopying] = useState(false);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const controlled = open !== undefined;
  const isModalOpen = controlled ? open : uncontrolledOpen;
  const [menuContainer, setMenuContainer] = useState<HTMLElement | null>(null);
  const ownerErrorId = React.useId();
  const scopes = useShareScopes(scopeType ?? resourceType);
  const canSharePublic = scopes.everyone || sharePublic === true;
  const canEditAgentInsights =
    resourceType === ResourceType.AGENT && user?.role === SystemRoles.ADMIN;
  /** Agent admins keep every principal type whatever their role's sharing scopes say. */
  const canGrant = canEditAgentInsights ? undefined : scopes.canGrant;
  const typeFilter = canEditAgentInsights ? null : scopes.filter;
  const canSearch = canEditAgentInsights || scopes.types.length > 0;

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
  } = useResourcePermissionState(
    resourceType,
    resourceDbId,
    isModalOpen,
    sharedWith == null || isModalOpen,
  );
  /** Until the list is there, the count stands in for it. */
  const knownShares = permissionsData == null ? sharedWith : undefined;

  /** An owner can take a project back from everybody even when their role may not share it now. */
  const hasRevocable =
    resourceType === ResourceType.PROJECT &&
    (currentIsPublic ||
      (knownShares ?? 0) > 0 ||
      currentShares.some((share) => share.accessRoleId !== config?.defaultOwnerRoleId));
  /** Nothing to grant or to take back keeps the dialog closed: it would have nothing to do. */
  const canUseShareDialog = canSearch || canSharePublic || hasRevocable;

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
    if (next && !isModalOpen && resourceDbId) {
      if (resourceType === ResourceType.PROMPTGROUP) {
        track({
          name: 'librechat.prompts.sharing.opened',
          feature: 'prompts',
          groupId: resourceDbId,
        });
      } else if (resourceType === ResourceType.SKILL) {
        track({
          name: 'librechat.skills.sharing.opened',
          feature: 'skills',
          skillId: resourceDbId,
        });
      }
    }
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
  const totalCurrentShares =
    knownShares != null ? knownShares + 1 : currentShares.length + (currentIsPublic ? 1 : 0);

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

  /** The signed-in user's grant stays in the draft but is not listed while it is the draft's only
   *  ownership path (no other owner grant, no public owner role), so "only you" is the baseline.
   *  Demoting or removing it then could never be saved, so hiding it loses nothing; any other
   *  state lists it, so ownership can be handed over, stepped down from and repaired. */
  const isSelf = (share: TPrincipal) =>
    share.type === PrincipalType.USER && user?.id != null && share.id === user.id;
  const isOwner = (share: TPrincipal) => share.accessRoleId === config?.defaultOwnerRoleId;
  const soleOwner =
    !(isPublic && publicRole === config?.defaultOwnerRoleId) &&
    !allShares.some((share) => !isSelf(share) && isOwner(share));
  const listed = allShares.filter((share) => !(isSelf(share) && isOwner(share) && soleOwner));
  const showPrincipals = canSearch || listed.length > 0 || (hasChanges && !hasAtLeastOneOwner);
  /** An email shown as the name needs the wider step to stay readable. */
  const wide = listed.some((share) =>
    (share.name?.trim() || share.email?.trim() || '').includes('@'),
  );
  let searchPlaceholder = localize('com_ui_search_people_or_groups');
  if (typeFilter?.length === 1 && typeFilter[0] === PrincipalType.USER) {
    searchPlaceholder = localize('com_ui_search_people');
  } else if (typeFilter != null && !typeFilter.includes(PrincipalType.USER)) {
    searchPlaceholder = localize('com_ui_search_groups');
  }

  const dialog = (
    <OGDialog open={isModalOpen} onOpenChange={handleModalOpenChange} triggerRef={triggerRef} modal>
      {!controlled && <OGDialogTrigger asChild>{TriggerComponent}</OGDialogTrigger>}
      <OGDialogContent
        ref={setMenuContainer}
        className={cn(
          'flex max-h-[90dvh] w-11/12 flex-col gap-0 overflow-visible',
          wide ? 'max-w-xl' : 'max-w-lg',
        )}
        onOpenAutoFocus={(event) => {
          /** Without the search, start on the switch rather than the first focusable control. */
          const toggle = canSearch ? null : document.getElementById('share-everyone-toggle');
          if (toggle) {
            event.preventDefault();
            toggle.focus();
          }
        }}
      >
        <OGDialogHeader className="shrink-0 pe-8 pb-4 text-start">
          <TooltipAnchor
            description={shareTitle}
            side="bottom"
            focusable={false}
            render={
              <OGDialogTitle
                dir="auto"
                className="cursor-default truncate text-lg leading-7 ltr:text-left rtl:text-right"
              >
                {shareTitle}
              </OGDialogTitle>
            }
          />
          <OGDialogDescription className="sr-only">
            {localize('com_ui_share_access_description')}
          </OGDialogDescription>
        </OGDialogHeader>

        <div
          className="min-h-0 flex-1 space-y-4 overflow-y-auto pb-2"
          aria-busy={isLoadingPermissions}
        >
          {notice}
          {showPrincipals &&
            (isLoadingPermissions ? (
              <div className="space-y-2" aria-live="polite">
                <span className="sr-only">{localize('com_ui_loading')}</span>
                <Skeleton className="h-10 w-full rounded-lg" />
                <Skeleton className="h-10 w-full rounded-lg" />
              </div>
            ) : (
              <>
                {canSearch && (
                  <UnifiedPeopleSearch
                    onAddPeople={handleAddFromSearch}
                    label={searchPlaceholder}
                    placeholder={searchPlaceholder}
                    typeFilter={typeFilter}
                    excludeIds={allShares.map((s) => s.idOnTheSource)}
                  />
                )}
                {!hasAtLeastOneOwner && hasChanges && (
                  <Alert id={ownerErrorId} variant="error">
                    {localize('com_ui_at_least_one_owner_required')}
                  </Alert>
                )}
                {listed.length === 0 ? (
                  !isPublic && (
                    <p className="text-text-secondary py-4 text-center text-sm">
                      {localize('com_ui_share_only_you')}
                    </p>
                  )
                ) : (
                  <SelectedPrincipalsList
                    principles={listed}
                    onRemoveHandler={handleRemoveShare}
                    resourceType={resourceType}
                    onRoleChange={(id, newRole) => handleRoleChange(id, newRole)}
                    canGrant={canGrant}
                    showInsightsAccess={canEditAgentInsights}
                    onInsightsAccessChange={handleInsightsChange}
                  />
                )}
              </>
            ))}
          {!isLoadingPermissions && (canSharePublic || (hasRevocable && currentIsPublic)) && (
            <PublicSharingToggle
              isPublic={isPublic}
              publicRole={publicRole}
              onPublicToggle={handlePublicToggle}
              onPublicRoleChange={handlePublicRoleChange}
              resourceType={resourceType}
              className={showPrincipals ? 'pt-2' : undefined}
            />
          )}
          {extra}
        </div>

        <OGDialogFooter className="shrink-0 flex-row items-center justify-between gap-3 pt-4">
          <div className="flex">
            {resourceId && resourceUrl && (
              <Button
                variant="outline-toggle"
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
              >
                <MorphIcon
                  icon={isCopying ? CopyCheck : Link}
                  size="var(--theme-icon-size, 1rem)"
                />
                {isCopying ? config?.getCopyUrlMessage(localize) : localize('com_ui_copy_link')}
              </Button>
            )}
          </div>
          <Button
            variant="submit"
            onClick={handleSave}
            disabled={
              isLoadingPermissions ||
              updatePermissionsMutation.isLoading ||
              !submitButtonActive ||
              (hasChanges && !hasAtLeastOneOwner)
            }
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
      </OGDialogContent>
    </OGDialog>
  );

  return (
    <MenuContainerContext.Provider value={menuContainer}>{dialog}</MenuContainerContext.Provider>
  );
}
