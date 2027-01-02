import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { apiBaseUrl } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Gitlab, Unplug } from 'lucide-react';
import {
  Alert,
  Button,
  Chip,
  ErrorCard,
  OGDialog,
  OGDialogTemplate,
  OGDialogTrigger,
  GithubIcon,
  Skeleton,
  Spinner,
} from '@librechat/client';
import type { PullRequestProvider } from 'librechat-data-provider';
import type { ComponentType, MutableRefObject } from 'react';
import type { TranslationKeys } from '~/hooks';
import {
  useGetStartupConfig,
  usePullRequestConnectionQuery,
  useConnectPullRequestAccountMutation,
  useDisconnectPullRequestAccountMutation,
  useSignInOpen,
  watchPullRequestSignIn,
  pullRequestSignInSession,
} from '~/data-provider';
import { CompactStatusDot } from '~/components/MCP/MCPServerStatusIcon';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { Blank, Line, Picture } from './Place';
import { useLocalize } from '~/hooks';

export const PROVIDERS: Record<
  PullRequestProvider,
  { Icon: ComponentType<{ className?: string }>; name: TranslationKeys }
> = {
  github: { Icon: GithubIcon, name: 'com_ui_pr_provider_github' },
  gitlab: { Icon: Gitlab, name: 'com_ui_pr_provider_gitlab' },
  bitbucket: { Icon: ExternalLink, name: 'com_ui_pr_provider_bitbucket' },
};

/** A grant whose app the server no longer has, so no provider is named for it. */
const UNNAMED_PROVIDER: (typeof PROVIDERS)[PullRequestProvider] = {
  Icon: ExternalLink,
  name: 'com_ui_settings_label_pull_request_account',
};

/**
 * Whether focus went with a removed button: to the page, or to the dialog holding the row, where
 * a dialog's focus trap puts it.
 */
export function focusLost(anchor: Element | null | undefined): boolean {
  const active = document.activeElement;
  return (
    active == null ||
    active === document.body ||
    (anchor != null && active === anchor.closest('[role="dialog"]'))
  );
}

type ConnectError = 'com_ui_pr_account_connect_error' | 'com_ui_pr_account_popup_blocked';

/** How long a started sign-in is watched for when the server does not say how long it lasts. */
const DEFAULT_CONNECT_FLOW_SECONDS = 10 * 60;

/**
 * The user's own account for pull request lookups. One row for the provider the operator
 * configured: the status, and a single action to connect or disconnect it. The action button is
 * swapped as the state changes, so focus is carried over to whichever button replaces it.
 */
export default function ConnectedAccounts({
  compact = false,
  connectedOnly = false,
  onManage,
  connectRef,
  managing = false,
}: {
  compact?: boolean;
  /** Lists a connected account only, where another row offers connecting. */
  connectedOnly?: boolean;
  onManage?: () => void;
  connectRef?: MutableRefObject<HTMLButtonElement | null>;
  managing?: boolean;
}) {
  const localize = useLocalize();
  const rowId = useId();
  const { data: startupConfig } = useGetStartupConfig();
  const queryClient = useQueryClient();
  const status = usePullRequestConnectionQuery();
  const signingIn = useSignInOpen('pulls');
  const connectMutation = useConnectPullRequestAccountMutation();
  const disconnectMutation = useDisconnectPullRequestAccountMutation();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [connectError, setConnectError] = useState<ConnectError | null>(null);
  const [disconnectFailed, setDisconnectFailed] = useState(false);
  const actionRef = useRef<HTMLButtonElement | null>(null);
  const groupRef = useRef<HTMLDivElement | null>(null);
  /** Where focus goes when a disconnect removes the row along with its trigger. */
  const fallbackRef = useRef<HTMLElement | null>(null);
  const keepFocus = useRef(false);
  /** Whether the row is still shown, so a failure after Settings closed is reported elsewhere. */
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      /** A status that hides the row while a handoff is armed takes the focused button with it. */
      if (keepFocus.current) {
        const fallback = fallbackRef.current;
        setTimeout(() => {
          if (focusLost(fallback)) {
            fallback?.focus();
          }
        }, 0);
      }
    };
  }, []);

  /**
   * Callback ref, so a replacement button takes focus as it mounts after an action, but only
   * when the button it replaced took focus away with it.
   */
  const bindAction = useCallback((button: HTMLButtonElement | null) => {
    actionRef.current = button;
    if (button == null || !keepFocus.current) {
      return;
    }
    keepFocus.current = false;
    if (focusLost(button)) {
      button.focus();
    }
  }, []);

  const bindConnect = useCallback(
    (button: HTMLButtonElement | null) => {
      if (connectRef) connectRef.current = button;
      bindAction(button);
    },
    [connectRef, bindAction],
  );

  /** A disconnect that failed may still have ended the connection: once the status read after it
   *  says so, the confirmation closes as on success, and focus moves on the same way. */
  const disconnected = status.data?.connected === false;
  useEffect(() => {
    if (!confirmOpen || !disconnectFailed || !disconnected) {
      return;
    }
    keepFocus.current = true;
    setConfirmOpen(false);
    setDisconnectFailed(false);
  }, [confirmOpen, disconnectFailed, disconnected]);

  /**
   * The server is the authority: an app it no longer has is nothing to connect to, and once the
   * status loads its provider is the one a connection goes to, whatever the cached startup says.
   * A grant still stored stays removable after the app is turned off, or turning it back on would
   * revive it.
   */
  const revocable = status.data?.connected === true;
  /** A grant whose app is turned off: kept until removed, but no lookup uses it. */
  const unused = revocable && status.data?.configured === false;
  /** The startup config only until the status loads: after that a grant whose app is gone may
   *  belong to any provider, so the row names it only as an account. */
  const provider = status.data != null ? status.data.provider : startupConfig?.pullRequestsConnect;

  const refetchStatus = (options: { cancelRefetch: boolean }) => {
    keepFocus.current = true;
    /** Taken before the request: an answer that the app is gone hides this row, Retry with it. */
    const fallback = groupRef.current?.closest<HTMLElement>('[role="tabpanel"], [role="dialog"]');
    return status.refetch(options).then((result) => {
      if (result.isError) {
        keepFocus.current = false;
      }
      /** After React has applied the answer: move focus left behind by the unmounted Retry button. */
      setTimeout(() => {
        if (groupRef.current == null) {
          keepFocus.current = false;
          if (focusLost(fallback)) {
            fallback?.focus();
          }
          return;
        }
        if (!keepFocus.current) {
          return;
        }
        keepFocus.current = false;
        const target = actionRef.current?.isConnected ? actionRef.current : fallback;
        if (target != null && focusLost(target)) {
          target.focus();
        }
      }, 0);
      return result;
    });
  };
  const statusFailure = useQueryFailure(
    { ...status, refetch: refetchStatus },
    provider ?? undefined,
  );

  if (!revocable && (connectedOnly || provider == null || status.data?.configured === false)) {
    return null;
  }

  const { Icon, name: nameKey } = provider != null ? PROVIDERS[provider] : UNNAMED_PROVIDER;
  const name = localize(nameKey);
  const account = status.data?.account;
  const login = account?.login ?? account?.name;
  const expired = status.data?.expired === true;
  const labelId = `${rowId}-label`;
  const descriptionId = `${rowId}-description`;

  const connect = () => {
    if (connectMutation.isLoading) {
      return;
    }
    setConnectError(null);
    /** Opened inside the click so the browser treats it as user initiated. */
    const popup = window.open('', '_blank');
    if (popup == null) {
      setConnectError('com_ui_pr_account_popup_blocked');
      return;
    }
    popup.opener = null;
    /**
     * The promise, not `mutate` callbacks, so the window opened in the click is still sent to the
     * sign-in page (or closed) when Settings is closed before the server answers. The watch on the
     * sign-in lives outside this row for the same reason.
     */
    const startedIn = pullRequestSignInSession();
    connectMutation.mutateAsync().then(
      ({ url, expiresInSeconds, flowId }) => {
        /** Signed out meanwhile: the sign-in belongs to a session that is over. */
        if (startedIn !== pullRequestSignInSession()) {
          popup.close();
          return;
        }
        /**
         * Closed while the server answered: the user cancelled, and nothing will sign in. Still the
         * blank page this window opened, so unlike after navigating, `closed` can be trusted here.
         */
        if (popup.closed) {
          return;
        }
        popup.location.href = url;
        keepFocus.current = true;
        watchPullRequestSignIn(queryClient, {
          startedIn,
          flowId,
          expiresAt: Date.now() + (expiresInSeconds ?? DEFAULT_CONNECT_FLOW_SECONDS) * 1000,
        });
      },
      () => {
        /** With Settings closed the row cannot explain the failure, so the window it opened does,
         *  on the sign-in error page. */
        if (!mounted.current) {
          popup.location.href = `${apiBaseUrl()}/oauth/error?error=connect_failed`;
          return;
        }
        popup.close();
        setConnectError('com_ui_pr_account_connect_error');
      },
    );
  };

  const disconnect = () => {
    setDisconnectFailed(false);
    /** Taken before the request: removing a grant whose app is off removes this row too. */
    fallbackRef.current =
      groupRef.current?.closest<HTMLElement>('[role="tabpanel"], [role="dialog"]') ?? null;
    disconnectMutation.mutate(undefined, {
      onSuccess: () => {
        keepFocus.current = true;
        setConfirmOpen(false);
      },
      onError: () => setDisconnectFailed(true),
    });
  };

  let statusContent: JSX.Element | null =
    statusFailure != null && status.data == null ? null : (
      <Chip tone="neutral" leading={<Spinner className="shrink-0" size={12} aria-hidden="true" />}>
        {localize('com_ui_pr_account_checking')}
      </Chip>
    );
  let action: JSX.Element | null =
    statusFailure != null && status.data == null ? null : (
      <Skeleton className="h-8 w-24 rounded-lg" aria-hidden="true" />
    );

  if (status.data?.connected === true) {
    statusContent = unused ? (
      <Chip
        tone="neutral"
        leading={
          <CompactStatusDot
            isInitializing={false}
            serverStatus={{ connectionState: 'disconnected', requiresOAuth: false }}
          />
        }
      >
        {localize('com_ui_pr_account_not_in_use')}
      </Chip>
    ) : (
      <Chip
        tone="success"
        leading={
          <CompactStatusDot
            isInitializing={false}
            serverStatus={{ connectionState: 'connected', requiresOAuth: false }}
          />
        }
      >
        {localize('com_ui_pr_account_connected')}
      </Chip>
    );
    action = (
      <OGDialogTrigger asChild>
        <Button
          ref={bindAction}
          type="button"
          variant="outline"
          size="sm"
          aria-label={localize('com_ui_pr_account_disconnect_aria', { 0: name })}
        >
          {managing && <Unplug className="size-4" aria-hidden />}
          {localize('com_ui_pr_account_disconnect')}
        </Button>
      </OGDialogTrigger>
    );
  } else if (status.data != null) {
    /** No badge for the resting state; the status region still announces it. */
    statusContent = <span className="sr-only">{localize('com_ui_pr_account_not_connected')}</span>;
    let ariaLabel: string | undefined = localize('com_ui_pr_account_connect_aria', { 0: name });
    let label = localize('com_ui_pr_account_connect');
    if (signingIn) {
      ariaLabel = undefined;
      label = localize('com_ui_integrations_start_again');
    } else if (expired) {
      ariaLabel = localize('com_ui_integrations_account_reconnect_aria', { 0: login ?? name });
      label = localize('com_ui_integrations_account_reconnect');
    }
    action = (
      <Button
        ref={bindConnect}
        type="button"
        variant={signingIn ? 'outline' : 'submit'}
        size="sm"
        aria-label={ariaLabel}
        aria-busy={connectMutation.isLoading}
        aria-disabled={connectMutation.isLoading}
        onClick={connect}
      >
        {connectMutation.isLoading && <Spinner className="size-4" aria-hidden="true" />}
        {connectMutation.isLoading ? localize('com_ui_pr_account_connecting') : label}
      </Button>
    );
  }

  /** The row in the provider's own window: the account itself, or its empty place. */
  const line = () => {
    const known = login ?? localize('com_ui_integrations_connected_to', { 0: name });
    const tile = (
      <span
        className="bg-surface-tertiary text-text-primary flex size-8 shrink-0 items-center justify-center rounded-full"
        aria-hidden="true"
      >
        <Icon className="size-4" />
      </span>
    );
    const picture = (dim: boolean) =>
      login != null ? <Picture name={login} avatar={account?.avatar} dim={dim} /> : tile;
    if (revocable) {
      const note = unused ? localize('com_ui_pr_account_not_in_use') : undefined;
      return { picture: picture(unused), name: known, note, muted: login == null };
    }
    if (status.data == null) {
      return { picture: <Blank busy />, name: localize('com_ui_pr_account_checking'), muted: true };
    }
    if (signingIn) {
      const finish = localize('com_ui_integrations_finish_sign_in', { 0: name });
      return { picture: <Blank busy />, name: finish, muted: true };
    }
    if (expired) {
      const ended = localize('com_ui_integrations_sign_in_expired');
      return login != null
        ? { picture: picture(true), name: login, note: ended, muted: true }
        : { picture: tile, name: ended, muted: true };
    }
    return { picture: <Blank />, name: localize('com_ui_pr_account_not_connected'), muted: true };
  };

  const loadErrorCard = statusFailure != null && (
    <ErrorCard
      inline={compact}
      message={localize(
        compact ? 'com_ui_integrations_account_error' : 'com_ui_pr_account_status_error',
      )}
      manualRetryFailed={statusFailure.manualRetryFailed}
      action={retryAction(statusFailure, localize('com_ui_retry'))}
    />
  );

  const compactRow = () =>
    managing && revocable ? (
      <div className="flex justify-end">{action}</div>
    ) : (
      <Line live healthy={revocable ? !unused && statusFailure == null : undefined} {...line()}>
        {revocable && onManage ? (
          <Button
            ref={bindConnect}
            variant="outline"
            size="sm"
            onClick={onManage}
            aria-label={localize('com_ui_manage_var', { 0: login ?? name })}
          >
            {localize('com_ui_manage')}
          </Button>
        ) : (
          action
        )}
      </Line>
    );
  return (
    <OGDialog
      open={confirmOpen}
      onOpenChange={(open) => {
        /** A disconnect already sent cannot be taken back, so it is not dismissed mid-request. */
        if (!open && disconnectMutation.isLoading) {
          return;
        }
        /** Dismissed after a failed disconnect whose status read is still out: that read may
         *  replace or hide the trigger focus returns to, so the handoff stays armed. */
        if (!open && disconnectFailed) {
          keepFocus.current = true;
        }
        setConfirmOpen(open);
        setDisconnectFailed(false);
      }}
    >
      <div
        ref={groupRef}
        role="group"
        aria-label={compact ? name : undefined}
        aria-labelledby={compact ? undefined : labelId}
        aria-describedby={compact ? undefined : descriptionId}
        aria-busy={status.isLoading && statusFailure == null}
        className="flex flex-col gap-3"
      >
        {compact ? (
          (status.data != null || statusFailure == null) && compactRow()
        ) : (
          <div className="flex items-center gap-3">
            <span
              className="border-border-light bg-surface-secondary text-text-primary flex size-10 shrink-0 items-center justify-center rounded-lg border"
              aria-hidden="true"
            >
              <Icon className="size-5" />
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              {/** The status sits beside the name, not in the row, so the description keeps the
               *  column's width on a phone. */}
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <p id={labelId} className="text-text-primary text-sm font-medium">
                  {name}
                </p>
                {statusContent != null && <div role="status">{statusContent}</div>}
              </div>
              <p id={descriptionId} className="text-text-secondary text-xs">
                {localize(
                  unused ? 'com_ui_pr_account_unused_description' : 'com_ui_pr_account_description',
                )}
              </p>
            </div>
            {action != null && <div className="shrink-0">{action}</div>}
          </div>
        )}
        {loadErrorCard}
        {connectError != null && <Alert variant="error">{localize(connectError)}</Alert>}
      </div>

      <OGDialogTemplate
        title={localize('com_ui_pr_account_disconnect_title', { 0: name })}
        description={localize('com_ui_pr_account_disconnect_description')}
        className="max-w-md"
        footerClassName="justify-between"
        mainClassName={disconnectFailed ? undefined : 'hidden'}
        cancelDisabled={disconnectMutation.isLoading}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const action = actionRef.current ?? connectRef?.current;
          if (action?.isConnected === true) {
            action.focus();
          } else {
            fallbackRef.current?.focus();
          }
        }}
        main={
          disconnectFailed ? (
            <Alert variant="error">{localize('com_ui_pr_account_disconnect_error')}</Alert>
          ) : null
        }
        selection={
          <Button
            type="button"
            variant="destructive"
            aria-label={localize('com_ui_pr_account_disconnect')}
            aria-busy={disconnectMutation.isLoading}
            disabled={disconnectMutation.isLoading}
            onClick={disconnect}
          >
            {disconnectMutation.isLoading && <Spinner className="size-4" aria-hidden="true" />}
            {localize(
              disconnectMutation.isLoading
                ? 'com_ui_pr_account_disconnecting'
                : 'com_ui_pr_account_disconnect',
            )}
          </Button>
        }
      />
    </OGDialog>
  );
}
