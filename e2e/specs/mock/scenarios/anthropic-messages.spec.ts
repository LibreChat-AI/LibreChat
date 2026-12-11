import { randomUUID } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { createValidPdf } from '../../../../packages/api/src/files/encode/pdf.fixture';
import { expect, test } from '@playwright/test';
import { loginAdmin } from '../content-filters.helpers';
import cleanupUser from '../../../setup/cleanupUser';
import { withMongo } from '../db';

test('official Anthropic client uses the public Messages route for JSON, SSE and a client tool continuation @scenario:anthropic-messages', async ({
  playwright,
  baseURL,
}) => {
  test.setTimeout(120000);
  const request = await playwright.request.newContext({ baseURL });
  const headers = { Authorization: 'Bearer ' + (await loginAdmin(request)) };
  const other = {
    email: 'messages-' + randomUUID() + '@example.com',
    name: 'Other Messages caller',
    password: 'MessagesTest123!',
  };
  const stranger = await playwright.request.newContext({ baseURL });
  let model: string | undefined;
  let keyId: string | undefined;
  try {
    const created = await request.post('/api/agents', {
      headers,
      data: {
        name: 'Anthropic fixture ' + randomUUID(),
        provider: 'Mock Provider A',
        model: 'mock-model-a',
        model_parameters: {},
        tools: [],
      },
    });
    expect(created.status(), await created.text()).toBe(201);
    model = (await created.json()).id;
    const key = await request.post('/api/api-keys', {
      headers,
      data: { name: 'Messages compatibility' },
    });
    expect(key.status(), await key.text()).toBe(201);
    const credentials = await key.json();
    keyId = credentials.id;
    const client = new Anthropic({
      apiKey: credentials.key,
      baseURL: baseURL + '/api/agents',
      maxRetries: 0,
    });
    const data = {
      model: model!,
      max_tokens: 128,
      messages: [{ role: 'user' as const, content: 'E2E_STORED_CLIENT_TOOLS:single' }],
      tools: [
        {
          name: 'client_lookup',
          input_schema: { type: 'object' as const, properties: { key: { type: 'string' } } },
        },
      ],
    };
    const createdMessage = await client.messages.create(data);
    expect(createdMessage).toMatchObject({
      type: 'message',
      role: 'assistant',
      stop_reason: 'tool_use',
      model,
      content: [
        { type: 'tool_use', id: 'call_a', name: 'client_lookup', input: { key: 'call_a' } },
      ],
    });
    expect(createdMessage.usage.output_tokens).toBeGreaterThan(0);
    const read = (id: string, key: string) =>
      request.get('/api/agents/v1/responses/' + id, {
        headers: { Authorization: 'Bearer ' + key },
      });
    expect((await read(createdMessage.id, credentials.key)).status()).toBe(404);
    const extended = { ...data, store: true };
    const saved = await client.messages.create(extended);
    const retrieved = await read(saved.id, credentials.key);
    expect(retrieved.status(), await retrieved.text()).toBe(200);
    expect(await retrieved.json()).toMatchObject({
      id: saved.id,
      store: true,
      output: [{ type: 'function_call', call_id: 'call_a', name: 'client_lookup' }],
    });
    const registered = await stranger.post('/api/auth/register', {
      data: { ...other, confirm_password: other.password },
    });
    expect(registered.ok(), await registered.text()).toBe(true);
    await withMongo(async (db) => {
      await db.collection('users').updateOne({ email: other.email }, { $set: { role: 'ADMIN' } });
    });
    const login = await stranger.post('/api/auth/login', {
      data: { email: other.email, password: other.password },
    });
    expect(login.status()).toBe(200);
    const otherKey = await stranger.post('/api/api-keys', {
      headers: { Authorization: 'Bearer ' + (await login.json()).token },
      data: { name: 'Isolation fixture' },
    });
    expect(otherKey.status(), await otherKey.text()).toBe(201);
    const outsider = (await otherKey.json()).key;
    const foreign = await read(saved.id, outsider);
    expect(foreign.status()).toBe(404);
    expect(await foreign.text()).not.toContain('call_a');
    const stream = client.messages.stream(data);
    const events: string[] = [];
    stream.on('streamEvent', (e) => events.push(e.type));
    const { response: streamResponse } = await stream.withResponse();
    expect(streamResponse.headers.get('cache-control')).toContain('no-transform');
    const streamed = await stream.finalMessage();
    expect(events).toEqual(
      expect.arrayContaining([
        'message_start',
        'content_block_start',
        'content_block_delta',
        'content_block_stop',
        'message_delta',
        'message_stop',
      ]),
    );
    expect(streamed.content).toEqual(createdMessage.content);
    expect(streamed.usage).toEqual(createdMessage.usage);
    const replay = await client.messages.create({
      ...data,
      messages: [
        ...data.messages,
        { role: 'assistant', content: createdMessage.content },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call_a', content: 'caller result' }],
        },
      ],
    });
    expect(replay.stop_reason).toBe('end_turn');
    expect(JSON.stringify(replay.content)).toContain('caller result');
    const disconnected = client.messages.stream({
      ...data,
      tools: [],
      messages: [{ role: 'user', content: 'E2E_SLOW_REPLY:messages-cancel' }],
    });
    const [firstEvent] = await new Promise<[{ type: string }]>((resolve) =>
      disconnected.once('streamEvent', (event) => resolve([event])),
    );
    expect(firstEvent.type).toBe('message_start');
    disconnected.abort();
    await expect(disconnected.done()).rejects.toThrow(/abort/i);
    const denied = await request.post('/api/agents/v1/messages', {
      data,
      headers: { 'anthropic-version': '2023-06-01', 'x-api-key': 'invalid' },
    });
    expect(denied.status()).toBe(401);
    expect(await denied.json()).toMatchObject({
      type: 'error',
      error: { type: 'authentication_error' },
    });
    const rawHeaders = {
      'x-api-key': credentials.key,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json',
    };
    if (process.env.TRUST_TENANT_HEADER === 'true') {
      const reserved = await request.post('/api/agents/v1/messages', {
        headers: { ...rawHeaders, 'x-tenant-id': '_' },
        data,
      });
      expect(reserved.status()).toBe(400);
      expect(await reserved.json()).toMatchObject({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'Reserved tenant identifier' },
      });
      const tenant = await request.post('/api/agents/v1/messages', {
        headers: { ...rawHeaders, 'x-tenant-id': 'unrelated-org' },
        data,
      });
      expect([401, 403, 404]).toContain(tenant.status());
      expect(await tenant.text()).not.toContain('call_a');
    }
    const oversized = await request.post('/api/agents/v1/messages', {
      headers: rawHeaders,
      data: JSON.stringify({
        ...data,
        messages: [
          { role: 'user', content: 'sensitive-body-marker' + 'x'.repeat(3 * 1024 * 1024) },
        ],
      }),
    });
    expect(oversized.status()).toBe(413);
    expect((await oversized.json()).error.type).toBe('request_too_large');
    expect(await oversized.text()).not.toContain('sensitive-body-marker');
    const badJson = await request.post('/api/agents/v1/messages', {
      headers: rawHeaders,
      data: '{"secret-marker":',
    });
    expect(badJson.status()).toBe(400);
    expect((await badJson.json()).error.type).toBe('invalid_request_error');
    expect(await badJson.text()).not.toContain('secret-marker');
    const file = await client.messages.create({
      model: model!,
      max_tokens: 128,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'E2E_ASSERT_PROVIDER_FILE:proof.txt' },
            {
              type: 'document',
              title: 'proof.txt',
              source: { type: 'text', media_type: 'text/plain', data: 'file contents' },
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(file.content)).toContain('E2E provider file assertion passed: proof.txt');
    const malformed = await request.post('/api/agents/v1/messages', {
      headers: { 'x-api-key': credentials.key, 'anthropic-version': '2023-06-01' },
      data: { ...data, max_tokens: -1 },
    });
    expect(malformed.status()).toBe(400);
    expect(await malformed.json()).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error' },
    });
  } finally {
    if (keyId) await request.delete('/api/api-keys/' + keyId, { headers });
    if (model) await request.delete('/api/agents/' + model, { headers });
    await cleanupUser(other);
    await stranger.dispose();
    await request.dispose();
  }
});

test('host-issued redacted thinking replays through the native SDK in JSON and SSE @scenario:anthropic-reasoning', async ({
  playwright,
  baseURL,
}) => {
  const api = await playwright.request.newContext({ baseURL });
  const headers = { Authorization: 'Bearer ' + (await loginAdmin(api)) };
  const created = await api.post('/api/agents', {
    headers,
    data: {
      name: 'Messages reasoning ' + randomUUID(),
      provider: 'Mock Responses Transport',
      model: 'mock-native',
      model_parameters: {},
      tools: [],
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const model = (await created.json()).id;
  const result = await api.post('/api/api-keys', { headers, data: { name: 'Messages replay' } });
  expect(result.status()).toBe(201);
  const key = await result.json();
  const client = new Anthropic({
    apiKey: key.key,
    baseURL: baseURL + '/api/agents',
    maxRetries: 0,
  });
  try {
    for (const stream of [false, true]) {
      const nonce = randomUUID();
      const marker = 'E2E_NATIVE_REASONING:' + nonce;
      const ask = { role: 'user' as const, content: marker + ':first:stateless' };
      const body = { model, max_tokens: 128, messages: [ask] };
      const first = stream
        ? await client.messages.stream(body).finalMessage()
        : await client.messages.create(body);
      expect(JSON.stringify(first)).not.toMatch(/fixture-private-|resp_provider_/);
      const block = first.content.find((b) => b.type === 'redacted_thinking');
      expect(block?.data).toMatch(/^lc_messages_1\./);
      const follow = {
        model,
        max_tokens: 128,
        messages: [
          ask,
          { role: 'assistant' as const, content: first.content },
          { role: 'user' as const, content: marker + ':next:stateless' },
        ],
      };
      const returned = stream
        ? await client.messages.stream(follow).finalMessage()
        : await client.messages.create(follow);
      expect(JSON.stringify(returned.content)).toContain('Verified provider wire');
      const tampered = await api.post('/api/agents/v1/messages', {
        headers: { 'x-api-key': key.key, 'anthropic-version': '2023-06-01' },
        data: {
          ...follow,
          messages: [
            ask,
            { role: 'assistant', content: [{ type: 'text', text: 'substituted answer' }, block] },
            follow.messages[2],
          ],
        },
      });
      expect(tampered.status()).toBe(400);
      expect(await tampered.text()).not.toContain('fixture-private-');
    }
  } finally {
    await api.delete('/api/api-keys/' + key.id, { headers });
    await api.delete('/api/agents/' + model, { headers });
    await api.dispose();
  }
});

test('native Anthropic provider receives the signed assistant turn and failed tool result @scenario:anthropic-signed-tool', async ({
  playwright,
  baseURL,
}) => {
  test.skip(
    process.env.E2E_ANTHROPIC_MESSAGES !== 'true',
    'Uses the isolated native Anthropic transport fixture.',
  );
  const api = await playwright.request.newContext({ baseURL });
  const headers = { Authorization: 'Bearer ' + (await loginAdmin(api)) };
  const created = await api.post('/api/agents', {
    headers,
    data: {
      name: 'Native Messages ' + randomUUID(),
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      model_parameters: {},
      tools: [],
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const model = (await created.json()).id;
  const keyResponse = await api.post('/api/api-keys', {
    headers,
    data: { name: 'Native tool failure' },
  });
  expect(keyResponse.status()).toBe(201);
  const key = await keyResponse.json();
  const client = new Anthropic({
    apiKey: key.key,
    baseURL: baseURL + '/api/agents',
    maxRetries: 0,
  });
  try {
    const ask = { role: 'user' as const, content: 'E2E_ANTHROPIC_WIRE: read lookup' };
    const tools = [
      {
        name: 'lookup',
        input_schema: { type: 'object' as const, properties: { key: { type: 'string' } } },
      },
    ];
    const receipts: object[] = [];
    const provider =
      'http://127.0.0.1:' + (process.env.E2E_LABEL_PORT ?? '8889') + '/__e2e/requests';
    const providerCalls = async () =>
      ((await (await fetch(provider)).json()).requests as Array<{ protocol?: string }>).filter(
        (r) => r.protocol === 'messages',
      ).length;
    for (const stop of ['max_tokens', 'refusal'] as const) {
      const interrupted = {
        model,
        max_tokens: 51,
        tools,
        store: true,
        messages: [{ role: 'user' as const, content: 'E2E_ANTHROPIC_WIRE: stop ' + stop }],
      };
      for (const stream of [false, true]) {
        const before = await providerCalls();
        const reply = stream
          ? await client.messages.stream(interrupted).finalMessage()
          : await client.messages.create(interrupted);
        expect(reply.stop_reason).toBe(stop);
        expect(reply.usage).toMatchObject({ input_tokens: 20, output_tokens: 8 });
        expect(reply.content).toEqual([
          { type: 'text', text: 'Complete prefix.' },
          { type: 'tool_use', id: 'toolu_complete', name: 'lookup', input: { key: 'earlier' } },
          ...(stop === 'refusal'
            ? [{ type: 'tool_use', id: 'toolu_fixture', name: 'lookup', input: { key: 'x' } }]
            : []),
        ]);
        const lookup = () =>
          api.get('/api/agents/v1/responses/' + reply.id, {
            headers: { authorization: 'Bearer ' + key.key },
          });
        const ledger = () =>
          withMongo(async (db) =>
            db.collection('transactions').find({ messageId: reply.id }).sort({ _id: 1 }).toArray(),
          );
        await expect.poll(async () => (await ledger()).length).toBe(2);
        const entries = await ledger();
        const amount = (kind: string) =>
          entries
            .filter((e) => e.tokenType === kind)
            .reduce((sum, e) => sum + Math.abs(e.rawAmount), 0);
        expect(amount('prompt')).toBe(reply.usage.input_tokens);
        expect(amount('completion')).toBe(reply.usage.output_tokens);
        for (let read = 0; read < 2; read++) {
          const stored = await lookup();
          expect(stored.status()).toBe(200);
          const value = await stored.json();
          expect(value).toMatchObject({
            status: 'incomplete',
            incomplete_details: {
              reason: stop === 'refusal' ? 'content_filter' : 'max_output_tokens',
            },
          });
          expect(
            value.output.map(
              (item: {
                type: string;
                content?: Array<{ text: string }>;
                call_id?: string;
                name?: string;
                arguments?: string;
              }) =>
                item.type === 'message'
                  ? { type: 'text', text: item.content?.[0]?.text }
                  : {
                      type: item.type,
                      id: item.call_id,
                      name: item.name,
                      input: item.arguments && JSON.parse(item.arguments),
                    },
            ),
          ).toEqual(
            reply.content.map((block) =>
              block.type === 'tool_use' ? { ...block, type: 'function_call' } : block,
            ),
          );
        }
        const saved = await withMongo((db) =>
          db
            .collection('messages')
            .findOne(
              { messageId: reply.id },
              { projection: { 'metadata.responseReceipt.outputLayout': 1 } },
            ),
        );
        const layout = saved?.metadata?.responseReceipt?.outputLayout;
        expect(Array.isArray(layout)).toBe(true);
        expect(layout.some((item: { pendingClientTool?: boolean }) => item.pendingClientTool)).toBe(
          false,
        );
        expect(await ledger()).toEqual(entries);
        const dispatches = (await providerCalls()) - before;
        expect(dispatches).toBe(1);
        receipts.push({
          stop,
          transport: stream ? 'sse' : 'json',
          content: reply.content,
          inputTokens: reply.usage.input_tokens,
          outputTokens: reply.usage.output_tokens,
          providerCalls: dispatches,
          retainedReads: 2,
          billingEntries: entries.length,
          pendingCallerTools: 0,
          toolOutputs: 0,
        });
      }
    }
    await test.info().attach('interrupted-messages', {
      body: JSON.stringify(receipts),
      contentType: 'application/json',
    });
    const first = await client.messages.create({
      model,
      max_tokens: 51,
      messages: [ask],
      tools,
      tool_choice: { type: 'tool', name: 'lookup', disable_parallel_tool_use: true },
    });
    expect(first.stop_reason).toBe('tool_use');
    expect(first.content.some((p) => p.type === 'tool_use' && p.id === 'toolu_fixture')).toBe(true);
    expect(first.content.some((p) => p.type === 'redacted_thinking')).toBe(true);
    expect(JSON.stringify(first)).not.toMatch(
      /fixture private reasoning|fixture signed state|fixture redacted state/,
    );
    const follow = await client.messages.create({
      model,
      max_tokens: 50,
      tools,
      messages: [
        ask,
        { role: 'assistant', content: first.content },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_fixture',
              is_error: true,
              content: 'fixture failure',
            },
            { type: 'text', text: 'E2E_ANTHROPIC_WIRE: continue' },
          ],
        },
      ],
    });
    expect(JSON.stringify(follow.content)).toContain(
      'Verified signed failed tool on provider wire',
    );
  } finally {
    await api.delete('/api/api-keys/' + key.id, { headers });
    await api.delete('/api/agents/' + model, { headers });
    await api.dispose();
  }
});

test('retains caller schemas and native PDFs from unsigned adaptive tool history on the provider wire @scenario:anthropic-messages-wire', async ({
  playwright,
  baseURL,
}) => {
  test.skip(process.env.E2E_ANTHROPIC_MESSAGES !== 'true', 'Uses the local Anthropic provider.');
  const api = await playwright.request.newContext({ baseURL });
  const headers = { Authorization: 'Bearer ' + (await loginAdmin(api)) };
  const created = await api.post('/api/agents', {
    headers,
    data: {
      name: 'Messages document replay ' + randomUUID(),
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      model_parameters: { thinking: true },
      tools: [],
    },
  });
  expect(created.status()).toBe(201);
  const model = (await created.json()).id;
  const minted = await api.post('/api/api-keys', { headers, data: { name: 'Messages wire' } });
  expect(minted.status()).toBe(201);
  const key = await minted.json();
  const client = new Anthropic({
    apiKey: key.key,
    baseURL: baseURL + '/api/agents',
    maxRetries: 0,
  });
  const input_schema = {
    type: 'object' as const,
    properties: { id: { $ref: '#/$defs/id' } },
    $defs: { id: { type: 'string' } },
    required: ['id'],
  };
  const pdf = createValidPdf(1).toString('base64');
  const marker = 'E2E_ANTHROPIC_WIRE: unsigned ' + randomUUID();
  const body: Anthropic.MessageCreateParamsNonStreaming = {
    model,
    max_tokens: 8192,
    tools: [{ name: 'lookup', input_schema }],
    messages: [
      { role: 'user', content: marker },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_file', name: 'lookup', input: { id: 'one' } }],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_file',
            content: [
              { type: 'text', text: marker + ' before' },
              {
                type: 'document',
                title: 'fixture.pdf',
                source: { type: 'base64', media_type: 'application/pdf', data: pdf },
              },
              { type: 'text', text: 'after file' },
            ],
          },
        ],
      },
    ],
  };
  const provider = 'http://127.0.0.1:' + (process.env.E2E_LABEL_PORT ?? '8889') + '/__e2e/requests';
  const captured = async () =>
    (
      (await (await fetch(provider)).json()).requests as Array<{
        protocol?: string;
        prompt: string;
        thinking?: { type: string };
        tools: Anthropic.Tool[];
        messages: Array<{ role: string; content: Anthropic.ContentBlockParam[] | string }>;
      }>
    ).filter((r) => r.protocol === 'messages');
  try {
    for (const stream of [false, true]) {
      const count = (await captured()).length;
      const reply = stream
        ? await client.messages.stream(body).finalMessage()
        : await client.messages.create(body);
      expect(reply.stop_reason).toBe('end_turn');
      const calls = (await captured()).slice(count);
      expect(calls).toHaveLength(1);
      const [wire] = calls;
      expect(wire.thinking?.type).toBe('adaptive');
      expect(wire.messages.map((m) => m.role)).toEqual(['user', 'user']);
      const parts = wire.messages.at(-1)!.content;
      expect(parts).toEqual([
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining('Tool: ' + marker + ' before'),
        }),
        expect.objectContaining({
          type: 'document',
          source: { type: 'base64', media_type: 'application/pdf', data: pdf },
        }),
        expect.objectContaining({ type: 'text', text: 'Tool: after file' }),
      ]);
      const firstPart = Array.isArray(parts) && parts[0];
      expect(firstPart && firstPart.type === 'text' && firstPart.text.split('\n').at(-1)).toBe(
        'Tool: ' + marker + ' before',
      );
      const text = wire.messages.flatMap((m) =>
        typeof m.content === 'string'
          ? [m.content]
          : m.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])),
      );
      expect(text.join('')).not.toContain(pdf);
      expect(wire.tools.find((t) => t.name === 'lookup')?.input_schema).toMatchObject(input_schema);
    }
    const before = (await captured()).length;
    const raw = { 'anthropic-version': '2023-06-01', 'x-api-key': key.key };
    let deep: object = {};
    for (let i = 0; i < 100; i++) deep = { properties: { nested: deep } };
    for (const invalid of [
      deep,
      { $where: 'invalid' },
      { $ref: 'https://example.invalid/schema' },
      { default: { $ref: '#/properties/id' } },
    ]) {
      const data = {
        ...body,
        tools: [{ name: 'lookup', input_schema: { type: 'object', ...invalid } }],
      };
      const denied = await api.post('/api/agents/v1/messages', {
        headers: { ...raw, 'x-api-key': 'invalid' },
        data,
      });
      expect(denied.status()).toBe(401);
      const rejected = await api.post('/api/agents/v1/messages', { headers: raw, data });
      expect(rejected.status()).toBe(400);
      expect((await rejected.json()).error.type).toBe('invalid_request_error');
    }
    expect((await captured()).length).toBe(before);
  } finally {
    await api.delete('/api/api-keys/' + key.id, { headers });
    await api.delete('/api/agents/' + model, { headers });
    await api.dispose();
  }
});
