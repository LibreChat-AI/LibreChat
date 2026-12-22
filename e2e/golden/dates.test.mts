import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Turn } from './provider.mts';
import { Case, setup } from './harness.mts';
import { ask, Remote } from './remote.mts';
import { at, text } from './json.mts';

/**
 * With a stable context, the time in an agent's instructions is the start of the conversation, so
 * the provider can reuse what it has cached. The turns here are more than a second apart, which
 * the time would show.
 */
const harness = setup({ replicated: true, stable: true });
const remote = new Remote(harness);
const timeout = 120_000;
const later = () => new Promise((resolve) => setTimeout(resolve, 1_500));

function start(...turns: Turn[]): Promise<string> {
  harness.provider.clear();
  const run = new Case(harness);
  run.script('main', ...turns);
  return run.agent('main', {
    instructions: 'It is {{current_datetime}}.',
    tools: ['guarded_mcp_plain'],
  });
}

/** The instructions of each request the provider got. */
function instructions(): string[] {
  return harness.provider.attempts.map(({ messages }) => {
    const [first] = messages;
    assert.equal(at(first, 'role'), 'system');
    return JSON.stringify(at(first, 'content'));
  });
}

function same(requests: number): void {
  const sent = instructions();
  assert.equal(sent.length, requests);
  assert.match(sent[0], /It is \d{4}-\d\d-\d\d/);
  assert.deepEqual(new Set(sent).size, 1, sent.join('\n'));
}

test('a continued response has the instructions of the first', { timeout }, async () => {
  const agent = await start({ text: ['One'] }, { text: ['Two'] }, { text: ['Three'] });
  let previous = {};
  for (const question of ['First?', 'Second?', 'Third?']) {
    const body = ask('responses', agent, question, { store: true, ...previous });
    const reply = await remote.post('responses', body);
    assert.equal(reply.status, 200);
    previous = { previous_response_id: text(reply.body, 'id') };
    await later();
  }
  same(3);
});

test('so has one after a background response that waited', { timeout }, async () => {
  const agent = await start(
    { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
    { text: ['Done'] },
    { text: ['Two'] },
  );
  const accepted = await remote.post(
    'responses',
    ask('responses', agent, 'Use the tool', { background: true }),
  );
  const id = text(accepted.body, 'id');
  const paused = await remote.poll(id, (body) => at(body, 'required_action') != null);
  await later();
  await harness.client.expect(`/api/agents/responses/${id}/review`, {
    token: harness.owner.token,
    body: {
      actionId: text(paused.body, 'required_action', 'action_id'),
      decisions: [{ tool_call_id: 'call_golden_101_1', decision: 'approve' }],
    },
  });
  const done = await remote.poll(id);
  assert.equal(at(done.body, 'status'), 'completed');
  await later();
  const next = ask('responses', agent, 'And now?', { store: true, previous_response_id: id });
  assert.equal((await remote.post('responses', next)).status, 200);
  same(3);
});
