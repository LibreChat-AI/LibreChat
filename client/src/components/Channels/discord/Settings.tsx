import { useCallback, useId, useRef, useMemo, useState, useEffect } from 'react';
import axios from 'axios';
import { Link } from 'react-router-dom';
import { Check, Plus } from 'lucide-react';
import { CopyButton } from '@librechat/chat/components';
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
  Input,
  Label,
  labelVariants,
} from '@librechat/client';
import type {
  DiscordGuildSummary,
  DiscordApplicationSummary,
  DiscordRegistrationStatus,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import { useCopyToClipboard, useGetAgentsConfig, useLocalize } from '~/hooks';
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

/** Focuses the open dialog's title: an Info trigger opens on focus, so it must not get it. */
function focusTitle() {
  const title = document.querySelector<HTMLElement>('[role="dialog"] h2');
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
  const saving = useIsMutating({ mutationKey: [MutationKeys.discordConfigure, principal] }) > 0;
  const registering = useIsMutating({ mutationKey: [MutationKeys.discordRegister, principal] }) > 0;
  const [conflict, setConflict] = useState(false);
  /** The control that opened each view, so leaving it returns focus there. */
  const openers = useRef<string[]>([]);
  const open = (next: View, opener: string) => {
    openers.current.push(opener);
    setConflict(false);
    setView(next);
  };
  const back = useCallback(() => {
    const opener = openers.current.pop();
    setView((current) =>
      current.kind === 'form' && current.app !== 'new'
        ? { kind: 'app', id: current.app.applicationId }
        : MAIN,
    );
    requestAnimationFrame(() => {
      const target = document.getElementById(opener ?? '');
      if (target) target.focus();
      else focusTitle();
    });
  }, []);
  const home = useCallback(() => {
    openers.current = [];
    setView(MAIN);
    requestAnimationFrame(() => focusTitle());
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
  /** Shares its key with `Commands`, so the app view and the status line read one state. */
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
      home();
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
  const names = new Map(applications.map((app) => [app.applicationId, app.name]));
  const applicationLabel = (id: string) => {
    const name = names.get(id);
    return name && name !== id
      ? localize('com_ui_discord_application_identifier', { 0: name, 1: id })
      : id;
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
  if (applications.some((app) => app.healthStatus === 'token_invalid'))
    summary = localize('com_ui_discord_inventory_invalid', { 0: summary });

  const registration = (app: DiscordApplicationSummary): Registration | undefined =>
    registrations[applications.indexOf(app)];
  const status = (app: DiscordApplicationSummary): string => {
    if (app.healthStatus === 'token_invalid') return localize('com_ui_discord_app_token_rejected');
    if (!enabled) return localize('com_ui_discord_app_paused');
    const result = registration(app);
    if (!result || result.isLoading) return localize('com_ui_loading');
    if (result.isError) return localize('com_ui_discord_app_unchecked');
    if (result.data?.state === 'registered') return localize('com_ui_discord_app_ready');
    if (result.data?.state === 'conflict') return localize('com_ui_discord_app_command_conflict');
    return localize('com_ui_discord_app_commands_needed');
  };
  const registered = applications.filter((app) => registration(app)?.data?.state === 'registered');
  const steps = {
    app: applications.length > 0,
    commands: registered.length > 0,
    server: servers.some((guild) => guild.state === 'active'),
  };
  /** The first app needs nothing else, so a failed server lookup never hides its Add action. */
  const settled =
    query.isSuccess &&
    !query.hasNextPage &&
    (!steps.app ||
      (guilds.isSuccess &&
        applications.every(
          (app) => app.healthStatus === 'token_invalid' || registration(app)?.isLoading === false,
        )));
  const setup = enabled && settled && !(steps.app && steps.commands && steps.server);

  const editing = enabled && form !== null && !staleForm;
  const removing = view.kind === 'server' ? view.guild : null;
  const sub = editing || (view.kind === 'app' && !!managed) || !!removing;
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
      <div className="flex flex-col gap-6">
        {form === 'new' && callback && <Callback url={callback} />}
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
            home();
          }}
        />
      </div>
    );
  } else if (view.kind === 'app' && managed) {
    title = managed.name || managed.applicationId;
    actions = (
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button type="button" variant="outline" onClick={back}>
          {localize('com_ui_back')}
        </Button>
      </div>
    );
    content = (
      <div className="flex flex-col gap-6">
        {managed.healthStatus === 'token_invalid' && (
          <Alert variant="error">{localize('com_ui_discord_token_invalid')}</Alert>
        )}
        <div className="flex flex-col gap-1">
          <p className="text-text-secondary text-xs">{localize('com_ui_discord_app_id')}</p>
          <p className="text-text-primary font-mono text-sm [overflow-wrap:anywhere]">
            {managed.applicationId}
          </p>
        </div>
        {callback && <Callback url={callback} />}
        <section aria-labelledby="discord-credentials-heading" className="flex flex-col gap-2">
          <h3 id="discord-credentials-heading" className={labelVariants({ variant: 'section' })}>
            {localize('com_ui_discord_credentials_heading')}
          </h3>
          <p className="text-text-secondary text-sm text-pretty">
            {localize('com_ui_discord_credentials_help')}
          </p>
          <Button
            id={'discord-edit-' + managed.applicationId}
            className="self-start"
            disabled={registering}
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              open({ kind: 'form', app: managed }, 'discord-edit-' + managed.applicationId)
            }
          >
            {localize('com_ui_discord_rotate')}
          </Button>
        </section>
        <section aria-labelledby="discord-commands-heading" className="flex flex-col gap-2">
          <h3 id="discord-commands-heading" className={labelVariants({ variant: 'section' })}>
            {localize('com_ui_discord_commands')}
          </h3>
          <Commands app={managed} principal={principal} />
        </section>
      </div>
    );
  } else if (removing) {
    const current = servers.find((guild) => guild.installationId === removing.installationId);
    const valid =
      guilds.isSuccess && current?.revision === removing.revision && current.state === 'active';
    title = removing.name;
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
        <div className="flex flex-col gap-1">
          <p className="text-text-secondary text-xs">{localize('com_ui_discord_application')}</p>
          <p className="text-text-primary text-sm [overflow-wrap:anywhere]">
            {applicationLabel(removing.applicationId)}
          </p>
        </div>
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
    const manageServer = (guild: DiscordGuildSummary) =>
      open({ kind: 'server', guild }, 'discord-server-' + guild.installationId);
    const pending = applications.find(
      (app) =>
        app.healthStatus !== 'token_invalid' && registration(app)?.data?.state !== 'registered',
    );
    let next: ReactNode = null;
    if (!steps.app) {
      next = (
        <Button
          id="discord-add-app"
          type="button"
          size="sm"
          disabled={registering}
          onClick={() => open({ kind: 'form', app: 'new' }, 'discord-add-app')}
        >
          {localize('com_ui_discord_add_app')}
        </Button>
      );
    } else if (!steps.commands && pending) {
      next = (
        <Button
          id="discord-setup-commands"
          type="button"
          size="sm"
          disabled={registering}
          onClick={() => open({ kind: 'app', id: pending.applicationId }, 'discord-setup-commands')}
        >
          {localize('com_ui_discord_register')}
        </Button>
      );
    } else if (!steps.server && registered[0]) {
      next = <Install applicationId={registered[0].applicationId} disabled={registering} primary />;
    }
    content = (
      <div className="flex flex-col gap-8">
        {conflict && <Alert variant="error">{localize('com_ui_discord_review_current')}</Alert>}
        {setup && (
          <Checklist
            steps={steps}
            app={applications[0] && (applications[0].name || applications[0].applicationId)}
            server={servers.find((guild) => guild.state === 'active')?.name}
            action={next}
          />
        )}
        {guilds.isError && (
          <ErrorCard
            message={localize('com_ui_discord_guild_error')}
            action={{ label: localize('com_ui_retry'), onClick: () => void guilds.refetch() }}
          />
        )}
        {applications.length > 0 && (
          <ul className="flex flex-col gap-8">
            {applications.map((app) => {
              const own = servers.filter((guild) => guild.applicationId === app.applicationId);
              const invalid = app.healthStatus === 'token_invalid';
              const name = app.name || app.applicationId;
              return (
                <li aria-label={name} key={app.applicationId} className="flex flex-col gap-4">
                  <div className="flex items-center gap-3">
                    <div className="min-w-0 flex-1">
                      <h3 className="text-text-primary text-sm font-medium [overflow-wrap:anywhere]">
                        {name}
                      </h3>
                      <p
                        className={cn(
                          'mt-0.5 text-xs',
                          invalid ? 'text-text-destructive' : 'text-text-secondary',
                        )}
                      >
                        {status(app)}
                      </p>
                    </div>
                    {enabled && (
                      <Button
                        id={'discord-manage-' + app.applicationId}
                        className="shrink-0"
                        type="button"
                        size="sm"
                        variant="outline"
                        aria-label={localize('com_ui_discord_manage_named', { 0: name })}
                        onClick={() =>
                          open(
                            { kind: 'app', id: app.applicationId },
                            'discord-manage-' + app.applicationId,
                          )
                        }
                      >
                        {localize('com_ui_manage')}
                      </Button>
                    )}
                  </div>
                  {invalid && !enabled && (
                    <Alert variant="error">
                      {localize('com_ui_discord_token_invalid_disabled')}
                    </Alert>
                  )}
                  {own.length > 0 && (
                    <div className="flex flex-col gap-3">
                      <h4 className={labelVariants({ variant: 'section' })}>
                        {localize('com_ui_discord_servers_heading')}
                      </h4>
                      <ul
                        aria-label={localize('com_ui_discord_servers_of', { 0: name })}
                        className="flex flex-col gap-3"
                      >
                        {own.map((guild) => (
                          <Server
                            key={guild.installationId}
                            guild={guild}
                            enabled={enabled}
                            disabled={registering}
                            subtitle={localize(
                              guild.state === 'active'
                                ? 'com_ui_discord_server_connected'
                                : 'com_ui_discord_server_off',
                            )}
                            onManage={() => manageServer(guild)}
                          />
                        ))}
                      </ul>
                    </div>
                  )}
                  {enabled && !invalid && (
                    <Install applicationId={app.applicationId} disabled={registering} quiet />
                  )}
                </li>
              );
            })}
          </ul>
        )}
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
                  subtitle={
                    guild.state === 'active'
                      ? applicationLabel(guild.applicationId)
                      : localize('com_ui_discord_guild_disconnected', {
                          0: applicationLabel(guild.applicationId),
                        })
                  }
                  onManage={() => manageServer(guild)}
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
        {enabled && steps.app && (
          <Button
            id="discord-add-app"
            type="button"
            variant="ghost"
            size="sm"
            // Pulls the label back to the column edge, so the action is not indented.
            className="-ms-3 self-start"
            disabled={registering}
            onClick={() => open({ kind: 'form', app: 'new' }, 'discord-add-app')}
          >
            <Plus className="size-4" aria-hidden="true" />
            {localize('com_ui_discord_add_another')}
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
      <OGDialog open={phase === 'open'} onOpenChange={close} triggerRef={manage}>
        <OGDialogTemplate
          className="max-w-xl"
          title={title}
          // Sub-views offer Back or Cancel, so only the overview shows the close button.
          showCloseButton={!busy && !sub}
          showCancelButton={false}
          headerClassName="text-start [overflow-wrap:anywhere]"
          mainClassName="max-h-[65dvh] overflow-y-auto"
          footerClassName={actions ? undefined : 'hidden'}
          buttons={actions}
          onOpenAutoFocus={(event) => {
            if (focusTitle()) event.preventDefault();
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
              <div
                key={view.kind === 'app' ? 'app' + view.id : view.kind}
                className="animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-2 motion-safe:duration-200 motion-reduce:animate-none"
              >
                {content}
              </div>
            </>
          }
        />
      </OGDialog>
    </section>
  );
}

type Step = 'app' | 'commands' | 'server';

const STEPS: ReadonlyArray<[Step, TranslationKeys, TranslationKeys]> = [
  ['app', 'com_ui_discord_step_app', 'com_ui_discord_step_app_help'],
  ['commands', 'com_ui_discord_step_commands', 'com_ui_discord_step_commands_help'],
  ['server', 'com_ui_discord_step_server', 'com_ui_discord_step_server_help'],
];

/** Shown only until an app, its slash commands and a connected server are in place. */
function Checklist({
  steps,
  app,
  server,
  action,
}: {
  steps: Record<Step, boolean>;
  app?: string;
  server?: string;
  action: ReactNode;
}) {
  const localize = useLocalize();
  const next = STEPS.findIndex(([key]) => !steps[key]);
  const done: Partial<Record<Step, string>> = { app, server };
  const rows = [
    ...STEPS.map(([key, label, help]) => ({
      key,
      label,
      done: steps[key],
      detail: steps[key] ? done[key] : localize(help),
    })),
    {
      key: 'channels',
      label: 'com_ui_discord_step_channels' as TranslationKeys,
      done: false,
      detail: localize('com_ui_discord_step_channels_help'),
    },
  ];
  return (
    <section aria-labelledby="discord-setup-heading" className="flex flex-col gap-4">
      <h3 id="discord-setup-heading" className={labelVariants({ variant: 'section' })}>
        {localize('com_ui_discord_setup_heading')}
      </h3>
      <ol className="flex flex-col gap-4">
        {rows.map((row, index) => {
          const current = index === next;
          return (
            <li
              key={row.key}
              aria-current={current ? 'step' : undefined}
              className="flex items-start gap-3"
            >
              <span
                aria-hidden="true"
                className={cn(
                  'flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium',
                  row.done && 'bg-status-success-subtle text-status-success',
                  !row.done && current && 'bg-button-primary text-text-inverted',
                  !row.done && !current && 'bg-surface-tertiary text-text-secondary',
                )}
              >
                {row.done ? <Check className="size-3.5" /> : index + 1}
              </span>
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <div className="min-w-0">
                  <p
                    className={cn(
                      'text-sm font-medium',
                      row.done || current ? 'text-text-primary' : 'text-text-secondary',
                    )}
                  >
                    {localize(row.label)}
                    <span className="sr-only">
                      {' '}
                      {localize(row.done ? 'com_ui_discord_step_done' : 'com_ui_discord_step_todo')}
                    </span>
                  </p>
                  {row.detail && (
                    <p className="text-text-secondary mt-0.5 text-xs text-pretty [overflow-wrap:anywhere]">
                      {row.detail}
                    </p>
                  )}
                </div>
                {current && action && <div className="flex">{action}</div>}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function Server({
  guild,
  enabled,
  disabled,
  subtitle,
  onManage,
}: {
  guild: DiscordGuildSummary;
  enabled: boolean;
  disabled: boolean;
  subtitle: string;
  onManage: () => void;
}) {
  const localize = useLocalize();
  return (
    <li aria-label={guild.name} className="flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <p className="text-text-primary text-sm [overflow-wrap:anywhere]">{guild.name}</p>
        <p className="text-text-secondary mt-0.5 text-xs [overflow-wrap:anywhere]">{subtitle}</p>
      </div>
      {guild.state === 'active' ? (
        <Button
          id={'discord-server-' + guild.installationId}
          className="shrink-0"
          disabled={disabled}
          type="button"
          size="sm"
          variant="outline"
          aria-label={localize('com_ui_discord_manage_named', { 0: guild.name })}
          onClick={onManage}
        >
          {localize('com_ui_manage')}
        </Button>
      ) : (
        enabled && <Install applicationId={guild.applicationId} guild={guild} disabled={disabled} />
      )}
    </li>
  );
}

function Install({
  applicationId,
  guild,
  disabled,
  primary = false,
  quiet = false,
}: {
  applicationId: string;
  guild?: DiscordGuildSummary;
  disabled: boolean;
  /** The checklist's next step. */
  primary?: boolean;
  /** The calm text action that ends an app's servers. */
  quiet?: boolean;
}) {
  const localize = useLocalize();
  let label = localize(guild ? 'com_ui_slack_workspaces_reconnect' : 'com_ui_discord_install');
  if (quiet) label = localize('com_ui_discord_connect_server');
  const name = guild ? localize('com_ui_slack_reconnect_named', { 0: guild.name }) : undefined;
  let variant: 'default' | 'ghost' | 'outline' = 'outline';
  if (primary) variant = 'default';
  else if (quiet) variant = 'ghost';
  const body = (
    <>
      {quiet && <Plus className="size-4" aria-hidden="true" />}
      {label}
    </>
  );
  if (disabled) {
    return (
      <Button
        type="button"
        disabled
        size="sm"
        variant={variant}
        className={cn('shrink-0 self-start', quiet && '-ms-3')}
        aria-label={name}
      >
        {body}
      </Button>
    );
  }
  const params = new URLSearchParams({ applicationId });
  if (guild) params.set('installationId', guild.installationId);
  return (
    <Button
      asChild
      size="sm"
      variant={variant}
      className={cn('shrink-0 self-start', quiet && '-ms-3')}
    >
      {/* The prose rule `.dark li a` would otherwise paint it as an inline link. */}
      <Link
        to={'/channels/discord/install?' + params}
        aria-label={name}
        className={cn('no-underline', primary ? 'text-text-inverted!' : 'text-text-primary!')}
      >
        {body}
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
