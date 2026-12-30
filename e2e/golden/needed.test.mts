import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ask, Remote, ROUTES } from './remote.mts';
import { COMPANY, MODELS, PROVIDER } from './config.mts';
import { startGateway } from './channels/gateway.mts';
import { Case, setup } from './harness.mts';
import { Browser } from './browser.mts';
import { at, text } from './json.mts';
import { HOSTED } from './server.mts';
import { DAILY } from './daily.mts';

/**
 * Runs without the person who has left no sign-in for them, where one is required only when it is
 * used: they go on as long as nothing asks for it, and are refused before the model is called when
 * something does. `signin.test.mts` has the runs with a sign-in.
 */
const harness = setup({ signIn: true, needed: true, linked: HOSTED, slack: 'webhook' });
const browser = new Browser(harness);
const remote = new Remote(harness);
const PLAIN = 'echo_mcp_plain';
const EXCHANGED = 'echo_mcp_exchanged';
/** Every way in which a server gets the person's token. */
const ACTING = [EXCHANGED, 'echo_mcp_bearing', 'echo_mcp_named'];
let session = '';
let key = '';

/** An agent with `tools` that calls the plain one, if it ever gets to run. */
async function prepare(tools: string[], provider = PROVIDER): Promise<string> {
  harness.provider.clear();
  harness.mcp.clear();
  const own = new Case(harness);
  const made = await browser.open('/api/agents', {
    token: session,
    body: { name: 'Needed', provider, model: MODELS.main, model_parameters: {}, tools },
  });
  own.script('main', { tools: [{ name: PLAIN, args: { value: 'one' } }] }, { text: ['Done'] });
  return text(await made.json(), 'id');
}
const called = () => harness.mcp.toolCalls().map(({ tool }) => tool);
const asked = () => harness.provider.attempts.length;

test('a person signs in and leaves nothing for runs without them', async () => {
  session = await browser.signIn();
  const made = await browser.open('/api/api-keys', { token: session, body: { name: 'mine' } });
  key = text(await made.json(), 'key');
});

for (const route of ROUTES) {
  test(`${route}: an API key's run goes on when nothing in it acts as the person`, async () => {
    const reply = await remote.post(route, ask(route, await prepare([PLAIN]), 'Hi'), key);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.deepEqual(called(), ['echo']);
  });

  for (const tool of ACTING)
    test(`${route}: it is refused before the model is asked when a server does (${tool})`, async () => {
      const agent = await prepare([PLAIN, tool]);
      const reply = await remote.post(route, ask(route, agent, 'Hi'), key);
      assert.equal(reply.status, 401, JSON.stringify(reply.body));
      assert.match(JSON.stringify(reply.body), /background_sign_in_required/);
      assert.equal(asked(), 0);
    });
}

test("an API key's run is refused when the model itself gets the token of the person", async () => {
  const agent = await prepare([], COMPANY);
  const reply = await remote.post('responses', ask('responses', agent, 'Hi'), key);
  assert.equal(reply.status, 401, JSON.stringify(reply.body));
  assert.match(JSON.stringify(reply.body), /background_sign_in_required/);
  assert.equal(asked(), 0);
});

/** Sends the agent an event with the key of the person, and waits for what became of it. */
async function event(tools: string[]) {
  const agentId = await prepare(tools);
  const accepted = await harness.client.send('/api/agents/v1/events', {
    token: key,
    headers: { 'Idempotency-Key': `needed-${agentId}` },
    body: {
      mode: 'fire',
      input: 'Item 7 is ready',
      target: { agentId },
      event: { id: agentId, type: 'golden.ready', occurredAt: 1, payload: { item: 7 } },
    },
  });
  const path = `/api/agents/v1/events/${text(accepted.body, 'id')}`;
  const deadline = Date.now() + 20_000;
  for (;;) {
    const { body } = await harness.client.send(path, { token: key });
    if (at(body, 'run', 'endedAt') !== undefined || at(body, 'status') === 'dead') return body;
    if (Date.now() > deadline) throw new Error(JSON.stringify(body));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('an event runs when nothing in it acts as the person', async () => {
  const body = await event([PLAIN]);
  assert.deepEqual(called(), ['echo'], JSON.stringify(body));
});

test('an event fails before the model is asked when a server does', async () => {
  const body = await event([PLAIN, EXCHANGED]);
  assert.match(JSON.stringify(body), /background_sign_in_required/);
  assert.equal(asked(), 0);
});

/** Sends the agent a message in Slack, as the person who signed in. */
async function slack(t: TestContext, tools: string[]) {
  const agent = await prepare(tools);
  const me: unknown = await (await browser.open('/api/user', { token: session })).json();
  const channel = await startGateway(harness, agent, text(me, 'id'));
  t.after(channel.stop);
  assert.equal(await channel.say('100.000001', 'Hi'), 200);
  return channel;
}

test('a message in Slack is answered when nothing in it acts as the person', async (t) => {
  const channel = await slack(t, [PLAIN]);
  await channel.said('Done');
  assert.deepEqual(called(), ['echo']);
});

for (const tool of ACTING)
  test(`a message in Slack gets a link to sign in when a server does (${tool})`, async (t) => {
    const channel = await slack(t, [PLAIN, tool]);
    await channel.said('Sign in, then send your message again.');
    assert.match(JSON.stringify(channel.sent), /\|Sign in>/);
    assert.equal(asked(), 0);
  });

async function schedule(name: string, tools: string[], mcpStrict: boolean) {
  const agent_id = await prepare(tools);
  const made = await browser.open('/api/schedules', {
    token: session,
    body: {
      name,
      agent_id,
      mcpStrict,
      cadence: DAILY,
      target: 'new',
      enabled: true,
      prompt: 'What is new?',
      timezone: 'America/New_York',
      clientRequestId: `needed-${name}`,
    },
  });
  const saved: unknown = await made.json();
  const id = at(saved, 'id');
  if (typeof id !== 'string') return { saved, last: undefined };
  await browser.open(`/api/schedules/${id}/run`, { token: session, body: {} });
  const deadline = Date.now() + 20_000;
  for (;;) {
    const row: unknown = await (
      await browser.open(`/api/schedules/${id}`, { token: session })
    ).json();
    const last = at(row, 'lastRun');
    const status = at(last, 'status');
    if (status !== undefined && status !== 'started') return { saved, last };
    if (Date.now() > deadline) throw new Error(JSON.stringify(row));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('a schedule runs when nothing in it acts as the person', async () => {
  const { last } = await schedule('plain', [PLAIN], true);
  assert.equal(at(last, 'status'), 'success', JSON.stringify(last));
  assert.deepEqual(called(), ['echo']);
});

test('a schedule runs without the server that does, and says what it needs', async () => {
  const { last } = await schedule('without', [PLAIN, EXCHANGED], false);
  assert.equal(at(last, 'status'), 'success', JSON.stringify(last));
  const outcomes = at(last, 'mcp');
  assert.ok(Array.isArray(outcomes));
  const company = outcomes.find((item) => at(item, 'server') === 'exchanged');
  assert.equal(at(company, 'signedOut'), true, JSON.stringify(outcomes));
});

test('a schedule that needs every server is not saved until the person signs in', async () => {
  const { saved } = await schedule('strict', [PLAIN, EXCHANGED], true);
  assert.equal(at(saved, 'skipped'), 'sign_in_required', JSON.stringify(saved));
  assert.equal(asked(), 0);
});

test('while the provider gives no tokens only runs that need one are refused', async () => {
  /* It has run out by the time a run wants to use it. */
  harness.identity.lifetime = 1;
  const begun = await browser.open('/api/background-sign-in', {
    token: session,
    body: { returnTo: '/' },
  });
  await browser.agree(text(await begun.json(), 'url'));
  harness.identity.down = true;
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const run = async (tools: string[]) =>
    remote.post('responses', ask('responses', await prepare(tools), 'Hi'), key);

  const plain = await run([PLAIN]);
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.deepEqual(called(), ['echo']);
  for (const tool of ACTING) {
    const refused = await run([PLAIN, tool]);
    assert.equal(refused.status, 503, `${tool}: ${JSON.stringify(refused.body)}`);
    assert.equal(asked(), 0);
  }
  harness.identity.down = false;
  harness.identity.lifetime = 3600;
});

test('a schedule does what it could not once the person has signed in', async () => {
  const begun = await browser.open('/api/background-sign-in', {
    token: session,
    body: { returnTo: '/' },
  });
  await browser.agree(text(await begun.json(), 'url'));
  const { last } = await schedule('signed-in', [PLAIN, EXCHANGED], true);
  assert.equal(at(last, 'status'), 'success', JSON.stringify(last));
});
