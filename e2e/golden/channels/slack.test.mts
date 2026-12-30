import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Case, setup } from '../harness.mts';
import { startGateway } from './gateway.mts';

const APPROVE = 'channel_native_approve_once';
const DECLINE = 'channel_native_decline';
const harness = setup({ slack: 'webhook', bounded: true });

async function connect(...tools: string[]) {
  harness.provider.clear();
  harness.mcp.clear();
  const run = new Case(harness);
  const agent = await run.agent('main', { tools });
  run.script(
    'main',
    { tools: tools.map((name) => ({ name, args: { value: 'one' } })) },
    { text: ['Done'] },
  );
  return startGateway(harness, agent);
}
const calls = () => harness.mcp.toolCalls().length;

test('a tool in Slack runs once the person approves it, and only then', async (t) => {
  const slack = await connect('guarded_mcp_plain');
  t.after(slack.stop);

  assert.equal(await slack.say('100.000001', 'Use the tool'), 200);
  const value = await slack.button(APPROVE);
  assert.equal(calls(), 0);

  assert.equal(await slack.click(APPROVE, value, { secret: 'another-secret' }), 401);
  await slack.click(APPROVE, value, { user: 'U0OTHER' });
  await slack.click(APPROVE, value.replace(/"actionId":"[^"]+"/, '"actionId":"other"'));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(calls(), 0);

  assert.equal(await slack.click(APPROVE, value), 200);
  await slack.said('Done');
  assert.equal(calls(), 1);

  await slack.click(APPROVE, value);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(calls(), 1);
});

test('a tool in Slack that the person declines does not run', async (t) => {
  const slack = await connect('guarded_mcp_plain');
  t.after(slack.stop);

  await slack.say('200.000001', 'Use the tool');
  await slack.click(DECLINE, await slack.button(DECLINE));
  await slack.said('Done');
  assert.equal(calls(), 0);
});

test('a tool that a rule denies does not run in Slack, and nobody is asked', async (t) => {
  const slack = await connect('echo_mcp_parented');
  t.after(slack.stop);

  await slack.say('300.000001', 'Use the tool');
  await slack.said('Done');
  assert.equal(calls(), 0);
  assert.doesNotMatch(JSON.stringify(slack.sent), /channel_native_approve/);
});
