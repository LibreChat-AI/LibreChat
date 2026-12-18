import { PermissionBits, ResourceType } from 'librechat-data-provider';
import type { SubagentResolveContext } from '@librechat/agents';
import type { Agent } from 'librechat-data-provider';
import type { RemoteDiscoveryDeps, RemoteDiscoveryParams } from './discovery';
import type { GraphSubagentHostConfig } from '../discovery';
import type { InitializedAgent } from '../initialize';
import type { MCPManager } from '~/mcp/MCPManager';
import { discoverRemoteRunAgents } from './discovery';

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
    async ({ agent }: Parameters<NonNullable<RemoteDiscoveryDeps<object>['initializeAgent']>>[0]) =>
      ({ ...agent }) as unknown as InitializedAgent,
  );
  const params = {
    req: {
      user: { id: 'user-1' },
      config: {
        endpoints: { agents: { capabilities: ['subagents', 'run_in_background', 'tool_intents'] } },
      },
    },
    res: {},
    agent: { ...shared, id: 'root' },
    primaryConfig: root,
    allowedProviders: new Set<string>(),
    getEndpointModels: async () => ({ openAI: ['gpt-4o'] }),
    loadTools: jest.fn(),
    skillCreateAllowed: false,
    skillAccess: {
      accessibleSkillIds: [],
      editableSkillIds: [],
      ephemeralSkillsToggle: false,
      skillsCapabilityEnabled: false,
    },
    getRunContext: () => ({
      userId: 'user-1',
      memoryAvailable: false,
      getUserMemories: jest.fn(),
      getFormattedMemories: jest.fn(),
      mcpManager: {} as MCPManager,
    }),
  } as unknown as RemoteDiscoveryParams;
  const deps = {
    db: {},
    getAgent,
    getVersionedAgent: getAgent,
    initializeAgent,
    getAppConfig: jest.fn(),
    loadToolsForSignal: () => jest.fn(),
    canAuthorSkillFiles: () => false,
    buildAgentToolContext: () => ({}),
    getEffectivePermissions: async ({ resourceType }: { resourceType: ResourceType }) =>
      resourceType === ResourceType.REMOTE_AGENT ? PermissionBits.VIEW : 0,
  } as unknown as RemoteDiscoveryDeps<object>;

  await discoverRemoteRunAgents(params, deps);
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
