import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Json } from './json.mts';
import type { Turn } from './provider.mts';
import { ask, Remote } from './remote.mts';
import { Case, setup } from './harness.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * A conversation keeps the prompt it began with and tells the model what
 * has changed since. A turn does that the same way whether it comes from the browser or through
 * the Responses API, also when one goes on from the other.
 */
const harness = setup({ replicated: true, timed: true, filtered: true });
const chat = new Chat(harness);
const remote = new Remote(harness);
const timeout = 120_000;
const guarded = { name: 'guarded_mcp_plain', args: { value: 'one' } };
const REMEMBERS = { memory_access: 'read', instructions: 'Since {{current_datetime}}.' };

/** Adds to what is known about the person. */
async function learn(key: string, value: string): Promise<void> {
  const { token } = harness.owner;
  await harness.client.expect('/api/memories', { token, body: { key, value } });
}

/** Sets the one thing that is known about the person. */
async function know(value: string): Promise<void> {
  await harness.store.db.collection('memoryentries').deleteMany({});
  await learn('paint', value);
}

interface Reply {
  id: string;
  conversation?: string;
}
type Way = (agent: string, question: string, last?: Reply) => Promise<Reply>;

const browser: Way = async (agent, question, last) => {
  const extra = last && { conversationId: last.conversation, parentMessageId: last.id };
  const { started } = await chat.run(chat.turn(agent, question, extra));
  await chat.idle();
  const { reply } = await chat.last(started.conversation);
  return { id: reply, conversation: started.conversation };
};

async function place(id: string): Promise<Reply> {
  const row = await harness.store.db.collection('messages').findOne({ messageId: id });
  return { id, conversation: text(row, 'conversationId') };
}

const api =
  (extra: Json = {}): Way =>
  async (agent, question, last) => {
    const previous = last && { previous_response_id: last.id };
    const body = ask('responses', agent, question, { store: true, ...previous, ...extra });
    const { status, body: answer } = await remote.post('responses', body);
    assert.equal(status, 200, JSON.stringify(answer));
    return place(text(answer, 'id'));
  };

const background: Way = async (agent, question, last) => {
  const previous = last && { previous_response_id: last.id };
  const body = ask('responses', agent, question, { background: true, ...previous });
  const id = text((await remote.post('responses', body)).body, 'id');
  const paused = (seen: unknown) => at(seen, 'required_action') != null;
  const over = (seen: unknown) => ['completed', 'failed'].includes(text(seen, 'status'));
  const read = await remote.poll(id, (seen) => paused(seen) || over(seen));
  if (paused(read.body)) {
    await harness.client.expect(`/api/agents/responses/${id}/review`, {
      token: harness.owner.token,
      body: {
        actionId: at(read.body, 'required_action', 'action_id'),
        decisions: [{ tool_call_id: 'call_golden_102_1', decision: 'approve' }],
      },
    });
  }
  assert.equal(at((await remote.poll(id, over)).body, 'status'), 'completed');
  return place(id);
};

/** What the model read in each request, with every time and generated name made the same. */
function prompts(): unknown[] {
  return harness.provider.attempts.map(({ messages, tools }) =>
    JSON.parse(
      JSON.stringify({ messages, tools })
        .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?Z?)?/g, '<time>')
        .replace(/agent_[\w-]{8,}/g, '<agent>'),
    ),
  );
}

async function begin(options: Json, ...turns: Turn[]): Promise<string> {
  const run = new Case(harness);
  const agent = await run.agent('main', options);
  harness.provider.clear();
  run.script('main', ...turns);
  return agent;
}

/** Three turns, with something new to know before the second. */
async function converse(options: Json, ways: Way[]): Promise<unknown[]> {
  await know('They like green paint');
  const agent = await begin(options, { text: ['One'] }, { text: ['Two'] }, { text: ['Three'] });
  let last: Reply | undefined;
  for (const [i, way] of ways.entries()) {
    if (i === 1) await learn('sky', 'They like blue paint');
    last = await way(agent, `Question ${i + 1}`, last);
  }
  assert.deepEqual(harness.provider.left(), []);
  return prompts();
}

test('three turns read the same whichever way they come in', { timeout }, async () => {
  const web = await converse(REMEMBERS, [browser, browser, browser]);
  const [first, second, third] = web.map((prompt) => at(prompt, 'messages') as Json[]);
  assert.match(JSON.stringify(first[0]), /green paint/);
  assert.deepEqual(third[0], first[0], 'the instructions stay');
  assert.doesNotMatch(JSON.stringify(second[0]), /blue paint/);
  assert.match(JSON.stringify(second.at(-1)), /blue paint/);
  assert.deepEqual(third.slice(0, second.length), second, 'the next prompt starts with the last');

  const ways: Record<string, Way[]> = {
    'the API': [api(), api(), api()],
    'the API in the background': [background, background, background],
    'the API after the browser': [browser, api(), api()],
    'both in turns': [browser, api(), browser],
    'the browser after the API': [api(), browser, browser],
  };
  for (const [name, way] of Object.entries(ways)) {
    assert.deepEqual(await converse(REMEMBERS, way), web, name);
  }
});

test('what was forgotten or changed is gone from the next prompt on', { timeout }, async () => {
  for (const way of [browser, api()]) {
    await know('They like green paint');
    await learn('sky', 'They like blue paint');
    const agent = await begin(REMEMBERS, { text: ['One'] }, { text: ['Two'] }, { text: ['Three'] });
    const first = await way(agent, 'Question 1');
    await know('They like red paint');
    const second = await way(agent, 'Question 2', first);
    await way(agent, 'Question 3', second);
    const [before, after, later] = prompts().map((prompt) => at(prompt, 'messages') as Json[]);
    assert.match(JSON.stringify(before), /green paint.*blue paint/);
    assert.match(JSON.stringify(after[0]), /red paint/);
    assert.doesNotMatch(JSON.stringify([after, later]), /green|blue/);
    assert.deepEqual(later.slice(0, after.length), after, 'it starts over once');
  }
});

test('what is new is told wherever a turn ends', { timeout }, async () => {
  await know('They like green paint');
  const lookup = { type: 'function', name: 'lookup', parameters: { type: 'object' } };
  const agent = await begin(
    REMEMBERS,
    { text: ['One'] },
    { tools: [{ name: 'lookup', args: {} }] },
    { text: ['Three'] },
    { text: ['Four'] },
  );
  const send = async (input: unknown, last?: string) => {
    const previous = last && { previous_response_id: last };
    const body = { ...ask('responses', agent, '', { store: true, ...previous }), input };
    const { status, body: answer } = await remote.post('responses', { ...body, tools: [lookup] });
    assert.equal(status, 200, JSON.stringify(answer));
    return answer;
  };
  const said = (role: string, content: string) => ({ type: 'message', role, content });
  const first = await send([said('user', 'Question 1')]);
  await learn('sky', 'They like blue paint');
  const asked = [said('user', 'Question 2'), said('assistant', 'Let me see')];
  const second = await send(asked, text(first, 'id'));
  await learn('roses', 'They like red paint');
  const call_id = text(second, 'output', 0, 'call_id');
  const result = { type: 'function_call_output', call_id, output: 'Found' };
  const third = await send([result], text(second, 'id'));
  await send([said('user', 'Question 4')], text(third, 'id'));

  const sent = prompts().map((prompt) => at(prompt, 'messages') as Json[]);
  assert.equal(sent.length, 4);
  for (const [i, messages] of sent.entries()) {
    assert.deepEqual(messages[0], sent[0][0], `the instructions of request ${i + 1}`);
    if (i > 0) assert.deepEqual(messages.slice(0, sent[i - 1].length), sent[i - 1]);
  }
  /** The index of the only message that names a colour. */
  const where = (messages: Json[], colour: string) =>
    messages.flatMap((message, i) => (JSON.stringify(message).includes(colour) ? [i] : []));
  const told = where(sent[1], 'blue paint');
  assert.equal(told.length, 1);
  assert.match(JSON.stringify(sent[1][told[0]]), /Question 2/);
  assert.deepEqual(where(sent[2], 'red paint'), [], 'a tool result goes on with the same prompt');
  assert.deepEqual(where(sent[3], 'red paint'), [sent[3].length - 1]);
});

test('a tool that is added later is told and works', { timeout }, async () => {
  const added = async (way: Way) => {
    await know('They like green paint');
    const agent = await begin(
      { ...REMEMBERS, tools: ['guarded_mcp_plain'] },
      { text: ['One'] },
      { tools: [{ name: 'echo_mcp_plain', args: { value: 'two' } }] },
      { text: ['Two'] },
      { text: ['Three'] },
    );
    const first = await way(agent, 'Question 1');
    await new Case(harness).change(agent, { tools: ['guarded_mcp_plain', 'echo_mcp_plain'] });
    const second = await way(agent, 'Question 2', first);
    await way(agent, 'Question 3', second);
    const row = await harness.store.db.collection('messages').findOne({ messageId: second.id });
    return { sent: prompts(), call: at(row, 'content', 0, 'tool_call') as Json, id: second.id };
  };
  /* In a separate agent host, the parameters of a tool can be ordered differently in the first run
     than in later ones, which web chat too tells the model as a change. That is not compared here. */
  await added(browser);
  const web = await added(browser);
  assert.equal(web.call.name, 'call_tool');
  for (const way of [api(), background]) {
    const { sent, call, id } = await added(way);
    assert.deepEqual(sent, web.sent);
    for (const field of ['name', 'args', 'dispatched', 'output']) {
      assert.deepEqual(call[field], web.call[field], field);
    }
    /* A caller sees the tool that ran, now and when the answer is read again. */
    const { body } = await remote.get(`/responses/${id}`);
    assert.equal(at(body, 'output', 0, 'name'), 'echo_mcp_plain');
    assert.equal(at(body, 'output', 0, 'arguments'), JSON.stringify({ value: 'two' }));
  }
});

test('an approval keeps the prompt', { timeout }, async () => {
  const options = { ...REMEMBERS, tools: ['guarded_mcp_plain'] };
  await know('They like green paint');
  const agent = await begin(
    options,
    { text: ['One'] },
    { tools: [guarded] },
    { text: ['Two'] },
    { text: ['Three'] },
  );
  const first = await background(agent, 'Question 1');
  await learn('sky', 'They like blue paint');
  const second = await background(agent, 'Question 2', first);
  await background(agent, 'Question 3', second);
  const sent = prompts().map((prompt) => at(prompt, 'messages') as Json[]);
  assert.equal(sent.length, 4);
  for (const [i, messages] of sent.entries()) {
    assert.deepEqual(messages[0], sent[0][0], `request ${i + 1}`);
  }
  for (const messages of sent.slice(1)) {
    assert.equal(JSON.stringify(messages).split('blue paint').length, 2);
  }
});

test('a key learns nothing from a chat that it may not read', { timeout }, async () => {
  const closed = { instructions: 'Be brief.' };
  const [, second, third] = await converse(closed, [browser, api(), api()]);
  assert.match(JSON.stringify(harness.provider.attempts[0].messages), /green paint/);
  assert.doesNotMatch(JSON.stringify([second, third]), /paint/);

  const open = await converse(REMEMBERS, [browser, api({ memory: 'none' }), browser]);
  assert.doesNotMatch(JSON.stringify(open[1]), /paint/);
  assert.match(JSON.stringify(open[2]), /blue paint/);
});
