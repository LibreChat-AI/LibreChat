import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ToolUse } from './provider.mts';
import type { Model } from './harness.mts';
import type { Started } from './chat.mts';
import { addStock, createWays } from './actions.mts';
import { Case, setup } from './harness.mts';
import { MODELS } from './config.mts';
import { Remote } from './remote.mts';
import { at, text } from './json.mts';
import { DAILY } from './daily.mts';
import { Chat } from './chat.mts';

/**
 * Action functions are held to the agent's tool list. An action can have many functions, and an
 * agent runs those in its list, whichever spelling of the name the list was saved with. In a run
 * under a grant these are the ones that its owner allowed.
 */
const harness = setup({ stored: true, redis: true, granted: true });
const chat = new Chat(harness);
const ways = createWays(harness, chat, new Remote(harness));
const { client, provider } = harness;

const AUTHOR_KEY = 'Bearer author-key';
const AUTHOR = {
  api_key: 'author-key',
  auth: { type: 'service_http', authorization_type: 'bearer' },
};
/** The configuration has a person approve this one. */
const GUARDED = 'guardedStock';
const RAN = /left/;
const REFUSED = /tool_not_selected/;

const own = () => ({ token: harness.owner.token });
const use = (name: string): ToolUse => ({ name, args: { item: 'tea' } });

function begin(): Case {
  provider.clear();
  return new Case(harness);
}

async function keep(agent: string, tools: string[]): Promise<void> {
  await client.expect(`/api/agents/${agent}`, { ...own(), method: 'PATCH', body: { tools } });
}

/**
 * Gives an agent an action with two functions, and keeps only the first `count` in its list. It
 * has another tool too: the calls of an agent without any are answered before they get this far.
 */
async function addListed(agent: string, count: number): Promise<string[]> {
  const { tools } = await addStock(harness, agent, AUTHOR, { names: ['readStock', 'readOther'] });
  await keep(agent, ['calculator', ...tools.slice(0, count)]);
  return tools;
}

/** What a model was told about its tool calls, in the last request it got. */
function told(model: Model): string[] {
  const last = provider.attempts.findLast((attempt) => attempt.model === MODELS[model]);
  return (last?.messages ?? [])
    .filter((message) => at(message, 'role') === 'tool')
    .map((message) => JSON.stringify(at(message, 'content')));
}

/** Every scripted answer was asked for, and the action was called this many times. */
function finished(calls: number): void {
  assert.deepEqual(provider.unscripted, []);
  assert.deepEqual(provider.left(), []);
  assert.equal(provider.bearers.filter((bearer) => bearer === AUTHOR_KEY).length, calls);
}

/** Answers what a run waits for with a yes, and follows the run to its end. */
async function approve(agent: string, started: Started, change?: () => Promise<void>) {
  const stream = await chat.follow(started);
  const pending = at((await chat.paused(started)).body, 'pendingAction');
  await change?.();
  const { status, body } = await chat.resume({
    endpoint: 'agents',
    agent_id: agent,
    conversationId: started.conversation,
    generationCreatedAt: started.createdAt,
    actionId: text(pending, 'actionId'),
    decisions: [
      {
        tool_call_id: text(pending, 'payload', 'action_requests', 0, 'tool_call_id'),
        decision: 'approve',
      },
    ],
  });
  assert.equal(status, 200, JSON.stringify(body));
  await stream.ended;
  await harness.store.settled(() => chat.idle());
}

for (const [way, start] of Object.entries(ways)) {
  test(`${way}: an action function runs when it is in the agent's list`, async () => {
    for (const count of [1, 0]) {
      const run = begin();
      const agent = await run.agent('main');
      const tools = await addListed(agent, count);
      run.script('main', { tools: tools.map(use) }, { text: ['Done'] });

      await start(agent);

      finished(count);
      const answers = told('main');
      assert.equal(answers.length, tools.length);
      for (const [index, answer] of answers.entries())
        assert.match(answer, index < count ? RAN : REFUSED);
    }
  });
}

test('an action function that is listed with separators in its domain runs by its offered name', async () => {
  const run = begin();
  const agent = await run.agent('main');
  const { tools } = await addStock(harness, agent, AUTHOR, { short: true });
  const offered = tools[0].replaceAll('---', '_');
  assert.notEqual(tools[0], offered);
  run.script('main', { tools: [use(offered)] }, { text: ['Done'] });

  await ways['web chat'](agent);

  finished(1);
  assert.ok(provider.attempts[0].tools.includes(offered));
  assert.match(told('main')[0], RAN);
});

test('an action function that is listed under its older name is offered by it, and runs', async () => {
  const run = begin();
  const agent = await run.agent('main');
  const { tools } = await addStock(harness, agent, AUTHOR);
  const { origin } = new URL(text(harness.server.config, 'endpoints', 'custom', 0, 'baseURL'));
  const older = `readStock_action_${Buffer.from(origin).toString('base64').slice(0, 10)}`;
  assert.notEqual(older, tools[0]);
  /* As an agent has it that was saved before the name changed: an edit does not add it. */
  await harness.store.db
    .collection('agents')
    .updateOne({ id: agent }, { $set: { tools: [older] } });
  run.script('main', { tools: [use(older)] }, { text: ['Done'] });

  await ways['web chat'](agent);

  finished(1);
  assert.ok(provider.attempts[0].tools.includes(older));
  assert.match(told('main')[0], RAN);
});

test('an action function that a rule denies does not run, by neither of its names', async () => {
  const { origin } = new URL(text(harness.server.config, 'endpoints', 'custom', 0, 'baseURL'));
  const older = `deniedStock_action_${Buffer.from(origin).toString('base64').slice(0, 10)}`;
  for (const old of [false, true]) {
    const run = begin();
    const agent = await run.agent('main');
    const { tools } = await addStock(harness, agent, AUTHOR, { names: ['deniedStock'] });
    assert.equal(tools[0], 'deniedStock_action_MTI3LjAuMC');
    if (old) {
      await harness.store.db
        .collection('agents')
        .updateOne({ id: agent }, { $set: { tools: [older] } });
    }
    run.script('main', { tools: [use(old ? older : tools[0])] }, { text: ['Done'] });

    await ways['web chat'](agent);

    finished(0);
  }
});

test('an action function that a search finds runs, and one that is not in the list does not', async () => {
  const run = begin();
  const agent = await run.agent('main');
  const [listed, other] = await addListed(agent, 1);
  await run.change(agent, { tool_options: { [listed]: { defer_loading: true } } });
  run.script(
    'main',
    { tools: [{ name: 'tool_search', args: { query: 'stock' } }] },
    { tools: [use(listed), use(other)] },
    { text: ['Done'] },
  );

  await ways['web chat'](agent);

  finished(1);
  /** The list stays as it was: the found function runs without joining it. */
  const offered = provider.attempts.map(({ tools }) => tools.includes(listed));
  assert.deepEqual(offered, [false, false, false]);
  const [, ran, refused] = told('main');
  assert.match(ran, RAN);
  assert.match(refused, REFUSED);
});

test('a subagent and its parent each keep to the action functions in their own list', async () => {
  const run = begin();
  const child = await run.agent('child', { model: 'child', description: 'Looks things up' });
  const tools = await addListed(child, 1);
  const agent = await run.agent('main', {
    subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
  });
  const delegate = { name: 'subagent', args: { description: 'Look', subagent_type: child } };
  run.script('main', { tools: [delegate] }, { tools: tools.map(use) }, { text: ['Done'] });
  run.script('child', { tools: tools.map(use) }, { text: ['Found it'] });

  await ways['web chat'](agent);

  finished(1);
  const [ran, refused] = told('child');
  assert.match(ran, RAN);
  assert.match(refused, REFUSED);
  for (const answer of told('main').slice(1)) assert.match(answer, REFUSED);
});

test('an agent that is handed the turn keeps to the action functions in its own list', async () => {
  const run = begin();
  const child = await run.agent('child', { model: 'child', description: 'Looks things up' });
  const agent = await run.agent('main');
  const [first] = await addListed(agent, 1);
  /* The same action, of which the second agent has the other function. */
  const [, second] = await addListed(child, 0);
  await keep(child, ['calculator', second]);
  await run.change(agent, { edges: [{ from: agent, to: child, edgeType: 'handoff' }] });
  run.script(
    'main',
    { tools: [use(first)] },
    { tools: [{ name: `lc_transfer_to_${child}`, args: {} }] },
  );
  run.script('child', { tools: [use(first), use(second)] }, { text: ['Done'] });

  await ways['web chat'](agent);

  finished(2);
  const [refused, reached] = told('child').slice(-2);
  assert.match(refused, REFUSED);
  assert.doesNotMatch(reached, REFUSED);
});

test('a run that goes on after an approval keeps to the action functions in the list', async () => {
  const run = begin();
  const agent = await run.agent('main');
  const names = ['readStock', GUARDED, 'readOther'];
  const { tools } = await addStock(harness, agent, AUTHOR, { names });
  const [listed, guarded, other] = tools;
  await keep(agent, [listed, guarded]);
  run.script(
    'main',
    { tools: [use(guarded)] },
    { tools: [use(listed), use(other)] },
    { text: ['Done'] },
  );

  await approve(agent, await chat.start(chat.turn(agent, 'Hi')));

  finished(2);
  const [approved, ran, refused] = told('main');
  assert.doesNotMatch(approved, REFUSED);
  assert.match(ran, RAN);
  assert.match(refused, REFUSED);
});

test('an approved call does not run once its function is off the list', async () => {
  const run = begin();
  const agent = await run.agent('main');
  const { tools } = await addStock(harness, agent, AUTHOR, { names: ['readStock', GUARDED] });
  const [listed, guarded] = tools;
  run.script('main', { tools: [use(guarded)] }, { text: ['Done'] });

  const started = await chat.start(chat.turn(agent, 'Hi'));
  await approve(agent, started, () => keep(agent, [listed]));

  finished(0);
  assert.match(told('main')[0], /is disabled in this conversation/);
});

test('a schedule runs the action functions that its owner allowed', async () => {
  const run = begin();
  const agent = await run.agent('main');
  const tools = await addListed(agent, 2);
  const [allowed, other] = tools;
  const created = await client.expect('/api/schedules', {
    ...own(),
    body: {
      name: 'Golden schedule',
      prompt: 'What is left?',
      agent_id: agent,
      cadence: DAILY,
      timezone: 'America/New_York',
      target: 'new',
      enabled: true,
      clientRequestId: 'golden-actions',
    },
  });
  const id = text(created, 'id');
  const path = `/api/schedules/${id}`;
  const view = await client.expect(`${path}/mcp-consent`, own());
  const offered = at(view, 'tools', 'offered');
  assert.ok(Array.isArray(offered) && tools.every((name) => offered.includes(name)));
  const consent = await client.expect(`${path}/mcp-consent`, {
    ...own(),
    body: {
      offerDigest: text(view, 'offer', 'digest'),
      expectedRevision: at(view, 'revision'),
      lifetimeHours: 24,
      allow: {},
      tools: [allowed],
    },
  });
  assert.equal(at(consent, 'state'), 'active');
  run.script('main', { tools: [use(allowed), use(other)] }, { text: ['Done'] });

  const due = { $set: { nextRunAt: new Date(Date.now() - 1_000) } };
  await harness.store.db.collection('schedules').updateOne({ id }, due);
  await fetch(harness.server.tick, { method: 'POST' });
  const deadline = Date.now() + 30_000;
  let last: unknown;
  while (!['success', 'error'].includes(String(at(last, 'status')))) {
    if (Date.now() > deadline) throw new Error(`Never ran: ${JSON.stringify(last)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    last = at(await client.expect(path, own()), 'lastRun');
  }

  finished(1);
  assert.deepEqual(
    provider.attempts[0].tools.filter((name) => tools.includes(name)),
    [allowed],
  );
  const [ran, refused] = told('main');
  assert.match(ran, RAN);
  /* The grant itself refuses this one, and the schedule says so. */
  assert.match(refused, /tool_policy_denied/);
  assert.match(text(last, 'error'), /tool_policy_denied/);
});
