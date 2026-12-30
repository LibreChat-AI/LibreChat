import { useSetAtom } from 'jotai';
import { Link } from 'react-router-dom';
import { MessageSquare } from 'lucide-react';
import { Button, Dropdown, Skeleton } from '@librechat/client';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  QueryKeys,
  Permissions,
  EModelEndpoint,
  dataService,
  MutationKeys,
  PermissionBits,
  PermissionTypes,
} from 'librechat-data-provider';
import type { TEndpointsConfig } from 'librechat-data-provider';
import { settingsOpenAtom } from '~/components/Nav/Settings';
import { useSlackRoutes } from '../../useSlackWorkspaces';
import { channelErrorLabel } from '~/utils/channelErrors';
import useHasAccess from '~/hooks/Roles/useHasAccess';
import { useAuthContext, useLocalize } from '~/hooks';
import { useListAgentsQuery } from '~/data-provider';
import { ErrorCard } from '~/components/ui';
import { Body, Footer } from '../../Frame';
import useNotify from '../../useNotify';

/**
 * Step 4: who answers direct messages and mentions. Choosing an agent connects it to the workspace
 * when it is not yet, then routes to it, and that finishes the setup.
 */
export default function Agent({
  principalKey,
  workspaceId,
  busy,
  heading,
  onDone,
  onLeave,
}: {
  principalKey: string;
  workspaceId: string;
  busy: boolean;
  heading: (text: string) => React.ReactNode;
  onDone: () => void;
  onLeave: () => void;
}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const closeSettings = useSetAtom(settingsOpenAtom);
  const client = useQueryClient();
  const notify = useNotify();
  const routes = useSlackRoutes(principalKey, workspaceId);
  /* Connecting an agent to Slack takes the right to share it. */
  const agents = useListAgentsQuery({ requiredPermission: PermissionBits.SHARE });
  const refresh = () =>
    Promise.all([
      client.invalidateQueries([QueryKeys.slackWorkspaces, principalKey]),
      client.invalidateQueries([QueryKeys.slackWorkspaceRoutes, principalKey, workspaceId]),
      client.invalidateQueries([QueryKeys.agentChannels]),
      client.invalidateQueries([QueryKeys.agentChannelWorkspaceRoutes]),
      client.invalidateQueries([QueryKeys.agentChannelWorkspaceTarget]),
    ]);
  const choose = useMutation({
    mutationKey: [MutationKeys.slackWorkspaceRoutes, principalKey, workspaceId],
    mutationFn: async (agentId: string) => {
      const known = routes.data?.pages
        .flatMap((page) => page.agents)
        .find((agent) => agent.agentId === agentId);
      if (known) {
        await dataService.assignSlackWorkspaceRoute(workspaceId, { channelId: known.channelId });
        return;
      }
      /* A connection is its creator's to route; one somebody else left is not picked up. */
      const channels = await dataService.listAgentChannels(agentId);
      const channel =
        channels.find(
          (entry) =>
            entry.workspaceId === workspaceId &&
            entry.createdBy === user?.id &&
            entry.status !== 'deleting',
        ) ?? (await dataService.createWorkspaceAgentChannel(agentId, workspaceId));
      await dataService.setAgentChannelWorkspaceRoute(agentId, channel.channelId, {
        channelRevision: channel.revision,
      });
    },
    /* Read again before the setup is left, so the page it leads to never says nobody answers. */
    onSuccess: async () => {
      await refresh();
      notify.success('com_ui_slack_route_saved');
      onDone();
    },
    onError: (error) => {
      notify.error(channelErrorLabel(error, 'com_ui_slack_route_error'));
      return refresh();
    },
  });
  const routed = routes.data?.pages
    .flatMap((page) => page.routes)
    .some((route) => !route.externalChannelId);
  const canUse = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.USE,
  });
  const canCreate = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.CREATE,
  });
  /* The app loads this; it is only watched here, as the agent list does. */
  const { data: endpoints } = useQuery<TEndpointsConfig>(
    [QueryKeys.endpoints],
    () => dataService.getAIEndpoints(),
    { enabled: false },
  );
  const list = agents.data?.data ?? [];
  const failed = routes.isError || agents.isError;
  /* An empty list from an earlier visit says nothing while it is read again. */
  const rereading = list.length === 0 && agents.isFetching;
  /* Without the right to use agents, or with agents off, no list is asked for: nothing to wait for. */
  const loading = !failed && (!routes.data || !endpoints || agents.isInitialLoading || rereading);
  const label = localize('com_ui_slack_dms_mentions');
  const empty = !failed && !loading && !routed && list.length === 0;
  const creatable = empty && canUse && canCreate && endpoints?.[EModelEndpoint.agents] != null;

  let body: React.ReactNode;
  if (failed) {
    body = (
      <ErrorCard
        message={localize(
          routes.isError ? 'com_ui_slack_routing_load_error' : 'com_ui_slack_route_load_error',
        )}
        action={{
          label: localize('com_ui_retry'),
          onClick: () => void Promise.all([routes.refetch(), agents.refetch()]),
        }}
      />
    );
  } else if (loading) {
    body = <Skeleton className="h-10 w-full" />;
  } else if (routed) {
    body = <p className="text-text-secondary text-sm">{localize('com_ui_slack_agent_set')}</p>;
  } else if (empty) {
    body = <p className="text-text-secondary text-sm">{localize('com_ui_slack_agent_none')}</p>;
  } else {
    body = (
      <div className="flex items-center gap-x-3 max-sm:flex-wrap max-sm:justify-end max-sm:gap-y-1.5">
        <MessageSquare className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
        <span className="text-text-primary min-w-0 flex-1 text-sm">{label}</span>
        <Dropdown
          variant="field"
          className="w-36 shrink-0 max-sm:w-[calc(100%-1.75rem)] sm:w-44"
          triggerClassName="w-full"
          value={choose.isLoading ? (choose.variables ?? '') : ''}
          placeholder={localize('com_ui_slack_choose_agent')}
          options={list.map((agent) => ({ value: agent.id, label: agent.name || agent.id }))}
          onChange={(agentId) => choose.mutate(agentId)}
          ariaLabel={localize('com_ui_slack_route_agent_named', { 0: label })}
          disabled={busy || choose.isLoading}
        />
      </div>
    );
  }

  return (
    <>
      <Body>
        <div className="flex flex-col gap-4">
          {heading(localize('com_ui_slack_agent_title'))}
          <p className="text-text-secondary text-sm">{localize('com_ui_slack_agent_help')}</p>
          {body}
        </div>
      </Body>
      {(routed || creatable) && (
        <Footer>
          <div className="flex justify-end">
            {routed ? (
              <Button type="button" onClick={onDone}>
                {localize('com_ui_done')}
              </Button>
            ) : (
              <Button asChild>
                <Link
                  to="/c/new?endpoint=agents"
                  onClick={() => {
                    onLeave();
                    closeSettings(false);
                  }}
                >
                  {localize('com_ui_slack_agent_create')}
                </Link>
              </Button>
            )}
          </div>
        </Footer>
      )}
    </>
  );
}
