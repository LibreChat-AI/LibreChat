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
