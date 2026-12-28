import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Json } from './json.mts';
import { ask, Remote } from './remote.mts';
import { Case, setup } from './harness.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * A stored answer says how full the context was, and what the answer used and cost: the chat shows
 * both. They are the same whichever way the answer was asked for.
 */
const harness = setup({ replicated: true, redis: true, priced: true });
const chat = new Chat(harness);
const remote = new Remote(harness);
const timeout = 120_000;

async function start(tool: string): Promise<string> {
  harness.provider.clear();
  const run = new Case(harness);
  run.script(
    'main',
    { text: ['Let me look'], tools: [{ name: tool, args: { value: 'one' } }] },
    { text: ['Found it'] },
  );
  return run.agent('main', { tools: [tool] });
}

/** The parts of the context that a stored answer of this agent counts. */
async function check(agent: string): Promise<string[]> {
  await harness.store.settled(() => chat.idle());
  const answer = await harness.store.db
    .collection('messages')
    .findOne({ model: agent, isCreatedByUser: false });
  const usage = at(answer, 'metadata', 'usage');
  const context = at(answer, 'metadata', 'contextUsage');
  assert.ok(usage && context, JSON.stringify(at(answer, 'metadata')));

  const calls = harness.provider.attempts.map((attempt) => attempt.usage);
  assert.equal(calls.length, 2);
  const sum = (key: 'input' | 'output') =>
    calls.reduce((total, used) => total + (used?.[key] ?? 0), 0);
  assert.equal(at(usage, 'input'), sum('input'));
  assert.equal(at(usage, 'output'), sum('output'));
  assert.ok(Number(at(usage, 'cost')) > 0, JSON.stringify(usage));
  assert.equal(at(context, 'completedOutputTokens'), calls[1]?.output);
  /* A key without a value is stored as null, or not at all when the answer waited in a queue. */
  const parts = Object.entries(at(context, 'breakdown') as Json);
  return parts.flatMap(([key, value]) => (value == null ? [] : [key])).sort();
}

async function asked(agent: string): Promise<string[]> {
  await chat.run(chat.turn(agent, 'Look it up'));
  return check(agent);
}

for (const way of ['stream', 'json'] as const) {
  test(`chat completions, ${way}: a stored answer says what it used`, { timeout }, async () => {
    const expected = await asked(await start('echo_mcp_plain'));
    const agent = await start('echo_mcp_plain');
    await remote.run(
      { route: 'completions', mode: way },
      ask('completions', agent, 'Look it up', { store: true }),
    );
    assert.deepEqual(await check(agent), expected);
  });
}

for (const way of ['stream', 'json', 'background'] as const) {
  test(`${way}: a stored answer says what it used`, { timeout }, async () => {
    const expected = await asked(await start('echo_mcp_plain'));
    const agent = await start('echo_mcp_plain');
    const body = ask('responses', agent, 'Look it up', {
      store: true,
      ...(way === 'stream' && { stream: true }),
      ...(way === 'background' && { background: true }),
    });
    if (way === 'stream') {
      const token = harness.owner.key;
      await (
        await harness.client.stream('/api/agents/v1/responses', { token, body })
      ).ended;
    } else {
      const reply = await remote.post('responses', body);
      if (way === 'background') await remote.poll(text(reply.body, 'id'));
    }
    assert.deepEqual(await check(agent), expected);
  });
}

test('an answer that paused says what both of its parts used', { timeout }, async () => {
  const agent = await start('guarded_mcp_plain');
  const body = ask('responses', agent, 'Look it up', { store: true, background: true });
  const id = text((await remote.post('responses', body)).body, 'id');
  const paused = await remote.poll(id, (read) => at(read, 'required_action') != null);
  const path = `/api/agents/responses/${id}/review`;
  const { token } = harness.owner;
  const review = await harness.client.expect(path, { token });
  const actionId = text(paused.body, 'required_action', 'action_id');
  const call = /"tool_call_id":"([^"]+)"/.exec(JSON.stringify(review))?.[1];
  const decisions = [{ tool_call_id: call, decision: 'approve' }];
  await harness.client.expect(path, { token, body: { actionId, decisions } });
  await remote.poll(id);
  await check(agent);
});

test('a failed answer says what it used until then', { timeout }, async () => {
  const agent = await start('echo_mcp_plain');
  harness.provider.clear();
  new Case(harness).script(
    'main',
    { text: ['Let me look'], tools: [{ name: 'echo_mcp_plain', args: { value: 'one' } }] },
    { refuse: { status: 400, message: 'golden refusal' } },
  );
  await remote.post('responses', ask('responses', agent, 'Look it up', { store: true }));
  await harness.store.settled(() => chat.idle());
  const answer = await harness.store.db
    .collection('messages')
    .findOne({ model: agent, isCreatedByUser: false });
  const used = harness.provider.attempts[0]?.usage;
  assert.equal(at(answer, 'metadata', 'usage', 'output'), used?.output);
  assert.ok(Number(at(answer, 'metadata', 'usage', 'cost')) > 0);
});
