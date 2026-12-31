import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Case, setup } from '../harness.mts';
import { startGateway } from './gateway.mts';

const APPROVE = 'channel_native_approve_once';
const DECLINE = 'channel_native_decline';
const REVIEW = 'channel_run_review';
const harness = setup({ slack: 'webhook', bounded: true, asking: true, filtered: true });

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

/** What the model read of the tool, once it went on. */
const result = () => JSON.stringify(harness.provider.attempts.at(-1)?.messages);
const fill = (people: string, note = '') => ({
  input_0_0_0: { value: { type: 'datepicker', selected_date: '2027-01-08' } },
  input_0_0_1: { value: { type: 'number_input', value: people } },
  input_0_0_2: { value: { type: 'static_select', selected_option: { value: '1' } } },
  input_0_0_3: { value: { type: 'plain_text_input', value: note || null } },
});

test('a tool in Slack gets what the person fills in, once', async (t) => {
  const slack = await connect('book_mcp_asking');
  t.after(slack.stop);

  await slack.say('400.000001', 'Book a table');
  await slack.click(REVIEW, await slack.button(REVIEW));
  const view = await slack.opened();
  assert.match(JSON.stringify(view), /asking is asking.*Who comes, and when\?/);
  const asked = calls();

  assert.equal((await slack.inWindow(view, fill('4'), { secret: 'another-secret' })).status, 401);
  const foreign = await slack.inWindow(view, fill('4'), { user: 'U0OTHER' });
  assert.match(JSON.stringify(foreign.body), /Review unavailable/);
  assert.deepEqual((await slack.inWindow(view, fill('20'))).body, {
    response_action: 'errors',
    errors: { input_0_0_1: 'Enter a number from 1 to 12.' },
  });
  const refused = await slack.inWindow(view, fill('4', 'BLOCKED'));
  assert.match(JSON.stringify(refused.body), /"input_0_0_3":"Your answer was not sent/);
  assert.equal(calls(), asked);

  const accepted = await slack.inWindow(view, fill('4', 'By the window'));
  assert.deepEqual(accepted, { status: 200, body: { response_action: 'clear' } });
  await slack.said('Done');
  assert.equal(calls(), asked + 1);
  assert.match(result(), /Booked with/);
  for (const value of ['2027-01-08', 'Terrace', 'By the window'])
    assert.ok(result().includes(value));

  const again = await slack.inWindow(view, fill('5'));
  assert.match(JSON.stringify(again.body), /Review unavailable/);
  assert.equal(calls(), asked + 1);
});

test('a tool in Slack learns that the person declines to answer', async (t) => {
  const slack = await connect('book_mcp_asking');
  t.after(slack.stop);

  await slack.say('500.000001', 'Book a table');
  await slack.click(REVIEW, await slack.button(REVIEW));
  const view = await slack.opened();
  const button = DECLINE;
  const from = slack.sent.length;

  assert.equal((await slack.inWindow(view, {}, { button, secret: 'another-secret' })).status, 401);
  assert.equal(slack.sent.length, from);
  assert.equal((await slack.inWindow(view, fill('20'), { button })).status, 200);
  assert.match(JSON.stringify(await slack.opened(from)), /You declined to answer asking\./);
  await slack.said('Done');
  assert.match(result(), /decline/);
  assert.doesNotMatch(result(), /2027-01-08/);
});
