import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Reply } from './client.mts';
import type { Json } from './json.mts';
import { ask, Remote, ROUTES } from './remote.mts';
import { Case, setup } from './harness.mts';
import { OFFERED } from './config.mts';
import { A2A, message } from './a2a.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/** Which agents can be named, for each way to start a run, where model specs are enforced. */
const harness = setup({ replicated: true, enforced: true });
const remote = new Remote(harness);
const chat = new Chat(harness);
const a2a = new A2A(harness);

const agents = () => harness.store.db.collection('agents');

/** Makes a new agent the one that the model spec names. */
async function offer(run: Case, options?: Json): Promise<string> {
  const id = await run.agent('main', options);
  await agents().deleteOne({ id: OFFERED.agent });
  await agents().updateOne({ id }, { $set: { id: OFFERED.agent } });
  return OFFERED.agent;
}

let sent = 0;
function send(body: Json, path = ''): Promise<Reply> {
  return harness.client.send(`/api/agents/v1/events${path}`, {
    token: harness.owner.key,
    headers: { 'Idempotency-Key': `offered-${++sent}` },
    body,
  });
}
const event = { id: 'golden-event', type: 'golden.ready', occurredAt: 1, payload: {} };

function begin(): Case {
  harness.provider.clear();
  harness.timeline.clear();
  return new Case(harness);
}
function finished(): void {
  assert.deepEqual(harness.provider.unscripted, []);
  assert.deepEqual(harness.provider.left(), []);
}

/** Each way to name an agent with a key. */
const named: Record<string, (agent: string) => Promise<Reply>> = {
  ...Object.fromEntries(
    ROUTES.map((route) => [route, (agent: string) => remote.post(route, ask(route, agent, 'Hi'))]),
  ),
  background: (agent) =>
    remote.post('responses', ask('responses', agent, 'Hi', { background: true })),
  event: (agent) => send({ mode: 'fire', event, input: 'Hi', target: { agentId: agent } }),
  binding: (agent) =>
    send(
      {
        actorId: 'golden-actor',
        parentConversationId: 'golden-parent',
        parentMessageId: 'golden-message',
        target: { agentId: agent },
      },
      '/bindings',
    ),
  model: (agent) => remote.get(`/models/${agent}`),
  'A2A card': (agent) =>
    harness.client.send(`/api/agents/a2a/v1/${agent}/agent-card.json`, {
      token: harness.owner.key,
    }),
};

test('an agent that no spec names is answered like one that does not exist', async () => {
  const other = await begin().agent('other');
  const missing = 'agent_golden_missing';
  for (const [entry, start] of Object.entries(named)) {
    const refused = await start(other);
    const unknown = await start(missing);
    assert.equal(refused.status, 404, entry);
    assert.equal(
      JSON.stringify(refused.body).replaceAll(other, missing),
      JSON.stringify(unknown.body),
      entry,
    );
  }
  assert.deepEqual(
    await a2a.call(other, 'SendMessage', message('to-other', 'Hi')),
    await a2a.call(missing, 'SendMessage', message('to-missing', 'Hi')),
  );
  finished();
});

test('the agent that a spec names runs and is listed', { timeout: 120_000 }, async () => {
  const run = begin();
  await run.agent('other');
  const agent = await offer(run);
  for (const path of ['/models', '/responses/models']) {
    const { body } = await remote.get(path);
    const models = at(body, 'data');
    assert.ok(Array.isArray(models));
    assert.deepEqual(
      models.map((model) => at(model, 'id')),
      [agent],
      path,
    );
  }
  assert.equal((await remote.get(`/models/${agent}`)).status, 200);

  for (const route of ROUTES) {
    run.script('main', { text: ['Done'] });
    assert.equal((await remote.post(route, ask(route, agent, 'Hi'))).status, 200, route);
  }
  run.script('main', { text: ['Done'] });
  const queued = await named.background(agent);
  const ended = await remote.poll(text(queued.body, 'id'));
  assert.equal(at(ended.body, 'status'), 'completed');

  const continued = { previous_response_id: at(ended.body, 'id') };
  run.script('main', { text: ['Done'] });
  const next = await remote.post('responses', ask('responses', agent, 'Go on', continued));
  assert.equal(next.status, 200);

  run.script('main', { text: ['Done'] });
  const task = await a2a.call(agent, 'SendMessage', message('to-offered', 'Hi'));
  assert.equal(at(task, 'task', 'status', 'state'), 'TASK_STATE_COMPLETED');

  run.script('main', { text: ['Done'] });
  assert.equal((await named.event(agent)).status, 202);
  await harness.timeline.reached('provider', 'golden-main', 6);
  await chat.idle();
  finished();
});

test('its own agents run without a spec', { timeout: 120_000 }, async () => {
  const ways: Record<string, (agent: string) => Promise<unknown>> = {
    chat: async (agent) => {
      await chat.run(chat.turn(agent, 'Hi', { spec: OFFERED.spec }));
      await chat.idle();
    },
    completions: (agent) => remote.post('completions', ask('completions', agent, 'Hi')),
    responses: (agent) => remote.post('responses', ask('responses', agent, 'Hi')),
  };
  for (const [way, start] of Object.entries(ways)) {
    const run = begin();
    const other = await run.agent('other', { model: 'other', description: 'Takes over' });
    const child = await run.agent('child', { model: 'child', description: 'Looks things up' });
    const agent = await offer(run, {
      subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
    });
    await run.change(agent, { edges: [{ from: agent, to: other, edgeType: 'handoff' }] });
    run.script(
      'main',
      { tools: [{ name: 'subagent', args: { subagent_type: child, description: 'Look' } }] },
      { tools: [{ name: `lc_transfer_to_${other}`, args: {} }] },
    );
    run.script('child', { text: ['Seen'] });
    run.script('other', { text: ['Done'] });
    await start(agent);
    assert.deepEqual(
      harness.provider.attempts.map(({ model }) => model),
      ['golden-main', 'golden-child', 'golden-main', 'golden-other'],
      way,
    );
    finished();
  }
});
