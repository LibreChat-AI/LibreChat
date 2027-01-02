import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ObjectId } from 'mongodb';
import type { Harness } from './harness.mts';
import type { Turn } from './provider.mts';
import type { Json } from './json.mts';
import { MODELS, PROVIDER } from './config.mts';
import { Case, setup } from './harness.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * Chats without a saved agent, which nobody switched File Search on for: with the text of their
 * files in the prompt, and with the File Search tool.
 */
const whole = setup({ search: 'whole' });
const tool = setup({ search: 'tool' });
const QUESTION = 'Which colour is the paint?';
const GUARDED: Turn = { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] };
const SEARCH: Turn = { tools: [{ name: 'file_search', args: { query: 'paint' } }] };
const DONE: Turn = { text: ['Done'] };
const model: Json = {
  endpoint: PROVIDER,
  endpointType: 'custom',
  model: MODELS.main,
  ephemeralAgent: { mcp: ['plain'] },
};

async function upload(harness: Harness): Promise<Json> {
  const file = {
    file_id: randomUUID(),
    filename: 'paint.txt',
    type: 'text/plain',
    filepath: 'vectordb',
    embedded: true,
  };
  const now = new Date();
  await harness.store.db.collection('files').insertOne({
    ...file,
    source: 'vectordb',
    bytes: 20,
    object: 'file',
    usage: 0,
    user: new ObjectId(harness.owner.id),
    createdAt: now,
    updatedAt: now,
  });
  return file;
}

/** Asks about a file with a run that waits for an approval, and returns how to approve it. */
async function pause(harness: Harness, file: Json, ...turns: Turn[]) {
  const chat = new Chat(harness);
  harness.provider.clear();
  new Case(harness).script('main', ...turns);
  harness.search.asked.length = 0;
  const { agent_id: _saved, ...turn } = chat.turn('', QUESTION, { ...model, files: [file] });
  const started = await chat.start(turn, `/api/agents/chat/${encodeURIComponent(PROVIDER)}`);
  assert.equal(started.reply.status, 200, JSON.stringify(started.reply.body));
  const stream = await chat.follow(started);
  const action = at((await chat.paused(started)).body, 'pendingAction');
  return async () => {
    const reply = await chat.resume({
      ...model,
      conversationId: started.conversation,
      generationCreatedAt: started.createdAt,
      actionId: text(action, 'actionId'),
      decisions: [
        {
          tool_call_id: text(action, 'payload', 'action_requests', 0, 'tool_call_id'),
          decision: 'approve',
        },
      ],
    });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    await stream.ended;
  };
}

const remove = (harness: Harness, { file_id }: Json) =>
  harness.store.db.collection('files').deleteOne({ file_id });

/** What the last answer ends with. */
async function ending({ store }: Harness): Promise<unknown> {
  const reply = await store.db
    .collection('messages')
    .findOne({ isCreatedByUser: false }, { sort: { createdAt: -1 } });
  return at(reply, 'content', -1);
}

const GONE = { type: 'error', error: '{"type":"file_unavailable"}' };

/** How often each request to the model held the text of the file. */
const counts = ({ provider }: Harness, { file_id }: Json) =>
  provider.attempts.map(
    (attempt) => JSON.stringify(attempt).split(`Text of ${String(file_id)}`).length - 1,
  );

test('whole files: the text is in the prompt once, also after an approval', async () => {
  const file = await upload(whole);
  const approve = await pause(whole, file, GUARDED, DONE);
  await approve();
  assert.deepEqual(counts(whole, file), [1, 1]);
  /** The prompt keeps what was read, so the file is not read again. */
  assert.deepEqual(whole.search.asked, [{ file: file.file_id }]);
});

test('the tool: it is offered, and what it found is there once after an approval', async () => {
  const file = await upload(tool);
  const approve = await pause(tool, file, SEARCH, GUARDED, DONE);
  await approve();
  for (const { tools } of tool.provider.attempts) assert.ok(tools.includes('file_search'));
  assert.deepEqual(counts(tool, file), [0, 1, 1]);
  assert.deepEqual(tool.search.asked, [{ file: file.file_id, query: 'paint' }]);
});

/* A run that lacks a file it paused with ends and says so. The model is not asked again. */
test('whole files: the text of a file deleted during the pause does not come back', async () => {
  const file = await upload(whole);
  const approve = await pause(whole, file, GUARDED, DONE);
  await remove(whole, file);
  await approve();
  assert.deepEqual(counts(whole, file), [1]);
  assert.deepEqual(await ending(whole), GONE);
  assert.equal(whole.search.asked.length, 1);
});

test('the tool: nor does what it found in a file deleted during the pause', async () => {
  const file = await upload(tool);
  const approve = await pause(tool, file, SEARCH, GUARDED, DONE);
  await remove(tool, file);
  await approve();
  assert.deepEqual(counts(tool, file), [0, 1]);
  assert.deepEqual(await ending(tool), GONE);
  assert.equal(tool.search.asked.length, 1);
});

/** With File Search switched on, each message reads the files of the earlier ones too. */
const searching: Json = { ...model, ephemeralAgent: { mcp: ['plain'], file_search: true } };
const MODES: [string, Harness, Turn[], number[], number][] = [
  ['whole files', whole, [DONE, DONE, DONE, DONE], [1, 1, 1, 1], 1],
  ['the tool', tool, [SEARCH, DONE, DONE, DONE, DONE], [0, 1, 1, 1, 1], 0],
];

for (const [mode, harness, turns, expected, stored] of MODES) {
  test(`${mode}: the text is there once over four messages, also while the search is down`, async () => {
    const { provider, search, store } = harness;
    const chat = new Chat(harness);
    provider.clear();
    new Case(harness).script('main', ...turns);
    const file = await upload(harness);
    let extra: Json = { files: [file] };
    for (const question of [QUESTION, 'Which wall?', 'Which door?', 'Which roof?']) {
      search.down = question === 'Which door?';
      const { agent_id: _saved, ...turn } = chat.turn('', question, { ...searching, ...extra });
      const started = await chat.start(turn, `/api/agents/chat/${encodeURIComponent(PROVIDER)}`);
      await (
        await chat.follow(started)
      ).ended;
      const { reply } = await chat.last(started.conversation);
      extra = { conversationId: started.conversation, parentMessageId: reply };
    }

    assert.deepEqual(provider.left(), []);
    assert.deepEqual(counts(harness, file), expected);
    provider.attempts.slice(1).forEach(({ messages }, i) => {
      const before = provider.attempts[i].messages;
      assert.deepEqual(messages.slice(0, before.length), before);
    });
    const { conversationId } = extra;
    const rows = await store.db
      .collection('messages')
      .find({ conversationId, isCreatedByUser: true })
      .toArray();
    assert.equal(JSON.stringify(rows).split(`Text of ${String(file.file_id)}`).length - 1, stored);
  });
}

/** The model of this case, which is known to take no tools once it has said so. */
const plain: Json = { ...model, model: MODELS.other, ephemeralAgent: {} };
const REFUSED: Turn = { refuse: { status: 400, message: 'golden-other does not support tools' } };

test('no tools: what was found is in the newest message only, and nothing before it changes', async () => {
  const { provider, search, store } = tool;
  const chat = new Chat(tool);
  provider.clear();
  search.asked.length = 0;
  new Case(tool).script('other', DONE, REFUSED, DONE, DONE, DONE);
  const file = await upload(tool);
  let extra: Json = {};
  for (const question of ['Hello', 'Which paint?', 'Which wall?', 'Which door?']) {
    const files = question === 'Which paint?' ? { files: [file] } : {};
    const { agent_id: _saved, ...turn } = chat.turn('', question, { ...plain, ...extra, ...files });
    const started = await chat.start(turn, `/api/agents/chat/${encodeURIComponent(PROVIDER)}`);
    await (
      await chat.follow(started)
    ).ended;
    const { reply } = await chat.last(started.conversation);
    extra = { conversationId: started.conversation, parentMessageId: reply };
  }

  const [, refused, ...answered] = provider.attempts;
  assert.deepEqual(provider.left(), []);
  assert.ok(refused.tools.includes('call_tool'));
  assert.deepEqual(
    answered.map(({ tools }) => tools),
    [[], [], []],
  );
  assert.equal(search.asked.length, 3, 'one search for each message');
  const found = `Text of ${String(file.file_id)}`;
  answered.forEach(({ messages }, i) => {
    assert.ok(JSON.stringify(messages.at(-1)).includes(found));
    assert.ok(!JSON.stringify(messages.slice(0, -1)).includes(found));
    const before = (i === 0 ? refused : answered[i - 1]).messages.slice(0, -1);
    assert.deepEqual(messages.slice(0, before.length), before);
  });

  const query = { conversationId: extra.conversationId };
  const stored = [
    await store.db.collection('conversations').findOne(query),
    ...(await store.db.collection('messages').find(query).toArray()),
  ];
  assert.ok(!JSON.stringify(stored).includes(found), 'what was found is not stored');
  assert.ok(
    stored.every((row, i) => i === 0 || row?.contextAnchor == null),
    'one start',
  );
});
