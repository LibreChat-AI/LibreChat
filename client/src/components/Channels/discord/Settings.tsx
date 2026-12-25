import { useCallback, useId, useRef, useMemo, useState, useEffect } from 'react';
import axios from 'axios';
import { MessageSquare, Plus } from 'lucide-react';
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
  OGDialogFooter,
  Label,
  labelVariants,
} from '@librechat/client';
import type {
  DiscordGuildSummary,
  DiscordApplicationSummary,
  DiscordRegistrationStatus,
} from 'librechat-data-provider';
import type { ReactNode, RefObject } from 'react';
import type { Tone } from './Icon';
import SharedLinkCopyButton from '~/components/Conversations/ConvoOptions/SharedLinkCopyButton';
import { useGetAgentsConfig, useLocalize } from '~/hooks';
import SettingsRow from '~/components/Nav/Settings/Row';
import Icon, { appImage, serverImage } from './Icon';
import { useDiscordApplications } from './queries';
import ErrorCard from '~/components/ui/ErrorCard';
import ProviderIcon from '../links/ProviderIcon';
import Refresh, { useRefresh } from './Refresh';
import Application from './Application';
import useNotify from '../useNotify';
import AddButton from '../AddButton';
import Commands from './Commands';
import Loading from '../Loading';
import Hint from '../links/Hint';
import Connect from './Connect';
import Reveal from './Reveal';
import Empty from '../Empty';

type Registration = { data?: DiscordRegistrationStatus; isLoading: boolean; isError: boolean };

export default function DiscordSettings({ hint = 'dialog' }: { hint?: 'dialog' | 'row' }) {
  const { agentsConfig } = useGetAgentsConfig();
  const discordEnabled =
    agentsConfig?.channels?.enabled === true && agentsConfig.channels.discord?.enabled === true;
  const { query, principal, available, mayHaveApplications } = useDiscordApplications();
  if (!available || (!discordEnabled && !mayHaveApplications)) return null;
  return (
    <Management
      hint={hint}
      key={principal}
      query={query}
      principal={principal}
      enabled={discordEnabled}
    />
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

/** Focuses the dialog's `data-autofocus` control (a form's field, a confirmation's Cancel), else
 *  its title. */
function focusFirst(dialog: HTMLElement | null) {
  const target = dialog?.querySelector<HTMLElement>('[data-autofocus]');
  if (!target) return focusTitle(dialog);
  target.focus();
  return true;
}

/** A dialog opened from another one, on top of it. */
function Layer({
  open,
  title,
  busy,
  confirm = false,
  dialogRef,
  failure,
  onClose,
  onRestore,
  children,
}: {
  open: boolean;
  title: string;
  busy: boolean;
  /** A confirmation answers with Cancel or Confirm only, so it has no X. */
  confirm?: boolean;
  dialogRef?: RefObject<HTMLDivElement>;
  /** An inventory failure with its Retry, shown in place of the content, which stays mounted. */
  failure?: ReactNode;
  onClose: () => void;
  /** Puts focus back on the control that opened this dialog. */
  onRestore: () => void;
  children: ReactNode;
}) {
  const own = useRef<HTMLDivElement>(null);
  const ref = dialogRef ?? own;
  const failed = failure != null && failure !== false;
  const recovered = useRef(failed);
  // The Retry that held focus is gone once the inventory is back, so focus starts over.
  useEffect(() => {
    if (recovered.current && !failed) focusFirst(ref.current);
    recovered.current = failed;
  }, [failed, ref]);
  return (
    <OGDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <OGDialogTemplate
        ref={ref}
        className={confirm ? 'max-w-md' : 'max-w-xl'}
        title={title}
        showCloseButton={!busy && !confirm}
        showCancelButton={false}
        headerClassName="text-start [overflow-wrap:anywhere]"
        mainClassName="max-h-[65dvh] overflow-y-auto"
        // Actions end the content, so they stay one row at every width.
        footerClassName="hidden"
        onOpenAutoFocus={(event) => {
          if (focusFirst(ref.current)) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onRestore();
        }}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        // A stray click must not drop a typed token or a pending confirmation.
        onInteractOutside={(event) => event.preventDefault()}
        main={
          <>
            {failure}
            <div className={failed ? 'hidden' : 'contents'}>{children}</div>
          </>
        }
      />
    </OGDialog>
  );
}

type Opened<T> = { value: T; open: boolean };

/** Closes a nested dialog but keeps its subject, so its content stays while it animates out. */
const shut = <T,>(item: Opened<T> | null) => (item ? { ...item, open: false } : null);

function Management({
  hint,
  query,
  principal,
  enabled,
}: {
  hint: 'dialog' | 'row';
  query: ReturnType<typeof useDiscordApplications>['query'];
  principal: string;
  enabled: boolean;
}) {
  const localize = useLocalize();
  const client = useQueryClient();
  const notify = useNotify();
  const [phase, setPhase] = useState<'closed' | 'open' | 'closing'>('closed');
  const manage = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const bot = useRef<HTMLDivElement>(null);
  const confirmationId = useId();
  const deletionId = useId();
  const formId = useId();
  const saving = useIsMutating({ mutationKey: [MutationKeys.discordConfigure, principal] }) > 0;
  const registering = useIsMutating({ mutationKey: [MutationKeys.discordRegister, principal] }) > 0;
  const [ready, setReady] = useState(false);
  const [managing, setManaging] = useState<Opened<string> | null>(null);
  const [form, setForm] = useState<Opened<DiscordApplicationSummary | 'new'> | null>(null);
  const [removing, setRemoving] = useState<Opened<DiscordGuildSummary> | null>(null);
  const [deleting, setDeleting] = useState<Opened<DiscordApplicationSummary> | null>(null);
  /** Focuses the control that opened a dialog, else the title of the dialog now in front. */
  const restore = (id: string) => {
    const target = document.getElementById(id);
    const shown = (node: Element | null | undefined) =>
      node?.closest('[role="dialog"]')?.getAttribute('data-state') === 'open';
    if (target && shown(target)) target.focus();
    else focusTitle([bot.current, list.current].find((node) => shown(node)) ?? null);
  };
  /** Closes every nested dialog, back to the list. */
  const home = useCallback(() => {
    setManaging(shut);
    setForm(shut);
    setRemoving(shut);
    setDeleting(shut);
  }, []);
  /** Something changed under the manager, so what they asked for was not done. */
  const changed = useCallback(() => notify.error('com_ui_discord_review_current'), [notify]);
  const applications = useMemo(
    () => query.data?.pages.flatMap((page) => page.applications) ?? [],
    [query.data],
  );
  const editing = form?.open === true ? form.value : null;
  const staleForm =
    editing != null &&
    editing !== 'new' &&
    query.isSuccess &&
    !saving &&
    !applications.some(
      (app) => app.applicationId === editing.applicationId && app.revision === editing.revision,
    );
  const managed = managing
    ? applications.find((app) => app.applicationId === managing.value)
    : undefined;
  const staleApp = managing?.open === true && query.isSuccess && !managed;
  useEffect(() => {
    if (!staleForm && !staleApp) return;
    changed();
    home();
  }, [staleForm, staleApp, home, changed]);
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
      enabled:
        enabled && (phase !== 'closed' || hint === 'row') && app.healthStatus !== 'token_invalid',
      retry: false,
      cacheTime: 0,
    })),
  });
  const reloadGuilds = useCallback(
    () => void client.invalidateQueries([QueryKeys.discordGuilds, principal]),
    [client, principal],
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
      if (!axios.isAxiosError(error) || error.response?.status !== 409) {
        notify.error('com_ui_discord_disconnect_error');
        return;
      }
      changed();
      await refresh();
      home();
    },
    onSuccess: async () => {
      await refresh();
      setRemoving(shut);
      notify.success('com_ui_discord_server_removed');
    },
  });
  const removal = useMutation({
    mutationKey: [MutationKeys.discordRemove, principal],
    mutationFn: (app: DiscordApplicationSummary) =>
      dataService.removeDiscordApplication(app.applicationId, app.revision),
    onError: async (error) => {
      if (!axios.isAxiosError(error) || error.response?.status !== 409) {
        notify.error('com_ui_discord_remove_error');
        return;
      }
      changed();
      await refresh();
      home();
    },
    onSuccess: async () => {
      // Back to the list first, so the app leaving it is not read as a conflict.
      home();
      notify.success('com_ui_discord_removed');
      await Promise.all([
        refresh(),
        client.invalidateQueries([QueryKeys.discordAgentBindings, principal]),
      ]);
    },
  });
  const servers = useMemo(
    () => guilds.data?.pages.flatMap((page) => page.guilds) ?? [],
    [guilds.data],
  );
  const busy = saving || registering || disconnect.isLoading || removal.isLoading;
  const close = (next: boolean) => {
    if (!next && busy) return;
    if (next) {
      setManaging(null);
      setForm(null);
      setRemoving(null);
      setDeleting(null);
      disconnect.reset();
      removal.reset();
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
    // The bot dialog shows no slash command state, so a conflict carries its fix here.
    if (state?.state === 'conflict' && state.command)
      return [
        localize(
          state.action === 'delete_replacement_and_register'
            ? 'com_ui_discord_command_replaced'
            : 'com_ui_discord_command_conflict',
          { 0: '/' + state.command },
        ),
        'warning',
      ];
    if (state?.state === 'conflict')
      return [localize('com_ui_discord_app_command_attention'), 'warning'];
    if (state?.state === 'missing')
      return [localize('com_ui_discord_app_command_missing'), 'warning'];
    if (state?.state !== 'registered')
      return [localize('com_ui_discord_app_commands_needed'), 'warning'];
    const live = servers.some(
      (guild) => guild.applicationId === app.applicationId && guild.state === 'active',
    );
    if (live) return [localize('com_ui_discord_app_ready'), 'success'];
    // "No servers" needs the whole list; a loading, failed or partial one only says it is unknown.
    if (guilds.isLoading) return [localize('com_ui_loading'), 'neutral'];
    if (!guilds.isSuccess || guilds.hasNextPage)
      return [localize('com_ui_discord_app_servers_unknown'), 'neutral'];
    return [localize('com_ui_discord_app_no_servers'), 'neutral'];
  };
  const removeServer = (guild: DiscordGuildSummary) => {
    // A failure belongs to the server it happened on, not the next one opened.
    disconnect.reset();
    setRemoving({ value: guild, open: true });
  };
  const again = useRefresh(guilds);
  const reload = useRefresh(query);
  const retryGuilds = {
    label: (
      <>
        <Refresh spinning={again.busy} />
        {localize('com_ui_retry')}
      </>
    ),
    disabled: again.busy,
    'aria-busy': again.busy,
    onClick: again.run,
  };
  const guildError = (gap: 3 | 4 | 6) => (
    <Reveal open={again.failed} gap={gap}>
      <ErrorCard message={localize('com_ui_discord_guild_error')} action={retryGuilds} />
    </Reveal>
  );
  const serverList = (items: DiscordGuildSummary[]) =>
    items.map((guild) => (
      <Server
        key={guild.installationId}
        guild={guild}
        enabled={enabled}
        disabled={registering}
        onDisconnect={() => removeServer(guild)}
        onRefresh={reloadGuilds}
      />
    ));

  /** An inventory failure shows in the dialog in front, where its Retry can be reached. */
  const failure = phase !== 'closed' && reload.failed && (
    <ErrorCard
      message={localize('com_ui_discord_management_error')}
      action={{
        label: (
          <>
            <Refresh spinning={reload.busy} />
            {localize('com_ui_retry')}
          </>
        ),
        disabled: reload.busy,
        'aria-busy': reload.busy,
        onClick: reload.run,
      }}
    />
  );
  const formOpen = form?.open === true && enabled && !staleForm;
  let top: 'list' | 'bot' | 'form' | 'confirm' = 'list';
  if (formOpen) top = 'form';
  else if (removing?.open || deleting?.open) top = 'confirm';
  else if (managing?.open) top = 'bot';

  let credentials: ReactNode = null;
  if (form) {
    const app = form.value;
    const opener = app === 'new' ? 'discord-add-app' : 'discord-edit-' + app.applicationId;
    credentials = (
      <Layer
        open={formOpen}
        title={
          app === 'new'
            ? localize('com_ui_discord_add_app')
            : localize('com_ui_discord_named_credentials', { 0: app.name || app.applicationId })
        }
        busy={busy}
        failure={top === 'form' && failure}
        onClose={() => setForm(shut)}
        onRestore={() => restore(opener)}
      >
        <div className="flex flex-col gap-6">
          <Application
            id={formId}
            key={app === 'new' ? 'new' : app.revision}
            verified={query.isSuccess}
            app={app === 'new' ? undefined : app}
            callback={app === 'new' && callback ? <Callback url={callback} /> : null}
            principal={principal}
            onReady={setReady}
            onSaved={async () => {
              await refresh();
              setForm(shut);
            }}
            onConflict={async () => {
              changed();
              await refresh();
              home();
            }}
          />
          {query.isSuccess && (
            <OGDialogFooter className="items-center">
              <Button
                type="button"
                variant="outline"
                disabled={saving}
                onClick={() => setForm(shut)}
              >
                {localize('com_ui_cancel')}
              </Button>
              <Button type="submit" form={formId} variant="submit" disabled={saving || !ready}>
                {localize('com_ui_save')}
              </Button>
            </OGDialogFooter>
          )}
        </div>
      </Layer>
    );
  }

  let confirmation: ReactNode = null;
  if (removing) {
    const guild = removing.value;
    const current = servers.find((item) => item.installationId === guild.installationId);
    const valid =
      guilds.isSuccess && current?.revision === guild.revision && current.state === 'active';
    confirmation = (
      <Layer
        open={removing.open}
        title={localize('com_ui_discord_disconnect_named', { 0: guild.name })}
        busy={busy}
        confirm
        failure={top === 'confirm' && failure}
        onClose={() => setRemoving(shut)}
        onRestore={() => restore('discord-server-' + guild.installationId)}
      >
        <div className="flex flex-col gap-6">
          <div className="flex flex-col gap-4">
            <p id={confirmationId} className="text-text-secondary text-sm text-pretty">
              {localize('com_ui_discord_disconnect_explain')}
            </p>
            {guildError(4)}
            {removing.open && !valid && guilds.isSuccess && !disconnect.isLoading && (
              <Alert variant="error">{localize('com_ui_discord_review_current')}</Alert>
            )}
          </div>
          {/* Cancel leads and the solid red Confirm ends the row, as in the owner's drawing. */}
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <Button
              data-autofocus
              aria-describedby={confirmationId}
              type="button"
              variant="outline"
              disabled={disconnect.isLoading}
              onClick={() => setRemoving(shut)}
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
        </div>
      </Layer>
    );
  }
  let deletion: ReactNode = null;
  if (deleting) {
    const app = deleting.value;
    const name = app.name || app.applicationId;
    const current = applications.find((item) => item.applicationId === app.applicationId);
    const valid = query.isSuccess && current?.revision === app.revision;
    deletion = (
      <Layer
        open={deleting.open}
        title={localize('com_ui_discord_remove_named', { 0: name })}
        busy={busy}
        confirm
        failure={top === 'confirm' && failure}
        onClose={() => setDeleting(shut)}
        onRestore={() => restore('discord-remove-' + app.applicationId)}
      >
        <div className="flex flex-col gap-6">
          <div className="flex flex-col gap-4">
            <p id={deletionId} className="text-text-secondary text-sm text-pretty">
              {localize('com_ui_discord_remove_explain')}
            </p>
          </div>
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <Button
              data-autofocus
              aria-describedby={deletionId}
              type="button"
              variant="outline"
              disabled={removal.isLoading}
              onClick={() => setDeleting(shut)}
            >
              {localize('com_ui_cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              aria-describedby={deletionId}
              disabled={!valid || query.isFetching || removal.isLoading}
              onClick={() => {
                if (valid && !query.isFetching) removal.mutate(current);
              }}
            >
              {localize('com_ui_confirm')}
            </Button>
          </div>
        </div>
      </Layer>
    );
  }
  /** Each dialog nests inside the one that opened it, so it closes back to it. */
  const fromBot = managing?.open === true;

  let botDialog: ReactNode = null;
  if (managing && managed) {
    const invalid = managed.healthStatus === 'token_invalid';
    const own = servers.filter((guild) => guild.applicationId === managed.applicationId);
    const editId = 'discord-edit-' + managed.applicationId;
    const name = managed.name || managed.applicationId;
    botDialog = (
      <Layer
        open={managing.open}
        title={name}
        busy={busy}
        dialogRef={bot}
        failure={top === 'bot' && failure}
        onClose={() => setManaging(shut)}
        onRestore={() => restore('discord-manage-' + managed.applicationId)}
      >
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
                </div>
                <Button
                  id={editId}
                  className="shrink-0"
                  disabled={registering}
                  type="button"
                  size="sm"
                  variant={invalid ? 'submit' : 'outline'}
                  aria-label={localize('com_ui_discord_manage_credentials')}
                  onClick={() => setForm({ value: managed, open: true })}
                >
                  {localize('com_ui_manage')}
                </Button>
              </div>
            </div>
          )}
          <section aria-labelledby="discord-servers-heading" className="flex flex-col gap-3">
            {/* The Agent Builder's row head: the label and its info, then Add at the far end. */}
            <div className="flex items-center gap-3">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <h3 id="discord-servers-heading" className="text-text-primary text-sm font-medium">
                  {localize('com_ui_discord_servers_heading')}
                </h3>
                {enabled && (
                  <InfoHoverCard icon="info" text={localize('com_ui_discord_servers_help')} />
                )}
              </div>
              {enabled && !invalid && (
                <Connect
                  applicationId={managed.applicationId}
                  disabled={registering}
                  onRefresh={reloadGuilds}
                />
              )}
            </div>
            {guildError(3)}
            {guilds.isLoading && <Loading />}
            <ul
              aria-label={localize('com_ui_discord_servers_of', { 0: name })}
              className="flex flex-col gap-3 empty:hidden"
            >
              {serverList(own)}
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
          </section>
          <div className="flex justify-end">
            <Button
              id={'discord-remove-' + managed.applicationId}
              type="button"
              variant="destructive"
              disabled={registering}
              aria-label={localize('com_ui_discord_remove_named', { 0: name })}
              onClick={() => {
                // A failure belongs to the app it happened on, not the next one opened.
                removal.reset();
                setDeleting({ value: managed, open: true });
              }}
            >
              {localize('com_ui_discord_remove_app')}
            </Button>
          </div>
        </div>
        {form?.value !== 'new' && credentials}
        {removing?.value && fromBot && confirmation}
        {deletion}
      </Layer>
    );
  }

  /* Only a bot shown as ready answers /link: a usable token, its commands and a server. */
  const connected = applications.some((app) => status(app)[1] === 'success');
  /* With pages left to read, a later one may still hold an app. */
  const empty = applications.length === 0 && !query.hasNextPage;

  let content: ReactNode = null;
  if (phase !== 'closed' && !query.isSuccess && !query.isError) content = <Loading />;
  else if (phase !== 'closed' && query.isSuccess) {
    const known = new Set(applications.map((app) => app.applicationId));
    const orphans = servers.filter((guild) => !known.has(guild.applicationId));
    const Add = empty ? Button : AddButton;
    const add = enabled && (
      <Add
        id="discord-add-app"
        type="button"
        /* The empty state's button is what the dialog is for; under a list it stays quiet. */
        {...(empty && { variant: 'submit' as const })}
        disabled={registering}
        onClick={() => setForm({ value: 'new', open: true })}
      >
        <Plus className="size-4" aria-hidden="true" />
        {localize('com_ui_discord_add_app')}
      </Add>
    );
    content = (
      <div className="flex flex-col gap-6">
        {empty && (
          <Empty
            icon={MessageSquare}
            title={localize('com_ui_discord_empty')}
            description={localize(
              enabled ? 'com_ui_discord_step_app_help' : 'com_ui_discord_app_paused',
            )}
            action={add}
          />
        )}
        {/* The list, and under it the add button where the rows keep theirs. */}
        {!empty && (
          <div className="flex flex-col gap-1">
            <ul
              aria-label={localize('com_ui_discord_applications')}
              className="flex flex-col gap-4"
            >
              {applications.map((app) => {
                const name = app.name || app.applicationId;
                const [label, tone] = status(app);
                return (
                  <li aria-label={name} key={app.applicationId} className="flex items-center gap-3">
                    <Icon name={name} src={appImage(app)} status={{ tone, label }} />
                    <p className="text-text-primary min-w-0 flex-1 text-sm font-medium [overflow-wrap:anywhere]">
                      {name}
                    </p>
                    <Button
                      id={'discord-manage-' + app.applicationId}
                      className="shrink-0"
                      type="button"
                      size="sm"
                      variant="outline"
                      aria-label={localize('com_ui_discord_manage_named', { 0: name })}
                      onClick={() => setManaging({ value: app.applicationId, open: true })}
                    >
                      {localize('com_ui_manage')}
                    </Button>
                  </li>
                );
              })}
            </ul>
            {hint === 'dialog' && connected && <Hint provider="discord" />}
            {add}
          </div>
        )}
        {guildError(6)}
        {/* Servers left by a removed app have no bot view, so they stay here to be disconnected. */}
        {orphans.length > 0 && (
          <section aria-labelledby="discord-guilds-heading" className="flex flex-col gap-3">
            <h3 id="discord-guilds-heading" className={labelVariants({ variant: 'section' })}>
              {localize('com_ui_discord_servers_heading')}
            </h3>
            <ul className="flex flex-col gap-3">{serverList(orphans)}</ul>
          </section>
        )}
        {guilds.isLoading && !empty && <Loading />}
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
    <>
      {hint === 'row' && connected && <Hint provider="discord" />}
      <section className="py-1" aria-label={localize('com_ui_discord_applications')}>
        <SettingsRow
          heading="h3"
          icon={<ProviderIcon provider="discord" />}
          label={localize('com_ui_discord_name')}
          description={summary}
        >
          <Button
            ref={manage}
            type="button"
            variant="outline"
            aria-label={localize('com_ui_discord_manage_apps')}
            onClick={() => close(true)}
          >
            {localize('com_ui_manage')}
          </Button>
        </SettingsRow>
        <OGDialog open={phase === 'open'} onOpenChange={close}>
          <OGDialogTemplate
            ref={list}
            className="max-w-xl"
            title={localize('com_ui_discord_name')}
            showCloseButton={!busy}
            showCancelButton={false}
            headerClassName="text-start [overflow-wrap:anywhere]"
            mainClassName="max-h-[65dvh] overflow-y-auto"
            // Add Discord app ends the content, so it stays one row at every width.
            footerClassName="hidden"
            onOpenAutoFocus={(event) => {
              if (focusTitle(list.current)) event.preventDefault();
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              setPhase((current) => (current === 'closing' ? 'closed' : current));
              manage.current?.focus();
            }}
            onEscapeKeyDown={(event) => {
              if (busy) event.preventDefault();
            }}
            onInteractOutside={(event) => {
              if (busy) event.preventDefault();
            }}
            main={
              <>
                {top === 'list' && failure}
                {content}
                {botDialog}
                {form?.value === 'new' && credentials}
                {removing && !fromBot && confirmation}
              </>
            }
          />
        </OGDialog>
      </section>
    </>
  );
}

/** A connected server, or one to reconnect. Disconnect only opens its confirmation. */
function Server({
  guild,
  enabled,
  disabled,
  onDisconnect,
  onRefresh,
}: {
  guild: DiscordGuildSummary;
  enabled: boolean;
  disabled: boolean;
  onDisconnect: () => void;
  onRefresh: () => void;
}) {
  const localize = useLocalize();
  const active = guild.state === 'active';
  return (
    <li aria-label={guild.name} className="flex items-center gap-3">
      <Icon
        name={guild.name}
        src={serverImage(guild)}
        status={{
          tone: active ? 'success' : 'neutral',
          label: localize(active ? 'com_ui_discord_server_connected' : 'com_ui_discord_server_off'),
        }}
      />
      <p className="text-text-primary min-w-0 flex-1 text-sm font-medium [overflow-wrap:anywhere]">
        {guild.name}
      </p>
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
        enabled && (
          <Connect
            applicationId={guild.applicationId}
            guild={guild}
            disabled={disabled}
            onRefresh={onRefresh}
          />
        )
      )}
    </li>
  );
}

function Callback({ url }: { url: string }) {
  const localize = useLocalize();
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5">
        <Label variant="field" htmlFor={id} className="w-fit">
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
