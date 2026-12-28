import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Case, setup } from './harness.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';
import { Gate } from './timeline.mts';

/**
 * A queued message runs in the workspace mode that it was sent with, or in the one that its owner
 * chose since, whether that one is stricter or looser.
 */
const harness = setup({});
const chat = new Chat(harness);

async function choose(conversation: string, mode: string): Promise<void> {
  const { status } = await chat.post(`/api/convos/${conversation}/code-approval-mode`, { mode });
  assert.equal(status, 200);
}

/** What the server says about the run that follows the one of `createdAt`. */
async function next(conversation: string, createdAt: unknown): Promise<unknown> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const { body } = await chat.status(conversation);
    if (at(body, 'active') === true && at(body, 'createdAt') !== createdAt) return body;
    if (Date.now() > deadline) throw new Error(`Never started: ${JSON.stringify(body)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Queues a message behind a run that works, and returns the mode the queued one runs in. */
async function startQueued(choices: {
  before?: string;
  sent: string;
  after?: string;
  running?: string;
}) {
  harness.provider.clear();
  const run = new Case(harness);
  const agent = await run.agent('main');
  const [first, second] = [new Gate(), new Gate()];
  run.script('main', { text: ['Blue'], hold: first }, { text: ['Seven'], hold: second });
  const started = await chat.start(chat.turn(agent, 'A colour?'));
  const { conversation } = started;
  const stream = await chat.follow(started);
  await harness.timeline.reached('provider', 'golden-main held');
  await harness.store.settled(async () => {
    const stored = await harness.store.fresh('conversations');
    return stored.some((entry) => entry.conversationId === conversation);
  });
  if (choices.before) await choose(conversation, choices.before);
  const queued = await chat.post('/api/agents/chat/queued-turns/v2', {
    conversationId: conversation,
    parentMessageId: text(started.reply.body, 'responseMessageId'),
    clientRequestId: randomUUID(),
    text: 'A number?',
    codeApprovalMode: choices.sent,
    expectedPredecessorCreatedAt: started.createdAt,
  });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  if (choices.after) await choose(conversation, choices.after);
  first.open();
  await stream.ended;
  let body = await next(conversation, started.createdAt);
  if (choices.running) {
    await choose(conversation, choices.running);
    body = await next(conversation, started.createdAt);
  }
  second.open();
  await harness.store.settled(() => chat.idle());
  const stored = await harness.store.fresh('conversations');
  const row = stored.find((entry) => entry.conversationId === conversation);
  return { runs: at(body, 'codeApprovalMode'), keeps: row?.codeApprovalMode };
}

test('a queued message runs in the mode it was sent with', async () => {
  assert.equal((await startQueued({ sent: 'fullAccess' })).runs, 'fullAccess');
  const chosenBefore = await startQueued({ before: 'ask', sent: 'fullAccess' });
  assert.equal(chosenBefore.runs, 'fullAccess');
});

test('a mode chosen after a message was queued holds for it, and the chat keeps it', async () => {
  const looser = await startQueued({ sent: 'ask', after: 'fullAccess' });
  assert.deepEqual(looser, { runs: 'fullAccess', keeps: 'fullAccess' });
  const stricter = await startQueued({ sent: 'fullAccess', after: 'ask' });
  assert.deepEqual(stricter, { runs: 'ask', keeps: 'ask' });
});

test('a mode chosen while the queued message runs holds for it', async () => {
  const running = await startQueued({ sent: 'ask', running: 'fullAccess' });
  assert.deepEqual(running, { runs: 'fullAccess', keeps: 'fullAccess' });
});
