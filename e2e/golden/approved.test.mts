import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { Begun } from './ways.mts';
import type { Json } from './json.mts';
import { Case, setup } from './harness.mts';
import { createWays } from './ways.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * Each way to start a run that can wait for its person: a tool that needs an approval runs once
 * after a yes and never after a no, and the model goes on from the same prompt as in web chat.
 */
const harness = setup({});
const ways = createWays(harness);
const chat = new Chat(harness);
const timeout = 120_000;
const TOOL = 'guarded_mcp_plain';

type Way = keyof typeof ways;
type Decision = 'approve' | 'reject';

const WAITING = (Object.keys(ways) as Way[]).filter((way) => ways[way].waits);

let begun: Begun | undefined;
afterEach(async () => {
  const run = begun;
  begun = undefined;
  await run?.cancel().catch(() => undefined);
});

/** Answers as the person can: in the chat of a run that has one, and else on the response's page. */
async function decide(run: Begun, agent: string, question: unknown, decision: Decision) {
  const id = run.conversation ? undefined : (run.response ?? text(run.started, 'task', 'id'));
  const { token } = harness.owner;
  const page = `/api/agents/responses/${id}/review`;
  const pending = id
    ? at((await harness.client.send(page, { token })).body, 'pendingAction')
    : question;
  const requests = at(pending, 'payload', 'action_requests');
  assert.ok(Array.isArray(requests), JSON.stringify(pending));
  const body: Json = {
    actionId: at(pending, 'actionId'),
    decisions: requests.map((request) => ({
      tool_call_id: at(request, 'tool_call_id'),
      decision,
    })),
  };
  if (id) return harness.client.send(page, { token, body });
  return chat.resume({
    ...body,
    endpoint: 'agents',
    agent_id: agent,
    conversationId: run.conversation,
    generationCreatedAt: run.createdAt,
  });
}

/** What the model read after the answer, and how often the tool ran. */
async function answered(way: Way, decision: Decision) {
  harness.provider.clear();
  harness.mcp.clear();
  const run = new Case(harness);
  const agent = await run.agent('main', { tools: [TOOL], instructions: 'Answer briefly.' });
  run.script(
    'main',
    { text: ['A moment.'], tools: [{ name: TOOL, args: { value: 'one' } }] },
    { text: ['Done'] },
  );
  begun = await ways[way].start(agent, 'Use the tool');
  const question = await begun.rests();
  assert.ok(question, 'the run waits');
  assert.equal(harness.mcp.toolCalls().length, 0, 'nothing ran yet');
  const { status, body } = await decide(begun, agent, question, decision);
  assert.ok(status === 200 || status === 202, `${status} ${JSON.stringify(body)}`);
  await begun.ends();
  begun = undefined;
  assert.deepEqual(harness.provider.left(), []);
  const read = harness.provider.attempts.at(-1);
  assert.equal(at(read?.messages.at(-1), 'role'), 'tool', 'the model reads what became of its call');
  return { ran: harness.mcp.toolCalls().length, messages: read?.messages, tools: read?.tools };
}

for (const decision of ['approve', 'reject'] as const) {
  test(`${decision}: the same whichever way the run began`, { timeout }, async (t) => {
    const chatted = await answered('web chat', decision);
    assert.equal(chatted.ran, decision === 'approve' ? 1 : 0);
    for (const way of WAITING.filter((name) => name !== 'web chat')) {
      await t.test(way, async () => assert.deepEqual(await answered(way, decision), chatted));
    }
  });
}
