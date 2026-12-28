import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Case, setup } from './harness.mts';
import { connectSlack } from './slack.mts';
import { at } from './json.mts';

const harness = setup({ slack: true, replicated: true, redis: true });

test('a message in Slack is answered, by whichever process runs it', async () => {
  const run = new Case(harness);
  const agent = await run.agent('main');
  run.script('main', { text: ['Fine'] });
  const slack = await connectSlack(harness, agent);

  const first = await slack.say('1.1', 'Hi');
  const again = await slack.say('1.1', 'Hi');
  assert.deepEqual(
    [first, again].map((one) => at(one, 'duplicate')),
    [false, true],
  );
  const { seen } = await slack.answer(await slack.prepare());

  assert.match(JSON.stringify(seen.at(-1)), /Fine/);
  assert.equal(harness.provider.attempts.length, 1);
});

test('a message in Slack goes on once the person approves a tool there', async () => {
  harness.provider.clear();
  harness.mcp.clear();
  const run = new Case(harness);
  const agent = await run.agent('main', { tools: ['guarded_mcp_plain'] });
  run.script(
    'main',
    { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
    { text: ['Done'] },
  );
  const slack = await connectSlack(harness, agent);

  await slack.say('2.1', 'Use the tool');
  const taken = await slack.prepare();
  await slack.answer(taken, 'requires_action');
  assert.equal(harness.mcp.toolCalls().length, 0);

  assert.equal(at(await slack.approve(taken), 'status'), 'queued');
  const seen = await slack.follow(taken);
  assert.match(JSON.stringify(seen.at(-1)), /Done/);
  assert.equal(harness.mcp.toolCalls().length, 1);
  assert.deepEqual(harness.provider.left(), []);
});
