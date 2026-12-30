import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { MODELS, PROVIDER } from '../config.mts';
import { Case, setup } from '../harness.mts';
import { startGateway } from './gateway.mts';
import { Browser } from '../browser.mts';
import { HOSTED } from '../server.mts';
import { text } from '../json.mts';

/** `../needed.test.mts` for messages in Slack: the person has left no sign-in for such runs. */
const harness = setup({ signIn: true, needed: true, linked: HOSTED, slack: 'webhook' });
const browser = new Browser(harness);
const PLAIN = 'echo_mcp_plain';
let session = '';

/** Sends an agent with these tools a message in Slack, as the person who signed in. */
async function say(t: TestContext, tools: string[]) {
  session ||= await browser.signIn();
  harness.provider.clear();
  harness.mcp.clear();
  const made = await browser.open('/api/agents', {
    token: session,
    body: { name: 'Needed', provider: PROVIDER, model: MODELS.main, model_parameters: {}, tools },
  });
  new Case(harness).script(
    'main',
    { tools: [{ name: PLAIN, args: { value: 'one' } }] },
    { text: ['Done'] },
  );
  const me: unknown = await (await browser.open('/api/user', { token: session })).json();
  const agent = text(await made.json(), 'id');
  const channel = await startGateway(harness, agent, text(me, 'id'));
  t.after(channel.stop);
  assert.equal(await channel.say('100.000001', 'Hi'), 200);
  return channel;
}

test('a message in Slack is answered when nothing in it acts as the person', async (t) => {
  const channel = await say(t, [PLAIN]);
  await channel.said('Done');
  assert.equal(harness.mcp.toolCalls().length, 1);
});

for (const tool of ['echo_mcp_exchanged', 'echo_mcp_bearing', 'echo_mcp_named'])
  test(`a message in Slack gets a link to sign in when a server does (${tool})`, async (t) => {
    const channel = await say(t, [PLAIN, tool]);
    await channel.said('Sign in, then send your message again.');
    assert.match(JSON.stringify(channel.sent), /\|Sign in>/);
    assert.equal(harness.provider.attempts.length, 0);
  });
