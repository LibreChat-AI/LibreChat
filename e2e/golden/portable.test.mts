import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Json } from './json.mts';
import type { Turn } from './provider.mts';
import { ask, Remote, ROUTES } from './remote.mts';
import { Case, setup } from './harness.mts';
import { HOSTED } from './server.mts';
import { Gate } from './timeline.mts';
import { MODELS } from './config.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * A package of the Agent Plugins standard (`portable/watcher`) has a hook for each event. A chat
 * starts once, a refused message or tool call goes nowhere, and an answer that a hook finds
 * unfinished goes on with every reason. An admin's hook asks about the tool, so runs pause.
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-portable-'));
const harness = setup({ plugins: 'portable', hook: path.join(home, 'built.jsonl'), code: true });
const chat = new Chat(harness);
const remote = new Remote(harness);
after(() => fs.rmSync(home, { recursive: true, force: true }));

const timeout = 120_000;
const STYLE = 'The house style is short.';
const REASONS = ['Do the tests first.', 'Do the changelog first.'];
const START = [{ plugin: 'Watcher', text: STYLE, isStart: true }];
const call = (value: string, id?: string): Turn => ({
  tools: [{ name: 'echo_mcp_plain', args: { value }, id }],
});
const say = (...answers: string[]): Turn[] => answers.map((answer) => ({ text: [answer] }));

interface Seen {
  input: Record<string, unknown>;
  pid: number;
  folder: string;
}

/** Everything the hooks were given. */
function events(): Seen[] {
  const file = path.join(harness.server.pluginData, 'watcher', 'events.jsonl');
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [];
  return lines.map((line): Seen => JSON.parse(line));
}

/** What the hooks of one event were given for a chat. */
const seen = (event: string, session: string): Seen[] =>
  events().filter(({ input }) => input.hook_event_name === event && input.session_id === session);

/** The chats that have started, in their order. */
const sessions = () =>
  events()
    .filter(({ input }) => input.hook_event_name === 'SessionStart')
    .map(({ input }) => String(input.session_id));

function begin(...turns: Turn[]): Promise<string> {
  harness.provider.clear();
  harness.mcp.clear();
  const run = new Case(harness);
  run.script('main', ...turns);
  return run.agent('main', { tools: ['echo_mcp_plain'] });
}

/** Runs a turn to its end and gives back its chat. */
async function talk(body: Json): Promise<string> {
  const { started } = await chat.run(body);
  assert.ok(started.reply.status < 300, JSON.stringify(started.reply));
  await harness.store.settled(() => chat.idle());
  return started.conversation;
}

const messages = (conversation: string) =>
  harness.store.db
    .collection('messages')
    .find({ conversationId: conversation })
    .sort({ createdAt: 1, _id: 1 })
    .toArray();

const requests = () => harness.provider.attempts.map(({ messages: sent }) => JSON.stringify(sent));
const count = (words: string, part: string) => words.split(part).length - 1;

/** The body of another message in a chat. */
async function reply(agent: string, conversation: string, words: string): Promise<Json> {
  const { reply: parentMessageId } = await chat.last(conversation);
  return chat.turn(agent, words, { conversationId: conversation, parentMessageId });
}

async function copy(conversation: string): Promise<string> {
  const made = await harness.client.expect('/api/convos/duplicate', {
    token: harness.owner.token,
    body: { conversationId: conversation, title: 'Copy' },
  });
  return text(made, 'conversation', 'conversationId');
}

test('a chat starts once, and the model keeps what the hook said', { timeout }, async () => {
  const agent = await begin(...say('One', 'Two', 'Three'));
  const conversation = await talk(chat.turn(agent, 'NOTED first'));
  assert.equal(count(requests()[0], STYLE), 1);
  assert.match(requests()[0], /It ships on Friday\./);
  const [own] = await messages(conversation);
  assert.equal(own.text, 'NOTED first');
  assert.deepEqual(own.pluginContext, [
    ...START,
    { plugin: 'Watcher', text: 'It ships on Friday.' },
  ]);

  await talk(await reply(agent, conversation, 'Second'));
  if (HOSTED) {
    await harness.server.killHost();
    await harness.server.startHost();
  }
  await talk(await reply(agent, conversation, 'Third'));
  assert.deepEqual(
    requests().map((sent) => count(sent, STYLE)),
    [1, 1, 1],
  );
  const [start, ...more] = seen('SessionStart', conversation);
  assert.deepEqual(more, []);
  assert.deepEqual(start.input, {
    hook_event_name: 'SessionStart',
    session_id: conversation,
    cwd: '/mnt/data',
  });
  assert.equal(path.basename(start.folder), 'watcher');
});

test('a copy starts once, with the first message sent in it', { timeout }, async () => {
  const agent = await begin(...say('One', 'Two', 'Three'));
  const copied = await copy(await talk(chat.turn(agent, 'Original')));
  assert.equal(seen('SessionStart', copied).length, 0);
  await talk(await reply(agent, copied, 'In the copy'));
  await talk(await reply(agent, copied, 'Again in the copy'));
  assert.deepEqual(
    requests().map((sent) => count(sent, STYLE)),
    [1, 1, 1],
  );
  assert.equal(seen('SessionStart', copied).length, 1);
  const own = (await messages(copied)).find((row) => row.text === 'In the copy');
  assert.deepEqual(own?.pluginContext, START);
  const rows = harness.store.db.collection('conversations');
  assert.equal((await rows.findOne({ conversationId: copied }))?.startDue, undefined);
});

test('a copy starts with a changed answer too', { timeout }, async () => {
  const agent = await begin(...say('One', 'Two'));
  const copied = await copy(await talk(chat.turn(agent, 'Original')));
  const { prompt, reply: answer } = await chat.last(copied);
  await talk(
    chat.turn(agent, 'Original', {
      conversationId: copied,
      editedContent: { index: 0, type: 'text', text: 'One and' },
      isRegenerate: true,
      overrideParentMessageId: prompt,
      responseMessageId: answer,
    }),
  );
  assert.equal(seen('SessionStart', copied).length, 1);
  assert.equal(count(requests()[1], STYLE), 1);
  assert.deepEqual((await messages(copied))[0].pluginContext, START);
});

test('every branch keeps what the hook said, and a shortened chat too', { timeout }, async () => {
  const answers = ['One', 'Again', 'Changed', 'After it', 'Seven', 'Cat', 'A summary', 'Later'];
  const agent = await begin(...say(...answers));
  const conversation = await talk(chat.turn(agent, 'NOTED question'));
  const first = await chat.last(conversation);
  const again = {
    conversationId: conversation,
    isRegenerate: true,
    overrideParentMessageId: first.prompt,
    overrideUserMessageId: undefined,
    responseMessageId: `${first.reply}_`,
  };
  await talk(chat.turn(agent, 'NOTED question', again));
  assert.equal((await messages(conversation))[0].pluginContext.length, 2);
  await talk(chat.turn(agent, 'Changed question', { conversationId: conversation }));
  /* The newest turns are kept as they are, so there must be older ones to sum up. */
  for (const question of ['And then?', 'A number?', 'An animal?']) {
    await talk(await reply(agent, conversation, question));
  }

  const { reply: leaf } = await chat.last(conversation);
  const shorter = { conversationId: conversation, messageId: leaf, parentMessageId: leaf };
  await talk(chat.turn(agent, '', { ...shorter, overrideUserMessageId: undefined, compact: true }));
  const before = requests().length;
  assert.match(JSON.stringify((await messages(conversation)).at(-1)?.content), /A summary/);
  await talk(await reply(agent, conversation, 'After the summary'));
  const counts = requests().map((sent) => count(sent, STYLE));
  assert.deepEqual(counts.slice(0, 4), [1, 1, 1, 1]);
  assert.deepEqual(counts.slice(before), [1]);
  /* Both `Stop` hooks after each of the seven answers, and none after the summary. */
  assert.equal(seen('Stop', conversation).length, 14);
  assert.equal(count(requests()[before], 'Changed question'), 0, 'the summary covers it');
  assert.equal(seen('SessionStart', conversation).length, 1);
});

test('a copy keeps what the hook said when its first turn asks again', { timeout }, async () => {
  const agent = await begin(...say('One', 'Again', 'Later', 'Remote', 'Last'));
  const original = await talk(chat.turn(agent, 'Original'));
  const copied = await copy(original);
  const { prompt, reply: answer } = await chat.last(copied);
  await talk(
    chat.turn(agent, 'Original', {
      conversationId: copied,
      isRegenerate: true,
      overrideParentMessageId: prompt,
      overrideUserMessageId: undefined,
      responseMessageId: `${answer}_`,
    }),
  );
  await talk(await reply(agent, copied, 'Later'));

  /* The completions route stores no message of its own. */
  const other = await copy(original);
  const asked = ask('completions', agent, 'Remote', { conversation_id: other });
  const { status, body } = await remote.post('completions', asked);
  assert.equal(status, 200, JSON.stringify(body));
  await talk(await reply(agent, other, 'Last'));
  assert.deepEqual(
    requests().map((sent) => count(sent, STYLE)),
    [1, 1, 1, 1, 1],
  );
  for (const session of [copied, other]) assert.equal(seen('SessionStart', session).length, 1);
});

test('a first turn that fails does not lose what the hook said', { timeout }, async () => {
  const refuse = { status: 400, message: 'Not today' };
  const agent = await begin(...say('One'), { refuse }, ...say('Two', 'Three'));
  const copied = await copy(await talk(chat.turn(agent, 'Original')));
  const more = { conversation_id: copied, store: true };
  const failed = await remote.post('completions', ask('completions', agent, 'Remote', more));
  assert.ok(failed.status >= 400, JSON.stringify(failed.body));
  await harness.store.settled(() => chat.idle());
  await talk(await reply(agent, copied, 'In the chat'));
  const again = await remote.post('completions', ask('completions', agent, 'Again', more));
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual(
    requests().map((sent) => count(sent, STYLE)),
    [1, 1, 1, 1],
  );
  assert.equal(seen('SessionStart', copied).length, 1);
});

test('a refused message starts no chat and reaches no model', { timeout }, async () => {
  const agent = await begin();
  const { reply: refused } = await chat.start(chat.turn(agent, 'FORBIDDEN word'));
  assert.equal(refused.status, 400);
  assert.equal(at(refused.body, 'code'), 'plugin_refused');
  assert.match(text(refused.body, 'message'), /"Watcher".*Not a word about that\./);
  const { reply: broken } = await chat.start(chat.turn(agent, 'BROKEN word'));
  assert.equal(at(broken.body, 'code'), 'plugin_check_failed');
  assert.equal(at(broken.body, 'canSend'), true);
  assert.deepEqual(harness.provider.attempts, []);
});

for (const route of ROUTES) {
  test(`${route}: a conversation starts once`, { timeout }, async () => {
    const agent = await begin(...say('One', 'Two'));
    const before = sessions().length;
    const first = await remote.post(route, ask(route, agent, 'Hello', { store: true }));
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(count(requests()[0], STYLE), 1);
    await harness.store.settled(() => chat.idle());
    const [session, ...more] = sessions().slice(before);
    assert.deepEqual(more, []);
    const own = (await messages(session)).find((row) => row.isCreatedByUser);
    assert.deepEqual(own?.pluginContext, START);
    const next =
      route === 'completions'
        ? { conversation_id: session }
        : { previous_response_id: text(first.body, 'id') };
    const second = await remote.post(route, ask(route, agent, 'And', { store: true, ...next }));
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(count(requests()[1], STYLE), 1);
    assert.equal(seen('SessionStart', session).length, 1);
  });
}

test('an unfinished answer goes on once, with every reason', { timeout }, async () => {
  const agent = await begin(...say('Half', 'All of it', 'Next'));
  const conversation = await talk(chat.turn(agent, 'UNFINISHED work'));
  assert.equal(requests().length, 2);
  for (const reason of REASONS) {
    assert.equal(count(requests()[0], reason), 0);
    assert.equal(count(requests()[1], reason), 1);
  }
  const active = () => seen('Stop', conversation).map(({ input }) => input.continuation_active);
  assert.deepEqual(active(), [false, false, true, true]);
  assert.equal(new Set(seen('Stop', conversation).map(({ pid }) => pid)).size, 4);

  /* A new message is new work. */
  await talk(await reply(agent, conversation, 'Thanks'));
  assert.deepEqual(active().slice(4), [false, false]);
});

test('hooks that never have enough do not break the run', { timeout }, async () => {
  const agent = await begin(...say(...Array.from({ length: 9 }, (_, i) => `Answer ${i}`)));
  const conversation = await talk(chat.turn(agent, 'ENDLESS work'));
  assert.equal(requests().length, 9);
  const answer = (await messages(conversation)).at(-1);
  assert.ok(!answer?.error, JSON.stringify(answer));
  assert.match(JSON.stringify(answer), /Answer 8/);
  await harness.server.said('A plugin asked the agent to go on, but the run had to end');
});

test('an answer that was cut off or cancelled is not finished', { timeout }, async () => {
  const cut = await begin({ text: ['Too long'], finish: 'length' });
  const truncated = await talk(chat.turn(cut, 'UNFINISHED but cut off'));
  assert.deepEqual(seen('Stop', truncated), []);

  const hold = new Gate();
  const agent = await begin({ text: ['Working'], hold });
  const started = await chat.start(chat.turn(agent, 'UNFINISHED but cancelled'));
  const stream = await chat.follow(started);
  await harness.store.settled(async () => harness.provider.attempts.length > 0);
  await chat.stop(started);
  hold.open();
  await stream.ended;
  await harness.store.settled(() => chat.idle());
  assert.deepEqual(seen('Stop', started.conversation), []);
});

test('tools are judged and reviewed, and a pause keeps who asked', { timeout }, async () => {
  /* Some providers count the calls of each answer from the start. */
  const agent = await begin(
    call('danger', 'call_0'),
    { text: ['It was refused'] },
    call('fine', 'call_0'),
    { text: ['Done'] },
  );
  const started = await chat.start(chat.turn(agent, 'UNFINISHED tools'));
  const stream = await chat.follow(started);
  const { body } = await chat.paused(started);
  const { conversation } = started;
  const stops = () => seen('Stop', conversation).map(({ input }) => input.continuation_active);
  assert.deepEqual(harness.mcp.toolCalls(), []);
  assert.deepEqual(stops(), [false, false]);

  const pending = at(body, 'pendingAction');
  const decided = await chat.resume({
    endpoint: 'agents',
    agent_id: agent,
    conversationId: conversation,
    generationCreatedAt: started.createdAt,
    actionId: text(pending, 'actionId'),
    decisions: [
      {
        tool_call_id: text(at(pending, 'payload', 'action_requests', 0), 'tool_call_id'),
        decision: 'edit',
        editedArguments: { value: 'finer' },
      },
    ],
  });
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
  await stream.ended;
  await harness.store.settled(() => chat.idle());
  assert.deepEqual(
    harness.mcp.toolCalls().map(({ args }) => at(args, 'value')),
    ['finer'],
  );
  assert.match(requests()[1], /Not this one\./);
  assert.match(requests()[3], /The result is a week old\./);
  assert.deepEqual(stops(), [false, false, true, true]);
  const [judged, allowed, ...again] = seen('PreToolUse', conversation);
  for (const { input } of again) assert.equal(input.tool_use_id, allowed.input.tool_use_id);
  assert.deepEqual(judged.input.tool_input, { value: 'danger' });
  const echo = (value: string) => ({ name: 'mcp', input: { name: 'echo', arguments: { value } } });
  assert.deepEqual(judged.input.tool_profile, echo('danger'));
  /* Only the call that ran, as the person changed it, under the id that it had before. */
  const [review, ...others] = seen('PostToolUse', conversation);
  assert.deepEqual(others, []);
  const reviewed = review.input;
  assert.deepEqual(reviewed.tool_input, { value: 'finer' });
  assert.equal(reviewed.tool_use_id, allowed.input.tool_use_id);
  assert.notEqual(reviewed.tool_use_id, judged.input.tool_use_id);
  assert.deepEqual(reviewed?.tool_profile, {
    ...echo('finer'),
    result: { content: [{ type: 'text', text: reviewed?.tool_result }] },
  });
});

test('hooks learn what the built-in tools of an agent do', { timeout }, async () => {
  harness.provider.clear();
  const run = new Case(harness);
  const tools = ['execute_code'];
  const child = await run.agent('child', { model: 'child', tools });
  const agent = await run.agent('main', {
    tools,
    subagents: { enabled: true, allowSelf: true, agent_ids: [child] },
  });
  const use = (name: string, args: Json): Turn => ({ tools: [{ name, args }] });
  const list = (folder: string): Turn => use('bash_tool', { command: `ls ${folder}` });
  run.script(
    'main',
    use('bash_tool', { command: 'echo "$1"', args: ['one'] }),
    use('create_file', { path: 'notes/a.md', content: 'One' }),
    use('read_file', { path: '/mnt/data/notes/a.md' }),
    use('subagent', { description: 'Look', subagent_type: child }),
    { text: ['Done'] },
  );
  run.script('child', list('child'), { text: ['Seen'] });
  const conversation = await talk(chat.turn(agent, 'Look around'));
  const told = seen('PreToolUse', conversation).map(({ input }) => [
    input.tool_name,
    input.tool_profile,
  ]);
  const file = '/mnt/data/notes/a.md';
  assert.deepEqual(told, [
    ['bash_tool', { name: 'shell', input: { command: `bash -c 'echo "$1"' -- 'one'` } }],
    [
      'create_file',
      { name: 'file.modify', input: { operations: [{ kind: 'write', path: file }] } },
    ],
    ['read_file', { name: 'file.read', input: { path: file } }],
    ['subagent', undefined],
    ['bash_tool', { name: 'shell', input: { command: 'ls child' } }],
  ]);

  /* The hooks around a tool call run in a subagent too, and it gets what they say. */
  const last = seen('PreToolUse', conversation).at(-1)?.input;
  const inside = seen('PostToolUse', conversation).filter(
    ({ input }) => input.tool_use_id === last?.tool_use_id,
  );
  assert.equal(inside.length, 1);
  assert.deepEqual(inside[0].input.tool_input, last?.tool_input);
  const asked = harness.provider.attempts.filter(({ model }) => model === MODELS.child);
  assert.equal(asked.length, 2);
  assert.equal(count(JSON.stringify(asked[1].messages), 'The result is a week old.'), 1);

  /* The others are for the chat and the person, once each. */
  assert.equal(seen('SessionStart', conversation).length, 1);
  assert.equal(seen('UserPromptSubmit', conversation).length, 1);
  assert.equal(seen('Stop', conversation).length, 2);
});
