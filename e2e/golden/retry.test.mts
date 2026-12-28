import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Case, setup } from './harness.mts';
import type { Started } from './chat.mts';
import type { Json } from './json.mts';
import { Gate } from './timeline.mts';
import { Chat } from './chat.mts';
import { at } from './json.mts';

/**
 * A chat turn whose answer is lost between the process that executes it and the app. The browser is
 * told to ask again, and does so with the same request. The limit allows one message for each test,
 * so asking again is also seen to cost none.
 */
const harness = setup({ redis: true, host: true, linked: true, messages: 2 });
const chat = new Chat(harness);

/** Sends a turn that is accepted, and loses the answer. */
async function lose(turn: Json): Promise<void> {
  const lost = harness.server.link?.loseAnswer();
  const { reply } = await chat.start(turn);
  await lost;
  assert.equal(reply.status, 503);
  /* The code after which the web client asks again. */
  assert.equal(at(reply.body, 'code'), 'SERVER_NOT_READY');
}

async function idle(): Promise<void> {
  while (!(await chat.idle())) await new Promise((resolve) => setTimeout(resolve, 50));
}

/** One question, one answer, asked of the model once and charged once. */
async function ranOnce({ conversation }: Started, answer: string): Promise<void> {
  const { db } = harness.store;
  const messages = await db.collection('messages').find({ conversationId: conversation }).toArray();
  assert.equal(messages.length, 2);
  assert.ok(JSON.stringify(messages).includes(answer));
  assert.equal(harness.provider.attempts.length, 1);
  const charged = await db
    .collection('transactions')
    .find({ conversationId: conversation })
    .toArray();
  assert.deepEqual(charged.map(({ tokenType }) => tokenType).sort(), ['completion', 'prompt']);
}

test('asking again joins the run that goes on', async () => {
  harness.provider.clear();
  harness.timeline.clear();
  const run = new Case(harness);
  const hold = new Gate();
  const turn = chat.turn(await run.agent('main'), 'Hi');
  run.script('main', { text: ['A slow answer'], hold });
  await lose(turn);
  harness.provider.followed?.open();
  await harness.timeline.reached('provider', 'golden-main held');

  const again = await chat.start(turn);
  assert.equal(again.reply.status, 200, JSON.stringify(again.reply.body));
  assert.equal(at(again.reply.body, 'status'), 'resumed');
  const stream = await chat.follow(again, true);
  hold.open();
  await stream.ended;
  await idle();
  assert.equal(stream.frames.at(-1)?.event === 'connection lost', false);
  await ranOnce(again, 'A slow answer');
});

test('asking again after that run has finished starts no other', async () => {
  harness.provider.clear();
  const run = new Case(harness);
  const turn = chat.turn(await run.agent('main'), 'Hi');
  run.script('main', { text: ['A quick answer'] });
  await lose(turn);
  harness.provider.followed?.open();
  await idle();

  let again = await chat.start(turn);
  /* The run counts as over a moment before its answer is stored. The web client asks again too. */
  while (at(again.reply.body, 'code') === 'SERVER_NOT_READY') {
    await new Promise((resolve) => setTimeout(resolve, 50));
    again = await chat.start(turn);
  }
  assert.equal(again.reply.status, 200, JSON.stringify(again.reply.body));
  await ranOnce(again, 'A quick answer');
});
