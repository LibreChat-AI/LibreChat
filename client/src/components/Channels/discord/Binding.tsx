import { useId, useRef, useState } from 'react';
import { MessageSquare } from 'lucide-react';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  EmptyState,
  Alert,
  Button,
  ControlCombobox,
  InfoHoverCard,
  Input,
  Label,
  OGDialogFooter,
} from '@librechat/client';
import type { DiscordBindingChange } from 'librechat-data-provider';
import { failureCode, failureMessage } from './failure';
import { useDebounce, useLocalize } from '~/hooks';
import { discordChannelId } from './destination';
import Refresh, { useRefresh } from './Refresh';
import useNotify from '../useNotify';
import Reveal from './Reveal';

export default function Binding({
  agentId,
  principal,
  portal,
  openSettings,
}: {
  agentId: string;
  principal: string;
  portal: HTMLElement | null;
  openSettings: () => void;
}) {
  const localize = useLocalize();
  const id = useId();
  const actionRef = useRef<HTMLButtonElement>(null);
  const client = useQueryClient();
  const notify = useNotify();
  const [choice, select] = useState('');
  const [input, setInput] = useState('');
  const [confirm, setConfirm] = useState<string>();
  const guilds = useInfiniteQuery(
    [QueryKeys.discordGuilds, principal],
    ({ pageParam }) => dataService.getDiscordGuilds(pageParam),
    {
      getNextPageParam: (page) => page.next,
      cacheTime: 0,
      retry: false,
    },
  );
  const existing = useInfiniteQuery(
    [QueryKeys.discordAgentBindings, principal, agentId],
    ({ pageParam }) => dataService.getDiscordAgentBindings(agentId, pageParam),
    {
      getNextPageParam: (page) => page.next,
      cacheTime: 0,
      retry: false,
    },
  );
  const [picked, setPicked] = useState<{
    installationId: string;
    guildId: string;
    name: string;
  } | null>(null);
  const active =
    guilds.data?.pages.flatMap((page) => page.guilds).filter((guild) => guild.state === 'active') ??
    [];
  const bindings = existing.data?.pages.flatMap((page) => page.bindings) ?? [];
  const sole = !guilds.hasNextPage && active.length === 1 ? active[0] : undefined;
  const automatic = sole?.installationId ?? '';
  const staleChoice =
    choice &&
    !picked &&
    guilds.isSuccess &&
    !guilds.isFetching &&
    !guilds.hasNextPage &&
    !active.some((server) => server.installationId === choice);
  if (staleChoice) select('');
  const installationId = (!staleChoice && choice) || automatic;
  const [previous, setPrevious] = useState(installationId);
  if (installationId !== previous) {
    setPrevious(installationId);
    if (!choice || staleChoice) {
      setInput('');
      setConfirm(undefined);
    }
  }
  const selected =
    active.find((g) => g.installationId === installationId) ??
    (picked?.installationId === installationId ? picked : null);
  const channel = selected && discordChannelId(input, selected.guildId);
  const stable = useDebounce(channel ?? '', 250);
  const key = [QueryKeys.discordBinding, principal, agentId, installationId, stable];
  const status = useQuery(
    key,
    () =>
      dataService.getDiscordBinding(agentId, { installationId, externalChannelId: stable! }, true),
    {
      enabled: !!stable && stable === channel,
      retry: false,
      cacheTime: 0,
      refetchOnMount: 'always',
    },
  );
  const write = useMutation({
    mutationKey: [MutationKeys.discordBindingChange, principal, agentId],
    mutationFn: ({ change, remove }: { change: DiscordBindingChange; remove: boolean }) =>
      remove && change.expectedRevision
        ? dataService.removeDiscordBinding(agentId, {
            ...change,
            expectedRevision: change.expectedRevision,
          })
        : dataService.assignDiscordBinding(agentId, change),
    onSuccess: (_, { remove }) =>
      notify.success(remove ? 'com_ui_discord_unassigned' : 'com_ui_discord_assigned'),
    onError: (error) =>
      notify.error(
        // On a channel, a refused read means the bot cannot see it.
        failureCode(error) === 'provider_refused'
          ? 'com_ui_discord_access_needed'
          : failureMessage(failureCode(error), 'com_ui_discord_changed'),
      ),
    onSettled: async () => {
      setConfirm(undefined);
      await Promise.all([
        client.invalidateQueries([QueryKeys.discordBinding, principal]),
        client.invalidateQueries([QueryKeys.discordAgentBindings, principal, agentId]),
      ]);
    },
  });
  const ready =
    !!channel &&
    channel === stable &&
    status.isSuccess &&
    !status.isFetching &&
    !write.isLoading &&
    guilds.isSuccess &&
    !guilds.isFetching;
  const state = ready ? status.data : undefined;
  const inspection = state?.inspection;
  let statusText = localize('com_ui_discord_access_needed');
  if (state?.assignedToThisAgent) statusText = localize('com_ui_discord_bound_here');
  else if (state?.occupied) statusText = localize('com_ui_discord_occupied');
  else if (inspection?.canAssign) statusText = localize('com_ui_discord_free');
  let message = '';
  if (input && !channel) message = localize('com_ui_discord_invalid_channel');
  else if (
    existing.isLoading ||
    guilds.isLoading ||
    (status.isFetching && !!channel && channel === stable)
  )
    message = localize('com_ui_loading');
  else if (state) message = statusText;
  if (confirm && state && confirm !== state.revision) setConfirm(undefined);
  let actionText = localize(
    state?.assignedToThisAgent ? 'com_ui_discord_unbind' : 'com_ui_discord_assign',
  );
  if (confirm && confirm === state?.revision) actionText = localize('com_ui_confirm');
  if (state?.occupied && !state.assignedToThisAgent && !confirm)
    actionText = localize('com_ui_discord_replace_assignment');
  /* Assigning is the dialog's main action; removing turns red once it asks to be confirmed. */
  let actionVariant: 'submit' | 'destructive' | 'outline' = 'submit';
  if (state?.assignedToThisAgent) actionVariant = confirm ? 'destructive' : 'outline';
  const commit = () => {
    if (!state || !inspection || !channel || (!state.assignedToThisAgent && !inspection.canAssign))
      return;
    if (state.occupied && state.revision && confirm !== state.revision) {
      setConfirm(state.revision);
      return;
    }
    write.mutate({
      remove: state.assignedToThisAgent,
      change: {
        installationId,
        externalChannelId: channel,
        applicationRevision: inspection.applicationRevision,
        installationRevision: inspection.installationRevision,
        expectedRevision: state.revision,
      },
    });
  };
  const retryBindings = useRefresh(existing);
  const retryGuilds = useRefresh(guilds);
  const retryStatus = useRefresh(status, stable);
  const actionable = active.length > 0 || !!selected;
  const body = (
    <section className="-m-1 flex min-h-0 flex-col gap-3 overflow-y-auto p-1">
      {existing.isSuccess && (
        <section aria-label={localize('com_ui_discord_existing')}>
          <h3 className="font-medium">{localize('com_ui_discord_existing')}</h3>
          {bindings.length > 0 ? (
            <ul>
              {bindings.map((row) => (
                <li key={row.installationId + '-' + row.externalChannelId}>
                  <Button
                    type="button"
                    variant="link"
                    size="bare"
                    disabled={write.isLoading}
                    onClick={() => {
                      setPicked({
                        installationId: row.installationId,
                        guildId: row.guildId,
                        name: row.serverName,
                      });
                      select(row.installationId);
                      setInput(row.externalChannelId);
                      setConfirm(undefined);
                      write.reset();
                    }}
                  >
                    {localize('com_ui_discord_destination_names', {
                      0: row.serverName,
                      1: row.channelName || row.externalChannelId,
                    })}
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={MessageSquare} title={localize('com_ui_discord_existing_empty')} />
          )}
          {existing.hasNextPage && (
            <Button
              type="button"
              variant="outline"
              disabled={existing.isFetchingNextPage}
              onClick={() => void existing.fetchNextPage()}
            >
              {localize('com_ui_load_more')}
            </Button>
          )}
        </section>
      )}
      <Reveal open={retryBindings.failed} gap={3}>
        <Alert variant="error">
          {localize('com_ui_discord_bindings_error')}{' '}
          <Button
            type="button"
            variant="alert-action"
            disabled={retryBindings.busy}
            aria-busy={retryBindings.busy}
            onClick={retryBindings.run}
          >
            <Refresh spinning={retryBindings.busy} />
            {localize('com_ui_retry')}
          </Button>
        </Alert>
      </Reveal>
      <Reveal open={retryGuilds.failed} gap={3}>
        <Alert variant="error">
          {localize('com_ui_discord_guild_error')}{' '}
          <Button
            type="button"
            variant="alert-action"
            disabled={retryGuilds.busy}
            aria-busy={retryGuilds.busy}
            onClick={retryGuilds.run}
          >
            <Refresh spinning={retryGuilds.busy} />
            {localize('com_ui_retry')}
          </Button>
        </Alert>
      </Reveal>
      {guilds.isSuccess && !active.length && !guilds.hasNextPage && (
        <Alert variant="warning">
          {localize('com_ui_discord_no_servers')}{' '}
          <Button type="button" variant="alert-action" onClick={openSettings}>
            {localize('com_ui_discord_take_me_there')}
          </Button>
        </Alert>
      )}
      {(active.length > 0 || guilds.hasNextPage || selected) && (
        <>
          <Label variant="field" htmlFor={id + '-guild'}>
            {localize('com_ui_discord_server')}
          </Label>
          <ControlCombobox
            containerClassName="w-fit max-w-full"
            matchTriggerWidth={false}
            selectId={id + '-guild'}
            ariaLabel={localize('com_ui_discord_server')}
            searchPlaceholder={localize('com_ui_search')}
            selectedValue={installationId}
            displayValue={selected?.name}
            setValue={(value) => {
              setPicked(null);
              select(value);
              setInput('');
              setConfirm(undefined);
              write.reset();
            }}
            items={active.map((g) => ({
              value: g.installationId,
              label: g.name + ' (' + g.applicationId + ')',
            }))}
            isCollapsed={false}
            variant="field"
            portal={!!portal}
            portalElement={portal ?? undefined}
            disabled={!active.length || write.isLoading}
            selectPlaceholder={localize('com_ui_select')}
          />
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
          <div className="flex items-center gap-1.5">
            <Label variant="field" htmlFor={id + '-channel'} className="w-auto">
              {localize('com_ui_discord_channel_link')}
            </Label>
            <InfoHoverCard text={localize('com_ui_discord_copy_channel')} />
          </div>
          <Input
            id={id + '-channel'}
            aria-describedby={id + (input && !channel ? '-status' : '-help')}
            aria-invalid={Boolean(input && !channel)}
            value={input}
            disabled={!selected || write.isLoading}
            onChange={(event) => {
              if (!choice) select(installationId);
              setInput(event.target.value);
              setConfirm(undefined);
              write.reset();
            }}
          />
          <p id={id + '-help'} className="sr-only">
            {localize('com_ui_discord_copy_channel')}
          </p>
          <Reveal open={retryStatus.failed && channel === stable} gap={3}>
            <Alert variant="error">
              {localize('com_ui_discord_inspect_failed')}{' '}
              <Button
                type="button"
                variant="alert-action"
                disabled={retryStatus.busy}
                aria-busy={retryStatus.busy}
                onClick={retryStatus.run}
              >
                <Refresh spinning={retryStatus.busy} />
                {localize('com_ui_retry')}
              </Button>
            </Alert>
          </Reveal>
        </>
      )}
      <p id={id + '-status'} role="status" className={message ? undefined : 'sr-only'}>
        {message}
      </p>
      {confirm && channel && (
        <p role="status">
          {localize('com_ui_discord_confirm_assignment', { 0: selected?.name ?? '', 1: channel })}
        </p>
      )}
    </section>
  );
  return (
    <>
      {body}
      {(confirm || actionable) && (
        <OGDialogFooter>
          {confirm && (
            <Button
              type="button"
              variant="outline"
              disabled={write.isLoading}
              onClick={() => {
                setConfirm(undefined);
                actionRef.current?.focus();
              }}
            >
              {localize('com_ui_cancel')}
            </Button>
          )}
          {actionable && (
            <Button
              type="button"
              variant={actionVariant}
              disabled={!ready || (!state?.assignedToThisAgent && !inspection?.canAssign)}
              ref={actionRef}
              onClick={commit}
            >
              {actionText}
            </Button>
          )}
        </OGDialogFooter>
      )}
    </>
  );
}
