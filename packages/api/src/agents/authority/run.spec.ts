import { StructuredTool } from '@langchain/core/tools';
import { AIMessage } from '@librechat/agents/langchain/messages';
import {
  Constants,
  HookRegistry,
  MultiAgentGraph,
  Providers,
  ToolNode,
  executeHooks,
} from '@librechat/agents';
import type { GraphEdge } from '@librechat/agents';
import { SCHEDULE_TOOL_NOT_ALLOWED, SCHEDULE_WORDING } from '~/schedules/authorization/subject';
import { executionFixture, readTool } from '~/agents/authority/execution.helper';
import { registerMCPSignInTools, unattendedMCPSignIns } from '~/mcp/signin';
import { createRunGrantExecution } from '~/agents/authority/execution';
import { createRunPolicy } from './run';

async function setup(edges: GraphEdge[]) {
  const fixture = await executionFixture();
  const agents = ['root', 'child', 'peer'].map((id) => ({ id }));
  const policy = createRunPolicy(fixture.execution, agents, edges);
  const hooks = new HookRegistry();
  hooks.register('PreToolUse', { hooks: [policy.hook] });
  const graph = new MultiAgentGraph({
    agents: agents.map(({ id }) => ({ agentId: id, provider: Providers.OPENAI, tools: [] })),
    edges,
  });
  const invoke = async (agentId: string, name: string) => {
    const tools: StructuredTool[] = [];
    for (const tool of graph.agentContexts.get(agentId)?.graphTools ?? []) {
      if (tool instanceof StructuredTool) tools.push(tool);
    }
    const node = new ToolNode({ tools, agentId, hookRegistry: hooks });
    return node.invoke(
      {
        messages: [
          new AIMessage({
            content: '',
            tool_calls: [{ id: 'transfer', name, args: {} }],
          }),
        ],
      },
      { configurable: { run_id: 'scheduled', thread_id: 'thread' } },
    );
  };
  const check = (agentId: string, name: string) =>
    policy.hook(
      {
        hook_event_name: 'PreToolUse',
        runId: 'scheduled',
        executingAgentId: agentId,
        toolName: name,
        toolUseId: 'transfer',
        toolInput: {},
      },
      new AbortController().signal,
    );
  return { invoke, check, policy, graph };
}

it('executes the exact SDK handoff tool and keeps unrelated transfer names denied', async () => {
  const f = await setup([{ from: 'root', to: 'child', edgeType: 'handoff' }]);
  const result = await f.invoke('root', `${Constants.LC_TRANSFER_TO_}child`);
  expect(JSON.stringify(result)).toContain('Successfully transferred to child');
  expect(JSON.stringify(result)).not.toContain('Blocked:');
  for (const [agent, name] of [
    ['root', `${Constants.LC_TRANSFER_TO_}peer`],
    ['child', `${Constants.LC_TRANSFER_TO_}root`],
    ['root', 'conditional_transfer'],
    ['root', `${Constants.LC_TRANSFER_TO_}forged`],
  ])
    expect(await f.check(agent, name)).toMatchObject({ decision: 'deny' });
});

it('executes a conditional SDK transfer without permitting unlisted destinations', async () => {
  const f = await setup([{ from: 'root', to: ['child', 'peer'], condition: () => 'child' }]);
  const result = await f.invoke('root', 'conditional_transfer');
  expect(JSON.stringify(result)).toContain('Conditionally transferred to child');
  expect(JSON.stringify(result)).not.toContain('Blocked:');
  expect(await f.check('child', 'conditional_transfer')).toMatchObject({ decision: 'deny' });
  expect(await f.check('root', `${Constants.LC_TRANSFER_TO_}peer`)).toMatchObject({
    decision: 'deny',
  });
  const invalid = await setup([{ from: 'root', to: 'child', condition: () => 'peer' }]);
  expect(JSON.stringify(await invalid.invoke('root', 'conditional_transfer'))).toContain(
    'undeclared destination',
  );
});

it('does not invent transfer controls for direct or orphaned edges', async () => {
  const f = await setup([{ from: 'root', to: ['child', 'peer'] }]);
  expect(f.graph.agentContexts.get('root')?.graphTools).toBeUndefined();
  expect(await f.check('root', `${Constants.LC_TRANSFER_TO_}child`)).toMatchObject({
    decision: 'deny',
  });
  const fixture = await executionFixture();
  const orphan = createRunPolicy(
    fixture.execution,
    [{ id: 'root' }],
    [{ from: 'root', to: 'missing', edgeType: 'handoff' }],
  );
  expect(
    await orphan.hook(
      {
        hook_event_name: 'PreToolUse',
        runId: 'run',
        executingAgentId: 'root',
        toolName: `${Constants.LC_TRANSFER_TO_}missing`,
        toolInput: {},
        toolUseId: 'call',
      },
      new AbortController().signal,
    ),
  ).toMatchObject({ decision: 'deny' });
});

it('registers nested graph controls only from their resolved member edges', async () => {
  const f = await setup([]);
  f.policy.registerAgent({
    id: 'lazy',
    subagentGraphConfigs: [
      {
        definition: { edges: [{ from: 'child', to: 'peer', edgeType: 'handoff' }] },
        memberConfigs: [{ id: 'child' }, { id: 'peer' }],
      },
    ],
  });
  expect(await f.check('child', `${Constants.LC_TRANSFER_TO_}peer`)).toEqual({});
  expect(await f.check('root', `${Constants.LC_TRANSFER_TO_}peer`)).toMatchObject({
    decision: 'deny',
  });
});

it('denies safely when an unenrolled run cannot recheck enrollment', async () => {
  const f = await executionFixture();
  f.snapshot.enrollment = null;
  const legacy = (await f.factory.resolve(f.identity, 'invoke'))!;
  const record = jest.fn(async () => true);
  const policy = createRunPolicy(legacy, [{ id: 'root' }], [], record);
  jest.mocked(f.storage.readRunGrant).mockRejectedValueOnce(new Error('PRIVATE outage'));
  const registry = new HookRegistry();
  registry.register('PreToolUse', { hooks: [policy.hook, policy.receipt], internal: true });
  const input = {
    hook_event_name: 'PreToolUse' as const,
    runId: 'legacy',
    executingAgentId: 'root',
    toolName: 'write',
    toolInput: {},
    toolUseId: 'call',
  };
  const result = await executeHooks({ registry, input });
  expect(result).toMatchObject({ decision: 'deny' });
  expect(result.reason).toContain('dependency_unavailable');
  expect(result.reason).not.toContain('PRIVATE');
  expect(record).toHaveBeenCalledTimes(1);
});

it('lets a granted tool run in the background, and a held schedule start nothing there', async () => {
  const agent = {
    id: 'root',
    backgroundToolNames: ['query_mcp_warehouse'],
    toolRegistry: new Map([
      [
        'query_mcp_warehouse',
        { name: 'query_mcp_warehouse', toolType: 'mcp', serverName: 'warehouse' },
      ],
    ]),
  };
  const input = (toolName: string, background: boolean) => ({
    hook_event_name: 'PreToolUse' as const,
    runId: 'scheduled',
    executingAgentId: 'root',
    toolName,
    toolInput: { run_in_background: background },
    toolUseId: 'read',
  });
  const signal = new AbortController().signal;
  // Under a grant: whatever the tool finishes with is picked up in a turn that resolves the
  // grant again, so the background is no different from the foreground.
  const f = await executionFixture();
  const granted = createRunPolicy(f.execution, [agent]);
  for (const background of [true, false]) {
    expect(await granted.hook(input('query_mcp_warehouse', background), signal)).toEqual({});
    expect(await granted.hook(input(Constants.SUBAGENT, background), signal)).toEqual({});
  }
  // A tool the owner did not allow is refused there as anywhere.
  expect(await granted.hook(input('web_search', true), signal)).toMatchObject({
    decision: 'deny',
  });

  // A grant the completion turn could not find again keeps its run in the foreground.
  const bound = await executionFixture('invoke', readTool, undefined, { detaches: false });
  const foreground = createRunPolicy(bound.execution, [agent]);
  expect(await foreground.hook(input('query_mcp_warehouse', true), signal)).toMatchObject({
    decision: 'deny',
  });
  expect(await foreground.hook(input('query_mcp_warehouse', false), signal)).toEqual({});

  for (const toolInput of [null, undefined]) {
    const call = { ...input('web_search', false), toolInput: toolInput as never };
    expect(await foreground.hook(call, signal)).toMatchObject({ decision: 'deny' });
  }

  // No grant where one is required: nothing may be started in the background.
  const unenrolled = (required: boolean) => {
    f.snapshot.enrollment = null;
    return createRunGrantExecution({
      storage: f.storage,
      loadAuthorization: f.loadAuthorization,
      requiresGrant: async () => required,
      coversTools: true,
    }).resolve(f.identity, 'invoke');
  };
  const held = createRunPolicy((await unenrolled(true))!, [agent]);
  for (const name of ['query_mcp_warehouse', Constants.SUBAGENT])
    expect(await held.hook(input(name, true), signal)).toMatchObject({ decision: 'deny' });
  // A schedule nobody has to authorize runs as it always did.
  const exempt = createRunPolicy((await unenrolled(false))!, [agent]);
  expect(await exempt.hook(input('query_mcp_warehouse', true), signal)).toEqual({});
});

it('lets a run ask what became of the work it sent off, under a grant that lists its tools', async () => {
  const f = await executionFixture();
  const policy = createRunPolicy(f.execution, [{ id: 'root' }]);
  const poll = {
    hook_event_name: 'PreToolUse' as const,
    runId: 'scheduled',
    executingAgentId: 'root',
    toolName: 'check_background_task',
    toolInput: { task_id: 'task-1' },
    toolUseId: 'poll',
  };
  // The host adds the poll to the run. No owner selects it, so no grant could list it.
  expect(await policy.hook(poll, new AbortController().signal)).toEqual({});
  expect(
    await policy.hook({ ...poll, toolName: 'web_search' }, new AbortController().signal),
  ).toMatchObject({ decision: 'deny' });
});

it('checks a completion turn rooted at the agent that started the work by what the grant holds for it', async () => {
  const f = await executionFixture();
  // The root handed off to the child, which sent a tool to the background. The turn that
  // picks its result up is the child's: its graph does not contain the schedule's root.
  const child = {
    id: 'child',
    toolDefinitions: [{ name: 'query_mcp_warehouse', toolType: 'mcp', serverName: 'warehouse' }],
  };
  const input = (toolName: string, agentId = 'child') => ({
    hook_event_name: 'PreToolUse' as const,
    runId: 'completion',
    executingAgentId: agentId,
    toolName,
    toolInput: {},
    toolUseId: 'call',
  });
  const signal = new AbortController().signal;
  const completion = (await f.factory.resolve(f.identity, 'invoke', { completion: true }))!;
  expect(completion).toMatchObject({ enrolled: true, completion: true });
  const policy = createRunPolicy(completion, [child]);
  expect(await policy.hook(input('query_mcp_warehouse'), signal)).toEqual({});
  // Still only what the grant holds for that agent, and only for agents of this turn.
  expect(await policy.hook(input('web_search'), signal)).toMatchObject({ decision: 'deny' });
  expect(await policy.hook(input('query_mcp_warehouse', 'stranger'), signal)).toMatchObject({
    decision: 'deny',
  });
  // An ordinary run without its root is not the schedule's graph at all.
  const ordinary = createRunPolicy(f.execution, [child]);
  expect(await ordinary.hook(input('query_mcp_warehouse'), signal)).toMatchObject({
    decision: 'deny',
  });
});

describe('a tool the owner left out of the grant', () => {
  const tool = (name: string) => ({
    name: `${name}_mcp_warehouse`,
    toolType: 'mcp',
    serverName: 'warehouse',
  });
  /** The agents select `query` and `export`; the owner allowed `query`. */
  async function partial() {
    const fixture = await executionFixture('invoke', readTool, undefined, { offered: ['export'] });
    const record = jest.fn(async () => true);
    const policy = createRunPolicy(
      fixture.execution,
      [{ id: 'root', toolDefinitions: [tool('query'), tool('export')] }],
      [],
      record,
    );
    const input = (toolName: string, executingAgentId = 'root') =>
      ({ toolName, toolInput: {}, executingAgentId }) as Parameters<typeof policy.hook>[0];
    const signal = new AbortController().signal;
    return { fixture, policy, record, input, signal };
  }

  it('is turned away with a plain message, and nothing is recorded against the run', async () => {
    const { policy, record, input, signal } = await partial();
    const call = input('export_mcp_warehouse');
    expect(await policy.hook(call, signal)).toEqual({
      decision: 'deny',
      reason: SCHEDULE_TOOL_NOT_ALLOWED,
    });
    await policy.receipt(call, signal);
    expect(record).not.toHaveBeenCalled();
    expect(await policy.hook(input('query_mcp_warehouse'), signal)).toEqual({});
  });

  it('is turned away for an agent that joins the run later, by its registry key', async () => {
    const { policy, input, signal } = await partial();
    policy.registerAgent({
      id: 'child',
      toolRegistry: new Map([
        ['export_mcp_warehouse', { ...tool('export'), mcpRawServerName: 'warehouse' }],
        ['query_mcp_warehouse', { ...tool('query'), mcpRawServerName: 'warehouse' }],
      ]),
    });
    expect(await policy.hook(input('export_mcp_warehouse', 'child'), signal)).toMatchObject({
      decision: 'deny',
      reason: SCHEDULE_TOOL_NOT_ALLOWED,
    });
    expect(await policy.hook(input('query_mcp_warehouse', 'child'), signal)).toEqual({});
  });

  it('still records a tool that is not an MCP tool at all as a refusal', async () => {
    const { policy, record, input, signal } = await partial();
    const call = input('execute_code');
    expect(await policy.hook(call, signal)).toMatchObject({ decision: 'deny' });
    await policy.receipt(call, signal);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('lets the model hear that the server needs a sign-in, and no tool of that name', async () => {
    const { policy, input, signal } = await partial();
    const { toolDefinitions } = registerMCPSignInTools({
      signIns: unattendedMCPSignIns(['warehouse']),
      toolDefinitions: [],
      toolRegistry: undefined,
    });
    policy.registerAgent({ id: 'child', toolDefinitions });
    expect(await policy.hook(input('sign_in_mcp_warehouse', 'child'), signal)).toEqual({});
    policy.registerAgent({ id: 'other', toolDefinitions: [tool('sign_in')] });
    expect(await policy.hook(input('sign_in_mcp_warehouse', 'other'), signal)).toMatchObject({
      decision: 'deny',
    });
  });

  it('lets the watch controls through a selective grant, as the host offers them', async () => {
    const { policy, record, input, signal } = await partial();
    for (const name of ['watch', 'unwatch']) {
      const call = input(name);
      expect(await policy.hook(call, signal)).toEqual({});
      await policy.receipt(call, signal);
    }
    expect(record).not.toHaveBeenCalled();
  });

  it('leaves a tool whose key does not name its server to the check at the call', async () => {
    const fixture = await executionFixture('invoke', readTool, undefined, { offered: ['export'] });
    const policy = createRunPolicy(fixture.execution, [
      {
        id: 'root',
        toolDefinitions: [{ name: 'export', toolType: 'mcp', serverName: 'warehouse' }],
      },
    ]);
    expect(
      await policy.hook(
        { toolName: 'export', toolInput: {}, executingAgentId: 'root' } as Parameters<
          typeof policy.hook
        >[0],
        new AbortController().signal,
      ),
    ).toEqual({});
  });
});

describe('a grant that limits MCP tools only', () => {
  const mcp = (name: string) => ({
    name: `${name}_mcp_warehouse`,
    toolType: 'mcp',
    serverName: 'warehouse',
  });
  const agent = {
    id: 'root',
    toolDefinitions: [mcp('query'), mcp('export')],
    backgroundToolNames: ['web_search', 'query_mcp_warehouse'],
  };
  const input = (toolName: string, background = false) => ({
    hook_event_name: 'PreToolUse' as const,
    runId: 'run',
    executingAgentId: 'root',
    toolName,
    toolInput: background ? { run_in_background: true } : {},
    toolUseId: 'call',
  });
  const signal = new AbortController().signal;
  const catalog = async () => ({
    tools: [readTool, { ...readTool, name: 'export' }],
    complete: true,
  });
  /** The agents select `query` and `export`; the owner allowed `query`. */
  async function limited(choice: { detaches?: boolean } = {}) {
    const fixture = await executionFixture('invoke', readTool, undefined, {
      offered: ['export'],
      coversTools: false,
      ...choice,
    });
    const record = jest.fn(async () => true);
    const policy = createRunPolicy(fixture.execution, [agent], [], record);
    const reads = () => jest.mocked(fixture.storage.readRunGrant).mock.calls.length;
    return { fixture, policy, record, reads };
  }

  it('leaves every other tool alone, reading nothing and recording nothing', async () => {
    const { fixture, policy, record, reads } = await limited();
    expect(fixture.execution).toMatchObject({ enrolled: true, coversTools: false });
    const before = reads();
    // None of these is the grant's to allow: a covering grant that lists none refuses them all.
    for (const name of ['web_search', 'execute_code', 'write_action_api', 'unknown']) {
      expect(await policy.hook(input(name), signal)).toEqual({});
      expect(await policy.receipt(input(name), signal)).toEqual({});
    }
    // An agent this policy was never told about is none of its business either.
    expect(
      await policy.hook({ ...input('web_search'), executingAgentId: 'stranger' }, signal),
    ).toEqual({});
    expect(reads()).toBe(before);
    expect(record).not.toHaveBeenCalled();
    const covering = await executionFixture('invoke', readTool, undefined, { offered: ['export'] });
    const whole = createRunPolicy(covering.execution, [agent]);
    expect(await whole.hook(input('web_search'), signal)).toMatchObject({ decision: 'deny' });
  });

  it('says nothing about an MCP tool, which the check at the call still decides', async () => {
    const { fixture, policy, record } = await limited();
    const call = (selection: string) =>
      fixture.invocation('root', selection).authorize({
        user: fixture.caller,
        serverName: 'warehouse',
        serverConfig: fixture.config,
        toolName: selection,
        loadTools: catalog,
      });
    // Granted: the hook lets it through and the call is authorized.
    expect(await policy.hook(input('query_mcp_warehouse'), signal)).toEqual({});
    await expect(call('query')).resolves.toBeUndefined();
    // Left out by the owner: no early refusal in a schedule's words, and nothing recorded
    // here. The call is refused where it is made, with the reason it always had.
    expect(await policy.hook(input('export_mcp_warehouse'), signal)).toEqual({});
    await policy.receipt(input('export_mcp_warehouse'), signal);
    expect(record).not.toHaveBeenCalled();
    await expect(call('export')).rejects.toMatchObject({
      name: 'RunGrantPolicyError',
      failure: expect.objectContaining({ reason: 'tool_policy_denied' }),
    });
  });

  it('holds no tool back while there is no grant, whether or not one is required', async () => {
    const f = await executionFixture();
    f.snapshot.enrollment = null;
    for (const required of [true, false]) {
      const execution = (await createRunGrantExecution({
        storage: f.storage,
        loadAuthorization: f.loadAuthorization,
        requiresGrant: async () => required,
      }).resolve(f.identity, 'invoke'))!;
      expect(execution).toMatchObject({ enrolled: false, coversTools: false });
      const policy = createRunPolicy(execution, [agent]);
      const before = jest.mocked(f.storage.readRunGrant).mock.calls.length;
      for (const name of ['web_search', 'query_mcp_warehouse', Constants.SUBAGENT])
        for (const background of [false, true])
          expect(await policy.hook(input(name, background), signal)).toEqual({});
      // Not even the enrollment is read again: the MCP call asks for itself.
      expect(jest.mocked(f.storage.readRunGrant).mock.calls.length).toBe(before);
    }
  });

  it('still keeps work in the foreground under a grant its completion turn could not find', async () => {
    const found = await limited();
    for (const name of ['web_search', 'query_mcp_warehouse', Constants.SUBAGENT])
      expect(await found.policy.hook(input(name, true), signal)).toEqual({});
    const bound = await limited({ detaches: false });
    for (const name of ['web_search', 'query_mcp_warehouse', Constants.SUBAGENT]) {
      expect(await bound.policy.hook(input(name, true), signal)).toMatchObject({
        decision: 'deny',
      });
      expect(await bound.policy.hook(input(name), signal)).toEqual({});
    }
    // A tool the agent cannot send to the background is not held either way.
    expect(await bound.policy.hook(input('execute_code', true), signal)).toEqual({});
  });
});

it('speaks to the model and the client in the words it is given, a schedule’s by default', async () => {
  const tool = (name: string) => ({
    name: `${name}_mcp_warehouse`,
    toolType: 'mcp',
    serverName: 'warehouse',
  });
  const fixture = await executionFixture('invoke', readTool, undefined, {
    offered: ['export'],
    ask: ['query'],
  });
  const agents = [{ id: 'root', toolDefinitions: [tool('query'), tool('export')] }];
  const input = (toolName: string) =>
    ({ toolName, toolInput: {}, executingAgentId: 'root' }) as Parameters<
      ReturnType<typeof createRunPolicy>['hook']
    >[0];
  const signal = new AbortController().signal;
  const schedule = createRunPolicy(fixture.execution, agents);
  expect(await schedule.hook(input('export_mcp_warehouse'), signal)).toEqual({
    decision: 'deny',
    reason: SCHEDULE_WORDING.leftOut,
  });
  expect(await schedule.hook(input('query_mcp_warehouse'), signal)).toEqual({
    decision: 'ask',
    reason: SCHEDULE_WORDING.ask,
  });
  expect(SCHEDULE_WORDING).toEqual({
    leftOut: SCHEDULE_TOOL_NOT_ALLOWED,
    ask: 'schedule_owner_approval',
  });
  const other = createRunPolicy(
    { ...fixture.execution, wording: { leftOut: 'Not allowed here.', ask: 'owner_approval' } },
    agents,
  );
  expect(await other.hook(input('export_mcp_warehouse'), signal)).toEqual({
    decision: 'deny',
    reason: 'Not allowed here.',
  });
  expect(await other.hook(input('query_mcp_warehouse'), signal)).toEqual({
    decision: 'ask',
    reason: 'owner_approval',
  });
});
