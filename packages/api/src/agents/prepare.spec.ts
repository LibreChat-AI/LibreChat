import { AgentCapabilities, EModelEndpoint } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Agent } from 'librechat-data-provider';
import type { AgentRun, AgentRunHost, RunTurn } from './prepare';
import type { InitializedAgent } from './initialize';
import { prepareAgentRun } from './prepare';

const { skills, file_search, execute_code, run_in_background } = AgentCapabilities;

function setup({
  capabilities = [skills, file_search, execute_code, run_in_background],
  ...overrides
}: Partial<AgentRun> & { capabilities?: AgentCapabilities[] } = {}) {
  const calls: string[] = [];
  const step = <T>(name: string, value: T) =>
    jest.fn(async () => {
      calls.push(name);
      return value;
    });
  const agent = { id: 'agent', provider: 'openAI' } as Agent;
  const config = { id: 'agent', agent_ids: ['chained'] } as InitializedAgent;
  const host = {
    admit: step('admit', agent),
    settle: (admitted: Agent): RunTurn => {
      calls.push('settle');
      return { agent: admitted, requestBody: {}, endpointOption: {}, parentMessageId: null };
    },
    skills: {
      getUserById: step('skill states', null),
      canCreateSkill: step('skill create', false),
      findAccessibleResources: step('skills', []),
      withDeploymentSkillIds: (ids) => ids,
    },
    loadTools: jest.fn(),
    resolveToolRoleGrants: step('role', {
      runCode: true,
      fileSearch: false,
      webSearch: true,
      skills: true,
    }),
    resolveMemoryAvailability: step('memory', true),
    initializeAgent: step('agent', config),
    discoverConnectedAgents: step('handoffs', {
      edges: [],
      agentConfigs: new Map(),
      skippedAgentIds: new Set<string>(),
      userMCPAuthMap: undefined,
    }),
    toolContexts: { byAgentId: new Map(), build: () => calls.push('tool context') },
  } satisfies AgentRunHost<Agent>;
  const run: AgentRun = {
    user: { id: 'user', role: 'USER' },
    appConfig: { endpoints: { [EModelEndpoint.agents]: { capabilities } } } as AppConfig,
    signal: new AbortController().signal,
    requestFiles: [],
    agentChain: true,
    backgroundTools: true,
    ...overrides,
  };
  return { run, host, calls };
}

describe('prepareAgentRun', () => {
  it('settles the turn after every read, and before anything is loaded for an agent', async () => {
    const { run, host, calls } = setup();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    host.resolveMemoryAvailability.mockImplementationOnce(async () => {
      calls.push('memory');
      await held;
      return true;
    });

    const prepared = prepareAgentRun(run, host);
    await new Promise((resolve) => setImmediate(resolve));
    expect([...calls].sort()).toEqual([
      'admit',
      'memory',
      'role',
      'skill create',
      'skills',
      'skills',
    ]);

    release();
    await prepared;
    expect(calls.slice(6)).toEqual(['settle', 'agent', 'tool context', 'handoffs']);
  });

  it('gives code and file search only to a role that has them', async () => {
    const { run, host } = setup();
    const { access } = await prepareAgentRun(run, host);
    expect(access).toMatchObject({ codeEnvAvailable: true, fileSearchAvailable: false });
  });

  it('does not read the role while code, file search and skills are off', async () => {
    const { run, host } = setup({ capabilities: [] });
    const { access } = await prepareAgentRun(run, host);
    expect(host.resolveToolRoleGrants).not.toHaveBeenCalled();
    expect(access).toMatchObject({ codeEnvAvailable: false, fileSearchAvailable: false });
  });

  it.each([
    { entry: 'web chat', agentChain: true, backgroundTools: true, agent_ids: ['chained'] },
    { entry: 'an API', agentChain: false, backgroundTools: false, agent_ids: undefined },
  ])(
    'sets up the main agent and its handoffs alike for $entry',
    async ({ agentChain, backgroundTools, agent_ids }) => {
      const { run, host } = setup({ agentChain, backgroundTools });
      await prepareAgentRun(run, host);
      const alike = { backgroundToolsAvailable: backgroundTools, memoryAvailable: true };
      expect(host.initializeAgent).toHaveBeenCalledWith(expect.objectContaining(alike));
      expect(host.discoverConnectedAgents).toHaveBeenCalledWith(
        expect.objectContaining({ ...alike, agent_ids }),
        expect.any(Function),
      );
    },
  );
});
