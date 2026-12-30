import type { Agents, ToolApprovalGrantBinding } from 'librechat-data-provider';
import type { ToolApprovalExecution, ToolApprovalInvocation } from '~/tools/approval';
import type { PluginToolReviewOptions } from './packaged';
import type { ReviewedToolApprovals } from './modes';
import type { PluginTool } from '~/agents/skills';
import type { ToolRules } from './allow';
import {
  bindRunPluginToolReview,
  createPluginToolReview,
  describePluginToolHooks,
  hasPluginTools,
} from './packaged';
import { captureRunPendingAction } from './capture';
import { bindToolApproval } from '~/tools/approval';
import { toReviewedToolApprovals } from './modes';
import { toClientPendingAction } from './policy';

const skill = { id: 'skill-1', pluginId: 'kit' };
const web = { group: 'web_search', plugin: 'Harbor Tools', skills: [skill] };
const scope = { userId: 'ann', conversationId: 'chat' };
const bring = (name = 'web_search', tool: PluginTool = web, own: string[] = []) => ({
  added: new Map([[name, tool]]),
  own,
});
const rulesOf = (more: Partial<ToolRules> = {}) => ({
  rules: () => ({ canLast: () => true, isAllowed: () => false, ...more }),
});

/** The store of one person, by what a grant is bound to. Its account is the one that is signed in. */
const createStore = (login: { account?: string | null } = { account: null }) => {
  const kept = new Map<string, string | null | undefined>();
  return {
    kept,
    login,
    getToolApprovalGrants: jest.fn(
      async (_scope: unknown, grants: readonly ToolApprovalGrantBinding[]) =>
        grants.map(({ binding, serverName, authKind }) => {
          const oauthEpoch = serverName && authKind !== 'other' ? login.account : null;
          const approved =
            oauthEpoch !== undefined && kept.has(binding) && kept.get(binding) === oauthEpoch;
          return { binding, oauthEpoch, approved };
        }),
    ),
    rememberToolApprovalGrants: jest.fn(
      async (_scope: unknown, grants: readonly ToolApprovalGrantBinding[]) =>
        grants.forEach(({ binding, oauthEpoch }) => kept.set(binding, oauthEpoch)),
    ),
  };
};
const start = (more: Partial<PluginToolReviewOptions> = {}) => {
  const review = createPluginToolReview({
    agents: [
      { id: 'main', pluginTools: bring() },
      { id: 'other', pluginTools: bring() },
      { id: 'plain' },
    ],
    scope,
    storage: createStore(),
    canAsk: true,
    canRemember: true,
    ...rulesOf(),
    ...more,
  });
  if (!review) {
    throw new Error('Nothing to ask about');
  }
  const callTool = async (
    toolUseId: string,
    executingAgentId: string | undefined = 'main',
    run?: string,
    toolName = 'web_search',
    toolInput = {},
  ) =>
    review.hook(
      {
        hook_event_name: 'PreToolUse',
        runId: 'run',
        executingAgentId,
        toolName,
        toolInput,
        toolUseId,
        ...(run && {
          executionContext: { ancestry: [{ subagentRunId: run }] },
        }),
      } as Parameters<typeof review.hook>[0],
      new AbortController().signal,
    );
  return { ...review, callTool };
};
const cardFor = (...ids: string[]): Agents.ToolApprovalInterruptPayload => ({
  type: 'tool_approval',
  action_requests: ids.map((id) => ({ tool_call_id: id, name: 'web_search', arguments: {} })),
  review_configs: ids.map((id) => ({
    tool_call_id: id,
    action_name: 'web_search',
    allowed_decisions: ['approve', 'reject'],
  })),
});
const approve = (id: string, kept = false): Agents.ToolApprovalResolution => ({
  tool_call_id: id,
  decision: 'approve',
  ...(kept && { scope: 'always' }),
});
/** A session that lets every call through. */
const bare: ToolApprovalExecution = { validateExecution: async () => undefined };
/** What a run that was paused at this call hands to the one that goes on. */
const pauseAt = async (
  { callTool, capture }: ReturnType<typeof start>,
  id: string,
  decision = approve(id),
  agent = 'main',
  run?: string,
  toolName?: string,
): Promise<ReviewedToolApprovals> => {
  expect(await callTool(id, agent, run, toolName)).toEqual({ decision: 'ask' });
  return toReviewedToolApprovals(capture(cardFor(id)), [decision]);
};

describe('the tools that skills of plugins bring', () => {
  it('are asked about once, and not again until the answer ends', async () => {
    const reviewed = await pauseAt(start(), 'one');
    const resumed = start({ reviewed });
    /** The call itself is asked about again, so that the decision finds it. */
    expect(await resumed.callTool('one')).toEqual({ decision: 'ask' });
    expect(await resumed.callTool('two')).toEqual({});
    expect(await resumed.callTool('three')).toEqual({});
    /** The next answer starts without it. */
    expect(await start().callTool('four')).toEqual({ decision: 'ask' });
  });

  it('stay allowed through a later pause of the same answer', async () => {
    const resumed = start({ reviewed: await pauseAt(start(), 'one') });
    await resumed.callTool('one');
    const { pluginToolAnswers } = resumed.capture(cardFor('something-else'));
    const again = start({ reviewed: toReviewedToolApprovals({ pluginToolAnswers }, undefined) });
    expect(await again.callTool('two')).toEqual({});
  });

  it('are asked about again after a no', async () => {
    const no = { tool_call_id: 'one', decision: 'reject' as const };
    const resumed = start({ reviewed: await pauseAt(start(), 'one', no) });
    expect(await resumed.callTool('one')).toEqual({ decision: 'ask' });
    expect(await resumed.callTool('two')).toEqual({ decision: 'ask' });
  });

  it('are asked about for each agent, and for a subagent by itself', async () => {
    const resumed = start({ reviewed: await pauseAt(start(), 'one') });
    await resumed.callTool('one');
    expect(await resumed.callTool('two', 'other')).toEqual({ decision: 'ask' });
    expect(await resumed.callTool('three', 'main', 'child')).toEqual({ decision: 'ask' });
    const child = start({ reviewed: await pauseAt(start(), 'four', undefined, 'main', 'child') });
    await child.callTool('four', 'main', 'child');
    expect(await child.callTool('five', 'main', 'child')).toEqual({});
    expect(await child.callTool('six')).toEqual({ decision: 'ask' });
  });

  it('are remembered for this person and this skill only', async () => {
    const storage = createStore();
    const first = start({ storage });
    const once = await pauseAt(first, 'one');
    const payload = first.describe(cardFor('one'));
    expect(payload.review_configs[0].plugin_tool).toEqual({
      plugin: 'Harbor Tools',
      group: 'one',
      always: true,
    });
    await start({ storage, reviewed: once }).callTool('one');
    expect(storage.rememberToolApprovalGrants).not.toHaveBeenCalled();
    const reviewed = { ...once, decisions: [approve('one', true)] };
    expect(await start({ storage, reviewed }).callTool('one')).toEqual({ decision: 'ask' });
    expect(storage.rememberToolApprovalGrants).toHaveBeenCalledWith(scope, [
      expect.objectContaining({
        agentId: 'plugin:kit',
        toolName: 'skill-1:web_search',
        scope: 'always',
      }),
    ]);

    expect(await start({ storage }).callTool('two')).toEqual({});
    expect(await start({ storage }).callTool('three', 'other')).toEqual({});
    const ben = { ...scope, userId: 'ben' };
    expect(await start({ storage, scope: ben }).callTool('four')).toEqual({ decision: 'ask' });
    /** Another plugin, or this one after an update that needed a new agreement. */
    const changed = bring('web_search', { ...web, skills: [{ ...skill, id: 'skill-2' }] });
    const agents = [{ id: 'main', pluginTools: changed }];
    expect(await start({ storage, agents }).callTool('five')).toEqual({ decision: 'ask' });
    /** The same while the card was open: the answer was about something else. */
    const late = start({ storage: createStore(), agents, reviewed });
    expect(await late.callTool('one')).toMatchObject({ decision: 'deny' });
    /** So it allows nothing else either. */
    expect(await late.callTool('six')).toEqual({ decision: 'ask' });
    expect(late.capture(cardFor('six'))).not.toHaveProperty('pluginToolAnswers');
  });

  it('are asked about again when they changed before a later pause ended', async () => {
    const resumed = start({ reviewed: await pauseAt(start(), 'one') });
    await resumed.callTool('one');
    const { pluginToolAnswers } = resumed.capture(cardFor('something-else'));
    const reviewed = toReviewedToolApprovals({ pluginToolAnswers }, undefined);
    const changed = bring('web_search', { ...web, skills: [{ ...skill, id: 'skill-2' }] });
    const again = start({ reviewed, agents: [{ id: 'main', pluginTools: changed }] });
    expect(await again.callTool('two')).toEqual({ decision: 'ask' });
  });

  describe('of a server with a sign-in', () => {
    const name = 'search_mcp_docs';
    const definition = { name, serverName: 'docs' };
    const agents = [
      {
        id: 'main',
        pluginTools: bring(name),
        toolDefinitions: [
          bindToolApproval(definition, 'here', undefined, undefined, undefined, 'oauth'),
        ],
      },
    ];
    const at = (review: ReturnType<typeof start>, id: string) =>
      review.callTool(id, 'main', undefined, name);

    it('are remembered only for the account that was signed in', async () => {
      const storage = createStore({ account: 'first' });
      const options = { storage, agents };
      const yes = approve('one', true);
      const reviewed = await pauseAt(start(options), 'one', yes, 'main', undefined, name);
      await at(start({ ...options, reviewed }), 'one');
      expect(storage.rememberToolApprovalGrants).toHaveBeenCalledWith(scope, [
        expect.objectContaining({ serverName: 'docs', authKind: 'oauth', oauthEpoch: 'first' }),
      ]);
      expect(await at(start(options), 'two')).toEqual({});
      storage.login.account = 'second';
      expect(await at(start(options), 'three')).toEqual({ decision: 'ask' });
    });

    it('are asked about again in the same answer after another sign-in', async () => {
      const storage = createStore({ account: 'first' });
      const options = { storage, agents };
      const yes = approve('one');
      const reviewed = await pauseAt(start(options), 'one', yes, 'main', undefined, name);
      const resumed = start({ ...options, reviewed });
      await at(resumed, 'one');
      expect(await at(resumed, 'two')).toEqual({});
      storage.login.account = 'second';
      expect(await at(resumed, 'three')).toEqual({ decision: 'ask' });
      const late = start({ ...options, reviewed });
      expect(await at(late, 'one')).toMatchObject({ decision: 'deny' });
      expect(await at(late, 'four')).toEqual({ decision: 'ask' });
    });

    it('hold a call to the account it was allowed for until it is sent', async () => {
      const storage = createStore({ account: 'first' });
      const options = { storage, agents };
      const yes = approve('one');
      const reviewed = await pauseAt(start(options), 'one', yes, 'main', undefined, name);
      const resumed = start({ ...options, reviewed });
      await at(resumed, 'one');
      const session: ToolApprovalExecution = {
        validateExecution: jest.fn(async () => undefined),
        validateTransport: jest.fn(async () => undefined),
      };
      const guard = resumed.guard(session);
      const send = async (
        invocation: ToolApprovalInvocation,
        { server = 'docs', account = 'first' as string | null, tool = name } = {},
      ) => {
        await guard.validateExecution({ name: tool }, invocation);
        /** As the connection asks: before it connects, and again right before it sends. */
        await guard.validateTransport?.(server, account, invocation, false);
        await guard.validateTransport?.(server, account, invocation, true);
      };
      const call = { agentId: 'main', toolCallId: 'one' };
      await expect(send({ ...call })).resolves.toBeUndefined();
      expect(session.validateTransport).toHaveBeenCalledTimes(2);
      await expect(send({ ...call }, { account: 'second' })).rejects.toThrow('has changed');
      await expect(send({ ...call }, { account: null })).rejects.toThrow('has changed');
      await expect(send({ ...call }, { server: 'other' })).rejects.toThrow('has changed');
      /** A program reaches the tool without the id of its call. */
      await expect(send({}, { account: 'second' })).rejects.toThrow('has changed');
      /** Other tools are left to the session. */
      await expect(send({}, { account: 'second', tool: 'else' })).resolves.toBeUndefined();
      storage.login.account = 'second';
      await expect(send({ ...call })).rejects.toThrow('has changed');
      storage.getToolApprovalGrants.mockRejectedValue(new Error('down'));
      storage.login.account = 'first';
      await expect(send({ ...call })).rejects.toThrow('has changed');
    });

    it('are refused if a call reaches them that was not checked', async () => {
      const storage = createStore({ account: 'first' });
      const [main] = agents;
      const own = { ...main, id: 'own', pluginTools: undefined };
      const review = start({ storage, agents: [main, own] });
      const guard = review.guard(bare);
      const reach = (invocation: ToolApprovalInvocation) =>
        guard.validateExecution(main.toolDefinitions[0], invocation);
      const ids = [
        { agentId: 'main', toolCallId: 'unseen' },
        { agentId: 'main____1', toolCallId: 'one' },
        { agentId: 'main', toolCallId: 'one', executionScope: 'child' },
        { toolCallId: 'one' },
        {},
      ];
      expect(await at(review, 'one')).toEqual({ decision: 'ask' });
      for (const invocation of ids) {
        await expect(reach(invocation)).rejects.toThrow('has changed');
      }
      /** An agent that has the tool itself is not held to anything, nor is a program of it. */
      await expect(reach({ agentId: 'own', toolCallId: 'two' })).resolves.toBeUndefined();
      expect(await review.callTool('three', 'own', undefined, name)).toEqual({});
      await expect(reach({ agentId: 'own', toolCallId: 'three' })).resolves.toBeUndefined();
      await expect(reach({})).resolves.toBeUndefined();
      /** One that the operator allows by name is not either. */
      const listed = start({ storage, agents, ...rulesOf({ isAllowed: () => true }) });
      expect(await at(listed, 'four')).toEqual({});
      const free = listed.guard(bare);
      await expect(
        free.validateExecution({ name }, { agentId: 'main', toolCallId: 'four' }),
      ).resolves.toBeUndefined();
    });

    it('are held to the account also where each call is asked about', async () => {
      const storage = createStore({ account: 'first' });
      const options = { storage, agents, ...rulesOf({ canLast: () => false }) };
      const reviewed = await pauseAt(
        start(options),
        'one',
        approve('one'),
        'main',
        undefined,
        name,
      );
      const resumed = start({ ...options, reviewed });
      expect(await at(resumed, 'one')).toEqual({ decision: 'ask' });
      const guard = resumed.guard(bare);
      const call = { agentId: 'main', toolCallId: 'one' };
      await guard.validateExecution({ name }, call);
      await expect(guard.validateTransport?.('docs', 'second', call, false)).rejects.toThrow(
        'has changed',
      );
      await expect(guard.validateTransport?.('docs', 'first', call, true)).resolves.toBeUndefined();
      /** The yes was for that call only. */
      expect(await at(resumed, 'two')).toEqual({ decision: 'ask' });
      storage.login.account = 'second';
      expect(await at(start({ ...options, reviewed }), 'one')).toMatchObject({ decision: 'deny' });
    });

    it('cannot be kept while the sign-in is unknown', async () => {
      const review = start({ storage: createStore({}), agents });
      expect(await at(review, 'one')).toEqual({ decision: 'ask' });
      expect(review.describe(cardFor('one')).review_configs[0].plugin_tool?.always).toBe(false);
    });
  });

  it('cost one read of the store for an answer, without a sign-in', async () => {
    const storage = createStore();
    const reviewed = await pauseAt(start({ storage }), 'one');
    const resumed = start({ storage, reviewed });
    await resumed.callTool('one');
    await resumed.callTool('two');
    expect(storage.getToolApprovalGrants).toHaveBeenCalledTimes(1);
  });

  it('are one question for calls of the same pause, for each agent', async () => {
    const review = start();
    await Promise.all([
      review.callTool('one'),
      review.callTool('two'),
      review.callTool('three', 'other'),
    ]);
    const payload = cardFor('one', 'two', 'three');
    payload.review_configs[0].allowed_decisions = ['approve', 'edit', 'respond', 'reject'];
    const { review_configs: configs } = review.describe(payload);
    expect(configs.map((config) => config.plugin_tool?.group)).toEqual(['one', 'one', 'three']);
    expect(configs[0].allowed_decisions).toEqual(['approve', 'reject']);
  });

  it('keep an answer going when it cannot be stored', async () => {
    const storage = createStore();
    storage.rememberToolApprovalGrants.mockRejectedValue(new Error('down'));
    const reviewed = await pauseAt(start({ storage }), 'one', approve('one', true));
    const resumed = start({ storage, reviewed });
    expect(await resumed.callTool('one')).toEqual({ decision: 'ask' });
    expect(await resumed.callTool('two')).toEqual({});
  });

  it('are found behind an entry for a whole server or a toolkit, but not the own ones', async () => {
    const all = bring('sys__all__sys_mcp_docs', web, ['mine_mcp_docs']);
    const server = start({ agents: [{ id: 'main', pluginTools: all }] });
    const ask = { decision: 'ask' };
    expect(await server.callTool('one', 'main', undefined, 'search_mcp_docs')).toEqual(ask);
    expect(await server.callTool('two', 'main', undefined, 'mine_mcp_docs')).toEqual({});
    expect(await server.callTool('three', 'main', undefined, 'search_mcp_other')).toEqual({});
    const images = bring('image_gen_oai');
    const kit = start({ agents: [{ id: 'main', pluginTools: images }] });
    expect(await kit.callTool('four', 'main', undefined, 'image_edit_oai')).toEqual(ask);
    const provided = new Map([['schedule', ['list_schedules', 'cancel_schedule']]]);
    const capable = { ...bring('schedule'), provided };
    const plans = start({ agents: [{ id: 'main', pluginTools: capable }] });
    expect(await plans.callTool('six', 'main', undefined, 'list_schedules')).toEqual(ask);
    expect(await plans.callTool('seven', 'main', undefined, 'cancel_schedule')).toEqual(ask);
    const bindings = plans.capture(cardFor('six', 'seven')).pluginToolBindings;
    expect([bindings?.six.group, bindings?.seven.group]).toEqual(provided.get('schedule'));
    const having = { ...capable, own: ['schedule'] };
    const mine = start({ agents: [{ id: 'main', pluginTools: having }] });
    expect(await mine.callTool('eight', 'main', undefined, 'list_schedules')).toEqual({});
    const covered = bring('search_mcp_docs', web, ['sys__all__sys_mcp_docs']);
    const own = start({ agents: [{ id: 'main', pluginTools: covered }] });
    expect(await own.callTool('five', 'main', undefined, 'search_mcp_docs')).toEqual({});
  });

  it('of a server are remembered only for the same connection', async () => {
    const storage = createStore();
    const name = 'search_mcp_docs';
    const withServer = (binding?: string) => [
      {
        id: 'main',
        pluginTools: bring(name),
        toolDefinitions: [bindToolApproval({ name, serverName: 'docs' }, binding)],
      },
    ];
    const callAt = async (id: string, binding?: string, reviewed?: ReviewedToolApprovals) =>
      start({ storage, reviewed, agents: withServer(binding) }).callTool(
        id,
        'main',
        undefined,
        name,
      );
    const first = start({ storage, agents: withServer('here') });
    const yes = approve('one', true);
    const reviewed = await pauseAt(first, 'one', yes, 'main', undefined, name);
    await callAt('one', 'here', reviewed);
    expect(await callAt('two', 'here')).toEqual({});
    expect(await callAt('three', 'there')).toEqual({ decision: 'ask' });
    const unknown = start({ storage, agents: withServer() });
    await unknown.callTool('four', 'main', undefined, name);
    expect(unknown.describe(cardFor('four')).review_configs[0].plugin_tool?.always).toBe(false);
  });

  it('that run code are one question, and files of a skill are none', async () => {
    const code = bring('execute_code', { ...web, group: 'execute_code' });
    const agents = [{ id: 'main', pluginTools: code }];
    const storage = createStore();
    const use = { path: 'skills/count/notes.md' };
    const first = start({ agents, storage });
    for (const file of ['read_file', 'create_file', 'edit_file']) {
      expect(await first.callTool('zero', 'main', undefined, file, use)).toEqual({});
    }
    /** Only those are sent there by the path. Any other tool runs code, whatever else it is given. */
    for (const other of ['bash_tool', 'execute_code', 'run_tools_with_code', 'write_file']) {
      const ask = { decision: 'ask' };
      expect(await first.callTool('zero', 'main', undefined, other, use)).toEqual(ask);
    }
    const yes = approve('one', true);
    const reviewed = await pauseAt(first, 'one', yes, 'main', undefined, 'bash_tool');
    const resumed = start({ agents, storage, reviewed });
    await resumed.callTool('one', 'main', undefined, 'bash_tool');
    const file = { path: '/mnt/data/list.csv' };
    expect(await resumed.callTool('two', 'main', undefined, 'read_file', file)).toEqual({});
    const next = start({ agents, storage });
    expect(await next.callTool('three', 'main', undefined, 'create_file', file)).toEqual({});
    /** An agent that runs code by its own setting is not asked about it. */
    const own = [{ id: 'main', pluginTools: { ...bring(), own: ['execute_code'] } }];
    expect(await start({ agents: own }).callTool('four', 'main', undefined, 'bash_tool')).toEqual(
      {},
    );
  });

  it('are refused where nobody can answer, with a reason for the model', async () => {
    const result = await start({ canAsk: false }).callTool('one');
    expect(result).toMatchObject({
      decision: 'deny',
      reason: expect.stringContaining('Harbor Tools'),
    });
  });

  it('are asked about when the store cannot be read', async () => {
    const storage = createStore();
    storage.getToolApprovalGrants.mockRejectedValue(new Error('down'));
    expect(await start({ storage }).callTool('one')).toEqual({ decision: 'ask' });
  });

  it('follow the rules of the operator', async () => {
    const listed = start(rulesOf({ isAllowed: () => true }));
    expect(await listed.callTool('one')).toEqual({});
    const each = start(rulesOf({ canLast: () => false }));
    await each.callTool('one');
    expect(each.capture(cardFor('one'))).toEqual({
      pluginToolBindings: { one: expect.objectContaining({ always: false, lasts: false }) },
    });
    expect(each.describe(cardFor('one')).review_configs[0]).not.toHaveProperty('plugin_tool');
    const storage = createStore();
    const reviewed = await pauseAt(start({ storage }), 'one', approve('one', true));
    await start({ storage, reviewed }).callTool('one');
    expect(await start({ storage }).callTool('two')).toEqual({});
    /** Switched off later, it also ends what was kept before. */
    const never = start({ storage, canRemember: false });
    expect(await never.callTool('one')).toEqual({ decision: 'ask' });
    expect(never.describe(cardFor('one')).review_configs[0].plugin_tool?.always).toBe(false);
    storage.rememberToolApprovalGrants.mockClear();
    await start({ storage, reviewed, canRemember: false }).callTool('one');
    expect(storage.rememberToolApprovalGrants).not.toHaveBeenCalled();
  });

  it('are asked about too when a call names no agent of the run', async () => {
    const storage = createStore();
    const own = { id: 'own' };
    const agents = [own, { id: 'main', pluginTools: bring() }];
    const ask = { decision: 'ask' };
    const review = start({ storage, agents });
    expect(await review.callTool('one', 'nobody')).toEqual(ask);
    expect(review.capture(cardFor('one')).pluginToolBindings?.one.agentId).toBe('main');
    const unnamed = { hook_event_name: 'PreToolUse', runId: 'run', toolInput: {} };
    const call = async (toolName: string) =>
      review.hook(
        { ...unnamed, toolName, toolUseId: toolName } as Parameters<typeof review.hook>[0],
        new AbortController().signal,
      );
    expect(await call('web_search')).toEqual(ask);
    /** No plugin brings this one, and an agent of the run that has the tool itself is not asked. */
    expect(await call('calculator')).toEqual({});
    expect(await review.callTool('two', 'own')).toEqual({});
    review.addAgent({ id: 'nobody' });
    expect(await review.callTool('three', 'nobody')).toEqual({});
  });

  it('cost nothing for agents without them', async () => {
    const storage = createStore();
    const { callTool } = start({ storage });
    expect(await callTool('one', 'plain')).toEqual({});
    expect(storage.getToolApprovalGrants).not.toHaveBeenCalled();
    expect(
      createPluginToolReview({
        agents: [{ id: 'plain' }],
        canAsk: true,
        canRemember: true,
        ...rulesOf(),
      }),
    ).toBeUndefined();
    expect(hasPluginTools([{}])).toBe(false);
    expect(describePluginToolHooks([{ id: 'plain' }])).toEqual([]);
  });

  it('leave what they need on the paused action, but not in what the client gets', async () => {
    const review = start();
    await review.callTool('one');
    const run = {};
    bindRunPluginToolReview(run, review);
    const action = captureRunPendingAction({
      run,
      payload: cardFor('one'),
      agents: [],
      aliases: [],
      context: { streamId: 'chat', conversationId: 'chat', runId: 'run', responseMessageId: 'r' },
    });
    expect(action.pluginToolBindings?.one).toMatchObject({ agentId: 'main', always: true });
    expect(action.payload).toMatchObject({
      review_configs: [{ plugin_tool: { plugin: 'Harbor Tools', always: true } }],
    });
    expect(JSON.stringify(toClientPendingAction(action))).not.toContain('skill-1');
  });
});
