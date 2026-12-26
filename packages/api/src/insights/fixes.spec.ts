import { UNKNOWN_TOOL, insightsFixesSchema } from 'librechat-data-provider';
import type { UsageMethods } from '@librechat/data-schemas';
import { findFixes } from './fixes';

type Calls = Awaited<ReturnType<UsageMethods['getUsageCalls']>>;
type Group = Calls['calls'][number];
type Miss = [field: Group['misses'][number]['field'], count: number, ...days: number[]];

const rules = insightsFixesSchema.parse({});
const day = (date: number) => new Date(Date.UTC(2026, 0, date));
const agents = new Map([
  ['agent_a', 'Support helper'],
  ['agent_b', 'Release notes'],
  ['agent_c', 'Sales analyst'],
]);
const servers = ['Tracker', 'Data warehouse'];

function group(
  tool: string,
  agentId: string,
  uses: number,
  misses: Miss[] = [],
  rest: Partial<Group> = {},
): Group {
  return {
    tool,
    agentId,
    uses,
    rated: 0,
    first: day(1),
    misses: misses.map(([field, count, ...days]) => ({ field, count, days: days.map(day) })),
    ...rest,
  };
}

const find = (calls: Group[], own: Partial<typeof rules> = {}) =>
  findFixes({ calls, agents, servers }, { ...rules, ...own });

it('puts misses of several tools of one server in one line', () => {
  const fixes = find([
    group('search_mcp_Tracker', 'agent_a', 100, [['auth', 20, 4, 5]]),
    group('search_mcp_Tracker', 'agent_b', 40, [['auth', 6, 5]]),
    group('comments_mcp_Tracker', 'agent_a', 10, [['auth', 2, 6]]),
    group('create_mcp_Tracker', 'agent_a', 5),
  ]);
  expect(fixes).toEqual([
    {
      reason: 'auth',
      server: 'Tracker',
      count: 28,
      calls: 155,
      tools: 2,
      agents: 2,
      every: true,
      since: '2026-01-04',
    },
  ]);
});

it('names the tool, and its server by the configured name, when only one tool misses', () => {
  const [fix] = find([
    group('export_mcp_Data_warehouse', 'agent_a', 40, [['timeout', 10, 1, 2]]),
    group('export_mcp_Data_warehouse', 'agent_b', 30, [['timeout', 8, 3]]),
    group('export_mcp_Data_warehouse', '', 5),
    group('query_mcp_Data_warehouse', 'agent_c', 30),
  ]);
  expect(fix).toEqual({
    reason: 'timeout',
    server: 'Data warehouse',
    tool: 'export',
    count: 18,
    calls: 75,
    tools: 1,
    agents: 2,
    every: true,
  });
});

it('names the agent when nearly all misses are its own and others use the tool more', () => {
  const calls = [
    group('web_search', 'agent_a', 100, [['input', 1, 2]]),
    group('web_search', 'agent_b', 20, [['input', 9, 2, 3]]),
  ];
  const agent = { id: 'agent_b', name: 'Release notes' };
  expect(find(calls)).toEqual([
    expect.objectContaining({ tool: 'web_search', agent, count: 9, calls: 20, agents: 1 }),
  ]);
  // An agent that makes most of the calls also makes most of the misses. That says nothing.
  calls[0].uses = 15;
  expect(find(calls)).toEqual([expect.objectContaining({ count: 10, calls: 35, agents: 2 })]);
  expect(find(calls)[0]).not.toHaveProperty('agent');
});

it('counts the calls of a deleted agent, but neither names nor counts the agent', () => {
  const fixes = find([
    group('web_search', 'agent_a', 100, [['rate', 1, 2]]),
    group('web_search', 'agent_gone', 20, [['rate', 9, 2, 3]]),
    group(UNKNOWN_TOOL, 'agent_gone', 30, [['unstarted', 30, 2, 3]]),
  ]);
  expect(fixes).toEqual([
    expect.objectContaining({ tool: 'web_search', count: 10, agents: 1, every: false }),
  ]);
  expect(JSON.stringify(fixes)).not.toContain('agent_gone');
});

it('keeps a line for a server that is gone, by the name the tool has', () => {
  const [fix] = find([group('read_mcp_Old', 'agent_a', 10, [['network', 9, 1, 2]])]);
  expect(fix).toMatchObject({ server: 'Old', tool: 'read' });
});

it('gives each agent its own line for tools that do not exist', () => {
  const fixes = find([
    group(UNKNOWN_TOOL, 'agent_a', 6, [['unstarted', 6, 1, 2]]),
    group(UNKNOWN_TOOL, 'agent_b', 9, [['unstarted', 9, 1, 2]]),
    group(UNKNOWN_TOOL, '', 50, [['unstarted', 50, 1, 2]]),
    group('web_search', 'agent_a', 50, [['unstarted', 50, 1, 2]]),
  ]);
  expect(fixes.map(({ reason, agent, count }) => [reason, agent?.name, count])).toEqual([
    ['unknown_tool', 'Release notes', 9],
    ['unknown_tool', 'Support helper', 6],
  ]);
});

it('needs enough calls on enough days', () => {
  expect(find([group('web_search', 'agent_a', 90, [['rate', 4, 1, 2]])])).toEqual([]);
  expect(find([group('web_search', 'agent_a', 90, [['rate', 30, 1]])])).toEqual([]);
  // The days of two agents add up, but one day counts once.
  const calls = (other: number) => [
    group('web_search', 'agent_a', 90, [['rate', 3, 1]]),
    group('web_search', 'agent_b', 90, [['rate', 2, other]]),
  ];
  expect(find(calls(1))).toEqual([]);
  expect(find(calls(2))).toHaveLength(1);
  const own = { minCalls: 30, minDays: 1 };
  expect(find([group('web_search', 'agent_a', 90, [['rate', 30, 1]])], own)).toHaveLength(1);
});

it('adds up both doubts about the topic, as a share of the rated calls', () => {
  const calls = (rated: number) => [
    group(
      'web_search',
      'agent_a',
      9000,
      [
        ['nothing_relevant', 4, 1],
        ['wrong_target', 2, 2],
      ],
      { rated },
    ),
  ];
  expect(find(calls(300))).toEqual([
    expect.objectContaining({ reason: 'off_topic', count: 6, calls: 300 }),
  ]);
  expect(find(calls(301))).toEqual([]);
  expect(find(calls(301), { minDoubtShare: 0 })).toHaveLength(1);
});

it('leaves out what is often normal, and shows the five largest', () => {
  expect(find([group('bash_tool', 'agent_a', 90, [['other', 80, 1, 2, 3]])])).toEqual([]);
  const fixes = find([
    group('bash_tool', 'agent_a', 500, [
      ['busy', 10, 1, 2],
      ['space', 11, 1, 2],
      ['denied', 12, 1, 2],
      ['network', 13, 1, 2],
      ['timeout', 14, 1, 2],
      ['auth', 15, 1, 2],
    ]),
  ]);
  expect(fixes.map(({ count }) => count)).toEqual([15, 14, 13, 12, 11]);
});
