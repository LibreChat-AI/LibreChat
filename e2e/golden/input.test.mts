import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Seen } from './harness.mts';
import type { Json } from './json.mts';
import { Case, golden, setup } from './harness.mts';
import { ask, over, Remote } from './remote.mts';
import { check } from './provider.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * A tool of an MCP server that asks its person something. Of a call in the background nobody is
 * asked: it ends, and the model reads why. While the run can ask, it also reads that the same call in
 * the foreground could. A turn that only reports a result to a chat cannot.
 */
const harness = setup({ replicated: true, asking: true });
const remote = new Remote(harness);
const chat = new Chat(harness);
const timeout = 120_000;

type Way = (agent: string) => Promise<Seen>;

const WAYS: Record<string, Way> = {
  'completions-stream': (agent) =>
    remote.run({ route: 'completions', mode: 'stream' }, ask('completions', agent, 'Who am I?')),
  'responses-stream': (agent) =>
    remote.run({ route: 'responses', mode: 'stream' }, ask('responses', agent, 'Who am I?')),
  'responses-background': async (agent) => {
    const body = ask('responses', agent, 'Who am I?', { background: true });
    const accepted = await remote.post('responses', body);
    /* Also ends at a question, which nothing here would answer. */
    const read = await remote.poll(
      text(accepted.body, 'id'),
      (body) => at(body, 'required_action') != null || over(body),
    );
    assert.equal(at(read.body, 'status'), 'completed', JSON.stringify(read.body));
    return { accepted, read };
  },
};

const create = (run: Case, tool: string, background: boolean): Promise<string> =>
  run.agent('main', {
    tools: [tool],
    ...(background && { tool_options: { [tool]: { run_in_background: true } } }),
  });

function record(tool: string, way: string): void {
  golden(harness, `input/${tool}-${way}`, async (run) => {
    const name = `${tool}_mcp_asking`;
    const agent = await create(run, name, true);
    const args: Json = { run_in_background: true };
    run.script(
      'main',
      { tools: [{ name, args }] },
      { text: ['It runs. '] },
      { tools: [check(0)] },
      { text: ['I need your name.'] },
    );
    /* The server asks only once the model has gone on without the result. */
    const hold = new Gate();
    harness.mcp.holdTool = hold;
    const answer = WAYS[way](agent);
    try {
      await harness.timeline.reached('provider', 'golden-main', 2);
    } finally {
      hold.open();
    }
    return answer;
  });
}

for (const way of Object.keys(WAYS)) record('ask', way);
record('insist', 'responses-stream');

/* The result of the call comes in a turn of its own, as the chat goes on after the answer. */
golden(
  harness,
  'input/ask-chat',
  async (run) => {
    const agent = await create(run, 'ask_mcp_asking', true);
    run.script(
      'main',
      { tools: [{ name: 'ask_mcp_asking', args: { run_in_background: true } }] },
      { text: ['It runs.'] },
      { text: ['I need your name.'] },
    );
    const hold = new Gate();
    harness.mcp.holdTool = hold;
    try {
      return (await chat.run(chat.turn(agent, 'Who am I?'))).seen;
    } finally {
      hold.open();
      await harness.timeline.reached('provider', 'golden-main', 3);
    }
  },
  { done: () => chat.idle() },
);

/** The model starts the tool in the background, reads its result, and calls it again as told. */
async function retry(): Promise<string> {
  harness.provider.clear();
  harness.mcp.clear();
  const run = new Case(harness);
  const name = 'ask_mcp_asking';
  const agent = await create(run, name, true);
  run.script(
    'main',
    { tools: [{ name, args: { run_in_background: true } }] },
    { tools: [check(0, { wait_s: 20 })] },
    { tools: [{ name, args: {} }] },
  );
  return agent;
}

/** The model was told to call again, and the server asked for that call only. */
const told = () => {
  const read = JSON.stringify(harness.provider.attempts.at(-1)?.messages);
  assert.match(read, /call it again without `run_in_background`/);
  assert.deepEqual(harness.provider.left(), []);
};

test('a background response asks its person when called again', { timeout }, async () => {
  const agent = await retry();
  const { body } = await remote.post(
    'responses',
    ask('responses', agent, 'Who am I?', { background: true }),
  );
  const id = text(body, 'id');
  const paused = await remote.poll(id, (read) => at(read, 'required_action') != null || over(read));
  assert.equal(at(paused.body, 'required_action', 'kind'), 'question', JSON.stringify(paused.body));
  told();
  const review = await harness.client.expect(`/api/agents/responses/${id}/review`, {
    token: harness.owner.token,
  });
  assert.match(JSON.stringify(review), /Who are you\?/);
  await harness.client.expect(`/api/agents/v1/responses/${id}/cancel`, {
    token: harness.owner.key,
    body: {},
  });
});

test('a chat asks its person when called again', { timeout }, async () => {
  const agent = await retry();
  const started = await chat.start(chat.turn(agent, 'Who am I?'));
  const stream = await chat.follow(started);
  const paused = await chat.paused(started);
  told();
  assert.match(JSON.stringify(at(paused.body, 'pendingAction')), /Who are you\?/);
  await chat.stop(started);
  await stream.ended;
});
