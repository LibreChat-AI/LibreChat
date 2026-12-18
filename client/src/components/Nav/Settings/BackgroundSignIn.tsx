import { useCallback, useRef, useState } from 'react';
import { KeyRound } from 'lucide-react';
import { BACKGROUND_SIGN_IN_PATH } from 'librechat-data-provider';
import { Alert, Button, OGDialog, OGDialogTemplate, Spinner } from '@librechat/client';
import type { BackgroundSignInRun } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import {
  useBackgroundSignInQuery,
  useRemoveBackgroundSignIn,
  useStartBackgroundSignIn,
} from '~/data-provider/BackgroundSignIn';
import { useGetStartupConfig } from '~/data-provider/Endpoints';
import { useAuthContext, useLocalize } from '~/hooks';
import { focusLost } from './ConnectedAccounts';

const uses: Record<BackgroundSignInRun, TranslationKeys> = {
  channels: 'com_ui_background_sign_in_run_channels',
  automations: 'com_ui_background_sign_in_run_automations',
  apiKeys: 'com_ui_background_sign_in_run_api_keys',
};

/**
 * The sign-in stored for runs that act for the user while they are away: what it is for, which
 * account it is, whether there is one and until when, and the buttons that store or remove it.
 */
export default function BackgroundSignIn() {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { data: startupConfig } = useGetStartupConfig();
  const status = useBackgroundSignInQuery();
  const start = useStartBackgroundSignIn();
  const remove = useRemoveBackgroundSignIn();
  const [confirming, setConfirming] = useState(false);
  const signInRef = useRef<HTMLButtonElement | null>(null);
  const removeRef = useRef<HTMLButtonElement | null>(null);
  /** Whether a removal took the focus, which then goes to the button left to press. */
  const returning = useRef(false);
  const { connected = false, expiresAt, runs = [] } = status.data ?? {};
  const pending = start.isLoading || remove.isLoading;
  const usedFor = runs.map((run) => localize(uses[run])).join(', ');
  const account = user?.email || user?.username;
  const label = startupConfig?.openidLabel;

  /**
   * The removal can finish before or after the confirmation has closed, and it swaps the buttons.
   * So both ask for this, and it acts only while nothing else has focus.
   */
  const keepFocus = useCallback((button: HTMLButtonElement | null) => {
    if (returning.current && button != null && !button.disabled && focusLost(button)) {
      returning.current = false;
      button.focus();
    }
  }, []);
  const bindSignIn = useCallback(
    (button: HTMLButtonElement | null) => {
      signInRef.current = button;
      keepFocus(button);
    },
    [keepFocus],
  );
  const confirmRemoval = () => {
    returning.current = true;
    remove.mutate(undefined, {
      onError: () => setTimeout(() => keepFocus(removeRef.current ?? signInRef.current), 0),
    });
  };

  return (
    <div className="flex flex-col gap-2" data-testid="background-sign-in">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex min-w-0 flex-1 basis-72 gap-3">
          <span
            className="border-border-light bg-surface-secondary text-text-primary flex size-10 shrink-0 items-center justify-center rounded-lg border"
            aria-hidden="true"
          >
            <KeyRound className="size-5" />
          </span>
          <div className="text-text-secondary min-w-0 flex-1 space-y-1 text-xs">
            <p className="text-text-primary text-sm font-medium">
              {localize('com_ui_background_sign_in')}
            </p>
            <p>{localize('com_ui_background_sign_in_description', { 0: usedFor })}</p>
            {account && (
              <p className="[overflow-wrap:anywhere]">
                {label
                  ? localize('com_ui_background_sign_in_account', { 0: account, 1: label })
                  : localize('com_ui_background_sign_in_account_sso', { 0: account })}
              </p>
            )}
            <p className="text-text-primary" role="status">
              {connected && expiresAt != null
                ? localize('com_ui_background_sign_in_active', {
                    0: new Date(expiresAt).toLocaleDateString(),
                  })
                : localize('com_ui_background_sign_in_inactive')}
            </p>
          </div>
        </div>
        <div className="ms-auto flex shrink-0 flex-wrap items-center gap-2">
          {connected && (
            <Button
              ref={removeRef}
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => setConfirming(true)}
            >
              {localize('com_ui_background_sign_in_remove')}
            </Button>
          )}
          <Button
            key={connected ? 'renew' : 'connect'}
            ref={bindSignIn}
            type="button"
            variant="outline"
            aria-busy={pending}
            disabled={pending || status.data == null}
            onClick={() => start.mutate(BACKGROUND_SIGN_IN_PATH)}
          >
            {pending && <Spinner className="size-4" aria-hidden="true" />}
            {localize(
              connected ? 'com_ui_background_sign_in_renew' : 'com_ui_background_sign_in_connect',
            )}
          </Button>
        </div>
      </div>
      {(start.isError || remove.isError) && (
        <Alert variant="error">{localize('com_ui_background_sign_in_error')}</Alert>
      )}
      <OGDialog open={confirming} onOpenChange={setConfirming} triggerRef={removeRef}>
        <OGDialogTemplate
          showCloseButton={false}
          title={localize('com_ui_background_sign_in_remove_title')}
          className="w-11/12 max-w-lg"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            keepFocus(removeRef.current ?? signInRef.current);
          }}
          main={
            <div className="text-text-primary space-y-2 text-start text-sm">
              <p>{localize('com_ui_background_sign_in_remove_effect', { 0: usedFor })}</p>
              <p className="text-text-secondary">
                {localize('com_ui_background_sign_in_remove_provider')}
              </p>
            </div>
          }
          selection={{
            selectHandler: confirmRemoval,
            selectClasses:
              'bg-surface-destructive text-text-on-status hover:bg-surface-destructive-hover',
            selectText: localize('com_ui_background_sign_in_remove'),
          }}
        />
      </OGDialog>
    </div>
  );
}
