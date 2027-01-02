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
