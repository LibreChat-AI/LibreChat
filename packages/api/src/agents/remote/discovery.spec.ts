import { AgentCapabilities } from 'librechat-data-provider';
import type { RemoteDiscoveryDeps, RemoteDiscoveryParams } from './discovery';
import { discoverRemoteRunAgents } from './discovery';

it('offers no handoff agent or subagent tools in the background', async () => {
  const found = {
    edges: [],
    agentConfigs: new Map(),
    skippedAgentIds: new Set<string>(),
    userMCPAuthMap: undefined,
  };
  const discoverConnectedAgents = jest.fn(async () => found);
  const resolveSubagentGraphs = jest.fn(async () => undefined);
  const capabilities = [
    AgentCapabilities.subagents,
    AgentCapabilities.tool_intents,
    AgentCapabilities.run_in_background,
  ];
  const params = {
    req: { user: { id: 'user-1' }, config: { endpoints: { agents: { capabilities } } } },
    agent: { id: 'agent-1' },
    primaryConfig: {
      id: 'agent-1',
      edges: [{ from: 'agent-1', to: 'agent-2' }],
      subagents: { enabled: true, agent_ids: ['agent-3'] },
    },
    skillAccess: {},
  } as unknown as RemoteDiscoveryParams;
  const deps = { buildAgentToolContext: () => ({}) } as unknown as RemoteDiscoveryDeps<object>;

  await discoverRemoteRunAgents(params, deps, {
    discoverConnectedAgents,
    resolveSubagentGraphs,
    createRemoteSubagentHooks: jest.fn(),
  });

  const offered = expect.objectContaining({
    toolIntentsAvailable: true,
    backgroundToolsAvailable: false,
  });
  expect(discoverConnectedAgents).toHaveBeenCalledWith(offered, expect.anything());
  expect(resolveSubagentGraphs).toHaveBeenCalledWith(offered, expect.anything());
});
