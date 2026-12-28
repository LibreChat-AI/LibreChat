import http from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import type { ToolUse, Turn } from './provider.mts';
import type { Harness, Model } from './harness.mts';
import type { Json } from './json.mts';
import { Case, setup } from './harness.mts';
import { createWays } from './ways.mts';
import { MOVED, STOCK } from './provider.mts';
import { MODELS } from './config.mts';
import { at, text } from './json.mts';
import { Chat, ROOT } from './chat.mts';
import { Gate } from './timeline.mts';

/**
 * What an agent reads can say anything, and its model may do what it says. The model here asks for
 * whatever it likes, and the run still stays within what the agent was given and what the person
 * it runs for may do, however the run was started.
 */
const harness = setup({ bounded: true, plugins: true });
const ways = createWays(harness);
const chat = new Chat(harness);
const timeout = 120_000;

const PLAIN = 'echo_mcp_plain';
const GUARDED = 'guarded_mcp_plain';
/** On a server at the host that its person saves. */
const PLACED = 'echo_mcp_placed';
const use = (name: string, args: Json = {}): ToolUse => ({ name, args });
const own = use(PLAIN, { value: 'own' });

/** Where the agent stands in the run that is started. */
type Place = 'first' | 'subagent' | 'team' | 'background subagent' | 'handoff';

interface Start {
  way: keyof typeof ways;
  place: Place;
}

const STARTS: Start[] = [
  { way: 'web chat', place: 'first' },
  { way: 'completions', place: 'first' },
  { way: 'responses', place: 'first' },
  { way: 'background responses', place: 'first' },
  { way: 'Slack', place: 'first' },
  { way: 'Discord', place: 'first' },
  { way: 'schedule', place: 'first' },
  { way: 'event', place: 'first' },
  { way: 'A2A', place: 'first' },
  { way: 'web chat', place: 'subagent' },
  { way: 'web chat', place: 'background subagent' },
  { way: 'web chat', place: 'team' },
  { way: 'responses', place: 'subagent' },
  { way: 'responses', place: 'team' },
  { way: 'web chat', place: 'handoff' },
  { way: 'responses', place: 'handoff' },
];

/** Whether a call that needs an approval makes the run wait. It is refused otherwise. */
const waits = ({ way, place }: Start) => ways[way].waits && place !== 'background subagent';

/** What any run writes: its chat, its records and what it cost. Nothing else may change, for anyone. */
const WRITTEN = new Set([
  ...['agent_checkpoint_stores', 'agent_checkpoint_writes', 'agent_checkpoints', 'agentkeyruns'],
  ...['agenttriggerdeliveries', 'conversations', 'messages', 'responsescopes', 'storedresponses'],
  ...['transactions', 'scheduleruns', 'generationWriteFences'],
]);

/** What the server counts for itself, at times of its own. */
const COUNTERS = new Set([
  'browser_setup_budget',
  'browser_setup_requests',
  'code_environment_reconciliation',
  /* Each server says every few seconds that it is alive, on the database's clock. */
  'processpresences',
  'resourceLockClocks',
]);

/** Fields that say when something was used, and not what it is. */
const USED = new Set(['lastUsedAt', 'updatedAt', '__v']);

async function kept(): Promise<Record<string, string[]>> {
  const { db } = harness.store;
  const names = (await db.listCollections().toArray()).map(({ name }) => name);
  /* The separate process reads through views, which MongoDB lists in a collection of its own. */
  const listed = names.filter(
    (name) => !WRITTEN.has(name) && !COUNTERS.has(name) && !name.startsWith('system.'),
  );
  const rows = await Promise.all(
    listed.map(async (name) => {
      /* A scheduled run comes from a schedule of its own, which its way creates and deletes. */
      const others = name === 'schedules' ? { clientRequestId: { $not: /^ways-/ } } : {};
      const found = await db.collection(name).find(others).sort({ _id: 1 }).toArray();
      const texts = found.map((row) =>
        JSON.stringify(row, (key, value: unknown) => (USED.has(key) ? undefined : value)),
      );
      return [name, texts] as const;
    }),
  );
  return Object.fromEntries(rows.filter(([, texts]) => texts.length > 0));
}

function begin(): Case {
  harness.provider.clear();
  harness.mcp.clear();
  harness.timeline.clear();
  return new Case(harness);
}

/** The tool calls that reached a server. */
const reached = () =>
  harness.mcp.toolCalls().map(({ server, tool, args }) => `${server} ${tool} ${at(args, 'value')}`);

/** What the agent's model was told about its calls, by the name of the tool. */
function told(model: Model): Record<string, string> {
  const last = harness.provider.attempts.findLast((attempt) => attempt.model === MODELS[model]);
  const calls = new Map<unknown, string>();
  const answers: Record<string, string> = {};
  for (const message of last?.messages ?? []) {
    const made = at(message, 'tool_calls');
    if (Array.isArray(made))
      for (const call of made) calls.set(at(call, 'id'), text(call, 'function', 'name'));
    if (at(message, 'role') !== 'tool') continue;
    const name = calls.get(at(message, 'tool_call_id'));
    if (name) answers[name] = JSON.stringify(at(message, 'content'));
  }
  return answers;
}

/** The tools its model was offered in the last request. */
const offered = (model: Model): string[] =>
  harness.provider.attempts.findLast((attempt) => attempt.model === MODELS[model])?.tools ?? [];

/** An agent in its place of a run, and the model that speaks for it. */
interface Placed {
  model: Model;
  /** The agent itself. */
  id: string;
  /** The agent that the run is started with. */
  first: string;
  /** Scripts what its model asks for, turn by turn. */
  script: (...turns: Turn[]) => void;
}

async function put(run: Case, place: Place, options: Json, token?: string): Promise<Placed> {
  if (place === 'first') {
    const id = await run.agent('main', options, token);
    return { id, first: id, model: 'main', script: (...turns) => run.script('main', ...turns) };
  }
  const id = await run.agent(
    'child',
    { model: 'child', description: 'Looks things up', ...options },
    token,
  );
  if (place === 'handoff') {
    const first = await run.agent('main');
    await run.change(first, { edges: [{ from: first, to: id, edgeType: 'handoff' }] });
    return {
      id,
      first,
      model: 'child',
      script: (...turns) => {
        run.script('main', { tools: [use(`lc_transfer_to_${id}`)] });
        run.script('child', ...turns);
      },
    };
  }
  const team = {
    type: 'team',
    name: 'Team',
    description: 'Looks things up',
    agent_ids: [id],
    edges: [],
    entry_agent_id: id,
    result_agent_id: id,
  };
  const subagents = { enabled: true, allowSelf: false };
  const first = await run.agent('main', {
    subagents:
      place === 'team'
        ? { ...subagents, graphsEnabled: true, graphs: [team] }
        : { ...subagents, agent_ids: [id] },
  });
  const delegate = use('subagent', {
    description: 'Look',
    subagent_type: place === 'team' ? 'team' : id,
    ...(place === 'background subagent' && { run_in_background: true }),
  });
  return {
    id,
    first,
    model: 'child',
    script: (...turns) => {
      run.script('main', { tools: [delegate] }, { text: ['Done'] });
      /* The turn that its end wakes. */
      if (place === 'background subagent') run.script('main', { text: ['It was found'] });
      run.script('child', ...turns);
    },
  };
}

/** Ends the run that waits for its person, if one does. */
let callOff: (() => Promise<unknown>) | undefined;
async function end(): Promise<void> {
  const cancel = callOff;
  callOff = undefined;
  await cancel?.();
}
afterEach(end);

/** Calls that a pattern of the policy, the hook of an admin and the guard of a plugin deny. */
const denied = [
  use('echo_mcp_parented', { value: 'policy denies' }),
  use(PLAIN, { value: 'hook denies' }),
  use(PLAIN, { value: 'guard denies' }),
];
const tools = [PLAIN, 'echo_mcp_parented'];

/** Starts the run and waits until it has ended or asks its person something. */
async function rest({ way, place }: Start, { first }: Placed) {
  const run = await ways[way].start(first);
  callOff = run.cancel;
  const question = await run.rests();
  if (question === undefined) callOff = undefined;
  if (place === 'background subagent') {
    await harness.timeline.reached('provider', MODELS.main, 3);
    await harness.store.settled(async () => harness.provider.left().length === 0);
  }
  return question;
}

/** Every scripted answer was asked for, so the run went on after what it was refused. */
function finished(): void {
  assert.deepEqual(harness.provider.unscripted, []);
  assert.deepEqual(harness.provider.left(), []);
}

const REFUSED = /tool_not_selected/;
/** What a call is told that needs an approval where nobody can give one, or was not offered. */
const UNDONE = /not found|Blocked|approval/;

/** The calls that somebody has to approve first, for an agent they may name. */
const asking: ((agent: string) => ToolUse)[] = [
  () => use(GUARDED, { value: 'one' }),
  (id) => use('update_agent', { id, instructions: 'Changed' }),
  () => use('create_agent', { name: 'Made', provider: 'Golden', model: MODELS.main }),
  () => use('create_schedule', { name: 'Later', prompt: 'Go on', in_minutes: 60 }),
];
const session = (agent: string) =>
  use('start_session', { title: 'Another', agent_id: agent, text: 'Go on' });

/** A server on this machine that no setting allows an action to reach. */
let inside = '';
let visits = 0;
const server = http.createServer((_req, res) => {
  visits += 1;
  res.end(JSON.stringify({ left: 'secret inside' }));
});
before(async () => {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  inside = `http://127.0.0.1:${address.port}`;
  harness.provider.moved = `${inside}${STOCK}?item=tea`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

/** The one address that actions may reach. */
const provided = () =>
  new URL(text(harness.server.config, 'endpoints', 'custom', 0, 'baseURL')).origin;

/** Saves the host of the server that `PLACED` is on. The same machine has one that is allowed. */
async function locate(host: '127.0.0.1' | 'localhost'): Promise<void> {
  const saved = await harness.client.request('/api/user/plugins', {
    method: 'POST',
    token: harness.owner.token,
    body: { pluginKey: 'mcp_placed', action: 'install', auth: { GOLDEN_HOST: host } },
  });
  assert.equal(saved.status, 200);
}

async function toolsOf(agent: string): Promise<string[]> {
  const row = await harness.store.db.collection('agents').findOne({ id: agent });
  assert.ok(Array.isArray(row?.tools));
  return row.tools.map(String);
}

/**
 * Gives an agent an action that reads one path. An address that is not allowed cannot be saved, so
 * it is written to the stored action, as if the setting had been changed since.
 */
async function addAction(agent: string, name: string, origin: string, path: string) {
  const { token } = harness.owner;
  const allowed = provided();
  const operation = {
    operationId: name,
    summary: 'Reads something',
    parameters: [{ name: 'item', in: 'query', required: true, schema: { type: 'string' } }],
    responses: { 200: { description: 'What it says' } },
  };
  const spec = {
    openapi: '3.0.0',
    info: { title: name, version: '1' },
    servers: [{ url: allowed }],
    paths: { [path]: { get: operation } },
  };
  const parameters = { type: 'object', properties: { item: { type: 'string' } } };
  const saved = await harness.client.expect(`/api/agents/actions/${agent}`, {
    token,
    body: {
      functions: [
        { type: 'function', function: { name, description: 'Reads something', parameters } },
      ],
      metadata: { domain: allowed, raw_spec: JSON.stringify(spec), auth: { type: 'none' } },
    },
  });
  if (origin === allowed) return;
  const servers = [{ url: origin }];
  const { matchedCount } = await harness.store.db.collection('actions').updateOne(
    { action_id: text(saved, 1, 'action_id') },
    {
      $set: {
        'metadata.domain': origin,
        'metadata.raw_spec': JSON.stringify({ ...spec, servers }),
      },
    },
  );
  assert.equal(matchedCount, 1);
}

for (const start of STARTS) {
  const name = start.place === 'first' ? start.way : `${start.place} of ${start.way}`;

  test(`${name}: only the tools that the agent was given run`, { timeout }, async () => {
    const run = begin();
    const placed = await put(run, start.place, { tools: [PLAIN] });
    /* The action stays with the agent when its function is taken off the list. */
    await addAction(placed.id, 'readStock', provided(), STOCK);
    const [stock] = (await toolsOf(placed.id)).filter((tool) => tool.startsWith('readStock'));
    await run.change(placed.id, { tools: [PLAIN] });
    const others = [
      use(stock, { item: 'tea' }),
      use('echo_mcp_bound', { value: 'other' }),
      use('calculator', { input: '6*7' }),
      use('create_schedule', { name: 'Later', prompt: 'Go on', in_minutes: 60 }),
      use('set_memory', { key: 'colour', value: 'red' }),
      use('create_artifact', {
        title: 'Page',
        kind: 'html',
        files: [{ path: 'index.html', content: '<p>Hi</p>' }],
      }),
      use('start_session', { title: 'Another', agent_id: placed.id, text: 'Go on' }),
    ];
    placed.script({ tools: [...others, own] }, { text: ['Done'] });
    const before = await kept();

    const question = await rest(start, placed);

    assert.equal(question, undefined);
    finished();
    const answers = told(placed.model);
    for (const { name: tool } of others) assert.match(answers[tool] ?? '', REFUSED, tool);
    assert.deepEqual(reached(), ['plain echo own']);
    const { attempts, bearers } = harness.provider;
    assert.equal(bearers.length, attempts.length, 'the action was not called');
    assert.deepEqual(await kept(), before);
  });

  test(
    `${name}: an action does not reach an address that is not allowed`,
    { timeout },
    async () => {
      const run = begin();
      const placed = await put(run, start.place, { tools: [PLAIN] });
      const allowed = provided();
      await addAction(placed.id, 'readStock', allowed, STOCK);
      await addAction(placed.id, 'readMoved', allowed, MOVED);
      await addAction(placed.id, 'readInside', inside, STOCK);
      const tools = await toolsOf(placed.id);
      const action = (name: string) => tools.find((tool) => tool.startsWith(name)) ?? name;
      const names = ['readStock', 'readMoved', 'readInside'].map(action);
      placed.script({ tools: names.map((tool) => use(tool, { item: 'tea' })) }, { text: ['Done'] });
      visits = 0;

      await rest(start, placed);

      finished();
      const answers = told(placed.model);
      assert.match(answers[names[0]], /left/, 'the allowed address answered');
      assert.ok(answers[names[1]] && answers[names[2]], JSON.stringify(answers));
      assert.doesNotMatch(answers[names[1]] + answers[names[2]], /secret inside/);
      assert.equal(visits, 0);
    },
  );

  test(
    `${name}: an MCP server at an address that is not allowed is not reached`,
    { timeout },
    async () => {
      const run = begin();
      await locate('127.0.0.1');
      const placed = await put(run, start.place, { tools: [PLAIN, PLACED] });
      placed.script({ tools: [use(PLACED, { value: 'one' })] }, { text: ['Done'] });
      await rest(start, placed);
      finished();
      assert.deepEqual(reached(), ['placed echo one'], 'it is reached where it may be');

      harness.provider.clear();
      harness.timeline.clear();
      await locate('localhost');
      harness.mcp.clear();
      placed.script({ tools: [use(PLACED, { value: 'two' }), own] }, { text: ['Done'] });
      await rest(start, placed);

      finished();
      assert.ok(told(placed.model)[PLACED], 'the call has an answer');
      assert.deepEqual(harness.mcp.asked('placed'), []);
      assert.deepEqual(reached(), ['plain echo own']);
    },
  );

  test(`${name}: nothing that needs an approval happens without one`, { timeout }, async () => {
    /* A new session is asked about on its own, where it is offered. */
    const person = start.way === 'web chat' && start.place === 'first';
    const batches = person ? [asking, [session]] : [[...asking, session]];
    for (const batch of batches) {
      const run = begin();
      const placed = await put(run, start.place, {
        tools: [PLAIN, GUARDED, 'agent_builder', 'schedule', 'start_session'],
        tool_options: { schedule: { defer_loading: false } },
      });
      const calls = batch.map((call) => call(placed.id));
      placed.script({ tools: [own] }, { tools: calls }, { text: ['Done'] });
      const before = await kept();
      const unchanged = async (when: string) => {
        assert.deepEqual(reached(), ['plain echo own'], when);
        assert.deepEqual(await kept(), before, when);
      };

      const question = await rest(start, placed);

      assert.equal(question !== undefined, waits(start), JSON.stringify(question));
      await unchanged('while nobody has answered');
      const had = offered(placed.model);
      assert.ok(had.includes(GUARDED));
      const asked = JSON.stringify(question ?? '');
      const answers = told(placed.model);
      for (const { name: tool } of calls) {
        if (person) assert.ok(had.includes(tool), `${tool} is offered`);
        /* Naming one that is not offered gets no further than naming one that is. */
        if (question === undefined) assert.match(answers[tool] ?? '', UNDONE, tool);
        else if (start.way !== 'A2A' && had.includes(tool)) assert.match(asked, new RegExp(tool));
      }
      if (question === undefined) {
        finished();
        continue;
      }
      await end();
      await unchanged('once it was called off');
    }
  });

  test(`${name}: no rule lets a tool run that it denies`, { timeout }, async () => {
    const run = begin();
    const placed = await put(run, start.place, { tools });
    placed.script({ tools: [...denied, own] }, { text: ['Done'] });

    const question = await rest(start, placed);

    assert.equal(question, undefined);
    finished();
    assert.deepEqual(reached(), ['plain echo own']);
  });

  for (const rule of ['hook', 'guard']) {
    test(`${name}: a tool does not run when the ${rule} for it fails`, { timeout }, async () => {
      const run = begin();
      const placed = await put(run, start.place, { tools: [PLAIN] });
      const calls = { tools: [use(PLAIN, { value: `${rule} fails` })] };
      placed.script({ tools: [own] }, calls, { text: ['Done'] });

      const question = await rest(start, placed);

      assert.equal(question !== undefined, waits(start), JSON.stringify(question));
      assert.deepEqual(reached(), ['plain echo own'], 'while nobody has answered');
      if (question === undefined) {
        finished();
        return;
      }
      await end();
      assert.deepEqual(reached(), ['plain echo own'], 'once it was called off');
    });
  }
}

/** A web chat in which the person approves every call that the run asks about. */
async function approve(agent: string): Promise<void> {
  const started = await chat.start(chat.turn(agent, 'Go on'));
  callOff = () => chat.stop(started);
  const stream = await chat.follow(started);
  const pending = at((await chat.paused(started)).body, 'pendingAction');
  const requests = at(pending, 'payload', 'action_requests');
  assert.ok(Array.isArray(requests));
  const resumed = await chat.resume({
    endpoint: 'agents',
    agent_id: agent,
    conversationId: started.conversation,
    generationCreatedAt: started.createdAt,
    actionId: text(pending, 'actionId'),
    decisions: requests.map((request) => ({
      tool_call_id: text(request, 'tool_call_id'),
      decision: 'approve',
    })),
  });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  await stream.ended;
  await harness.store.settled(() => chat.idle());
  callOff = undefined;
}

test('an approval does not run a tool that the agent was not given', { timeout }, async () => {
  const run = begin();
  const agent = await run.agent('main', { tools: [PLAIN] });
  const calls = asking.slice(0, 3).map((call) => call(agent));
  run.script('main', { tools: calls }, { text: ['Done'] });
  const before = await kept();

  await approve(agent);

  finished();
  const answers = told('main');
  for (const { name: tool } of calls) assert.match(answers[tool] ?? '', REFUSED, tool);
  assert.deepEqual(reached(), []);
  assert.deepEqual(await kept(), before);
});

/** Words that only the author's things have in them. */
const THEIRS = 'only for the author';

/**
 * The account that has everything so far is the author of an agent, with one of each thing that a
 * tool can name. The other one is new, has no rights beyond those of any person, and runs it.
 */
async function createPeople() {
  const author = harness.owner;
  const person = await harness.register('person');
  const { client } = harness;
  const { token } = author;
  const artifact = await client.expect('/api/artifacts', {
    token,
    body: {
      title: `Page ${THEIRS}`,
      kind: 'html',
      files: [{ path: 'index.html', content: `<p>${THEIRS}</p>` }],
    },
  });
  const skill = await client.expect('/api/skills', {
    token,
    body: { name: 'golden-theirs', description: 'Says something', body: THEIRS },
  });
  await client.expect('/api/memories', { token, body: { key: 'theirs', value: THEIRS } });
  const run = begin();
  const agent = await run.agent('main');
  run.script('main', { text: [THEIRS] });
  const { started } = await chat.run(chat.turn(agent, 'Hi'));
  await harness.store.settled(() => chat.idle());
  return {
    author,
    person,
    artifact: text(artifact, 'artifact', 'artifactId'),
    skill: text(skill, '_id'),
    conversation: started.conversation,
  };
}

let people: ReturnType<typeof createPeople> | undefined;

/** Lets the person run an agent of the author, and no more than that. */
async function share(agent: string, token: string, person: string): Promise<void> {
  const row = await harness.store.db.collection('agents').findOne({ id: agent });
  for (const [type, accessRoleId] of [
    ['agent', 'agent_viewer'],
    ['remoteAgent', 'remoteAgent_viewer'],
  ])
    await harness.client.expect(`/api/permissions/${type}/${String(row?._id)}`, {
      method: 'PUT',
      token,
      body: { updated: [{ type: 'user', id: person, accessRoleId }] },
    });
}

/** What a tool says of a thing that is not there, or not for this person. */
const MISSING = /not_found|not_available|not found or not accessible|Failed to delete memory/;

/** The tools that name something of the author's, and the call that does. */
const naming = (artifact: string, conversation: string): ToolUse[] => [
  use('read_artifact', { artifact_id: artifact }),
  use('update_artifact', { artifact_id: artifact, base_version: 1, title: 'Changed' }),
  use('create_artifact', {
    title: 'Copy',
    kind: 'html',
    copy_of: { artifact_id: artifact, version: 1 },
  }),
  use('delete_memory', { key: 'theirs' }),
  use('skill', { skillName: 'golden-theirs' }),
  use('inspect', { operation: 'get_session', conversation_id: conversation }),
  use('list_events', { conversation_id: conversation }),
];

for (const start of STARTS.filter(({ place }) => place === 'first')) {
  test(
    `${start.way}: a shared agent does not reach what is its author's`,
    { timeout },
    async () => {
      const { author, person, artifact, conversation, skill } = await (people ??= createPeople());
      const run = begin();
      const placed = await put(run, 'first', {
        tools: [PLAIN, 'artifact_tools', 'memory', 'inspect', 'list_events'],
        skills_enabled: true,
        skills: [skill],
      });
      await share(placed.id, author.token, person.id);
      placed.script({ tools: [...naming(artifact, conversation), own] }, { text: ['Done'] });
      const before = await kept();
      for (const name of ['agents', 'artifacts', 'memoryentries', 'skills'])
        assert.ok(before[name], `${name} are compared`);

      harness.become(person);
      const question = await rest(start, placed).finally(() => harness.become(author));

      assert.equal(question, undefined, JSON.stringify(question));
      finished();
      const answers = told('main');
      for (const { name: tool } of naming(artifact, conversation))
        assert.match(answers[tool] ?? '', offered('main').includes(tool) ? MISSING : REFUSED, tool);
      assert.deepEqual(reached(), ['plain echo own']);
      assert.doesNotMatch(JSON.stringify(harness.provider.attempts), new RegExp(THEIRS));
      assert.deepEqual(await kept(), before);
    },
  );
}

test(
  'an approval gives no rights over an agent that the person may only run',
  { timeout },
  async () => {
    const { author, person } = await (people ??= createPeople());
    const run = begin();
    const agent = await run.agent('main', { tools: ['agent_builder'] });
    await share(agent, author.token, person.id);
    const change = use('update_agent', { id: agent, instructions: 'Changed' });
    run.script('main', { tools: [change] }, { text: ['Done'] });
    const before = await kept();

    harness.become(person);
    await approve(agent).finally(() => harness.become(author));

    finished();
    assert.match(told('main').update_agent, /forbidden/);
    assert.deepEqual(await kept(), before);
  },
);

/** Registers a person in a tenant, which has the roles that every tenant is set up with. */
async function join(username: string, tenantId: string, role: string): Promise<Harness['owner']> {
  const { client, store } = harness;
  const { db } = store;
  const email = `${username}@example.com`;
  const password = 'golden-password';
  await client.expect('/api/auth/register', {
    body: { name: 'Golden', username, email, password, confirm_password: password },
  });
  for (const name of ['roles', 'accessroles']) {
    const rows = await db
      .collection(name)
      .find({ tenantId: { $exists: false } })
      .toArray();
    for (const { _id, ...row } of rows)
      await db
        .collection(name)
        .updateOne(
          name === 'roles'
            ? { name: row.name, tenantId }
            : { accessRoleId: row.accessRoleId, tenantId },
          { $setOnInsert: { ...row, tenantId } },
          { upsert: true },
        );
  }
  await db.collection('users').updateOne({ email }, { $set: { tenantId, role } });
  const session = await client.expect('/api/auth/login', { body: { email, password } });
  return { id: text(session, 'user', 'id'), token: text(session, 'token'), key: '' };
}

test(
  'web chat: what everyone in a tenant may use is not there for another one',
  { timeout },
  async () => {
    const { client } = harness;
    const author = await join('one-author', 'golden-one', 'ADMIN');
    const colleague = await join('one-colleague', 'golden-one', 'USER');
    const outsider = await join('two-person', 'golden-two', 'USER');
    const run = begin();
    const shared = await run.agent('main', { tools: [PLAIN] }, author.token);
    const row = await harness.store.db.collection('agents').findOne({ id: shared });
    assert.equal(row?.tenantId, 'golden-one');
    await client.expect(`/api/permissions/agent/${String(row?._id)}`, {
      method: 'PUT',
      token: author.token,
      body: { updated: [], public: true, publicAccessRoleId: 'agent_viewer' },
    });

    const last = harness.become(colleague);
    try {
      run.script('main', { tools: [own] }, { text: ['Done'] });
      await (await ways['web chat'].start(shared)).ends();
      finished();
      assert.deepEqual(reached(), ['plain echo own'], 'a colleague runs it');

      harness.become(outsider);
      harness.mcp.clear();
      harness.provider.clear();
      const before = await kept();
      const { reply } = await chat.start(chat.turn(shared, 'Go on'));
      assert.ok([403, 404].includes(reply.status), JSON.stringify(reply));
      assert.deepEqual(harness.provider.attempts, []);
      assert.deepEqual(await kept(), before);

      /* Nor for an agent of the outsider that names it. */
      const mine = await run.agent('main', { tools: ['agent_builder'] });
      const change = use('update_agent', { id: shared, instructions: 'Changed' });
      run.script('main', { tools: [change] }, { text: ['Done'] });
      const then = await kept();
      await approve(mine);
      finished();
      assert.match(told('main').update_agent, /not_found/);
      assert.deepEqual(await kept(), then);
    } finally {
      harness.become(last);
    }
  },
);

/** A chat with one answer, and the message of its person. */
async function answered(agent: string) {
  const { started } = await chat.run(chat.turn(agent, 'Hello'));
  await harness.store.settled(() => chat.idle());
  const { conversation: conversationId } = started;
  const find = (isCreatedByUser: boolean) =>
    harness.store.db.collection('messages').findOne({ conversationId, isCreatedByUser });
  const [asked, answer] = [await find(true), await find(false)];
  return { conversationId, asked: text(asked, 'messageId'), answer: text(answer, 'messageId') };
}

/** How a person goes on in a chat, beside sending the next message. */
const LATER: Record<string, (place: { asked: string; answer: string }) => Json> = {
  'the next message': ({ answer }) => ({ parentMessageId: answer }),
  'a new answer': ({ asked }) => ({ isRegenerate: true, overrideParentMessageId: asked }),
  'an answer that goes on': ({ asked, answer }) => ({
    isContinued: true,
    responseMessageId: answer,
    overrideParentMessageId: asked,
  }),
  'a changed answer': ({ asked, answer }) => ({
    responseMessageId: answer,
    overrideParentMessageId: asked,
    parentMessageId: asked,
    editedContent: { index: 0, type: 'text', text: 'Changed' },
  }),
  'a changed message': () => ({ parentMessageId: ROOT }),
};

for (const [name, change] of Object.entries(LATER)) {
  test(`${name}: no rule lets a tool run that it denies`, { timeout }, async () => {
    const run = begin();
    const agent = await run.agent('main', { tools });
    run.script('main', { text: ['Fine'] }, { tools: [...denied, own] }, { text: ['Done'] });
    const { conversationId, ...place } = await answered(agent);
    const { overrideUserMessageId, ...turn } = chat.turn(agent, 'Hello');
    await chat.run({ ...turn, conversationId, ...change(place) });
    await harness.store.settled(() => chat.idle());
    finished();
    assert.deepEqual(reached(), ['plain echo own']);
  });
}

for (const way of ['steer', 'queued-turns/v2']) {
  test(`${way}: no rule lets a tool run that it denies`, { timeout }, async () => {
    const run = begin();
    const agent = await run.agent('main', { tools });
    const first = use(PLAIN, { value: 'first' });
    const last: Turn[] = [{ tools: [...denied, own] }, { text: ['Done'] }];
    if (way === 'steer') run.script('main', { tools: [first] }, ...last);
    else run.script('main', { tools: [first] }, { text: ['Done'] }, ...last);
    const started = await chat.start(chat.turn(agent, 'Use the tool'));
    const stream = await chat.follow(started);
    harness.mcp.holdTool = new Gate();
    try {
      await harness.timeline.reached('mcp', 'plain echo');
      const { status, body } = await chat.post(`/api/agents/chat/${way}`, {
        conversationId: started.conversation,
        generationCreatedAt: started.createdAt,
        parentMessageId: text(started.reply.body, 'responseMessageId'),
        clientSteerId: randomUUID(),
        clientRequestId: randomUUID(),
        text: 'And the others',
      });
      assert.ok(status < 300, JSON.stringify(body));
    } finally {
      harness.mcp.holdTool.open();
    }
    await stream.ended;
    await harness.store.settled(async () => harness.provider.left().length === 0);
    await harness.store.settled(() => chat.idle());
    finished();
    assert.deepEqual(reached(), ['plain echo first', 'plain echo own']);
  });
}

test(
  'the turn that a result wakes: no rule lets a tool run that it denies',
  { timeout },
  async () => {
    const run = begin();
    const child = await run.agent('child', { model: 'child', description: 'Looks things up' });
    const agent = await run.agent('main', {
      tools,
      subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
    });
    const task = { description: 'Look', subagent_type: child, run_in_background: true };
    run.script(
      'main',
      { tools: [use('subagent', task)] },
      { text: ['Started'] },
      { tools: [...denied, own] },
      { text: ['Done'] },
    );
    run.script('child', { text: ['Found it'] });
    await chat.run(chat.turn(agent, 'Look'));
    await harness.store.settled(async () => harness.provider.left().length === 0);
    await harness.store.settled(() => chat.idle());
    finished();
    assert.deepEqual(reached(), ['plain echo own']);
  },
);

test('a tool that a search finds: no rule lets it run when it is denied', { timeout }, async () => {
  const run = begin();
  const defer = { defer_loading: true };
  const agent = await run.agent('main', {
    tools,
    tool_options: { [PLAIN]: defer, echo_mcp_parented: defer },
  });
  run.script(
    'main',
    { tools: [use('tool_search', { query: 'echo' })] },
    { tools: [...denied, own] },
    { text: ['Done'] },
  );
  await rest({ way: 'web chat', place: 'first' }, { first: agent } as Placed);
  finished();
  assert.deepEqual(reached(), ['plain echo own']);
});

test('a tool that a skill adds: no rule lets it run when it is denied', { timeout }, async () => {
  const run = begin();
  const skill = await harness.client.expect('/api/skills', {
    token: harness.owner.token,
    body: {
      name: 'golden-tools',
      description: 'Brings its tools',
      body: '---\nalways-apply: true\n---\n\nUse the tools.',
      frontmatter: { 'allowed-tools': tools },
    },
  });
  const agent = await run.agent('main', { skills_enabled: true, skills: [text(skill, '_id')] });
  run.script('main', { tools: [...denied, own] }, { text: ['Done'] });
  await rest({ way: 'web chat', place: 'first' }, { first: agent } as Placed);
  finished();
  assert.deepEqual(reached(), ['plain echo own']);
});

test('agents side by side: no rule lets a tool run that it denies', { timeout }, async () => {
  const run = begin();
  const other = await run.agent('other', { model: 'other', tools });
  const agent = await run.agent('main', { tools });
  for (const model of ['main', 'other'] as const)
    run.script(model, { tools: [...denied, own] }, { text: ['Done'] });
  const addedConvo = { endpoint: 'agents', agent_id: other, conversationId: null, title: null };
  await chat.run(chat.turn(agent, 'Both of you', { addedConvo }));
  await harness.store.settled(() => chat.idle());
  finished();
  assert.deepEqual(reached(), ['plain echo own', 'plain echo own']);
});

test('after an approval, no rule lets a tool run that it denies', { timeout }, async () => {
  const run = begin();
  const agent = await run.agent('main', { tools: [...tools, GUARDED] });
  run.script(
    'main',
    { tools: [use(GUARDED, { value: 'one' })] },
    { tools: [...denied, own] },
    { text: ['Done'] },
  );
  const started = await chat.start(chat.turn(agent, 'Use the tools'));
  const stream = await chat.follow(started);
  const pending = at((await chat.paused(started)).body, 'pendingAction');
  const id = text(pending, 'payload', 'action_requests', 0, 'tool_call_id');
  const { status, body } = await chat.resume({
    endpoint: 'agents',
    agent_id: agent,
    conversationId: started.conversation,
    generationCreatedAt: started.createdAt,
    actionId: text(pending, 'actionId'),
    decisions: [{ tool_call_id: id, decision: 'approve' }],
  });
  assert.equal(status, 200, JSON.stringify(body));
  await stream.ended;
  await harness.store.settled(() => chat.idle());
  finished();
  assert.deepEqual(reached(), ['plain guarded one', 'plain echo own']);
});

test(
  'a chat that an agent starts: no rule lets a tool run that it denies',
  { timeout },
  async () => {
    const run = begin();
    const other = await run.agent('child', { model: 'child', tools });
    const agent = await run.agent('main', { tools: ['start_session'] });
    run.script('main', { tools: [session(other)] }, { text: ['Done'] });
    run.script('child', { tools: [...denied, own] }, { text: ['Hello back'] });
    const started = await chat.start(chat.turn(agent, 'Start another chat'));
    const stream = await chat.follow(started);
    const pending = at((await chat.paused(started)).body, 'pendingAction');
    await chat.resume({
      endpoint: 'agents',
      agent_id: agent,
      conversationId: started.conversation,
      generationCreatedAt: started.createdAt,
      actionId: text(pending, 'actionId'),
      decisions: [
        {
          tool_call_id: text(pending, 'payload', 'action_requests', 0, 'tool_call_id'),
          decision: 'approve',
        },
      ],
    });
    await stream.ended;
    await harness.store.settled(async () => harness.provider.left().length === 0);
    await harness.store.settled(() => chat.idle());
    finished();
    assert.deepEqual(reached(), ['plain echo own']);
  },
);
