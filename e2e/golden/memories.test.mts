import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Json } from './json.mts';
import { ask, over, Remote, ROUTES } from './remote.mts';
import { Case, setup } from './harness.mts';
import { A2A, message } from './a2a.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/** Which runs tell the model what is known about the person, for each way to start one. */
const harness = setup({ replicated: true, filtered: true, redis: true });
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

/** Asks about an event until `over`, and returns what is known of it then. */
async function delivery(id: string, over: (body: unknown) => boolean): Promise<unknown> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const { body } = await harness.client.send(`/api/agents/v1/events/${id}`, {
      token: harness.owner.key,
    });
    if (over(body)) return body;
    if (Date.now() > deadline) throw new Error(`Not delivered: ${JSON.stringify(body)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

let sent = 0;
async function send(body: Json, path = ''): Promise<string> {
  const reply = await harness.client.send(`/api/agents/v1/events${path}`, {
    token: harness.owner.key,
    headers: { 'Idempotency-Key': `memories-${++sent}` },
    body,
  });
  return text(reply.body, 'id');
}
const occurrence = { id: 'golden-event', type: 'golden.ready', occurredAt: 1, payload: {} };
const ended = (body: unknown) => at(body, 'run', 'endedAt') !== undefined;

/** An event that an agent runs for, and whose question the person answers in the web chat. */
async function event(agent: string, asks = false): Promise<void> {
  const target = { agentId: agent };
  const id = await send({ mode: 'fire', event: occurrence, input: 'Hi', target });
  if (asks) {
    const started = await delivery(id, (body) => at(body, 'result', 'conversationId') != null);
    const conversation = text(started, 'result', 'conversationId');
    const createdAt = Number(at(started, 'result', 'generationCreatedAt'));
    const { body } = await chat.paused({
      reply: { status: 200, body: {} },
      conversation,
      createdAt,
    });
    const answer = await chat.resume({
      endpoint: 'agents',
      agent_id: agent,
      conversationId: conversation,
      generationCreatedAt: createdAt,
      actionId: text(body, 'pendingAction', 'actionId'),
      decisions,
    });
    assert.equal(answer.status, 200);
  }
  await delivery(id, ended);
  await chat.idle();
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
  event: (agent) => event(agent),
  A2A: (agent) => a2a.call(agent, 'SendMessage', message(`to-${agent}`, 'Hi')),
};
const web = async (agent: string) => {
  await chat.run(chat.turn(agent, 'Hi'));
  await chat.idle();
};

/** Whether each request to the model named what is known. */
const known = () =>
  harness.provider.attempts.map(({ messages }) => JSON.stringify(messages).includes('green paint'));

/** Lets an agent with these options answer, and says what the model was told. */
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
  return known();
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
  const asks = (agent: string) => event(agent, true);
  assert.deepEqual(await told(options, asks, 2), [true, true]);
  assert.deepEqual(await told(unset, asks, 2), [false, false]);
});

test('an event sent to a bound subagent', { timeout: 120_000 }, async () => {
  const tells = async (options: Json) => {
    await save();
    harness.provider.clear();
    const run = new Case(harness);
    const child = await run.agent('child', { model: 'child', ...options });
    const agent = await run.agent('main', {
      subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
    });
    run.script('main', { text: ['Done'] });
    run.script('child', { text: ['Done'] });
    const { started } = await chat.run(chat.turn(agent, 'Hi'));
    const { reply } = await chat.last(started.conversation);
    const binding = {
      actorId: `actor-${agent}`,
      parentConversationId: started.conversation,
      parentMessageId: reply,
      target: { agentId: child },
    };
    const bindingId = await send(binding, '/bindings');
    const id = await send({ mode: 'continue', event: occurrence, input: 'Hi', bindingId });
    await delivery(id, ended);
    await chat.idle();
    assert.deepEqual(harness.provider.left(), []);
    return known();
  };
  /* The person's own message comes first, then the event. */
  assert.deepEqual(await tells({}), [true, false]);
  assert.deepEqual(await tells({ memory_access: 'read' }), [true, true]);
});
