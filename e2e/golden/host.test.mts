import fs from 'node:fs';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { test } from 'node:test';
import jwt from 'jsonwebtoken';
import { MongoClient, ObjectId } from 'mongodb';
import { ask, received, Remote, ROUTES } from './remote.mts';
import type { Json } from './json.mts';
import { Case, setup } from './harness.mts';
import { createWays } from './ways.mts';
import { Chat } from './chat.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';

/**
 * Runs in a process of their own. What such a run does is compared with the recordings by
 * `npm run e2e:golden:host`; these cases show that it does happen there, and what its caller is
 * told when that process is not.
 */
const harness = setup({ redis: true, host: true });
const remote = new Remote(harness);
const chat = new Chat(harness);
const ways = createWays(harness);
const PATHS = ['/api/agents/v1/chat/completions', '/api/agents/v1/responses'];

for (const route of ROUTES) {
  test(`${route}: a run whose process dies is cut off and not sent again`, async () => {
    harness.provider.clear();
    harness.timeline.clear();
    const run = new Case(harness);
    const agent = await run.agent('main');
    const hold = new Gate();
    run.script('main', { text: ['Half an answer'], hold });
    const stream = await remote.open(route, ask(route, agent, 'Hi'));
    await harness.timeline.reached('provider', 'golden-main held');
    await harness.server.killHost();
    await stream.ended;
    hold.open();

    assert.equal(stream.frames.at(-1)?.event, 'connection lost', JSON.stringify(received(stream)));
    assert.equal(harness.provider.attempts.length, 1);
  });

  test(`${route}: without that process nothing starts, and the app still answers`, async () => {
    harness.provider.clear();
    const agent = await new Case(harness).agent('main');
    const reply = await remote.post(route, ask(route, agent, 'Hi'));

    assert.equal(reply.status, 503);
    assert.equal(at(reply.body, 'error', 'code'), 'agent_host_unavailable');
    assert.equal(harness.provider.attempts.length, 0);
    assert.equal((await harness.client.send('/readyz')).status, 200);
  });

  test(`${route}: runs work again once it is back`, async () => {
    await harness.server.startHost();
    harness.provider.clear();
    const run = new Case(harness);
    const agent = await run.agent('main');
    run.script('main', { text: ['Back'] });
    assert.equal((await remote.post(route, ask(route, agent, 'Hi'))).status, 200);
  });
}

test('a chat turn waits for that process and starts once, under the same request id', async () => {
  harness.provider.clear();
  await harness.server.killHost();
  const run = new Case(harness);
  const turn = chat.turn(await run.agent('main'), 'Hi');
  const refused = await chat.start(turn);
  assert.equal(refused.reply.status, 503);
  /* The code after which the web client asks again. */
  assert.equal(at(refused.reply.body, 'code'), 'SERVER_NOT_READY');
  assert.equal(harness.provider.attempts.length, 0);

  await harness.server.startHost();
  run.script('main', { text: ['Back'] });
  const { started, seen } = await chat.run(turn);
  assert.equal(started.reply.status, 200);
  assert.ok(JSON.stringify(seen).includes('Back'));
  const again = await chat.start(turn);
  assert.equal(again.reply.status, 200);
  assert.equal(again.conversation, started.conversation);
  assert.equal(harness.provider.attempts.length, 1);
});

test('a decision waits for that process and is used once', async () => {
  harness.provider.clear();
  harness.mcp.clear();
  const run = new Case(harness);
  const agent = await run.agent('main', { tools: ['guarded_mcp_plain'] });
  run.script(
    'main',
    { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
    { text: ['Done'] },
  );
  const begun = await ways['web chat'].start(agent, 'Use the tool');
  const question = await begun.rests();
  const [request] = Object.values(at(question, 'payload', 'action_requests') ?? {});
  const decision = {
    endpoint: 'agents',
    agent_id: agent,
    conversationId: begun.conversation,
    generationCreatedAt: begun.createdAt,
    actionId: at(question, 'actionId'),
    decisions: [{ tool_call_id: at(request, 'tool_call_id'), decision: 'approve' }],
  };
  await harness.server.killHost();
  for (let tries = 0; tries < 2; tries++) {
    const refused = await chat.resume(decision);
    assert.equal(refused.status, 503);
    /* The code after which the web client sends it again. */
    assert.equal(at(refused.body, 'code'), 'SERVER_NOT_READY');
  }
  assert.equal(harness.mcp.toolCalls().length, 0);

  await harness.server.startHost();
  assert.equal((await chat.resume(decision)).status, 200);
  await begun.ends();
  /* The run is over, so the decision has nothing left to start. */
  assert.equal((await chat.resume(decision)).status, 404);
  assert.equal(harness.mcp.toolCalls().length, 1);
  assert.deepEqual(harness.provider.left(), []);
});

/** An update replaces one process before the other. */
test('a chat turn waits for a process of the same release: one answer, charged once', async () => {
  harness.provider.clear();
  await harness.server.killHost();
  await harness.server.startHost(true);
  const { store, provider } = harness;
  const count = async () => {
    const names = ['messages', 'conversations', 'transactions'] as const;
    const [messages, conversations, transactions] = await Promise.all(
      names.map(async (name) => (await store.fresh(name)).length),
    );
    return { messages, conversations, transactions };
  };
  const run = new Case(harness);
  const turn = chat.turn(await run.agent('main'), 'Hi');
  await store.mark();
  for (let tries = 0; tries < 2; tries++) {
    const refused = await chat.start(turn);
    assert.equal(refused.reply.status, 503);
    assert.equal(at(refused.reply.body, 'code'), 'SERVER_NOT_READY');
  }
  assert.deepEqual(await count(), { messages: 0, conversations: 0, transactions: 0 });
  assert.equal(provider.attempts.length, 0);

  await harness.server.killHost();
  await harness.server.startHost();
  run.script('main', { text: ['Updated'] });
  const { started, seen } = await chat.run(turn);
  assert.equal(started.reply.status, 200);
  assert.ok(JSON.stringify(seen).includes('Updated'));
  await store.settled(async () => (await count()).transactions > 0);
  /* A question and its answer, and what the prompt and the completion cost. */
  assert.deepEqual(await count(), { messages: 2, conversations: 1, transactions: 2 });
  assert.equal(provider.attempts.length, 1);
});

/**
 * Playground edits are published by the web process while a run may be reading the same chat. The
 * fence that keeps such a read whole is turned on when a process starts, so no recording shows it
 * missing; its own read of the conversation does.
 */
test('a run there checks its history for an edit that is being published', async () => {
  harness.provider.clear();
  const run = new Case(harness);
  const agent = await run.agent('main');
  run.script('main', { text: ['Done'] });
  const { db } = harness.store;
  await db.command({ profile: 2 });
  try {
    const body = ask('responses', agent, 'Hi', { store: true });
    assert.equal((await remote.post('responses', body)).status, 200);
  } finally {
    await db.command({ profile: 0 });
  }
  const checks = await db
    .collection('system.profile')
    .find({
      ns: `${db.databaseName}.conversations`,
      'command.projection.playgroundReceipt': 1,
    })
    .toArray();
  assert.ok(checks.length > 0);
});

test('a caller who leaves while being signed in starts no run', async () => {
  harness.provider.clear();
  const run = new Case(harness);
  const agent = await run.agent('main');
  const { hostname, port } = new URL(harness.server.origin);
  for (const [i, route] of ROUTES.entries()) {
    const body = JSON.stringify(ask(route, agent, 'Hi'));
    const socket = connect(Number(port), hostname);
    const head = [
      `POST ${PATHS[i]} HTTP/1.1`,
      `host: ${hostname}`,
      `authorization: Bearer ${harness.owner.key}`,
      'content-type: application/json',
      `content-length: ${Buffer.byteLength(body)}`,
    ];
    /* The server reads the whole request, and its sign-in then waits for the database. */
    await new Promise<void>((resolve) =>
      socket.write(`${head.join('\r\n')}\r\n\r\n${body}`, () => resolve()),
    );
    socket.destroy();
  }
  /* A later run has passed the same steps, so the two before it would have been seen by then. */
  run.script('main', { text: ['Done'] });
  assert.equal((await remote.post('responses', ask('responses', agent, 'Hi'))).status, 200);
  assert.equal(harness.provider.attempts.length, 1);
});

test('it answers nobody without the service token, a user with a valid key included', async () => {
  harness.provider.clear();
  for (const path of [...PATHS, '/api/agents/chat']) {
    for (const authorization of ['', `Bearer ${harness.owner.key}`]) {
      const response = await fetch(`${harness.server.host}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization },
        body: '{}',
      });
      assert.equal(response.status, 401);
    }
  }
  assert.equal(harness.provider.attempts.length, 0);
});

test('the web process queues work only for the holder of the token', async () => {
  for (const path of ['/api/agents/host/queue', '/api/agents/host/wake']) {
    const reply = await harness.client.send(path, { token: harness.owner.token, body: {} });
    assert.equal(reply.status, 401);
  }
});

test('nothing in its environment signs a login that the web process accepts', async () => {
  const login = (secret: string) =>
    harness.client.send('/api/user', {
      method: 'GET',
      token: jwt.sign({ id: harness.owner.id }, secret, { expiresIn: '1m' }),
    });
  const { env, hostEnv } = harness.server;
  assert.ok(env.JWT_SECRET);
  assert.equal((await login(env.JWT_SECRET)).status, 200, 'the login itself is a valid one');

  const values = Object.entries(hostEnv).filter(([, value]) => value);
  assert.ok(values.some(([name]) => name === 'AGENT_SIGNING_KEY'));
  for (const [name, value] of values) {
    assert.equal((await login(String(value))).status, 401, `${name} signed a login`);
  }
});

test('the web process takes the answer of an event run, and looks up an item, for the run asking', async () => {
  const { env, config, origin } = harness.server;
  const token = fs.readFileSync(text(config, 'endpoints', 'agents', 'host', 'tokenFile'), 'utf8');
  const row = { subscription: 'golden-subscription', key: 'golden-delivery', occurredAt: 1 };
  const claims = { runId: 'golden-run', userId: harness.owner.id, event: row };
  const ticket = jwt.sign(claims, text(env, 'JWT_SECRET'), {
    audience: 'librechat-agent-run',
    jwtid: 'golden-ticket',
    expiresIn: '1m',
  });
  const post = async (call: string, question: Json) => {
    const response = await fetch(`${origin}/api/agents/host/${call}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token.trim()}` },
      body: JSON.stringify({ ticket, ...question }),
    });
    return { status: response.status, body: await response.json() };
  };

  assert.deepEqual(await post('answer', { row }), { status: 200, body: {} });
  assert.deepEqual(await post('answer', { row: { ...row, key: 'another' } }), {
    status: 403,
    body: { error: { code: 'event_not_allowed' } },
  });
  assert.deepEqual(await post('find', { item: 'golden/repository#1' }), {
    status: 200,
    body: { ok: false, reason: 'not_accessible' },
  });
});

test('its database login reads users without their secrets, and not where they are kept', async () => {
  const client = await MongoClient.connect(String(harness.server.hostEnv.MONGO_URI));
  try {
    const db = client.db();
    await assert.rejects(db.collection('users').findOne(), { code: 13 });
    const _id = ObjectId.createFromHexString(harness.owner.id);
    const user = await db.collection('run_users').findOne({ _id });
    assert.ok(user?.email);
    for (const secret of ['password', 'refreshToken', 'totpSecret']) assert.ok(!(secret in user));
    await assert.rejects(
      db.collection('run_users').updateOne({ _id }, { $set: { role: 'ADMIN' } }),
    );
  } finally {
    await client.close();
  }
});

test('it takes no run until the indexes of runs are there', async () => {
  const client = await MongoClient.connect(harness.server.mongo);
  try {
    const locks = client.db().collection('resourcelocks');
    await harness.server.killHost();
    await locks.dropIndex('expiresAt_1');
    const started = harness.server.startHost();
    await harness.server.said('The database lacks ResourceLock {"expiresAt":1}');
    assert.equal((await fetch(`${harness.server.host}/readyz`)).status, 503);
    const agent = await new Case(harness).agent('main');
    assert.equal((await remote.post(ROUTES[0], ask(ROUTES[0], agent, 'Hi'))).status, 503);
    await locks.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await started;
  } finally {
    await client.close();
  }
});
