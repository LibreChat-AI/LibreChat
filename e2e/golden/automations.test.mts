import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { Json } from './json.mts';
import { ask, over, Remote, ROUTES } from './remote.mts';
import { Case, setup } from './harness.mts';
import { at, text } from './json.mts';

/**
 * What an API run may set up for its key's owner: a schedule or an agent. The owner is asked each
 * time, on the page of the response, so only a run that can wait is offered these tools, and only
 * for a key that is not limited in what it reaches.
 */
/** Long enough for the answers here, and short enough to wait for the one that never comes. */
const APPROVAL_SECONDS = 12;
const harness = setup({ bounded: true, approvalSeconds: APPROVAL_SECONDS });
const remote = new Remote(harness);
const timeout = 120_000;

const LATER = { name: 'Later', prompt: 'Go on', in_minutes: 60 };
const CREATES = ['create_agent', 'create_schedule', 'update_agent'];
/** The agent's own rule would let the schedule through. The owner is asked anyway. */
const AGENT: Json = {
  tools: ['agent_builder', 'schedule'],
  tool_options: { schedule: { defer_loading: false }, create_schedule: { approval_mode: 'allow' } },
};

const token = () => harness.owner.token;
const schedules = async (): Promise<unknown[]> => {
  const list = at(await harness.client.expect('/api/schedules', { token: token() }), 'schedules');
  assert.ok(Array.isArray(list), JSON.stringify(list));
  return list;
};
const offered = () => {
  const [first] = harness.provider.attempts;
  return CREATES.filter((name) => first.tools.includes(name));
};

function begin(): Case {
  harness.provider.clear();
  return new Case(harness);
}

const waiting = new Set<string>();
afterEach(async () => {
  for (const id of waiting)
    await harness.client.send(`/api/agents/responses/${id}/cancel`, { token: token(), body: {} });
  waiting.clear();
});

/** Asks in the background for a schedule, and returns once the run waits for its owner. */
async function start(agent: string) {
  const body = ask('responses', agent, 'Look again later', { background: true, store: true });
  const accepted = await remote.post('responses', body);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  const id = text(accepted.body, 'id');
  waiting.add(id);
  const { body: rest } = await remote.poll(
    id,
    (read) => at(read, 'required_action') != null || over(read),
  );
  assert.ok(at(rest, 'required_action'), JSON.stringify(rest));
  const page = `/api/agents/responses/${id}/review`;
  const pending = at((await harness.client.send(page, { token: token() })).body, 'pendingAction');
  const request = at(pending, 'payload', 'action_requests', 0);
  assert.equal(at(request, 'name'), 'create_schedule');
  const answer = async (decision: 'approve' | 'reject', key?: string) =>
    harness.client.send(page, {
      token: key ?? token(),
      body: {
        actionId: at(pending, 'actionId'),
        decisions: [{ tool_call_id: at(request, 'tool_call_id'), decision }],
      },
    });
  const ends = async () => {
    await remote.poll(id);
    waiting.delete(id);
  };
  return { id, answer, ends };
}

for (const decision of ['approve', 'reject'] as const)
  test(`the owner answers with ${decision} before a schedule exists`, { timeout }, async () => {
    const run = begin();
    const agent = await run.agent('main', AGENT);
    run.script('main', { tools: [{ name: 'create_schedule', args: LATER }] }, { text: ['Done'] });
    const before = (await schedules()).length;

    const { answer, ends } = await start(agent);

    assert.deepEqual(offered(), CREATES);
    assert.equal((await schedules()).length, before, 'nothing exists while nobody has answered');
    const caller = await answer('approve', harness.owner.key);
    assert.equal(caller.status, 401, 'the key cannot answer for its owner');
    assert.equal((await schedules()).length, before);

    const { status, body } = await answer(decision);
    assert.ok(status === 200 || status === 202, `${status} ${JSON.stringify(body)}`);
    await ends();

    assert.deepEqual(harness.provider.left(), []);
    const made = (await schedules()).filter((row) => at(row, 'agent_id') === agent);
    assert.equal(made.length, decision === 'approve' ? 1 : 0, JSON.stringify(made));
  });

test('a question that nobody answers in time creates nothing', { timeout }, async () => {
  const run = begin();
  const agent = await run.agent('main', AGENT);
  run.script('main', { tools: [{ name: 'create_schedule', args: LATER }] }, { text: ['Hello'] });
  const before = (await schedules()).length;
  const { id, answer } = await start(agent);

  /* The run that waits keeps no other one of its key from running. */
  const next = await remote.post('responses', ask('responses', agent, 'Hi', { background: true }));
  const { body: other } = await remote.poll(text(next.body, 'id'));
  assert.equal(at(other, 'status'), 'completed', JSON.stringify(other));
  assert.ok(at((await remote.get(`/responses/${id}`)).body, 'required_action'), 'it still waits');

  /* The response itself is ended by a pass that comes once a minute. */
  await new Promise((resolve) => setTimeout(resolve, APPROVAL_SECONDS * 1000 + 500));
  const late = await answer('approve');
  assert.ok(late.status >= 400, `${late.status} ${JSON.stringify(late.body)}`);
  assert.deepEqual(harness.provider.left(), []);
  assert.equal((await schedules()).length, before);
});

test('a run that nobody can answer is offered none of it', { timeout }, async () => {
  for (const route of ROUTES)
    for (const key of [harness.owner.key, await remote.key({ ownChatsOnly: true })]) {
      const run = begin();
      const agent = await run.agent('main', AGENT);
      run.script('main', { text: ['Done'] });
      const { status, body } = await remote.post(route, ask(route, agent, 'Hi'), key);
      assert.equal(status, 200, JSON.stringify(body));
      assert.deepEqual(offered(), [], route);
    }
});

test('a key that reaches only its own chats is offered none of it', { timeout }, async () => {
  const key = await remote.key({ ownChatsOnly: true });
  const run = begin();
  const agent = await run.agent('main', AGENT);
  run.script(
    'main',
    {
      tools: [
        { name: 'create_schedule', args: LATER },
        { name: 'list_schedules', args: {} },
      ],
    },
    { text: ['Done'] },
  );
  const before = (await schedules()).length;
  const body = ask('responses', agent, 'Look again later', { background: true, store: true });
  const accepted = await remote.post('responses', body, key);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  const { body: ended } = await remote.poll(text(accepted.body, 'id'), over, key);
  assert.equal(at(ended, 'status'), 'completed', JSON.stringify(ended));
  assert.deepEqual(offered(), []);
  assert.equal((await schedules()).length, before);
});
