import fs from 'node:fs';
import { Redis } from 'ioredis';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createHmac, hkdfSync, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { Document } from 'mongodb';
import type { Route } from './remote.mts';
import type { Json } from './json.mts';
import { ask, ENTRIES, over, PATHS, Remote, ROUTES } from './remote.mts';
import { Case, setup } from './harness.mts';
import { at, parse, text } from './json.mts';
import { A2A, message, state } from './a2a.mts';
import { CHANNEL_TOKEN, REDIS_URI } from './server.mts';
import { Chat, ROOT } from './chat.mts';

/**
 * With `redact` a person's own text goes on without the addresses in it. Whatever way it came in,
 * the address is in no request to the model, no stored row, no Redis command and no line of the
 * log. Its writer still sees it.
 */
const harness = setup({
  redacted: true,
  granted: true,
  fixed: true,
  replicated: true,
  redis: true,
});
const remote = new Remote(harness);
const chat = new Chat(harness);
const a2a = new A2A(harness);

const ADDRESS = 'ada.lovelace@example.org';
const FOUND = `Write to ${ADDRESS}`;
const MARKED = /^Write to \[EMAIL_1_([0-9a-f]{32})\]$/;
/** A caller of the API gets one marker per address, the same in every request. */
const MARKER = /\[EMAIL_1_[a-p]{16}\]/g;

/** Every Redis command of the server, whose keys all begin with its prefix. */
const commands: string[] = [];
let redis: Redis | undefined;
let monitor: Redis | undefined;

before(async () => {
  redis = new Redis(REDIS_URI);
  monitor = await redis.monitor();
  monitor.on('monitor', (_time: string, args: string[]) => {
    const command = args.join(' ');
    if (command.includes(harness.server.prefix)) commands.push(command);
  });
});

after(() => {
  monitor?.disconnect();
  redis?.disconnect();
});

const rows = (name: string, filter: Document = {}) =>
  harness.store.db.collection(name).find(filter).sort({ createdAt: 1 }).toArray();

/** The person's own key, opened as the server opens it. */
async function ownKey(userId: string): Promise<Buffer> {
  const [record, ...others] = await rows('usertextkeys', { userId });
  assert.deepEqual(others, []);
  const { sealedKey, sealedWith } = record;
  const [version, nonce, tag, sealed] = String(sealedKey).split(':');
  assert.equal(version, 'v1');
  const deployment = Buffer.from(harness.server.env.CREDS_KEY ?? '', 'hex');
  const derived = hkdfSync('sha256', deployment, '', 'librechat-user-text-key-v1', 32);
  const cipher = createDecipheriv(
    'aes-256-gcm',
    Buffer.from(derived),
    Buffer.from(nonce, 'base64'),
    { authTagLength: 16 },
  );
  cipher.setAAD(Buffer.from(JSON.stringify(['user-text-key-v1', sealedWith])));
  cipher.setAuthTag(Buffer.from(tag, 'base64'));
  const opened = Buffer.concat([cipher.update(Buffer.from(sealed, 'base64')), cipher.final()]);
  return Buffer.from(opened.toString('utf8'), 'base64');
}

/** Fails where the address or the key is in anything the server wrote, sent or answered. */
async function assertHidden(answers: unknown): Promise<void> {
  const collections = await harness.store.db.listCollections().toArray();
  const names = collections.map(({ name }) => name).filter((name) => !name.startsWith('system.'));
  const stored = await Promise.all(names.map(async (name) => [name, await rows(name)] as const));
  assert.ok(names.includes('messages'));
  const key = await ownKey(harness.owner.id);
  const places: Record<string, string> = {
    'an answer': JSON.stringify(answers),
    'a request to the model': JSON.stringify(harness.provider.attempts),
    'the log': fs.readFileSync(harness.server.log, 'utf8'),
    Redis: commands.join('\n'),
    ...Object.fromEntries(stored.map(([name, found]) => [name, JSON.stringify(found)])),
  };
  /* A sealed original is in its row alone. */
  const seals = (await rows('agenttriggerdeliveries', { 'envelope.sealedInput': /./ })).map((row) =>
    text(row, 'envelope', 'sealedInput'),
  );
  for (const seal of seals) {
    for (const place of ['an answer', 'a request to the model', 'the log', 'Redis']) {
      assert.ok(!places[place].includes(seal), `a sealed original is in ${place}`);
    }
  }
  for (const [place, content] of Object.entries(places)) {
    assert.ok(content.length > 1, `nothing was seen of ${place}`);
    for (const secret of [ADDRESS, key.toString('base64'), key.toString('hex')]) {
      assert.ok(!content.includes(secret), `${secret} is in ${place}`);
    }
  }
}

/** What the writer of a conversation is shown in place of the markers. */
async function originals(conversation: string): Promise<unknown[]> {
  const messages = await rows('messages', { conversationId: conversation, isCreatedByUser: true });
  const messageIds = messages.map(({ messageId }) => messageId);
  const path = `/api/messages/${conversation}/owner-text`;
  const shown = await harness.client.expect(path, {
    token: harness.owner.token,
    body: { messageIds },
  });
  /* It names the messages that have an original, and no other. */
  const found = at(shown, 'messages');
  const texts = new Map(
    (Array.isArray(found) ? found : []).map((one) => [at(one, 'messageId'), at(one, 'text')]),
  );
  return messageIds.map((id) => texts.get(id));
}

/** The operations on the keys while `act` ran. */
async function keyReads(act: () => Promise<unknown>): Promise<string[]> {
  const { db } = harness.store;
  const since = new Date();
  await db.command({ profile: 2 });
  try {
    await act();
    await harness.store.settled(() => chat.idle());
  } finally {
    await db.command({ profile: 0 });
  }
  const seen = await db
    .collection('system.profile')
    .find({
      ns: `${db.databaseName}.usertextkeys`,
      ts: { $gte: since },
      appName: { $ne: 'golden' },
    })
    .toArray();
  return seen.map(({ op, command }) => (op === 'command' ? Object.keys(command)[0] : op));
}

const agentThatSays = async (...answers: string[]) => {
  const current = new Case(harness);
  current.script('main', ...answers.map((answer) => ({ text: [answer] })));
  return current.agent('main');
};

test('a chat message, and the same one sent again', async () => {
  const agent = await agentThatSays('Fine');
  const turn = chat.turn(agent, FOUND);
  const { started, seen } = await chat.run(turn);
  await harness.store.settled(() => chat.idle());

  const [question, answer, ...rest] = await rows('messages', {
    conversationId: started.conversation,
  });
  assert.deepEqual(rest, []);
  assert.equal(answer.isCreatedByUser, false);
  const [, revision] = MARKED.exec(question.text) ?? [];
  assert.equal(question.privacyRevision, revision);
  assert.match(question.privateText, /^v2:/);
  assert.match(JSON.stringify(harness.provider.attempts.at(-1)), new RegExp(revision));
  assert.deepEqual(await originals(started.conversation), [FOUND]);

  const again = await chat.start(turn);
  assert.equal(again.conversation, started.conversation);
  await harness.store.settled(() => chat.idle());
  const after = await rows('messages', { conversationId: started.conversation });
  assert.deepEqual(
    after.map((row) => row.text),
    [question.text, answer.text],
  );
  await assertHidden([seen, again.reply]);
});

test('the key is looked for once per message with an address, and not for any other', async () => {
  const agent = await agentThatSays('Fine', 'Fine');
  const plain = chat.turn(agent, 'Write to nobody');
  assert.deepEqual(await keyReads(() => chat.run(plain)), []);
  assert.deepEqual(await keyReads(() => chat.run(chat.turn(agent, FOUND))), ['query']);
});

test('two people who write the same get other markers, and see only their own text', async () => {
  const clientRequestId = randomUUID();
  const mine = await chat.run(chat.turn(await agentThatSays('Fine'), FOUND, { clientRequestId }));
  const last = harness.become(await harness.register(`golden-${randomUUID().slice(0, 8)}`));
  try {
    const agent = await agentThatSays('Fine');
    const theirs = await chat.run(chat.turn(agent, FOUND, { clientRequestId }));
    await harness.store.settled(() => chat.idle());
    const [own] = await rows('messages', { conversationId: theirs.started.conversation });
    const [other] = await rows('messages', { conversationId: mine.started.conversation });
    assert.match(own.text, MARKED);
    assert.match(other.text, MARKED);
    assert.notEqual(own.text, other.text);
    assert.notDeepEqual(await ownKey(harness.owner.id), await ownKey(last.id));
    assert.deepEqual(await originals(theirs.started.conversation), [FOUND]);
    assert.deepEqual(await originals(mine.started.conversation), [undefined]);
  } finally {
    harness.become(last);
  }
});

test('a stored key that does not open refuses the message and stays as it is', async () => {
  const agent = await agentThatSays();
  const { id } = harness.owner;
  const keys = harness.store.db.collection('usertextkeys');
  const [{ sealedKey }] = await rows('usertextkeys', { userId: id });
  const damaged = String(sealedKey).slice(0, -8);
  await keys.updateOne({ userId: id }, { $set: { sealedKey: damaged } });
  try {
    const { reply } = await chat.start(chat.turn(agent, FOUND));
    assert.equal(reply.status, 400);
    assert.ok(!JSON.stringify(reply).includes(ADDRESS));
    const [kept] = await rows('usertextkeys', { userId: id });
    assert.equal(text(kept, 'sealedKey'), damaged);
  } finally {
    await keys.updateOne({ userId: id }, { $set: { sealedKey } });
  }
});

/** Makes a schedule with the address in its prompt run once, and deletes it. */
async function occur(way: 'by hand' | 'when it is due', body: Json): Promise<void> {
  const { token } = harness.owner;
  const created = await harness.client.expect('/api/schedules', {
    token,
    body: {
      name: 'Golden schedule',
      prompt: FOUND,
      cadence: { frequency: 'daily', hour: 8, minute: 0 },
      timezone: 'America/New_York',
      target: 'new',
      enabled: true,
      clientRequestId: randomUUID(),
      ...body,
    },
  });
  const id = text(created, 'id');
  const path = `/api/schedules/${id}`;
  if (way === 'by hand') {
    await harness.client.expect(`${path}/run`, { token, body: {} });
  } else {
    const due = { $set: { nextRunAt: new Date(Date.now() - 1_000) } };
    await harness.store.db.collection('schedules').updateOne({ id }, due);
    await fetch(harness.server.tick, { method: 'POST' });
  }
  const deadline = Date.now() + 30_000;
  for (;;) {
    const schedule = await harness.client.expect(path, { token });
    const status = at(schedule, 'lastRun', 'status');
    if (status === 'success') break;
    if ((status !== undefined && status !== 'started') || Date.now() > deadline)
      throw new Error(`The schedule did not run: ${JSON.stringify(schedule)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await harness.store.settled(() => chat.idle());
  await harness.client.expect(path, { method: 'DELETE', token });
}

/** The newest message of the owner has the marker, the model got it too, and they see their text. */
async function assertRestored(): Promise<string> {
  const question = (await rows('messages', { isCreatedByUser: true })).at(-1);
  const [, revision] = MARKED.exec(text(question, 'text')) ?? [];
  assert.equal(at(question, 'privacyRevision'), revision);
  assert.match(JSON.stringify(harness.provider.attempts.at(-1)), new RegExp(revision));
  const conversation = text(question, 'conversationId');
  assert.equal((await originals(conversation)).at(-1), FOUND);
  return conversation;
}

/** The queue keeps the prompt of these deliveries with a marker, and its original sealed. */
async function assertQueued(type: string, count: number): Promise<void> {
  const queued = await rows('agenttriggerdeliveries', { 'envelope.event.source.type': type });
  assert.equal(queued.length, count);
  for (const { envelope } of queued) {
    assert.match(text(envelope, 'input'), /^Write to \[EMAIL_1_[a-p]{16}\]$/);
    assert.match(text(envelope, 'sealedInput'), /^v2:/);
  }
}

for (const way of ['by hand', 'when it is due'] as const) {
  test(`a schedule that runs ${way}, in a new chat and in one that exists`, async () => {
    const agent = await agentThatSays('Fine', 'Fine', 'Fine');
    const first = await chat.run(chat.turn(agent, 'Hello'));
    const { conversation } = first.started;
    await harness.store.settled(() => chat.idle());
    harness.provider.followed = undefined;

    const runs: Json[] = [
      { agent_id: agent },
      { agent_id: agent, target: 'fixed', targetConversationId: conversation },
    ];
    for (const body of runs) {
      await occur(way, body);
      const landed = await assertRestored();
      assert.equal(landed === conversation, body.target === 'fixed');
    }
    assert.deepEqual(await originals(conversation), [undefined, FOUND]);
    await assertQueued('schedule', way === 'by hand' ? 2 : 4);
    /* A schedule keeps its prompt as its owner wrote it, for as long as it exists. */
    await assertHidden(['the schedules are gone']);
  });
}

const EVENTS = '/api/agents/events';

/** Subscribes to a source of webhooks. `send` posts an event to it, and waits for its run. */
async function subscribe(agent: string, prompt: string) {
  const { client, owner } = harness;
  const { token } = owner;
  const added = await client.expect(`${EVENTS}/setup/sources`, {
    token,
    body: { name: `Golden ${randomUUID().slice(0, 8)}` },
  });
  const connection = text(added, 'source', 'id');
  const created = await client.expect(`${EVENTS}/subscriptions`, {
    token,
    body: {
      connection,
      agentId: agent,
      events: ['webhook.received'],
      prompt,
      actors: 'any',
      group: { by: 'event' },
    },
  });
  const path = `${EVENTS}/subscriptions/${text(created, 'id')}`;
  const secret = Buffer.from(text(added, 'secret').replace(/^whsec_/, ''), 'base64');
  const send = async (id: string, body: Json, times = 1): Promise<unknown> => {
    const sentAt = String(Math.floor(Date.now() / 1000));
    const signed = createHmac('sha256', secret)
      .update(`${id}.${sentAt}.${JSON.stringify(body)}`)
      .digest('base64');
    const headers = {
      'webhook-id': id,
      'webhook-timestamp': sentAt,
      'webhook-signature': `v1,${signed}`,
    };
    for (let i = 0; i < times; i += 1)
      await client.expect(`${EVENTS}/in/webhook/${connection}`, { body, headers });
    const deadline = Date.now() + 30_000;
    let runs: unknown;
    while (at(runs, 'runs', 0, 'status') !== 'success') {
      if (Date.now() > deadline) throw new Error(`It did not run: ${JSON.stringify(runs)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      runs = await client.expect(`${path}/runs`, { token });
    }
    await harness.store.settled(() => chat.idle());
    return runs;
  };
  return { send, remove: () => client.expect(path, { method: 'DELETE', token }) };
}

test('an event that a subscription matched', async () => {
  harness.provider.followed = undefined;
  const { send, remove } = await subscribe(await agentThatSays('Fine'), FOUND);
  /* A sender that repeats its event starts one run. */
  const runs = await send('golden-redacted', { type: 'golden.ready', data: { item: 7 } }, 2);
  await assertRestored();
  await assertQueued('subscription', 1);
  /* A subscription keeps its prompt as its owner wrote it, for as long as it exists. */
  await remove();
  const dead = await harness.client.expect(`${EVENTS}/setup/dead`, { token: harness.owner.token });
  await assertHidden([runs, dead]);
});

test('a question that its writer asked in Discord', async () => {
  const agent = await agentThatSays('Fine');
  harness.provider.followed = undefined;
  const id = randomUUID().replaceAll('-', '');
  const event = { id, type: 'discord.ask', occurredAt: 1, source: { type: 'discord', id } };
  /* As the worker for Discord sends it, once it knows whose linked account asks. */
  const claims = { id: harness.owner.id, scope: 'agent_trigger' };
  const token = jwt.sign(claims, harness.server.env.JWT_SECRET ?? '', { expiresIn: '60s' });
  const answer = await harness.client.expect('/api/agents/chat/agents', {
    token,
    headers: { 'x-lc-agent-trigger': '1', 'X-LibreChat-Generation-Protocol': '2' },
    body: {
      text: FOUND,
      endpoint: 'agents',
      agent_id: agent,
      parentMessageId: ROOT,
      isContinued: false,
      isRegenerate: false,
      clientRequestId: id,
      generationProtocolVersion: 2,
      agentTrigger: { version: 1, deliveryId: id, event },
      newConversationId: randomUUID(),
    },
  });
  await harness.store.settled(() => chat.idle());
  assert.equal(await assertRestored(), at(answer, 'conversationId'));
  await assertHidden([answer]);
});

/** Asks an API route, and reads what it says beside its answer. */
async function call(route: Route, body: Json, headers: Record<string, string> = {}) {
  const options = { token: harness.owner.key, body, headers };
  const response = await harness.client.request(PATHS[route], options);
  const { status } = response;
  const replaced = response.headers.get('x-librechat-redactions');
  return { status, replaced, body: await response.text() };
}

/** The marker of the address in the last request to the model. */
function marker(): string {
  const [first, ...others] = JSON.stringify(harness.provider.attempts.at(-1)).match(MARKER) ?? [];
  assert.ok(first, 'no marker reached the model');
  assert.deepEqual([...new Set(others)], others.length ? [first] : []);
  return first;
}

for (const { route, mode } of ENTRIES) {
  test(`${route}, ${mode}: a history in which the address comes twice`, async () => {
    const agent = await agentThatSays('Fine', 'Fine');
    const history = [
      { role: 'user', content: FOUND },
      { role: 'assistant', content: 'What about?' },
      { role: 'user', content: `Ask ${ADDRESS} yourself` },
    ];
    const extra = { stream: mode === 'stream', store: true };
    const body =
      route === 'completions'
        ? { model: agent, messages: history, ...extra }
        : { model: agent, input: history, ...extra };
    const answers = [await call(route, body)];
    const first = marker();
    answers.push(await call(route, ask(route, agent, FOUND, extra)));
    assert.equal(marker(), first);
    assert.deepEqual(
      answers.map(({ status, replaced }) => [status, replaced]),
      [
        [200, '2'],
        [200, '1'],
      ],
    );
    await harness.store.settled(() => chat.idle());
    assert.ok((await rows('messages', { text: `Write to ${first}` })).length > 0);
    await assertHidden(answers);
  });
}

test('a background response, asked for twice with one key', async () => {
  const agent = await agentThatSays('Fine');
  const body = ask('responses', agent, FOUND, { background: true });
  const headers = { 'Idempotency-Key': 'golden-redacted' };
  const sent = await call('responses', body, headers);
  const id = text(parse(sent.body), 'id');
  const ended = await remote.poll(id, over);
  assert.equal(at(ended.body, 'status'), 'completed');
  const again = await call('responses', body, headers);
  assert.equal(text(parse(again.body), 'id'), id);
  assert.deepEqual([sent.replaced, again.replaced], ['1', '1']);
  marker();
  await harness.store.settled(() => chat.idle());
  await assertHidden([sent, ended, again]);
});

test('an event, and the turn it starts', async () => {
  const agent = await agentThatSays('Fine');
  const token = harness.owner.key;
  const accepted = await harness.client.expect('/api/agents/v1/events', {
    token,
    headers: { 'Idempotency-Key': 'golden-redacted-event' },
    body: {
      mode: 'fire',
      event: { id: 'golden-event', type: 'golden.ready', occurredAt: 1, payload: { item: 7 } },
      input: FOUND,
      target: { agentId: agent },
    },
  });
  const path = `/api/agents/v1/events/${text(accepted, 'id')}`;
  const deadline = Date.now() + 30_000;
  let delivery: unknown;
  while (at(delivery, 'run', 'endedAt') === undefined) {
    if (Date.now() > deadline) throw new Error(`Not delivered: ${JSON.stringify(delivery)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    delivery = await harness.client.expect(path, { token });
  }
  marker();
  await harness.store.settled(() => chat.idle());
  await assertHidden([accepted, delivery]);
});

test('a message of another agent, sent twice', async () => {
  const agent = await agentThatSays('Fine');
  const sent = message('golden-redacted', FOUND);
  const { attempts } = harness.provider;
  const before = attempts.length;
  const first = await a2a.call(agent, 'SendMessage', sent);
  assert.equal(state(at(first, 'task')), 'COMPLETED');
  const again = await a2a.call(agent, 'SendMessage', sent);
  assert.equal(text(again, 'task', 'id'), text(first, 'task', 'id'));
  assert.equal(attempts.length, before + 1);
  marker();
  await harness.store.settled(() => chat.idle());
  await assertHidden([first, again]);
});

test('text over the limit is refused before anything stores it or sends it on', async () => {
  const agent = await agentThatSays();
  const { attempts } = harness.provider;
  const before = attempts.length;
  const long = `${FOUND} ${'and wait '.repeat(8_000)}`;
  const answers: unknown[] = [];
  for (const route of ROUTES) {
    const refused = await call(route, ask(route, agent, long));
    assert.equal(refused.status, 400);
    assert.equal(at(parse(refused.body), 'error', 'code'), 'content_filter_block');
    answers.push(refused);
  }
  const queued = await call('responses', ask('responses', agent, long, { background: true }));
  assert.equal(queued.status, 400);
  const refused = await a2a.call(agent, 'SendMessage', message('golden-long', long));
  assert.equal(at(refused, 'message'), 'The message was refused.');
  assert.equal(attempts.length, before);
  await assertHidden([...answers, queued, refused]);
});

test('an API request without an address asks for no key', async () => {
  const agent = await agentThatSays('Fine', 'Fine');
  for (const route of ROUTES) {
    assert.deepEqual(await keyReads(() => call(route, ask(route, agent, 'Hello'))), []);
  }
});

/** A Slack connection of an agent, and the account that its owner linked to a person in Slack. */
async function connect(agent: string) {
  const { db } = harness.store;
  const channelId = randomUUID();
  const slack = { teamId: 'T1', appId: 'A1' };
  const actor = { ...slack, externalUserId: `U${channelId.slice(0, 8)}` };
  const owned = { tenantId: '_', revision: 'one' };
  await db.collection('agentchannels').insertOne({
    channelId,
    agentId: agent,
    createdBy: harness.owner.id,
    type: 'slack',
    status: 'active',
    credentialMode: 'per_user',
    revision: 'one',
    slack: { ...slack, botUserId: 'B1', appIdVerified: true },
    createdAt: new Date(),
  });
  await db.collection('channelidentities').insertOne({
    ...owned,
    identity: { ...actor, tenantId: '_', channelId, channelRevision: 'one', agentId: agent },
    scope: 'workspace',
    originChannelId: channelId,
    linkId: randomUUID(),
    state: 'active',
    ticketHash: randomUUID(),
    ticketExpiresAtMs: Date.now(),
    expiresAtMs: Date.now() + 3_600_000,
    userId: harness.owner.id,
  });
  const post = (path: string, body: Json) =>
    harness.client.expect(`/api/channels/service/${channelId}/runs${path}`, {
      token: CHANNEL_TOKEN,
      body,
    });
  const ask = (eventId: string, input: string) =>
    post('', {
      eventId,
      externalChannelId: 'D1',
      externalThreadKey: `D1:${eventId}`,
      externalMessageKey: `D1:${eventId}`,
      actor,
      input,
    });
  /** The next run, as the gateway takes it, and what the gateway may send for it. */
  const prepare = async (threadContext: string) => {
    const claimed = await post('/claim', { owner: 'gateway' });
    const fence = at(claimed, 'fence') as Json;
    const path = `/${text(fence, 'runId')}`;
    const prepared = await post(`${path}/response/prepare`, { fence, threadContext });
    return { fence, path, claimed, prepared };
  };
  return { ask, post, prepare };
}

test('a message in Slack, and the thread it was asked in', async () => {
  const { ask: say, post, prepare } = await connect(await agentThatSays('Fine'));
  /* Slack sends an event again when it hears no answer in time. */
  const admitted = [await say('1.1', FOUND), await say('1.1', FOUND)];
  assert.deepEqual(
    admitted.map((one) => at(one, 'duplicate')),
    [false, true],
  );
  const { fence, path, claimed, prepared } = await prepare(`[Bob]: ${ADDRESS} has not answered`);
  const response = await harness.client.expect('/api/agents/v1/responses', {
    token: text(prepared, 'apiKey'),
    headers: { 'Idempotency-Key': text(prepared, 'requestKey') },
    body: at(prepared, 'request') as Json,
  });
  const responseId = text(response, 'id');
  const seen = [await post(`${path}/response/bind`, { fence, responseId })];
  const deadline = Date.now() + 30_000;
  while (at(seen.at(-1), 'snapshot', 'status') !== 'completed') {
    if (Date.now() > deadline) throw new Error(`Not answered: ${JSON.stringify(seen.at(-1))}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    seen.push(await post(`${path}/advance`, { fence }));
  }
  marker();
  await harness.store.settled(() => chat.idle());
  await assertHidden([admitted, claimed, prepared, response, seen]);
});

test('a message in Slack that cannot be protected ends without its text', async () => {
  const { attempts } = harness.provider;
  const before = attempts.length;
  const { ask: say, prepare } = await connect(await agentThatSays());
  const admitted = await say('2.1', `${FOUND} ${'and wait '.repeat(8_000)}`);
  const { claimed, prepared } = await prepare('[Bob]: Hello');
  assert.equal(at(prepared, 'settled', 'snapshot', 'failureCode'), 'content_blocked');
  assert.equal(attempts.length, before);
  await assertHidden([admitted, claimed, prepared]);
});

/** The last test, as what an outside service sent is stored as it came. */
test('an event that holds an address itself, and what its owner writes below it', async () => {
  harness.provider.followed = undefined;
  const agent = await agentThatSays('Fine', 'Fine');
  const { send } = await subscribe(agent, 'Handle it');
  await send('golden-data', { type: 'golden.ready', data: { from: ADDRESS } });
  const question = (await rows('messages', { isCreatedByUser: true })).at(-1);
  const conversation = text(question, 'conversationId');
  const answer = (await rows('messages', { conversationId: conversation })).at(-1);
  /** The message with the event, as the model was given it last. */
  const given = () => {
    const { messages } = harness.provider.attempts.at(-1) ?? assert.fail('The model was asked');
    const found = messages.find((one) => JSON.stringify(one).includes('Event data (JSON)'));
    assert.match(JSON.stringify(found ?? messages), /\[EMAIL_1_[a-p]{16}\]/);
    return found;
  };
  const first = given();
  await chat.run(
    chat.turn(agent, 'And now?', {
      conversationId: conversation,
      parentMessageId: text(answer, 'messageId'),
    }),
  );
  await harness.store.settled(() => chat.idle());
  assert.deepEqual(given(), first);
  assert.ok(!JSON.stringify(harness.provider.attempts).includes(ADDRESS));
  assert.ok(!fs.readFileSync(harness.server.log, 'utf8').includes(ADDRESS));
});
