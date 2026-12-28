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
