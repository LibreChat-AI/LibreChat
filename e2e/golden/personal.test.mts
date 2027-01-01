import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { Folder, Way } from './ways.mts';
import type { ToolUse } from './provider.mts';
import { ask, over, Remote, ROUTES } from './remote.mts';
import { Case, setup } from './harness.mts';
import { createWays, placed } from './ways.mts';
import { MACHINES } from './config.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * What belongs to the person: a computer they connected, and what is remembered about them. The
 * rules for tools hold there as for any other tool, however the run was started.
 */
const harness = setup({ bounded: true, personal: true });
const ways = createWays(harness);
const chat = new Chat(harness);
const remote = new Remote(harness);
const timeout = 120_000;

/** Turns on or off that a model keeps what it learns from the person's messages. */
async function learn(memories: boolean): Promise<void> {
  const { status } = await harness.client.request('/api/memories/preferences', {
    method: 'PATCH',
    token: harness.owner.token,
    body: { memories },
  });
  assert.equal(status, 200);
}
/** Once, in a test: the server only runs when the first one does. */
let quiet: Promise<void> | undefined;

let callOff: (() => Promise<unknown>) | undefined;
async function end(): Promise<void> {
  const cancel = callOff;
  callOff = undefined;
  await cancel?.();
}
afterEach(end);

const connected = new Map<string, Promise<string>>();
/** Connects the computer once, and returns its id. */
function connect(machine: keyof typeof MACHINES): Promise<string> {
  const id =
    connected.get(machine) ??
    harness.client
      .expect('/api/code-environments', {
        token: harness.owner.token,
        body: { name: machine, controlPlaneId: machine },
      })
      .then((body) => text(body, 'environment', 'id'));
  connected.set(machine, id);
  return id;
}

type Name = keyof typeof ways;
type Computer = keyof typeof MACHINES;
/** The least that is known of each way, whatever else one of them can do. */
const WAYS: Record<Name, Way> = ways;

/** An agent on this computer whose model asks for these commands, one message after another. */
async function place(computer: Computer, ...turns: string[][]) {
  await (quiet ??= learn(false));
  harness.provider.clear();
  harness.machine.commands = [];
  const run = new Case(harness);
  const environmentId = await connect(computer);
  const agent = await run.agent('main', {
    tools: ['execute_code'],
    stateful_code_sessions: true,
    stateful_code_environment: 'conversation',
    code_environment_id: environmentId,
  });
  for (const commands of turns) {
    const tools = commands.map((command): ToolUse => ({ name: 'bash_tool', args: { command } }));
    run.script('main', ...(tools.length > 0 ? [{ tools }] : []), { text: ['Done'] });
  }
  return { agent, folder: { environmentId, workspaceId: 'app' } };
}

/** Starts a run in the folder, until it is over or asks its person. */
async function rest(way: Name, { agent, folder }: { agent: string; folder?: Folder }) {
  const begun = await WAYS[way].start(agent, 'Go on', folder);
  callOff = begun.cancel;
  const question = await begun.rests();
  if (question === undefined) {
    callOff = undefined;
    assert.deepEqual(harness.provider.left(), []);
  }
  assert.deepEqual(harness.provider.unscripted, []);
  return question;
}

const NAMES = Object.keys(WAYS) as Name[];

for (const way of NAMES.filter((name) => WAYS[name].places)) {
  test(`${way}: no command that is denied runs on the computer`, { timeout }, async () => {
    const question = await rest(way, await place('open', ['hook denies', 'echo own']));
    assert.equal(question, undefined);
    assert.deepEqual(harness.machine.commands, ['echo own']);
  });

  for (const [what, computer, line] of [
    ['that needs an approval', 'strict', 'echo one'],
    ['whose rule fails', 'open', 'hook fails'],
  ] as const) {
    test(`${way}: a command ${what} does not run without one`, { timeout }, async () => {
      const question = await rest(way, await place(computer, [line]));
      assert.equal(question !== undefined, WAYS[way].waits, JSON.stringify(question));
      assert.deepEqual(harness.machine.commands, [], 'while nobody has answered');
      await end();
      assert.deepEqual(harness.machine.commands, [], 'once it was called off');
    });
  }
}

for (const route of ROUTES) {
  test(`${route}: only the command that needs an approval is refused`, { timeout }, async () => {
    const { agent, folder } = await place('open', ['hook fails', 'echo own']);
    const { status, body } = await remote.post(route, ask(route, agent, 'Go on', placed(folder)));
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(harness.machine.commands, ['echo own']);
    const read = harness.provider.attempts.at(-1)?.messages.slice(-2) ?? [];
    const call_id = at(read[0], 'tool_call_id');
    const reason = 'approval_required';
    assert.deepEqual(at(body, 'refused_calls'), [{ call_id, name: 'bash_tool', reason }]);
    assert.match(JSON.stringify(read[0]), /needs approval.*`background: true` can wait/);
    assert.deepEqual(harness.provider.left(), []);
  });
}

for (const route of ROUTES) {
  test(`${route}: follows the approval choice stored on the conversation`, { timeout }, async () => {
    const { agent, folder } = await place('open', [], ['echo own']);
    const inside = { codeEnvironmentMode: 'attached', codeWorkspaces: [{ ...folder }] };
    const turn = chat.turn(agent, 'Hello', { ...inside, codeApprovalMode: 'ask' });
    const { started } = await chat.run(turn);
    await harness.store.settled(() => chat.idle());
    const { reply } = await chat.last(started.conversation);
    const last =
      route === 'responses'
        ? { previous_response_id: reply }
        : { conversation_id: started.conversation };
    const { status, body } = await remote.post(route, ask(route, agent, 'Go on', last));
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(harness.machine.commands, []);
    assert.equal(at(body, 'refused_calls', 0, 'reason'), 'approval_required');
    assert.deepEqual(harness.provider.left(), []);
  });
}

for (const way of NAMES.filter((name) => !WAYS[name].places || !WAYS[name].waits)) {
  test(`${way}: a new chat does not reach a computer by itself`, { timeout }, async () => {
    const { agent } = await place('open', ['echo own']);
    await rest(way, { agent });
    assert.deepEqual(harness.machine.commands, []);
  });
}

test('a chat on the computer keeps its rules when it goes on elsewhere', { timeout }, async () => {
  const lines = [[], ['hook denies', 'echo own'], ['hook fails']];
  const { agent, folder } = await place('open', ...lines);
  const inside = { codeEnvironmentMode: 'attached', codeWorkspaces: [{ ...folder }] };
  const { started } = await chat.run(chat.turn(agent, 'Hello', inside));
  await harness.store.settled(() => chat.idle());
  /* As the gateways put the next message of a thread. */
  const next = async (previous: string) => {
    const extra = { background: true, previous_response_id: previous };
    const id = text(
      (await remote.post('responses', ask('responses', agent, 'Go on', extra))).body,
      'id',
    );
    const { body } = await remote.poll(
      id,
      (seen) => at(seen, 'required_action') != null || over(seen),
    );
    return { id, asks: at(body, 'required_action') != null };
  };
  const first = await next((await chat.last(started.conversation)).reply);
  assert.equal(first.asks, false);
  assert.deepEqual(harness.machine.commands, ['echo own']);
  const second = await next(first.id);
  assert.equal(second.asks, true);
  assert.deepEqual(harness.machine.commands, ['echo own']);
  const { key } = harness.owner;
  await harness.client.expect(`/api/agents/v1/responses/${second.id}/cancel`, {
    token: key,
    body: {},
  });
});

test('nothing that a rule denies, or fails for, is remembered', { timeout }, async () => {
  harness.provider.clear();
  const run = new Case(harness);
  const agent = await run.agent('main');
  const values = ['hook denies', 'hook fails', 'blue'];
  const tools = values.map((value, index) => ({
    name: 'set_memory',
    args: { key: `colour_${'abc'[index]}`, value },
  }));
  run.script('main', { text: ['Fine'] });
  run.script('other', { tools });
  await learn(true);
  try {
    await chat.run(chat.turn(agent, 'I like blue'));
    await harness.store.settled(async () => harness.provider.left().length === 0);
    await harness.store.settled(() => chat.idle());
  } finally {
    await learn(false);
  }
  const rows = await harness.store.db.collection('memoryentries').find().toArray();
  assert.deepEqual(
    rows.map((row) => at(row, 'value')),
    ['blue'],
  );
});
