jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  return jest.requireActual('@librechat/data-schemas');
});

import { selectMemoryProvider } from './provider';
import { createMem0Provider } from './mem0';

const USER = 'employee-a';
const OTHER = 'employee-b';

interface Call {
  url: string;
  init: RequestInit;
}

function json(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function memory(overrides: Record<string, unknown> = {}) {
  return {
    id: 'mem-1',
    memory: 'Prefers concise answers',
    user_id: USER,
    created_at: '2026-12-16T00:00:00Z',
    ...overrides,
  };
}

function provider(handler: (call: Call) => Promise<Response> | Response) {
  const calls: Call[] = [];
  const fetchImpl = jest.fn(async (url: string, init: RequestInit = {}) => {
    const call = { url, init };
    calls.push(call);
    return handler(call);
  });
  const client = createMem0Provider({
    apiUrl: 'https://mem0.internal/api',
    apiKey: 'mem0-secret',
    timeoutMs: 50,
    retries: 1,
    fetch: fetchImpl,
  });
  if (!client) {
    throw new Error('provider was not created');
  }
  return { client, calls, fetchImpl };
}

describe('createMem0Provider', () => {
  it('searches with the session user in filters and drops other people', async () => {
    const { client, calls } = provider(() =>
      json({
        results: [memory(), memory({ id: 'mem-2', user_id: OTHER, memory: 'Other person' })],
      }),
    );

    const result = await client.search({
      userId: USER,
      query: 'concise',
      limit: 5,
      threshold: 0.2,
    });

    expect(result).toEqual({
      ok: true,
      value: [
        {
          id: 'mem-1',
          text: 'Prefers concise answers',
          userId: USER,
          createdAt: '2026-12-16T00:00:00Z',
        },
      ],
    });
    expect(calls[0]?.url).toBe('https://mem0.internal/api/search');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      query: 'concise',
      filters: { user_id: USER },
      top_k: 5,
      threshold: 0.2,
    });
    expect(new Headers(calls[0]?.init.headers).get('x-api-key')).toBe('mem0-secret');
    expect(calls[0]?.url).not.toContain('mem0-secret');
  });

  it('keeps a personal search from returning agent memories', async () => {
    const { client } = provider(() =>
      json({
        results: [memory(), memory({ id: 'mem-2', agent_id: 'agent-1', memory: 'Agent fact' })],
      }),
    );

    const result = await client.search({ userId: USER, query: 'facts' });

    expect(result.ok && result.value.map((record) => record.id)).toEqual(['mem-1']);
  });

  it('scopes an agent search to that agent', async () => {
    const { client, calls } = provider(() =>
      json({ results: [memory({ agent_id: 'agent-1' }), memory({ id: 'mem-2' })] }),
    );

    const result = await client.search({ userId: USER, agentId: 'agent-1', query: 'facts' });

    expect(JSON.parse(String(calls[0]?.init.body)).filters).toEqual({
      user_id: USER,
      agent_id: 'agent-1',
    });
    expect(result.ok && result.value).toEqual([
      expect.objectContaining({ id: 'mem-1', agentId: 'agent-1' }),
    ]);
  });

  it('adds a turn for the session user and ignores delete events', async () => {
    const { client, calls } = provider(() =>
      json({
        results: [
          { id: 'mem-1', memory: 'Prefers concise answers', event: 'ADD', user_id: USER },
          { id: 'mem-9', memory: 'Old fact', event: 'DELETE', user_id: USER },
        ],
      }),
    );

    const result = await client.add({
      userId: USER,
      messages: [
        { role: 'user', content: 'Remember I prefer concise answers' },
        { role: 'assistant', content: 'I will keep that in mind' },
      ],
    });

    expect(result).toEqual({
      ok: true,
      value: [{ id: 'mem-1', text: 'Prefers concise answers', userId: USER }],
    });
    expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({
      user_id: USER,
      infer: true,
    });
  });

  it('does not update or delete a memory owned by someone else', async () => {
    const { client, calls } = provider((call) => {
      if (call.init.method === 'GET') {
        return json(memory({ user_id: OTHER }));
      }
      return json({ message: 'should not be called' });
    });

    await expect(client.update({ userId: USER, id: 'mem-1', text: 'Changed' })).resolves.toEqual({
      ok: false,
      error: { code: 'rejected' },
    });
    await expect(client.delete({ userId: USER, id: 'mem-1' })).resolves.toEqual({
      ok: false,
      error: { code: 'rejected' },
    });
    expect(calls.every((call) => call.init.method === 'GET')).toBe(true);
  });

  it('updates and deletes only after the memory matches the session user', async () => {
    const { client, calls } = provider((call) => {
      if (call.init.method === 'GET') {
        return json(memory());
      }
      return json({ message: 'ok' });
    });

    await expect(client.update({ userId: USER, id: 'mem-1', text: 'Changed' })).resolves.toEqual({
      ok: true,
      value: expect.objectContaining({ id: 'mem-1', text: 'Changed', userId: USER }),
    });
    await expect(client.delete({ userId: USER, id: 'mem-1' })).resolves.toEqual({
      ok: true,
      value: true,
    });
    expect(calls.map((call) => [call.init.method, new URL(call.url).pathname])).toEqual([
      ['GET', '/api/memories/mem-1'],
      ['PUT', '/api/memories/mem-1'],
      ['GET', '/api/memories/mem-1'],
      ['DELETE', '/api/memories/mem-1'],
    ]);
  });

  it('lists and deletes only the session user', async () => {
    const { client, calls } = provider((call) =>
      call.init.method === 'GET' ? json({ results: [memory()] }) : json({ message: 'deleted' }),
    );

    await expect(client.getAll({ userId: USER, limit: 3 })).resolves.toEqual({
      ok: true,
      value: [expect.objectContaining({ userId: USER })],
    });
    await expect(client.deleteAll({ userId: USER })).resolves.toEqual({ ok: true, value: true });

    const list = new URL(calls[0]?.url ?? '');
    const remove = new URL(calls[1]?.url ?? '');
    expect(list.pathname).toBe('/api/memories');
    expect(list.searchParams.get('user_id')).toBe(USER);
    expect(remove.pathname).toBe('/api/memories');
    expect(remove.searchParams.get('user_id')).toBe(USER);
    expect(calls[1]?.init.method).toBe('DELETE');
  });

  it('rejects an empty user id without calling Mem0', async () => {
    const { client, fetchImpl } = provider(() => json({ results: [] }));

    await expect(client.search({ userId: '  ', query: 'facts' })).resolves.toEqual({
      ok: false,
      error: { code: 'rejected' },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('retries an idempotent server error once', async () => {
    let attempts = 0;
    const { client, fetchImpl } = provider(() => {
      attempts += 1;
      return attempts === 1 ? json({ detail: 'down' }, 503) : json({ results: [memory()] });
    });

    const result = await client.search({ userId: USER, query: 'facts' });

    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not retry a failed memory write', async () => {
    const { client, fetchImpl } = provider(() => json({ detail: 'down' }, 500));

    await expect(
      client.add({ userId: USER, messages: [{ role: 'user', content: 'Remember this' }] }),
    ).resolves.toEqual({ ok: false, error: { code: 'unavailable' } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('retries a rate-limited write once', async () => {
    let attempts = 0;
    const { client, fetchImpl } = provider(() => {
      attempts += 1;
      return attempts === 1 ? json({ detail: 'slow' }, 429) : json({ results: [] });
    });

    await expect(
      client.add({ userId: USER, messages: [{ role: 'user', content: 'Remember this' }] }),
    ).resolves.toEqual({ ok: true, value: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('returns timeout when the request does not finish', async () => {
    const { client, fetchImpl } = provider(
      () =>
        new Promise(() => {
          /* A stuck Mem0 call must not hang the caller. */
        }),
    );

    await expect(client.getAll({ userId: USER })).resolves.toEqual({
      ok: false,
      error: { code: 'timeout' },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('returns invalid_response for a body that is not the memory contract', async () => {
    const { client } = provider(() => json({ unexpected: true }));

    await expect(client.getAll({ userId: USER })).resolves.toEqual({
      ok: false,
      error: { code: 'invalid_response' },
    });
  });

  it('refuses a URL that carries credentials', () => {
    expect(
      createMem0Provider({ apiUrl: 'https://user:secret@mem0.internal', fetch: jest.fn() }),
    ).toBeUndefined();
  });
});

describe('Mem0 cloud', () => {
  it('uses the platform routes and accepts a queued add', async () => {
    const calls: Call[] = [];
    const fetchImpl = jest.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      if (String(url).includes('/search/')) {
        return json({ results: [memory()] });
      }
      return json({ event_id: 'evt-1', status: 'PENDING' });
    });
    const client = createMem0Provider({
      apiUrl: 'https://api.mem0.ai',
      apiKey: 'cloud-secret',
      fetch: fetchImpl,
    });
    if (!client) {
      throw new Error('provider was not created');
    }

    await expect(
      client.add({
        userId: USER,
        messages: [{ role: 'user', content: 'I prefer short answers' }],
      }),
    ).resolves.toEqual({ ok: true, value: [] });
    const found = await client.search({ userId: USER, query: 'short answers' });

    expect(found.ok && found.value.map((record) => record.text)).toEqual([
      'Prefers concise answers',
    ]);
    expect(calls.map((call) => call.url)).toEqual([
      'https://api.mem0.ai/v3/memories/add/',
      'https://api.mem0.ai/v3/memories/search/',
    ]);
    expect(calls[0]?.init.headers).toMatchObject({ authorization: 'Token cloud-secret' });
    expect(calls[0]?.init.headers).not.toHaveProperty('x-api-key');
  });
});

describe('selectMemoryProvider', () => {
  it('keeps Mongo when Mem0 is not selected', () => {
    expect(selectMemoryProvider({ personalize: true })).toEqual({ kind: 'mongo' });
    expect(selectMemoryProvider(undefined)).toEqual({ kind: 'mongo' });
    expect(selectMemoryProvider({ provider: 'mongo' })).toEqual({ kind: 'mongo' });
  });

  it('does not fall back to Mongo when Mem0 is selected without a usable URL', () => {
    expect(selectMemoryProvider({ provider: 'mem0' })).toEqual({ kind: 'unavailable' });
    expect(selectMemoryProvider({ provider: 'mem0', mem0: { apiUrl: 'not a url' } })).toEqual({
      kind: 'unavailable',
    });
  });

  it('returns the Mem0 provider when a URL is configured', async () => {
    const selected = selectMemoryProvider(
      { provider: 'mem0', mem0: { apiUrl: 'https://mem0.internal', apiKey: 'secret' } },
      { fetch: async () => json({ results: [] }) },
    );

    expect(selected.kind).toBe('mem0');
    if (selected.kind !== 'mem0') {
      return;
    }
    await expect(selected.provider.getAll({ userId: USER })).resolves.toEqual({
      ok: true,
      value: [],
    });
  });
});
