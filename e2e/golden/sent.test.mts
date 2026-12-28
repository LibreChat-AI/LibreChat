import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Turn } from './provider.mts';
import { Case, setup } from './harness.mts';
import { Chat } from './chat.mts';
import { ask, Remote } from './remote.mts';
import { at, text } from './json.mts';

/**
 * With `promptMessageTimestamps` the model is told when each message of the person was sent. The
 * turns here are more than a second apart, and a message keeps its time in every later turn, or
 * the provider could not reuse what it has cached.
 */
const harness = setup({ replicated: true, timed: true });
const remote = new Remote(harness);
const chat = new Chat(harness);
const timeout = 120_000;
const later = () => new Promise((resolve) => setTimeout(resolve, 1_500));

function start(...turns: Turn[]): Promise<string> {
  harness.provider.clear();
  const run = new Case(harness);
  run.script('main', ...turns);
  return run.agent('main', { tools: ['guarded_mcp_plain'] });
}

/** The messages of the person in each request the provider got. */
const asked = (): string[][] =>
  harness.provider.attempts.map(({ messages }) =>
    messages
      .filter((message) => at(message, 'role') === 'user')
      .map((message) => JSON.stringify(at(message, 'content'))),
  );

/** Each message says when it was sent, at a time of its own that later turns repeat. */
function told(last: string[], questions: string[]): void {
  assert.equal(last.length, questions.length);
  const times = last.map((content, i) => {
    assert.ok(content.includes(questions[i]), content);
    return content.match(/Message sent: ([\d-]+ [\d:]+)/)?.[1];
  });
  assert.ok(times.every(Boolean), last.join('\n'));
  assert.equal(new Set(times).size, questions.length, times.join('\n'));
}

test('a stored response knows when each message was sent', { timeout }, async () => {
  const agent = await start({ text: ['One'] }, { text: ['Two'] }, { text: ['Three'] });
  const questions = ['First?', 'Second?', 'Third?'];
  let previous = {};
  for (const question of questions) {
    const body = ask('responses', agent, question, { store: true, ...previous });
    const reply = await remote.post('responses', body);
    assert.equal(reply.status, 200);
    previous = { previous_response_id: text(reply.body, 'id') };
    await later();
  }
  const [first, second, third] = asked();
  told(third, questions);
  assert.deepEqual(second, third.slice(0, 2));
  assert.deepEqual(first, third.slice(0, 1));
});

test('so does one after a background response that waited', { timeout }, async () => {
  const agent = await start(
    { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
    { text: ['Done'] },
    { text: ['Two'] },
  );
  const question = ask('responses', agent, 'Use the tool', { background: true });
  const id = text((await remote.post('responses', question)).body, 'id');
  const paused = await remote.poll(id, (body) => at(body, 'required_action') != null);
  await later();
  await harness.client.expect(`/api/agents/responses/${id}/review`, {
    token: harness.owner.token,
    body: {
      actionId: text(paused.body, 'required_action', 'action_id'),
      decisions: [{ tool_call_id: 'call_golden_101_1', decision: 'approve' }],
    },
  });
  assert.equal(at((await remote.poll(id)).body, 'status'), 'completed');
  await later();
  const next = ask('responses', agent, 'And now?', { store: true, previous_response_id: id });
  assert.equal((await remote.post('responses', next)).status, 200);
  const [before, after, last] = asked();
  told(last, ['Use the tool', 'And now?']);
  assert.deepEqual(before, last.slice(0, 1));
  assert.deepEqual(after, before);
});

test('both say it the way web chat does', { timeout }, async () => {
  const plain = (messages: string[]) =>
    messages.map((content) => content.replace(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g, 'then'));
  const agent = await start({ text: ['One'] }, { text: ['One'] });
  const stream = await chat.follow(await chat.start(chat.turn(agent, 'First?')));
  await stream.ended;
  const body = ask('responses', agent, 'First?', { store: true });
  assert.equal((await remote.post('responses', body)).status, 200);
  const [web, api] = asked().map(plain);
  assert.match(web[0], /Message sent: then/);
  assert.deepEqual(api, web);
});

test('one that is not stored is asked as before', { timeout }, async () => {
  const agent = await start({ text: ['One'] });
  const reply = await remote.post('responses', ask('responses', agent, 'First?', { store: false }));
  assert.equal(reply.status, 200);
  assert.deepEqual(asked(), [['"First?"']]);
});
