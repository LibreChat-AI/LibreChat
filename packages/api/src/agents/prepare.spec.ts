import {
  AgentCapabilities,
  EModelEndpoint,
  SkillsScope,
  actionDelimiter,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Agent } from 'librechat-data-provider';
import type { AgentRun, AgentRunHost, RunTurn } from './prepare';
import type { InitializedAgent } from './initialize';
import { createRunGrantExecution } from './authority/execution';
import { createToolLoader, prepareAgentRun } from './prepare';
import { inPublicRun } from './__tests__/helpers/publicRun';
import { loadAgentActionSets } from '~/actions/update';
import { getMCPRequestContext } from '~/mcp/request';
import { initializeAgent } from './initialize';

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

  it.each([
    [
      'may use every skill only those shared with others too',
      { skills_enabled: true, skills_scope: SkillsScope.all },
      ['team'],
    ],
    [
      'has selected skills all that its author selected',
      { skills_enabled: true, skills_scope: SkillsScope.selected, skills: ['own'] },
      ['own'],
    ],
  ])('in a run that others can read, gives an agent that %s', async (_name, settings, given) => {
    const { run, host } = setup();
    host.admit.mockResolvedValue({ id: 'agent_saved', provider: 'openAI', ...settings } as Agent);
    const find = async ({ shared }: { shared?: boolean }) => (shared ? ['team'] : ['own', 'team']);
    const skillHost = { ...host.skills, findAccessibleResources: find };
    await inPublicRun(() =>
      prepareAgentRun(run, { ...host, skills: skillHost } as unknown as typeof host),
    );
    expect(host.initializeAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        accessibleSkillIds: given,
        skillAuthoringAvailable: false,
        ownSkillsWithheld: true,
      }),
    );
  });
});

describe('createToolLoader and initializeAgent action propagation', () => {
  it('forwards agent.actions through createToolLoader so definitions exclude detached same-domain actions', async () => {
    const attachedRef = `api---example---com${actionDelimiter}act-attached`;
    const attachedTool = `ping${actionDelimiter}api---example---com`;
    const seenLoads: Array<{ id: string; actions?: string[]; tools?: string[] }> = [];
    const loadTools = createToolLoader(new AbortController().signal, async (load) => {
      seenLoads.push(load.agent);
      const actions = await loadAgentActionSets(load.agent, async (query) => {
        if (query.actionId) {
          return [
            {
              action_id: 'act-attached',
              metadata: { domain: 'api.example.com' },
            },
          ];
        }
        return [
          { action_id: 'act-detached', metadata: { domain: 'api.example.com' } },
          { action_id: 'act-attached', metadata: { domain: 'api.example.com' } },
        ];
      });
      return {
        toolDefinitions: actions.map((action) => ({
          name: action.action_id,
        })),
      };
    });

    const result = await loadTools({
      provider: 'openAI',
      agentId: 'agent-1',
      tools: [attachedTool],
      actions: [attachedRef],
      model: 'gpt-4o',
      tool_options: undefined,
      secret_tools: ['mcp_files'],
      tool_resources: undefined,
      codeExecutionContext: {} as never,
    });

    expect(seenLoads).toEqual([
      expect.objectContaining({
        id: 'agent-1',
        actions: [attachedRef],
        tools: [attachedTool],
        secret_tools: ['mcp_files'],
      }),
    ]);
    expect(result?.toolDefinitions).toEqual([{ name: 'act-attached' }]);
  });

  it.each([
    { mode: 'chat', scheduled: false },
    { mode: 'schedule', scheduled: true },
  ])(
    'forwards agent.actions from initializeAgent to loadTools in $mode runs',
    async ({ scheduled }) => {
      const attachedRef = `api---example---com${actionDelimiter}act-attached`;
      const attachedTool = `ping${actionDelimiter}api---example---com`;
      const loadedAgents: Array<{ id: string; actions?: string[]; tools?: string[] }> = [];
      const req = {
        user: { id: 'user-1', role: 'USER' },
        config: {
          endpoints: {
            [EModelEndpoint.agents]: {
              capabilities: [AgentCapabilities.actions],
            },
          },
        },
      } as never;
      if (scheduled) {
        const factory = createRunGrantExecution({
          storage: { readRunGrant: async () => null } as never,
          loadAuthorization: async () => ({ authority: {} as never }),
        });
        await factory.attach(
          getMCPRequestContext(req)!,
          { scheduleId: 'sched-1', userId: 'user-1', agentId: 'agent-1' } as never,
          'invoke',
          false,
          { without: { skip: ['other'], servers: ['other'] } },
        );
      }

      const loadTools = createToolLoader(new AbortController().signal, async (load) => {
        loadedAgents.push(load.agent);
        return { tools: [], toolDefinitions: [] };
      });

      const prevOpenAIKey = process.env.OPENAI_API_KEY;
      process.env.OPENAI_API_KEY = 'sk-test';
      try {
        await initializeAgent(
          {
            req,
            loadTools,
            agent: {
              id: 'agent-1',
              provider: EModelEndpoint.openAI,
              model: 'gpt-4o',
              tools: [attachedTool],
              actions: [attachedRef],
              model_parameters: {},
            } as Agent,
            endpointOption: { endpoint: EModelEndpoint.openAI } as never,
            allowedProviders: new Set([EModelEndpoint.openAI]),
          },
          {
            getFiles: async () => [],
            getUserKey: async () => JSON.stringify({ apiKey: 'sk-test' }),
            getUserKeyValues: async () => ({ apiKey: 'sk-test' }),
            getMessages: async () => [],
            getConvoFiles: async () => [],
            getToolFilesByIds: async () => [],
            getCodeGeneratedFiles: async () => [],
          } as never,
        );
      } finally {
        if (prevOpenAIKey === undefined) {
          delete process.env.OPENAI_API_KEY;
        } else {
          process.env.OPENAI_API_KEY = prevOpenAIKey;
        }
      }

      expect(loadedAgents).toEqual([
        expect.objectContaining({
          id: 'agent-1',
          actions: [attachedRef],
          tools: [attachedTool],
        }),
      ]);
    },
  );
});
