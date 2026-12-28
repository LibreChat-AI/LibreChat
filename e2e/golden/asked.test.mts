import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { Json } from './json.mts';
import type { Turn } from './provider.mts';
import { ask, Remote } from './remote.mts';
import { Case, setup } from './harness.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';
import { until } from './ways.mts';

/**
 * A question of the Responses API is in its chat as soon as the model is asked, as in web chat, and
 * it is there once however the run goes on.
 */
const harness = setup({ replicated: true });
const remote = new Remote(harness);
const timeout = 120_000;
const TOOL = 'guarded_mcp_plain';
const NAME = 'Golden main';

const MODES = ['json', 'stream', 'background'] as const;
type Mode = (typeof MODES)[number];

/** A run that waits before the model says its first word. */
interface Asked {
  words: string;
  wait: Gate;
  /** The answer to the request, or what is left of it. */
  ended: Promise<unknown>;
  leave: () => void;
}

let count = 0;
let open: Asked | undefined;
afterEach(async () => {
  open?.wait.open();
  await open?.ended;
  open = undefined;
});

const token = () => harness.owner.key;
const table = (name: string) => harness.store.db.collection(name);

async function agent(...turns: Turn[]): Promise<string> {
  harness.provider.clear();
  const run = new Case(harness);
  run.script('main', ...turns);
  return run.agent('main', { tools: [TOOL] });
}

const question = (words: string) =>
  table('messages').find({ user: harness.owner.id, isCreatedByUser: true, text: words }).toArray();

const turnOf = async (words: string) => {
  const [asked] = await question(words);
  const filter = { conversationId: asked?.conversationId };
  return {
    asked,
    chat: await table('conversations').findOne(filter),
    messages: asked ? await table('messages').find(filter).toArray() : [],
  };
};

/** Asks, and returns once the model has the question. */
async function begin(mode: Mode, extra: Json = {}, headers?: Record<string, string>) {
  const wait = new Gate();
  const words = `Question ${++count}`;
  const id = await agent({ wait, text: ['An answer'] }, { text: ['Later'] });
  const body = ask('responses', id, words, {
    store: true,
    ...extra,
    ...(mode === 'stream' && { stream: true }),
    ...(mode === 'background' && { background: true }),
  });
  const path = '/api/agents/v1/responses';
  const options = { token: token(), body, headers };
  let ended: Promise<unknown>;
  let leave = () => {};
  if (mode === 'background') ended = harness.client.send(path, options);
  else {
    const controller = new AbortController();
    leave = () => controller.abort();
    ended = harness.client
      .request(path, options, controller.signal)
      .then((reply) => reply.text())
      .catch((error: unknown) => {
        if (!controller.signal.aborted) throw error;
      });
  }
  open = { words, wait, ended, leave };
  await until('the call of the model', async () =>
    harness.provider.attempts.length > 0 ? true : undefined,
  );
  return { ...open, agent: id, path, options };
}

const stored = (words: string) =>
  until('the question', async () => ((await question(words)).length ? true : undefined));

const answered = (words: string) =>
  until('the answer', async () =>
    (await turnOf(words)).messages.some((row) => !row.isCreatedByUser && !row.unfinished)
      ? true
      : undefined,
  );

/** No run of this person goes on, and nothing is left to write. */
const settled = () =>
  harness.store.settled(async () => (await table('chatpublicationrepairs').countDocuments()) === 0);

for (const mode of MODES) {
  test(`${mode}: the question is stored while the model works, and once`, { timeout }, async () => {
    const run = await begin(mode);
    await stored(run.words);
    const early = await turnOf(run.words);
    assert.equal(early.messages.length, 1);
    assert.ok(early.chat, 'its chat is there');
    run.wait.open();
    await answered(run.words);
    await settled();
    const late = await turnOf(run.words);
    assert.equal(late.messages.length, 2);
    assert.deepEqual(late.asked, early.asked, 'the end does not write the question again');
  });
}

/** The chats that the page marks as being answered, though it has no stream to follow there. */
const answering = async () =>
  at(
    await harness.client.expect('/api/agents/chat/active', { token: harness.owner.token }),
    'answering',
  );

/** What the page reads once it is no longer told so. */
async function readAfter(conversation: string): Promise<unknown[]> {
  await until('the end of the run', async () =>
    (await answering()) === undefined ? true : undefined,
  );
  const path = `/api/messages/${conversation}`;
  const messages = await harness.client.expect(path, { token: harness.owner.token });
  assert.ok(Array.isArray(messages));
  return messages.map((row) => at(row, 'isCreatedByUser'));
}

for (const mode of MODES) {
  test(`${mode}: a page is told of the run until its answer can be read`, { timeout }, async () => {
    const run = await begin(mode);
    const told = await until('the chat', answering);
    const conversation = String((await turnOf(run.words)).asked?.conversationId);
    assert.deepEqual(told, [conversation], 'its question can be read by then');
    run.wait.open();
    assert.deepEqual(await readAfter(conversation), [true, false]);
  });
}

test('completions: a page is told of a run that is stored', { timeout }, async () => {
  const wait = new Gate();
  const id = await agent({ wait, text: ['An answer'] });
  const sent = remote.post('completions', ask('completions', id, 'Hi', { store: true }));
  try {
    const [conversation, ...others] = await until('the chat', async () => {
      const chats = await answering();
      return Array.isArray(chats) ? chats.map(String) : undefined;
    });
    assert.deepEqual(others, []);
    wait.open();
    await sent;
    assert.deepEqual(await readAfter(conversation), [true, false]);
  } finally {
    wait.open();
  }
});

for (const mode of MODES) {
  test(`${mode}: a page is not told of a run that never asks a model`, { timeout }, async () => {
    const words = `Question ${++count}`;
    const id = await agent({ text: ['An answer'] });
    await table('agents').updateOne({ id }, { $set: { provider: 'Nobody' } });
    let over = false;
    const sent = harness.client
      .send('/api/agents/v1/responses', {
        token: token(),
        body: ask('responses', id, words, {
          store: true,
          ...(mode === 'stream' && { stream: true }),
          ...(mode === 'background' && { background: true }),
        }),
      })
      .finally(() => (over = true));
    const seen: unknown[] = [];
    while (!over) seen.push(await answering());
    await sent;
    for (let i = 0; i < 20; i++) seen.push(await answering());
    assert.deepEqual([...new Set(seen)], [undefined]);
    assert.equal(harness.provider.attempts.length, 0);
    await settled();
  });
}

for (const mode of ['json', 'stream'] as const) {
  test(`${mode}: a question that is not to be stored never is`, { timeout }, async () => {
    const chats = await table('conversations').countDocuments();
    const run = await begin(mode, { store: false });
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal((await question(run.words)).length, 0);
    assert.equal(await answering(), undefined);
    run.wait.open();
    await run.ended;
    await settled();
    assert.equal((await question(run.words)).length, 0);
    assert.equal(await table('conversations').countDocuments(), chats);
  });
}

for (const mode of MODES) {
  test(`${mode}: a run stopped before its first word keeps its question`, { timeout }, async () => {
    const run = await begin(mode);
    await stored(run.words);
    if (mode === 'background') {
      const id = text(at(await run.ended, 'body'), 'id');
      await harness.client.expect(`${run.path}/${id}/cancel`, { token: token(), body: {} });
      assert.equal(at((await remote.poll(id)).body, 'status'), 'cancelled');
      await until('its name', async () =>
        (await turnOf(run.words)).chat?.title === NAME ? true : undefined,
      );
      /* There is no answer to go on from, but the chat goes on, and the model reads it once. */
      const goOn = (previous: unknown) =>
        remote.post(
          'responses',
          ask('responses', run.agent, 'Go on', { store: true, previous_response_id: previous }),
        );
      assert.equal((await goOn(id)).status, 404);
      const next = await goOn((await turnOf(run.words)).asked?.conversationId);
      assert.equal(next.status, 200, JSON.stringify(next.body));
      const read = JSON.stringify(harness.provider.attempts.at(-1)?.messages);
      assert.equal(read.split(run.words).length, 2, read);
    } else {
      run.leave();
      await until('its name', async () =>
        (await turnOf(run.words)).chat?.title === NAME ? true : undefined,
      );
      await settled();
      assert.equal((await turnOf(run.words)).messages.length, 1);
    }
    assert.equal((await question(run.words)).length, 1);
  });
}

for (const mode of MODES) {
  test(`${mode}: a chat deleted during its run does not come back`, { timeout }, async () => {
    const run = await begin(mode);
    await stored(run.words);
    const conversationId = String((await turnOf(run.words)).asked?.conversationId);
    await harness.client.expect('/api/convos', {
      method: 'DELETE',
      token: harness.owner.token,
      body: { arg: { conversationId } },
    });
    run.wait.open();
    await run.ended;
    await settled();
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(await table('conversations').countDocuments({ conversationId }), 0);
    assert.equal(await table('messages').countDocuments({ conversationId }), 0);
  });
}

test('a run that asks its person has one question, before and after', { timeout }, async () => {
  const words = `Question ${++count}`;
  const id = await agent(
    { text: ['A moment.'], tools: [{ name: TOOL, args: { value: 'one' } }] },
    { text: ['Done'] },
  );
  const started = await remote.post(
    'responses',
    ask('responses', id, words, { store: true, background: true }),
  );
  const response = text(started.body, 'id');
  await remote.poll(response, (body) => at(body, 'required_action') != null);
  const paused = await turnOf(words);
  assert.equal(paused.messages.length, 2);
  const page = `/api/agents/responses/${response}/review`;
  const own = { token: harness.owner.token };
  const pending = at((await harness.client.send(page, own)).body, 'pendingAction');
  const requests = at(pending, 'payload', 'action_requests') as Json[];
  await harness.client.expect(page, {
    ...own,
    body: {
      actionId: at(pending, 'actionId'),
      decisions: requests.map((request) => ({
        tool_call_id: request.tool_call_id,
        decision: 'approve',
      })),
    },
  });
  await remote.poll(response);
  await answered(words);
  await settled();
  const done = await turnOf(words);
  assert.equal(done.messages.length, 2);
  assert.deepEqual(done.asked, paused.asked);
});

test('a request sent again with its key asks nothing again', { timeout }, async () => {
  const headers = { 'Idempotency-Key': 'golden-asked' };
  const run = await begin('background', {}, headers);
  await stored(run.words);
  const first = text(at(await run.ended, 'body'), 'id');
  const during = await harness.client.send(run.path, run.options);
  assert.equal(at(during.body, 'id'), first, JSON.stringify(during));
  run.wait.open();
  await answered(run.words);
  const after = await harness.client.send(run.path, run.options);
  assert.equal(at(after.body, 'id'), first, JSON.stringify(after));
  await settled();
  assert.equal((await question(run.words)).length, 1);
  assert.equal((await turnOf(run.words)).messages.length, 2);
  assert.equal(harness.provider.attempts.length, 1);
});
