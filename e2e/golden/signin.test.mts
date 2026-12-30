import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import { MODELS, PROVIDER } from './config.mts';
import { AUDIENCE, exchangedFor, EXCHANGE_SCOPES, TRADED, tradedFor } from './idp.mts';
import { ask, Remote, ROUTES } from './remote.mts';
import type { ToolUse } from './provider.mts';
import { Case, setup } from './harness.mts';
import { Gate } from './timeline.mts';
import { HOSTED, REDIS_URI } from './server.mts';
import { at, parse, text } from './json.mts';
import { DAILY } from './daily.mts';
import { Browser } from './browser.mts';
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
const TRADE = 'echo_mcp_traded';

const browser = new Browser(harness);
let session = '';
let key = '';

/** Lets `send` start one run in which the agent calls the server, and says what happened there. */
async function watch<T>(
  send: (agent: string) => Promise<T>,
  tools = [TOOL],
  calls: ToolUse[] = [{ name: TOOL, args: { value: 'one' } }],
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
  own.script('main', { tools: calls, hold }, { text: ['Done'] });
  const reply = await send(agent);
  return {
    reply,
    tools: harness.mcp.toolCalls().map(({ tool }) => tool),
    bearers: [...new Set(harness.mcp.bearers)],
    grants: harness.identity.grants,
  };
}

function run(
  route: (typeof ROUTES)[number],
  credential: string,
  background = false,
  tools = [TOOL],
) {
  return watch(
    async (agent) => {
      const question = ask(route, agent, 'Hi', background ? { background } : undefined);
      const reply = await remote.post(route, question, credential);
      if (!background) return reply;
      return remote.poll(text(reply.body, 'id'), undefined, credential);
    },
    tools,
    tools.map((name) => ({ name, args: { value: 'one' } })),
  );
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
  session = await browser.signIn();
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

test('a server with an audience gets a token from the standard exchange', async () => {
  const token = await harness.identity.sign(AUDIENCE);
  const { reply, tools, bearers, grants } = await run('responses', token, false, [TRADE]);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(tools, ['echo']);
  assert.deepEqual(bearers, [`Bearer ${tradedFor(token)}`]);
  assert.deepEqual(grants, [
    { type: 'trade', assertion: token, scope: undefined, audience: TRADED },
  ]);

  const stored = await run('responses', key, false, [TRADE]);
  assert.equal(stored.reply.status, 200, JSON.stringify(stored.reply.body));
  assert.match(stored.bearers[0], /^Bearer traded\(golden-access-/);
});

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

test('a token the provider ended early is renewed once for calls made together', async () => {
  const both = [TOOL, TRADE];
  const { bearers: before } = await watch(
    say,
    both,
    both.map((name) => ({ name, args: { value: 'one' } })),
  );
  assert.equal(before.length, 2);

  const { reply, tools, bearers, grants } = await watch(
    (agent) => {
      /* The provider ends the token of the sign-in, and each server what was made from it. */
      harness.identity.endAccess();
      for (const bearer of before) harness.mcp.refused.add(bearer);
      harness.mcp.together = 3;
      return say(agent);
    },
    both,
    [
      { name: TOOL, args: { value: 'one' } },
      { name: TOOL, args: { value: 'two' } },
      /* The provider answers the standard exchange with another code for the same thing. */
      { name: TRADE, args: { value: 'three' } },
    ],
  );
  assert.equal(reply.status, 200, JSON.stringify(reply.answer));
  assert.deepEqual(tools, ['echo', 'echo', 'echo']);
  assert.equal(grants.filter(({ type }) => type === 'refresh_token').length, 1);
  assert.equal(bearers.length, 2);
  const [exchanged, traded] = bearers.sort();
  assert.match(exchanged, /^Bearer exchanged\(golden-access-/);
  assert.equal(traded, exchanged.replace('exchanged', 'traded'));
  assert.ok(!before.includes(exchanged));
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
  const publish: ToolUse = {
    name: 'create_artifact',
    args: {
      title: 'Sales',
      kind: 'html',
      files: [{ path: 'index.html', content: '<h1>Sales</h1>' }],
      live: [{ name: 'sales', tool: TOOL, arguments: { value: 'one' } }],
    },
  };
  const { reply, bearers } = await watch(say, [TOOL, 'artifact_tools'], [publish]);
  assert.equal(reply.status, 200, JSON.stringify(reply.answer));
  const answer = at(harness.provider.attempts[1]?.messages, 2, 'content');
  assert.deepEqual(at(parse(String(answer)), 'live'), [['exchanged', 'echo']], String(answer));
  assert.match(bearers[0], /^Bearer exchanged\(golden-access-/);
});

async function scheduled(tool: string) {
  return watch(
    async (agent) => {
      const made = await browser.open('/api/schedules', {
        token: session,
        body: {
          name: 'Golden schedule',
          prompt: 'What is new?',
          agent_id: agent,
          cadence: DAILY,
          timezone: 'America/New_York',
          target: 'new',
          enabled: true,
          clientRequestId: `golden-signed-in-${tool}`,
        },
      });
      const id = text(await made.json(), 'id');
      await browser.open(`/api/schedules/${id}/run`, { token: session, body: {} });
      await wait(`/api/schedules/${id}`, (body) => {
        const status = at(body, 'lastRun', 'status');
        return status !== undefined && status !== 'started';
      });
    },
    [tool],
    [{ name: tool, args: { value: 'one' } }],
  );
}

test('a schedule uses the sign-in its owner left', async () => {
  const { tools, bearers } = await scheduled(TOOL);
  assert.deepEqual(tools, ['echo']);
  assert.match(bearers[0], /^Bearer exchanged\(golden-access-/);
});

test('a schedule uses it for the standard exchange too', async () => {
  const { tools, bearers } = await scheduled(TRADE);
  assert.deepEqual(tools, ['echo']);
  assert.match(bearers[0], /^Bearer traded\(golden-access-/);
});

/** What this server keeps in Redis, and which of it names a token of the provider. */
async function shared() {
  const redis = new Redis(REDIS_URI);
  try {
    const keys = await redis.keys(`*${harness.server.prefix}*`);
    const texts = await Promise.all(
      keys.map(async (name) => ((await redis.type(name)) === 'string' ? redis.get(name) : '')),
    );
    return {
      keys,
      sealed: texts.some((value) => value?.includes('"sealed":"')),
      readable: keys.filter((_name, index) => /golden-(access|refresh)-/.test(texts[index] ?? '')),
    };
  } finally {
    redis.disconnect();
  }
}

test('no token of the sign-in can be read in Redis', async (t) => {
  if (!HOSTED) return t.skip('one process shares nothing');
  await watch(say);
  const { keys, sealed, readable } = await shared();
  assert.ok(sealed);
  assert.deepEqual(readable, []);
  const exchanged = keys.filter((name) => name.includes('OPENID_EXCHANGED_TOKENS'));
  assert.ok(exchanged.length > 0);
  /* The process that executes runs has no key to seal with, and writes none of them. */
  assert.ok(exchanged.every((name) => name.includes('OPENID_EXCHANGED_TOKENS_SEALED')));
});

test('an administrator signs in to the admin panel with a code that works once', async () => {
  await harness.store.db
    .collection('users')
    .updateOne({ email: 'signed-in@example.com' }, { $set: { role: 'ADMIN' } });
  const admin = new Browser(harness);
  const verifier = randomBytes(32).toString('hex');
  const challenge = createHash('sha256').update(verifier).digest('hex');
  const start = await admin.open(`/api/admin/oauth/openid?code_challenge=${challenge}`);
  const back = new URL(await admin.agree(start.headers.get('location')));
  assert.equal(back.pathname, '/auth/openid/callback', back.search);
  if (HOSTED) assert.deepEqual((await shared()).readable, []);

  const exchange = (code_verifier: string) =>
    harness.client.request('/api/admin/oauth/exchange', {
      headers: { origin: back.origin },
      body: { code: back.searchParams.get('code'), code_verifier },
    });
  const taken = await exchange(verifier);
  const body: unknown = await taken.json();
  assert.equal(taken.status, 200, JSON.stringify(body));
  assert.equal(at(body, 'user', 'email'), 'signed-in@example.com');
  const panel = await harness.client.request('/api/admin/verify', { token: text(body, 'token') });
  assert.equal(panel.status, 200);
  assert.equal((await exchange(verifier)).status, 401);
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
