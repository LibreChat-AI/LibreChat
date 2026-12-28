import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Json } from './json.mts';
import { Case, setup } from './harness.mts';
import { ask, Remote } from './remote.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * A skill that the person picks for one turn stays with the conversation, as the card before the
 * answer says. Every way to ask keeps it for the next turn.
 */
const harness = setup({ replicated: true });
const chat = new Chat(harness);
const remote = new Remote(harness);
const timeout = 120_000;
const BODY = 'Always greet twice.';

async function start(way: string): Promise<{ agent: string; name: string }> {
  harness.provider.clear();
  const name = `golden-picked-${way}`;
  const skill = await harness.client.expect('/api/skills', {
    token: harness.owner.token,
    body: { name, description: 'How to greet', body: BODY },
  });
  const run = new Case(harness);
  const agent = await run.agent('main', { skills_enabled: true, skills: [text(skill, '_id')] });
  run.script('main', { text: ['Hi, hi'] }, { text: ['Bye, bye'] });
  return { agent, name };
}

/** What the model was sent last, as text. */
const sent = () => JSON.stringify(harness.provider.attempts.at(-1)?.messages);

async function card(messageId: string): Promise<Json | undefined> {
  const row = await harness.store.db.collection('messages').findOne({ messageId });
  return at(row, 'content', 0, 'tool_call') as Json | undefined;
}

test('chat: a picked skill stays', { timeout }, async () => {
  const { agent, name } = await start('chat');
  const first = await chat.run(chat.turn(agent, 'Greet me', { manualSkills: [name] }));
  const conversationId = first.started.conversation;
  const { reply } = await chat.last(conversationId);
  assert.equal(at(await card(reply), 'name'), 'skill');
  await chat.run(chat.turn(agent, 'And goodbye?', { conversationId, parentMessageId: reply }));
  assert.ok(sent().includes(BODY), sent());
});

for (const way of ['stream', 'json', 'background'] as const) {
  test(`${way}: a picked skill stays`, { timeout }, async () => {
    const { agent, name } = await start(way);
    const body = ask('responses', agent, 'Greet me', {
      store: true,
      manualSkills: [name],
      ...(way === 'stream' && { stream: true }),
      ...(way === 'background' && { background: true }),
    });
    if (way === 'stream') {
      const token = harness.owner.key;
      await (
        await harness.client.stream('/api/agents/v1/responses', { token, body })
      ).ended;
    } else {
      const { body: answer } = await remote.post('responses', body);
      /* A background run may begin only after nothing else is active. */
      if (way === 'background') await remote.poll(text(answer, 'id'));
    }
    await harness.store.settled(() => chat.idle());
    assert.ok(sent().includes(BODY), sent());
    const row = await harness.store.db
      .collection('messages')
      .findOne({ model: agent, isCreatedByUser: false });
    const id = String(row?.messageId);
    assert.equal(at(await card(id), 'name'), 'skill');

    /* The card is for the chat; a caller reads what the model wrote. */
    const read = (await remote.get(`/responses/${id}`)).body;
    assert.deepEqual(
      (at(read, 'output') as Json[]).map((item) => item.type),
      ['message'],
    );

    const next = ask('responses', agent, 'And goodbye?', { store: true, previous_response_id: id });
    assert.equal((await remote.post('responses', next)).status, 200);
    assert.ok(sent().includes(BODY), sent());
  });
}
