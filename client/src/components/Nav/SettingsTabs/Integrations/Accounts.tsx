import { useEffect, useId, useRef, useState } from 'react';
import { apiBaseUrl } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Spinner, Alert } from '@librechat/client';
import type { IntegrationAccountView, IntegrationFeature } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import {
  watchIntegrationSignIn,
  usePendingSetup,
  useConnectIntegrationMutation,
  useDisconnectIntegrationMutation,
  useDefaultIntegrationMutation,
} from '~/data-provider/Integrations';
import { pullRequestSignInSession, useSignInOpen } from '~/data-provider';
import { Blank, Line, Picture } from '~/components/Nav/Settings/Place';
import { useEventTokenMutations } from '~/data-provider/Events';
import { useLocalize } from '~/hooks';
import Confirm from './Confirm';

type SignInError = 'com_ui_pr_account_connect_error' | 'com_ui_pr_account_popup_blocked';

const STATUS: Record<Exclude<IntegrationAccountView['status'], 'active'>, TranslationKeys> = {
  expired: 'com_ui_integrations_sign_in_expired',
  reconnect: 'com_ui_integrations_account_reconnect_needed',
  missing_permission: 'com_ui_integrations_account_missing_permission',
};

/** How an account is named: its login, as GitHub shows it, else its name or id. */
export const accountName = ({ account }: IntegrationAccountView): string =>
  account.login ?? account.name ?? account.id;

/**
 * What this server still does with the person's GitHub sign-ins, given the features they can use
 * here. With the integration switched
 * off or half configured that is nothing, unless the older pull request sign-in (`legacy`) still
 * looks them up.
 */
export function signInUse(
  features: readonly IntegrationFeature[],
  accounts: readonly IntegrationAccountView[],
  legacy: boolean,
) {
  const lookups = legacy || features.includes('pulls');
  const events = features.includes('events') && accounts.some((one) => one.features.events);
  return { lookups, used: lookups || events };
}

/** How an account is shown in its row, whether or not an event connection is backed by it. */
export function useAccountLine(several: boolean, idle = false) {
  const localize = useLocalize();
  return (view: IntegrationAccountView) => {
    const name = accountName(view);
    const active = !idle && !view.disconnecting && view.status === 'active';
    let note = view.status === 'active' ? undefined : localize(STATUS[view.status]);
    /** With one account there is nothing to tell apart, so only several say which one serves. */
    if (active && several && view.defaults.pulls) note = localize('com_ui_integrations_used_pulls');
    if (idle) note = localize('com_ui_pr_account_not_in_use');
    return {
      name,
      note: view.disconnecting ? localize('com_ui_pr_account_disconnecting') : note,
      muted: !active,
      picture: <Picture name={name} avatar={view.account.avatar} dim={!active} />,
    };
  };
}

/**
 * Starts a GitHub sign-in in a popup opened inside the click, so the browser treats it as user
 * initiated. The popup is sent on from the promise, not from mutate callbacks, so closing Settings
 * before the server answers still sends it on (or explains the failure in it). The watch on the
 * sign-in lives outside the component for the same reason.
 */
export function useIntegrationSignIn(privateRepos: boolean) {
  const queryClient = useQueryClient();
  const connect = useConnectIntegrationMutation();
  const [error, setError] = useState<SignInError | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const start = (features: readonly IntegrationFeature[], account?: string) => {
    if (connect.isLoading) return;
    setError(null);
    const popup = window.open('', '_blank');
    if (popup == null) {
      setError('com_ui_pr_account_popup_blocked');
      return;
    }
    popup.opener = null;
    const startedIn = pullRequestSignInSession();
    connect
      .mutateAsync({
        features,
        ...(privateRepos ? { privateRepos: true } : {}),
        ...(account != null ? { account } : {}),
      })
      .then(
        (started) => {
          /** Signed out meanwhile, or the popup closed while the server answered: nothing to do. */
          if (startedIn !== pullRequestSignInSession()) {
            popup.close();
            return;
          }
          if (popup.closed) return;
          popup.location.href = started.url;
          watchIntegrationSignIn(queryClient, {
            ...started,
            startedIn,
            events: features.includes('events'),
          });
        },
        () => {
          if (!mounted.current) {
            popup.location.href = `${apiBaseUrl()}/oauth/error?error=connect_failed`;
            return;
          }
          popup.close();
          setError('com_ui_pr_account_connect_error');
        },
      );
  };

  return { start, privateRepos, busy: connect.isLoading, error };
}

/**
 * An account's actions: Reconnect for one that must sign in again, "Use instead" for one of
 * several that pull requests are not looked up with, and Disconnect, which asks first and says
 * what stops.
 */
export function AccountActions({
  account,
  labelId,
  connection,
  signIn,
  features,
}: {
  account: IntegrationAccountView;
  /** The element that names the account, so each button says which one it is for. */
  labelId: string;
  /** The event connection the account backs, whose usage the confirmation counts. */
  connection?: string;
  signIn: ReturnType<typeof useIntegrationSignIn>;
  features: readonly IntegrationFeature[];
}) {
  const localize = useLocalize();
  const id = useId();
  const signingIn = usePendingSetup(account.flowId);
  const { create } = useEventTokenMutations();
  const choose = useDefaultIntegrationMutation();
  const disconnect = useDisconnectIntegrationMutation();
  const [confirming, setConfirming] = useState(false);
  const disconnectRef = useRef<HTMLButtonElement>(null);
  if (account.disconnecting) return <Spinner className="size-4" aria-hidden="true" />;
  const name = accountName(account);
  const active = account.status === 'active';
  /** Re-consent keeps the account's own features, where the deployment still offers them. */
  const again = features.filter((one) => account.features[one]);
  return (
    <>
      {active && again.includes('pulls') && !account.defaults.pulls && (
        <Button
          id={`${id}-use`}
          type="button"
          variant="ghost"
          size="sm"
          aria-labelledby={`${id}-use ${labelId}`}
          disabled={choose.isLoading}
          aria-busy={choose.isLoading}
          onClick={() => choose.mutate(account.id)}
        >
          {localize('com_ui_integrations_use_instead')}
        </Button>
      )}
      {choose.isError && (
        <Alert variant="error">{localize('com_ui_integrations_default_error')}</Alert>
      )}
      {active && !signingIn && connection == null && again.includes('events') && (
        <Button
          id={`${id}-events`}
          type="button"
          variant="ghost"
          size="sm"
          aria-labelledby={`${id}-events ${labelId}`}
          disabled={create.isLoading}
          aria-busy={create.isLoading}
          onClick={() => create.mutate({ integration: account.id })}
        >
          {create.isLoading && <Spinner className="size-4" aria-hidden="true" />}
          {localize('com_ui_integrations_enable_events')}
        </Button>
      )}
      {create.isError && <Alert variant="error">{localize('com_ui_events_error')}</Alert>}
      {(!active || signIn.privateRepos) && again.length > 0 && (
        <Button
          type="button"
          variant={active ? 'outline' : 'submit'}
          size="sm"
          disabled={signIn.busy}
          aria-busy={signIn.busy}
          aria-label={localize('com_ui_integrations_account_reconnect_aria', { 0: name })}
          onClick={() => signIn.start(again, account.id)}
        >
          {signIn.busy && <Spinner className="size-4" aria-hidden="true" />}
          {localize('com_ui_integrations_account_reconnect')}
        </Button>
      )}
      <Button
        ref={disconnectRef}
        type="button"
        variant="outline"
        size="sm"
        aria-label={localize('com_ui_pr_account_disconnect_aria', { 0: name })}
        onClick={() => setConfirming(true)}
      >
        {localize('com_ui_pr_account_disconnect')}
      </Button>
      <Confirm
        open={confirming}
        triggerRef={disconnectRef}
        connection={connection}
        title={localize('com_ui_pr_account_disconnect_title', { 0: name })}
        action={localize('com_ui_pr_account_disconnect')}
        pending={disconnect.isLoading}
        error={disconnect.isError ? localize('com_ui_pr_account_disconnect_error') : undefined}
        onOpenChange={(next) => {
          setConfirming(next);
          disconnect.reset();
        }}
        onConfirm={() => disconnect.mutate(account.id, { onSuccess: () => setConfirming(false) })}
      />
    </>
  );
}

/** The empty place of an account, while the user has none: not connected yet, or signing in. */
export function NoAccount({
  provider,
  signIn,
  onStart,
}: {
  /** The provider's name. */
  provider: string;
  signIn: ReturnType<typeof useIntegrationSignIn>;
  onStart: () => void;
}) {
  const localize = useLocalize();
  const open = useSignInOpen('account');
  return (
    <Line
      live
      muted
      picture={<Blank busy={open} />}
      name={
        open
          ? localize('com_ui_integrations_finish_sign_in', { 0: provider })
          : localize('com_ui_pr_account_not_connected')
      }
    >
      <Button
        type="button"
        variant={open ? 'outline' : 'submit'}
        size="sm"
        disabled={signIn.busy}
        aria-busy={signIn.busy}
        aria-label={open ? undefined : localize('com_ui_pr_account_connect_aria', { 0: provider })}
        onClick={onStart}
      >
        {signIn.busy && <Spinner className="size-4" aria-hidden="true" />}
        {localize(open ? 'com_ui_integrations_start_again' : 'com_ui_pr_account_connect')}
      </Button>
    </Line>
  );
}
