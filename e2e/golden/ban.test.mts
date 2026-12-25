import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ObjectId } from 'mongodb';
import { Case, setup } from './harness.mts';
import { Chat } from './chat.mts';

/** Two violations are a ban. */
const harness = setup({ banned: true });

test('a person whose runs break a rule too often is banned and signed out', async () => {
  const run = new Case(harness);
  const agent = await run.agent('main');
  await run.change(agent, { model: 'golden-unlisted' });
  const chat = new Chat(harness);
  const { db } = harness.store;
  const user = ObjectId.createFromHexString(harness.owner.id);
  const sessions = () => db.collection('sessions').countDocuments({ user });
  const bans = () => db.collection('logs').countDocuments({ key: /^BANS?:/i });

  const first = await chat.run(chat.turn(agent, 'Hi'));
  assert.equal(first.started.reply.status, 200);
  assert.equal(await sessions(), 1);
  assert.equal(await bans(), 0);

  await chat.run(chat.turn(agent, 'Hi'));
  assert.equal(await sessions(), 0);
  /* One for the account and one for the address. */
  assert.equal(await bans(), 2);
  assert.equal((await chat.status(first.started.conversation)).status, 403);
  assert.equal(harness.provider.attempts.length, 0);
});
