import assert from 'node:assert/strict';
import { golden as record, pair, setup } from './harness.mts';
import { settle as timeless } from './redis.mts';
import type { Case, Seen } from './harness.mts';
import type { Reply } from './client.mts';
import type { Json } from './json.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/** Events from outside: each is accepted at once, and an agent runs for it on its own. */
const harness = setup();
const chat = new Chat(harness);

function golden(name: string, run: (current: Case) => Promise<Seen>): void {
  record(harness, `events/${name}`, run, { done: () => chat.idle() });
}

let sent = 0;

/** Sends an event, or makes another request of the events API that needs its own key. */
function post(body: Json, path = '', key = `golden-${++sent}`, to = harness): Promise<Reply> {
  return to.client.send(`/api/agents/v1/events${path}`, {
    token: to.owner.key,
    headers: { 'Idempotency-Key': key },
    step: 'event',
    body,
  });
}

function event(mode: string, fields: Json): Json {
  return {
    mode,
    event: { id: 'golden-event', type: 'golden.ready', occurredAt: 1, payload: { item: 7 } },
    input: 'Item 7 is ready',
    ...fields,
  };
}

/** Waits for the delivery, and by default also for the run it started, to be over. */
async function delivered(accepted: Reply, over = settled, to = harness): Promise<Reply> {
  const path = `/api/agents/v1/events/${text(accepted.body, 'id')}`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await to.client.send(path, { token: to.owner.key });
    if (over(reply.body)) return reply;
    if (Date.now() > deadline) throw new Error(`Not delivered: ${JSON.stringify(reply.body)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function ended(body: unknown): boolean {
  return ['succeeded', 'dead'].includes(String(at(body, 'status')));
}

/** What became of the event is written after the run, and only for a bound conversation. */
function settled(body: unknown): boolean {
  const handling = at(body, 'handling', 'status');
  return ended(body) && at(body, 'run', 'endedAt') !== undefined && handling !== 'started';
}

const USE = { tools: [{ name: 'echo_mcp_bound', args: { value: 'one' } }] };

golden('fire', async (run) => {
  const agent = await run.agent('main', { tools: ['echo_mcp_bound'] });
  run.script('main', USE, { text: ['Done'] });
  const accepted = await post(event('fire', { target: { agentId: agent } }));
  return { accepted, delivery: await delivered(accepted) };
});

golden('fire-twice', async (run) => {
  const agent = await run.agent('main');
  run.script('main', { text: ['Done'] });
  const body = event('fire', { target: { agentId: agent } });
  const accepted = await post(body, '', 'golden-same');
  const delivery = await delivered(accepted);
  return { accepted, delivery, again: await post(body, '', 'golden-same') };
});

golden('steer', async (run) => {
  const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
  const tools = [{ name: 'echo_mcp_plain', args: { value: 'one' } }];
  run.script('main', { tools }, { text: ['In French, then'] });
  const hold = new Gate();
  harness.mcp.holdTool = hold;
  const accepted = await post(event('fire', { target: { agentId: agent } }));
  await harness.timeline.reached('mcp', 'plain echo');
  const { body } = await delivered(accepted, ended);
  const target = {
    agentId: agent,
    conversationId: text(body, 'result', 'conversationId'),
    generationCreatedAt: at(body, 'result', 'generationCreatedAt'),
  };
  const steered = await post(event('steer', { target, input: 'Answer in French' }));
  const steering = await delivered(steered, ended);
  hold.open();
  return { accepted, steered, steering, delivery: await delivered(accepted) };
});

/* Only a bound conversation can be continued from outside. */
golden('continue-unbound', async (run) => {
  const agent = await run.agent('main');
  run.script('main', { text: ['Blue'] });
  const { started } = await chat.run(chat.turn(agent, 'A colour?'));
  const { conversation } = started;
  const { reply } = await chat.last(conversation);
  const target = { agentId: agent, conversationId: conversation, parentMessageId: reply };
  return { refused: await post(event('continue', { target })) };
});

golden('bound', async (run) => {
  const child = await run.agent('child', { model: 'child', tools: ['echo_mcp_bound'] });
  const agent = await run.agent('main', {
    subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
  });
  run.script('main', { text: ['Blue'] });
  run.script('child', USE, { text: ['Done'] });
  const { started } = await chat.run(chat.turn(agent, 'A colour?'));
  const { reply } = await chat.last(started.conversation);
  const binding = {
    actorId: 'golden-actor',
    parentConversationId: started.conversation,
    parentMessageId: reply,
    target: { agentId: child },
  };
  const bound = await post(binding, '/bindings');
  const accepted = await post(event('continue', { bindingId: text(bound.body, 'id') }));
  return { bound, accepted, delivery: await delivered(accepted) };
});

golden('provider-refuses', async (run) => {
  const agent = await run.agent('main');
  run.script('main', { refuse: { status: 400, message: 'The provider said no' } });
  const accepted = await post(event('fire', { target: { agentId: agent } }));
  return { accepted, delivery: await delivered(accepted) };
});

golden('started', async (run) => {
  const agent = await run.agent('main', { tools: ['echo_mcp_bound'] });
  run.script('main', { text: ['Done'] });
  const hold = new Gate();
  harness.mcp.hold = hold;
  const sending = post(event('fire', { target: { agentId: agent } }));
  await harness.timeline.reached('mcp', 'bound initialize');
  /* The tools cannot load before the hold opens, so an answer that waits for them is missing. */
  const answered = await harness.timeline.saw('client', 'event answered');
  hold.open();
  const accepted = await sending;
  assert.ok(answered, 'an event is accepted before its tools are loaded');
  return { accepted, delivery: await delivered(accepted) };
});

/**
 * A run that nobody watches may only wait for an answer where every server can read it, so this
 * one needs Redis. Its owner approves on another server than the one that runs it.
 */
const { harness: shared, second } = pair({ redis: true });
const owner = new Chat(shared, shared.client, undefined, [second]);

record(
  shared,
  'events/bound-approved',
  async (run) => {
    const child = await run.agent('child', { model: 'child', tools: ['guarded_mcp_plain'] });
    const agent = await run.agent('main', {
      subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
    });
    run.script('main', { text: ['Blue'] });
    run.script(
      'child',
      { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
      { text: ['Done'] },
    );
    const { started } = await owner.run(owner.turn(agent, 'A colour?'));
    const { reply } = await owner.last(started.conversation);
    const binding = {
      actorId: 'golden-actor',
      parentConversationId: started.conversation,
      parentMessageId: reply,
      target: { agentId: child },
    };
    const bound = await post(binding, '/bindings', undefined, shared);
    const body = event('continue', { bindingId: text(bound.body, 'id') });
    const accepted = await post(body, '', undefined, shared);
    const begun = (seen: unknown) => at(seen, 'result', 'conversationId') !== undefined;
    const delivery = await delivered(accepted, begun, shared);
    const conversation = text(delivery.body, 'result', 'conversationId');
    const paused = await owner.paused({ ...started, conversation });
    const pending = at(paused.body, 'pendingAction');
    const call = text(pending, 'payload', 'action_requests', 0, 'tool_call_id');
    const decision = {
      endpoint: 'agents',
      agent_id: child,
      conversationId: conversation,
      generationCreatedAt: Number(at(paused.body, 'createdAt')),
      actionId: text(pending, 'actionId'),
      decisions: [{ tool_call_id: call, decision: 'approve' }],
    };
    const stranger = await shared.register('stranger');
    const refused = await second.send('/api/agents/chat/resume', {
      token: stranger.token,
      body: decision,
    });
    assert.ok(refused.status >= 400, 'a person who does not own the run cannot approve it');
    const resumed = await owner.resume(decision);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    return {
      paused: pending,
      refused,
      resumed,
      delivery: await delivered(accepted, settled, shared),
    };
  },
  { done: () => owner.idle(), settle: timeless },
);
