import { Run, executeHooks } from '@librechat/agents';
import { CREATE_AGENT_TOOL_NAME, UPDATE_AGENT_TOOL_NAME } from 'librechat-data-provider';
import type {
  AgentInputs,
  HookRegistry,
  LCToolRegistry,
  SubagentResolveContext,
} from '@librechat/agents';
import type { AgentBuilderField, TToolApprovalPolicy } from 'librechat-data-provider';
import type { AgentBuilderWrites } from '~/agents/builder';
import { registerAgentBuilderTools, GET_AGENT_TOOL_NAME } from '~/agents/builder';
import { executionFixture } from '~/agents/authority/execution.helper';
import { showsApprovalCard } from '~/agents/authority/pause';
import { asTurn } from '~/agents/chat/turn.helper';
import { createRun } from '~/agents/run';

/**
 * Builder write tools ask for approval before each call, however they reached the agent,
 * and are removed from a run where no person sees the approval card or that did not hold
 * one when it started. Graph construction and the approval hooks are the real ones; only the
 * SDK's `Run.create` is observed.
 */

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

jest.mock('~/agents/checkpointer', () => ({
  getAgentCheckpointer: jest.fn().mockResolvedValue({}),
}));

type RunConfig = {
  hooks?: HookRegistry;
  humanInTheLoop?: { enabled: boolean };
  eagerEventToolExecution?: unknown;
  graphConfig: { agents: AgentInputs[]; compileOptions?: unknown };
};

const FIELDS: AgentBuilderField[] = ['name', 'provider', 'model'];

/** Number of `PreToolUse` matchers, where the approval policy registers. */
const approvalHooks = (config: RunConfig) => config.hooks?.getMatchers('PreToolUse').length ?? 0;

/** Each write tool with the builder config that offers it; both follow one rule. */
const WRITE_TOOLS: [string, AgentBuilderWrites][] = [
  [CREATE_AGENT_TOOL_NAME, { create: FIELDS }],
  [UPDATE_AGENT_TOOL_NAME, { update: FIELDS }],
];

/** An agent whose initialization registered the builder tools, with `writes` among them. */
function makeAgent(overrides: Record<string, unknown> = {}, writes: AgentBuilderWrites = {}) {
  const toolRegistry: LCToolRegistry = new Map();
  const { toolDefinitions } = registerAgentBuilderTools({
    toolRegistry,
    toolDefinitions: [],
    writes,
  });
  return {
    id: 'agent_1',
    provider: 'openAI',
    endpoint: 'openAI',
    model: 'gpt-4o',
    tools: [] as string[],
    model_parameters: { model: 'gpt-4o' },
    maxContextTokens: 100_000,
    toolContextMap: {},
    toolDefinitions,
    toolRegistry,
    ...overrides,
  };
}

describe.each(WRITE_TOOLS)('createRun with the Agent Builder %s tool', (writeTool, writes) => {
  const builderConfig = Object.fromEntries(
    Object.keys(writes).map((operation) => [operation, { fields: FIELDS }]),
  );
  const agentWith = (overrides: Record<string, unknown> = {}, held = true) =>
    makeAgent(overrides, held ? writes : {});

  let create: jest.SpyInstance;
  const captured = () => create.mock.calls[0][0] as RunConfig;

  async function build(options: {
    toolApproval?: TToolApprovalPolicy;
    approvalCard?: boolean;
    hitlCapable?: boolean;
    agent?: ReturnType<typeof makeAgent>;
    builder?: boolean;
    grantExecution?: Awaited<ReturnType<typeof executionFixture>>['execution'];
    granted?: boolean;
  }) {
    const { toolApproval, agent = agentWith(), builder = true, ...rest } = options;
    create.mockClear();
    await createRun({
      agents: [agent],
      signal: new AbortController().signal,
      streaming: true,
      streamUsage: true,
      appConfig: {
        endpoints: {
          agents: { builder: builder ? builderConfig : undefined, toolApproval },
        },
      },
      ...rest,
    } as never);
    const config = captured();
    return {
      agent,
      config,
      names: config.graphConfig.agents[0].toolDefinitions?.map((d) => d.name),
    };
  }

  async function decide(config: RunConfig, toolName = writeTool, executingAgentId = 'agent_1') {
    if (!config.hooks) {
      return undefined;
    }
    const result = await executeHooks({
      registry: config.hooks,
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run-1',
        toolName,
        toolInput: {},
        toolUseId: 'call-1',
        executingAgentId,
      },
      matchQuery: toolName,
    });
    return result.decision;
  }

  beforeEach(() => {
    create = jest
      .spyOn(Run, 'create')
      .mockResolvedValue({ processStream: jest.fn().mockResolvedValue(undefined) } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('asks before the tool in a chat with no toolApproval block', async () => {
    const { config, names } = await build({ approvalCard: true, hitlCapable: true });

    expect(names).toContain(writeTool);
    expect(config.humanInTheLoop).toEqual({ enabled: true });
    expect(await decide(config)).toBe('ask');
    expect(await decide(config, GET_AGENT_TOOL_NAME)).toBe('allow');
  });

  it('still asks when the endpoint auto-approves everything else', async () => {
    const { config } = await build({
      approvalCard: true,
      hitlCapable: true,
      toolApproval: { enabled: true, allow: ['*'] },
    });

    expect(await decide(config)).toBe('ask');
  });

  it('does not ask when the admin names the tool in allow', async () => {
    const { config, names } = await build({
      approvalCard: true,
      hitlCapable: true,
      toolApproval: { enabled: true, allow: [writeTool] },
    });

    expect(names).toContain(writeTool);
    expect(await decide(config)).toBe('allow');
  });

  it('lets a deny rule win', async () => {
    const { config } = await build({
      approvalCard: true,
      hitlCapable: true,
      toolApproval: {
        enabled: true,
        allow: [writeTool],
        deny: [writeTool.replace('_agent', '_*')],
      },
    });

    expect(await decide(config)).toBe('deny');
  });

  it.each([
    ['the Agents API', { approvalCard: false, hitlCapable: true }],
    ['a headless caller', { approvalCard: false, hitlCapable: false }],
    ['a chat that cannot pause', { approvalCard: true, hitlCapable: false }],
  ])('removes the tool from %s, so it can neither be shown nor run', async (_label, options) => {
    const { agent, config, names } = await build(options);

    expect(names).not.toContain(writeTool);
    expect(names).toContain(GET_AGENT_TOOL_NAME);
    expect(agent.toolRegistry.has(writeTool)).toBe(false);
    expect(approvalHooks(config)).toBe(0);
  });

  it('changes nothing for a run that holds no builder write tool', async () => {
    const pick = (config: RunConfig) => ({
      approvalHooks: approvalHooks(config),
      hookEvents: config.hooks?.getMatchers('PostToolBatch').length,
      humanInTheLoop: config.humanInTheLoop,
      eagerEventToolExecution: config.eagerEventToolExecution,
      compileOptions: config.graphConfig.compileOptions,
    });
    const chat = { approvalCard: true, hitlCapable: true };
    const configured = await build({ ...chat, agent: agentWith({}, false) });
    const unconfigured = await build({ ...chat, agent: agentWith({}, false), builder: false });

    expect(pick(configured.config)).toEqual(pick(unconfigured.config));
    expect(approvalHooks(configured.config)).toBe(0);
    expect(configured.config.humanInTheLoop).toBeUndefined();
    expect(configured.config.eagerEventToolExecution).toMatchObject({ enabled: true });
    /** Never from arguments that are still arriving: these publish. */
    expect(configured.config.eagerEventToolExecution).toMatchObject({
      excludeToolNames: expect.arrayContaining(['create_artifact', 'update_artifact']),
    });
    expect(configured.config.graphConfig.compileOptions).toBeUndefined();
  });

  it('removes the tool from a subagent that brings it only after the run started', async () => {
    const child = agentWith({ id: 'child' });
    const resolve = jest.fn().mockResolvedValue(child);
    const { config } = await build({
      approvalCard: true,
      hitlCapable: true,
      agent: agentWith(
        {
          subagents: { enabled: true, allowSelf: false, agent_ids: ['child'] },
          lazySubagentConfigs: [{ id: 'child', configId: 'child:1', resolve }],
        },
        false,
      ),
    });
    expect(approvalHooks(config)).toBe(0);

    const resolveInputs = config.graphConfig.agents[0].subagentConfigs?.[0].resolveAgentInputs;
    if (!resolveInputs) throw new Error('Missing lazy subagent resolver');
    const childInput = await resolveInputs({
      signal: new AbortController().signal,
    } as SubagentResolveContext);

    expect(childInput.toolDefinitions?.map((def) => def.name)).toEqual([
      'list_agents',
      GET_AGENT_TOOL_NAME,
    ]);
    expect(child.toolRegistry.has(writeTool)).toBe(false);
  });

  it('asks before a late subagent tool once the run started with one', async () => {
    const child = agentWith({ id: 'child' });
    const resolve = jest.fn().mockResolvedValue(child);
    const { config } = await build({
      approvalCard: true,
      hitlCapable: true,
      agent: agentWith({
        subagents: { enabled: true, allowSelf: false, agent_ids: ['child'] },
        lazySubagentConfigs: [{ id: 'child', configId: 'child:1', resolve }],
      }),
    });
    const resolveInputs = config.graphConfig.agents[0].subagentConfigs?.[0].resolveAgentInputs;
    if (!resolveInputs) throw new Error('Missing lazy subagent resolver');
    const childInput = await resolveInputs({
      signal: new AbortController().signal,
    } as SubagentResolveContext);

    expect(childInput.toolDefinitions?.map((def) => def.name)).toContain(writeTool);
    expect(await decide(config, writeTool, 'child')).toBe('ask');
  });

  it('keeps an allow-listed tool where no card can be shown', async () => {
    const { names } = await build({
      approvalCard: false,
      toolApproval: { allow: [writeTool] },
    });

    expect(names).toContain(writeTool);
  });

  describe('under a grant', () => {
    const allow = { allow: [writeTool] };
    const grants = {
      'a whole-agent grant': { everything: true },
      'a tool-by-tool grant of the marker': {
        tools: ['agent_builder'],
        allowTools: ['agent_builder'],
      },
    };

    it.each(Object.entries(grants))(
      'removes an allow-listed tool and keeps the reads with %s',
      async (_label, choice) => {
        const { execution } = await executionFixture('invoke', undefined, undefined, choice);
        const { agent, names, config } = await build({
          toolApproval: allow,
          agent: agentWith({ id: 'root' }),
          grantExecution: execution,
        });

        expect(names).toEqual(['list_agents', GET_AGENT_TOOL_NAME]);
        expect(agent.toolRegistry.has(writeTool)).toBe(false);
        expect(await decide(config, writeTool, 'root')).not.toBe('ask');
      },
    );

    it('removes an allow-listed tool from a run its route says is under a grant', async () => {
      const { agent, names } = await build({
        toolApproval: allow,
        agent: agentWith({ id: 'root' }),
        granted: true,
      });

      expect(names).toEqual(['list_agents', GET_AGENT_TOOL_NAME]);
      expect(agent.toolRegistry.has(writeTool)).toBe(false);
    });

    it('keeps an allow-listed tool for a subject with no saved grant', async () => {
      const { execution } = await executionFixture('invoke');
      const { agent, names, config } = await build({
        toolApproval: allow,
        agent: agentWith({ id: 'root' }),
        grantExecution: { ...execution, enrolled: false },
      });

      expect(names).toEqual(['list_agents', GET_AGENT_TOOL_NAME, writeTool]);
      expect(agent.toolRegistry.has(writeTool)).toBe(true);
      expect(await decide(config, writeTool, 'root')).not.toBe('ask');
    });

    it('removes an allow-listed tool that a late subagent brings', async () => {
      const { execution } = await executionFixture('invoke', undefined, undefined, {
        everything: true,
      });
      const child = agentWith({ id: 'child' });
      const { config } = await build({
        toolApproval: allow,
        grantExecution: execution,
        agent: agentWith(
          {
            id: 'root',
            subagents: { enabled: true, allowSelf: false, agent_ids: ['child'] },
            lazySubagentConfigs: [
              { id: 'child', configId: 'child:1', resolve: jest.fn().mockResolvedValue(child) },
            ],
          },
          false,
        ),
      });
      const resolveInputs = config.graphConfig.agents[0].subagentConfigs?.[0].resolveAgentInputs;
      if (!resolveInputs) throw new Error('Missing lazy subagent resolver');
      const childInput = await resolveInputs({
        signal: new AbortController().signal,
      } as SubagentResolveContext);

      expect(childInput.toolDefinitions?.map((def) => def.name)).not.toContain(writeTool);
      expect(child.toolRegistry.has(writeTool)).toBe(false);
    });
  });
});

describe('showsApprovalCard', () => {
  type Request = NonNullable<Parameters<typeof showsApprovalCard>[0]>;
  const request = (fields: Partial<Request> = {}) =>
    ({ user: { id: 'user-1' }, ...fields }) as Request;

  it('is true for a chat request and false for a schedule or trigger', () => {
    expect(showsApprovalCard(request())).toBe(true);
    expect(showsApprovalCard(undefined)).toBe(false);
    expect(showsApprovalCard(request({ ...asTurn({ scheduled: true }) }))).toBe(false);
    expect(showsApprovalCard(request({ ...asTurn({ triggered: true }) }))).toBe(false);
  });
});
