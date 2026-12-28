import { useId, useRef, useState } from 'react';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  EmptyState,
  Alert,
  Button,
  ControlCombobox,
  DiscordIcon,
  InfoHoverCard,
  Input,
  Label,
  OGDialogFooter,
  labelVariants,
} from '@librechat/client';
import type { DiscordBindingChange } from 'librechat-data-provider';
import { failureCode, failureMessage } from './failure';
import { useDebounce, useLocalize } from '~/hooks';
import { discordChannelId } from './destination';
import Refresh, { useRefresh } from './Refresh';
import { failedRead } from '~/utils/reload';
import useNotify from '../useNotify';
import Confirm from '../Confirm';
import Reveal from './Reveal';
import { cn } from '~/utils';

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
  const channelRef = useRef<HTMLInputElement>(null);
  const client = useQueryClient();
  const notify = useNotify();
  const [choice, select] = useState('');
  const [input, setInput] = useState('');
  /** What the open confirmation asks about, as it was when it opened. */
  const [confirm, setConfirm] = useState<{
    revision: string;
    remove: boolean;
    subject: string;
    change: DiscordBindingChange;
  } | null>(null);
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
      setConfirm(null);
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
      setConfirm(null);
      await Promise.all([
        client.invalidateQueries([QueryKeys.discordBinding, principal]),
        client.invalidateQueries([QueryKeys.discordAgentBindings, principal, agentId]),
      ]);
    },
  });
  /* A reload keeps the last answer on screen; the server refuses a write from a stale one. */
  const ready =
    !!channel &&
    channel === stable &&
    !failedRead(status) &&
    !write.isLoading &&
    guilds.data !== undefined &&
    !failedRead(guilds);
  const state = ready ? status.data : undefined;
  const inspection = state?.inspection;
  let statusText = localize('com_ui_discord_access_needed');
  if (state?.assignedToThisAgent) statusText = localize('com_ui_discord_bound_here');
  else if (state?.occupied) statusText = localize('com_ui_discord_occupied');
  else if (inspection?.canAssign) statusText = localize('com_ui_discord_free');
  let message = '';
  /* A checked channel reads like a status elsewhere: a dot, then the words. */
  let tone = '';
  if (input && !channel) message = localize('com_ui_discord_invalid_channel');
  else if (
    existing.isLoading ||
    guilds.isLoading ||
    (status.isLoading && status.isFetching && !!channel && channel === stable)
  )
    message = localize('com_ui_loading');
  else if (state) {
    message = statusText;
    const fine = state.assignedToThisAgent || (!state.occupied && inspection?.canAssign);
    tone = fine ? 'bg-status-success' : 'bg-status-warning';
  }
  if (confirm && state && confirm.revision !== state.revision) setConfirm(null);
  let actionText = localize(
    state?.assignedToThisAgent ? 'com_ui_discord_unbind' : 'com_ui_discord_assign',
  );
  if (state?.occupied && !state.assignedToThisAgent)
    actionText = localize('com_ui_discord_replace_assignment');
  /* A channel someone holds is asked about first; a free one is assigned at once. */
  const commit = () => {
    if (!state || !inspection || !channel || (!state.assignedToThisAgent && !inspection.canAssign))
      return;
    const remove = state.assignedToThisAgent;
    const change = {
      installationId,
      externalChannelId: channel,
      applicationRevision: inspection.applicationRevision,
      installationRevision: inspection.installationRevision,
      expectedRevision: state.revision,
    };
    if (!state.occupied || !state.revision) {
      write.mutate({ remove, change });
      return;
    }
    const row = bindings.find(
      (binding) =>
        binding.installationId === installationId && binding.externalChannelId === channel,
    );
    setConfirm({
      revision: state.revision,
      remove,
      change,
      subject: localize('com_ui_discord_destination_names', {
        0: selected?.name ?? '',
        1: row?.channelName || channel,
      }),
    });
  };
  /** The action is disabled while the channel is read again, so the field takes focus then. */
  const restore = () => {
    const action = actionRef.current;
    (action && !action.disabled ? action : channelRef.current)?.focus();
  };
  const retryBindings = useRefresh(existing);
  const retryGuilds = useRefresh(guilds);
  const retryStatus = useRefresh(status, stable);
  /* A list on screen stays as it is through a failed reload; a failed later page still says so. */
  const unlisted = (list: typeof existing | typeof guilds) =>
    !list.data || failedRead(list) || list.hasNextPage === true;
  const actionable = active.length > 0 || !!selected;
  const body = (
    <section className="-m-1 flex min-h-0 flex-col gap-3 overflow-y-auto p-1">
      {existing.data && !failedRead(existing) && (
        <section aria-label={localize('com_ui_discord_existing')}>
          <h3 className={labelVariants({ variant: 'field' })}>
            {localize('com_ui_discord_existing')}
          </h3>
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
                      setConfirm(null);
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
            <EmptyState icon={DiscordIcon} title={localize('com_ui_discord_existing_empty')} />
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
      <Reveal open={retryBindings.failed && unlisted(existing)} gap={3}>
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
      <Reveal open={retryGuilds.failed && unlisted(guilds)} gap={3}>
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
      {guilds.data && !active.length && !guilds.hasNextPage && (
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
            selectId={id + '-guild'}
            ariaLabel={localize('com_ui_discord_server')}
            searchPlaceholder={localize('com_ui_search')}
            selectedValue={installationId}
            displayValue={selected?.name}
            setValue={(value) => {
              setPicked(null);
              select(value);
              setInput('');
              setConfirm(null);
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
            ref={channelRef}
            id={id + '-channel'}
            aria-describedby={id + (input && !channel ? '-status' : '-help')}
            aria-invalid={Boolean(input && !channel)}
            value={input}
            disabled={!selected || write.isLoading}
            onChange={(event) => {
              if (!choice) select(installationId);
              setInput(event.target.value);
              setConfirm(null);
              write.reset();
            }}
          />
          <p id={id + '-help'} className="sr-only">
            {localize('com_ui_discord_copy_channel')}
          </p>
          <Reveal
            open={retryStatus.failed && channel === stable && (!status.data || failedRead(status))}
            gap={3}
          >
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
      <p
        id={id + '-status'}
        role="status"
        className={message ? 'text-text-secondary flex items-center gap-2 text-sm' : 'sr-only'}
      >
        {tone && <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', tone)} />}
        {message}
      </p>
    </section>
  );
  return (
    <>
      {body}
      {actionable && (
        <OGDialogFooter>
          <Button
            type="button"
            variant={state?.assignedToThisAgent ? 'outline' : 'submit'}
            disabled={!ready || (!state?.assignedToThisAgent && !inspection?.canAssign)}
            ref={actionRef}
            onClick={commit}
          >
            {actionText}
          </Button>
        </OGDialogFooter>
      )}
      <Confirm
        open={confirm !== null}
        title={localize(
          confirm?.remove ? 'com_ui_discord_unbind_title' : 'com_ui_discord_replace_title',
        )}
        subject={confirm?.subject}
        description={localize(
          confirm?.remove ? 'com_ui_discord_unbind_explain' : 'com_ui_discord_replace_explain',
        )}
        action={localize(
          confirm?.remove ? 'com_ui_discord_unbind' : 'com_ui_discord_replace_assignment',
        )}
        variant={confirm?.remove ? 'destructive' : 'submit'}
        loading={write.isLoading}
        disabled={!ready || confirm === null}
        onConfirm={() => {
          if (confirm) write.mutate({ remove: confirm.remove, change: confirm.change });
        }}
        onClose={() => setConfirm(null)}
        onRestore={restore}
      />
    </>
  );
}
