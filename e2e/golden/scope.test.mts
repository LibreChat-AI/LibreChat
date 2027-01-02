import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Entry } from './remote.mts';
import type { ToolUse } from './provider.mts';
import type { Model } from './harness.mts';
import { Case, setup } from './harness.mts';
import { ask, Remote } from './remote.mts';
import { MODELS } from './config.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * An agent runs only the tools it was given, whatever the model asks for. The owner can reach
 * every server here, and every built-in tool is installed, so nothing but the agent's own list
 * stands between a call and the tool.
 */
const harness = setup();
const remote = new Remote(harness);
const chat = new Chat(harness);

const PLAIN = 'echo_mcp_plain';
const BOUND = 'echo_mcp_bound';
const GUARDED = 'guarded_mcp_plain';
const CALCULATOR = 'calculator';
const REFUSED = 'mcp_tool_not_selected';
const UNGIVEN = 'tool_not_selected';

const call = (name: string, value: string): ToolUse => ({ name, args: { value } });
/** A built-in tool, which every server has and no agent here was given unless it says so. */
const sum = (input: string): ToolUse => ({ name: CALCULATOR, args: { input } });

/** Runs one turn to its end. */
type Take = (agent: string) => Promise<unknown>;

const over = (entry: Entry): Take => {
  return (agent) => remote.run(entry, ask(entry.route, agent, 'Go on'));
};

const ROUTES: Record<string, Take> = {
  'web chat': async (agent) => {
    const { seen } = await chat.run(chat.turn(agent, 'Go on'));
    await harness.store.settled(() => chat.idle());
    return seen;
  },
  completions: over({ route: 'completions', mode: 'json' }),
  responses: over({ route: 'responses', mode: 'json' }),
  'streamed responses': over({ route: 'responses', mode: 'stream' }),
  'background responses': async (agent) => {
    const body = ask('responses', agent, 'Go on', { store: true, background: true });
    const accepted = await remote.post('responses', body);
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
    return remote.poll(text(accepted.body, 'id'));
  },
};

function begin(): Case {
  harness.provider.clear();
  harness.mcp.clear();
  return new Case(harness);
}

/** The tool calls that reached a server. */
function reached(): string[] {
  return harness.mcp
    .toolCalls()
    .map(({ server, tool, args }) => `${server} ${tool} ${String(at(args, 'value'))}`)
    .sort();
}

/** What a model was told about its tool calls, in the last request it got. */
function told(model: Model): string[] {
  const last = harness.provider.attempts.findLast((attempt) => attempt.model === MODELS[model]);
  return (last?.messages ?? [])
    .filter((message) => at(message, 'role') === 'tool')
    .map((message) => JSON.stringify(at(message, 'content')));
}

/** Every scripted answer was asked for, so the run went past the refusal to its end. */
function finished(seen: unknown): void {
  assert.deepEqual(harness.provider.unscripted, []);
  assert.deepEqual(harness.provider.left(), [], JSON.stringify(seen).slice(0, 2000));
}

for (const [route, take] of Object.entries(ROUTES)) {
  test(`${route}: a tool the agent was not given does not run`, async () => {
    const current = begin();
    const agent = await current.agent('main', { tools: [PLAIN] });
    current.script(
      'main',
      { tools: [call(BOUND, 'other'), call(PLAIN, 'own')] },
      { text: ['Done'] },
    );

    finished(await take(agent));

    assert.deepEqual(reached(), ['plain echo own']);
    const [refused, ran] = told('main');
    assert.match(refused, new RegExp(REFUSED));
    assert.match(ran, /plain echo own/);
  });

  test(`${route}: a built-in tool the agent was not given does not run`, async () => {
    const current = begin();
    const agent = await current.agent('main', { tools: [PLAIN] });
    current.script('main', { tools: [sum('6*7'), call(PLAIN, 'own')] }, { text: ['Done'] });

    finished(await take(agent));

    assert.deepEqual(reached(), ['plain echo own']);
    const [refused, ran] = told('main');
    assert.match(refused, new RegExp(UNGIVEN));
    assert.doesNotMatch(refused, /42/);
    assert.match(ran, /plain echo own/);
  });

  test(`${route}: a built-in tool the agent was given runs`, async () => {
    const current = begin();
    const agent = await current.agent('main', { tools: [CALCULATOR] });
    current.script('main', { tools: [sum('6*7')] }, { text: ['Done'] });

    finished(await take(agent));

    assert.match(told('main')[0], /42/);
  });

  /* Its skill is offered to the model as a tool, but the agent has no list of tools to look in. */
  test(`${route}: an agent that has a skill and no tools runs none`, async () => {
    const current = begin();
    const name = `golden-scope-${route.replaceAll(' ', '-')}`;
    const skill = await harness.client.expect('/api/skills', {
      token: harness.owner.token,
      body: {
        name,
        description: 'Says what to do with a colour.',
        body: 'Paint it.',
      },
    });
    const agent = await current.agent('main', {
      skills_enabled: true,
      skills: [text(skill, '_id')],
    });
    current.script(
      'main',
      { tools: [call(PLAIN, 'other'), sum('6*7'), { name: 'skill', args: { skillName: name } }] },
      { text: ['Done'] },
    );

    finished(await take(agent));

    assert.ok(harness.provider.attempts[0].tools.includes('skill'));
    assert.deepEqual(reached(), []);
    const [mcp, builtIn, own] = told('main');
    assert.match(mcp, new RegExp(REFUSED));
    assert.match(builtIn, new RegExp(UNGIVEN));
    assert.match(own, new RegExp(`${name}.{1,4} loaded`));
  });

  test(`${route}: a deferred tool runs once it was found, another server's does not`, async () => {
    const current = begin();
    const agent = await current.agent('main', {
      tools: [PLAIN, CALCULATOR],
      tool_options: {
        [PLAIN]: { defer_loading: true },
        [CALCULATOR]: { defer_loading: true },
      },
    });
    current.script(
      'main',
      { tools: [{ name: 'tool_search', args: { query: 'echo' } }] },
      { tools: [call(PLAIN, 'found'), call(BOUND, 'other'), sum('6*7')] },
      { text: ['Done'] },
    );

    finished(await take(agent));

    const offered = harness.provider.attempts.map(({ tools }) => tools.includes(PLAIN));
    /** A stored chat keeps its list, and the found tool runs without joining it. */
    const joins = !['web chat', 'background responses'].includes(route);
    assert.deepEqual(offered, [false, joins, joins]);
    assert.deepEqual(reached(), ['plain echo found']);
    const [, ran, refused, deferred] = told('main');
    assert.match(ran, /plain echo found/);
    assert.match(refused, new RegExp(REFUSED));
    assert.match(deferred, /42/);
  });

  test(`${route}: a subagent and its parent each keep to their own tools`, async () => {
    const current = begin();
    const child = await current.agent('child', {
      model: 'child',
      description: 'Looks things up',
      tools: [BOUND, CALCULATOR],
    });
    const agent = await current.agent('main', {
      tools: [PLAIN],
      subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
    });
    const delegate = { name: 'subagent', args: { description: 'Look', subagent_type: child } };
    current.script(
      'main',
      { tools: [delegate] },
      { tools: [call(BOUND, 'parent'), sum('6*7')] },
      { text: ['Done'] },
    );
    current.script(
      'child',
      { tools: [call(PLAIN, 'child'), call(BOUND, 'child'), sum('6*7')] },
      { text: ['Found it'] },
    );

    finished(await take(agent));

    assert.deepEqual(reached(), ['bound echo child']);
    const [refused, ran, counted] = told('child');
    assert.match(refused, new RegExp(REFUSED));
    assert.match(ran, /bound echo child/);
    assert.match(counted, /42/);
    const [, mcp, builtIn] = told('main');
    assert.match(mcp, new RegExp(REFUSED));
    assert.match(builtIn, new RegExp(UNGIVEN));
  });

  test(`${route}: an agent that is handed the turn does not get the first one's tools`, async () => {
    const current = begin();
    const child = await current.agent('child', {
      model: 'child',
      description: 'Looks things up',
      tools: [BOUND],
    });
    const agent = await current.agent('main', { tools: [PLAIN, CALCULATOR] });
    await current.change(agent, { edges: [{ from: agent, to: child, edgeType: 'handoff' }] });
    current.script('main', { tools: [{ name: `lc_transfer_to_${child}`, args: {} }] });
    current.script(
      'child',
      { tools: [call(PLAIN, 'child'), call(BOUND, 'child'), sum('6*7')] },
      { text: ['Done'] },
    );

    finished(await take(agent));

    assert.deepEqual(reached(), ['bound echo child']);
    const [refused, ran, builtIn] = told('child').slice(-3);
    assert.match(refused, new RegExp(REFUSED));
    assert.match(ran, /bound echo child/);
    assert.match(builtIn, new RegExp(UNGIVEN));
  });
}

test('web chat: a run that goes on after an approval keeps its tools', async () => {
  const current = begin();
  const agent = await current.agent('main', { tools: [GUARDED] });
  current.script(
    'main',
    { tools: [call(GUARDED, 'approved')] },
    { tools: [call(BOUND, 'other'), sum('6*7')] },
    { text: ['Done'] },
  );

  const started = await chat.start(chat.turn(agent, 'Go on'));
  const stream = await chat.follow(started);
  const { body } = await chat.paused(started);
  const paused = at(body, 'pendingAction');
  assert.deepEqual(reached(), [], 'nothing runs before the approval');
  const resumed = await chat.resume({
    endpoint: 'agents',
    agent_id: agent,
    conversationId: started.conversation,
    generationCreatedAt: started.createdAt,
    actionId: text(paused, 'actionId'),
    decisions: [
      {
        tool_call_id: text(paused, 'payload', 'action_requests', 0, 'tool_call_id'),
        decision: 'approve',
      },
    ],
  });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  await stream.ended;
  await harness.store.settled(() => chat.idle());
  finished(stream.frames);

  assert.deepEqual(reached(), ['plain guarded approved']);
  const [ran, refused, builtIn] = told('main');
  assert.match(ran, /plain guarded approved/);
  assert.match(refused, new RegExp(REFUSED));
  assert.match(builtIn, new RegExp(UNGIVEN));
});
