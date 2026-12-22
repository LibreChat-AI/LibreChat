import { useId, useState } from 'react';
import { Hash, Lock, MessageSquare, Plus, User } from 'lucide-react';
import { MutationKeys, QueryKeys, dataService } from 'librechat-data-provider';
import { Alert, Button, Dropdown, Skeleton, labelVariants } from '@librechat/client';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  SlackWorkspace,
  SlackChannelOption,
  SlackWorkspaceRouteRow,
  SlackWorkspaceAgentOption,
} from 'librechat-data-provider';
import { SearchPicker } from '~/components/Sharing/PeoplePicker/SearchPicker';
import { ScrollSentinel, ErrorCard } from '~/components/ui';
import { channelErrorLabel } from '~/utils/channelErrors';
import { useLocalize } from '~/hooks';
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
  const { workspaceId } = workspace;
  const [adding, setAdding] = useState(false);
  const [picked, setPicked] = useState<SlackChannelOption | null>(null);
  const [query, setQuery] = useState('');
  const key = [QueryKeys.slackWorkspaceRoutes, principalKey, workspaceId];
  const routes = useInfiniteQuery(
    key,
    ({ pageParam }: { pageParam?: string }) =>
      dataService.getSlackWorkspaceRoutes(workspaceId, pageParam),
    {
      getNextPageParam: (page) => page.next,
      retry: false,
      refetchOnWindowFocus: false,
    },
  );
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
      const { kind: _kind, ...body } = input;
      await dataService.assignSlackWorkspaceRoute(workspaceId, body);
    },
    onSuccess: () => {
      setAdding(false);
      setPicked(null);
      setQuery('');
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries(key),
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
      {routes.isLoading && (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      )}
      {routes.data && (
        <ul aria-label={localize('com_ui_slack_routing')} className="flex flex-col gap-2">
          <li className="flex items-center gap-3">
            <ChannelIcon />
            <span className="text-text-primary min-w-0 flex-1 truncate text-sm">
              {localize('com_ui_slack_dms_mentions')}
            </span>
            <Dropdown
              variant="field"
              className="w-44 shrink-0"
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
              <span className="text-text-primary min-w-0 flex-1 truncate text-sm">
                {label(row)}
              </span>
              <Dropdown
                variant="field"
                className="w-44 shrink-0"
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
            <li className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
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
                className="w-44 shrink-0"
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
        <p className="text-text-secondary text-xs">{localize('com_ui_slack_channels_truncated')}</p>
      )}
      {adding && channels.isError && (
        <Alert variant="error">
          {localize(channelErrorLabel(channels.error, 'com_ui_slack_route_error'))}
        </Alert>
      )}
      {change.isError && (
        <Alert variant="error">
          {localize(channelErrorLabel(change.error, 'com_ui_slack_route_error'))}
        </Alert>
      )}
      {routes.data && (
        <Button
          type="button"
          variant="ghost"
          size="compact"
          className="self-start"
          disabled={busy || (!adding && agents.size === 0)}
          onClick={() => {
            change.reset();
            setPicked(null);
            setQuery('');
            setAdding(!adding);
          }}
        >
          {!adding && <Plus className="size-4" aria-hidden="true" />}
          {localize(adding ? 'com_ui_cancel' : 'com_ui_slack_add_channel')}
        </Button>
      )}
      {routes.data && agents.size === 0 && (
        <p className="text-text-secondary text-xs">{localize('com_ui_slack_no_agents')}</p>
      )}
    </section>
  );
}
