import { Permissions, dataService, PermissionBits, PermissionTypes } from 'librechat-data-provider';
import { useSlackRoutes } from '../useSlackWorkspaces';
import useHasAccess from '~/hooks/Roles/useHasAccess';
import { useListAgentsQuery } from '~/data-provider';

/** An agent a route can name: one connected to the workspace, or one the person may connect. */
export interface RouteAgent {
  agentId: string;
  name: string;
  /** Its connection to this workspace; absent until it is first chosen. */
  channelId?: string;
}

/** The agents the person can put on a workspace's routes. */
export default function useRouteAgents(principalKey: string, workspaceId: string) {
  const routes = useSlackRoutes(principalKey, workspaceId);
  /* Connecting an agent to Slack takes this right and the right to share the agent. */
  const canConnect = useHasAccess({
    permissionType: PermissionTypes.REMOTE_AGENTS,
    permission: Permissions.USE,
  });
  const shared = useListAgentsQuery(
    { requiredPermission: PermissionBits.SHARE },
    { enabled: canConnect },
  );
  const agents = new Map<string, RouteAgent>();
  for (const page of routes.data?.pages ?? []) {
    for (const agent of page.agents) agents.set(agent.agentId, agent);
  }
  for (const agent of (canConnect && shared.data?.data) || []) {
    if (!agents.has(agent.id))
      agents.set(agent.id, { agentId: agent.id, name: agent.name || agent.id });
  }
  return { agents, shared };
}

/** Routes to an agent, connecting it to the workspace first where it is not yet. */
export async function routeAgent(
  workspaceId: string,
  userId: string | undefined,
  agent: RouteAgent,
  route: { externalChannelId?: string; expectedRevision?: string } = {},
): Promise<void> {
  if (agent.channelId) {
    await dataService.assignSlackWorkspaceRoute(workspaceId, {
      ...route,
      channelId: agent.channelId,
    });
    return;
  }
  /* A connection is its creator's to route; one somebody else left is not picked up. */
  const channels = await dataService.listAgentChannels(agent.agentId);
  const channel =
    channels.find(
      (entry) =>
        entry.workspaceId === workspaceId &&
        entry.createdBy === userId &&
        entry.status !== 'deleting',
    ) ?? (await dataService.createWorkspaceAgentChannel(agent.agentId, workspaceId));
  await dataService.setAgentChannelWorkspaceRoute(agent.agentId, channel.channelId, {
    ...route,
    channelRevision: channel.revision,
  });
}
