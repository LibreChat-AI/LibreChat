import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { Json } from './json.mts';
import { Case, setup } from './harness.mts';
import { ask, Remote } from './remote.mts';
import { PROVIDER } from './config.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/** Features that few runs use, and that read or write what no other run does. */
const harness = setup({ filtered: true, rare: true });
const remote = new Remote(harness);
const chat = new Chat(harness);
const TOOL = 'echo_mcp_plain';

const rows = (name: string) => harness.store.db.collection(name);
const call = (name: string, args: Json) => ({ tools: [{ name, args }] });
/** What the tools of a run answered, as its model was told. */
const told = () => JSON.stringify(harness.provider.attempts.at(-1)?.messages);

test('an agent shared with a group runs for a member of it', async () => {
  const run = new Case(harness);
  const member = await harness.register('member');
  const { insertedId } = await rows('groups').insertOne({
    name: 'Golden',
    source: 'local',
    memberIds: [member.id],
  });
  const agent = await run.agent('main');
  const denied = await remote.post('completions', ask('completions', agent, 'Hi'), member.key);
  assert.equal(denied.status, 403);

  const stored = await rows('agents').findOne({ id: agent });
  for (const [type, accessRoleId] of [
    ['agent', 'agent_viewer'],
    ['remoteAgent', 'remoteAgent_viewer'],
  ]) {
    await harness.client.expect(`/api/permissions/${type}/${String(stored?._id)}`, {
      method: 'PUT',
      token: harness.owner.token,
      body: { updated: [{ type: 'group', id: String(insertedId), accessRoleId }] },
    });
  }
  run.script('main', { text: ['Hello, member'] });
  const reply = await remote.post('completions', ask('completions', agent, 'Hi'), member.key);
  assert.equal(reply.status, 200);
  assert.match(JSON.stringify(reply.body), /Hello, member/);
});

test('a memory is written and deleted', async () => {
  const run = new Case(harness);
  const agent = await run.agent('main', { tools: ['memory'] });
  run.script('main', call('set_memory', { key: 'colour', value: 'blue' }), { text: ['Noted'] });
  await chat.run(chat.turn(agent, 'Remember it'));
  assert.equal((await rows('memoryentries').findOne({ key: 'colour' }))?.value, 'blue');

  run.script('main', call('delete_memory', { key: 'colour' }), { text: ['Forgotten'] });
  await chat.run(chat.turn(agent, 'Forget it'));
  assert.equal(await rows('memoryentries').countDocuments({ key: 'colour' }), 0);
});

test('an approval given once for all calls is not asked for again', async () => {
  const run = new Case(harness);
  const agent = await run.agent('main', {
    tools: [TOOL],
    tool_options: { [TOOL]: { approval_mode: 'always', approval_revision: randomUUID() } },
  });
  run.script('main', call(TOOL, { value: 'one' }), { text: ['Done'] });
  const started = await chat.start(chat.turn(agent, 'Hi'));
  const stream = await chat.follow(started);
  const pending = at((await chat.paused(started)).body, 'pendingAction');
  const resumed = await chat.resume({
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
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  await stream.ended;
  await harness.store.settled(() => chat.idle());
  assert.equal(await rows('toolapprovalgrants').countDocuments({ toolName: TOOL }), 1);

  run.script('main', call(TOOL, { value: 'two' }), { text: ['Done'] });
  await chat.run(chat.turn(agent, 'Hi again'));
  assert.match(told(), /plain echo two/);
});

test('a background response remembers an approval given once for all calls', async () => {
  const run = new Case(harness);
  const agent = await run.agent('main', {
    tools: [TOOL],
    tool_options: { [TOOL]: { approval_mode: 'always', approval_revision: randomUUID() } },
  });
  run.script('main', call(TOOL, { value: 'one' }), { text: ['Done'] });
  const request = ask('responses', agent, 'Hi', { background: true });
  const id = text((await remote.post('responses', request)).body, 'id');
  const paused = await remote.poll(id, (body) => at(body, 'required_action') != null);
  const path = `/api/agents/responses/${id}/review`;
  const { token } = harness.owner;
  const review = await harness.client.send(path, { token });
  const called = /call_golden_\w+/.exec(JSON.stringify(review.body))?.[0] ?? '';
  const remembered = () => rows('toolapprovalgrants').countDocuments({ toolName: TOOL });
  const before = await remembered();
  const decided = await harness.client.send(path, {
    token,
    body: {
      actionId: text(paused.body, 'required_action', 'action_id'),
      decisions: [{ tool_call_id: called, decision: 'approve' }],
    },
  });
  assert.ok(decided.status < 300, JSON.stringify([decided, review]));
  assert.equal(at((await remote.poll(id)).body, 'status'), 'completed');
  assert.equal(await remembered(), before + 1);
});

test('an agent builds another one and changes it', async () => {
  const run = new Case(harness);
  const agent = await run.agent('main', { tools: ['agent_builder'] });
  const fields = { name: 'Built', provider: PROVIDER, model: 'golden-child' };
  run.script('main', call('create_agent', fields), { text: ['Built'] });
  await chat.run(chat.turn(agent, 'Build one'));
  const built = await rows('agents').findOne({ name: 'Built' });
  assert.ok(built, told());
  assert.ok(await rows('aclentries').countDocuments({ resourceId: built._id }));

  run.script('main', call('update_agent', { id: built.id, description: 'Changed' }), {
    text: ['Changed'],
  });
  await chat.run(chat.turn(agent, 'Change it'));
  const changed = await rows('agents').findOne({ id: built.id });
  assert.equal(changed?.description, 'Changed', told());
});

test('a run counts the agent it used', async () => {
  const run = new Case(harness);
  const agent = await run.agent('main');
  run.script('main', { text: ['Done'] });
  await chat.run(chat.turn(agent, 'Hi'));
  const used = () => rows('itemusages').countDocuments({ kind: 'agent', itemId: agent, uses: 1 });
  await harness.store.settled(async () => (await used()) === 1);
});
