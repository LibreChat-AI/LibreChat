import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Case, setup } from './harness.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * The tools with which an agent starts another chat of its owner, or writes to one, once the owner
 * has approved it. The other chat's run is queued by the run that asks for it.
 */
const harness = setup();
const chat = new Chat(harness);

/** The answers stored in a conversation, or in all of them. */
async function answers(filter: { conversationId?: string } = {}) {
  const rows = await harness.store.db
    .collection('messages')
    .find({ user: harness.owner.id, isCreatedByUser: false, ...filter })
    .toArray();
  return rows.map(({ conversationId, content }) => ({
    conversationId: String(conversationId),
    content: JSON.stringify(content),
  }));
}

async function answered(words: string): Promise<string> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const found = (await answers()).filter(({ content }) => content.includes(words));
    if (found.length) {
      assert.equal(found.length, 1, `one answer says "${words}"`);
      return found[0].conversationId;
    }
    if (Date.now() > deadline) throw new Error(`No answer: ${JSON.stringify(await answers())}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Has an agent call the tool, approves it, and returns what the tool told the agent. */
async function approved(run: Case, name: string, args: Record<string, string>): Promise<string> {
  const sender = await run.agent('main', { tools: [name] });
  run.script('main', { tools: [{ name, args }] }, { text: ['Done'] });
  const started = await chat.start(chat.turn(sender, 'Tell the other agent'));
  const stream = await chat.follow(started);
  const { body } = await chat.paused(started);
  const action = at(body, 'pendingAction');
  const call = text(action, 'payload', 'action_requests', 0, 'tool_call_id');
  const resumed = await chat.resume({
    endpoint: 'agents',
    agent_id: sender,
    conversationId: started.conversation,
    generationCreatedAt: started.createdAt,
    actionId: text(action, 'actionId'),
    decisions: [{ tool_call_id: call, decision: 'approve' }],
  });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  await stream.ended;
  await answered('Done');
  const [own] = await answers({ conversationId: started.conversation });
  return own.content;
}

test('an approved start_session runs the other agent in a new chat', async () => {
  harness.provider.clear();
  const run = new Case(harness);
  const other = await run.agent('child', { model: 'child' });
  run.script('child', { text: ['Hello back'] });
  const args = { agent_id: other, title: 'A new chat', text: 'Hello there' };
  assert.match(await approved(run, 'start_session', args), /queued new session/);

  const conversation = await answered('Hello back');
  const stored = await harness.store.db
    .collection('conversations')
    .findOne({ conversationId: conversation });
  assert.equal(stored?.title, 'A new chat');
  assert.equal(stored?.agent_id, other);
  assert.equal(harness.provider.attempts.length, 3);
});

test('an approved send_message goes on with an idle chat', async () => {
  harness.provider.clear();
  await harness.store.db.collection('messages').deleteMany({ user: harness.owner.id });
  const run = new Case(harness);
  const other = await run.agent('child', { model: 'child' });
  run.script('child', { text: ['First answer'] }, { text: ['Second answer'] });
  const { started } = await chat.run(chat.turn(other, 'Hi'));
  await answered('First answer');

  const args = { conversation_id: started.conversation, text: 'One more thing' };
  assert.match(await approved(run, 'send_message', args), /queued as the next turn/);
  assert.equal(await answered('Second answer'), started.conversation);
  assert.equal(harness.provider.attempts.length, 4);
});
