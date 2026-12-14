import { useId, useRef, useMemo, useEffect, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { ChevronDown, ShieldEllipsis } from 'lucide-react';
import { useForm, useWatch, Controller } from 'react-hook-form';
import {
  ShareScope,
  Permissions,
  SystemRoles,
  getShareScopes,
  isShareScopeType,
  getSharingConflicts,
} from 'librechat-data-provider';
import {
  Alert,
  Input,
  Label,
  Chip,
  Button,
  Switch,
  OGDialog,
  DropdownPopup,
  TooltipAnchor,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogFooter,
  OGDialogContent,
  OGDialogTrigger,
  AlertDialog,
  AlertDialogTitle,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogContent,
  OGDialogDescription,
  AlertDialogDescription,
} from '@librechat/client';
import type { Control, UseFormSetValue } from 'react-hook-form';
import type { PermissionTypes } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks/useLocalize';
import { useLocalize, useAuthContext, useRoleSelector } from '~/hooks';

type FormValues = Record<Permissions, boolean>;

export interface PermissionConfig {
  permission: Permissions;
  labelKey: TranslationKeys;
}

export interface AdminSettingsDialogProps {
  /** The permission type from PermissionTypes enum */
  permissionType: PermissionTypes;
  /** Localization key for the section name (e.g., 'com_ui_memories', 'com_ui_agents') */
  sectionKey: TranslationKeys;
  /** Array of permission configurations to display */
  permissions: PermissionConfig[];
  /** Unique ID for the role dropdown menu */
  menuId: string;
  /** Mutation function and loading state from the permission update hook */
  mutation: {
    mutate: (data: { roleName: string; updates: Record<Permissions, boolean> }) => void;
    isLoading: boolean;
    /** When it flips true the dialog closes itself */
    isSuccess?: boolean;
  };
  /** Adds the sharing section (people, groups and roles, everyone) in place of per-bit switches;
   *  the value is the master switch label. Only for the resource types that carry share scopes. */
  sharing?: TranslationKeys;
  /** Localization key for the screen-reader description of the dialog */
  descriptionKey?: TranslationKeys;
  /** Custom trigger element. If not provided, uses default button with icon and text */
  trigger?: React.ReactNode;
  /** Render the trigger as a compact icon button, for a panel header's action row */
  iconOnly?: boolean;
  /** Additional className for the dialog content */
  dialogContentClassName?: string;
}

type LabelControllerProps = {
  id: string;
  label: string;
  permission: Permissions;
  control: Control<FormValues, unknown, FormValues>;
};

const LabelController: React.FC<LabelControllerProps> = ({ id, control, permission, label }) => (
  <div className="flex items-center justify-between gap-4 px-4 py-3.5">
    <Label
      htmlFor={id}
      className="w-auto cursor-pointer text-sm font-medium break-normal select-none"
    >
      {label}
    </Label>
    <Controller
      name={permission}
      control={control}
      render={({ field }) => (
        <Switch
          {...field}
          id={id}
          checked={field.value ?? false}
          onCheckedChange={field.onChange}
          value={(field.value ?? false).toString()}
          aria-label={label}
        />
      )}
    />
  </div>
);

const scopeRows = [
  {
    scope: ShareScope.PEOPLE,
    permission: Permissions.SHARE,
    labelKey: 'com_ui_admin_share_people',
    badgeKey: 'com_ui_admin_share_people_badge',
    warningKey: 'com_ui_admin_share_people_warning',
  },
  {
    scope: ShareScope.GROUPS,
    permission: Permissions.SHARE_GROUPS,
    labelKey: 'com_ui_admin_share_groups',
    badgeKey: 'com_ui_admin_share_groups_badge',
    warningKey: 'com_ui_admin_share_groups_warning',
  },
  {
    scope: ShareScope.EVERYONE,
    permission: Permissions.SHARE_PUBLIC,
    labelKey: 'com_ui_admin_share_everyone',
    subtitleKey: 'com_ui_admin_share_everyone_subtitle',
  },
] as const;

type SharingSectionProps = {
  idPrefix: string;
  label: string;
  control: Control<FormValues, unknown, FormValues>;
  setValue: UseFormSetValue<FormValues>;
  /** The scopes the loaded role has on while a lookup they need is off */
  conflicts: ReadonlySet<ShareScope>;
};

const SharingSection: React.FC<SharingSectionProps> = ({
  idPrefix,
  label,
  control,
  setValue,
  conflicts,
}) => {
  const localize = useLocalize();
  const values = useWatch({
    control,
    name: [Permissions.SHARE, Permissions.SHARE_GROUPS, Permissions.SHARE_PUBLIC],
  });
  const enabled = values.some(Boolean);
  const masterId = `${idPrefix}-share`;

  /** Sharing has no bit of its own: it is on when any scope is, so off clears every scope and on
   *  starts with the people scope. */
  const handleMaster = (checked: boolean) => {
    const options = { shouldDirty: true };
    setValue(Permissions.SHARE, checked, options);
    setValue(Permissions.SHARE_GROUPS, false, options);
    setValue(Permissions.SHARE_PUBLIC, false, options);
  };

  return (
    <div className="space-y-3">
      <div className="border-border-light bg-surface-secondary rounded-xl border">
        <div className="flex items-center justify-between gap-4 px-4 py-3.5">
          <div className="min-w-0">
            <Label
              htmlFor={masterId}
              className="w-auto cursor-pointer text-sm font-medium break-normal select-none"
            >
              {label}
            </Label>
            <p id={`${masterId}-hint`} className="text-text-secondary text-xs">
              {localize('com_ui_admin_share_master_hint')}
            </p>
          </div>
          <Switch
            id={masterId}
            checked={enabled}
            onCheckedChange={handleMaster}
            aria-label={label}
            aria-describedby={`${masterId}-hint`}
          />
        </div>
        <div
          role="group"
          aria-label={label}
          className="border-border-light mx-4 ms-6 mb-3 divide-y border-s ps-4"
        >
          {scopeRows.map((row) => {
            const id = `${idPrefix}-${row.permission}`;
            const text = localize(row.labelKey);
            const warn = conflicts.has(row.scope);
            return (
              <div key={row.permission} className="border-border-light py-3">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex min-w-0 flex-col items-start gap-1">
                    <Label
                      htmlFor={id}
                      className="w-auto cursor-pointer text-sm font-medium break-normal select-none"
                    >
                      {text}
                    </Label>
                    {'badgeKey' in row && (
                      <Chip id={`${id}-badge`} tone="success">
                        {localize(row.badgeKey)}
                      </Chip>
                    )}
                    {'subtitleKey' in row && (
                      <p className="text-text-secondary text-xs">{localize(row.subtitleKey)}</p>
                    )}
                  </div>
                  <Controller
                    name={row.permission}
                    control={control}
                    render={({ field }) => (
                      <Switch
                        id={id}
                        checked={field.value ?? false}
                        onCheckedChange={field.onChange}
                        disabled={!enabled}
                        aria-label={text}
                        aria-describedby={'badgeKey' in row ? `${id}-badge` : undefined}
                      />
                    )}
                  />
                </div>
                {warn && values[scopeRows.indexOf(row)] === true && 'warningKey' in row && (
                  <Alert variant="warning" className="mt-2">
                    <p>{localize(row.warningKey)}</p>
                  </Alert>
                )}
              </div>
            );
          })}
        </div>
      </div>
      <Alert variant="info" role="note">
        <p>{localize('com_ui_admin_share_notice')}</p>
      </Alert>
    </div>
  );
};

const AdminSettingsDialog: React.FC<AdminSettingsDialogProps> = ({
  permissionType,
  sectionKey,
  permissions,
  menuId,
  mutation,
  sharing,
  descriptionKey,
  trigger,
  iconOnly = false,
  dialogContentClassName,
}) => {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { mutate, isLoading, isSuccess } = mutation;

  const idPrefix = useId();
  const roleLabelId = useId();
  const roleValueId = useId();
  const lockoutInputId = useId();
  const lockoutInputRef = useRef<HTMLInputElement>(null);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [isRoleMenuOpen, setIsRoleMenuOpen] = useState(false);
  const [wasSuccessful, setWasSuccessful] = useState(isSuccess);
  /** Holds a submit that would revoke the ADMIN role's own access until it is confirmed */
  const [pendingLockout, setPendingLockout] = useState<FormValues | null>(null);
  const [lockoutConfirmText, setLockoutConfirmText] = useState('');
  const {
    selectedRole,
    isSelectedCustomRole,
    isCustomRoleLoading,
    isCustomRoleError,
    defaultValues: roleValues,
    pickerPermissions,
    roleDropdownItems,
  } = useRoleSelector(permissionType);

  const hasSharing = sharing != null && isShareScopeType(permissionType);
  /** A role stored before SHARE_GROUPS existed inherits it from SHARE, so read scopes through
   *  the shared helper rather than the raw flags. */
  const defaultValues = useMemo(() => {
    if (!hasSharing) {
      return roleValues;
    }
    const scopes = getShareScopes(roleValues);
    return {
      ...roleValues,
      [Permissions.SHARE]: scopes[ShareScope.PEOPLE],
      [Permissions.SHARE_GROUPS]: scopes[ShareScope.GROUPS],
      [Permissions.SHARE_PUBLIC]: scopes[ShareScope.EVERYONE],
    };
  }, [hasSharing, roleValues]);

  const conflicts = useMemo(
    () =>
      new Set(
        hasSharing
          ? getSharingConflicts({
              [permissionType]: roleValues,
              PEOPLE_PICKER: pickerPermissions,
            })
              .filter((conflict) => conflict.permissionType === permissionType)
              .map((conflict) => conflict.scope)
          : [],
      ),
    [hasSharing, permissionType, roleValues, pickerPermissions],
  );

  const {
    reset,
    control,
    setValue,
    handleSubmit,
    formState: { isSubmitting },
  } = useForm<FormValues>({
    mode: 'onChange',
    defaultValues,
  });

  const hasUsePermission = permissions.some(({ permission }) => permission === Permissions.USE);
  const useValue = useWatch({ control, name: Permissions.USE });
  /** Turning USE off for ADMIN hides the feature, and this dialog with it, for every admin;
   *  only the interface section of librechat.yaml can turn it back on. */
  const isRevokingAdminUse =
    hasUsePermission &&
    selectedRole === SystemRoles.ADMIN &&
    defaultValues?.[Permissions.USE] === true &&
    useValue === false;

  useEffect(() => {
    if (isSelectedCustomRole && (isCustomRoleLoading || isCustomRoleError)) {
      return;
    }
    reset(defaultValues);
  }, [isSelectedCustomRole, isCustomRoleLoading, isCustomRoleError, defaultValues, reset]);

  if (isSuccess !== wasSuccessful) {
    setWasSuccessful(isSuccess);
    if (isSuccess === true && isDialogOpen) {
      setIsDialogOpen(false);
    }
  }

  if (user?.role !== SystemRoles.ADMIN) {
    return null;
  }

  const handleDialogOpenChange = (open: boolean) => {
    if (!open) {
      setIsRoleMenuOpen(false);
      reset(defaultValues);
    }
    setIsDialogOpen(open);
  };

  const sectionName = localize(sectionKey);

  const onSubmit = (data: FormValues) => {
    if (isRevokingAdminUse) {
      setLockoutConfirmText('');
      setPendingLockout(data);
      return;
    }
    mutate({ roleName: selectedRole, updates: data });
  };

  const handleLockoutOpenChange = (open: boolean) => {
    if (!open) {
      setPendingLockout(null);
      setLockoutConfirmText('');
    }
  };

  const confirmLockout = () => {
    if (!pendingLockout || lockoutConfirmText !== SystemRoles.ADMIN) {
      return;
    }
    mutate({ roleName: selectedRole, updates: pendingLockout });
    setPendingLockout(null);
    setLockoutConfirmText('');
  };

  const defaultTrigger = iconOnly ? (
    <TooltipAnchor
      description={localize('com_ui_admin_settings')}
      side="bottom"
      render={
        <Button
          variant="ghost"
          size="icon-button-sm"
          className="shrink-0"
          aria-label={localize('com_ui_admin_settings')}
        >
          <ShieldEllipsis className="size-4" aria-hidden="true" />
        </Button>
      }
    />
  ) : (
    <Button
      size="sm"
      variant="outline"
      className="relative h-9 w-full font-medium"
      aria-label={localize('com_ui_admin_settings')}
    >
      <ShieldEllipsis className="size-5 cursor-pointer" aria-hidden="true" />
      {localize('com_ui_admin_settings')}
    </Button>
  );

  return (
    <>
      <OGDialog open={isDialogOpen} onOpenChange={handleDialogOpenChange}>
        <OGDialogTrigger asChild>{trigger ?? defaultTrigger}</OGDialogTrigger>
        <OGDialogContent
          className={
            dialogContentClassName ??
            'flex max-h-[90dvh] w-11/12 max-w-2xl flex-col gap-0 overflow-hidden p-0'
          }
        >
          <OGDialogHeader className="shrink-0 px-5 py-5 pe-14 text-start sm:px-6">
            <div className="flex items-center gap-3">
              <div className="border-border-light bg-surface-secondary text-text-secondary flex size-10 shrink-0 items-center justify-center rounded-xl border">
                <ShieldEllipsis className="size-5" aria-hidden="true" />
              </div>
              <div className="min-w-0 space-y-1">
                <OGDialogTitle className="text-xl leading-7">
                  {localize('com_ui_admin_settings_section', { section: sectionName })}
                </OGDialogTitle>
                {descriptionKey && (
                  <OGDialogDescription className="sr-only">
                    {localize(descriptionKey)}
                  </OGDialogDescription>
                )}
              </div>
            </div>
          </OGDialogHeader>

          <form onSubmit={handleSubmit(onSubmit)} className="flex min-h-0 flex-1 flex-col">
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 sm:p-6">
              <div className="border-border-light bg-surface-secondary grid gap-3 rounded-xl border p-4 sm:grid-cols-[minmax(0,1fr)_9rem] sm:items-center">
                <span id={roleLabelId} className="text-text-primary text-sm font-semibold">
                  {localize('com_ui_role_select')}
                </span>
                <DropdownPopup
                  unmountOnHide={true}
                  menuId={menuId}
                  isOpen={isRoleMenuOpen}
                  setIsOpen={setIsRoleMenuOpen}
                  trigger={
                    <Ariakit.MenuButton
                      aria-labelledby={`${roleLabelId} ${roleValueId}`}
                      className="border-border-medium text-text-primary hover:bg-surface-hover focus-visible:ring-text-primary inline-flex h-10 w-full items-center justify-between gap-2 rounded-lg border bg-transparent px-3 text-sm transition-colors focus-visible:ring-2 focus-visible:outline-hidden"
                    >
                      <span id={roleValueId} className="truncate font-medium">
                        {selectedRole}
                      </span>
                      <ChevronDown
                        className="text-text-secondary size-4 shrink-0"
                        aria-hidden="true"
                      />
                    </Ariakit.MenuButton>
                  }
                  items={roleDropdownItems}
                  itemClassName="items-center justify-center"
                  sameWidth={true}
                />
              </div>

              <div className="divide-border-light border-border-light bg-surface-secondary divide-y overflow-hidden rounded-xl border">
                {permissions.map(({ permission, labelKey }) => (
                  <div key={permission}>
                    <LabelController
                      id={`${idPrefix}-${permission}`}
                      control={control}
                      permission={permission}
                      label={localize(labelKey)}
                    />
                    {permission === Permissions.USE && isRevokingAdminUse && (
                      <div className="px-4 pb-3.5">
                        <Alert variant="error">
                          <p>
                            {localize('com_ui_admin_lockout_warning', { section: sectionName })}
                          </p>
                        </Alert>
                      </div>
                    )}
                  </div>
                ))}
              </div>
              {hasSharing && (
                <SharingSection
                  idPrefix={idPrefix}
                  label={localize(sharing)}
                  control={control}
                  setValue={setValue}
                  conflicts={conflicts}
                />
              )}
            </div>

            <OGDialogFooter className="shrink-0 items-center bg-transparent px-4 py-4 sm:px-6">
              {hasSharing && (
                <span className="text-text-secondary text-sm sm:me-auto">
                  {localize('com_ui_admin_share_applies', { role: selectedRole })}
                </span>
              )}
              <Button
                type="submit"
                variant="submit"
                disabled={
                  isSubmitting ||
                  isLoading ||
                  (isSelectedCustomRole && (isCustomRoleLoading || isCustomRoleError))
                }
                className="font-bold"
                aria-label={localize('com_ui_save')}
              >
                {localize('com_ui_save')}
              </Button>
            </OGDialogFooter>
          </form>
          <AlertDialog open={pendingLockout !== null} onOpenChange={handleLockoutOpenChange}>
            <AlertDialogContent
              className="w-11/12 max-w-md"
              onOpenAutoFocus={(event) => {
                /** Radix focuses an AlertDialogCancel by default; start in the field instead */
                event.preventDefault();
                lockoutInputRef.current?.focus();
              }}
            >
              <form
                className="grid gap-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  confirmLockout();
                }}
              >
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    {localize('com_ui_admin_lockout_title', { section: sectionName })}
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    {localize('com_ui_admin_lockout_warning', { section: sectionName })}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <div className="grid gap-2">
                  <Label htmlFor={lockoutInputId}>
                    {localize('com_ui_admin_lockout_confirm_label', { role: SystemRoles.ADMIN })}
                  </Label>
                  <Input
                    ref={lockoutInputRef}
                    id={lockoutInputId}
                    value={lockoutConfirmText}
                    onChange={(event) => setLockoutConfirmText(event.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </div>
                <AlertDialogFooter>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => handleLockoutOpenChange(false)}
                  >
                    {localize('com_ui_cancel')}
                  </Button>
                  <Button
                    type="submit"
                    variant="destructive"
                    disabled={lockoutConfirmText !== SystemRoles.ADMIN || isLoading}
                  >
                    {localize('com_ui_admin_lockout_confirm')}
                  </Button>
                </AlertDialogFooter>
              </form>
            </AlertDialogContent>
          </AlertDialog>
        </OGDialogContent>
      </OGDialog>
    </>
  );
};

export default AdminSettingsDialog;
