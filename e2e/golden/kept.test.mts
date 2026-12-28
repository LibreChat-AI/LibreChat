import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Json } from './json.mts';
import { Case, setup } from './harness.mts';
import { at, text } from './json.mts';
import { until } from './ways.mts';
import { Chat } from './chat.mts';

/**
 * An agent that is bound to events goes on from what it did for the event before. That holds too
 * when a tool of it waits for a person first, and whatever they decide.
 */
const harness = setup({ replicated: true });
const chat = new Chat(harness);
const timeout = 120_000;
let sent = 0;

async function send(body: Json, path = ''): Promise<string> {
  const reply = await harness.client.send(`/api/agents/v1/events${path}`, {
    token: harness.owner.key,
    headers: { 'Idempotency-Key': `kept-${++sent}` },
    body,
  });
  return text(reply.body, 'id');
}

async function delivery(id: string, over: (body: unknown) => boolean): Promise<unknown> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const { body } = await harness.client.send(`/api/agents/v1/events/${id}`, {
      token: harness.owner.key,
    });
    if (over(body)) return body;
    if (Date.now() > deadline) throw new Error(`Not delivered: ${JSON.stringify(body)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/* Both the pending action and the delivery outcome can be visible while the previous
 * segment still owns the thread. The next segment needs that same lease. */
async function released(conversationId: string): Promise<void> {
  const threads = harness.store.db.collection('conversations');
  await until(`release of ${conversationId}`, async () => {
    const thread = await threads.findOne({
      conversationId,
      subagentThreadLease: { $exists: false },
    });
    return thread ?? undefined;
  });
}

/** Decides on the tool call that the event's run waits for, as a person does in the chat. */
async function decide(id: string, agent: string, decision: string): Promise<void> {
  const started = await delivery(id, (body) => at(body, 'result', 'conversationId') != null);
  const conversation = text(started, 'result', 'conversationId');
  const { body } = await chat.paused({ conversation });
  const [asked] = at(body, 'pendingAction', 'payload', 'action_requests') as Json[];
  await released(conversation);
  const answer = await chat.resume({
    agent_id: agent,
    conversationId: conversation,
    generationCreatedAt: at(started, 'result', 'generationCreatedAt'),
    actionId: text(body, 'pendingAction', 'actionId'),
    decisions: [{ tool_call_id: text(asked, 'tool_call_id'), decision }],
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
}

/** Sends two events to a new agent and returns what became of them and what the model last read. */
async function events(tool: 'echo' | 'guarded', extra: Json, decision?: string) {
  harness.provider.clear();
  const run = new Case(harness);
  const name = `${tool}_mcp_plain`;
  const child = await run.agent('child', { model: 'child', tools: [name] });
  const agent = await run.agent('main', {
    subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
  });
  run.script('main', { text: ['Hello'] });
  const { started } = await chat.run(chat.turn(agent, 'Hi'));
  const { reply } = await chat.last(started.conversation);
  const binding = {
    actorId: `actor-${agent}`,
    parentConversationId: started.conversation,
    parentMessageId: reply,
    target: { agentId: child },
  };
  const bindingId = await send(binding, '/bindings');
  const outcomes: unknown[][] = [];
  for (const [index, value] of ['one', 'two'].entries()) {
    run.script('child', { tools: [{ name, args: { value } }] }, { text: [`Did ${value}`] });
    const event = { id: value, type: 'golden.ready', occurredAt: index + 1, payload: {} };
    const id = await send({
      mode: 'continue',
      event,
      input: `Event ${value}`,
      bindingId,
      ...extra,
    });
    if (decision) await decide(id, child, decision);
    /** What became of the event is written after its run. */
    const over = await delivery(
      id,
      (body) => at(body, 'run', 'endedAt') != null && at(body, 'handling', 'status') !== 'started',
    );
    outcomes.push([at(over, 'run', 'status'), at(over, 'handling', 'status')]);
    await released(text(over, 'result', 'conversationId'));
    await chat.idle();
  }
  assert.deepEqual(harness.provider.unscripted, []);
  assert.deepEqual(harness.provider.left(), []);
  const read = JSON.stringify(harness.provider.attempts.at(-1)?.messages);
  return { outcomes, read: read.replaceAll(tool, 'tool') };
}

for (const expects of [true, false]) {
  test(
    `with an approval as without, ${expects ? 'with' : 'and no'} expected action`,
    { timeout },
    async () => {
      const extra = (tool: string) =>
        expects ? { expectedAction: { toolName: `${tool}_mcp_plain` } } : {};
      const free = await events('echo', extra('echo'));
      const asked = await events('guarded', extra('guarded'), 'approve');
      assert.deepEqual(asked, free);
      assert.match(asked.read, /Did one/);
      assert.match(asked.read, /plain tool two/);
    },
  );
}

test('a refused call does not run, and the next event is still handled', { timeout }, async () => {
  const expected = { expectedAction: { toolName: 'guarded_mcp_plain' } };
  const { outcomes, read } = await events('guarded', expected, 'reject');
  /** The sender is told that its action was not done. */
  assert.deepEqual(outcomes, [
    ['succeeded', 'completed_no_action'],
    ['succeeded', 'completed_no_action'],
  ]);
  /** The second event still reads the first, with its refusal. */
  assert.match(read, /Event one.*Rejected by user.*Event two/s);
  assert.doesNotMatch(read, /plain tool/);
});
