import fs from 'node:fs';
import { Redis } from 'ioredis';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, hkdfSync, randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import { HOSTED, REDIS_URI } from './server.mts';
import { Case, setup } from './harness.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * With `redact` a person's own text goes on without the addresses in it. Whatever way it came in,
 * the address is in no request to the model, no stored row, no Redis command and no line of the
 * log. Its writer still sees it.
 */
const harness = setup({ redacted: true });
const chat = new Chat(harness);

const ADDRESS = 'ada.lovelace@example.org';
const FOUND = `Write to ${ADDRESS}`;
const MARKED = /^Write to \[EMAIL_1_([0-9a-f]{32})\]$/;

/** Every Redis command of the server, whose keys all begin with its prefix. */
const commands: string[] = [];
let redis: Redis | undefined;
let monitor: Redis | undefined;

before(async () => {
  if (!HOSTED) return;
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
    ...(HOSTED && { Redis: commands.join('\n') }),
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
