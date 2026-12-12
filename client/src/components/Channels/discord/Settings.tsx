import { useCallback, useId, useRef, useMemo, useState, useEffect } from 'react';
import axios from 'axios';
import { Link } from 'react-router-dom';
import { Check, Plus } from 'lucide-react';
import { Check as Copied, Copy } from 'lucide';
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
  IconButton,
  MorphIcon,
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
import type { TranslationKeys } from '~/hooks';
import SharedLinkCopyButton from '~/components/Conversations/ConvoOptions/SharedLinkCopyButton';
import { useCopyToClipboard, useGetAgentsConfig, useLocalize } from '~/hooks';
import PanelTransition from '~/components/ui/PanelTransition';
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
    // Forms focus their first field and the server view its Cancel; the app view starts at its title.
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
  /** A rejected token outranks a registration cached from before the rejection. */
  const registered = applications.filter(
    (app) =>
      app.healthStatus !== 'token_invalid' && registration(app)?.data?.state === 'registered',
  );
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
  /** Onboarding only: once a server is connected, faults show on their app instead. Without an
   *  app it stays, even beside servers left from a removed app, since it holds the only Add. */
  const setup = enabled && settled && (!steps.app || !steps.server);

  const editing = enabled && form !== null && !staleForm;
  const removing = view.kind === 'server' ? view.guild : null;
  /** Like the forms, the app view holds setup actions, so a disabled config falls back to the inventory. */
  const appView = enabled && view.kind === 'app' && !!managed && !editing;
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
  } else if (appView && managed) {
    const invalid = managed.healthStatus === 'token_invalid';
    const rotate = () =>
      open({ kind: 'form', app: managed }, 'discord-edit-' + managed.applicationId);
    title = managed.name || managed.applicationId;
    content = (
      <div className="flex flex-col gap-6">
        {invalid && (
          <ErrorCard
            message={localize('com_ui_discord_token_invalid')}
            action={{ label: localize('com_ui_discord_rotate'), onClick: rotate }}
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
        {callback && <Callback url={callback} section />}
        {!invalid && (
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
              onClick={rotate}
            >
              {localize('com_ui_discord_rotate')}
            </Button>
          </section>
        )}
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
            {names.get(removing.applicationId) || removing.applicationId}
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
    const manageServer = (guild: DiscordGuildSummary) => {
      // A failure belongs to the server it happened on, not the next one opened.
      disconnect.reset();
      open({ kind: 'server', guild }, 'discord-server-' + guild.installationId);
    };
    const pending = applications.find((app) => !registered.includes(app));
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
      const invalid = pending.healthStatus === 'token_invalid';
      next = (
        <Button
          id="discord-setup-commands"
          type="button"
          size="sm"
          disabled={registering}
          onClick={() =>
            open(
              invalid ? { kind: 'form', app: pending } : { kind: 'app', id: pending.applicationId },
              'discord-setup-commands',
            )
          }
        >
          {localize(invalid ? 'com_ui_discord_rotate' : 'com_ui_discord_setup_commands')}
        </Button>
      );
    } else if (!steps.server && registered[0]) {
      next = <Install applicationId={registered[0].applicationId} disabled={registering} primary />;
    }
    content = (
      <div className="flex flex-col gap-7">
        {conflict && <Alert variant="error">{localize('com_ui_discord_review_current')}</Alert>}
        {setup && (
          <Checklist
            steps={steps}
            app={applications[0] && (applications[0].name || applications[0].applicationId)}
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
          <ul className="flex flex-col gap-7">
            {applications.map((app) => {
              const own = servers.filter((guild) => guild.applicationId === app.applicationId);
              const invalid = app.healthStatus === 'token_invalid';
              /** During setup the checklist connects the first registered app; any other one keeps its own action. */
              const connectable =
                enabled &&
                !invalid &&
                (!setup || (registered.includes(app) && app !== registered[0]));
              const name = app.name || app.applicationId;
              const [line, tone] = status(app);
              return (
                <li aria-label={name} key={app.applicationId} className="flex flex-col gap-3">
                  <div className="flex items-start gap-3">
                    <Icon name={name} src={appImage(app)} />
                    <div className="min-w-0 flex-1">
                      <h3 className="text-text-primary text-sm font-semibold [overflow-wrap:anywhere]">
                        {name}
                      </h3>
                      {app.name && <AppId id={app.applicationId} />}
                      <Status tone={tone}>{line}</Status>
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
                  {(own.length > 0 || connectable) && (
                    // Servers belong to their app, so they sit one step in from its name.
                    <div className="flex flex-col gap-2.5 ps-4">
                      {own.length > 0 && (
                        <h4 className={labelVariants({ variant: 'section' })}>
                          {localize('com_ui_discord_servers_heading')}
                        </h4>
                      )}
                      <ul
                        aria-label={localize('com_ui_discord_servers_of', { 0: name })}
                        className="flex flex-col gap-2.5 empty:hidden"
                      >
                        {own.map((guild) => (
                          <Server
                            key={guild.installationId}
                            guild={guild}
                            enabled={enabled}
                            disabled={registering}
                            onManage={() => manageServer(guild)}
                          />
                        ))}
                      </ul>
                      {connectable && (
                        <Install applicationId={app.applicationId} disabled={registering} quiet />
                      )}
                    </div>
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
        {enabled && !setup && steps.server && (
          <p className="text-text-secondary text-xs text-pretty">
            {localize('com_ui_discord_next_channels')}
          </p>
        )}
        {enabled && steps.app && (
          <Button
            id="discord-add-app"
            type="button"
            variant="inline-link"
            className="self-start"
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
          ref={dialog}
          className="max-w-xl"
          title={title}
          // Forms and the confirmation offer Cancel, so they leave out the close button.
          showCloseButton={!busy && (!sub || appView)}
          showCancelButton={false}
          headerClassName="text-start [overflow-wrap:anywhere]"
          mainClassName="max-h-[65dvh] overflow-y-auto"
          footerClassName={actions || appView ? undefined : 'hidden'}
          // Back joins the right-aligned footer actions, as in the other views' Cancel.
          buttons={
            appView ? (
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button type="button" variant="outline" onClick={back}>
                  {localize('com_ui_back')}
                </Button>
              </div>
            ) : (
              actions
            )
          }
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
                  Without a footer, only the ring room stays below the list, so the bottom matches the top. */}
              <div
                className={cn(
                  '-mt-1 flow-root overflow-x-clip py-1',
                  actions || appView ? '-mb-1' : '-mb-2',
                )}
              >
                <AutoHeight>
                  <PanelTransition
                    id={view.kind === 'app' ? 'app' + view.id : view.kind}
                    from={from}
                    skipInitial
                  >
                    {content}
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

type Step = 'app' | 'commands' | 'server';
type Tone = 'success' | 'warning' | 'neutral';

const STEPS: ReadonlyArray<[Step, TranslationKeys, TranslationKeys, TranslationKeys]> = [
  [
    'app',
    'com_ui_discord_step_app',
    'com_ui_discord_step_app_done',
    'com_ui_discord_step_app_help',
  ],
  [
    'commands',
    'com_ui_discord_step_commands',
    'com_ui_discord_step_commands_done',
    'com_ui_discord_step_commands_help',
  ],
  [
    'server',
    'com_ui_discord_step_server',
    'com_ui_discord_step_server_done',
    'com_ui_discord_step_server_help',
  ],
];

const DOT: Record<Tone, string> = {
  success: 'bg-status-success',
  warning: 'bg-status-warning',
  neutral: 'bg-status-neutral',
};

/** A row's status line: the dot carries the state, the words stay calm. */
function Status({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <p className="text-text-secondary mt-0.5 flex items-center gap-1.5 text-xs">
      <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', DOT[tone])} />
      <span className="[overflow-wrap:anywhere]">{children}</span>
    </p>
  );
}

/** The three steps this dialog owns, shown only until a server is connected. */
function Checklist({
  steps,
  app,
  action,
}: {
  steps: Record<Step, boolean>;
  app?: string;
  action: ReactNode;
}) {
  const localize = useLocalize();
  const next = STEPS.findIndex(([key]) => !steps[key]);
  return (
    <section aria-labelledby="discord-setup-heading" className="flex flex-col gap-4">
      <h3 id="discord-setup-heading" className={labelVariants({ variant: 'section' })}>
        {localize('com_ui_discord_setup_heading')}
      </h3>
      <ol className="flex flex-col gap-4">
        {STEPS.map(([key, todo, finished, help], index) => {
          const done = steps[key];
          const current = index === next;
          let detail: string | undefined = localize(help);
          if (done) detail = key === 'app' ? app : undefined;
          return (
            <li
              key={key}
              aria-current={current ? 'step' : undefined}
              className="flex items-start gap-3"
            >
              <span
                aria-hidden="true"
                className={cn(
                  'flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium',
                  done && 'bg-status-success-subtle text-status-success',
                  !done && current && 'bg-button-primary text-text-inverted',
                  !done && !current && 'bg-surface-tertiary text-text-secondary',
                )}
              >
                {done ? <Check className="size-3.5" /> : index + 1}
              </span>
              <div className="flex min-h-6 min-w-0 flex-1 flex-col justify-center gap-2">
                <div className="min-w-0">
                  <p
                    className={cn(
                      'text-sm font-medium',
                      done || current ? 'text-text-primary' : 'text-text-secondary',
                    )}
                  >
                    {localize(done ? finished : todo)}
                    {!done && (
                      <span className="sr-only"> {localize('com_ui_discord_step_todo')}</span>
                    )}
                  </p>
                  {detail && (
                    <p className="text-text-secondary mt-0.5 text-xs text-pretty [overflow-wrap:anywhere]">
                      {detail}
                    </p>
                  )}
                </div>
                {current && action && <div className="flex">{action}</div>}
              </div>
            </li>
          );
        })}
      </ol>
      <p className="text-text-secondary text-xs text-pretty">
        {localize('com_ui_discord_next_channels')}
      </p>
    </section>
  );
}

function Server({
  guild,
  enabled,
  disabled,
  onManage,
}: {
  guild: DiscordGuildSummary;
  enabled: boolean;
  disabled: boolean;
  onManage: () => void;
}) {
  const localize = useLocalize();
  const active = guild.state === 'active';
  return (
    <li aria-label={guild.name} className="flex items-start gap-3">
      <Icon name={guild.name} src={serverImage(guild)} />
      <div className="min-w-0 flex-1">
        <p className="text-text-primary text-sm [overflow-wrap:anywhere]">{guild.name}</p>
        <Status tone={active ? 'success' : 'neutral'}>
          {localize(active ? 'com_ui_discord_server_connected' : 'com_ui_discord_server_off')}
        </Status>
      </div>
      {active ? (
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
  let variant: 'default' | 'inline-link' | 'outline' = 'outline';
  if (primary) variant = 'default';
  else if (quiet) variant = 'inline-link';
  const size = quiet ? undefined : 'sm';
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
  // The prose rule `.dark li a` would otherwise paint these as inline links.
  let ink = 'text-text-primary!';
  if (primary) ink = 'text-text-inverted!';
  else if (quiet) ink = 'text-text-secondary! hover:text-text-primary!';
  return (
    <Button asChild size={size} variant={variant} className="shrink-0 self-start">
      <Link
        to={'/channels/discord/install?' + params}
        aria-label={name}
        className={cn('no-underline', ink)}
      >
        {body}
      </Link>
    </Button>
  );
}

/** The app's ID beside its name, so an admin can match it to the Discord Developer Portal. */
function AppId({ id }: { id: string }) {
  const localize = useLocalize();
  const [copied, setCopied] = useState(false);
  const copy = useCopyToClipboard({ text: id });
  return (
    <div className="flex items-center gap-1">
      <p className="text-text-secondary font-mono text-xs [overflow-wrap:anywhere] tabular-nums">
        <span className="sr-only">{localize('com_ui_discord_app_id')} </span>
        {id}
      </p>
      <IconButton
        size="xs"
        label={localize(copied ? 'com_ui_copied' : 'com_ui_discord_copy_app_id')}
        onClick={() => copy(setCopied)}
      >
        <MorphIcon icon={copied ? Copied : Copy} className="size-3.5" />
      </IconButton>
    </div>
  );
}

function Callback({ url, section = false }: { url: string; section?: boolean }) {
  const localize = useLocalize();
  const id = useId();
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5">
        <Label htmlFor={id} variant={section ? 'section' : undefined} className="w-fit">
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
