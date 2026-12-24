import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MODELS, PROVIDER } from './config.mts';
import { AUDIENCE, exchangedFor, EXCHANGE_SCOPES } from './idp.mts';
import { ask, Remote, ROUTES } from './remote.mts';
import type { ToolUse } from './provider.mts';
import { Case, setup } from './harness.mts';
import { Gate } from './timeline.mts';
import { HOSTED } from './server.mts';
import { at, parse, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * Runs that act for a person at another service, with the person's own sign-in: the token an API
 * caller sent, the one of their browser session, or the sign-in the person left for their API
 * keys and schedules. `npm run e2e:golden:host` runs the same cases with the runs in a process
 * that has no setting of the sign-in and asks the web process.
 */
const harness = setup({ signIn: true, exhibits: true, linked: HOSTED });
const chat = new Chat(harness);
const remote = new Remote(harness);
const TOOL = 'echo_mcp_exchanged';

/** A browser of the person who signs in at the provider. */
class Browser {
  private cookies = new Map<string, string>();

  async open(path: string, options: Parameters<typeof harness.client.request>[1] = {}) {
    const cookie = [...this.cookies].map((pair) => pair.join('=')).join('; ');
    const response = await harness.client.request(path, {
      ...options,
      headers: {
        ...options.headers,
        cookie,
        origin: harness.server.origin,
        'sec-fetch-site': 'same-origin',
      },
    });
    for (const line of response.headers.getSetCookie()) {
      const [name, value] = line.split(';')[0].split(/=(.*)/s);
      this.cookies.set(name, value);
    }
    return response;
  }

  /** Signs in at the provider's address and comes back with its answer. */
  async agree(address: string | null): Promise<string> {
    assert.ok(address && address.startsWith(harness.identity.issuer), `sent to ${address}`);
    const back = await this.open(harness.identity.agree(address));
    assert.equal(back.status, 302);
    return back.headers.get('location') ?? '';
  }
}

const browser = new Browser();
let session = '';
let key = '';

/** Lets `send` start one run in which the agent calls the server, and says what happened there. */
async function watch<T>(
  send: (agent: string) => Promise<T>,
  tools = [TOOL],
  call: ToolUse = { name: TOOL, args: { value: 'one' } },
  hold?: Gate,
) {
  harness.provider.clear();
  harness.mcp.clear();
  harness.identity.grants = [];
  const own = new Case(harness);
  /* Their session is known by its cookies too, which a plain client does not send. */
  const made = await browser.open('/api/agents', {
    token: session,
    body: {
      name: 'Golden main',
      provider: PROVIDER,
      model: MODELS.main,
      model_parameters: {},
      tools,
    },
  });
  const agent = text(await made.json(), 'id');
  own.script('main', { tools: [call], hold }, { text: ['Done'] });
  const reply = await send(agent);
  return {
    reply,
    tools: harness.mcp.toolCalls().map(({ tool }) => tool),
    bearers: [...new Set(harness.mcp.bearers)],
    grants: harness.identity.grants,
  };
}

function run(route: (typeof ROUTES)[number], credential: string, background = false) {
  return watch(async (agent) => {
    const question = ask(route, agent, 'Hi', background ? { background } : undefined);
    const reply = await remote.post(route, question, credential);
    if (!background) return reply;
    return remote.poll(text(reply.body, 'id'), undefined, credential);
  });
}

/** Asks for `path` until it says what `done` wants to hear. */
async function wait(path: string, done: (body: unknown) => boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const body = await (await browser.open(path, { token: session })).json();
    if (done(body)) return;
    if (Date.now() > deadline) throw new Error(`${path}: ${JSON.stringify(body)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('a person signs in and leaves the sign-in for their API keys', async () => {
  const start = await browser.open('/oauth/openid');
  await browser.agree(start.headers.get('location'));
  const refreshed = await browser.open('/api/auth/refresh', { method: 'POST' });
  session = text(await refreshed.json(), 'token');
  const made = await browser.open('/api/api-keys', { token: session, body: { name: 'mine' } });
  key = text(await made.json(), 'key');

  const begun = await browser.open('/api/background-sign-in', {
    token: session,
    body: { returnTo: '/' },
  });
  const back = await browser.agree(text(await begun.json(), 'url'));
  assert.match(back, /connected/);
});

for (const route of ROUTES) {
  test(`${route}: a caller's own token is exchanged for one of the server`, async () => {
    const token = await harness.identity.sign(AUDIENCE);
    const { reply, tools, bearers, grants } = await run(route, token);

    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.deepEqual(tools, ['echo']);
    assert.deepEqual(bearers, [`Bearer ${exchangedFor(token)}`]);
    assert.deepEqual(grants, [{ type: 'exchange', assertion: token, scope: EXCHANGE_SCOPES }]);
  });

  test(`${route}: an API key's run uses the sign-in its owner left`, async () => {
    const { reply, tools, bearers, grants } = await run(route, key);

    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.deepEqual(tools, ['echo']);
    const exchange = grants.find(({ type }) => type === 'exchange');
    if (exchange) assert.match(exchange.assertion ?? '', /^golden-access-/);
    assert.equal(bearers.length, 1);
    assert.match(bearers[0], /^Bearer exchanged\(golden-access-/);
  });
}

test('a queued response uses it after it was answered', async () => {
  const { reply, tools, bearers } = await run('responses', key, true);
  assert.equal(at(reply.body, 'status'), 'completed', JSON.stringify(reply.body));
  assert.deepEqual(tools, ['echo']);
  assert.match(bearers[0], /^Bearer exchanged\(golden-access-/);
});

/** Sends a chat message from the browser and waits until its run has ended. */
async function say(agent: string) {
  const sent = await browser.open('/api/agents/chat/agents', {
    token: session,
    body: chat.turn(agent, 'Hi'),
    headers: { 'X-LibreChat-Generation-Protocol': '2' },
  });
  const answer: unknown = await sent.json();
  if (sent.ok)
    await wait('/api/agents/chat/active', (body) => at(body, 'activeJobIds', 0) === undefined);
  return { status: sent.status, answer };
}

test('a chat uses the token of the browser session it was sent from', async () => {
  const { reply, tools, bearers } = await watch(say);
  assert.equal(reply.status, 200, JSON.stringify(reply.answer));
  assert.deepEqual(tools, ['echo']);
  assert.equal(bearers.length, 1);
  assert.match(bearers[0], /^Bearer exchanged\(golden-access-/);
});

test('a chat keeps it when the answer that says it has begun is lost', async (t) => {
  if (!HOSTED) return t.skip('one process answers the browser itself');
  const hold = new Gate();
  const { reply, tools, bearers } = await watch(
    async (agent) => {
      const lost = harness.server.link?.loseAnswer();
      const sent = await browser.open('/api/agents/chat/agents', {
        token: session,
        body: chat.turn(agent, 'Hi'),
        headers: { 'X-LibreChat-Generation-Protocol': '2' },
      });
      await lost;
      /* The web process knows nothing of the run now, and it has yet to ask for its token. */
      hold.open();
      await wait('/api/agents/chat/active', (body) => at(body, 'activeJobIds', 0) === undefined);
      return sent;
    },
    [TOOL],
    undefined,
    hold,
  );
  assert.equal(reply.status, 503);
  assert.deepEqual(tools, ['echo']);
  assert.match(bearers[0], /^Bearer exchanged\(golden-access-/);
});

test('an artifact with live data is published, whose server needs the sign-in', async () => {
  const { reply, bearers } = await watch(say, [TOOL, 'artifact_tools'], {
    name: 'create_artifact',
    args: {
      title: 'Sales',
      kind: 'html',
      files: [{ path: 'index.html', content: '<h1>Sales</h1>' }],
      live: [{ name: 'sales', tool: TOOL, arguments: { value: 'one' } }],
    },
  });
  assert.equal(reply.status, 200, JSON.stringify(reply.answer));
  const answer = at(harness.provider.attempts[1]?.messages, 2, 'content');
  assert.deepEqual(at(parse(String(answer)), 'live'), [['exchanged', 'echo']], String(answer));
  assert.match(bearers[0], /^Bearer exchanged\(golden-access-/);
});

test('a schedule uses the sign-in its owner left', async () => {
  const { tools, bearers } = await watch(async (agent) => {
    const made = await browser.open('/api/schedules', {
      token: session,
      body: {
        name: 'Golden schedule',
        prompt: 'What is new?',
        agent_id: agent,
        cadence: { frequency: 'daily', hour: 8, minute: 0 },
        timezone: 'America/New_York',
        target: 'new',
        enabled: true,
        clientRequestId: 'golden-signed-in',
      },
    });
    const id = text(await made.json(), 'id');
    await browser.open(`/api/schedules/${id}/run`, { token: session, body: {} });
    await wait(`/api/schedules/${id}`, (body) => {
      const status = at(body, 'lastRun', 'status');
      return status !== undefined && status !== 'started';
    });
  });
  assert.deepEqual(tools, ['echo']);
  assert.match(bearers[0], /^Bearer exchanged\(golden-access-/);
});

test('without that sign-in the run is refused with a code that says why', async () => {
  const removed = await browser.open('/api/background-sign-in', {
    token: session,
    method: 'DELETE',
  });
  assert.equal(removed.status, 204);
  for (const route of ROUTES) {
    const { reply, tools } = await run(route, key);
    assert.equal(reply.status, 401, JSON.stringify(reply.body));
    assert.match(JSON.stringify(reply.body), /background_sign_in_required/);
    assert.deepEqual(tools, []);
    assert.equal(at(harness.provider.attempts, 0), undefined);
  }
});
