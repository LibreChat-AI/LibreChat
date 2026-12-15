import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { MutationKeys, QueryKeys, dataService } from 'librechat-data-provider';
import {
  Alert,
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  OGDialog,
  OGDialogTemplate,
  SlackIcon,
  Spinner,
} from '@librechat/client';
import type { SlackWorkspace } from 'librechat-data-provider';
import type { Tone } from './discord/Icon';
import { watchOAuthSettlements } from '~/data-provider/PullRequest/signIn';
import { ScrollSentinel, ErrorCard } from '~/components/ui';
import { useSlackWorkspaces } from './useSlackWorkspaces';
import { channelErrorLabel } from '~/utils/channelErrors';
import { useAuthContext, useLocalize } from '~/hooks';
import LinkAccount from './links/LinkAccount';
import BotManagers from './BotManagers';
import Loading from './Loading';
import Entry from './Entry';
import Apps from './Apps';

function workspaceStatusLabel(workspace: SlackWorkspace, configured?: boolean) {
  if (workspace.status === 'disconnected') return 'com_ui_slack_workspaces_disconnected';
  if (configured && workspace.missingScopes?.length) return 'com_ui_slack_workspaces_reinstall';
  if (configured) return 'com_ui_slack_workspaces_active';
  return 'com_ui_slack_workspaces_unavailable';
}

type ConnectionAttempt = {
  workspaceId?: string;
  appId?: string;
  popup: Window | null;
  retryPopup?: Window;
  flowId?: string;
  cancelling: boolean;
  stopWatch?: () => void;
};

const connectionTitles = {
  pending: 'com_ui_slack_connecting',
  cancelling: 'com_ui_slack_connecting',
  closed: 'com_ui_slack_popup_closed',
  failed: 'com_ui_slack_connection_failed',
} as const;

const POPUP_POLL_MS = 500;
/** A finished sign-in lands on a page that severs or closes the popup just before it settles. */
const POPUP_CLOSED_GRACE_MS = 1000;

/** Org installations and personal identity links deliberately have separate ownership. */
export default function Workspaces({ showLink = true }: { showLink?: boolean }) {
  const { user } = useAuthContext();
  if (!user) return null;
  const principalKey = JSON.stringify([user.tenantId ?? '_', user.id]);
  return <OwnedWorkspaces showLink={showLink} key={principalKey} principalKey={principalKey} />;
}

function OwnedWorkspaces({ principalKey, showLink }: { principalKey: string; showLink: boolean }) {
  const localize = useLocalize();
  const id = useId();
  const client = useQueryClient();
  const [connection, setConnection] = useState<
    'pending' | 'closed' | 'failed' | 'cancelling' | null
  >(null);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<SlackWorkspace | null>(null);
  const [managing, setManaging] = useState<string | null>(null);
  const actionRef = useRef<HTMLElement | null>(null);
  const workspaceRef = useRef<HTMLElement | null>(null);
  const manageRef = useRef<HTMLButtonElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const settingsRef = useRef<HTMLElement | null>(null);
  const attempt = useRef<ConnectionAttempt | null>(null);
  const popupBlocked = useRef(false);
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
  const retire = useMutation({
    mutationKey: [MutationKeys.slackWorkspaces, principalKey, 'retire'],
    mutationFn: (workspace: SlackWorkspace) =>
      workspace.status === 'disconnected'
        ? dataService.removeSlackWorkspace(workspace.workspaceId, workspace.revision)
        : dataService.disconnectSlackWorkspace(workspace.workspaceId, workspace.revision),
    /* A finished action closes both dialogs at once, and the list catches up behind them. */
    onSuccess: () => {
      setConfirm(null);
      setManaging(null);
      void refresh();
    },
    /* A failed one stays until the list is read again, so a retry carries the current revision. */
    onError: async () => {
      try {
        await refresh();
      } finally {
        setConfirm(null);
      }
    },
  });
  const cancel = useMutation({
    mutationKey: [MutationKeys.slackWorkspaces, principalKey, 'cancel'],
    mutationFn: (flowId: string) => dataService.cancelSlackWorkspaceInstall(flowId),
  });

  const finish = () => {
    clearTimeout(deadline.current);
    attempt.current?.stopWatch?.();
    attempt.current?.popup?.close();
    attempt.current?.retryPopup?.close();
    attempt.current = null;
    setConnection(null);
  };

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
      if (mounted.current && attempt.current === current) {
        current.cancelling = false;
        setConnection('failed');
      }
      return false;
    }
  };

  const failAttempt = async (current: ConnectionAttempt) => {
    await retireAttempt(current);
    if (mounted.current && attempt.current === current) {
      current.cancelling = false;
      setConnection('failed');
    }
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
      if (data.outcome === 'failed') setConnection('failed');
      else {
        attempt.current = null;
        setConnection(null);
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
      current?.retryPopup?.close();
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

  const start = (workspaceId?: string, appId?: string, retry = false, retryPopup?: Window) => {
    if (!retry) connectionTrigger.current = document.activeElement as HTMLElement | null;
    connect.reset();
    cancel.reset();
    setConnection('pending');
    const current: ConnectionAttempt = {
      workspaceId,
      appId,
      popup: retryPopup ?? window.open('', '_blank'),
      cancelling: false,
    };
    attempt.current = current;
    popupBlocked.current = !current.popup;
    if (!current.popup) {
      setConnection('failed');
      return;
    }
    current.popup.opener = null;
    connect.mutateAsync({ workspaceId, appId }).then(
      async (result) => {
        if (!mounted.current || attempt.current !== current) {
          current.popup?.close();
          void dataService.cancelSlackWorkspaceInstall(result.flowId).catch(() => {});
          return;
        }
        current.flowId = result.flowId;
        if (current.cancelling) {
          if (await retireAttempt(current)) {
            finish();
            void refresh();
          }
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
      () => {
        current.popup?.close();
        if (!mounted.current || attempt.current !== current) return;
        if (current.cancelling) finish();
        else setConnection('failed');
      },
    );
  };

  const dismissConnection = async () => {
    const current = attempt.current;
    if (!current || connection === 'cancelling') return;
    if (!current.flowId && !connect.isLoading) finish();
    else if (await retireAttempt(current)) {
      finish();
      void refresh();
    }
  };

  const retryConnection = async () => {
    const current = attempt.current;
    if (!current || connection !== 'failed') return;
    // Open during the click so server retirement cannot consume browser user activation.
    const popup = window.open('', '_blank');
    if (!popup) return;
    popup.opener = null;
    current.retryPopup = popup;
    if (current.flowId && !(await retireAttempt(current))) {
      popup.close();
      current.retryPopup = undefined;
      return;
    }
    if (!mounted.current || attempt.current !== current) {
      popup.close();
      return;
    }
    current.retryPopup = undefined;
    start(current.workspaceId, current.appId, true, popup);
  };

  const first = status.data?.pages[0];
  const workspaces = status.data?.pages.flatMap((page) => page.workspaces) ?? [];
  const activeTone = first?.configured ? 'success' : 'warning';
  if (first && !first.configured && workspaces.length === 0) return null;
  const confirmLabel =
    confirm?.status === 'disconnected'
      ? 'com_ui_slack_workspaces_remove_confirm'
      : 'com_ui_slack_workspaces_confirm';
  const confirmAction =
    confirm?.status === 'disconnected'
      ? 'com_ui_slack_workspaces_remove'
      : 'com_ui_slack_workspaces_disconnect';
  const busy = connection !== null || connect.isLoading || retire.isLoading || cancel.isLoading;
  const workspaceRow = (workspace: SlackWorkspace) => {
    const disconnected = workspace.status === 'disconnected';
    const name = workspace.teamName;
    let tone: Tone = activeTone;
    if (disconnected) tone = 'neutral';
    else if (workspace.missingScopes?.length) tone = 'warning';
    return (
      <Entry
        key={workspace.workspaceId}
        name={name}
        status={{
          tone,
          label: localize(workspaceStatusLabel(workspace, first?.configured)),
        }}
        label={localize('com_ui_slack_manage_named', { 0: `${name} (${workspace.workspaceId})` })}
        disabled={busy}
        onManage={
          first?.canManage
            ? (event) => {
                workspaceRef.current = event.currentTarget;
                settingsRef.current = event.currentTarget.closest<HTMLElement>('[role="dialog"]');
                retire.reset();
                setManaging(workspace.workspaceId);
              }
            : undefined
        }
      />
    );
  };
  const managed = workspaces.find((item) => item.workspaceId === managing);
  const count = new Set(
    workspaces
      .filter((workspace) => workspace.status === 'active')
      .map((workspace) => workspace.teamId),
  ).size;
  let description = localize('com_ui_loading');
  if (first) description = localize('com_ui_slack_row_description');
  if (count > 0)
    description = localize(
      status.hasNextPage ? 'com_ui_slack_connected_partial' : 'com_ui_slack_connected_count',
      { count },
    );
  let connectionBody = (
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
  if (connection === 'closed')
    connectionBody = (
      <p role="status" className="text-text-secondary text-sm">
        {localize('com_ui_slack_popup_closed_description')}
      </p>
    );
  else if (connection === 'failed')
    connectionBody = (
      <Alert variant="error">
        {localize(
          popupBlocked.current
            ? 'com_ui_slack_popup_blocked'
            : channelErrorLabel(cancel.error ?? connect.error, 'com_ui_slack_workspaces_error'),
        )}
      </Alert>
    );
  const nested = (
    <>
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
            if (connectionTrigger.current?.isConnected) connectionTrigger.current.focus();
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
              {connection === 'failed' && (
                <Button onClick={() => void retryConnection()}>{localize('com_ui_retry')}</Button>
              )}
              {connection === 'closed' && (
                <Button onClick={() => setConnection('pending')}>
                  {localize('com_ui_slack_keep_waiting')}
                </Button>
              )}
            </>
          }
        />
      </OGDialog>
      <OGDialog
        open={managed != null && first?.canManage === true}
        triggerRef={workspaceRef}
        onOpenChange={(next) => {
          if (!next && !busy) setManaging(null);
        }}
      >
        <OGDialogTemplate
          className="max-w-xl"
          title={managed?.teamName ?? ''}
          headerClassName="me-10 text-start [overflow-wrap:anywhere]"
          showCloseButton
          showCancelButton={false}
          footerClassName="hidden"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (workspaceRef.current?.isConnected) workspaceRef.current.focus();
            else settingsRef.current?.focus();
          }}
          main={
            managed && (
              <div className="flex flex-col gap-6">
                {retire.isError && (
                  <Alert variant="error">
                    {localize(channelErrorLabel(retire.error, 'com_ui_slack_workspaces_error'))}
                  </Alert>
                )}
                {first?.configured &&
                managed.status !== 'disconnected' &&
                managed.missingScopes?.length ? (
                  <Alert variant="warning">
                    {localize('com_ui_slack_workspaces_reinstall_info', {
                      0: managed.missingScopes.join(', '),
                    })}
                  </Alert>
                ) : null}
                {first?.configured && managed.status !== 'disconnected' && (
                  <BotManagers workspace={managed} principalKey={principalKey} disabled={busy} />
                )}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {first?.configured && managed.status !== 'disconnected' ? (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy}
                      aria-label={localize('com_ui_slack_reconnect_named', {
                        0: `${managed.teamName} (${managed.workspaceId})`,
                      })}
                      onClick={() => start(managed.workspaceId)}
                    >
                      {localize('com_ui_slack_workspaces_reconnect')}
                    </Button>
                  ) : (
                    <span />
                  )}
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={busy}
                    aria-label={localize(
                      managed.status === 'disconnected'
                        ? 'com_ui_slack_workspace_remove_named'
                        : 'com_ui_slack_disconnect_named',
                      { 0: `${managed.teamName} (${managed.workspaceId})` },
                    )}
                    onClick={(event) => {
                      actionRef.current = event.currentTarget;
                      setConfirm(managed);
                    }}
                  >
                    {localize(
                      managed.status === 'disconnected'
                        ? 'com_ui_slack_workspaces_remove'
                        : 'com_ui_slack_workspaces_disconnect',
                    )}
                  </Button>
                </div>
              </div>
            )
          }
        />
      </OGDialog>
      <AlertDialog
        open={confirm !== null && first?.canManage === true}
        onOpenChange={(open) => {
          if (!open && !retire.isLoading) setConfirm(null);
        }}
      >
        <AlertDialogContent
          className="w-11/12 max-w-md"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (actionRef.current?.isConnected) actionRef.current.focus();
            else if (workspaceRef.current?.isConnected) workspaceRef.current.focus();
            else if (settingsRef.current?.isConnected) settingsRef.current.focus();
            else headingRef.current?.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{localize(confirmAction)}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-1 text-sm">
                {confirm?.teamName && (
                  <p className="text-text-primary font-medium">{confirm.teamName}</p>
                )}
                <p className="text-text-secondary">{localize(confirmLabel)}</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild className="mt-0">
              <Button type="button" variant="outline" disabled={retire.isLoading}>
                {localize('com_ui_cancel')}
              </Button>
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={busy || !confirm || first?.canManage !== true}
              aria-busy={retire.isLoading}
              onClick={() => {
                if (confirm) retire.mutate(confirm);
              }}
            >
              {retire.isLoading && <Spinner className="size-4" aria-hidden="true" />}
              {localize(confirmAction)}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
  return (
    <section aria-labelledby={`${id}-title`}>
      <div className="flex items-center gap-3">
        <span
          className="border-border-light bg-surface-secondary text-text-primary flex size-10 shrink-0 items-center justify-center rounded-lg border"
          aria-hidden="true"
        >
          <SlackIcon className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h3
            ref={headingRef}
            tabIndex={-1}
            id={`${id}-title`}
            className="text-text-primary text-sm font-medium"
          >
            {localize('com_ui_slack_workspaces_title')}
          </h3>
          <p className="text-text-secondary mt-0.5 text-xs">{description}</p>
        </div>
        <Button
          ref={manageRef}
          variant="outline"
          disabled={status.isLoading}
          onClick={() => setOpen(true)}
        >
          {localize(count > 0 || !first?.configured ? 'com_ui_manage' : 'com_ui_slack_setup')}
        </Button>
      </div>
      {status.isError && (
        <ErrorCard
          message={localize('com_ui_slack_workspaces_error')}
          action={{ label: localize('com_ui_retry'), onClick: () => void status.refetch() }}
        />
      )}
      <OGDialog open={open} onOpenChange={setOpen} triggerRef={manageRef}>
        <OGDialogTemplate
          className="max-w-2xl"
          title={localize('com_ui_slack_manage_title')}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            manageRef.current?.focus();
          }}
          showCancelButton={false}
          selection={
            <Button variant="outline" onClick={() => setOpen(false)}>
              {localize('com_ui_close')}
            </Button>
          }
          main={
            <div className="space-y-4">
              {showLink && first?.configured && <LinkAccount provider="slack" />}
              {status.isLoading && <Loading />}
              {(status.isError || retire.isError) && (
                <ErrorCard
                  message={localize(
                    channelErrorLabel(
                      retire.error ?? status.error,
                      'com_ui_slack_workspaces_error',
                    ),
                  )}
                  action={{
                    label: localize('com_ui_retry'),
                    onClick: () => {
                      retire.reset();
                      void status.refetch();
                    },
                  }}
                />
              )}
              {first && (
                <Apps
                  nested={nested}
                  loadingMore={status.isFetchingNextPage}
                  loadFailed={status.isError}
                  onLoadMore={() => void status.fetchNextPage({ cancelRefetch: false })}
                  principalKey={principalKey}
                  busy={busy}
                  onInstall={(appId) => start(undefined, appId)}
                  canManage={first.canManage}
                  configured={first.configured}
                  hasMoreWorkspaces={status.hasNextPage}
                  workspaces={workspaces}
                  renderWorkspace={workspaceRow}
                />
              )}
              {first && !first.canManage && (
                <p className="text-text-secondary text-xs">
                  {localize('com_ui_slack_workspaces_admin')}
                </p>
              )}
              <ScrollSentinel
                hasMore={status.hasNextPage === true}
                loading={status.isFetchingNextPage}
                disabled={status.isError}
                onReach={() => void status.fetchNextPage({ cancelRefetch: false })}
              />
            </div>
          }
        />
      </OGDialog>
    </section>
  );
}
