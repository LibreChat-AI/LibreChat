import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Reply } from './client.mts';
import type { Json } from './json.mts';
import { ask, over, Remote } from './remote.mts';
import { Case, setup } from './harness.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * Which chats a key reaches. A key acts for its owner, so it reaches all of them, unless the owner
 * limited it to the chats it has taken part in.
 */
const harness = setup({ replicated: true });
const remote = new Remote(harness);
const chat = new Chat(harness);

function begin(): Case {
  harness.provider.clear();
  harness.timeline.clear();
  return new Case(harness);
}
function finished(): void {
  assert.deepEqual(harness.provider.unscripted, []);
  assert.deepEqual(harness.provider.left(), []);
}
const limitedKey = () => remote.key({ ownChatsOnly: true });

let sent = 0;
function bind(agent: string, conversation: string, message: string, key: string): Promise<Reply> {
  return harness.client.send('/api/agents/v1/events/bindings', {
    token: key,
    headers: { 'Idempotency-Key': `reach-${++sent}` },
    body: {
      actorId: 'golden-actor',
      parentConversationId: conversation,
      parentMessageId: message,
      target: { agentId: agent },
    },
  });
}

/** Asks with a key, to the end of the run, for an answer that is saved. */
async function respond(agent: string, input: string, key: string, extra: Json = {}): Promise<Json> {
  const reply = await remote.post(
    'responses',
    ask('responses', agent, input, { store: true, ...extra }),
    key,
  );
  if (extra.background !== true) {
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return reply.body as Json;
  }
  assert.equal(reply.status, 202, JSON.stringify(reply.body));
  const { body } = await remote.poll(text(reply.body, 'id'), over, key);
  assert.equal(at(body, 'status'), 'completed', JSON.stringify(body));
  return body as Json;
}

async function conversationOf(messageId: string): Promise<string> {
  const message = await harness.store.db.collection('messages').findOne({ messageId });
  return text(message, 'conversationId');
}

/** The owner goes on in the web chat, after a message. */
async function talk(agent: string, input: string, conversation?: string, parent?: string) {
  const { started } = await chat.run(
    chat.turn(agent, input, {
      ...(conversation && { conversationId: conversation, parentMessageId: parent }),
    }),
  );
  await harness.store.settled(() => chat.idle());
  const answer = await harness.store.db
    .collection('messages')
    .findOne(
      { conversationId: started.conversation, isCreatedByUser: false },
      { sort: { createdAt: -1 } },
    );
  return { conversation: started.conversation, answer: text(answer, 'messageId') };
}

/** What the model was sent last. */
const prompt = () => JSON.stringify(harness.provider.attempts.at(-1)?.messages);

const WAYS: Record<string, Json> = { foreground: {}, background: { background: true } };

for (const [way, extra] of Object.entries(WAYS)) {
  test(`a limited key goes on from its last answer: ${way}`, { timeout: 120_000 }, async () => {
    const run = begin();
    const agent = await run.agent('main');
    const key = await limitedKey();
    run.script('main', { text: ['First answer'] });
    const first = text(await respond(agent, 'First question', key, extra), 'id');
    const conversation = await conversationOf(first);
    run.script('main', { text: ['Web answer'] });
    await talk(agent, 'Web question', conversation, first);

    for (const previous of [conversation, first]) {
      run.script('main', { text: ['Next answer'] });
      const next = await respond(agent, 'Next question', key, {
        ...extra,
        previous_response_id: previous,
      });
      assert.match(prompt(), /First question.*First answer.*Next question/);
      assert.doesNotMatch(prompt(), /Web/);
      assert.equal(await conversationOf(text(next, 'id')), conversation);
    }

    /* The owner's other key names the same conversation, and gets all of it. */
    run.script('main', { text: ['Owner answer'] });
    await respond(agent, 'Owner question', harness.owner.key, {
      ...extra,
      previous_response_id: conversation,
    });
    assert.match(prompt(), /First question.*Web answer.*Next answer.*Owner question/);
    finished();
  });
}

test('a limited key goes on from a stored completion', { timeout: 120_000 }, async () => {
  const run = begin();
  const agent = await run.agent('main');
  const key = await limitedKey();
  run.script('main', { text: ['First answer'] });
  const stored = { store: true };
  const { body } = await remote.post(
    'completions',
    ask('completions', agent, 'First question', stored),
    key,
  );
  const first = text(body, 'id');
  const conversation = await conversationOf(first);
  assert.equal((await remote.get(`/chat/completions/${first}`, key)).status, 200);
  assert.equal((await remote.get(`/chat/completions/${first}/messages`, key)).status, 200);
  run.script('main', { text: ['Web answer'] });
  await talk(agent, 'Web question', conversation, first);

  run.script('main', { text: ['Second answer'] });
  const again = { conversation_id: conversation };
  const second = await remote.post(
    'completions',
    ask('completions', agent, 'Second question', again),
    key,
  );
  assert.equal(second.status, 200);

  for (const previous of [conversation, first]) {
    for (const extra of Object.values(WAYS)) {
      run.script('main', { text: ['Next answer'] });
      await respond(agent, 'Next question', key, { ...extra, previous_response_id: previous });
      assert.match(prompt(), /First question.*First answer.*Next question/);
      assert.doesNotMatch(prompt(), /Web|Second/);
    }
  }
  finished();
});

test(
  'a chat without an answer for the limited key is not found',
  { timeout: 120_000 },
  async () => {
    const run = begin();
    const child = await run.agent('child', { model: 'child', description: 'Looks things up' });
    const agent = await run.agent('main', {
      subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
    });
    const key = await limitedKey();
    const owner = harness.owner.key;

    run.script('main', { text: ['Web answer'] });
    const web = await talk(agent, 'Web question');
    run.script('main', { text: ['Owner answer'] });
    const answered = text(await respond(agent, 'Owner question', owner), 'id');
    run.script('main', { text: ['Queued answer'] });
    const queued = text(await respond(agent, 'Queued question', owner, WAYS.background), 'id');
    run.script('main', { text: ['Own answer'] });
    const own = text(await respond(agent, 'Own question', key), 'id');
    const copy = await harness.client.expect('/api/convos/duplicate', {
      token: harness.owner.token,
      body: { conversationId: await conversationOf(own), title: 'Copy' },
    });
    const copied = text(copy, 'conversation', 'conversationId');

    const chats: Record<string, { conversation: string; answer: string }> = {
      web,
      'another key': { conversation: await conversationOf(answered), answer: answered },
      'another key, background': { conversation: await conversationOf(queued), answer: queued },
      'a copy of its own chat': { conversation: copied, answer: copied },
      unknown: { conversation: 'golden-unknown', answer: 'resp_unknown' },
    };
    const calls = harness.provider.attempts.length;
    for (const [name, { conversation, answer }] of Object.entries(chats)) {
      for (const id of new Set([conversation, answer])) {
        for (const [way, extra] of Object.entries(WAYS)) {
          const body = ask('responses', agent, 'Hi', { ...extra, previous_response_id: id });
          assert.equal((await remote.post('responses', body, key)).status, 404, `${name} ${way}`);
        }
        assert.equal((await remote.get(`/responses/${id}`, key)).status, 404, name);
        assert.equal((await bind(child, conversation, id, key)).status, 404, name);
        const completion = ask('completions', agent, 'Hi', { conversation_id: id });
        const refused = await remote.post('completions', completion, key);
        assert.equal(refused.status, 404, name);
        assert.equal(at(refused.body, 'error', 'message'), 'Conversation not found', name);
      }
    }
    const cancel = await harness.client.send(`/api/agents/v1/responses/${queued}/cancel`, {
      method: 'POST',
      token: key,
    });
    assert.equal(cancel.status, 404);
    assert.equal(harness.provider.attempts.length, calls);

    /* The owner's other key reads them, and each of the two registers what it may. */
    for (const id of [answered, queued, own])
      assert.equal((await remote.get(`/responses/${id}`, owner)).status, 200);
    assert.equal((await remote.get(`/responses/${own}`, key)).status, 200);
    assert.equal((await remote.get(`/responses/${await conversationOf(own)}`, key)).status, 200);
    assert.equal((await bind(child, web.conversation, web.answer, owner)).status, 201);
    assert.equal((await bind(child, await conversationOf(own), own, key)).status, 201);
    finished();
  },
);

test('a repeated request is answered for the key that sent it', { timeout: 120_000 }, async () => {
  const run = begin();
  const agent = await run.agent('main');
  const key = await limitedKey();
  run.script('main', { text: ['Once'] });
  const send = (token: string) =>
    harness.client.send('/api/agents/v1/responses', {
      token,
      headers: { 'Idempotency-Key': 'reach-repeated' },
      body: ask('responses', agent, 'Hi', { background: true }),
    });
  const first = text((await send(key)).body, 'id');
  await remote.poll(first, over, key);
  assert.equal(text((await send(key)).body, 'id'), first);
  assert.equal(text((await send(harness.owner.key)).body, 'id'), first);
  assert.equal((await send(await limitedKey())).status, 409);
  finished();
});

test('no key id leaves the server with an answer', { timeout: 120_000 }, async () => {
  const run = begin();
  const agent = await run.agent('main');
  run.script('main', { text: ['Answer'] });
  const response = await respond(agent, 'Question', await limitedKey());
  const id = text(response, 'id');
  const { metadata } = (await harness.store.db.collection('messages').findOne({ messageId: id }))!;
  const keyId = text(metadata, 'responseReceipt', 'keyId');
  const messages = await harness.client.expect(`/api/messages/${await conversationOf(id)}`, {
    token: harness.owner.token,
  });
  for (const seen of [response, (await remote.get(`/responses/${id}`)).body, messages])
    assert.ok(!JSON.stringify(seen).includes(keyId));
  finished();
});
