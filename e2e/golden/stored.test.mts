import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ask, Remote, ROUTES } from './remote.mts';
import { MODELS, OWN, PROVIDER } from './config.mts';
import { Case, setup } from './harness.mts';
import { at, isRecord, parse, text } from './json.mts';
import { STOCK } from './provider.mts';
import { Chat } from './chat.mts';

/**
 * Runs that use a credential the app keeps: a person's own key for a provider, the key an action's
 * author gave it, one an administrator set in the admin panel, and the token the app signs for the
 * code service. `npm run e2e:golden:host` runs the same cases with the runs in another process.
 */
const harness = setup({ replicated: true, stored: true, code: true });
const chat = new Chat(harness);
const remote = new Remote(harness);
const { client, provider } = harness;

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
    const { token } = harness.owner;
    const agent = await agentOn(PROVIDER, MODELS.main);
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
          domain: origin,
          api_key: 'author-key',
          auth: { type: 'service_http', authorization_type: 'bearer' },
          raw_spec: JSON.stringify({
            openapi: '3.0.0',
            info: { title: 'Stock', version: '1' },
            servers: [{ url: origin }],
            paths: { [STOCK]: { get: operation } },
          }),
        },
      },
    });
    const tool = text(saved, 0, 'tools', 0);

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
