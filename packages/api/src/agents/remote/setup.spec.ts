import type { RemoteAgentDeps, RemoteAgentServices } from './ports';
import type { GraphSubagentHostConfig } from '../discovery';
import type { ResponsesRunEnvelope } from '../envelope';
import type { initializeAgent } from '../initialize';
import type { RemoteSetupParams } from './setup';
import { createRemoteExecutionContext } from '../authority/context';
import { createAgentTokenConfigResolver } from '../usage';
import { getSafeErrorMetadata } from '~/utils/errors';
import { setUpRemoteAgentRun } from './setup';

type Initialize = typeof initializeAgent;
type LoadTools = NonNullable<Parameters<Initialize>[0]['loadTools']>;

const principal = { userId: 'user-1', role: 'USER' };
const request = { agentId: 'agent-1', tools: ['search'], provider: 'openAI', model: 'gpt-4o' };

function createRun({
  capabilities = [],
  runAgents = [{ id: 'agent-1' }],
  prepareGrant,
  input = 'Hi',
  fileConfig,
  visuals,
  ...params
}: {
  capabilities?: string[];
  runAgents?: object[];
  prepareGrant?: RemoteAgentServices['prepareGrant'];
  input?: ResponsesRunEnvelope['payload']['input'];
  fileConfig?: object;
  visuals?: boolean;
} & Pick<Partial<RemoteSetupParams>, 'job'> = {}) {
  const steps: string[] = [];
  const step = <T>(name: string, value: T) =>
    jest.fn(async () => {
      steps.push(name);
      return value;
    });
  const services = {
    user: { id: 'user-1' },
    appConfig: { endpoints: { agents: { capabilities } }, fileConfig },
    prepareGrant: prepareGrant ?? step('grant', undefined),
    resolveMCPStrict: step('strict', false),
    resolveToolRoleGrants: step('roles', {
      runCode: false,
      fileSearch: true,
      webSearch: true,
      skills: true,
    }),
    canCreateSkill: step('skills', true),
    loadToolDefinitions: step('tools', { tools: [] }),
    discoverConnectedAgents: step('handoffs', { agentConfigs: new Map(), edges: [] }),
    openMemories: () => ({
      load: async () => undefined,
      read: async () => ({ contents: [] }),
      rights: async () => ({ allowed: false, reader: 'key' }),
    }),
    openTurnContext: async () => undefined,
    resolveSubagents: step('subagents', { runAgents, agentToolContexts: new Map() }),
  } as unknown as jest.Mocked<RemoteAgentServices>;
  const deps = {
    db: {},
    initializerDb: {},
    getSkillMethods: () => ({}),
    buildAgentToolContext: () => ({}),
    resolveMemoryAvailability: step('memory', true),
    getLinkedInstructionsResolver: () => async () => '',
    findAccessibleResources: step('skills', []),
    findPluginSkillIds: async () => [],
    withDeploymentSkillIds: (ids: string[]) => ids,
    getTokenConfigStore: () => undefined,
  } as unknown as RemoteAgentDeps;
  const initialize = jest.fn(async () => {
    steps.push('initialize');
    return { id: 'agent-1' };
  });
  const run = setUpRemoteAgentRun(
    {
      agent: { id: 'agent-1', provider: 'openAI' } as RemoteSetupParams['agent'],
      runtime: { requestBody: {}, turnStartedAt: 1 },
      envelope: {
        version: 1,
        protocol: 'responses',
        requestId: 'request-1',
        receivedAt: 1,
        principal,
        payload: { model: 'agent-1', input, visuals },
      },
      executionContext: createRemoteExecutionContext({
        principal,
        protocol: 'responses',
        background: params.job != null,
      }),
      conversationId: 'conversation-1',
      parentMessageId: null,
      requestBody: {},
      signal: new AbortController().signal,
      getMCP: () => ({}) as ReturnType<RemoteSetupParams['getMCP']>,
      ...params,
    },
    services,
    deps,
    {
      getSafeErrorMetadata,
      createAgentTokenConfigResolver,
      initializeAgent: initialize as unknown as Initialize,
    },
  );
  const loadTools = async (): Promise<ReturnType<LoadTools>> => {
    await run;
    const [[given]] = initialize.mock.calls as unknown as [[{ loadTools: LoadTools }]];
    return given.loadTools(request as Parameters<LoadTools>[0]);
  };
  return { run, steps, services, initialize, loadTools };
}

describe('setUpRemoteAgentRun', () => {
  it('holds a run to its key’s grant and strict choice before anything loads', async () => {
    const { run, steps } = createRun();
    await run;
    expect(steps).toEqual(['grant', 'strict', 'memory', 'initialize', 'handoffs', 'subagents']);
  });

  it('starts nothing when the key has no grant', async () => {
    const { run, steps } = createRun({
      prepareGrant: async () => {
        throw new Error('not granted');
      },
    });
    await expect(run).rejects.toThrow('not granted');
    expect(steps).toEqual([]);
  });

  it('gives a tool only with both its capability and the caller’s role', async () => {
    const { run, initialize } = createRun({ capabilities: ['execute_code', 'file_search'] });
    await run;
    expect(initialize).toHaveBeenCalledWith(
      expect.objectContaining({ codeEnvAvailable: false, fileSearchAvailable: true }),
      expect.anything(),
    );
  });

  it('offers tools in the background that end with the run', async () => {
    const { run, initialize } = createRun({ capabilities: ['run_in_background', 'tool_intents'] });
    await run;
    expect(initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        backgroundToolsAvailable: true,
        backgroundEndsWithRun: true,
        toolIntentsAvailable: true,
      }),
      expect.anything(),
    );
  });

  it.each([
    [undefined, false],
    [false, false],
    [true, true],
  ])('offers visuals only to a caller that says it draws them: %p', async (visuals, offered) => {
    const { run, initialize } = createRun({ capabilities: ['visuals'], visuals });
    await run;
    expect(initialize).toHaveBeenCalledWith(
      expect.objectContaining({ visualsAvailable: offered }),
      expect.anything(),
    );
  });

  it('tells the agent and its handoffs which files the messages name, within the limit', async () => {
    const content = ['one', 'two'].map((file_id) => ({ type: 'input_file' as const, file_id }));
    const input = [{ type: 'message' as const, role: 'user' as const, content }];
    const named = async (fileLimit: number) => {
      const fileConfig = { endpoints: { openAI: { fileLimit } } };
      const { run, services, initialize } = createRun({ input, fileConfig });
      await run;
      const [[agent]] = initialize.mock.calls as unknown as [[object]];
      return [agent, services.discoverConnectedAgents.mock.calls[0][0]];
    };
    const files = { requestFiles: [], namedFileIds: ['one', 'two'] };
    expect(await named(2)).toEqual([
      expect.objectContaining(files),
      expect.objectContaining(files),
    ]);
    expect((await named(1))[0]).toMatchObject({ namedFileIds: [] });
  });

  it.each([
    [undefined, { streamId: null, jobCreatedAt: undefined, unattended: true }],
    [
      { streamId: 'response-1', jobCreatedAt: 7 },
      { streamId: 'response-1', jobCreatedAt: 7, unattended: false },
    ],
  ])('loads tools for the generation job of the run: %j', async (job, expected) => {
    const { services, loadTools } = createRun({ job });
    await loadTools();
    expect(services.loadToolDefinitions).toHaveBeenCalledWith(expect.objectContaining(expected));
  });

  it('runs without tools that fail to load, unless the agent needs them', async () => {
    const { services, loadTools } = createRun();
    services.loadToolDefinitions.mockRejectedValueOnce(new Error('timeout'));
    await expect(loadTools()).resolves.toBeNull();

    const needed = Object.assign(new Error('missing'), {
      code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
    });
    services.loadToolDefinitions.mockRejectedValueOnce(needed);
    await expect(loadTools()).rejects.toBe(needed);
  });

  it('lists every agent that reaches a model once, however deep it is nested', async () => {
    const deep = { id: 'deep' };
    const member = { id: 'member', subagentAgentConfigs: [deep] };
    const child = { id: 'child', subagentAgentConfigs: [deep] };
    const handoff = { id: 'handoff', subagentGraphConfigs: [{ memberConfigs: [member, child] }] };
    const primary = { id: 'agent-1', subagentAgentConfigs: [child] };
    const runAgents = [primary, handoff] as Partial<GraphSubagentHostConfig>[];

    const { modelBoundAgents } = await createRun({ runAgents }).run;

    expect(modelBoundAgents).toEqual([primary, handoff, child, member, deep]);
  });

  it('forwards agent.actions to loadToolDefinitions for remote runs', async () => {
    const actions = ['api---example---com_action_act-1'];
    const { run, services, initialize } = createRun();
    await run;
    const [[given]] = initialize.mock.calls as unknown as [[{ loadTools: LoadTools }]];
    await given.loadTools({
      provider: 'openAI',
      agentId: 'agent-1',
      tools: ['ping_action_api---example---com'],
      actions,
      model: 'gpt-4o',
      tool_options: undefined,
      secret_tools: undefined,
      tool_resources: undefined,
      codeExecutionContext: {} as never,
    });
    expect(services.loadToolDefinitions).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: expect.objectContaining({
          id: 'agent-1',
          actions,
        }),
      }),
    );
  });
});
