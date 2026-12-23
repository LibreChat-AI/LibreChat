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
} from 'librechat-data-provider';
import {
  Alert,
  Input,
  Label,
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
import Collapse from './Collapse';

type FormValues = Partial<Record<Permissions, boolean>>;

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
    mutate: (data: { roleName: string; updates: FormValues }) => void;
    isLoading: boolean;
    /** When it flips true the dialog closes itself */
    isSuccess?: boolean;
  };
  /** Adds the sharing section (people, groups and roles, everyone) in place of per-bit switches.
   *  Only for the resource types that carry share scopes. */
  sharing?: boolean;
  /** Localization key for the screen-reader description of the dialog */
  descriptionKey?: TranslationKeys;
  /** Custom trigger element. If not provided, uses default button with icon and text */
  trigger?: React.ReactNode;
  /** Render the trigger as a compact icon button, for a panel header's action row */
  iconOnly?: boolean;
  /** Additional className for the dialog content */
  dialogContentClassName?: string;
}

/** Only the flags that differ from what the role has, so a save leaves the others as stored. */
const getChanges = (values: FormValues, saved: FormValues): FormValues => {
  const changes: FormValues = {};
  for (const permission of Object.keys(saved) as Permissions[]) {
    const value = values[permission] ?? false;
    if (value !== saved[permission]) {
      changes[permission] = value;
    }
  }
  /** The server applies a SHARE sent alone to SHARE_GROUPS as well, so send the shown value too. */
  if (changes[Permissions.SHARE] !== undefined) {
    changes[Permissions.SHARE_GROUPS] = values[Permissions.SHARE_GROUPS] ?? false;
  }
  return changes;
};

type LabelControllerProps = {
  id: string;
  label: string;
  permission: Permissions;
  control: Control<FormValues, unknown, FormValues>;
};

const PermissionRow = ({
  id,
  label,
  children,
}: {
  id: string;
  label: string;
  children: React.ReactNode;
}) => (
  /* `relative` keeps the switch's absolutely positioned form input in the row. Without it the
   * input escapes the scrolling body and lets the dialog itself scroll its title away. */
  <div className="relative flex min-h-12 items-center justify-between gap-4 px-2">
    <Label htmlFor={id} variant="row" className="cursor-pointer break-normal select-none">
      {label}
    </Label>
    {children}
  </div>
);

const LabelController: React.FC<LabelControllerProps> = ({ id, control, permission, label }) => (
  <PermissionRow id={id} label={label}>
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
  </PermissionRow>
);

const scopeRows = [
  { permission: Permissions.SHARE, labelKey: 'com_ui_share_specific_people' },
  { permission: Permissions.SHARE_GROUPS, labelKey: 'com_ui_share_groups_and_roles' },
  { permission: Permissions.SHARE_PUBLIC, labelKey: 'com_ui_share_all_users' },
] as const;

type SharingSectionProps = {
  idPrefix: string;
  control: Control<FormValues, unknown, FormValues>;
  setValue: UseFormSetValue<FormValues>;
};

const SharingSection: React.FC<SharingSectionProps> = ({ idPrefix, control, setValue }) => {
  const localize = useLocalize();
  const values = useWatch({
    control,
    name: [Permissions.SHARE, Permissions.SHARE_GROUPS, Permissions.SHARE_PUBLIC],
  });
  const enabled = values.some(Boolean);
  const label = localize('com_ui_allow_sharing');

  /** Sharing has no bit of its own: it is on when any scope is, so off clears every scope and on
   *  starts with the people scope. Saving a scope turns on the directory lookup it needs. */
  const handleMaster = (checked: boolean) => {
    const options = { shouldDirty: true };
    setValue(Permissions.SHARE, checked, options);
    setValue(Permissions.SHARE_GROUPS, false, options);
    setValue(Permissions.SHARE_PUBLIC, false, options);
  };

  return (
    <div>
      <PermissionRow id={`${idPrefix}-share`} label={label}>
        <Switch
          id={`${idPrefix}-share`}
          checked={enabled}
          onCheckedChange={handleMaster}
          aria-label={label}
        />
      </PermissionRow>
      <Collapse open={enabled}>
        <div role="group" aria-label={label} className="ps-4">
          {scopeRows.map((row) => {
            const id = `${idPrefix}-${row.permission}`;
            const text = localize(row.labelKey);
            return (
              <PermissionRow key={row.permission} id={id} label={text}>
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
                    />
                  )}
                />
              </PermissionRow>
            );
          })}
        </div>
      </Collapse>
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
    roleDropdownItems,
  } = useRoleSelector(permissionType);

  const hasSharing = sharing === true && isShareScopeType(permissionType);
  /** A role stored before SHARE_GROUPS existed inherits it from SHARE, so read scopes through
   *  the shared helper rather than the raw flags. */
  const defaultValues = useMemo(() => {
    const values: FormValues = {};
    for (const { permission } of permissions) {
      values[permission] = roleValues[permission] === true;
    }
    if (!hasSharing) {
      return values;
    }
    const scopes = getShareScopes(roleValues);
    return {
      ...values,
      [Permissions.SHARE]: scopes[ShareScope.PEOPLE],
      [Permissions.SHARE_GROUPS]: scopes[ShareScope.GROUPS],
      [Permissions.SHARE_PUBLIC]: scopes[ShareScope.EVERYONE],
    };
  }, [hasSharing, permissions, roleValues]);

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
    defaultValues[Permissions.USE] === true &&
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
    const updates = getChanges(data, defaultValues);
    if (isRevokingAdminUse) {
      setLockoutConfirmText('');
      setPendingLockout(updates);
      return;
    }
    mutate({ roleName: selectedRole, updates });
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
          /* React bubbles submit through portals, so without this a save here also
             submits a form around the trigger (the Agent Builder's). */
          onSubmit={(event) => event.stopPropagation()}
          className={
            dialogContentClassName ??
            'flex max-h-[90dvh] w-11/12 max-w-[30rem] flex-col gap-0 overflow-hidden'
          }
        >
          <OGDialogHeader className="shrink-0 pe-8 pb-2 text-start">
            <OGDialogTitle className="text-lg leading-7">
              {localize('com_ui_admin_settings_section', { section: sectionName })}
            </OGDialogTitle>
            {descriptionKey && (
              <OGDialogDescription className="sr-only">
                {localize(descriptionKey)}
              </OGDialogDescription>
            )}
          </OGDialogHeader>

          <form onSubmit={handleSubmit(onSubmit)} className="flex min-h-0 flex-1 flex-col">
            <div className="min-h-0 flex-1 overflow-y-auto py-2">
              <div className="flex min-h-14 items-center justify-between gap-4 px-2">
                <span id={roleLabelId} className="text-text-primary text-sm">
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
                      className="border-border-control text-text-primary hover:bg-surface-hover popup-open:bg-surface-hover focus-visible:ring-text-primary inline-flex h-10 w-36 items-center justify-between gap-2 rounded-lg border bg-transparent px-3 text-sm transition-colors focus-visible:ring-2 focus-visible:outline-hidden"
                    >
                      <span id={roleValueId} className="truncate">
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

              <div>
                {permissions.map(({ permission, labelKey }) => (
                  <div key={permission}>
                    <LabelController
                      id={`${idPrefix}-${permission}`}
                      control={control}
                      permission={permission}
                      label={localize(labelKey)}
                    />
                    {permission === Permissions.USE && isRevokingAdminUse && (
                      <div className="px-2 pb-3">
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
                <SharingSection idPrefix={idPrefix} control={control} setValue={setValue} />
              )}
            </div>

            <OGDialogFooter className="shrink-0 flex-row items-center justify-end bg-transparent pt-2">
              <Button
                type="submit"
                variant="submit"
                disabled={
                  isSubmitting ||
                  isLoading ||
                  (isSelectedCustomRole && (isCustomRoleLoading || isCustomRoleError))
                }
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
