import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { MAX_PASSKEYS_PER_USER } from 'librechat-data-provider';
import {
  Button,
  Label,
  OGDialog,
  OGDialogClose,
  OGDialogContent,
  OGDialogDescription,
  OGDialogFooter,
  OGDialogHeader,
  OGDialogTitle,
  OGDialogTrigger,
  PasskeyIcon,
  SecretInput,
  Skeleton,
  Spinner,
  useToastContext,
} from '@librechat/client';
import type { PasskeyRemovalResult } from './PasskeyItem';
import {
  useDeletePasskeyMutation,
  useGetStartupConfig,
  usePasskeysQuery,
  useRenamePasskeyMutation,
} from '~/data-provider';
import { isPasswordRejection, usePasskeyRegistration } from '~/hooks/Auth/usePasskey';
import { useAuthContext, useLocalize } from '~/hooks';
import PasskeyItem from './PasskeyItem';
import '../security.css';
import Row from '~/components/Nav/Settings/Row';

const PASSWORD_FIELD_ID = 'passkey-confirm-password';
const PASSWORD_ERROR_ID = 'passkey-confirm-password-error';
const PASSWORD_FORM_ID = 'passkey-confirm-password-form';
const ADD_DIALOG_ID = 'add-passkey-dialog';

function Passkeys() {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { showToast } = useToastContext();
  const [isDialogOpen, setDialogOpen] = useState(false);
  const [isAddDialogOpen, setAddDialogOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);
  const renameAfterCloseRef = useRef<string | null>(null);
  const initialIdsRef = useRef<Set<string> | null>(null);

  const { data, isLoading, isError } = usePasskeysQuery({ enabled: isDialogOpen });
  const { data: startupConfig, refetch: refetchStartupConfig } = useGetStartupConfig();
  const { registerPasskey, isRegistering, passwordErrorKey, clearPasswordError } =
    usePasskeyRegistration();
  const { mutate: renameMutate } = useRenamePasskeyMutation();
  const { mutateAsync: deleteMutate } = useDeletePasskeyMutation();

  const passkeys = useMemo(() => data?.passkeys ?? [], [data?.passkeys]);
  /** Record passkeys present when the dialog first loads so only newly enrolled rows animate in. */
  useEffect(() => {
    if (!isDialogOpen) {
      initialIdsRef.current = null;
      return;
    }
    if (data != null && !isLoading && !isError && initialIdsRef.current === null) {
      initialIdsRef.current = new Set(passkeys.map((passkey) => passkey.id));
    }
  }, [isDialogOpen, data, isLoading, isError, passkeys]);
  /** Falls back to the documented default while the startup config is still loading. */
  const maxPasskeys = startupConfig?.maxPasskeysPerUser ?? MAX_PASSKEYS_PER_USER;
  const atLimit = passkeys.length >= maxPasskeys;
  /**
   * Removing a passkey is password-confirmed, but an account provisioned by an
   * identity provider has no password to confirm with. The server waives the
   * check for those accounts so a credential enrolled before the provider check
   * existed stays removable, and the form must not demand one either. Those same
   * accounts cannot enroll new credentials, so the panel stays reachable for
   * cleanup while the add control is hidden.
   */
  const isLocalAccount = user?.provider === 'local';

  /** Callback ref so the field takes focus the moment the step-up form appears. */
  const bindPasswordField = useCallback((input: HTMLInputElement | null) => {
    passwordRef.current = input;
    input?.focus();
  }, []);

  const handleAdd = useCallback(() => {
    clearPasswordError();
    setPassword('');
    setAddDialogOpen(true);
  }, [clearPasswordError]);

  const handleAddOpenChange = useCallback(
    (open: boolean) => {
      setAddDialogOpen(open);
      if (!open) {
        setPassword('');
        clearPasswordError();
      }
    },
    [clearPasswordError],
  );

  const handleAddCloseAutoFocus = useCallback((event: Event) => {
    event.preventDefault();
    const passkeyId = renameAfterCloseRef.current;
    renameAfterCloseRef.current = null;
    if (passkeyId != null) {
      setRenamingId(passkeyId);
      return;
    }
    addButtonRef.current?.focus();
  }, []);

  const handleConfirmAdd = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const passkey = await registerPasskey(password);
      if (!passkey) {
        /** Put focus back on the field the error describes so it can be corrected. */
        passwordRef.current?.focus();
        return;
      }
      setPassword('');
      /** Start rename after the child dialog releases its focus trap. */
      renameAfterCloseRef.current = passkey.id;
      setAddDialogOpen(false);
    },
    [password, registerPasskey],
  );

  const handleRename = useCallback(
    (passkeyId: string, name: string) => {
      setPendingId(passkeyId);
      renameMutate(
        { passkeyId, name },
        {
          onSuccess: () => setRenamingId(null),
          onError: () =>
            showToast({ message: localize('com_ui_passkey_rename_error'), status: 'error' }),
          onSettled: () => setPendingId(null),
        },
      );
    },
    [renameMutate, localize, showToast],
  );

  const handleDelete = useCallback(
    async (passkeyId: string, password: string): Promise<PasskeyRemovalResult> => {
      setPendingId(passkeyId);
      try {
        await deleteMutate({ passkeyId, password: password === '' ? undefined : password });
        showToast({ message: localize('com_ui_passkey_removed') });
        return 'removed';
      } catch (error) {
        if (isPasswordRejection(error)) {
          return 'incorrect-password';
        }
        showToast({ message: localize('com_ui_passkey_remove_error'), status: 'error' });
        return 'failed';
      } finally {
        setPendingId(null);
      }
    },
    [deleteMutate, localize, showToast],
  );

  /**
   * Escape, the backdrop and the close button all route through here. The step-up form
   * holds the account password, so closing must drop it rather than leave it staged to
   * reappear the next time the dialog opens.
   */
  const handleOpenChange = useCallback(
    (open: boolean) => {
      setDialogOpen(open);
      if (open) {
        void refetchStartupConfig();
        return;
      }
      setPassword('');
      setAddDialogOpen(false);
      setRenamingId(null);
      renameAfterCloseRef.current = null;
      clearPasswordError();
    },
    [clearPasswordError, refetchStartupConfig],
  );

  return (
    <OGDialog open={isDialogOpen} onOpenChange={handleOpenChange}>
      <Row label={localize('com_ui_passkeys')}>
        <OGDialogTrigger asChild>
          <Button variant="outline" aria-label={localize('com_ui_passkeys')}>
            {localize('com_ui_manage')}
          </Button>
        </OGDialogTrigger>
      </Row>

      <OGDialogContent className="w-11/12 max-w-lg" showCloseButton={true}>
        <OGDialogHeader>
          <OGDialogTitle>
            <div className="flex items-center gap-3 text-xl font-semibold">
              <span className="text-text-secondary">
                <PasskeyIcon className="h-5 w-5" />
              </span>
              {localize('com_ui_passkeys')}
            </div>
          </OGDialogTitle>
          <OGDialogDescription>{localize('com_ui_passkeys_description')}</OGDialogDescription>
        </OGDialogHeader>

        <div className="mt-4">
          {isLoading && (
            <div className="space-y-2" aria-busy="true">
              <Skeleton className="h-16 w-full rounded-xl" />
              <Skeleton className="h-16 w-full rounded-xl" />
            </div>
          )}
          {!isLoading && isError && (
            <div
              role="alert"
              className="border-border-light flex flex-col items-center gap-2 rounded-xl border border-dashed p-8 text-center"
            >
              <span className="text-text-tertiary">
                <PasskeyIcon className="h-6 w-6" />
              </span>
              <p className="text-text-secondary text-sm">{localize('com_ui_passkey_load_error')}</p>
            </div>
          )}
          {!isLoading && !isError && passkeys.length === 0 && (
            <div className="border-border-light flex flex-col items-center gap-2 rounded-xl border border-dashed p-8 text-center">
              <span className="text-text-tertiary">
                <PasskeyIcon className="h-6 w-6" />
              </span>
              <p className="text-text-secondary text-sm">{localize('com_ui_passkey_empty')}</p>
            </div>
          )}
          {!isLoading && passkeys.length > 0 && (
            <ul className="space-y-1.5">
              {passkeys.map((passkey) => {
                const isNew =
                  initialIdsRef.current !== null && !initialIdsRef.current.has(passkey.id);
                return (
                  <li
                    key={passkey.id}
                    data-settings-security-motion={isNew ? 'item' : undefined}
                    className="list-none"
                  >
                    <PasskeyItem
                      passkey={passkey}
                      isRenaming={renamingId === passkey.id}
                      isBusy={pendingId === passkey.id}
                      requiresPassword={isLocalAccount}
                      onStartRename={setRenamingId}
                      onRename={handleRename}
                      onDelete={handleDelete}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {isLocalAccount && (
          <div className="mt-6 flex flex-col items-end gap-2">
            <Button
              ref={addButtonRef}
              variant="submit"
              onClick={handleAdd}
              disabled={isRegistering || atLimit || isLoading}
              aria-haspopup="dialog"
              aria-expanded={isAddDialogOpen}
              aria-controls={ADD_DIALOG_ID}
            >
              <Plus className="size-theme-icon" aria-hidden="true" />
              {localize('com_ui_passkey_add')}
            </Button>
            {atLimit && (
              <p className="text-text-secondary text-xs">
                {localize('com_ui_passkey_limit_reached')}
              </p>
            )}
          </div>
        )}
      </OGDialogContent>

      <OGDialog open={isAddDialogOpen} onOpenChange={handleAddOpenChange}>
        <OGDialogContent
          id={ADD_DIALOG_ID}
          className="w-11/12 max-w-md"
          showCloseButton={false}
          onCloseAutoFocus={handleAddCloseAutoFocus}
        >
          <OGDialogHeader>
            <OGDialogTitle>{localize('com_ui_passkey_add')}</OGDialogTitle>
            <OGDialogDescription>
              {localize('com_ui_passkey_confirm_password_description')}
            </OGDialogDescription>
          </OGDialogHeader>

          <form id={PASSWORD_FORM_ID} onSubmit={handleConfirmAdd} className="flex flex-col gap-2">
            <Label htmlFor={PASSWORD_FIELD_ID} className="text-sm font-medium">
              {localize('com_ui_passkey_confirm_password')}
            </Label>
            <SecretInput
              id={PASSWORD_FIELD_ID}
              ref={bindPasswordField}
              name="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              aria-invalid={passwordErrorKey != null}
              aria-describedby={passwordErrorKey != null ? PASSWORD_ERROR_ID : undefined}
            />
            {passwordErrorKey != null && (
              <p id={PASSWORD_ERROR_ID} role="alert" className="text-text-destructive text-xs">
                {localize(passwordErrorKey)}
              </p>
            )}
            <OGDialogFooter className="mt-2">
              <OGDialogClose asChild>
                <Button type="button" variant="outline">
                  {localize('com_ui_cancel')}
                </Button>
              </OGDialogClose>
              <Button
                aria-busy={isRegistering}
                type="submit"
                variant="submit"
                disabled={isRegistering || password === ''}
              >
                <span className="inline-grid place-items-center">
                  <span className={isRegistering ? 'opacity-0' : undefined}>
                    {localize('com_ui_confirm')}
                  </span>
                  {isRegistering && <Spinner className="absolute size-4" aria-hidden="true" />}
                </span>
              </Button>
            </OGDialogFooter>
          </form>
        </OGDialogContent>
      </OGDialog>
    </OGDialog>
  );
}

export default React.memo(Passkeys);
