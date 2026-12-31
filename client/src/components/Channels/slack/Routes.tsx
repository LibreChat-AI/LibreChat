import { useId, useState } from 'react';
import { Hash, Lock, MessageSquare, Plus, User } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MutationKeys, QueryKeys, dataService } from 'librechat-data-provider';
import { Dropdown, ErrorCard, Skeleton, labelVariants } from '@librechat/client';
import type {
  SlackWorkspace,
  SlackChannelOption,
  SlackWorkspaceRouteRow,
  SlackWorkspaceAgentOption,
} from 'librechat-data-provider';
import { SearchPicker } from '~/components/Sharing/PeoplePicker/SearchPicker';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { channelErrorLabel } from '~/utils/channelErrors';
import { useSlackRoutes } from '../useSlackWorkspaces';
import { ScrollSentinel } from '~/components/ui';
import { useLocalize } from '~/hooks';
import useNotify from '../useNotify';
import AddButton from '../AddButton';
import { cn } from '~/utils';

/** No agent: removes a route, or leaves the new row's agent unchosen. Never a channel ID. */
const NONE = 'none';

type Change =
  | { kind: 'assign'; externalChannelId?: string; channelId: string; expectedRevision?: string }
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
 * The workspace's routing table: which connected agent answers DMs and mentions, and which
 * answers each channel. Choosing None removes a route; Add channel routes one more.
 */
export default function Routes({
  workspace,
  principalKey,
  disabled,
}: {
  workspace: SlackWorkspace;
  principalKey: string;
  disabled: boolean;
}) {
  const localize = useLocalize();
  const id = useId();
  const client = useQueryClient();
  const notify = useNotify();
  const { workspaceId } = workspace;
  const [adding, setAdding] = useState(false);
  const [picked, setPicked] = useState<SlackChannelOption | null>(null);
  const [query, setQuery] = useState('');
  const routesKey = [QueryKeys.slackWorkspaceRoutes, principalKey, workspaceId] as const;
  const routes = useSlackRoutes(principalKey, workspaceId);
  const routesFailure = useQueryFailure(routes, `${principalKey}:${workspaceId}`, routesKey);
  const channels = useQuery(
    [QueryKeys.slackWorkspaceChannels, principalKey, workspaceId, query],
    () => dataService.getSlackWorkspaceChannels(workspaceId, query || undefined),
    { enabled: adding && !picked, retry: false, refetchOnWindowFocus: false },
  );
  const channelsFailure = useQueryFailure(channels, `${principalKey}:${workspaceId}:${query}`);
  const change = useMutation({
    mutationKey: [MutationKeys.slackWorkspaceRoutes, principalKey, workspaceId],
    mutationFn: async (input: Change) => {
      if (input.kind === 'remove') {
        const { kind: _kind, ...body } = input;
        await dataService.removeSlackWorkspaceRoute(workspaceId, body);
        return;
      }
      const { kind: _kind, ...body } = input;
      await dataService.assignSlackWorkspaceRoute(workspaceId, body);
    },
    onSuccess: () => {
      setAdding(false);
      setPicked(null);
      setQuery('');
      notify.success('com_ui_slack_route_saved');
    },
    onError: (error) => notify.error(channelErrorLabel(error, 'com_ui_slack_route_error')),
    onSettled: () =>
      Promise.all([
        client.invalidateQueries([QueryKeys.slackWorkspaceRoutes, principalKey, workspaceId]),
        client.invalidateQueries([QueryKeys.slackWorkspaceChannels, principalKey, workspaceId]),
        /* An agent's own channel settings list the same routes. */
        client.invalidateQueries([QueryKeys.agentChannelWorkspaceRoutes]),
        client.invalidateQueries([QueryKeys.agentChannelWorkspaceTarget]),
      ]),
  });

  const pages = routes.data?.pages ?? [];
  const rows = pages.flatMap((page) => page.routes);
  const agents = new Map<string, SlackWorkspaceAgentOption>();
  for (const page of pages) for (const agent of page.agents) agents.set(agent.channelId, agent);
  const fallback = rows.find((row) => !row.externalChannelId);
  const routed = rows.filter((row) => row.externalChannelId);
  const busy = disabled || change.isLoading;
  /** The agents the user can pick, the row's current one even when hidden, and None to remove. */
  const options = (row: SlackWorkspaceRouteRow | undefined, none: boolean) => {
    const list = [...agents.values()].map((agent) => ({
      value: agent.channelId,
      label: agent.name,
    }));
    if (row && !agents.has(row.channelId)) {
      list.unshift({
        value: row.channelId,
        label: row.agentName ?? localize('com_ui_slack_agent_hidden'),
      });
    }
    return none ? [{ value: NONE, label: localize('com_ui_none') }, ...list] : list;
  };
  const choose = (row: SlackWorkspaceRouteRow | undefined, externalChannelId?: string) => {
    return (value: string) => {
      if (row && value === row.channelId) return;
      if (value === NONE) {
        if (row)
          change.mutate({ kind: 'remove', externalChannelId, expectedRevision: row.revision });
        return;
      }
      change.mutate({
        kind: 'assign',
        externalChannelId,
        channelId: value,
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

  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-2">
      <h3 id={`${id}-title`} className={labelVariants({ variant: 'section' })}>
        {localize('com_ui_slack_routing')}
      </h3>
      {routes.isLoading && !routesFailure && (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      )}
      {routes.data && (
        <ul aria-label={localize('com_ui_slack_routing')} className="flex flex-col gap-2">
          <li className="flex items-center gap-3">
            <ChannelIcon />
            <span className="text-text-primary line-clamp-2 min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
              {localize('com_ui_slack_dms_mentions')}
            </span>
            <Dropdown
              variant="field"
              className="w-36 shrink-0 sm:w-44"
              triggerClassName="w-full"
              value={fallback?.channelId ?? NONE}
              options={options(fallback, true)}
              onChange={choose(fallback)}
              ariaLabel={localize('com_ui_slack_route_agent_named', {
                0: localize('com_ui_slack_dms_mentions'),
              })}
              disabled={busy}
            />
          </li>
          {routed.map((row) => (
            <li key={row.externalChannelId} className="flex items-center gap-3">
              <ChannelIcon route={{ ...row, dm: isDM(row.externalChannelId) }} />
              <span className="text-text-primary line-clamp-2 min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
                {label(row)}
              </span>
              <Dropdown
                variant="field"
                className="w-36 shrink-0 sm:w-44"
                triggerClassName="w-full"
                value={row.channelId}
                options={options(row, true)}
                onChange={choose(row, row.externalChannelId)}
                ariaLabel={localize('com_ui_slack_route_agent_named', { 0: label(row) })}
                disabled={busy}
              />
            </li>
          ))}
          {adding && (
            /* Under each other on a phone, so the search placeholder is not cut. */
            <li className="flex flex-col gap-2 sm:flex-row sm:items-start sm:gap-3">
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
                    minQueryLengthForNoResults={channelsFailure ? Infinity : 1}
                  />
                )}
              </div>
              <Dropdown
                variant="field"
                className="w-full shrink-0 sm:w-44"
                triggerClassName="w-full"
                value=""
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
      <ScrollSentinel
        hasMore={routes.hasNextPage === true}
        loading={routes.isFetchingNextPage}
        disabled={routesFailure != null || routes.isFetching}
        onReach={() => void routes.fetchNextPage({ cancelRefetch: false })}
      />
      {routesFailure && (
        <ErrorCard
          message={localize(
            channelErrorLabel(routesFailure.error, 'com_ui_slack_routes_load_error'),
          )}
          manualRetryFailed={routesFailure.manualRetryFailed}
          action={retryAction(routesFailure, localize('com_ui_retry'))}
        />
      )}
      {adding && channels.data?.truncated && !picked && (
        <p className="text-text-secondary text-xs">{localize('com_ui_slack_channels_truncated')}</p>
      )}
      {adding && channelsFailure && (
        <ErrorCard
          message={localize(channelErrorLabel(channelsFailure.error, 'com_ui_channels_list_error'))}
          manualRetryFailed={channelsFailure.manualRetryFailed}
          action={retryAction(channelsFailure, localize('com_ui_retry'))}
        />
      )}
      {routes.data && (adding || agents.size > 0) && (
        <AddButton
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
    </section>
  );
}
