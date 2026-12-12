import { useCallback, useId, useRef, useMemo, useState, useEffect } from 'react';
import axios from 'axios';
import { Plus } from 'lucide-react';
import { Link } from 'react-router-dom';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import {
  useQueries,
  useMutation,
  useIsMutating,
  useQueryClient,
  useInfiniteQuery,
} from '@tanstack/react-query';
import {
  Alert,
  Button,
  InfoHoverCard,
  OGDialog,
  OGDialogTemplate,
  Label,
  labelVariants,
} from '@librechat/client';
import type {
  DiscordGuildSummary,
  DiscordApplicationSummary,
  DiscordRegistrationStatus,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { Tone } from './Icon';
import SharedLinkCopyButton from '~/components/Conversations/ConvoOptions/SharedLinkCopyButton';
import PanelTransition from '~/components/ui/PanelTransition';
import { useGetAgentsConfig, useLocalize } from '~/hooks';
import Icon, { appImage, serverImage } from './Icon';
import AutoHeight from '~/components/ui/AutoHeight';
import { useDiscordApplications } from './queries';
import ErrorCard from '~/components/ui/ErrorCard';
import ProviderIcon from '../links/ProviderIcon';
import Application from './Application';
import Commands from './Commands';
import Loading from '../Loading';
import { cn } from '~/utils';

type View =
  | { kind: 'main' }
  | { kind: 'app'; id: string }
  | { kind: 'form'; app: DiscordApplicationSummary | 'new' }
  | { kind: 'server'; guild: DiscordGuildSummary };

type Registration = { data?: DiscordRegistrationStatus; isLoading: boolean; isError: boolean };

const MAIN: View = { kind: 'main' };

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

/** Focuses this dialog's title: an Info trigger opens on focus, so it must not get it. */
function focusTitle(dialog: HTMLElement | null) {
  const title = dialog?.querySelector<HTMLElement>('h2');
  if (!title) return false;
  title.tabIndex = -1;
  title.focus();
  return true;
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
  const [view, setView] = useState<View>(MAIN);
  const dialog = useRef<HTMLDivElement>(null);
  /** Drilling in arrives from the end, going back from the start. */
  const [from, setFrom] = useState<'start' | 'end'>('end');
  const saving = useIsMutating({ mutationKey: [MutationKeys.discordConfigure, principal] }) > 0;
  const registering = useIsMutating({ mutationKey: [MutationKeys.discordRegister, principal] }) > 0;
  const [conflict, setConflict] = useState(false);
  /** The view and control each view was opened from, so leaving it returns to both. */
  const openers = useRef<Array<{ id: string; view: View }>>([]);
  const open = (next: View, opener: string) => {
    openers.current.push({ id: opener, view });
    setConflict(false);
    setFrom('end');
    setView(next);
    // Forms focus their first field and the confirmation its Cancel; the bot view starts at its title.
    if (next.kind === 'app') requestAnimationFrame(() => focusTitle(dialog.current));
  };
  const back = useCallback(() => {
    const opener = openers.current.pop();
    setFrom('start');
    setView(opener?.view ?? MAIN);
    requestAnimationFrame(() => {
      const target = document.getElementById(opener?.id ?? '');
      if (target) target.focus();
      else focusTitle(dialog.current);
    });
  }, []);
  const home = useCallback(() => {
    openers.current = [];
    setFrom('start');
    setView(MAIN);
    requestAnimationFrame(() => focusTitle(dialog.current));
  }, []);
  const applications = useMemo(
    () => query.data?.pages.flatMap((page) => page.applications) ?? [],
    [query.data],
  );
  const form = view.kind === 'form' ? view.app : null;
  const staleForm =
    form != null &&
    form !== 'new' &&
    query.isSuccess &&
    !saving &&
    !applications.some(
      (app) => app.applicationId === form.applicationId && app.revision === form.revision,
    );
  const managed =
    view.kind === 'app' ? applications.find((app) => app.applicationId === view.id) : undefined;
  const staleApp = view.kind === 'app' && query.isSuccess && !managed;
  useEffect(() => {
    if (!staleForm && !staleApp) return;
    setConflict(true);
    home();
  }, [staleForm, staleApp, home]);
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
  /** Shares its key with `Commands`, so the bot view and the bot's dot read one state. */
  const registrations: Registration[] = useQueries({
    queries: applications.map((app) => ({
      queryKey: [QueryKeys.discordCommands, principal, app.applicationId, app.revision],
      queryFn: () => dataService.getDiscordCommands(app.applicationId, app.revision),
      enabled: enabled && phase !== 'closed' && app.healthStatus !== 'token_invalid',
      retry: false,
      cacheTime: 0,
    })),
  });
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
      home();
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
      openers.current = [];
      setView(MAIN);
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
            1: localize('com_ui_discord_server_count', {
              count: servers.filter((guild) => guild.state === 'active').length,
            }),
          });
  }
  if (applications.some((app) => app.healthStatus === 'token_invalid'))
    summary = localize('com_ui_discord_inventory_invalid', { 0: summary });

  const registration = (app: DiscordApplicationSummary): Registration | undefined =>
    registrations[applications.indexOf(app)];
  /** What the bot's dot says; a rejected token outranks a registration cached before it. */
  const status = (app: DiscordApplicationSummary): [string, Tone] => {
    if (app.healthStatus === 'token_invalid')
      return [localize('com_ui_discord_app_token_rejected'), 'warning'];
    if (!enabled) return [localize('com_ui_discord_app_paused'), 'neutral'];
    const result = registration(app);
    if (!result || result.isLoading) return [localize('com_ui_loading'), 'neutral'];
    if (result.isError) return [localize('com_ui_discord_app_unchecked'), 'neutral'];
    const state = result.data;
    if (state?.state === 'conflict' && state.command)
      return [
        localize('com_ui_discord_app_command_conflict', { 0: '/' + state.command }),
        'warning',
      ];
    if (state?.state !== 'registered')
      return [localize('com_ui_discord_app_commands_needed'), 'warning'];
    const live = servers.some(
      (guild) => guild.applicationId === app.applicationId && guild.state === 'active',
    );
    return live
      ? [localize('com_ui_discord_app_ready'), 'success']
      : [localize('com_ui_discord_app_no_servers'), 'neutral'];
  };
  const removeServer = (guild: DiscordGuildSummary) => {
    // A failure belongs to the server it happened on, not the next one opened.
    disconnect.reset();
    open({ kind: 'server', guild }, 'discord-server-' + guild.installationId);
  };
  const add = () => open({ kind: 'form', app: 'new' }, 'discord-add-app');

  const editing = enabled && form !== null && !staleForm;
  const removing = view.kind === 'server' ? view.guild : null;
  /** Stored servers stay reachable when Discord is off, so cleanup never depends on setup. */
  const appView = view.kind === 'app' && !!managed && !editing;
  const sub = editing || appView || !!removing;
  let title = localize('com_ui_discord_name');
  let content: ReactNode;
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
        callback={form === 'new' && callback ? <Callback url={callback} /> : null}
        principal={principal}
        onSaved={async () => {
          await refresh();
          back();
        }}
        onConflict={async () => {
          setConflict(true);
          await refresh();
          home();
        }}
      />
    );
  } else if (appView && managed) {
    const invalid = managed.healthStatus === 'token_invalid';
    const own = servers.filter((guild) => guild.applicationId === managed.applicationId);
    const editId = 'discord-edit-' + managed.applicationId;
    const rotate = () => open({ kind: 'form', app: managed }, editId);
    title = managed.name || managed.applicationId;
    content = (
      <div className="flex flex-col gap-6">
        {invalid && (
          <ErrorCard
            message={localize(
              enabled ? 'com_ui_discord_token_invalid' : 'com_ui_discord_token_invalid_disabled',
            )}
          />
        )}
        <section aria-labelledby="discord-app-id-heading" className="flex flex-col gap-2">
          <h3 id="discord-app-id-heading" className={labelVariants({ variant: 'section' })}>
            {localize('com_ui_discord_app_id')}
          </h3>
          <SharedLinkCopyButton
            sharedLink={managed.applicationId}
            labelledBy="discord-app-id-heading"
            align="start"
            copyLabel={localize('com_ui_discord_copy_app_id')}
            copiedMessage={localize('com_ui_copied')}
          />
        </section>
        {enabled && (
          <div className="flex flex-col gap-4">
            <Commands app={managed} principal={principal} />
            <div className="flex items-center gap-3">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <h3 className="text-text-primary text-sm font-medium">
                  {localize('com_ui_discord_credentials_heading')}
                </h3>
                <InfoHoverCard icon="info" text={localize('com_ui_discord_credentials_help')} />
              </div>
              <Button
                id={editId}
                className="shrink-0"
                disabled={registering}
                type="button"
                size="sm"
                variant={invalid ? 'submit' : 'outline'}
                aria-label={localize('com_ui_discord_manage_credentials')}
                onClick={rotate}
              >
                {localize('com_ui_manage')}
              </Button>
            </div>
          </div>
        )}
        <section aria-labelledby="discord-servers-heading" className="flex flex-col gap-3">
          <div className="flex items-center gap-1.5">
            <h3 id="discord-servers-heading" className="text-text-primary text-sm font-medium">
              {localize('com_ui_discord_servers_heading')}
            </h3>
            {enabled && (
              <InfoHoverCard icon="info" text={localize('com_ui_discord_next_channels')} />
            )}
          </div>
          {guilds.isError && (
            <ErrorCard
              message={localize('com_ui_discord_guild_error')}
              action={{ label: localize('com_ui_retry'), onClick: () => void guilds.refetch() }}
            />
          )}
          {guilds.isLoading && <Loading />}
          <ul
            aria-label={localize('com_ui_discord_servers_of', { 0: title })}
            className="flex flex-col gap-3 empty:hidden"
          >
            {own.map((guild) => (
              <Server
                key={guild.installationId}
                guild={guild}
                enabled={enabled}
                disabled={registering}
                onDisconnect={() => removeServer(guild)}
              />
            ))}
          </ul>
          {/* Servers load in pages across every app, so later ones stay reachable from here too. */}
          {guilds.hasNextPage && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="self-start"
              disabled={guilds.isFetchingNextPage}
              onClick={() => void guilds.fetchNextPage()}
            >
              {localize('com_ui_load_more')}
            </Button>
          )}
          {enabled && !invalid && (
            <Install applicationId={managed.applicationId} disabled={registering} />
          )}
        </section>
      </div>
    );
  } else if (removing) {
    const current = servers.find((guild) => guild.installationId === removing.installationId);
    const valid =
      guilds.isSuccess && current?.revision === removing.revision && current.state === 'active';
    title = localize('com_ui_discord_disconnect_named', { 0: removing.name });
    // Cancel leads and the solid red Confirm ends the row, as in the owner's drawing.
    actions = (
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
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
          {localize('com_ui_confirm')}
        </Button>
      </div>
    );
    content = (
      <div className="flex flex-col gap-4">
        <p id={confirmationId} className="text-text-secondary text-sm text-pretty">
          {localize('com_ui_discord_disconnect_explain')}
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
    const known = new Set(applications.map((app) => app.applicationId));
    const orphans = servers.filter((guild) => !known.has(guild.applicationId));
    if (enabled)
      actions = (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            id="discord-add-app"
            type="button"
            variant="outline"
            disabled={registering}
            onClick={add}
          >
            {localize('com_ui_discord_add_app')}
          </Button>
        </div>
      );
    content = (
      <div className="flex flex-col gap-6">
        {conflict && <Alert variant="error">{localize('com_ui_discord_review_current')}</Alert>}
        {applications.length === 0 && !query.hasNextPage && (
          <div className="flex flex-col gap-1">
            <p className="text-text-primary text-sm font-medium">
              {localize('com_ui_discord_empty')}
            </p>
            {enabled && (
              <p className="text-text-secondary text-sm text-pretty">
                {localize('com_ui_discord_step_app_help')}
              </p>
            )}
          </div>
        )}
        {applications.length > 0 && (
          <ul aria-label={localize('com_ui_discord_applications')} className="flex flex-col gap-4">
            {applications.map((app) => {
              const name = app.name || app.applicationId;
              const [line, tone] = status(app);
              const id = 'discord-manage-' + app.applicationId;
              return (
                <li aria-label={name} key={app.applicationId} className="flex items-center gap-3">
                  <Icon name={name} src={appImage(app)} status={tone} />
                  <div className="min-w-0 flex-1">
                    <p className="text-text-primary text-sm font-medium [overflow-wrap:anywhere]">
                      {name}
                    </p>
                    {/* Ready is the quiet default the green dot says; any other state is named. */}
                    <p
                      className={cn(
                        'text-text-secondary text-xs [overflow-wrap:anywhere]',
                        tone === 'success' && 'sr-only',
                      )}
                    >
                      {line}
                    </p>
                  </div>
                  <Button
                    id={id}
                    className="shrink-0"
                    type="button"
                    size="sm"
                    variant="outline"
                    aria-label={localize('com_ui_discord_manage_named', { 0: name })}
                    onClick={() => open({ kind: 'app', id: app.applicationId }, id)}
                  >
                    {localize('com_ui_manage')}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        {guilds.isError && (
          <ErrorCard
            message={localize('com_ui_discord_guild_error')}
            action={{ label: localize('com_ui_retry'), onClick: () => void guilds.refetch() }}
          />
        )}
        {/* Servers left by a removed app have no bot view, so they stay here to be disconnected. */}
        {orphans.length > 0 && (
          <section aria-labelledby="discord-guilds-heading" className="flex flex-col gap-3">
            <h3 id="discord-guilds-heading" className={labelVariants({ variant: 'section' })}>
              {localize('com_ui_discord_servers_heading')}
            </h3>
            <ul className="flex flex-col gap-3">
              {orphans.map((guild) => (
                <Server
                  key={guild.installationId}
                  guild={guild}
                  enabled={enabled}
                  disabled={registering}
                  onDisconnect={() => removeServer(guild)}
                />
              ))}
            </ul>
          </section>
        )}
        {guilds.isLoading && <Loading />}
        {(query.hasNextPage || guilds.hasNextPage) && (
          <Button
            type="button"
            variant="outline"
            className="self-start"
            disabled={query.isFetchingNextPage || guilds.isFetchingNextPage}
            onClick={() => {
              if (query.hasNextPage) void query.fetchNextPage();
              if (guilds.hasNextPage) void guilds.fetchNextPage();
            }}
          >
            {localize('com_ui_load_more')}
          </Button>
        )}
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
      <OGDialog
        open={phase === 'open'}
        // Each view's X steps back to the view that opened it, as Escape does; only the main view closes.
        onOpenChange={(next) => {
          if (!next && sub && query.isSuccess) {
            if (!busy) back();
            return;
          }
          close(next);
        }}
      >
        <OGDialogTemplate
          ref={dialog}
          className="max-w-xl"
          title={title}
          // The confirmation answers with Cancel or Confirm only.
          showCloseButton={!busy && !removing}
          showCancelButton={false}
          headerClassName="text-start [overflow-wrap:anywhere]"
          mainClassName="max-h-[65dvh] overflow-y-auto"
          // Each view's actions ride inside its panel, so a view change resizes the dialog in one motion.
          footerClassName="hidden"
          onOpenAutoFocus={(event) => {
            if (focusTitle(dialog.current)) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            setPhase((current) => (current === 'closing' ? 'closed' : current));
            manage.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (busy) event.preventDefault();
            else if (query.isSuccess && sub) {
              event.preventDefault();
              back();
            }
          }}
          onInteractOutside={(event) => {
            // A stray click must not drop a typed token or a pending confirmation.
            if (sub || busy) event.preventDefault();
          }}
          main={
            <>
              {phase !== 'closed' && query.isError && (
                <ErrorCard
                  message={localize('com_ui_discord_management_error')}
                  action={{ label: localize('com_ui_retry'), onClick: () => void query.refetch() }}
                />
              )}
              {/* AutoHeight bleeds 4px past its box for focus rings. Inside the scrolling main that
                  bleed must not overflow: the inline bleed is clipped, and the block bleed becomes
                  this wrapper's padding, pulled into the main's own padding by the negative margins.
                  Only the ring room stays below the view, so the bottom matches the top. */}
              <div className="-mt-1 -mb-2 flow-root overflow-x-clip py-1">
                <AutoHeight>
                  <PanelTransition
                    id={view.kind === 'app' ? 'app' + view.id : view.kind}
                    from={from}
                    skipInitial
                  >
                    {/* One wrapper either way, so a form keeps its draft while its actions come and go. */}
                    <div className="flex flex-col gap-6">
                      {content}
                      {actions}
                    </div>
                  </PanelTransition>
                </AutoHeight>
              </div>
            </>
          }
        />
      </OGDialog>
    </section>
  );
}

/** A connected server, or one to reconnect. Disconnect only opens its confirmation. */
function Server({
  guild,
  enabled,
  disabled,
  onDisconnect,
}: {
  guild: DiscordGuildSummary;
  enabled: boolean;
  disabled: boolean;
  onDisconnect: () => void;
}) {
  const localize = useLocalize();
  const active = guild.state === 'active';
  return (
    <li aria-label={guild.name} className="flex items-center gap-3">
      <Icon name={guild.name} src={serverImage(guild)} status={active ? 'success' : 'neutral'} />
      <div className="min-w-0 flex-1">
        <p className="text-text-primary text-sm font-medium [overflow-wrap:anywhere]">
          {guild.name}
        </p>
        <p className={cn('text-text-secondary text-xs', active && 'sr-only')}>
          {localize(active ? 'com_ui_discord_server_connected' : 'com_ui_discord_server_off')}
        </p>
      </div>
      {active ? (
        <Button
          id={'discord-server-' + guild.installationId}
          className="shrink-0"
          disabled={disabled}
          type="button"
          size="sm"
          variant="destructive"
          aria-label={localize('com_ui_discord_disconnect_named', { 0: guild.name })}
          onClick={onDisconnect}
        >
          {localize('com_ui_discord_disconnect')}
        </Button>
      ) : (
        enabled && <Install applicationId={guild.applicationId} guild={guild} disabled={disabled} />
      )}
    </li>
  );
}

/** Reconnect on a disconnected server, else the calm "Connect a server" under a bot's servers. */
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
  const label = localize(
    guild ? 'com_ui_slack_workspaces_reconnect' : 'com_ui_discord_connect_server',
  );
  const name = guild ? localize('com_ui_slack_reconnect_named', { 0: guild.name }) : undefined;
  const variant = guild ? 'outline' : 'inline-link';
  const size = guild ? 'sm' : undefined;
  const body = (
    <>
      {!guild && <Plus className="size-4" aria-hidden="true" />}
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
        className="shrink-0 self-start"
        aria-label={name}
      >
        {body}
      </Button>
    );
  }
  const params = new URLSearchParams({ applicationId });
  if (guild) params.set('installationId', guild.installationId);
  return (
    <Button asChild size={size} variant={variant} className="shrink-0 self-start">
      <Link
        to={'/channels/discord/install?' + params}
        aria-label={name}
        // The prose rule `.dark li a` would otherwise paint these as inline links.
        className={cn(
          'no-underline',
          guild ? 'text-text-primary!' : 'text-text-secondary! hover:text-text-primary!',
        )}
      >
        {body}
      </Link>
    </Button>
  );
}

function Callback({ url }: { url: string }) {
  const localize = useLocalize();
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5">
        <Label htmlFor={id} className="w-fit">
          {localize('com_ui_discord_oauth_callback')}
        </Label>
        <InfoHoverCard icon="info" text={localize('com_ui_discord_oauth_callback_help')} />
      </div>
      <p id={`${id}-help`} className="sr-only">
        {localize('com_ui_discord_oauth_callback_help')}
      </p>
      <SharedLinkCopyButton
        sharedLink={url}
        id={id}
        describedBy={`${id}-help`}
        align="start"
        copyLabel={localize('com_ui_discord_copy_callback')}
      />
    </div>
  );
}
