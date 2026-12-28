import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import type { Turn } from './provider.mts';
import { Case, setup } from './harness.mts';
import { HOSTED } from './server.mts';
import { ask, over, Remote } from './remote.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * Only an admin's hook asks about the tool here; no rule names it. On every way to start a run,
 * the tool may not run before somebody allows it, and a run that nobody can answer is refused the
 * call instead of waiting. The server has no Redis, so a schedule's run cannot wait.
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-hook-'));
const file = path.join(home, 'built.jsonl');
const harness = setup({ replicated: true, hook: file });
const chat = new Chat(harness);
const remote = new Remote(harness);
after(() => fs.rmSync(home, { recursive: true, force: true }));
afterEach(() => fs.rmSync(file, { force: true }));

const timeout = 120_000;
const call = (value: string): Turn => ({ tools: [{ name: 'echo_mcp_plain', args: { value } }] });

function start(...turns: Turn[]): Promise<string> {
  harness.provider.clear();
  harness.mcp.clear();
  const run = new Case(harness);
  run.script('main', ...turns);
  return run.agent('main', { tools: ['echo_mcp_plain'] });
}

/** What the tool was called with. */
const used = () => harness.mcp.toolCalls().map(({ args }) => at(args, 'value'));

/** The hook was built once for each `part` of the run, for this person and this conversation. */
function builtFor(parts: number, conversation?: string): void {
  const built = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(built.length, parts, built.join('\n'));
  for (const line of built) {
    const context: unknown = JSON.parse(line);
    assert.equal(at(context, 'userId'), harness.owner.id);
    assert.equal(typeof at(context, 'conversationId'), 'string');
    if (conversation) assert.equal(at(context, 'conversationId'), conversation);
  }
}

test('web chat waits, and waits again after an approval', { timeout }, async () => {
  const agent = await start(call('one'), call('two'), { text: ['Done'] });
  const started = await chat.start(chat.turn(agent, 'Use the tool twice'));
  const stream = await chat.follow(started);
  const decide = async (id: string, decision: string, last?: unknown) => {
    const { body } = await chat.paused(started, last);
    const pending = at(body, 'pendingAction');
    const reply = await chat.resume({
      endpoint: 'agents',
      agent_id: agent,
      conversationId: started.conversation,
      generationCreatedAt: started.createdAt,
      actionId: text(pending, 'actionId'),
      decisions: [{ tool_call_id: id, decision }],
    });
    assert.equal(reply.status, 200);
    return pending;
  };
  const first = await decide('call_golden_101_1', 'approve');
  await chat.paused(started, first);
  assert.deepEqual(used(), ['one']);
  await decide('call_golden_102_1', 'reject', first);
  await stream.ended;
  assert.deepEqual(used(), ['one']);
  builtFor(3, started.conversation);
});

for (const route of ['completions', 'responses'] as const) {
  test(`${route} is refused the call`, { timeout }, async () => {
    const agent = await start(call('one'), { text: ['It was refused'] });
    const { status, body } = await remote.post(route, ask(route, agent, 'Use the tool'));
    assert.equal(status, 200);
    assert.match(JSON.stringify(body), /It was refused/);
    assert.deepEqual(used(), []);
    builtFor(1);
  });
}

test('background Responses waits, and waits again after an approval', { timeout }, async () => {
  const agent = await start(call('one'), call('two'), { text: ['Done'] });
  const accepted = await remote.post(
    'responses',
    ask('responses', agent, 'Use the tool twice', { background: true }),
  );
  const id = text(accepted.body, 'id');
  const review = async (tool: string, decision: string, last?: string) => {
    const paused = await remote.poll(id, (body) => {
      const action = at(body, 'required_action', 'action_id');
      return (action != null && action !== last) || over(body);
    });
    const actionId = text(paused.body, 'required_action', 'action_id');
    const reply = await harness.client.send(`/api/agents/responses/${id}/review`, {
      token: harness.owner.token,
      body: { actionId, decisions: [{ tool_call_id: tool, decision }] },
    });
    assert.ok(reply.status < 300, JSON.stringify(reply));
    return actionId;
  };
  const first = await review('call_golden_101_1', 'approve');
  await review('call_golden_102_1', 'reject', first);
  const { body } = await remote.poll(id);
  assert.equal(at(body, 'status'), 'completed');
  assert.deepEqual(used(), ['one']);
  builtFor(3);
});

/** With Redis every server can read the answer, so such a run waits (`unattended.test.mts`). */
const alone = { timeout, skip: HOSTED };
test('a scheduled run is refused the call and does not wait', alone, async () => {
  const agent = await start(call('one'), { text: ['It was refused'] });
  const { token } = harness.owner;
  const created = await harness.client.send('/api/schedules', {
    token,
    body: {
      name: 'Golden schedule',
      prompt: 'What is new?',
      agent_id: agent,
      cadence: { frequency: 'daily', hour: 8, minute: 0 },
      timezone: 'America/New_York',
      target: 'new',
      enabled: true,
      clientRequestId: 'golden-hook',
    },
  });
  const schedule = `/api/schedules/${text(created.body, 'id')}`;
  await harness.client.send(`${schedule}/run`, { token, body: {} });
  let run: unknown;
  const deadline = Date.now() + 30_000;
  do {
    await new Promise((resolve) => setTimeout(resolve, 50));
    run = at((await harness.client.send(schedule, { token })).body, 'lastRun');
  } while ((run == null || at(run, 'status') === 'started') && Date.now() < deadline);
  await harness.client.send(schedule, { token, method: 'DELETE' });
  assert.equal(at(run, 'status'), 'success');
  assert.deepEqual(used(), []);
  builtFor(1, text(run, 'conversationId'));
});
