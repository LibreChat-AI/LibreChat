import { useCallback, useId, useRef, useMemo, useState, useEffect } from 'react';
import axios from 'axios';
import { Plus } from 'lucide-react';
import { Link } from 'react-router-dom';
import { CopyButton } from '@librechat/chat/components';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import {
  useInfiniteQuery,
  useIsMutating,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import {
  Alert,
  Button,
  InfoHoverCard,
  OGDialog,
  OGDialogTemplate,
  Input,
  Label,
  labelVariants,
} from '@librechat/client';
import type { DiscordGuildSummary, DiscordApplicationSummary } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { useCopyToClipboard, useGetAgentsConfig, useLocalize } from '~/hooks';
import { useDiscordApplications } from './queries';
import ErrorCard from '~/components/ui/ErrorCard';
import ProviderIcon from '../links/ProviderIcon';
import Application from './Application';
import Commands from './Commands';
import Loading from '../Loading';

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
  const [phase, setPhase] = useState<'closed' | 'open' | 'closing'>('closed');
  const manage = useRef<HTMLButtonElement>(null);
  const confirmationId = useId();
  const formId = useId();
  const focusCancel = useCallback((button: HTMLButtonElement | null) => button?.focus(), []);
  const [form, setForm] = useState<DiscordApplicationSummary | 'new' | null>(null);
  const saving = useIsMutating({ mutationKey: [MutationKeys.discordConfigure, principal] }) > 0;
  const registering = useIsMutating({ mutationKey: [MutationKeys.discordRegister, principal] }) > 0;
  const [conflict, setConflict] = useState(false);
  const opener = useRef<string>();
  const [commands, setCommands] = useState<string>();
  const [removing, setRemoving] = useState<DiscordGuildSummary | null>(null);
  const back = useCallback(() => {
    setForm(null);
    setRemoving(null);
    requestAnimationFrame(() => {
      const target =
        document.getElementById(opener.current ?? '') ??
        document.getElementById('discord-apps-heading');
      target?.focus();
    });
  }, []);
  const { applications, names, hasRejectedToken } = useMemo(() => {
    const applications = query.data?.pages.flatMap((page) => page.applications) ?? [];
    return {
      applications,
      names: new Map(applications.map((app) => [app.applicationId, app.name])),
      hasRejectedToken: applications.some((app) => app.healthStatus === 'token_invalid'),
    };
  }, [query.data]);
  const staleForm =
    form != null &&
    form !== 'new' &&
    query.isSuccess &&
    !saving &&
    !applications.some(
      (app) => app.applicationId === form.applicationId && app.revision === form.revision,
    );
  useEffect(() => {
    if (staleForm) {
      setConflict(true);
      back();
    }
  }, [staleForm, back]);
  const applicationLabel = (id: string) => {
    const name = names.get(id);
    return name && name !== id
      ? localize('com_ui_discord_application_identifier', { 0: name, 1: id })
      : id;
  };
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
      setConflict(true);
      await refresh();
      back();
    },
    onSuccess: async () => {
      await refresh();
      back();
    },
  });
  const servers = useMemo(
    () => guilds.data?.pages.flatMap((page) => page.guilds) ?? [],
    [guilds.data],
  );
  const busy = saving || registering || disconnect.isLoading;
  const close = (next: boolean) => {
    if (!next && busy) return;
    if (next) {
      setForm(null);
      setRemoving(null);
      setCommands(undefined);
      setConflict(false);
      disconnect.reset();
    }
    setPhase(next ? 'open' : 'closing');
  };
  let summary = localize('com_ui_loading');
  if (query.isError || guilds.isError) summary = localize('com_ui_discord_inventory_error');
  else if (query.isSuccess && guilds.isSuccess) {
    summary =
      query.hasNextPage || guilds.hasNextPage
        ? localize('com_ui_discord_inventory_partial')
        : localize('com_ui_discord_inventory', {
            0: localize('com_ui_discord_application_count', { count: applications.length }),
            1: localize('com_ui_discord_server_count', { count: servers.length }),
          });
  }
  if (hasRejectedToken) summary = localize('com_ui_discord_inventory_invalid', { 0: summary });
  const editing = enabled && form !== null && !staleForm;
  let title = localize('com_ui_discord_name');
  let content;
  /** The view's footer actions, in one wrapper so they stay a row at every width. */
  let actions: ReactNode = null;
  if (phase === 'closed' || (query.isError && !editing)) {
    content = null;
  } else if (!query.isSuccess && !editing) {
    content = <Loading />;
  } else if (editing) {
    title =
      form === 'new'
        ? localize('com_ui_discord_add_app')
        : localize('com_ui_discord_named_credentials', { 0: form.name || form.applicationId });
    actions = query.isSuccess && (
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button type="button" variant="outline" disabled={saving} onClick={back}>
          {localize('com_ui_cancel')}
        </Button>
        <Button type="submit" form={formId} variant="submit" disabled={saving}>
          {localize('com_ui_save')}
        </Button>
      </div>
    );
    content = (
      <Application
        id={formId}
        key={form === 'new' ? 'new' : form.revision}
        verified={query.isSuccess}
        app={form === 'new' ? undefined : form}
        principal={principal}
        onSaved={async () => {
          await refresh();
          back();
        }}
        onConflict={async () => {
          setConflict(true);
          await refresh();
          back();
        }}
      />
    );
  } else if (removing) {
    const current = servers.find((guild) => guild.installationId === removing.installationId);
    const valid =
      guilds.isSuccess && current?.revision === removing.revision && current.state === 'active';
    title = localize('com_ui_discord_disconnect');
    actions = (
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          ref={focusCancel}
          aria-describedby={confirmationId}
          type="button"
          variant="outline"
          disabled={disconnect.isLoading}
          onClick={back}
        >
          {localize('com_ui_cancel')}
        </Button>
        <Button
          type="button"
          variant="destructive"
          aria-describedby={confirmationId}
          disabled={!valid || guilds.isFetching || disconnect.isLoading}
          onClick={() => {
            if (valid && !guilds.isFetching) disconnect.mutate(current);
          }}
        >
          {localize('com_ui_discord_disconnect')}
        </Button>
      </div>
    );
    content = (
      <div className="flex flex-col gap-4">
        <p id={confirmationId}>
          {localize('com_ui_discord_disconnect_confirm', {
            0: removing.name,
            1: applicationLabel(removing.applicationId),
          })}
        </p>
        {guilds.isError && (
          <ErrorCard
            message={localize('com_ui_discord_guild_error')}
            action={{ label: localize('com_ui_retry'), onClick: () => void guilds.refetch() }}
          />
        )}
        {!valid && guilds.isSuccess && !disconnect.isLoading && (
          <Alert variant="error">{localize('com_ui_discord_review_current')}</Alert>
        )}
        {disconnect.isError && (
          <Alert variant="error">{localize('com_ui_discord_disconnect_error')}</Alert>
        )}
      </div>
    );
  } else {
    content = (
      <div className="flex flex-col gap-6">
        <section aria-labelledby="discord-apps-heading" className="flex flex-col gap-4">
          <div className="flex min-h-9 items-center gap-2">
            <h3
              id="discord-apps-heading"
              tabIndex={-1}
              className={labelVariants({ variant: 'section' })}
            >
              {localize('com_ui_discord_apps_heading')}
            </h3>
            <InfoHoverCard icon="info" text={localize('com_ui_discord_dedicated')} />
            {enabled && (
              <Button
                id="discord-add-app"
                size="sm"
                className="ms-auto"
                disabled={registering}
                type="button"
                aria-label={localize('com_ui_discord_add_app')}
                onClick={() => {
                  opener.current = 'discord-add-app';
                  setConflict(false);
                  setForm('new');
                }}
              >
                <Plus className="size-4" aria-hidden="true" />
                {localize('com_ui_add')}
              </Button>
            )}
          </div>
          {enabled && callback && <Callback url={callback} />}
          {conflict && <Alert variant="error">{localize('com_ui_discord_review_current')}</Alert>}
          {applications.length === 0 && !query.hasNextPage && (
            <p className="text-text-secondary text-sm text-pretty">
              {localize('com_ui_discord_apps_empty')}
            </p>
          )}
          {applications.length > 0 && (
            <ul className="divide-border-light border-border-light flex flex-col divide-y border-t">
              {applications.map((app) => {
                const invalid = app.healthStatus === 'token_invalid';
                const named = !!app.name && app.name !== app.applicationId;
                return (
                  <li
                    aria-label={app.name || app.applicationId}
                    key={app.applicationId}
                    className="flex flex-col gap-3 py-4 last:pb-0"
                  >
                    <div className="min-w-0">
                      <h4 className="text-text-primary text-sm font-medium [overflow-wrap:anywhere]">
                        {app.name || app.applicationId}
                      </h4>
                      {named && (
                        <p className="text-text-secondary mt-0.5 font-mono text-xs">
                          {app.applicationId}
                        </p>
                      )}
                    </div>
                    {invalid && (
                      <Alert variant="error">
                        {localize(
                          enabled
                            ? 'com_ui_discord_token_invalid'
                            : 'com_ui_discord_token_invalid_disabled',
                        )}
                      </Alert>
                    )}
                    {enabled && (
                      <div className="flex flex-wrap items-center gap-2">
                        <Install applicationId={app.applicationId} disabled={registering} />
                        <Button
                          id={'discord-edit-' + app.applicationId}
                          disabled={form !== null || registering}
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            opener.current = 'discord-edit-' + app.applicationId;
                            setConflict(false);
                            setForm(app);
                          }}
                        >
                          {localize('com_ui_discord_rotate')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={registering}
                          aria-controls={'discord-commands-' + app.applicationId}
                          aria-expanded={commands === app.applicationId}
                          onClick={() =>
                            setCommands(
                              commands === app.applicationId ? undefined : app.applicationId,
                            )
                          }
                        >
                          {localize('com_ui_discord_commands')}
                        </Button>
                      </div>
                    )}
                    {enabled && commands === app.applicationId && (
                      <Commands app={app} principal={principal} />
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {query.hasNextPage && (
            <Button
              type="button"
              variant="outline"
              className="self-start"
              disabled={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            >
              {localize('com_ui_load_more')}
            </Button>
          )}
        </section>
        <section aria-labelledby="discord-guilds-heading" className="flex flex-col gap-4">
          <h3 id="discord-guilds-heading" className={labelVariants({ variant: 'section' })}>
            {localize('com_ui_discord_servers_heading')}
          </h3>
          {guilds.isError && (
            <ErrorCard
              message={localize('com_ui_discord_guild_error')}
              action={{ label: localize('com_ui_retry'), onClick: () => void guilds.refetch() }}
            />
          )}
          {guilds.isLoading && <Loading />}
          {guilds.data && !guilds.hasNextPage && servers.length === 0 && (
            <p className="text-text-secondary text-sm">{localize('com_ui_discord_guilds_empty')}</p>
          )}
          {servers.length > 0 && (
            <ul className="divide-border-light border-border-light flex flex-col divide-y border-t">
              {servers.map((guild) => {
                const active = guild.state === 'active';
                return (
                  <li
                    aria-label={guild.name}
                    key={guild.installationId}
                    className="flex items-center gap-3 py-3 last:pb-0"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-text-primary text-sm font-medium [overflow-wrap:anywhere]">
                        {guild.name}
                      </p>
                      <p className="text-text-secondary mt-0.5 text-xs [overflow-wrap:anywhere]">
                        {active
                          ? applicationLabel(guild.applicationId)
                          : localize('com_ui_discord_guild_disconnected', {
                              0: applicationLabel(guild.applicationId),
                            })}
                      </p>
                    </div>
                    {active ? (
                      <Button
                        id={'discord-remove-' + guild.installationId}
                        className="shrink-0"
                        disabled={registering}
                        type="button"
                        size="sm"
                        variant="destructive-soft"
                        aria-label={localize('com_ui_channel_links_disconnect_named', {
                          0: guild.name,
                        })}
                        onClick={() => {
                          setConflict(false);
                          opener.current = 'discord-remove-' + guild.installationId;
                          disconnect.reset();
                          setRemoving(guild);
                        }}
                      >
                        {localize('com_ui_channel_link_revoke')}
                      </Button>
                    ) : (
                      enabled && (
                        <Install
                          applicationId={guild.applicationId}
                          guild={guild}
                          disabled={registering}
                        />
                      )
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {guilds.hasNextPage && (
            <Button
              type="button"
              variant="outline"
              className="self-start"
              disabled={guilds.isFetchingNextPage}
              onClick={() => void guilds.fetchNextPage()}
            >
              {localize('com_ui_load_more')}
            </Button>
          )}
        </section>
      </div>
    );
  }
  return (
    <section
      className="flex items-center gap-3 py-1"
      aria-label={localize('com_ui_discord_applications')}
    >
      <ProviderIcon provider="discord" />
      <div className="min-w-0 flex-1">
        <h3 className="text-text-primary text-sm font-medium">{localize('com_ui_discord_name')}</h3>
        <p className="text-text-secondary mt-0.5 text-xs">{summary}</p>
      </div>
      <Button
        ref={manage}
        type="button"
        variant="outline"
        aria-label={localize('com_ui_discord_manage_apps')}
        onClick={() => close(true)}
      >
        {localize('com_ui_manage')}
      </Button>
      <OGDialog open={phase === 'open'} onOpenChange={close} triggerRef={manage}>
        <OGDialogTemplate
          className="max-w-xl"
          title={title}
          // Forms and confirmations offer Cancel, so only the overview shows the close button.
          showCloseButton={!busy && !editing && !removing}
          showCancelButton={false}
          headerClassName="text-start [overflow-wrap:anywhere]"
          mainClassName="max-h-[65dvh] overflow-y-auto"
          footerClassName={actions ? undefined : 'hidden'}
          buttons={actions}
          onOpenAutoFocus={(event) => {
            // The first tabbable control is an Info trigger, which opens on focus.
            const heading = document.getElementById('discord-apps-heading');
            if (!heading) return;
            event.preventDefault();
            heading.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            setPhase((current) => (current === 'closing' ? 'closed' : current));
            manage.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (busy) event.preventDefault();
            else if (query.isSuccess && (editing || removing)) {
              event.preventDefault();
              back();
            }
          }}
          main={
            <>
              {phase !== 'closed' && query.isError && (
                <Alert variant="error">
                  {localize('com_ui_discord_management_error')}{' '}
                  <Button type="button" variant="link" onClick={() => void query.refetch()}>
                    {localize('com_ui_retry')}
                  </Button>
                </Alert>
              )}
              {content}
            </>
          }
        />
      </OGDialog>
    </section>
  );
}

function Install({
  applicationId,
  guild,
  disabled,
}: {
  applicationId: string;
  guild?: DiscordGuildSummary;
  disabled: boolean;
}) {
  const localize = useLocalize();
  const label = localize(guild ? 'com_ui_slack_workspaces_reconnect' : 'com_ui_discord_install');
  const name = guild ? localize('com_ui_slack_reconnect_named', { 0: guild.name }) : undefined;
  if (disabled) {
    return (
      <Button type="button" disabled size="sm" variant="outline" aria-label={name}>
        {label}
      </Button>
    );
  }
  const params = new URLSearchParams({ applicationId });
  if (guild) params.set('installationId', guild.installationId);
  return (
    <Button asChild size="sm" variant="outline" className="shrink-0">
      {/* The prose rule `.dark li a` would otherwise paint it as an inline link. */}
      <Link
        to={'/channels/discord/install?' + params}
        aria-label={name}
        className="text-text-primary! no-underline"
      >
        {label}
      </Link>
    </Button>
  );
}

function Callback({ url }: { url: string }) {
  const localize = useLocalize();
  const id = useId();
  const [copied, setCopied] = useState(false);
  const copy = useCopyToClipboard({ text: url });
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5">
        <Label htmlFor={id} className="w-fit">
          {localize('com_ui_discord_oauth_callback')}
        </Label>
        <InfoHoverCard icon="info" text={localize('com_ui_discord_oauth_callback_help')} />
      </div>
      <p id={`${id}-help`} className="sr-only">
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
