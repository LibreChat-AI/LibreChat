import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { MutationKeys, QueryKeys, dataService } from 'librechat-data-provider';
import { Button, OGDialog, OGDialogTemplate, Spinner } from '@librechat/client';
import type { Outcome } from './slack/setup/steps';
import { watchOAuthSettlements } from '~/data-provider/PullRequest/signIn';
import { useSlackWorkspaces } from './useSlackWorkspaces';
import { channelErrorLabel } from '~/utils/channelErrors';
import { oauthErrorKey } from '~/components/OAuth/reason';
import SettingsRow from '~/components/Nav/Settings/Row';
import { useAuthContext, useLocalize } from '~/hooks';
import Manage, { connected } from './slack/Manage';
import ProviderIcon from './links/ProviderIcon';
import { ErrorCard } from '~/components/ui';
import useNotify from './useNotify';
import Hint from './links/Hint';

type ConnectionAttempt = {
  workspaceId?: string;
  appId?: string;
  popup: Window | null;
  flowId?: string;
  cancelling: boolean;
  stopWatch?: () => void;
};

const connectionTitles = {
  pending: 'com_ui_slack_connecting',
  cancelling: 'com_ui_slack_connecting',
  closed: 'com_ui_slack_popup_closed',
} as const;

const POPUP_POLL_MS = 500;
/** A finished sign-in lands on a page that severs or closes the popup just before it settles. */
const POPUP_CLOSED_GRACE_MS = 1000;

type Props = {
  hint?: 'dialog' | 'row';
  /** Lets a host that lists Slack only while it has something to offer keep an open dialog. */
  onOpenChange?: (open: boolean) => void;
};

/** Org installations and personal identity links deliberately have separate ownership. */
export default function Workspaces({ hint = 'dialog', onOpenChange }: Props) {
  const { user } = useAuthContext();
  if (!user) return null;
  const principalKey = JSON.stringify([user.tenantId ?? '_', user.id]);
  return (
    <OwnedWorkspaces
      hint={hint}
      key={principalKey}
      principalKey={principalKey}
      onOpenChange={onOpenChange}
    />
  );
}

function OwnedWorkspaces({
  principalKey,
  hint = 'dialog',
  onOpenChange,
}: Props & { principalKey: string }) {
  const localize = useLocalize();
  const id = useId();
  const client = useQueryClient();
  const notify = useNotify();
  /** The settlement watch reads this: it cancels the flow when it restarts, so a language change
   *  must not restart it. */
  const reporter = useRef(notify);
  reporter.current = notify;
  const [connection, setConnection] = useState<'pending' | 'closed' | 'cancelling' | null>(null);
  /** Finished connections; the dialog goes back to its first page at each one. */
  const [connections, setConnections] = useState(0);
  /** How the last attempt ended without a connection; the setup says it in its step. */
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [open, setOpen] = useState(false);
  const manageRef = useRef<HTMLButtonElement | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const attempt = useRef<ConnectionAttempt | null>(null);
  const connectionTrigger = useRef<HTMLElement | null>(null);
  const deadline = useRef<ReturnType<typeof setTimeout>>();
  const mounted = useRef(true);
  const refresh = useCallback(
    () =>
      Promise.all([
        client.invalidateQueries([QueryKeys.slackWorkspaces, principalKey]),
        client.invalidateQueries([QueryKeys.slackApps, principalKey]),
        client.invalidateQueries([QueryKeys.agentChannels]),
      ]),
    [client, principalKey],
  );
  const status = useSlackWorkspaces(principalKey);
  const connect = useMutation({
    mutationKey: [MutationKeys.slackWorkspaces, principalKey, 'connect'],
    mutationFn: (input: { workspaceId?: string; appId?: string }) =>
      dataService.connectSlackWorkspace(input.workspaceId, input.appId),
  });
  const cancel = useMutation({
    mutationKey: [MutationKeys.slackWorkspaces, principalKey, 'cancel'],
    mutationFn: (flowId: string) => dataService.cancelSlackWorkspaceInstall(flowId),
  });

  const finish = () => {
    clearTimeout(deadline.current);
    attempt.current?.stopWatch?.();
    attempt.current?.popup?.close();
    attempt.current = null;
    setConnection(null);
  };

  /** Ends the server's flow. False when it has none yet, or could not be ended. */
  const retireAttempt = async (current: ConnectionAttempt) => {
    current.cancelling = true;
    current.stopWatch?.();
    current.popup?.close();
    clearTimeout(deadline.current);
    setConnection('cancelling');
    if (!current.flowId) return false;
    try {
      await cancel.mutateAsync(current.flowId);
      if (!mounted.current || attempt.current !== current) return false;
      current.flowId = undefined;
      return true;
    } catch {
      return false;
    }
  };

  /** The failed flow expires on its own if the server cannot be told to drop it. */
  const failAttempt = async (current: ConnectionAttempt) => {
    await retireAttempt(current);
    if (!mounted.current || attempt.current !== current) return;
    finish();
    const { appId, workspaceId } = current;
    setOutcome({ appId, workspaceId, key: 'com_ui_slack_connect_failed', tone: 'error' });
    notify.error('com_ui_slack_connect_failed');
    /* The app or the right to use it may be what failed: read both again. */
    void refresh();
  };

  const cancelled = () => {
    const current = attempt.current;
    finish();
    if (current) {
      const { appId, workspaceId } = current;
      setOutcome({ appId, workspaceId, key: 'com_ui_slack_install_cancelled', tone: 'info' });
    }
    notify.info('com_ui_slack_connection_cancelled');
    void refresh();
  };

  useEffect(() => {
    mounted.current = true;
    const stopSettlements = watchOAuthSettlements((data) => {
      const current = attempt.current;
      if (!current?.flowId || data.flowId !== current.flowId) return;
      clearTimeout(deadline.current);
      current.stopWatch?.();
      current.flowId = undefined;
      current.popup?.close();
      attempt.current = null;
      setConnection(null);
      if (data.outcome === 'failed') {
        const code = typeof data.error === 'string' ? data.error : '';
        const { appId, workspaceId } = current;
        /* Cancel on Slack's own page is the person's choice, not a failure. */
        if (code === 'access_denied') {
          setOutcome({ appId, workspaceId, key: 'com_ui_slack_install_cancelled', tone: 'info' });
          reporter.current.info('com_ui_slack_connection_cancelled');
        } else {
          const reason = oauthErrorKey(code);
          const key =
            reason === 'com_ui_oauth_error_generic' ? 'com_ui_slack_connect_failed' : reason;
          setOutcome({ appId, workspaceId, key, tone: 'error' });
          reporter.current.error(key);
        }
      } else {
        setConnections((count) => count + 1);
        reporter.current.success(
          current.workspaceId ? 'com_ui_slack_reconnected_toast' : 'com_ui_slack_connected_toast',
        );
      }
      void client.cancelQueries([QueryKeys.slackWorkspaces, principalKey]).then(() => refresh());
    });
    return () => {
      mounted.current = false;
      clearTimeout(deadline.current);
      stopSettlements();
      const current = attempt.current;
      attempt.current = null;
      current?.stopWatch?.();
      current?.popup?.close();
      if (current?.flowId)
        void dataService.cancelSlackWorkspaceInstall(current.flowId).catch(() => {});
    };
  }, [client, principalKey, refresh]);

  /**
   * A closed popup asks before retiring the install: app.slack.com and some SSO pages send COOP
   * same-origin, which makes a still-open popup read as closed. The settlement watch stays on, so a
   * sign-in finished there still lands. Asks once per attempt.
   */
  const watchPopup = (current: ConnectionAttempt) => {
    let grace: ReturnType<typeof setTimeout> | undefined;
    const poll = setInterval(() => {
      if (!current.popup?.closed) return;
      clearInterval(poll);
      grace = setTimeout(() => {
        if (attempt.current !== current || !current.flowId || current.cancelling) return;
        setConnection((state) => (state === 'pending' ? 'closed' : state));
      }, POPUP_CLOSED_GRACE_MS);
    }, POPUP_POLL_MS);
    current.stopWatch = () => {
      clearInterval(poll);
      clearTimeout(grace);
    };
  };

  const start = (workspaceId?: string, appId?: string) => {
    /* A second press before the page says it is busy must not open a second window. */
    if (attempt.current) return;
    const popup = window.open('', '_blank');
    setOutcome(null);
    if (!popup) {
      setOutcome({ appId, workspaceId, key: 'com_ui_slack_popup_blocked', tone: 'error' });
      notify.error('com_ui_slack_popup_blocked');
      return;
    }
    popup.opener = null;
    connectionTrigger.current = document.activeElement as HTMLElement | null;
    connect.reset();
    cancel.reset();
    setConnection('pending');
    const current: ConnectionAttempt = { workspaceId, appId, popup, cancelling: false };
    attempt.current = current;
    connect.mutateAsync({ workspaceId, appId }).then(
      async (result) => {
        if (!mounted.current || attempt.current !== current) {
          current.popup?.close();
          void dataService.cancelSlackWorkspaceInstall(result.flowId).catch(() => {});
          return;
        }
        current.flowId = result.flowId;
        if (current.cancelling) {
          /* The popup never got the address, so nothing can finish this flow: it is cancelled
             even when the server cannot be told to drop it, and it expires there. */
          await retireAttempt(current);
          if (mounted.current && attempt.current === current) cancelled();
          return;
        }
        let destination: URL | undefined;
        try {
          destination = new URL(result.url);
        } catch {
          // Treat malformed and foreign destinations as failed attempts.
        }
        if (
          current.popup?.closed ||
          destination?.origin !== 'https://slack.com' ||
          destination?.pathname !== '/oauth/v2/authorize'
        ) {
          void failAttempt(current);
          return;
        }
        deadline.current = setTimeout(() => {
          if (attempt.current !== current) return;
          void failAttempt(current);
          void refresh();
        }, result.expiresInSeconds * 1000);
        // The SPA shell sends COOP same-origin-allow-popups, so popup.closed stays readable on slack.com.
        if (current.popup) current.popup.location.href = result.url;
        watchPopup(current);
      },
      (error) => {
        current.popup?.close();
        if (!mounted.current || attempt.current !== current) return;
        if (current.cancelling) {
          cancelled();
          return;
        }
        finish();
        const key = channelErrorLabel(error, 'com_ui_slack_workspaces_error');
        const shown = key === 'com_ui_slack_workspaces_error' ? 'com_ui_slack_connect_failed' : key;
        setOutcome({ appId, workspaceId, key: shown, tone: 'error' });
        notify.error(shown);
        void refresh();
      },
    );
  };

  const dismiss = useCallback(() => setOutcome(null), []);

  const dismissConnection = async () => {
    const current = attempt.current;
    if (!current || connection === 'cancelling') return;
    if (!current.flowId && !connect.isLoading) {
      cancelled();
      return;
    }
    /* With no flow yet, the answer to the request ends the attempt. */
    const pending = !current.flowId;
    if (await retireAttempt(current)) cancelled();
    else if (!pending && mounted.current && attempt.current === current) {
      current.cancelling = false;
      setConnection('closed');
      notify.error('com_ui_slack_cancel_failed');
    }
  };

  const show = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };

  const first = status.data?.pages[0];
  const workspaces = status.data?.pages.flatMap((page) => page.workspaces) ?? [];
  /* With nothing to set up here there is no row; an open dialog is left to say why. */
  const nothing =
    first != null &&
    workspaces.length === 0 &&
    (!first.configured || (!first.canManage && !status.hasNextPage));
  if (!open && nothing) return null;
  const busy = connection !== null || connect.isLoading || cancel.isLoading;
  const count = new Set(
    workspaces
      .filter((workspace) => workspace.status === 'active')
      .map((workspace) => workspace.teamId),
  ).size;
  /* Set up is for whoever may connect a workspace; anyone else opens the same dialog to read it. */
  const setsUp = count === 0 && first?.configured === true && first.canManage;
  let description = localize('com_ui_loading');
  /* A failed load says so below the row, so the row stops claiming to load. */
  if (first || status.isError) description = localize('com_ui_slack_row_description');
  if (count > 0)
    description = localize(
      status.hasNextPage ? 'com_ui_slack_connected_partial' : 'com_ui_slack_connected_count',
      { count },
    );
  const connectionBody =
    connection === 'closed' ? (
      <p role="status" className="text-text-secondary text-sm">
        {localize('com_ui_slack_popup_closed_description')}
      </p>
    ) : (
      <div role="status" className="text-text-secondary flex items-center gap-3 text-sm">
        <Spinner className="size-5 shrink-0" aria-hidden="true" />
        <p>
          {localize(
            connection === 'cancelling'
              ? 'com_ui_slack_connection_cancelling'
              : 'com_ui_slack_workspaces_waiting',
          )}
        </p>
      </div>
    );
  return (
    <>
      {hint === 'row' && first && connected(workspaces, first.configured) && (
        <Hint provider="slack" />
      )}
      <section aria-labelledby={`${id}-title`}>
        <SettingsRow
          heading="h3"
          id={`${id}-title`}
          icon={<ProviderIcon provider="slack" />}
          label={localize('com_ui_slack_workspaces_title')}
          description={description}
        >
          <Button
            ref={manageRef}
            variant="outline"
            disabled={status.isLoading}
            onClick={() => show(true)}
          >
            {localize(setsUp ? 'com_ui_slack_setup' : 'com_ui_manage')}
          </Button>
        </SettingsRow>
        {status.isError && (
          <ErrorCard
            className="mt-2"
            message={localize('com_ui_slack_workspaces_load_error')}
            action={{ label: localize('com_ui_retry'), onClick: () => void status.refetch() }}
          />
        )}
        <Manage
          open={open}
          onOpenChange={show}
          triggerRef={manageRef}
          principalKey={principalKey}
          showLink={hint === 'dialog'}
          busy={busy}
          connections={connections}
          outcome={outcome}
          titleRef={titleRef}
          headingRef={headingRef}
          onDismiss={dismiss}
          onInstall={start}
        />
        <OGDialog open={connection !== null} onOpenChange={() => {}} triggerRef={connectionTrigger}>
          <OGDialogTemplate
            className="max-w-md"
            title={localize(connectionTitles[connection ?? 'pending'])}
            showCloseButton={false}
            showCancelButton={false}
            onEscapeKeyDown={(event) => event.preventDefault()}
            onInteractOutside={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              /* A finished connection replaces the page that held the trigger; in the setup
               * the step it led to is what to read next. */
              if (connectionTrigger.current?.isConnected) connectionTrigger.current.focus();
              else if (headingRef.current?.isConnected) headingRef.current.focus();
              else if (titleRef.current?.isConnected) titleRef.current.focus();
              else manageRef.current?.focus();
            }}
            main={connectionBody}
            selection={
              <>
                <Button
                  variant="outline"
                  disabled={connection === 'cancelling'}
                  onClick={() => void dismissConnection()}
                >
                  {localize('com_ui_cancel')}
                </Button>
                {connection === 'closed' && (
                  <Button variant="submit" onClick={() => setConnection('pending')}>
                    {localize('com_ui_slack_keep_waiting')}
                  </Button>
                )}
              </>
            }
          />
        </OGDialog>
      </section>
    </>
  );
}
