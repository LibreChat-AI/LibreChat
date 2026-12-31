import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ToolUse, Turn } from './provider.mts';
import type { Client } from './client.mts';
import type { Route } from './remote.mts';
import { ask, over, received, Remote, ROUTES } from './remote.mts';
import { Case, pair } from './harness.mts';
import { createWays, until } from './ways.mts';
import { auditUsage } from './store.mts';
import { check } from './provider.mts';
import { Gate } from './timeline.mts';
import { at } from './json.mts';

/**
 * Commands that an agent started through the API runs in the background. Its caller gets one answer
 * and no later turn: the run waits for them, the model finishes the same answer with their results,
 * and nothing that they do outlives the response.
 */
const LIMIT_MS = 4_000;
/* Any server may take a run that is queued, also after an approval, and the results of its commands
 * stay with the one that started them. So the second one joins only for the test that needs it. */
const { harness, second, join } = pair(
  { code: true, redis: true, slack: true, replicated: true, runEndMs: LIMIT_MS },
  { late: true },
);
const ways = createWays(harness);
const remote = new Remote(harness);
const timeout = 120_000;
const API = ['completions', 'responses', 'background responses', 'Slack', 'A2A'] as const;

let commands = 0;

/** A command of its own text, which takes this long and then says `E2E code exec ok`. */
function command(ms: number, more = '') {
  const label = `golden-command-${++commands}`;
  const args = { command: `${label} # E2E_TAKES:${ms} ${more}`, run_in_background: true };
  const use: ToolUse = { name: 'bash_tool', args };
  /** How its request to the code service ended, once it has. */
  const ended = () =>
    until(`the end of ${label}`, async () => (await runs(label)).find((run) => run.ended)?.ended);
  const started = () =>
    until(`the start of ${label}`, async () => ((await runs(label)).length > 0 ? true : undefined));
  return { use, ended, started, count: async () => (await runs(label)).length };
}

const runs = async (label: string) =>
  (await harness.code.runs()).filter(({ code }) => code.includes(`${label} `));

async function begin(...turns: Turn[]): Promise<{ agent: string; run: Case }> {
  harness.provider.clear();
  harness.mcp.clear();
  await harness.store.mark();
  const run = new Case(harness);
  const agent = await run.agent('main', { tools: ['execute_code', 'guarded_mcp_plain'] });
  run.script('main', ...turns);
  return { agent, run };
}

/**
 * Asks for a command. The model's answer after it waits at the gate until it runs: one that is
 * cancelled before it was sent never reaches the code service.
 */
async function post(
  route: Route,
  agent: string,
  { started }: ReturnType<typeof command>,
  gate: Gate,
) {
  const answer = remote.post(route, ask(route, agent, 'Run it'));
  await started();
  gate.open();
  return answer;
}

/** What the model was sent last. */
const read = () => JSON.stringify(harness.provider.attempts.at(-1)?.messages);
const notes = () => read().split('Background tasks of this response have ended').length - 1;

/** Waits until so many model calls were charged, which happens once the app has read an answer. */
const paid = (calls: number) =>
  until(`the charge of ${calls} calls`, async () =>
    (await harness.store.fresh('transactions')).length >= 2 * calls ? true : undefined,
  );

const wrong = async () =>
  auditUsage(harness.provider.attempts, await harness.store.fresh('transactions'));

/**
 * Every scripted turn was asked for, and each paid model call was charged once. Every test ends with
 * it: a charge can come after the response, and would count for the next test.
 */
async function finished(): Promise<void> {
  assert.deepEqual(harness.provider.unscripted, []);
  assert.deepEqual(harness.provider.left(), []);
  await harness.store.settled(
    async () => !(await wrong()).some((problem) => problem.startsWith('missing')),
  );
  assert.deepEqual(await wrong(), []);
}

for (const way of API) {
  test(`${way}: the answer has the result of a command that outlived it`, { timeout }, async () => {
    const slow = command(1_000);
    const { agent } = await begin(
      { tools: [slow.use] },
      { text: ['It runs. '] },
      { tools: [check(0)] },
      { text: ['It said ok.'] },
    );
    const run = await ways[way].start(agent, 'Run it');
    await run.ends();
    await finished();
    assert.equal(await slow.ended(), 'answered');
    assert.match(read(), /E2E code exec ok/);
    assert.equal(notes(), 1);
    const offered = harness.provider.attempts[0].tools;
    assert.ok(offered.includes('check_background_task'), String(offered));
  });
}

for (const route of ROUTES) {
  for (const mode of ['json', 'stream'] as const) {
    test(`${route} ${mode}: both parts are one answer`, { timeout }, async () => {
      const { agent } = await begin(
        { tools: [command(500).use] },
        { text: ['It runs. '] },
        { tools: [check(0)] },
        { text: ['It said ok.'] },
      );
      const answer = await remote.run({ route, mode }, ask(route, agent, 'Run it'));
      await finished();
      const said = JSON.stringify(answer);
      assert.match(said, /It runs\. /);
      assert.match(said, /It said ok\./);
      if (mode === 'json') {
        const usage = at(answer, 'body', 'usage');
        const sent = Number(at(usage, 'prompt_tokens') ?? at(usage, 'input_tokens'));
        const paid = harness.provider.attempts.map((attempt) => attempt.usage?.input ?? 0);
        assert.equal(
          sent,
          paid.reduce((sum, tokens) => sum + tokens, 0),
        );
      }
    });
  }

  test(`${route}: a file that it wrote is saved with the answer`, { timeout }, async () => {
    const file = `kept-${route}`;
    const { agent } = await begin(
      { tools: [command(500, `E2E_RUN_FILE_ARTIFACT:${file}`).use] },
      { text: ['It runs. '] },
      { tools: [check(0)] },
      { text: ['Here it is.'] },
    );
    const { status, body } = await remote.post(
      route,
      ask(route, agent, 'Write it', { store: true }),
    );
    assert.equal(status, 200, JSON.stringify(body));
    await finished();
    const filename = `e2e-run-files-${file}.csv`;
    const files = harness.store.db.collection('files');
    assert.equal(await files.countDocuments({ filename }), 1);
  });

  test(`${route}: a result that the model has read is not announced`, { timeout }, async () => {
    const [one, two] = [command(500), command(300)];
    const { agent } = await begin(
      { tools: [one.use, two.use] },
      { tools: [check(0, { wait_s: 20 })] },
      { tools: [check(1, { wait_s: 20 })] },
      { text: ['Both are done.'] },
    );
    const { status } = await remote.post(route, ask(route, agent, 'Run both'));
    assert.equal(status, 200);
    await finished();
    assert.equal(notes(), 0);
  });

  test(`${route}: the model can end a command itself`, { timeout }, async () => {
    const server = command(30_000);
    const wait = new Gate();
    const { agent } = await begin(
      { tools: [server.use] },
      { wait, tools: [check(0, { action: 'cancel' })] },
      { text: ['Stopped.'] },
    );
    const { status } = await post(route, agent, server, wait);
    assert.equal(status, 200);
    await finished();
    assert.equal(await server.ended(), 'dropped');
    assert.match(read(), /cancellation_requested/);
    assert.equal(notes(), 0);
  });

  test(`${route}: one limit holds for all the waiting of a run`, { timeout }, async () => {
    const [one, two] = [command(30_000), command(30_000)];
    const wait = new Gate();
    const { agent } = await begin(
      { tools: [one.use] },
      { text: ['It runs. '] },
      { tools: [two.use] },
      { wait, text: ['Another one. '] },
      { text: ['Neither ended.'] },
    );
    const begun = Date.now();
    const { status } = await post(route, agent, two, wait);
    const took = Date.now() - begun;
    assert.equal(status, 200);
    assert.ok(took >= LIMIT_MS && took < 2 * LIMIT_MS, `${took} ms`);
    await finished();
    assert.deepEqual([await one.ended(), await two.ended()], ['dropped', 'dropped']);
    assert.match(read(), /\(bash_tool\): cancelled/);
    assert.equal(notes(), 2);
  });

  test(`${route}: a caller that leaves ends the command`, { timeout }, async () => {
    const slow = command(30_000);
    const { agent } = await begin({ tools: [slow.use] }, { text: ['It runs. '] });
    const caller = remote.begin(route, ask(route, agent, 'Run it'));
    await slow.started();
    await paid(2);
    caller.leave();
    await caller.ended;
    assert.equal(await slow.ended(), 'dropped');
    await finished();
  });

  test(`${route}: a provider that fails ends the command`, { timeout }, async () => {
    const slow = command(30_000);
    const wait = new Gate();
    const { agent } = await begin(
      { tools: [slow.use] },
      { wait, refuse: { status: 400, message: 'Refused' } },
    );
    await post(route, agent, slow, wait);
    assert.equal(await slow.ended(), 'dropped');
    await finished();
  });

  test(`${route}: a run that uses up its steps ends the command`, { timeout }, async () => {
    const slow = command(30_000);
    const wait = new Gate();
    const { agent, run } = await begin({ tools: [slow.use] }, { wait, tools: [check(0)] });
    await run.change(agent, { recursion_limit: 4 });
    await post(route, agent, slow, wait);
    assert.equal(await slow.ended(), 'dropped');
    await finished();
  });
}

test('a stopped background response ends the command', { timeout }, async () => {
  const slow = command(30_000);
  const { agent } = await begin({ tools: [slow.use] }, { text: ['It runs. '] });
  const run = await ways['background responses'].start(agent, 'Run it');
  await slow.started();
  await paid(2);
  await run.cancel();
  assert.equal(await slow.ended(), 'dropped');
  await finished();
});

const lookup = { type: 'function', name: 'lookup', parameters: { type: 'object' } };

for (const stream of [false, true]) {
  test(
    `a function of the caller is handed back once the command has ended${stream ? ', streamed' : ''}`,
    { timeout },
    async () => {
      const slow = command(1_000);
      const { agent } = await begin(
        { tools: [slow.use] },
        { tools: [{ name: 'lookup', args: { item: 1 } }] },
        { tools: [check(0)] },
        { tools: [{ name: 'lookup', args: { item: 2 } }] },
      );
      const body = ask('responses', agent, 'Look it up', { tools: [lookup] });
      let output: unknown;
      if (stream) {
        const open = await remote.open('responses', body);
        await open.ended;
        const { events } = received(open);
        assert.ok(Array.isArray(events));
        const last = events.map((event) => at(event, 'data') ?? event);
        output = at(
          last.find((event) => at(event, 'type') === 'response.completed'),
          'response',
          'output',
        );
      } else {
        output = at((await remote.post('responses', body)).body, 'output');
      }
      await finished();
      assert.equal(await slow.ended(), 'answered');
      assert.match(read(), /E2E code exec ok/);
      assert.ok(Array.isArray(output), JSON.stringify(output));
      const calls = output.filter(
        (item) => at(item, 'type') === 'function_call' && at(item, 'name') === 'lookup',
      );
      const answered = new Set(
        output
          .filter((item) => at(item, 'type') === 'function_call_output')
          .map((item) => at(item, 'call_id')),
      );
      assert.deepEqual(
        calls.map((call) => [at(call, 'arguments'), answered.has(at(call, 'call_id'))]),
        [
          ['{"item":1}', true],
          ['{"item":2}', false],
        ],
      );
    },
  );
}

/** Starts a command, and then a tool that needs an approval. Returns the paused response. */
async function pause(ms: number, ...turns: Turn[]) {
  const slow = command(ms);
  const { agent } = await begin(
    { tools: [slow.use] },
    { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
    ...turns,
  );
  const run = await ways['background responses'].start(agent, 'Run both');
  const question = await run.rests();
  assert.ok(question, 'the run waits');
  await slow.started();
  const id = run.response ?? '';
  const decide = async (client: Client) => {
    const pending = at(question, 'pendingAction');
    const requests = at(pending, 'payload', 'action_requests');
    assert.ok(Array.isArray(requests), JSON.stringify(question));
    await client.expect(`/api/agents/responses/${id}/review`, {
      token: harness.owner.token,
      body: {
        actionId: at(pending, 'actionId'),
        decisions: requests.map((request) => ({
          tool_call_id: at(request, 'tool_call_id'),
          decision: 'approve',
        })),
      },
    });
  };
  const completes = async () => {
    const { body } = await remote.poll(id, over);
    assert.equal(at(body, 'status'), 'completed', JSON.stringify(body));
  };
  return { slow, run, decide, completes };
}

test('a command goes on while its run waits for an approval', { timeout }, async () => {
  const { slow, decide, completes } = await pause(
    1_500,
    { tools: [check(0, { wait_s: 20 })] },
    { text: ['Ok'] },
  );
  await decide(harness.client);
  await completes();
  await finished();
  assert.equal(await slow.ended(), 'answered');
  assert.match(read(), /E2E code exec ok/);
});

test('a response that is stopped while it waits ends the command', { timeout }, async () => {
  const { slow, run } = await pause(60_000);
  await run.cancel();
  assert.equal(await slow.ended(), 'dropped');
  await finished();
});

/* Windows cannot make a process stand still. */
const skip = process.platform === 'win32';
test('a run that goes on elsewhere is told whose command it was', { timeout, skip }, async () => {
  const { slow, decide, completes } = await pause(
    60_000,
    { tools: [check(0)] },
    { text: ['I cannot tell'] },
  );
  await join();
  const { attempts } = harness.provider;
  const asked = attempts.length;
  await harness.server.freeze(async () => {
    await decide(second);
    await until('the rest of the run', async () => attempts.length > asked || undefined);
  });
  await completes();
  await finished();
  assert.match(read(), /started by another server process/);
  assert.equal(await slow.count(), 1);
  assert.equal(await slow.ended(), 'dropped');
});
