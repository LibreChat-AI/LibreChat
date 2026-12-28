import fs from 'node:fs';
import { Redis } from 'ioredis';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, hkdfSync, randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import type { Route } from './remote.mts';
import type { Json } from './json.mts';
import { ask, ENTRIES, over, PATHS, Remote, ROUTES } from './remote.mts';
import { Case, setup } from './harness.mts';
import { at, parse, text } from './json.mts';
import { A2A, message, state } from './a2a.mts';
import { REDIS_URI } from './server.mts';
import { Chat } from './chat.mts';

/**
 * With `redact` a person's own text goes on without the addresses in it. Whatever way it came in,
 * the address is in no request to the model, no stored row, no Redis command and no line of the
 * log. Its writer still sees it.
 */
const harness = setup({ redacted: true, replicated: true, redis: true });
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
  return messageIds.map((_id, index) => at(shown, 'messages', index, 'text'));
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
