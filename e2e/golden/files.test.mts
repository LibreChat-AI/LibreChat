import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ObjectId } from 'mongodb';
import type { Json } from './json.mts';
import { ask, over, received, Remote } from './remote.mts';
import { Case, setup } from './harness.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/** Which files of earlier turns an agent's code finds in its sandbox. */
const harness = setup({ replicated: true, code: true });
const remote = new Remote(harness);
const chat = new Chat(harness);

const run = (command: string) => ({ name: 'bash_tool', args: { command } });
/** Makes the code service leave a file with the returned name behind. */
const write = (label: string) => run(`date > out.csv # E2E_RUN_FILE_ARTIFACT:${label}`);
const named = (label: string) => `e2e-run-files-${label}.csv`;

interface Turn {
  conversation: string;
  /** The reply, which the next turn continues. */
  id: string;
}

/** Runs one turn to its end; `parent` is the reply it continues. */
type Take = (agent: string, parent?: Turn) => Promise<Turn>;

async function stored(id: string): Promise<Turn> {
  const reply = await harness.store.db.collection('messages').findOne({ messageId: id });
  return { id, conversation: text(reply, 'conversationId') };
}

const respond =
  (mode: 'json' | 'stream' | 'background'): Take =>
  async (agent, parent) => {
    const body = ask('responses', agent, 'Go on', {
      store: true,
      ...(parent && { previous_response_id: parent.id }),
      ...(mode === 'background' && { background: true }),
    });
    if (mode === 'stream') {
      const stream = await remote.open('responses', body);
      await stream.ended;
      const [id] = JSON.stringify(received(stream)).match(/resp_[\w-]+/) ?? [];
      return stored(text(id));
    }
    const reply = await remote.post('responses', body);
    assert.equal(reply.status, mode === 'background' ? 202 : 200, JSON.stringify(reply.body));
    const id = text(reply.body, 'id');
    if (mode === 'background')
      assert.equal(at((await remote.poll(id, over)).body, 'status'), 'completed');
    return stored(id);
  };

const ROUTES: Record<string, Take> = {
  'web chat': async (agent, parent) => {
    const extra: Json = parent
      ? { conversationId: parent.conversation, parentMessageId: parent.id }
      : {};
    const { started } = await chat.run(chat.turn(agent, 'Go on', extra));
    await harness.store.settled(() => chat.idle());
    const { conversation } = started;
    const [reply] = await harness.store.db
      .collection('messages')
      .find({ conversationId: conversation, isCreatedByUser: false })
      .sort({ createdAt: -1 })
      .limit(1)
      .toArray();
    return { conversation, id: text(reply, 'messageId') };
  },
  responses: respond('json'),
  'streamed responses': respond('stream'),
  'background responses': respond('background'),
};

/** Runs a turn that uses the code tool once, and returns it with the files the tool was given. */
async function take(
  current: Case,
  turn: Take,
  call: ReturnType<typeof run>,
  agent: string,
  parent?: Turn,
): Promise<{ turn: Turn; files: string[] }> {
  const before = (await harness.code.inputs()).length;
  current.script('main', { tools: [call] }, { text: ['Done'] });
  const taken = await turn(agent, parent);
  const inputs = (await harness.code.inputs()).slice(before);
  assert.equal(
    inputs.length,
    1,
    `the code ran once; the model saw ${JSON.stringify(harness.provider.attempts).slice(0, 3000)}`,
  );
  return { turn: taken, files: inputs[0].sort() };
}

/** Cleared once per test: calls of one conversation need IDs of their own. */
function begin(): Case {
  harness.provider.clear();
  return new Case(harness);
}

const label = () => randomUUID().replaceAll('-', '');
const read = run('cat out.csv');

for (const [route, turn] of Object.entries(ROUTES)) {
  test(`${route}: code finds the files that earlier turns made`, async () => {
    const current = begin();
    const agent = await current.agent('main', { tools: ['execute_code'] });
    const [one, two] = [label(), label()];

    const first = await take(current, turn, write(one), agent);
    const second = await take(current, turn, write(two), agent, first.turn);
    const third = await take(current, turn, read, agent, second.turn);

    assert.deepEqual(first.files, []);
    assert.deepEqual(second.files, [named(one)]);
    assert.deepEqual(third.files, [named(one), named(two)].sort());
  });

  test(`${route}: code does not get files of another branch, conversation or owner`, async () => {
    const current = begin();
    const agent = await current.agent('main', { tools: ['execute_code'] });
    const [one, two] = [label(), label()];

    const first = await take(current, turn, write(one), agent);
    await take(current, turn, write(two), agent, first.turn);
    const branch = await take(current, turn, read, agent, first.turn);
    const elsewhere = await take(current, turn, read, agent);
    await harness.store.db
      .collection('files')
      .updateMany({ filename: named(one) }, { $set: { user: new ObjectId() } });
    const foreign = await take(current, turn, read, agent, first.turn);

    assert.deepEqual(branch.files, [named(one)]);
    assert.deepEqual(elsewhere.files, []);
    assert.deepEqual(foreign.files, []);
  });
}

test('responses: a conversation continued by its ID keeps its files', async () => {
  const current = begin();
  const agent = await current.agent('main', { tools: ['execute_code'] });
  const one = label();

  const first = await take(current, respond('json'), write(one), agent);
  const { files } = await take(current, respond('json'), read, agent, {
    ...first.turn,
    id: first.turn.conversation,
  });

  assert.deepEqual(files, [named(one)]);
});
