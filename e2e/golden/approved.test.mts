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
 * after a yes and never after a no, and the model goes on from the same prompt as in web chat. What
 * the person changes in a call is checked again before it runs.
 */
const harness = setup({ plugins: true });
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
async function decide(
  run: Begun,
  agent: string,
  question: unknown,
  answer: (args: unknown) => Json,
) {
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
      ...answer(at(request, 'arguments')),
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
  const { status, body } = await decide(begun, agent, question, () => ({ decision }));
  assert.ok(status === 200 || status === 202, `${status} ${JSON.stringify(body)}`);
  await begun.ends();
  begun = undefined;
  assert.deepEqual(harness.provider.left(), []);
  const read = harness.provider.attempts.at(-1);
  assert.equal(
    at(read?.messages.at(-1), 'role'),
    'tool',
    'the model reads what became of its call',
  );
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

/** What the guard of a plugin denies, or fails at, and what it lets pass. */
const EDITS = ['guard denies', 'guard fails', 'allowed'];

for (const way of WAITING) {
  test(`${way}: an edited call runs only if it passes every check`, { timeout }, async () => {
    harness.provider.clear();
    harness.mcp.clear();
    const run = new Case(harness);
    const agent = await run.agent('main', { tools: [TOOL], instructions: 'Answer briefly.' });
    const calls = EDITS.map((_, index) => ({ name: TOOL, args: { value: `shown ${index}` } }));
    run.script('main', { tools: calls }, { text: ['Done'] });
    begun = await ways[way].start(agent, 'Use the tool');
    const question = await begun.rests();
    assert.ok(question, 'the run waits');

    const { status, body } = await decide(begun, agent, question, (args) => {
      const index = Number(text(args, 'value').split(' ')[1]);
      return { decision: 'edit', editedArguments: { value: EDITS[index] } };
    });

    assert.ok(status === 200 || status === 202, `${status} ${JSON.stringify(body)}`);
    await begun.ends();
    begun = undefined;
    assert.deepEqual(harness.provider.left(), []);
    const ran = harness.mcp.toolCalls().map(({ args }) => at(args, 'value'));
    assert.deepEqual(ran, ['allowed']);
    const read = harness.provider.attempts.at(-1)?.messages.slice(-EDITS.length) ?? [];
    const blocked = read.map((message) => /Blocked/.test(JSON.stringify(message)));
    assert.deepEqual(blocked, [true, true, false], JSON.stringify(read));
  });
}
