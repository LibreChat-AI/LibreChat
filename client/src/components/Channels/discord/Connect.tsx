import { useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { ExternalLink, Plus } from 'lucide-react';
import { useMutation } from '@tanstack/react-query';
import { dataService, MutationKeys, apiBaseUrl } from 'librechat-data-provider';
import {
  Button,
  OGDialog,
  OGDialogClose,
  OGDialogTrigger,
  OGDialogTemplate,
} from '@librechat/client';
import type { DiscordGuildSummary } from 'librechat-data-provider';
import { rememberInstall, installDestination, discordAuthorizeURL } from '~/utils/redirect';
import { useGetStartupConfig } from '~/data-provider';
import { useAuthContext } from '~/hooks/AuthContext';
import { onInstallOutcome } from './settled';
import { useLocalize } from '~/hooks';
import useNotify from '../useNotify';
import AddButton from '../AddButton';
import Loading from '../Loading';

/** The server's ask to sign in again before it starts an installation. */
function reauthentication(error: unknown): { lifetimeMs: number } | undefined {
  const failure = axios.isAxiosError(error) ? error.response?.data?.error : undefined;
  return failure?.code === 'reauthenticate' ? failure : undefined;
}

/** "Connect a server" on a bot, or Reconnect on a server that was disconnected. It opens the
 *  bot's Discord authorization link in a dialog on top of the one it sits in. */
export default function Connect({
  applicationId,
  guild,
  disabled,
  onRefresh,
}: {
  applicationId: string;
  guild?: DiscordGuildSummary;
  disabled: boolean;
  /** Reloads the servers; the bot is added in another tab, so this runs on close and on focus. */
  onRefresh: () => void;
}) {
  const localize = useLocalize();
  const notify = useNotify();
  const { user } = useAuthContext();
  const { data: config } = useGetStartupConfig();
  const [open, setOpen] = useState(false);
  /** Flows whose link opened in Discord. Each still needs to finish there, and is reported when
   *  it does, whether or not its dialog is still open. */
  const sent = useRef(new Set<string>());
  /** Bumped on every open and close, so a request answering after its dialog closed is cancelled. */
  const session = useRef(0);
  /** The flow whose link is shown, cancelled when the dialog goes away without opening it. */
  const flow = useRef<string | null>(null);
  const label = localize(
    guild ? 'com_ui_slack_workspaces_reconnect' : 'com_ui_discord_connect_server',
  );
  const name = guild ? localize('com_ui_slack_reconnect_named', { 0: guild.name }) : undefined;
  const input = { applicationId, ...(guild ? { installationId: guild.installationId } : {}) };
  const connect = useMutation({
    mutationKey: [MutationKeys.discordGuildInstall],
    mutationFn: async () => {
      const started = session.current;
      const { url, flowId } = await dataService.connectDiscordGuild(input);
      if (session.current !== started) {
        void dataService.cancelDiscordConnect(flowId).catch(() => {});
        throw new Error('Discord connect dialog closed');
      }
      const target = discordAuthorizeURL(url);
      if (!target) throw new Error('Invalid Discord authorization URL');
      flow.current = flowId;
      return { url: target, flowId };
    },
    onMutate: () => ({ started: session.current }),
    onError: (error, _, context) => {
      /* A dialog the person closed has nothing left to report; a sign-in request stays in it. */
      if (context?.started !== session.current || reauthentication(error)) return;
      close();
      notify.error('com_ui_discord_install_error');
    },
  });
  const { reset, mutate } = connect;
  useEffect(
    () => () => {
      session.current++;
      if (flow.current && !sent.current.has(flow.current))
        void dataService.cancelDiscordConnect(flow.current).catch(() => {});
    },
    [],
  );
  useEffect(() => {
    if (!open) return;
    window.addEventListener('focus', onRefresh);
    return () => window.removeEventListener('focus', onRefresh);
  }, [open, onRefresh]);
  useEffect(
    () =>
      onInstallOutcome((outcome) => {
        /* Only the tab that opened Discord reports it, and only for its own flow, so one result
           makes one toast. A result page without a flow ID settles nothing here. */
        if (outcome.applicationId !== applicationId) return;
        if (!outcome.flowId || !sent.current.delete(outcome.flowId)) return;
        /* The dialog showing this flow closes; one opened since for another flow stays. */
        if (outcome.flowId === flow.current) {
          flow.current = null;
          session.current++;
          setOpen(false);
          reset();
        }
        onRefresh();
        if (outcome.failure) notify.error(outcome.failure);
        else notify.success('com_ui_discord_server_connected');
      }),
    [applicationId, reset, onRefresh, notify],
  );
  const body = (
    <>
      {!guild && <Plus className="size-4" aria-hidden="true" />}
      {label}
    </>
  );
  /* A server's Reconnect is a row button; adding one is the quiet add button of every list. */
  const Trigger = guild ? Button : AddButton;
  const look = guild ? ({ size: 'sm', variant: 'outline' } as const) : {};
  if (disabled) {
    return (
      <Trigger type="button" disabled {...look} aria-label={name}>
        {body}
      </Trigger>
    );
  }
  const reauthenticate = reauthentication(connect.error);
  const signIn = () => {
    const destination = installDestination('?' + new URLSearchParams(input));
    if (
      user &&
      destination &&
      reauthenticate &&
      rememberInstall(destination.path, user, Date.now() + reauthenticate.lifetimeMs)
    ) {
      window.location.assign((config?.serverDomain ?? apiBaseUrl()) + '/oauth/openid');
    } else {
      notify.error('com_ui_discord_install_error');
    }
  };
  function change(next: boolean) {
    const flowId = flow.current ?? connect.data?.flowId;
    if (!next && flowId && !sent.current.has(flowId))
      void dataService.cancelDiscordConnect(flowId).catch(() => {});
    flow.current = null;
    session.current++;
    setOpen(next);
    reset();
    if (next) mutate();
    else onRefresh();
  }
  function close() {
    change(false);
  }
  return (
    <OGDialog open={open} onOpenChange={change}>
      <OGDialogTrigger asChild>
        <Trigger type="button" {...look} aria-label={name}>
          {body}
        </Trigger>
      </OGDialogTrigger>
      <OGDialogTemplate
        className="max-w-md"
        title={label}
        showCancelButton={false}
        headerClassName="text-start [overflow-wrap:anywhere]"
        footerClassName="hidden"
        main={
          <div className="flex flex-col gap-2">
            {connect.isLoading && <Loading label="com_ui_discord_opening" />}
            {connect.data && (
              <p className="text-text-secondary text-sm">
                {localize('com_ui_discord_connect_waiting')}
              </p>
            )}
            {reauthenticate && (
              <p role="status" className="text-text-secondary text-sm">
                {localize('com_ui_discord_install_reauth')}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
              <OGDialogClose asChild>
                <Button type="button" variant="outline">
                  {localize('com_ui_close')}
                </Button>
              </OGDialogClose>
              {connect.data && (
                <Button asChild variant="submit">
                  <a
                    href={connect.data.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    // Any press counts, so a middle-click or a new tab from the menu does too.
                    onPointerDown={() => {
                      sent.current.add(connect.data.flowId);
                    }}
                    onClick={() => {
                      sent.current.add(connect.data.flowId);
                    }}
                  >
                    {localize('com_ui_discord_open_in_discord')}
                    <ExternalLink className="size-4" aria-hidden="true" />
                  </a>
                </Button>
              )}
              {reauthenticate && (
                <Button type="button" variant="submit" onClick={signIn}>
                  {localize('com_auth_session_check_sign_in_again')}
                </Button>
              )}
            </div>
          </div>
        }
      />
    </OGDialog>
  );
}
