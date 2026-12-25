import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arrived, ask, Remote, ROUTES } from './remote.mts';
import { MODELS, OWN, PROVIDER } from './config.mts';
import { Case, setup } from './harness.mts';
import { at, isRecord, parse, text } from './json.mts';
import { STOCK } from './provider.mts';
import { CLIENT } from './idp.mts';
import { Chat } from './chat.mts';

/**
 * Runs that use a credential the app keeps: a person's own key for a provider, the key an action's
 * author gave it, one an administrator set in the admin panel, what MCP servers are called with, and
 * the token the app signs for the code service. `npm run e2e:golden:host` runs the same cases with the runs in another process.
 */
const harness = setup({ replicated: true, stored: true, code: true });
const chat = new Chat(harness);
const remote = new Remote(harness);
const { client, identity, mcp, provider } = harness;

/** Starts one run of an agent through each of the ways in. */
const WAYS: Record<string, (agent: string) => Promise<void>> = {
  'web chat': async (agent) => {
    await chat.run(chat.turn(agent, 'Hi'));
    await harness.store.settled(() => chat.idle());
  },
  ...Object.fromEntries(
    ROUTES.map((route) => [
      route,
      async (agent: string) => {
        const reply = await remote.post(route, ask(route, agent, 'Hi'));
        assert.equal(reply.status, 200, JSON.stringify(reply.body));
      },
    ]),
  ),
  background: async (agent) => {
    const reply = await remote.post(
      'responses',
      ask('responses', agent, 'Hi', { background: true }),
    );
    const done = await remote.poll(text(reply.body, 'id'));
    assert.equal(at(done.body, 'status'), 'completed', JSON.stringify(done.body));
  },
};

/** Creates an agent whose model is called with the key its endpoint has for this person. */
async function agentOn(endpoint: string, model: string): Promise<string> {
  const { token } = harness.owner;
  const body = {
    name: 'Golden stored',
    provider: endpoint,
    model,
    model_parameters: {},
    tools: [],
  };
  return text(await client.expect('/api/agents', { token, body }), 'id');
}

/** Gives an agent the action that reads the stock. */
async function addStock(agent: string, signIn: Record<string, unknown>) {
  const { token } = harness.owner;
  const { origin } = new URL(text(harness.server.config, 'endpoints', 'custom', 0, 'baseURL'));
  const operation = {
    operationId: 'readStock',
    summary: 'Reads the stock',
    parameters: [{ name: 'item', in: 'query', required: true, schema: { type: 'string' } }],
    responses: { 200: { description: 'The stock' } },
  };
  const saved = await client.expect(`/api/agents/actions/${agent}`, {
    token,
    body: {
      functions: [
        {
          type: 'function',
          function: {
            name: 'readStock',
            description: 'Reads the stock',
            parameters: { type: 'object', properties: { item: { type: 'string' } } },
          },
        },
      ],
      metadata: {
        ...signIn,
        domain: origin,
        raw_spec: JSON.stringify({
          openapi: '3.0.0',
          info: { title: 'Stock', version: '1' },
          servers: [{ url: origin }],
          paths: { [STOCK]: { get: operation } },
        }),
      },
    },
  });
  return { tool: text(saved, 0, 'tools', 0), id: text(saved, 1, 'action_id') };
}

for (const [way, start] of Object.entries(WAYS)) {
  test(`${way}: a person's own key goes to the provider`, async () => {
    const { token } = harness.owner;
    const value = JSON.stringify({ apiKey: `own-key-${way.length}` });
    await client.expect('/api/keys', { method: 'PUT', token, body: { name: OWN, value } });
    const agent = await agentOn(OWN, MODELS.other);

    provider.clear();
    new Case(harness).script('other', { text: ['Done'] });
    await start(agent);
    assert.deepEqual(provider.bearers, [`Bearer own-key-${way.length}`]);
  });

  test(`${way}: an action is called with the key its author gave it`, async () => {
    const agent = await agentOn(PROVIDER, MODELS.main);
    const { tool } = await addStock(agent, {
      api_key: 'author-key',
      auth: { type: 'service_http', authorization_type: 'bearer' },
    });

    provider.clear();
    new Case(harness).script(
      'main',
      { tools: [{ name: tool, args: { item: 'tea' } }] },
      { text: ['Done'] },
    );
    await start(agent);
    const model = 'Bearer golden-provider-key';
    assert.deepEqual(provider.bearers, [model, 'Bearer author-key', model]);
    assert.match(JSON.stringify(provider.attempts[1].messages), /left/);
  });

  test(`${way}: the code service is told whose run it is`, async () => {
    const { token, id } = harness.owner;
    const agent = await agentOn(PROVIDER, MODELS.main);
    await client.expect(`/api/agents/${agent}`, {
      method: 'PATCH',
      token,
      body: { tools: ['execute_code'] },
    });
    const before = (await harness.code.bearers()).length;
    provider.clear();
    const call = { name: 'bash_tool', args: { command: 'date' } };
    new Case(harness).script('main', { tools: [call] }, { text: ['Done'] });
    await start(agent);
    const [bearer, ...more] = (await harness.code.bearers()).slice(before);
    assert.equal(more.length, 0);
    const payload = String(bearer).split('.')[1];
    const claims = parse(Buffer.from(payload, 'base64url').toString('utf8'));
    assert.ok(isRecord(claims) && Object.values(claims).includes(id), JSON.stringify(claims));
  });
}

/** The tool of a server is called once through each of the ways in. */
async function callEach(
  server: string,
  check: (way: string) => void,
  before: (way: string) => Promise<void>,
) {
  const tool = `echo_mcp_${server}`;
  const agent = await new Case(harness).agent('stored', { tools: [tool] });
  for (const [way, start] of Object.entries(WAYS)) {
    await before(way);
    mcp.clear();
    provider.clear();
    const call = { name: tool, args: { value: way } };
    new Case(harness).script('main', { tools: [call] }, { text: ['Done'] });
    await start(agent);
    assert.deepEqual(
      mcp.toolCalls().map(({ args }) => args),
      [{ value: way }],
      way,
    );
    check(way);
  }
}

test('an MCP server gets the value that a person saved for it, also once it was replaced', async () => {
  const { token } = harness.owner;
  await callEach(
    'valued',
    (way) => assert.equal(mcp.toolCalls()[0].headers.value, `saved for ${way}`),
    async (way) => {
      const auth = { GOLDEN_VALUE: `saved for ${way}` };
      const body = { pluginKey: 'mcp_valued', action: 'install', auth };
      const saved = await client.request('/api/user/plugins', { method: 'POST', token, body });
      assert.equal(saved.status, 200);
    },
  );
});

test('an MCP server that a person added is called with its key', async () => {
  const { token } = harness.owner;
  const base = text(harness.server.config, 'mcpSettings', 'allowedDomains', 0);
  const apiKey = { source: 'admin', key: 'server-key', authorization_type: 'bearer' };
  const config = { type: 'streamable-http', url: `${base}/keyed`, title: 'Keyed', apiKey };
  const added = await client.expect('/api/mcp/servers', { token, body: { config } });
  await callEach(
    text(added, 'serverName'),
    () => assert.deepEqual([...new Set(mcp.bearers)], ['Bearer server-key']),
    async () => {},
  );
});

test("a person's sign-in to an MCP server is renewed when the server refuses it", async () => {
  mcp.clear();
  provider.clear();
  const agent = await new Case(harness).agent('stored', { tools: ['echo_mcp_renewed'] });
  new Case(harness).script(
    'main',
    { tools: [{ name: 'echo_mcp_renewed', args: { value: 'first' } }] },
    { text: ['Done'] },
  );
  const started = await chat.start(chat.turn(agent, 'Use the tool'));
  const stream = await chat.follow(started);
  await arrived(stream, '/authorize');
  const link = /http[^"]*\/authorize[^"]*/.exec(JSON.stringify(stream.frames))?.[0] ?? '';
  await chat.signIn('/api/mcp/renewed', link);
  await stream.ended;
  await harness.store.settled(() => chat.idle());
  assert.equal(mcp.toolCalls().length, 1, 'the chat goes on with the tools of the server');
  assert.deepEqual(mcp.grants, ['authorization_code']);

  await callEach(
    'renewed',
    () => assert.deepEqual(mcp.grants, ['refresh_token']),
    async () => mcp.expire(),
  );
});

for (const [ending, isRefused] of [
  ['the chat goes on with the token', false],
  ['the model is told when that fails', true],
] as const) {
  test(`a person signs in to the service of an action during a chat: ${ending}`, async () => {
    provider.clear();
    identity.grants = [];
    const agent = await agentOn(PROVIDER, MODELS.main);
    const { tool, id } = await addStock(agent, {
      oauth_client_id: CLIENT.id,
      oauth_client_secret: CLIENT.secret,
      auth: {
        type: 'oauth',
        scope: 'read',
        client_url: `${identity.issuer}/${isRefused ? 'nowhere' : 'token'}`,
        authorization_url: `${identity.issuer}/authorize`,
        token_exchange_method: 'default_post',
      },
    });
    const use = { tools: [{ name: tool, args: { item: 'tea' } }] };
    new Case(harness).script('main', use, { text: ['Done'] });
    const stream = await chat.follow(await chat.start(chat.turn(agent, 'Use the tool')));
    await arrived(stream, '/authorize');
    const link = /http[^"]*\/authorize[^"]*/.exec(JSON.stringify(stream.frames))?.[0] ?? '';
    const back = await chat.signIn(`/api/actions/${id}`, link);
    assert.match(text(back, 'location'), isRefused ? /oauth\/error/ : /oauth\/success/);
    await stream.ended;
    await harness.store.settled(() => chat.idle());

    const model = 'Bearer golden-provider-key';
    const calls = provider.bearers.slice(1, -1);
    assert.deepEqual(provider.bearers, [model, ...calls, model]);
    assert.equal(calls.length, isRefused ? 0 : 1);
    const told = JSON.stringify(provider.attempts[1].messages);
    assert.match(told, isRefused ? /[Aa]uthentication/ : /left/);
    if (isRefused) return;
    assert.match(calls.join(), /^Bearer golden-access-/);

    /** The next chat finds the token, and nobody is asked again. */
    provider.clear();
    new Case(harness).script('main', use, { text: ['Done'] });
    await WAYS['web chat'](agent);
    assert.deepEqual(provider.bearers, [model, ...calls, model]);
    assert.equal(identity.grants.length, 1);
  });
}

test('a key set in the admin panel goes to its provider, also once it was replaced', async () => {
  const { token } = harness.owner;
  const endpoint = at(harness.server.config, 'endpoints', 'custom', 0);
  assert.ok(isRecord(endpoint));
  const name = 'Golden Panel';
  let agent = '';
  for (const apiKey of ['panel-key', 'panel-key-2']) {
    await client.expect('/api/admin/config/role/ADMIN', {
      method: 'PUT',
      token,
      body: {
        priority: 1,
        overrides: { endpoints: { custom: [{ ...endpoint, name, apiKey }] } },
      },
    });
    agent ||= await agentOn(name, MODELS.main);
    provider.clear();
    new Case(harness).script('main', { text: ['Done'] });
    await WAYS.responses(agent);
    assert.deepEqual(provider.bearers, [`Bearer ${apiKey}`]);
  }
});
