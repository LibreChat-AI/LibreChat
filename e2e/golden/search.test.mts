import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ObjectId } from 'mongodb';
import type { Json } from './json.mts';
import { MODELS, PROVIDER } from './config.mts';
import { Case, setup } from './harness.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/** Chats without a saved agent, whose prompt carries the text found in their files. */
const harness = setup({ search: true });
const chat = new Chat(harness);
const QUESTION = 'Which colour is the paint?';
const model: Json = {
  endpoint: PROVIDER,
  endpointType: 'custom',
  model: MODELS.main,
  ephemeralAgent: { mcp: ['plain'] },
};

async function upload(): Promise<Json> {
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

/** Asks about a file with a tool call that waits for approval, and returns how to approve it. */
async function pause(file: Json) {
  harness.provider.clear();
  new Case(harness).script(
    'main',
    { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
    { text: ['Done'] },
  );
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
    if (reply.status === 200) await stream.ended;
    return reply;
  };
}

const prompts = () => harness.provider.attempts.map((attempt) => JSON.stringify(attempt));

test('the text found in a file is still in the prompt after an approval', async () => {
  const file = await upload();
  const approve = await pause(file);
  const reply = await approve();
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const [before, after, ...more] = prompts();
  assert.equal(more.length, 0);
  assert.match(before, new RegExp(`Text of ${file.file_id}`));
  assert.equal(after.split(`Text of ${file.file_id}`).length, 2, 'once after the approval');
  /** The prompt keeps what was found, so nothing is searched again. */
  assert.deepEqual(harness.search.asked, [{ file: file.file_id, query: QUESTION }]);
});

test('the text of a file deleted during the pause does not come back', async () => {
  const file = await upload();
  const approve = await pause(file);
  await harness.store.db.collection('files').deleteOne({ file_id: file.file_id });
  await approve();
  const [before, ...after] = prompts();
  assert.match(before, new RegExp(`Text of ${file.file_id}`));
  assert.doesNotMatch(after.join('\n'), new RegExp(`Text of ${file.file_id}`));
  assert.equal(harness.search.asked.length, 1);
});
