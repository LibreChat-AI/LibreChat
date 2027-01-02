import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ObjectId } from 'mongodb';
import type { Json } from './json.mts';
import { ask, over, received, Remote } from './remote.mts';
import { Case, setup } from './harness.mts';
import { BROWSER } from './client.mts';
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

/** Runs one turn to its end; `parent` is the reply it continues, `more` are fields to send. */
type Take = (agent: string, parent?: Turn, more?: Json) => Promise<Turn>;

async function stored(id: string): Promise<Turn> {
  const reply = await harness.store.db.collection('messages').findOne({ messageId: id });
  return { id, conversation: text(reply, 'conversationId') };
}

const respond =
  (mode: 'json' | 'stream' | 'background'): Take =>
  async (agent, parent, more) => {
    const body = ask('responses', agent, 'Go on', {
      ...more,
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
  'web chat': async (agent, parent, more) => {
    const extra: Json = {
      ...more,
      ...(parent && { conversationId: parent.conversation, parentMessageId: parent.id }),
    };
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

const guarded = { name: 'guarded_mcp_plain', args: { value: 'one' } };

/** Runs a turn that stops at a guarded call `stops` times and approves each one. */
type Approve = (options: {
  agent: string;
  stops: number;
  parent?: Turn;
  /** More fields for the request that starts the turn. */
  extra?: Json;
  /** Runs while the turn waits. */
  waiting?: () => Promise<unknown>;
}) => Promise<void>;

const approval = (pending: unknown) => ({
  actionId: text(pending, 'actionId'),
  decisions: [
    {
      tool_call_id: text(pending, 'payload', 'action_requests', 0, 'tool_call_id'),
      decision: 'approve',
    },
  ],
});

/** Waits until the turn asks for another approval than the last one. */
async function asked(read: () => Promise<unknown>, last: unknown): Promise<unknown> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const seen = await read();
    const pending = at(seen, 'pendingAction');
    if (pending != null && at(pending, 'actionId') !== at(last, 'actionId')) return pending;
    if (Date.now() > deadline) throw new Error(`Never paused: ${JSON.stringify(seen)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const APPROVED: Record<'web chat' | 'background responses', Approve> = {
  'web chat': async ({ agent, stops, parent, extra: more, waiting }) => {
    const extra: Json = {
      ...more,
      ...(parent && { conversationId: parent.conversation, parentMessageId: parent.id }),
    };
    const started = await chat.start(chat.turn(agent, 'Go on', extra));
    const stream = await chat.follow(started);
    let pending: unknown;
    for (let stop = 0; stop < stops; stop += 1) {
      pending = await asked(async () => (await chat.status(started.conversation)).body, pending);
      await waiting?.();
      const resumed = await chat.resume({
        endpoint: 'agents',
        agent_id: agent,
        conversationId: started.conversation,
        generationCreatedAt: started.createdAt,
        ...approval(pending),
      });
      assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    }
    await stream.ended;
    await harness.store.settled(() => chat.idle());
  },
  'background responses': async ({ agent, stops, parent, extra, waiting }) => {
    const body = ask('responses', agent, 'Go on', {
      ...extra,
      store: true,
      background: true,
      ...(parent && { previous_response_id: parent.id }),
    });
    const id = text((await remote.post('responses', body)).body, 'id');
    const path = `/api/agents/responses/${id}/review`;
    const { token } = harness.owner;
    let pending: unknown;
    for (let stop = 0; stop < stops; stop += 1) {
      pending = await asked(async () => (await harness.client.send(path, { token })).body, pending);
      await waiting?.();
      await harness.client.expect(path, { token, body: approval(pending) });
    }
    const { body: ended } = await remote.poll(id, over);
    assert.equal(at(ended, 'status'), 'completed', JSON.stringify(ended));
  },
};

for (const route of ['web chat', 'background responses'] as const) {
  test(`${route}: code finds the files that its turn made before each approval`, async () => {
    const current = begin();
    const agent = await current.agent('main', { tools: ['execute_code', 'guarded_mcp_plain'] });
    const [one, two] = [label(), label()];
    const before = (await harness.code.inputs()).length;
    current.script(
      'main',
      { tools: [write(one)] },
      { tools: [guarded] },
      { tools: [write(two)] },
      { tools: [guarded] },
      { tools: [read] },
      { text: ['Done'] },
    );

    await APPROVED[route]({ agent, stops: 2 });

    const inputs = (await harness.code.inputs()).slice(before).map((files) => files.sort());
    assert.deepEqual(inputs, [[], [named(one)], [named(one), named(two)].sort()]);
  });

  test(`${route}: an approved turn gets no files of another branch or owner`, async () => {
    const current = begin();
    const agent = await current.agent('main', { tools: ['execute_code', 'guarded_mcp_plain'] });
    const [one, two, three, four] = [label(), label(), label(), label()];

    const first = await take(current, ROUTES[route], write(one), agent);
    await take(current, ROUTES[route], write(two), agent, first.turn);
    const before = (await harness.code.inputs()).length;
    current.script(
      'main',
      { tools: [write(three)] },
      { tools: [write(four)] },
      { tools: [guarded] },
      { tools: [read] },
      { text: ['Done'] },
    );
    await APPROVED[route]({
      agent,
      stops: 1,
      parent: first.turn,
      waiting: () =>
        harness.store.db
          .collection('files')
          .updateMany({ filename: named(four) }, { $set: { user: new ObjectId() } }),
    });

    const inputs = (await harness.code.inputs()).slice(before);
    assert.deepEqual(inputs.at(-1)?.sort(), [named(one), named(three)].sort());
  });
}

/** Uploads a table as a person does, for a message to this agent. */
async function upload(agent: string): Promise<Json> {
  const form = new FormData();
  const id = randomUUID();
  const fields = { endpoint: 'agents', endpointType: '', file_id: id, message_file: 'true' };
  for (const [key, value] of Object.entries({ ...fields, agent_id: agent }))
    form.append(key, value);
  form.append('file', new Blob([TABLE], { type: 'text/csv' }), 'table.csv');
  const response = await fetch(`${harness.server.origin}/api/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${harness.owner.token}`, 'User-Agent': BROWSER },
    body: form,
  });
  const file = (await response.json()) as Json;
  assert.ok(response.ok, JSON.stringify(file));
  return { file_id: text(file, 'file_id'), filepath: text(file, 'filepath'), type: 'text/csv' };
}

const TABLE = 'a,b\n1,2\n';
const table = run('cat table.csv');
/** One message of an API request that names the files. */
const naming = (...ids: unknown[]): Json[] => [
  {
    role: 'user',
    content: [
      { type: 'input_text', text: 'Read it' },
      ...ids.map((file_id) => ({ type: 'input_file', file_id })),
    ],
  },
];
/** The same for Chat Completions. */
const attaching = (...ids: unknown[]): Json[] => [
  {
    role: 'user',
    content: [
      { type: 'text', text: 'Read it' },
      ...ids.map((file_id) => ({ type: 'file', file: { file_id } })),
    ],
  },
];

const NAMED: Record<string, (agent: string, file: Json) => Promise<unknown>> = {
  'web chat': (agent, file) => ROUTES['web chat'](agent, undefined, { files: [file] }),
  responses: (agent, file) => ROUTES.responses(agent, undefined, { input: naming(file.file_id) }),
  'streamed responses': (agent, file) =>
    ROUTES['streamed responses'](agent, undefined, { input: naming(file.file_id) }),
  'background responses': (agent, file) =>
    ROUTES['background responses'](agent, undefined, { input: naming(file.file_id) }),
  'chat completions': async (agent, file) => {
    const messages = attaching(file.file_id);
    const reply = await remote.post('completions', { model: agent, messages });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
  },
};

for (const [route, send] of Object.entries(NAMED)) {
  test(`${route}: code finds the file that the message names`, async () => {
    const current = begin();
    const agent = await current.agent('main', { tools: ['execute_code'] });
    const file = await upload(agent);
    const before = (await harness.code.inputs()).length;
    current.script('main', { tools: [table] }, { text: ['Done'] });
    await send(agent, file);

    assert.deepEqual((await harness.code.inputs()).slice(before), [['table.csv']]);
    /** The model reads the file at most once, and what the tool can open. */
    const read = JSON.stringify(harness.provider.attempts[0].messages);
    const data = Buffer.from(TABLE).toString('base64');
    assert.equal(read.split(data).length - 1, route === 'web chat' ? 0 : 1);
    assert.match(read, /\/mnt\/data\/table\.csv/);
  });
}

test('background responses: code finds the named file before and after an approval', async () => {
  const current = begin();
  const agent = await current.agent('main', { tools: ['execute_code', 'guarded_mcp_plain'] });
  const file = await upload(agent);
  const before = (await harness.code.inputs()).length;
  current.script(
    'main',
    { tools: [table] },
    { tools: [guarded] },
    { tools: [table] },
    { text: ['Done'] },
  );
  await APPROVED['background responses']({
    agent,
    stops: 1,
    extra: { input: naming(file.file_id) },
  });
  assert.deepEqual((await harness.code.inputs()).slice(before), [['table.csv'], ['table.csv']]);
});

/** Ways a file is gone for its person while the turn waits. */
const GONE: Record<string, (file: Json) => Promise<unknown>> = {
  'in Trash': ({ file_id }) =>
    harness.client.expect(`/api/files/trash/${file_id}`, {
      method: 'POST',
      token: harness.owner.token,
    }),
  deleted: ({ file_id, filepath }) =>
    harness.client.expect('/api/files', {
      method: 'DELETE',
      token: harness.owner.token,
      body: { files: [{ file_id, filepath }] },
    }),
  'no longer theirs': ({ file_id }) =>
    harness.store.db.collection('files').updateOne({ file_id }, { $set: { user: new ObjectId() } }),
  'left out of the chat': async ({ file_id }) => {
    const chats = harness.store.db.collection('conversations');
    const chat = await chats.findOne({}, { sort: { createdAt: -1 } });
    await harness.client.expect(`/api/convos/${text(chat, 'conversationId')}/files/exclusion`, {
      token: harness.owner.token,
      body: { fileIds: [file_id], excluded: true },
    });
  },
};

const UNAVAILABLE = '{"type":"file_unavailable"}';

for (const [name, remove] of Object.entries(GONE)) {
  for (const when of ['this', 'an earlier'] as const) {
    test(`web chat: a turn that waited ends when a file of ${when} message is ${name}`, async () => {
      const current = begin();
      const agent = await current.agent('main', { tools: ['execute_code', 'guarded_mcp_plain'] });
      const file = await upload(agent);
      const files: Json = { files: [file] };
      let parent: Turn | undefined;
      if (when === 'an earlier') {
        current.script('main', { text: ['Seen'] });
        parent = await ROUTES['web chat'](agent, undefined, files);
      }
      const before = harness.provider.attempts.length;
      await harness.store.mark();
      harness.mcp.clear();
      current.script('main', { tools: [guarded] });
      await APPROVED['web chat']({
        agent,
        stops: 1,
        parent,
        ...(!parent && { extra: files }),
        waiting: () => remove(file),
      });

      assert.equal(harness.provider.attempts.length, before + 1, 'the model is not asked again');
      assert.deepEqual(harness.mcp.toolCalls(), [], 'what was approved did not run');
      assert.equal((await harness.store.fresh('transactions')).length, 2, 'one call was charged');
      const reply = await harness.store.db
        .collection('messages')
        .findOne({ isCreatedByUser: false }, { sort: { createdAt: -1 } });
      const parts = ((reply?.content ?? []) as Json[]).filter((part) => part != null);
      assert.deepEqual(parts.at(-1), { type: 'error', error: UNAVAILABLE });
      const call = at(parts[0], 'tool_call');
      assert.match(text(call, 'output'), /^Blocked: /);
      assert.equal(at(call, 'awaitingApproval'), undefined);
      assert.equal(reply?.unfinished, false);

      current.script('main', { text: ['Without it'] });
      await ROUTES['web chat'](agent, {
        conversation: text(reply, 'conversationId'),
        id: text(reply, 'messageId'),
      });
      assert.equal(harness.provider.attempts.length, before + 2, 'the chat goes on');
    });
  }

  for (const when of ['this', 'an earlier', 'an earlier web chat'] as const) {
    test(`background responses: a turn that waited ends when a file of ${when} message is ${name}`, async () => {
      const current = begin();
      const agent = await current.agent('main', { tools: ['execute_code', 'guarded_mcp_plain'] });
      const file = await upload(agent);
      const input: Json = { input: naming(file.file_id) };
      let parent: Turn | undefined;
      if (when !== 'this') {
        current.script('main', { text: ['Seen'] });
        parent =
          when === 'an earlier'
            ? await ROUTES['background responses'](agent, undefined, input)
            : await ROUTES['web chat'](agent, undefined, { files: [file] });
      }
      const before = harness.provider.attempts.length;
      harness.mcp.clear();
      current.script('main', { tools: [guarded] });
      const body = ask('responses', agent, 'Go on', {
        ...(!parent && input),
        ...(parent && { previous_response_id: parent.id }),
        store: true,
        background: true,
      });
      const id = text((await remote.post('responses', body)).body, 'id');
      const path = `/api/agents/responses/${id}/review`;
      const { token } = harness.owner;
      const pending = await asked(
        async () => (await harness.client.send(path, { token })).body,
        undefined,
      );
      await remove(file);
      await harness.client.expect(path, { token, body: approval(pending) });
      const { body: ended } = await remote.poll(id, over);

      assert.equal(at(ended, 'status'), 'failed');
      assert.equal(at(ended, 'error', 'code'), 'file_unavailable');
      assert.doesNotMatch(JSON.stringify(at(ended, 'error')), new RegExp(`table|${file.file_id}`));
      assert.equal(harness.provider.attempts.length, before + 1, 'the model is not asked again');
      assert.deepEqual(harness.mcp.toolCalls(), [], 'what was approved did not run');

      const messages = harness.store.db.collection('messages');
      let reply = await messages.findOne({ messageId: id });
      await harness.store.settled(async () => {
        reply = await messages.findOne({ messageId: id });
        return reply?.finish_reason === 'failed';
      });
      assert.deepEqual(reply?.content, [{ type: 'error', error: UNAVAILABLE }]);
      assert.equal(reply?.unfinished, false);

      current.script('main', { text: ['Without it'] });
      await ROUTES['web chat'](agent, { conversation: text(reply, 'conversationId'), id });
      assert.equal(harness.provider.attempts.length, before + 2, 'the chat goes on');
    });
  }
}

for (const route of ['web chat', 'background responses'] as const) {
  for (const [name, remove] of Object.entries(GONE)) {
    test(`${route}: a file that was ${name} before the turn began ends nothing`, async () => {
      const current = begin();
      const agent = await current.agent('main', { tools: ['execute_code', 'guarded_mcp_plain'] });
      const file = await upload(agent);
      current.script('main', { text: ['Seen'] });
      const parent = await ROUTES['web chat'](agent, undefined, { files: [file] });
      await remove(file);
      const before = harness.provider.attempts.length;
      current.script('main', { tools: [guarded] }, { text: ['Done'] });
      await APPROVED[route]({ agent, stops: 1, parent });
      assert.equal(harness.provider.attempts.length, before + 2, 'the model went on');
      const reply = await harness.store.db
        .collection('messages')
        .findOne({ isCreatedByUser: false }, { sort: { createdAt: -1 } });
      const parts = ((reply?.content ?? []) as Json[]).filter((part) => part != null);
      assert.deepEqual(parts.at(-1), { type: 'text', text: 'Done' });
    });
  }
}

/** What people see of the file that a question names, wherever its chat can be read. */
interface Views {
  /** For its owner, as stored. */
  own: Json[];
  /** Behind a shared link, and in a project the chat is shared with. */
  link: Json[];
  project: Json[];
  /** How the link and the project answer a request for the file itself. */
  opens: number[];
}

const carried = (messages: unknown): Json[] =>
  (messages as Json[]).flatMap(({ files }) => (files as Json[] | undefined) ?? []);

async function view(conversation: string, change?: () => Promise<unknown>): Promise<Views> {
  const { client, owner } = harness;
  const { token } = owner;
  const own = carried(await client.expect(`/api/messages/${conversation}`, { token }));
  const shared = await client.expect(`/api/share/${conversation}`, { token, body: {} });
  const link = `/api/share/${text(shared, 'shareId')}`;
  const project = await client.expect('/api/projects', { token, body: { name: label() } });
  const chats = `/api/projects/${text(project, '_id')}/chats`;
  const body = { conversationId: conversation };
  const place = { projectId: text(project, '_id') };
  await client.expect(`/api/projects/conversations/${conversation}`, {
    token,
    method: 'PUT',
    body: place,
  });
  const added = await client.expect(chats, { token, method: 'PUT', body });
  const chatPath = `${chats}/${text(added, 'chatId')}`;
  const views = {
    own,
    link: carried(at(await client.expect(link, { token }), 'messages')),
    project: carried(at(await client.expect(chatPath, { token }), 'messages')),
  };
  await change?.();
  const { file_id } = own[0];
  const opens = [`${link}/files/${file_id}`, `${chatPath}/files/${file_id}`].map(
    async (path) => (await client.send(path, { token })).status,
  );
  return { ...views, opens: await Promise.all(opens) };
}

/** The file as a reader sees it: which one, and whether its address is that of the shared chat. */
const shown = (files: Json[]) =>
  files.map(({ file_id, filename, type, bytes, filepath }) => ({
    filename,
    type,
    bytes,
    routed: String(filepath).endsWith(`/files/${file_id}`),
  }));

const ASKED = ['responses', 'streamed responses', 'background responses'];

test('a stored question shows its file as one of the web chat does', async () => {
  const { token } = harness.owner;
  const seen: Record<string, unknown> = {};
  for (const route of ['web chat', ...ASKED]) {
    const current = begin();
    const agent = await current.agent('main');
    const file = await upload(agent);
    current.script('main', { text: ['Done'] });
    const extra = route === 'web chat' ? { files: [file] } : { input: naming(file.file_id) };
    const { conversation } = await ROUTES[route](agent, undefined, extra);
    const { own, link, project, opens } = await view(conversation);
    assert.deepEqual(
      own.map(({ file_id }) => file_id),
      [file.file_id],
    );
    if (route !== 'web chat') {
      assert.deepEqual(Object.keys(own[0]).sort(), [
        'bytes',
        'file_id',
        'filename',
        'llmDeliveryPath',
        'parts',
        'type',
      ]);
      /** Copies keep the place beside the file, and the text that it points at. */
      for (const { parts } of [own[0], link[0], project[0]]) assert.deepEqual(parts, [1], route);
    }
    /** Deleted, it is gone from the shared chats too; the question still names it. */
    const files = [{ file_id: file.file_id, filepath: file.filepath }];
    await harness.client.expect('/api/files', { token, method: 'DELETE', body: { files } });
    const left = await harness.client.expect(`/api/messages/${conversation}`, { token });
    seen[route] = {
      own: own.map(({ filename, type, bytes }) => ({ filename, type, bytes })),
      link: shown(link),
      project: shown(project),
      opens,
      left: carried(left).map(({ filename }) => filename),
    };
  }
  for (const route of ASKED) assert.deepEqual(seen[route], seen['web chat'], route);
});

for (const route of ASKED) {
  test(`${route}: later turns find the file that a question named`, async () => {
    const current = begin();
    const agent = await current.agent('main', { tools: ['execute_code'] });
    const file = await upload(agent);
    current.script('main', { text: ['Done'] });
    const first = await ROUTES[route](agent, undefined, { input: naming(file.file_id) });
    for (const next of [route, 'web chat']) {
      const { files } = await take(current, ROUTES[next], table, agent, first);
      assert.deepEqual(files, ['table.csv'], next);
    }
  });
}

test('nothing in the database but the question names the file of an API request', async () => {
  for (const route of ASKED) {
    const current = begin();
    const agent = await current.agent('main');
    const file = await upload(agent);
    current.script('main', { text: ['Done'] });
    await ROUTES[route](agent, undefined, { input: naming(file.file_id) });
    const { db } = harness.store;
    const holders: string[] = [];
    for (const { name } of await db.listCollections().toArray()) {
      if (name === 'files' || name.startsWith('system.')) continue;
      const rows = await db.collection(name).find().toArray();
      const holds = rows.filter((row) => JSON.stringify(row).includes(String(file.file_id)));
      holders.push(...holds.map((row) => `${name}: ${row.isCreatedByUser}`));
    }
    assert.deepEqual(holders, ['messages: true'], route);
  }
});

test('a request that is not to be stored leaves no question', async () => {
  const current = begin();
  const agent = await current.agent('main');
  const file = await upload(agent);
  current.script('main', { text: ['Done'] });
  const messages = harness.store.db.collection('messages');
  const before = await messages.countDocuments();
  const body = { model: agent, input: naming(file.file_id), store: false };
  const reply = await remote.post('responses', body);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(await messages.countDocuments(), before);
  assert.equal(await messages.countDocuments({ 'files.file_id': file.file_id }), 0);
});

const NOT_FOUND = { responses: 'File not found.', completions: 'File not found.' };
const SMALLER = 'Remove some attachments or use smaller files and try again.';
const COUNT = `This turn exceeds the configured attachment count limit (11 > 10). ${SMALLER}`;
interface Refusal {
  change?: Json;
  count?: number;
  status: number;
  says: Record<'responses' | 'completions', string>;
}
/** Files that a request may not use, and what it is told, whatever tools the agent has. */
const REFUSED: Record<string, Refusal> = {
  missing: { status: 404, says: NOT_FOUND },
  "someone else's": { change: { user: new ObjectId() }, status: 404, says: NOT_FOUND },
  expired: { change: { expiredAt: new Date(0) }, status: 404, says: NOT_FOUND },
  'one of too many': {
    count: 11,
    status: 413,
    says: { responses: COUNT, completions: COUNT },
  },
  'too large': {
    change: { bytes: 600 * 1024 * 1024 },
    status: 413,
    says: {
      responses: 'Document inputs exceed the configured size limit.',
      completions: `This turn exceeds the configured total attachment size limit (629145600 > 134217728). ${SMALLER}`,
    },
  },
};

for (const [name, { change, count = 1, status, says }] of Object.entries(REFUSED)) {
  test(`a file that is ${name} is refused with and without a code tool`, async () => {
    const files = harness.store.db.collection('files');
    for (const tools of [['execute_code'], []]) {
      const current = begin();
      const agent = await current.agent('main', { tools });
      const { file_id } = name === 'missing' ? { file_id: randomUUID() } : await upload(agent);
      if (change) await files.updateOne({ file_id }, { $set: change });
      const ids = Array.from({ length: count }, () => file_id);
      const before = (await harness.code.inputs()).length;
      const requests = {
        responses: { model: agent, input: naming(...ids) },
        completions: { model: agent, messages: attaching(...ids) },
      } as const;
      for (const route of ['responses', 'completions'] as const) {
        const reply = await remote.post(route, requests[route]);
        assert.equal(reply.status, status);
        assert.equal(text(reply.body, 'error', 'message'), says[route]);
      }
      assert.equal(harness.provider.attempts.length, 0);
      const messages = harness.store.db.collection('messages');
      assert.equal(await messages.countDocuments({ 'files.file_id': file_id }), 0);
      assert.equal((await harness.code.inputs()).length, before);
    }
  });
}

/** Makes a skill; with a script, its files are what the code tool is given once it is loaded. */
async function skill(body: string, script?: string): Promise<{ id: string; name: string }> {
  const name = `golden-${label()}`;
  const { token } = harness.owner;
  const made = await harness.client.expect('/api/skills', {
    token,
    body: { name, description: 'How to greet', body },
  });
  const id = text(made, '_id');
  if (script) {
    const form = new FormData();
    form.set('relativePath', script);
    form.set('file', new Blob(['echo hi']), 'run.sh');
    const { origin } = harness.server;
    const added = await fetch(`${origin}/api/skills/${id}/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'Mozilla/5.0 Chrome/140.0.0.0' },
      body: form,
    });
    assert.ok(added.ok, `${added.status} ${await added.text()}`);
  }
  return { id, name };
}

for (const [route, turn] of Object.entries(ROUTES)) {
  test(`${route}: code finds the files of a skill that an earlier turn called`, async () => {
    const current = begin();
    const called = await skill('Greet twice.', 'scripts/called.sh');
    const agent = await current.agent('main', {
      tools: ['execute_code'],
      skills_enabled: true,
      skills: [called.id],
    });
    current.script(
      'main',
      { tools: [{ name: 'skill', args: { skillName: called.name } }] },
      { text: ['Done'] },
    );
    const first = await turn(agent);
    const second = await take(current, turn, read, agent, first);

    assert.deepEqual(second.files, ['SKILL.md', 'called.sh']);
  });
}

const ALWAYS = '---\nalways-apply: true\n---\n\n';

for (const route of ['web chat', 'background responses'] as const) {
  test(`${route}: code finds the files of the turn's skills after an approval`, async () => {
    const current = begin();
    const called = await skill('Greet twice.', 'scripts/called.sh');
    const always = await skill(`${ALWAYS}Greet softly.`, 'scripts/always.sh');
    const picked = await skill('Greet slowly.', 'scripts/picked.sh');
    const agent = await current.agent('main', {
      tools: ['execute_code', 'guarded_mcp_plain'],
      skills_enabled: true,
      skills: [called.id, always.id, picked.id],
    });
    const before = (await harness.code.inputs()).length;
    current.script(
      'main',
      { tools: [{ name: 'skill', args: { skillName: called.name } }] },
      { tools: [read] },
      { tools: [guarded] },
      { tools: [read] },
      { text: ['Done'] },
    );

    await APPROVED[route]({ agent, stops: 1, extra: { manualSkills: [picked.name] } });

    const [first, second] = (await harness.code.inputs())
      .slice(before)
      .map((files) => files.sort());
    assert.deepEqual(first, ['SKILL.md', 'always.sh', 'called.sh', 'picked.sh']);
    assert.deepEqual(second, first);
  });

  test(`${route}: a skill that the turn wrote can be used after two approvals`, async () => {
    const current = begin();
    const listed = await skill('Greet twice.');
    const agent = await current.agent('main', {
      tools: ['guarded_mcp_plain'],
      skills_enabled: true,
      skills: [listed.id],
    });
    const name = `golden-${label()}`;
    const content = `---\nname: ${name}\ndescription: How to leave\n---\n\nWave three times.`;
    current.script(
      'main',
      {
        tools: [
          {
            name: 'create_file',
            args: { path: `skills/${name}/SKILL.md`, content, title: 'Write' },
          },
        ],
      },
      { tools: [guarded] },
      { tools: [guarded] },
      { tools: [{ name: 'skill', args: { skillName: name } }] },
      { text: ['Done'] },
    );

    await APPROVED[route]({ agent, stops: 2 });

    const { messages } = harness.provider.attempts.at(-1) ?? assert.fail('The model was asked');
    const results = messages.filter((message) => at(message, 'role') === 'tool');
    assert.doesNotMatch(JSON.stringify(results.at(-1)), /not found|not available|error/i);
    assert.match(JSON.stringify(messages.slice(messages.indexOf(results[2]))), /Wave three times/);
  });
}

test('background responses: what the owner stops allowing is gone after an approval', async () => {
  const current = begin();
  const agent = await current.agent('main', {
    tools: ['guarded_mcp_plain'],
    instructions: 'Be brief.',
    model_parameters: { temperature: 0.2 },
  });
  current.script('main', { tools: [guarded] }, { text: ['Done'] });
  const message = (role: string, content: string) => ({ type: 'message', role, content });

  await APPROVED['background responses']({
    agent,
    stops: 1,
    extra: {
      temperature: 0.9,
      instructions: 'Answer in French.',
      input: [message('system', 'Use rhymes.'), message('user', 'Go on')],
    },
    waiting: () =>
      current.change(agent, { allow_parameter_overrides: false, allow_caller_instructions: false }),
  });

  const { attempts, temperatures } = harness.provider;
  const system = attempts.map(({ messages }) =>
    JSON.stringify(messages.filter((sent) => at(sent, 'role') === 'system')),
  );
  assert.deepEqual(temperatures, [0.9, 0.2]);
  assert.match(system[0], /Be brief.*Answer in French.*Use rhymes/);
  assert.match(system[1], /Be brief/);
  assert.doesNotMatch(system[1], /French|rhymes/);
});

const edits: Array<[string, (path: string) => Json]> = [
  ['read_file', (path) => ({ path })],
  ['create_file', (path) => ({ path, content: 'new', overwrite: true })],
  ['edit_file', (path) => ({ path, old_text: 'old', new_text: 'new' })],
];

for (const [name, args] of edits) {
  test(`Stop ends the read of ${name}`, { timeout: 60_000 }, async () => {
    const current = begin();
    const agent = await current.agent('main', { tools: ['execute_code'] });
    const id = label();
    /* The code service takes this long to answer. */
    const path = `/mnt/data/${id}-E2E_TAKES:10000.md`;
    current.script('main', { tools: [{ name, args: args(path) }] }, { text: ['Done'] });
    const reads = async () => (await harness.code.runs()).filter(({ code }) => code.includes(id));
    const until = async (ready: () => Promise<boolean>) => {
      while (!(await ready())) await new Promise((resolve) => setTimeout(resolve, 25));
    };

    const started = await chat.start(chat.turn(agent, 'Go on'));
    const stream = await chat.follow(started);
    await until(async () => (await reads()).length > 0);
    const begun = performance.now();
    await chat.stop(started);
    await until(async () => (await reads())[0].ended != null);

    assert.equal((await reads())[0].ended, 'dropped');
    assert.ok(performance.now() - begun < 5_000, 'the read ended before the service answered');
    await stream.ended;
    await harness.store.settled(() => chat.idle());
    assert.equal((await reads()).length, 1, 'nothing was written after the stop');
  });
}
