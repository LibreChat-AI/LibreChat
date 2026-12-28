import { useId, useState } from 'react';
import { Hash, Lock, MessageSquare, Plus, User } from 'lucide-react';
import { Alert, Dropdown, Skeleton, labelVariants } from '@librechat/client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { QueryKeys, dataService, MutationKeys, slackBotHandle } from 'librechat-data-provider';
import type {
  SlackWorkspace,
  SlackChannelOption,
  SlackWorkspaceRouteRow,
} from 'librechat-data-provider';
import { SearchPicker } from '~/components/Sharing/PeoplePicker/SearchPicker';
import useRouteAgents, { routeAgent } from './useRouteAgents';
import { ScrollSentinel, ErrorCard } from '~/components/ui';
import { channelErrorLabel } from '~/utils/channelErrors';
import { useSlackRoutes } from '../useSlackWorkspaces';
import { useAuthContext, useLocalize } from '~/hooks';
import useNotify from '../useNotify';
import AddButton from '../AddButton';
import { cn } from '~/utils';
import Test from './Test';

/** No agent: removes a route, or leaves the new row's agent unchosen. Never a channel ID. */
const NONE = 'none';

type Change =
  | { kind: 'assign'; externalChannelId?: string; agentId: string; expectedRevision?: string }
  | { kind: 'remove'; externalChannelId?: string; expectedRevision: string };

/** Slack DM conversation IDs start with D; the bot never reads a name for one. */
const isDM = (id?: string) => id?.startsWith('D') === true;

function ChannelIcon({ route }: { route?: { private?: boolean; dm?: boolean } }) {
  let Icon = MessageSquare;
  if (route?.dm) Icon = User;
  else if (route) Icon = route.private ? Lock : Hash;
  return <Icon className="text-text-secondary size-4 shrink-0" aria-hidden="true" />;
}

/**
 * The workspace's routing table: which agent answers DMs and mentions, and which answers each
 * channel. An agent not connected yet is connected when chosen; None removes a route.
 */
export default function Routes({
  workspace,
  canManage,
  principalKey,
  disabled,
}: {
  workspace: SlackWorkspace;
  /** A Slack administrator, who can always have an agent connected. */
  canManage: boolean;
  principalKey: string;
  disabled: boolean;
}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const id = useId();
  const client = useQueryClient();
  const notify = useNotify();
  const { workspaceId } = workspace;
  const [adding, setAdding] = useState(false);
  const [picked, setPicked] = useState<SlackChannelOption | null>(null);
  const [query, setQuery] = useState('');
  const routes = useSlackRoutes(principalKey, workspaceId);
  const { agents, shared } = useRouteAgents(principalKey, workspaceId);
  const channels = useQuery(
    [QueryKeys.slackWorkspaceChannels, principalKey, workspaceId, query],
    () => dataService.getSlackWorkspaceChannels(workspaceId, query || undefined),
    { enabled: adding && !picked, retry: false, refetchOnWindowFocus: false },
  );
  const change = useMutation({
    mutationKey: [MutationKeys.slackWorkspaceRoutes, principalKey, workspaceId],
    mutationFn: async (input: Change) => {
      if (input.kind === 'remove') {
        const { kind: _kind, ...body } = input;
        await dataService.removeSlackWorkspaceRoute(workspaceId, body);
        return;
      }
      const { kind: _kind, agentId, ...route } = input;
      const agent = agents.get(agentId);
      if (!agent) throw new Error('Agent unavailable');
      await routeAgent(workspaceId, user?.id, agent, route);
    },
    onSuccess: () => notify.success('com_ui_slack_route_saved'),
    onError: (error) => notify.error(channelErrorLabel(error, 'com_ui_slack_route_error')),
    /* The new row's choice stays on screen until the list that has it is read. */
    onSettled: async (_, error) => {
      await Promise.all([
        /* The list says which workspaces have no route. */
        client.invalidateQueries([QueryKeys.slackWorkspaces, principalKey]),
        client.invalidateQueries([QueryKeys.slackWorkspaceRoutes, principalKey, workspaceId]),
        client.invalidateQueries([QueryKeys.slackWorkspaceChannels, principalKey, workspaceId]),
        /* An agent's own channel settings list the same connections and routes. */
        client.invalidateQueries([QueryKeys.agentChannels]),
        client.invalidateQueries([QueryKeys.agentChannelWorkspaceRoutes]),
        client.invalidateQueries([QueryKeys.agentChannelWorkspaceTarget]),
      ]);
      if (error) return;
      setAdding(false);
      setPicked(null);
      setQuery('');
    },
  });

  const pages = routes.data?.pages ?? [];
  const rows = pages.flatMap((page) => page.routes);
  /* A route whose agent is gone answers nothing. */
  const answering = rows.some((row) => !row.agentDeleted);
  const fallback = rows.find((row) => !row.externalChannelId);
  /** A direct message reaches only the agent set for DMs and mentions. */
  const direct = fallback != null && !fallback.agentDeleted;
  const routed = rows.filter((row) => row.externalChannelId);
  const busy = disabled || change.isLoading;
  const pending = change.isLoading ? change.variables : undefined;
  /** The agent a row shows: while its choice saves, the chosen one. */
  const shown = (externalChannelId: string | undefined, saved: string) => {
    if (!pending || pending.externalChannelId !== externalChannelId) return saved;
    return pending.kind === 'remove' ? NONE : pending.agentId;
  };
  const adds = adding && !routed.some((row) => row.externalChannelId === picked?.id);
  /** The agents the user can pick, the row's current one even when hidden, and None to remove. */
  const options = (row: SlackWorkspaceRouteRow | undefined, none: boolean) => {
    const list = [...agents.values()].map((agent) => ({
      value: agent.agentId,
      label: agent.name,
    }));
    if (row && !agents.has(row.agentId)) {
      const unnamed = row.agentDeleted
        ? 'com_ui_slack_agent_deleted_option'
        : 'com_ui_slack_agent_hidden';
      list.unshift({ value: row.agentId, label: row.agentName ?? localize(unnamed) });
    }
    return none ? [{ value: NONE, label: localize('com_ui_none') }, ...list] : list;
  };
  const choose = (row: SlackWorkspaceRouteRow | undefined, externalChannelId?: string) => {
    return (value: string) => {
      if (row && value === row.agentId) return;
      if (value === NONE) {
        if (row)
          change.mutate({ kind: 'remove', externalChannelId, expectedRevision: row.revision });
        return;
      }
      change.mutate({
        kind: 'assign',
        externalChannelId,
        agentId: value,
        expectedRevision: row?.revision,
      });
    };
  };
  const label = (row: SlackWorkspaceRouteRow) => {
    const key = isDM(row.externalChannelId)
      ? 'com_ui_slack_dm_route'
      : 'com_ui_slack_channel_unnamed';
    return row.channelName ?? localize(key, { 0: row.externalChannelId });
  };
  /* One agent however many rows it stood in; the rows say which. */
  const deleted = new Set(rows.filter((row) => row.agentDeleted).map((row) => row.agentId)).size;
  const choosable = canManage || agents.size > 0;
  /* A manager's agents are still being read, or could not be: what to do is not known. */
  const known = canManage || (!shared.isInitialLoading && !shared.isError);

  return (
    <>
      {/* Beside the section, so it is spaced like the workspace's other lines above it. */}
      {deleted > 0 && known && (
        <Alert variant="warning" role="status">
          {localize(choosable ? 'com_ui_slack_agent_deleted' : 'com_ui_slack_agent_deleted_admin', {
            count: deleted,
          })}
        </Alert>
      )}
      <section aria-labelledby={`${id}-title`} className="flex flex-col gap-2">
        <h3 id={`${id}-title`} className={labelVariants({ variant: 'section' })}>
          {localize('com_ui_slack_routing')}
        </h3>
        {routes.isLoading && (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        )}
        {routes.data && (
          <ul aria-label={localize('com_ui_slack_routing')} className="flex flex-col gap-2">
            <li className="flex items-center gap-x-3 max-sm:flex-wrap max-sm:justify-end max-sm:gap-y-1.5">
              <ChannelIcon />
              <span className="text-text-primary line-clamp-2 min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
                {localize('com_ui_slack_dms_mentions')}
              </span>
              <Dropdown
                variant="field"
                className="w-36 shrink-0 max-sm:w-[calc(100%-1.75rem)] sm:w-44"
                triggerClassName="w-full"
                value={shown(undefined, fallback?.agentId ?? NONE)}
                options={options(fallback, true)}
                onChange={choose(fallback)}
                ariaLabel={localize('com_ui_slack_route_agent_named', {
                  0: localize('com_ui_slack_dms_mentions'),
                })}
                disabled={busy}
              />
            </li>
            {routed.map((row) => (
              <li
                key={row.externalChannelId}
                className="flex items-center gap-x-3 max-sm:flex-wrap max-sm:justify-end max-sm:gap-y-1.5"
              >
                <ChannelIcon route={{ ...row, dm: isDM(row.externalChannelId) }} />
                <span className="text-text-primary line-clamp-2 min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
                  {label(row)}
                </span>
                <Dropdown
                  variant="field"
                  className="w-36 shrink-0 max-sm:w-[calc(100%-1.75rem)] sm:w-44"
                  triggerClassName="w-full"
                  value={shown(row.externalChannelId, row.agentId)}
                  options={options(row, true)}
                  onChange={choose(row, row.externalChannelId)}
                  ariaLabel={localize('com_ui_slack_route_agent_named', { 0: label(row) })}
                  disabled={busy}
                />
              </li>
            ))}
            {adds && (
              /* Under each other on a phone, so the search placeholder is not cut; indented there
               like the dropdowns above. */
              <li className="flex flex-col gap-2 max-sm:ps-7 sm:flex-row sm:items-start sm:gap-3">
                <div className="min-w-0 sm:flex-1">
                  {picked ? (
                    <div className="flex h-10 items-center gap-3">
                      <ChannelIcon route={picked} />
                      <span className="text-text-primary truncate text-sm">{picked.name}</span>
                    </div>
                  ) : (
                    <SearchPicker
                      label={localize('com_ui_slack_search_channels')}
                      labelClassName="sr-only"
                      fieldClassName="mb-0"
                      inputClassName="border-border-control bg-transparent"
                      placeholder={localize('com_ui_slack_search_channels')}
                      options={(channels.data?.channels ?? []).map((channel) => ({
                        ...channel,
                        key: channel.id,
                        value: channel.id,
                      }))}
                      renderOptions={(channel) => (
                        <div
                          aria-disabled={channel.routed || undefined}
                          className={cn(
                            'flex h-9 items-center gap-2',
                            channel.routed && 'text-text-tertiary',
                          )}
                        >
                          <ChannelIcon route={channel} />
                          <span className="min-w-0 flex-1 truncate">{channel.name}</span>
                          {channel.routed && (
                            <span className="text-text-tertiary text-xs">
                              {localize('com_ui_slack_routed')}
                            </span>
                          )}
                        </div>
                      )}
                      query={query}
                      onQueryChange={setQuery}
                      onPick={(channel) => {
                        if (!channel.routed) setPicked(channel);
                      }}
                      isLoading={channels.isFetching}
                      minQueryLengthForNoResults={channels.isError ? Infinity : 1}
                    />
                  )}
                </div>
                <Dropdown
                  variant="field"
                  className="w-full shrink-0 sm:w-44"
                  triggerClassName="w-full"
                  value={picked ? shown(picked.id, '') : ''}
                  options={options(undefined, false)}
                  placeholder={localize('com_ui_slack_choose_agent')}
                  onChange={(value) => {
                    if (picked) choose(undefined, picked.id)(value);
                  }}
                  ariaLabel={localize('com_ui_slack_choose_agent')}
                  disabled={busy || !picked}
                />
              </li>
            )}
          </ul>
        )}
        {/* Once an agent answers and until the bot is in a channel, how to get it into one. A bot
          with no saved name is left alone: its handle in Slack is not known. */}
        {answering && !routes.hasNextPage && routed.length === 0 && workspace.appName && (
          <p className="text-text-secondary text-xs">
            {localize('com_ui_slack_invite_channel', { 0: slackBotHandle(workspace.appName) })}
          </p>
        )}
        <ScrollSentinel
          hasMore={routes.hasNextPage === true}
          loading={routes.isFetchingNextPage}
          disabled={routes.isError}
          onReach={() => void routes.fetchNextPage({ cancelRefetch: false })}
        />
        {routes.isError && (
          <ErrorCard
            message={localize(channelErrorLabel(routes.error, 'com_ui_slack_route_error'))}
            action={{ label: localize('com_ui_retry'), onClick: () => void routes.refetch() }}
          />
        )}
        {adding && channels.data?.truncated && !picked && (
          <p className="text-text-secondary text-xs">
            {localize('com_ui_slack_channels_truncated')}
          </p>
        )}
        {adding && channels.isError && (
          <ErrorCard
            message={localize(channelErrorLabel(channels.error, 'com_ui_slack_route_error'))}
            action={{ label: localize('com_ui_retry'), onClick: () => void channels.refetch() }}
          />
        )}
        {shared.isError && (
          <ErrorCard
            message={localize('com_ui_slack_route_load_error')}
            action={{ label: localize('com_ui_retry'), onClick: () => void shared.refetch() }}
          />
        )}
        {routes.data && (direct || adding || agents.size > 0) && (
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            {/* Without that agent, answering the test would only get "no agent" back. */}
            {direct && <Test workspaceId={workspaceId} principalKey={principalKey} />}
            {(adding || agents.size > 0) && (
              <AddButton
                className="ms-auto -me-2.5"
                disabled={busy}
                onClick={() => {
                  change.reset();
                  setPicked(null);
                  setQuery('');
                  setAdding(!adding);
                }}
              >
                {!adding && <Plus className="size-4" aria-hidden="true" />}
                {localize(adding ? 'com_ui_cancel' : 'com_ui_slack_add_channel')}
              </AddButton>
            )}
          </div>
        )}
      </section>
    </>
  );
}
