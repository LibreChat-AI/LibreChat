import { useId, useEffect, useRef, useState } from 'react';
import { ExternalLink, Unplug } from 'lucide-react';
import { apiBaseUrl } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Spinner, Dropdown } from '@librechat/client';
import type {
  AdminConnection,
  IntegrationAccountView,
  IntegrationFeature,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import {
  watchIntegrationSignIn,
  usePendingSetup,
  useConnectIntegrationMutation,
  useDisconnectIntegrationMutation,
  useDefaultIntegrationMutation,
} from '~/data-provider/Integrations';
import { watchOAuthSettlements } from '~/data-provider/PullRequest/signIn';
import { Picture, Line, Notice } from '~/components/Nav/Settings/Place';
import { useEventTokenMutations } from '~/data-provider/Events';
import { pullRequestSignInSession } from '~/data-provider';
import useNotify from '~/components/Channels/useNotify';
import { useLocalize } from '~/hooks';
import { isHeld } from './Follow';
import Confirm from './Confirm';
import { Paused } from './Item';

export type SignInError =
  | 'com_ui_pr_account_connect_error'
  | 'com_ui_pr_account_popup_blocked'
  | 'com_ui_oauth_error_account_mismatch';

export function signInErrorText(
  localize: ReturnType<typeof useLocalize>,
  error: SignInError,
  account?: IntegrationAccountView,
): string {
  if (error !== 'com_ui_oauth_error_account_mismatch') return localize(error);
  const expected = account?.account.login ?? account?.account.name;
  return expected
    ? localize('com_ui_oauth_error_account_mismatch_named', { 0: expected })
    : localize('com_ui_oauth_error_account_mismatch');
}

const STATUS: Record<Exclude<IntegrationAccountView['status'], 'active'>, TranslationKeys> = {
  expired: 'com_ui_integrations_sign_in_expired',
  reconnect: 'com_ui_integrations_account_reconnect_needed',
  missing_permission: 'com_ui_integrations_account_missing_permission',
};

/** How an account is named: its login, as GitHub shows it, else its name or the provider. */
export const accountName = ({ account }: IntegrationAccountView): string =>
  account.login ?? account.name ?? 'GitHub';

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

export function Pulls({ accounts }: { accounts: IntegrationAccountView[] }) {
  const localize = useLocalize();
  const choose = useDefaultIntegrationMutation();
  const notify = useNotify();
  const options = accounts.filter(
    (one) => one.features.pulls && !one.disconnecting && one.status === 'active',
  );
  if (!options.some((one) => !one.defaults.pulls)) return null;
  const label = localize('com_ui_github_pulls');
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      {label}
      <Dropdown
        shape="default"
        ariaLabel={label}
        disabled={choose.isLoading}
        value={options.find((one) => one.defaults.pulls)?.id}
        placeholder={localize('com_ui_select')}
        options={options.map((one) => ({ value: one.id, label: accountName(one) }))}
        onChange={(value) =>
          choose.mutate(value, {
            onError: () => notify.error('com_ui_integrations_default_error'),
            onSuccess: () => notify.success('com_ui_github_updated'),
          })
        }
      />
    </div>
  );
}

/**
 * Starts a GitHub sign-in in a popup opened inside the click, so the browser treats it as user
 * initiated. The popup is sent on from the promise, not from mutate callbacks, so closing Settings
 * before the server answers still sends it on (or explains the failure in it). The watch on the
 * sign-in lives outside the component for the same reason.
 */
export function useIntegrationSignIn(onConnected?: () => void) {
  const queryClient = useQueryClient();
  const connect = useConnectIntegrationMutation();
  const [error, setError] = useState<SignInError | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const notify = useNotify();
  const [waiting, setWaiting] = useState(false);
  const cleanup = useRef<() => void>();
  const attempt = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cleanup.current?.();
    };
  }, []);

  const start = (
    features: readonly IntegrationFeature[],
    account?: string,
    privateRepos = false,
  ) => {
    if (connect.isLoading || waiting) return;
    cleanup.current?.();
    const current = ++attempt.current;
    setError(null);
    setTarget(account ?? null);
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
          // A cancelled request must never send the blank popup to the provider.
          if (current !== attempt.current || startedIn !== pullRequestSignInSession()) {
            popup.close();
            return;
          }
          if (popup.closed) return;
          popup.location.href = started.url;
          if (mounted.current) {
            setWaiting(true);
            const finish = () => {
              cleanup.current?.();
              setWaiting(false);
            };
            const stop = watchOAuthSettlements((result) => {
              if (result.flowId !== started.flowId || pullRequestSignInSession() !== startedIn)
                return;
              finish();
              if (result.outcome === 'succeeded') {
                popup.close();
                setTarget(null);
                onConnected?.();
                notify.success('com_ui_events_connected');
              } else if (result.error === 'access_denied') {
                popup.close();
                setTarget(null);
              } else if (result.error === 'account_mismatch') {
                setError('com_ui_oauth_error_account_mismatch');
              } else setError('com_ui_pr_account_connect_error');
            });
            const timer = setInterval(() => {
              if (popup.closed) {
                clearInterval(timer);
                setWaiting(false);
              }
            }, 250);
            const expiry = setTimeout(finish, started.expiresInSeconds * 1000);
            cleanup.current = () => {
              clearInterval(timer);
              clearTimeout(expiry);
              stop();
            };
          }
          watchIntegrationSignIn(queryClient, {
            ...started,
            startedIn,
            events: features.includes('events'),
          });
        },
        () => {
          if (current !== attempt.current) return popup.close();
          if (!mounted.current) {
            popup.location.href = `${apiBaseUrl()}/oauth/error?error=connect_failed`;
            return;
          }
          popup.close();
          setError('com_ui_pr_account_connect_error');
        },
      );
  };

  const clear = () => {
    attempt.current++;
    cleanup.current?.();
    connect.reset();
    setWaiting(false);
    setError(null);
    setTarget(null);
  };
  return { start, waiting, busy: connect.isLoading || waiting, error, clear, target };
}

export function AccountActions({
  onDone,
  account,
  connection,
}: {
  account: IntegrationAccountView;
  connection?: string;
  onDone?: () => void;
}) {
  const localize = useLocalize();
  const notify = useNotify();
  const disconnect = useDisconnectIntegrationMutation();
  const [confirming, setConfirming] = useState(false);
  const disconnectRef = useRef<HTMLButtonElement>(null);
  const name = accountName(account);
  return (
    <>
      <Button
        ref={disconnectRef}
        type="button"
        variant="outline"
        size="sm"
        aria-label={localize('com_ui_pr_account_disconnect_aria', { 0: name })}
        onClick={() => setConfirming(true)}
      >
        <Unplug className="size-4" aria-hidden />
        {localize(account.disconnectFailed ? 'com_ui_retry' : 'com_ui_pr_account_disconnect')}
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
        onConfirm={() =>
          disconnect.mutate(account.id, {
            onSuccess: (result) => {
              setConfirming(false);
              onDone?.();
              if (!result.pending) notify.success('com_ui_channel_links_disconnected');
            },
          })
        }
      >
        {account.features.pulls && localize('com_ui_pr_account_disconnect_description')}
      </Confirm>
    </>
  );
}

interface RowProps {
  manageId: string;
  account: IntegrationAccountView;
  features: readonly IntegrationFeature[];
  signIn: ReturnType<typeof useIntegrationSignIn>;
  privateOption: boolean;
  idle: boolean;
  connection?: AdminConnection;
  canRetry: boolean;
  reading: boolean;
  busy: boolean;
  onResume?: (connection: AdminConnection, done: () => void) => void;
  onManage: () => void;
}
export function AccountRow(props: RowProps) {
  const { account, features, signIn, privateOption, idle, connection, canRetry, onManage } = props;
  const localize = useLocalize();
  const id = useId();
  const manage = useRef<HTMLButtonElement>(null);
  const { create } = useEventTokenMutations();
  const name = accountName(account);
  const again = features.filter((feature) => account.features[feature]);
  const active = account.status === 'active';
  const { missing = {}, disconnectFailed: failed, scopes = [] } = account;
  const privateAccess = scopes.includes('repo');
  const upgrade = active && !failed && privateOption && !privateAccess && again.length > 0;
  const legacy = account.linked && !account.features.events;
  const signingIn = usePendingSetup(account.flowId);
  const retry = active && !connection && again.includes('events') && canRetry && !signingIn;
  const broken = connection?.hooks?.some((hook) => hook.status === 'failed');
  const permissions = Object.values(missing).flat().join(', ');
  let note;
  if (account.disconnecting) note = localize('com_ui_github_disconnecting');
  else if (idle) note = localize('com_ui_pr_account_not_in_use');
  else if (legacy) note = localize('com_ui_github_legacy');
  else if (account.client === 'oauth_app')
    note = localize(privateAccess ? 'com_ui_github_private' : 'com_ui_github_public');
  const resume = !failed && active && connection && isHeld(connection) && props.onResume;
  let fault;
  if (failed) fault = localize('com_ui_integrations_disconnect_unchanged');
  else if (account.status !== 'active')
    fault = [localize(STATUS[account.status]), permissions].filter(Boolean).join(': ');
  else if (connection?.status === 'suspended') fault = localize('com_ui_integrations_paused');
  else if (retry) fault = localize('com_ui_github_setup_failed');
  const forAccount = !failed && !active && signIn.target === account.id;
  let action: ReactNode = null;
  if (failed) action = <AccountActions account={account} connection={connection?.id} />;
  else if (retry)
    action = (
      <Button
        variant="alert-action"
        size="bare"
        disabled={create.isLoading}
        aria-busy={props.reading}
        aria-disabled={props.reading || create.isLoading}
        onClick={() => !props.reading && create.mutate({ integration: account.id })}
      >
        {create.isLoading && <Spinner className="size-4" />}
        {localize('com_ui_retry')}
      </Button>
    );
  else if (!active) action = <Reconnect account={account} features={again} signIn={signIn} />;
  let message: string | undefined;
  if (forAccount && signIn.error) message = signInErrorText(localize, signIn.error, account);
  else if (create.isError) message = localize('com_ui_events_error');
  const status =
    forAccount && !signIn.error && signIn.waiting ? localize('com_ui_github_waiting') : undefined;
  return (
    <>
      <Line
        id={id}
        healthy={active && !fault && !broken && !idle && !account.disconnecting}
        name={name}
        picture={<Picture name={name} avatar={account.account.avatar} dim={!active} />}
        note={
          <span className="flex flex-wrap items-center gap-x-2">
            {note}
            {!account.disconnecting && upgrade && (
              <Button
                variant="alert-action"
                size="bare-xs"
                disabled={signIn.busy}
                onClick={() => signIn.start(legacy ? features : again, account.id, true)}
              >
                <span className="font-normal">
                  {localize(
                    legacy && features.includes('events')
                      ? 'com_ui_github_upgrade'
                      : 'com_ui_github_add_private',
                  )}
                </span>
                <ExternalLink className="size-3" aria-hidden />
              </Button>
            )}
          </span>
        }
      >
        {account.disconnecting ? (
          <Spinner className="size-4" />
        ) : (
          !failed && (
            <Button
              variant="outline"
              size="sm"
              id={props.manageId}
              aria-label={localize('com_ui_github_manage', { 0: name })}
              ref={manage}
              onClick={onManage}
            >
              {localize('com_ui_manage')}
            </Button>
          )
        )}
      </Line>
      {!account.disconnecting && resume && connection && (
        <Paused
          id={id}
          busy={props.busy}
          onResume={() => resume(connection, () => manage.current?.focus())}
        />
      )}
      {!account.disconnecting && fault && !resume && (
        <Notice text={fault} action={action} message={message} status={status} />
      )}
    </>
  );
}

export function Reconnect({
  account,
  features,
  signIn,
}: Pick<RowProps, 'account' | 'features' | 'signIn'>) {
  const localize = useLocalize();
  if (
    !features.length ||
    account.reason === 'host_changed' ||
    account.disconnecting ||
    account.disconnectFailed
  )
    return null;
  return (
    <Button
      type="button"
      variant="alert-action"
      size="bare"
      disabled={signIn.busy}
      onClick={() => signIn.start(features, account.id)}
    >
      {localize('com_ui_integrations_account_reconnect')}
      <ExternalLink className="size-3" aria-hidden />
    </Button>
  );
}
