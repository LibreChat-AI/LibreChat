import { useId, useRef, useState } from 'react';
import axios from 'axios';
import { Link } from 'react-router-dom';
import { CopyButton } from '@librechat/chat/components';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Button,
  Input,
  Label,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@librechat/client';
import type { DiscordGuildSummary, DiscordApplicationSummary } from 'librechat-data-provider';
import { useCopyToClipboard, useGetAgentsConfig, useLocalize } from '~/hooks';
import { useDiscordApplications } from './queries';
import ErrorCard from '~/components/ui/ErrorCard';
import Application from './Application';
import Commands from './Commands';

export default function DiscordSettings() {
  const { agentsConfig } = useGetAgentsConfig();
  const discordEnabled =
    agentsConfig?.channels?.enabled === true && agentsConfig.channels.discord?.enabled === true;
  const { query, principal, available, hasApplications } = useDiscordApplications();
  if (!available || (!discordEnabled && !hasApplications)) return null;
  return (
    <Management key={principal} query={query} principal={principal} enabled={discordEnabled} />
  );
}

function Management({
  query,
  principal,
  enabled,
}: {
  query: ReturnType<typeof useDiscordApplications>['query'];
  principal: string;
  enabled: boolean;
}) {
  const localize = useLocalize();
  const client = useQueryClient();
  const [form, setForm] = useState<DiscordApplicationSummary | 'new' | null>(null);
  const [conflict, setConflict] = useState(false);
  const opener = useRef<string>();
  const closeForm = () => {
    setForm(null);
    requestAnimationFrame(() =>
      document.getElementById(opener.current ?? 'discord-add-app')?.focus(),
    );
  };
  const [commands, setCommands] = useState<string>();
  const [removing, setRemoving] = useState<DiscordGuildSummary | null>(null);
  const applications = query.data?.pages.flatMap((page) => page.applications) ?? [];
  const callback = query.data?.pages[0]?.setup.oauthCallbackUrl;
  const guilds = useInfiniteQuery(
    [QueryKeys.discordGuilds, principal],
    ({ pageParam }) => dataService.getDiscordGuilds(pageParam),
    {
      enabled: query.isSuccess,
      retry: false,
      cacheTime: 0,
      getNextPageParam: (page) => page.next,
    },
  );
  const refresh = async () => {
    await Promise.all(
      [
        QueryKeys.discordApplications,
        QueryKeys.discordGuilds,
        QueryKeys.discordBinding,
        QueryKeys.discordCommands,
      ].map((key) => client.invalidateQueries([key, principal])),
    );
  };
  const disconnect = useMutation({
    mutationKey: [MutationKeys.discordGuildDisconnect, principal],
    mutationFn: (guild: DiscordGuildSummary) =>
      dataService.disconnectDiscordGuild(guild.installationId, guild.revision),
    onError: async (error) => {
      if (!axios.isAxiosError(error) || error.response?.status !== 409) return;
      setRemoving(null);
      setConflict(true);
      await refresh();
    },
    onSuccess: async () => {
      setRemoving(null);
      await refresh();
    },
  });
  if (query.isError)
    return (
      <Alert variant="error">
        {localize('com_ui_discord_management_error')}{' '}
        <Button type="button" variant="link" onClick={() => void query.refetch()}>
          {localize('com_ui_retry')}
        </Button>
      </Alert>
    );
  if (!query.isSuccess) return <p role="status">{localize('com_ui_loading')}</p>;
  return (
    <section className="space-y-4" aria-label={localize('com_ui_discord_applications')}>
      <h3 className="font-semibold">{localize('com_ui_discord_applications')}</h3>
      <p className="text-text-secondary text-sm">{localize('com_ui_discord_dedicated')}</p>
      {enabled && callback && <Callback url={callback} />}
      {conflict && <Alert variant="error">{localize('com_ui_discord_review_current')}</Alert>}
      {enabled && query.data?.pages[0]?.setup.oauthCallbackUrl && (
        <p className="text-sm">
          {localize('com_ui_discord_portal_redirect')}{' '}
          <code className="break-all">{query.data.pages[0].setup.oauthCallbackUrl}</code>
        </p>
      )}
      {enabled && !form && (
        <Button
          id="discord-add-app"
          type="button"
          onClick={() => {
            opener.current = 'discord-add-app';
            setConflict(false);
            setForm('new');
          }}
        >
          {localize('com_ui_discord_add_app')}
        </Button>
      )}
      {enabled && form && (
        <Application
          key={form === 'new' ? 'new' : form.revision}
          app={form === 'new' ? undefined : form}
          principal={principal}
          onSaved={async () => {
            closeForm();
            await refresh();
          }}
          onCancel={closeForm}
          onConflict={async () => {
            closeForm();
            setConflict(true);
            await refresh();
          }}
        />
      )}
      {applications.map((app) => {
        const invalid = app.healthStatus === 'token_invalid';
        const update = enabled && (
          <Button
            id={'discord-edit-' + app.applicationId}
            disabled={form !== null}
            type="button"
            variant="outline"
            onClick={() => {
              opener.current = 'discord-edit-' + app.applicationId;
              setConflict(false);
              setForm(app);
            }}
          >
            {localize('com_ui_discord_rotate')}
          </Button>
        );
        return (
          <section
            aria-label={app.name || app.applicationId}
            key={app.applicationId}
            className="border-border-light space-y-2 rounded-lg border p-3"
          >
            <h4 className="font-medium">{app.name || app.applicationId}</h4>
            {invalid &&
              (enabled ? (
                <ErrorCard message={localize('com_ui_discord_token_invalid')} actions={update} />
              ) : (
                <Alert variant="error">{localize('com_ui_discord_token_invalid_disabled')}</Alert>
              ))}
            <p className="text-text-secondary text-sm">
              {localize('com_ui_discord_app_id')}: {app.applicationId}
            </p>
            {enabled && (
              <div className="flex flex-wrap gap-2">
                {!invalid && update}
                <Button
                  type="button"
                  variant="outline"
                  aria-controls={'discord-commands-' + app.applicationId}
                  aria-expanded={commands === app.applicationId}
                  onClick={() =>
                    setCommands(commands === app.applicationId ? undefined : app.applicationId)
                  }
                >
                  {localize('com_ui_discord_commands')}
                </Button>
                <Link
                  className="text-text-primary underline"
                  to={
                    '/channels/discord/install?' +
                    new URLSearchParams({ applicationId: app.applicationId })
                  }
                >
                  {localize('com_ui_discord_install')}
                </Link>
              </div>
            )}
            {enabled && commands === app.applicationId && (
              <Commands app={app} principal={principal} />
            )}
          </section>
        );
      })}
      {query.hasNextPage && (
        <Button
          type="button"
          variant="outline"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {localize('com_ui_load_more')}
        </Button>
      )}
      {guilds.isError && (
        <Alert variant="error">
          {localize('com_ui_discord_guild_error')}{' '}
          <Button type="button" variant="link" onClick={() => void guilds.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </Alert>
      )}
      {guilds.isLoading && <p role="status">{localize('com_ui_loading')}</p>}
      {guilds.data && (
        <section className="space-y-2">
          <h4 className="font-medium">{localize('com_ui_discord_guilds')}</h4>
          {!guilds.data.pages.some((page) => page.guilds.length) && (
            <p>{localize('com_ui_discord_guilds_empty')}</p>
          )}
          {guilds.data.pages
            .flatMap((page) => page.guilds)
            .map((guild) => (
              <div
                role="group"
                aria-label={guild.name}
                key={guild.installationId}
                className="flex flex-wrap items-center gap-2"
              >
                <span>{guild.name}</span>
                {guild.state === 'active' ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setConflict(false);
                      disconnect.reset();
                      setRemoving(guild);
                    }}
                  >
                    {localize('com_ui_discord_disconnect')}
                  </Button>
                ) : (
                  <>
                    <span>{localize('com_ui_slack_workspaces_disconnected')}</span>
                    {enabled && (
                      <Link
                        className="text-text-primary underline"
                        to={
                          '/channels/discord/install?' +
                          new URLSearchParams({
                            applicationId: guild.applicationId,
                            installationId: guild.installationId,
                          })
                        }
                      >
                        {localize('com_ui_slack_reconnect_named', { 0: guild.name })}
                      </Link>
                    )}
                  </>
                )}
              </div>
            ))}
          {guilds.hasNextPage && (
            <Button
              type="button"
              variant="outline"
              disabled={guilds.isFetchingNextPage}
              onClick={() => void guilds.fetchNextPage()}
            >
              {localize('com_ui_load_more')}
            </Button>
          )}
        </section>
      )}
      <AlertDialog
        open={!!removing}
        onOpenChange={(open) => {
          if (!open && !disconnect.isLoading) setRemoving(null);
        }}
      >
        <AlertDialogContent className="w-11/12 max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>{localize('com_ui_discord_disconnect')}</AlertDialogTitle>
            <AlertDialogDescription>
              {localize('com_ui_discord_disconnect_confirm', { 0: removing?.name ?? '' })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {disconnect.isError && (
            <Alert variant="error">{localize('com_ui_discord_disconnect_error')}</Alert>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={disconnect.isLoading}>
              {localize('com_ui_cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={disconnect.isLoading || !removing}
              onClick={(e) => {
                e.preventDefault();
                if (removing) disconnect.mutate(removing);
              }}
            >
              {localize('com_ui_discord_disconnect')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function Callback({ url }: { url: string }) {
  const localize = useLocalize();
  const id = useId();
  const [copied, setCopied] = useState(false);
  const copy = useCopyToClipboard({ text: url });
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{localize('com_ui_discord_oauth_callback')}</Label>
      <p id={`${id}-help`} className="text-text-secondary text-sm">
        {localize('com_ui_discord_oauth_callback_help')}
      </p>
      <div className="flex items-center gap-2">
        <Input
          id={id}
          readOnly
          value={url}
          aria-describedby={`${id}-help`}
          onFocus={(event) => event.target.select()}
        />
        <CopyButton
          isCopied={copied}
          onClick={() => copy(setCopied)}
          iconOnly
          label={localize('com_ui_discord_copy_callback')}
        />
      </div>
    </div>
  );
}
