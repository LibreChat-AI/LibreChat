import { PermissionBits, ResourceType } from 'librechat-data-provider';
import type { SubagentResolveContext } from '@librechat/agents';
import type { Agent } from 'librechat-data-provider';
import type { GraphSubagentHostConfig, OnAgentInitializedCallback } from '../discovery';
import type { AgentRun, AgentRunHost, ConnectedAgentsParams } from '../prepare';
import type { RemoteSubagentsDeps, RemoteSubagentsParams } from './discovery';
import type { InitializedAgent } from '../initialize';
import type { MCPManager } from '~/mcp/MCPManager';
import { discoverRemoteHandoffs, resolveRemoteSubagents } from './discovery';
import { prepareAgentRun } from '../prepare';

const shared = {
  provider: 'openAI',
  endpoint: 'openAI',
  model: 'gpt-4o',
  model_parameters: { model: 'gpt-4o' },
  tools: ['slow_tool'],
  tool_options: { slow_tool: { run_in_background: true } },
};

it('offers no handoff agent or subagent tools in the background', async () => {
  const root = {
    ...shared,
    id: 'root',
    edges: [{ from: 'root', to: 'handoff', edgeType: 'handoff' }],
    subagents: { enabled: true, allowSelf: false, agent_ids: ['subagent'] },
  } as unknown as GraphSubagentHostConfig;
  const getAgent = async ({ id }: { id?: string }) =>
    ({ ...shared, _id: id, id, name: id }) as unknown as Agent;
  const initializeAgent = jest.fn(
    async ({ agent }: Parameters<NonNullable<RemoteSubagentsDeps<object>['initializeAgent']>>[0]) =>
      ({ ...agent }) as unknown as InitializedAgent,
  );
  const http = {
    req: {
      user: { id: 'user-1' },
      config: {
        endpoints: { agents: { capabilities: ['subagents', 'run_in_background', 'tool_intents'] } },
      },
    },
    res: {},
    getEndpointModels: async () => ({ openAI: ['gpt-4o'] }),
  };
  const params = {
    ...http,
    agentToolContexts: new Map([['root', {}]]),
    getRunContext: () => ({
      userId: 'user-1',
      memoryAvailable: false,
      getUserMemories: jest.fn(),
      getFormattedMemories: jest.fn(),
      mcpManager: {} as MCPManager,
    }),
  } as unknown as RemoteSubagentsParams<object>;
  const deps = {
    db: {},
    getAgent,
    getVersionedAgent: getAgent,
    initializeAgent,
    getAppConfig: jest.fn(),
    loadToolsForSignal: () => jest.fn(),
    buildAgentToolContext: () => ({}),
    getEffectivePermissions: async ({ resourceType }: { resourceType: ResourceType }) =>
      resourceType === ResourceType.REMOTE_AGENT ? PermissionBits.VIEW : 0,
  } as unknown as RemoteSubagentsDeps<object>;

  const prepared = await prepareAgentRun(
    {
      user: { id: 'user-1' },
      appConfig: http.req.config,
      signal: new AbortController().signal,
      requestFiles: [],
      agentChain: false,
      backgroundTools: false,
    } as unknown as AgentRun,
    {
      admit: async () => root,
      settle: (agent: Agent) => ({ agent, requestBody: {}, endpointOption: {} }),
      skills: {},
      loadTools: jest.fn(),
      resolveToolRoleGrants: jest.fn(),
      resolveMemoryAvailability: () => false,
      initializeAgent: async () => root,
      discoverConnectedAgents: (
        given: ConnectedAgentsParams,
        onAgentInitialized: OnAgentInitializedCallback,
      ) => discoverRemoteHandoffs({ ...params, ...given }, { ...deps, onAgentInitialized }),
      onAgent: jest.fn(),
    } as unknown as AgentRunHost<Agent>,
  );
  await resolveRemoteSubagents({ ...params, ...prepared }, deps);
  const selection = {
    signal: new AbortController().signal,
    executionId: 'call',
    parentRunId: 'run',
  };
  await root.lazySubagentConfigs![0].resolve(selection as SubagentResolveContext);

  expect(initializeAgent.mock.calls.map(([given]) => given.agent.id)).toEqual([
    'handoff',
    'subagent',
  ]);
  for (const [given] of initializeAgent.mock.calls) {
    expect(given).toMatchObject({ backgroundToolsAvailable: false, toolIntentsAvailable: true });
  }
});

it.each([
  ['an agent it may not hand over to', true, 1],
  ['no other agent', false, 0],
])('resolves the code routing of a main agent that names %s', async (_, hasHandoffs, calls) => {
  const resolveSubagentGraphs = jest.fn(async () => undefined);
  const capabilities = ['subagents'];
  const primaryConfig = { ...shared, id: 'root', edges: [] };
  const params = {
    hasHandoffs,
    agentConfigs: new Map(),
    primaryConfig,
    agentToolContexts: new Map([['root', {}]]),
    req: { user: { id: 'user-1' }, config: { endpoints: { agents: { capabilities } } } },
    access: {},
    connected: { primaryConfig },
  } as unknown as RemoteSubagentsParams<object>;
  const run = await resolveRemoteSubagents(params, {} as RemoteSubagentsDeps<object>, {
    resolveSubagentGraphs,
    createRemoteSubagentHooks: jest.fn(),
  });
  expect(resolveSubagentGraphs).toHaveBeenCalledTimes(calls);
  expect(run.getRoutedToolContext !== undefined).toBe(hasHandoffs);
});
