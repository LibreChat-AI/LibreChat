import { useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { ExternalLink, Plus } from 'lucide-react';
import { useMutation } from '@tanstack/react-query';
import { dataService, MutationKeys, apiBaseUrl } from 'librechat-data-provider';
import {
  Alert,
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
import { useLocalize } from '~/hooks';
import Loading from '../Loading';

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
  const { user } = useAuthContext();
  const { data: config } = useGetStartupConfig();
  const [open, setOpen] = useState(false);
  const [storageFailed, setStorageFailed] = useState(false);
  /** Set once the link opens in Discord, where the authorization still needs this flow. */
  const handedOff = useRef(false);
  /** Bumped on every open and close, so a request answering after its dialog closed is cancelled. */
  const session = useRef(0);
  /** The flow whose link is shown, cancelled when the dialog goes away without opening it. */
  const flow = useRef<string | null>(null);
  const label = localize(
    guild ? 'com_ui_slack_workspaces_reconnect' : 'com_ui_discord_connect_server',
  );
  const name = guild ? localize('com_ui_slack_reconnect_named', { 0: guild.name }) : undefined;
  const variant = guild ? 'outline' : 'section-add';
  const size = guild ? 'sm' : undefined;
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
  });
  const { reset, mutate } = connect;
  useEffect(
    () => () => {
      session.current++;
      if (flow.current && !handedOff.current)
        void dataService.cancelDiscordConnect(flow.current).catch(() => {});
    },
    [],
  );
  useEffect(() => {
    if (!open) return;
    window.addEventListener('focus', onRefresh);
    return () => window.removeEventListener('focus', onRefresh);
  }, [open, onRefresh]);
  const body = (
    <>
      {!guild && <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />}
      {label}
    </>
  );
  if (disabled) {
    return (
      <Button
        type="button"
        disabled
        size={size}
        variant={variant}
        className="shrink-0"
        aria-label={name}
      >
        {body}
      </Button>
    );
  }
  const reauthentication = axios.isAxiosError(connect.error) && connect.error.response?.data?.error;
  const reauthenticate = reauthentication?.code === 'reauthenticate';
  const signIn = () => {
    const destination = installDestination('?' + new URLSearchParams(input));
    if (
      user &&
      destination &&
      rememberInstall(destination.path, user, Date.now() + reauthentication.lifetimeMs)
    ) {
      window.location.assign((config?.serverDomain ?? apiBaseUrl()) + '/oauth/openid');
    } else {
      setStorageFailed(true);
    }
  };
  let failure: string | null = null;
  if (connect.isError || storageFailed) {
    failure = localize(
      reauthenticate && !storageFailed
        ? 'com_ui_discord_install_reauth'
        : 'com_ui_discord_install_error',
    );
  }
  let retry: 'com_auth_session_check_sign_in_again' | 'com_ui_retry' | null = null;
  if (reauthenticate && !storageFailed) retry = 'com_auth_session_check_sign_in_again';
  else if (connect.isError) retry = 'com_ui_retry';
  return (
    <OGDialog
      open={open}
      onOpenChange={(next) => {
        const flowId = connect.data?.flowId;
        if (!next && flowId && !handedOff.current)
          void dataService.cancelDiscordConnect(flowId).catch(() => {});
        handedOff.current = false;
        flow.current = null;
        session.current++;
        setOpen(next);
        setStorageFailed(false);
        reset();
        if (next) mutate();
        else onRefresh();
      }}
    >
      <OGDialogTrigger asChild>
        <Button type="button" size={size} variant={variant} className="shrink-0" aria-label={name}>
          {body}
        </Button>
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
            {failure && <Alert variant="error">{failure}</Alert>}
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
                      handedOff.current = true;
                    }}
                    onClick={() => {
                      handedOff.current = true;
                    }}
                  >
                    {localize('com_ui_discord_open_in_discord')}
                    <ExternalLink className="size-4" aria-hidden="true" />
                  </a>
                </Button>
              )}
              {retry && (
                <Button
                  type="button"
                  variant="submit"
                  onClick={reauthenticate && !storageFailed ? signIn : () => mutate()}
                >
                  {localize(retry)}
                </Button>
              )}
            </div>
          </div>
        }
      />
    </OGDialog>
  );
}
