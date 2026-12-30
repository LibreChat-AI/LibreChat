import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Seen } from './harness.mts';
import type { Json } from './json.mts';
import { Case, golden, setup } from './harness.mts';
import { ask, over, Remote } from './remote.mts';
import { check } from './provider.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';

/**
 * A tool of an MCP server that asks its person something. Of a call in the background nobody is
 * asked: it ends, the model reads why, and the run finishes the same answer.
 */
const harness = setup({ replicated: true, asking: true });
const remote = new Remote(harness);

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

test('the same tool in the foreground asks its person', { timeout: 120_000 }, async () => {
  harness.provider.clear();
  harness.mcp.clear();
  const run = new Case(harness);
  const agent = await create(run, 'ask_mcp_asking', false);
  run.script('main', { tools: [{ name: 'ask_mcp_asking', args: {} }] });
  const { body } = await remote.post(
    'responses',
    ask('responses', agent, 'Who am I?', { background: true }),
  );
  const id = text(body, 'id');
  const paused = await remote.poll(id, (read) => at(read, 'required_action') != null || over(read));
  assert.equal(at(paused.body, 'required_action', 'kind'), 'question', JSON.stringify(paused.body));
  const review = await harness.client.expect(`/api/agents/responses/${id}/review`, {
    token: harness.owner.token,
  });
  assert.match(JSON.stringify(review), /Who are you\?/);
  await harness.client.expect(`/api/agents/v1/responses/${id}/cancel`, {
    token: harness.owner.key,
    body: {},
  });
});
