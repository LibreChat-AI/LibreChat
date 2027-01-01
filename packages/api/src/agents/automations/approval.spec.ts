import { executeHooks } from '@librechat/agents';
import {
  LIST_SCHEDULES,
  CREATE_SCHEDULE,
  CANCEL_SCHEDULE,
  scheduleReason,
  AgentCapabilities,
  SCHEDULE_AGENT_LABEL,
  SUBSCRIBE,
  UNSUBSCRIBE,
  subscribeReason,
  CREATE_AGENT_TOOL_NAME,
} from 'librechat-data-provider';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import {
  createFollowCheck,
  resolveRunApproval,
  createAutomationReview,
  removeRunTools,
} from './approval';
import { registerSubscribeTools } from '~/agents/events/subscribe';
import { buildHITLRunWiring } from '~/agents/hitl/runtime';
import { registerScheduleTools } from '~/schedules/tools';

/** An agent as initialization leaves it for a person in a chat. */
async function holder(toolApproval?: TToolApprovalPolicy) {
  const toolRegistry: LCToolRegistry = new Map();
  const { toolDefinitions } = await registerScheduleTools({
    config: { endpoints: { agents: { toolApproval } } } as never,
    toolRegistry,
    user: { id: 'user-1', role: 'USER' } as never,
    getRoleByName: async () =>
      ({ permissions: { SCHEDULES: { USE: true, CREATE: true } } }) as never,
  });
  return { id: 'agent_1', toolRegistry, toolDefinitions };
}

const names = (agent: { toolDefinitions: LCTool[] }) =>
  agent.toolDefinitions.map(({ name }) => name);

describe('resolveRunApproval', () => {
  const resolve = async (
    toolApproval: TToolApprovalPolicy | undefined,
    input: Partial<Parameters<typeof resolveRunApproval>[0]> = {},
  ) => {
    const { asks, removed } = resolveRunApproval({
      config: { toolApproval } as never,
      agents: [await holder(toolApproval)],
      approvalCard: true,
      ...input,
    });
    return { asks, removed: removed.filter((name) => name.endsWith('_schedule')) };
  };
  const ASKS = { asks: [CREATE_SCHEDULE], removed: [] };
  const FREE = { asks: [], removed: [] };
  const GONE = { asks: [], removed: [CREATE_SCHEDULE] };

  it.each<[string, TToolApprovalPolicy | undefined]>([
    ['no policy', undefined],
    ['approvals that allow everything else', { enabled: true, allow: ['*'] }],
    ['a bypass', { enabled: true, mode: 'bypass' }],
  ])('asks under %s', async (_name, policy) => {
    expect(await resolve(policy)).toEqual(ASKS);
  });

  it.each<[string, TToolApprovalPolicy]>([
    ['approvals switched off', { enabled: false }],
    ['approvals switched off in a bypass', { enabled: false, mode: 'bypass' }],
    ['a mode that denies what is not listed', { enabled: true, mode: 'dontAsk' }],
    ['a denial of the tool', { deny: [CREATE_SCHEDULE] }],
  ])('holds no tool under %s', async (_name, policy) => {
    expect(names(await holder(policy))).toEqual([LIST_SCHEDULES, CANCEL_SCHEDULE]);
    expect(await resolve(policy)).toEqual(GONE);
  });

  it('asks no more once the operator names the tool', async () => {
    const policy = { allow: [CREATE_SCHEDULE] };
    expect(await resolve(policy)).toEqual(FREE);
    expect(await resolve(policy, { approvalCard: false })).toEqual(FREE);
  });

  it('takes the tool away where nobody sees the question', async () => {
    expect(await resolve(undefined, { approvalCard: false })).toEqual(GONE);
  });

  it("respects a person's own answer for the chat only where the operator offers it", async () => {
    const allows = [CREATE_SCHEDULE];
    expect(await resolve({ enabled: true, allowAlways: true }, { allows })).toEqual(FREE);
    expect(await resolve({ enabled: true, allowAlways: false }, { allows })).toEqual(ASKS);
  });

  it("counts a person's own answer only where they could give one", async () => {
    const policy = { enabled: true, allowAlways: true };
    const allows = [CREATE_SCHEDULE];
    expect(await resolve(policy, { allows, approvalCard: false })).toEqual(GONE);
    const config = { toolApproval: policy, schedule: { unattended: true } } as never;
    const run = { allows, grant: true, approvalCard: false, config };
    expect(await resolve(policy, run)).toEqual(GONE);
  });

  it('writes nothing under a grant unless the operator turned that on', async () => {
    const allow = { allow: [CREATE_SCHEDULE] };
    const none = { asks: [], removed: [CREATE_SCHEDULE, CANCEL_SCHEDULE] };
    expect(await resolve(allow, { grant: true, approvalCard: false })).toEqual(none);
    const config = { toolApproval: allow, schedule: { unattended: true } } as never;
    expect(await resolve(allow, { grant: true, approvalCard: false, config })).toEqual(FREE);
  });

  it('keeps the rule of the Agent Builder tools beside it', async () => {
    const { removed } = resolveRunApproval({
      config: { builder: { create: { fields: ['name'] } } } as never,
      agents: [await holder()],
      approvalCard: false,
    });
    expect(removed).toEqual(expect.arrayContaining([CREATE_AGENT_TOOL_NAME, CREATE_SCHEDULE]));
  });
});

describe('subscribe beside schedule', () => {
  const SUB_WRITES = [SUBSCRIBE, UNSUBSCRIBE];
  async function both(toolApproval?: TToolApprovalPolicy) {
    const agent = await holder(toolApproval);
    const { toolDefinitions } = await registerSubscribeTools({
      ...agent,
      config: { endpoints: { agents: { toolApproval } } } as never,
      user: { id: 'user-1', role: 'USER' } as never,
      getRoleByName: async () =>
        ({ permissions: { AGENT_EVENTS: { USE: true, CREATE: true } } }) as never,
    });
    return { ...agent, toolDefinitions };
  }

  it('asks about each, and for one that is allowed only about the other', async () => {
    const decide = async (toolApproval?: TToolApprovalPolicy) =>
      resolveRunApproval({
        config: { toolApproval } as never,
        agents: [await both(toolApproval)],
        approvalCard: true,
      });
    expect((await decide()).asks).toEqual([CREATE_SCHEDULE, SUBSCRIBE]);
    const allowed = await decide({ allow: [SUBSCRIBE] });
    expect(allowed.asks).toEqual([CREATE_SCHEDULE]);
    expect(allowed.removed).not.toContain(SUBSCRIBE);
  });

  it.each([
    [false, 'ask'],
    [true, 'deny'],
  ] as const)(
    'checks the final follow against the preview (rewrite: %s)',
    async (rewrite, decision) => {
      const agent = await both();
      const item = 'acme/widget#42';
      const proposals = new Map<string, Record<string, unknown>>();
      const review = createAutomationReview(
        [SUBSCRIBE],
        () => agent,
        undefined,
        async ({ args }) => ({ terms: { days: args.days, actors: 'write', bots: false } }),
        'chat',
        undefined,
        proposals,
      );
      const wiring = buildHITLRunWiring(
        { enabled: true },
        {},
        [],
        rewrite ? [{ hook: () => ({ updatedInput: { item, days: 5 } }) }] : [],
        undefined,
        review,
      );
      wiring!.hooks.register('PreToolUse', { final: true, hooks: [createFollowCheck(proposals)] });
      const result = await executeHooks({
        registry: wiring!.hooks,
        input: {
          hook_event_name: 'PreToolUse',
          runId: 'run-1',
          toolName: SUBSCRIBE,
          toolUseId: 'new',
          toolInput: { item, days: 2 },
        },
      });
      expect(result).toMatchObject({ decision });
    },
  );

  it('drops a copied approval key when a new follow is explicitly allowed', async () => {
    const policy = { enabled: true, allow: [SUBSCRIBE] };
    const agent = await both(policy);
    const review = createAutomationReview(
      [],
      () => agent,
      undefined,
      async () => null,
    );
    const wiring = buildHITLRunWiring(policy, {}, [], [], undefined, review);
    const result = await executeHooks({
      registry: wiring!.hooks,
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'run-1',
        toolName: SUBSCRIBE,
        toolUseId: 'new',
        toolInput: { item: 'acme/widget#42', days: 3, approvalKey: 'a'.repeat(64) },
      },
    });
    expect(result.decision).toBe('allow');
    expect(result.updatedInput).toEqual({ item: 'acme/widget#42', days: 3 });
  });

  it('holds nothing that writes under a grant unless the operator allows that family', async () => {
    const decide = async (config: object) =>
      resolveRunApproval({
        config: config as never,
        agents: [await both()],
        approvalCard: false,
        grant: true,
      }).removed;
    expect(await decide({ schedule: { unattended: true } })).toEqual(
      expect.arrayContaining(SUB_WRITES),
    );
    const open = await decide({
      subscribe: { unattended: true },
      toolApproval: { allow: [SUBSCRIBE] },
    });
    expect(open).toEqual(expect.arrayContaining([CREATE_SCHEDULE, CANCEL_SCHEDULE]));
    for (const name of SUB_WRITES) expect(open).not.toContain(name);
  });

  it('is taken away by name without the tools of the other', async () => {
    const agent = await both();
    removeRunTools([agent], [SUBSCRIBE]);
    expect(names(agent)).not.toContain(SUBSCRIBE);
    expect(names(agent)).toEqual(expect.arrayContaining([CREATE_SCHEDULE, UNSUBSCRIBE]));
  });

  it('rebuilds only the reviewed questions when a refused sibling becomes viable', async () => {
    const agent = await both();
    const replay = new Map([['pending', undefined]]);
    const review = createAutomationReview(
      [SUBSCRIBE],
      () => agent,
      undefined,
      async ({ args }) =>
        args.item === 'pending'
          ? { error: { code: 'refresh_needed', message: 'Refresh' } }
          : { terms: { actors: 'write', bots: false, days: 2 } },
      'chat',
      replay,
    );
    const run = (toolUseId: string) =>
      review?.(
        { toolName: SUBSCRIBE, toolUseId, toolInput: { item: toolUseId } } as never,
        new AbortController().signal,
      );
    expect(await run('pending')).toMatchObject({ decision: 'ask' });
    expect(await run('new')).toMatchObject({ decision: 'deny' });
    replay.clear();
    expect(await run('pending')).toMatchObject({ decision: 'deny' });
    expect(await run('new')).toMatchObject({ decision: 'ask' });
  });

  it('asks only after checking the follow and names the terms', async () => {
    const agent = await both();
    const terms = { days: 2, bots: false, actors: 'write' as const };
    const review = createAutomationReview(
      [SUBSCRIBE],
      () => ({ ...agent, name: 'Release helper' }),
      undefined,
      async () => ({ terms }),
    );
    const ask = (toolName: string) =>
      review?.({ toolName, toolInput: {} } as never, new AbortController().signal);
    expect(await ask(SUBSCRIBE)).toMatchObject({
      decision: 'ask',
      reason: subscribeReason('Release helper', terms),
      updatedInput: { days: 2 },
    });
    expect(ask(CREATE_SCHEDULE)).toEqual({});
    expect(createAutomationReview([CREATE_AGENT_TOOL_NAME], () => undefined)).toBeUndefined();
  });
});

describe('removeRunTools', () => {
  it('takes the named tools from every agent of the run, and no tool that shares a name', async () => {
    const root = await holder();
    const child = await holder();
    const other = { name: CREATE_SCHEDULE, description: 'From elsewhere' };
    const stranger = { id: 'agent_3', toolRegistry: new Map(), toolDefinitions: [other] };
    removeRunTools(
      [{ ...root, subagentAgentConfigs: [child] } as never, stranger],
      [CREATE_SCHEDULE],
    );
    expect(names(child)).toEqual([LIST_SCHEDULES, CANCEL_SCHEDULE]);
    expect(child.toolRegistry.has(CREATE_SCHEDULE)).toBe(false);
    expect(root.toolRegistry.has(CREATE_SCHEDULE)).toBe(false);
    expect(names(stranger)).toEqual([CREATE_SCHEDULE]);
  });
});

describe('createAutomationReview', () => {
  const ask = (toolName: string, executingAgentId?: string) =>
    createAutomationReview([CREATE_SCHEDULE], (id) =>
      id === 'agent_1' ? { name: 'Release helper' } : undefined,
    )?.({ toolName, executingAgentId, toolInput: {} } as never, new AbortController().signal);

  it('names the agent that will run, and offers no edited call', () => {
    expect(ask(CREATE_SCHEDULE, 'agent_1')).toEqual({
      decision: 'ask',
      allowedDecisions: ['approve', 'reject', 'respond'],
      reason: `${SCHEDULE_AGENT_LABEL}Release helper`,
    });
    expect(ask(CREATE_SCHEDULE, 'agent_2')).toMatchObject({
      reason: `${SCHEDULE_AGENT_LABEL}agent_2`,
    });
  });

  it.each([
    ['the limit of the server', { maxDays: 90 }, undefined, 90],
    ['the stricter limit of the agent', { maxDays: 90 }, { maxDays: 7 }, 7],
    ['nothing without a limit', undefined, undefined, undefined],
  ])('names the end that the server adds: %s', (_name, schedule, limits, days) => {
    const review = createAutomationReview(
      [CREATE_SCHEDULE],
      () => ({ name: 'Helper', tool_options: { [AgentCapabilities.schedule]: { limits } } }),
      { schedule },
    );
    const reason = (toolInput: Record<string, unknown>) =>
      review?.({ toolName: CREATE_SCHEDULE, toolInput } as never, new AbortController().signal);
    const cron = '0 9 * * *';
    expect(reason({ cron })).toMatchObject({ reason: scheduleReason('Helper', days) });
    /** These say themselves when they are over. */
    for (const input of [{ cron, until: '2099-07-01T09:00' }, { in_minutes: 5 }]) {
      expect(reason(input)).toMatchObject({ reason: scheduleReason('Helper') });
    }
  });

  it('asks about every call, and no layer after it offers an edited one', async () => {
    const policy = { enabled: true, mode: 'bypass' as const, ask: [CREATE_SCHEDULE] };
    const wiring = buildHITLRunWiring(
      policy,
      {},
      [],
      [],
      undefined,
      createAutomationReview([CREATE_SCHEDULE], () => ({ name: 'Release helper' })),
    );
    const decide = (toolInput: Record<string, unknown>) =>
      executeHooks({
        registry: wiring!.hooks,
        input: {
          hook_event_name: 'PreToolUse',
          runId: 'run-1',
          toolName: CREATE_SCHEDULE,
          toolUseId: 'call-1',
          toolInput,
        },
      });
    for (const in_minutes of [5, 500]) {
      expect(await decide({ in_minutes })).toMatchObject({
        decision: 'ask',
        reason: `${SCHEDULE_AGENT_LABEL}Release helper`,
        allowedDecisions: ['approve', 'reject', 'respond'],
      });
    }
  });

  it('lets the card of a schedule ask for tools only where the run can, and grants none', () => {
    const needs = { tools: ['bash_tool'], why: 'To run it' };
    const review = (tools?: 'choose' | 'all') =>
      createAutomationReview(
        [CREATE_SCHEDULE],
        () => ({ id: 'agent_1', name: 'Helper' }),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        tools,
      )?.(
        { toolName: CREATE_SCHEDULE, toolInput: { in_minutes: 5, needs } } as never,
        new AbortController().signal,
      );
    expect(review('choose')).toMatchObject({
      decision: 'ask',
      reason: scheduleReason('Helper', undefined, { agentId: 'agent_1' }),
      updatedInput: { in_minutes: 5, needs: { ...needs, tools: ['execute_code'] } },
    });
    expect(review('all')).toMatchObject({
      reason: scheduleReason('Helper', undefined, { allTools: true }),
    });
    /** Slack, Discord and the API. */
    expect(review()).toEqual({
      decision: 'ask',
      allowedDecisions: ['approve', 'reject', 'respond'],
      reason: scheduleReason('Helper'),
    });
  });

  it('says nothing about other tools', () => {
    expect(ask(CANCEL_SCHEDULE, 'agent_1')).toEqual({});
  });
});
