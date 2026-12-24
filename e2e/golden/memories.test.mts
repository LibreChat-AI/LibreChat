import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Json } from './json.mts';
import { ask, over, Remote, ROUTES } from './remote.mts';
import { Case, setup } from './harness.mts';
import { A2A, message } from './a2a.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/** Which runs tell the model what is known about the person, for each way to start one. */
const harness = setup({ replicated: true, filtered: true });
const remote = new Remote(harness);
const chat = new Chat(harness);
const a2a = new A2A(harness);

/** Saves what is known, once: the server only runs when the first case does. */
let saved: Promise<unknown> | undefined;
const save = () =>
  (saved ??= harness.client.expect('/api/memories', {
    token: harness.owner.token,
    body: { key: 'colour', value: 'They like green paint' },
  }));

const guarded = { name: 'guarded_mcp_plain', args: { value: 'one' } };
const decisions = [{ tool_call_id: 'call_golden_101_1', decision: 'approve' }];

/** A background response that is read until it ends, and that is approved when it asks. */
async function background(agent: string, extra: Json = {}): Promise<void> {
  const body = ask('responses', agent, 'Hi', { background: true, ...extra });
  const id = text((await remote.post('responses', body)).body, 'id');
  const read = await remote.poll(id, (seen) => at(seen, 'required_action') != null || over(seen));
  if (at(read.body, 'required_action') == null) {
    assert.equal(at(read.body, 'status'), 'completed');
    return;
  }
  await harness.client.expect(`/api/agents/responses/${id}/review`, {
    token: harness.owner.token,
    body: { actionId: at(read.body, 'required_action', 'action_id'), decisions },
  });
  assert.equal(at((await remote.poll(id)).body, 'status'), 'completed');
}

const answered = async (reply: Promise<{ status: number }>) =>
  assert.equal((await reply).status, 200);

const keyed: Record<string, (agent: string) => Promise<unknown>> = {
  ...Object.fromEntries(
    ROUTES.map((route) => [
      route,
      (agent: string) => answered(remote.post(route, ask(route, agent, 'Hi'))),
    ]),
  ),
  background,
  A2A: (agent) => a2a.call(agent, 'SendMessage', message(`to-${agent}`, 'Hi')),
};
const web = async (agent: string) => {
  await chat.run(chat.turn(agent, 'Hi'));
  await chat.idle();
};

/** Whether each request to the model named what is known. */
async function told(options: Json, start: (agent: string) => Promise<unknown>, calls = 1) {
  await save();
  harness.provider.clear();
  const run = new Case(harness);
  const agent = await run.agent('main', options);
  if (calls === 2) run.script('main', { tools: [guarded] }, { text: ['Done'] });
  else run.script('main', { text: ['Done'] });
  await start(agent);
  assert.deepEqual(harness.provider.unscripted, []);
  assert.deepEqual(harness.provider.left(), []);
  assert.equal(harness.provider.attempts.length, calls);
  return harness.provider.attempts.map(({ messages }) =>
    JSON.stringify(messages).includes('green paint'),
  );
}

const choices: [string, Json, { web: boolean; key: boolean }][] = [
  ['nothing', {}, { web: true, key: false }],
  ['read', { memory_access: 'read' }, { web: true, key: true }],
  ['the memory tool', { tools: ['memory'] }, { web: true, key: true }],
  ['none', { memory_access: 'none' }, { web: false, key: false }],
  [
    'none, with the memory tool',
    { memory_access: 'none', tools: ['memory'] },
    { web: false, key: false },
  ],
];
for (const [name, options, expected] of choices) {
  test(`an agent set to ${name}`, { timeout: 120_000 }, async () => {
    assert.deepEqual(await told(options, web), [expected.web], 'web chat');
    for (const [entry, start] of Object.entries(keyed)) {
      assert.deepEqual(await told(options, start), [expected.key], entry);
    }
  });
}

test('a caller can keep memories out, and nothing else', { timeout: 120_000 }, async () => {
  const options = { memory_access: 'read' };
  const without = { memory: 'none' };
  for (const route of ROUTES) {
    const start = (agent: string) => answered(remote.post(route, ask(route, agent, 'Hi', without)));
    assert.deepEqual(await told(options, start), [false], route);
    const agent = await new Case(harness).agent('main');
    const refused = await remote.post(route, ask(route, agent, 'Hi', { memory: 'read' }));
    assert.equal(refused.status, 400);
    assert.match(JSON.stringify(refused.body), /memory must be none/);
  }
});

/* A run that waited for an approval is built anew from what was stored of it. */
test('an approval changes nothing', { timeout: 120_000 }, async () => {
  const options = { memory_access: 'read', tools: ['guarded_mcp_plain'] };
  assert.deepEqual(await told(options, background, 2), [true, true]);
  const without = (agent: string) => background(agent, { memory: 'none' });
  assert.deepEqual(await told(options, without, 2), [false, false]);
  const unset = { tools: ['guarded_mcp_plain'] };
  assert.deepEqual(await told(unset, background, 2), [false, false]);
});
