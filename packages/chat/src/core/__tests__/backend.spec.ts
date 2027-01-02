import { EModelEndpoint } from 'librechat-data-provider';
import { toStartGenerationError } from '../resumable/start';
import { createChatBackend } from '../transport';

it('classifies a failed network request without masking HTTP errors', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch');
  fetch.mockRejectedValueOnce(new TypeError('fetch failed'));
  fetch.mockResolvedValueOnce(Response.json({ code: 'denied' }, { status: 403 }));
  const transport = createChatBackend({ baseUrl: 'https://example.test', headers: () => ({}) });
  await expect(transport.getStatus?.('chat')).rejects.toMatchObject({ code: 'ERR_NETWORK' });
  await expect(transport.getStatus?.('chat')).rejects.toMatchObject({
    response: { status: 403, data: { code: 'denied' } },
  });
});

it('reads the session through the configured backend with fresh auth and encoded parameters', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json([]));
  let token = 'first';
  const backend = createChatBackend({
    baseUrl: 'https://example.test/deployment/',
    headers: () => ({ Authorization: `Bearer ${token}` }),
  });
  await backend.listConversations('next&page');
  token = 'second';
  await backend.listAgents('next?page');
  const signal = new AbortController().signal;
  await backend.loadMessages('id/slash', signal);
  expect(fetch).toHaveBeenNthCalledWith(
    1,
    'https://example.test/deployment/api/convos?isArchived=false&cursor=next%26page',
    expect.objectContaining({
      headers: expect.any(Headers),
    }),
  );
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    'https://example.test/deployment/api/agents?requiredPermission=1&cursor=next%3Fpage',
    expect.objectContaining({
      headers: expect.any(Headers),
    }),
  );
  expect(new Headers(fetch.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer first');
  expect(new Headers(fetch.mock.calls[1][1]?.headers).get('authorization')).toBe('Bearer second');
  expect(fetch).toHaveBeenNthCalledWith(
    3,
    'https://example.test/deployment/api/messages/id%2Fslash',
    expect.objectContaining({ signal }),
  );
});

it('reads one stored message by its encoded ids', async () => {
  const stored = { messageId: 'reply?1', conversationId: 'id/slash', text: 'North led.' };
  const fetch = jest.spyOn(globalThis, 'fetch');
  fetch.mockResolvedValueOnce(Response.json([stored]));
  fetch.mockResolvedValueOnce(Response.json([]));
  const backend = createChatBackend({ baseUrl: 'https://example.test/', headers: () => ({}) });
  const target = { conversationId: 'id/slash', messageId: 'reply?1' };
  const { signal } = new AbortController();
  await expect(backend.loadMessage?.(target, signal)).resolves.toEqual(stored);
  expect(fetch).toHaveBeenLastCalledWith(
    'https://example.test/api/messages/id%2Fslash/reply%3F1',
    expect.objectContaining({ signal }),
  );
  await expect(backend.loadMessage?.(target)).resolves.toBeNull();
});

it('downloads only validated backend-relative code output routes with current headers', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('csv'));
  const backend = createChatBackend({
    baseUrl: 'https://example.test/deployment/',
    headers: () => ({ Authorization: 'Bearer fixture' }),
  });
  const path = `/api/files/code/download/${'s'.repeat(21)}/${'f'.repeat(21)}`;
  const query = '?execution_profile=stateful&execution_route_key=a%3Ab';
  const signal = new AbortController().signal;
  await expect(
    backend.downloadCodeOutput?.(`/deployment${path}${query}`, signal),
  ).resolves.toBeInstanceOf(Blob);
  expect(fetch).toHaveBeenCalledWith(
    `https://example.test/deployment${path}${query}`,
    expect.objectContaining({ signal, redirect: 'error' }),
  );
  expect(new Headers(fetch.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer fixture');
  await expect(backend.downloadCodeOutput?.(`//other.test${path}`)).rejects.toThrow('Invalid');
  await expect(backend.downloadCodeOutput?.('/api/files/code/download/../login')).rejects.toThrow(
    'Invalid',
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('requests owner-scoped images with host headers but does not follow redirects', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('image'));
  const backend = createChatBackend({
    baseUrl: 'https://example.test/deployment/',
    headers: () => ({ Authorization: 'Bearer fixture', 'X-Tenant': 'fixture' }),
  });
  const owner = `/images/${'a'.repeat(24)}`;
  const signal = new AbortController().signal;
  await expect(backend.downloadImage?.(`${owner}/chart%20one.png`, signal)).resolves.toBeInstanceOf(
    Blob,
  );
  expect(fetch).toHaveBeenCalledWith(
    `https://example.test/deployment${owner}/chart%20one.png`,
    expect.objectContaining({ signal, redirect: 'error' }),
  );
  const headers = new Headers(fetch.mock.calls[0][1]?.headers);
  expect(headers.get('authorization')).toBe('Bearer fixture');
  expect(headers.get('x-tenant')).toBe('fixture');
  for (const path of [`//other.test${owner}/chart.png`, `${owner}/%2e%2e`, `${owner}/a%2Fb`]) {
    await expect(backend.downloadImage?.(path)).rejects.toThrow('Invalid');
  }
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  ['lost acknowledgement', true, 'dropped'],
  ['server not ready with not-taken header', false, 'not-taken'],
  ['server not ready without header', true, 'not-ready'],
] as const)('keeps one request identity across a retry (%s)', async (_label, uncertain, kind) => {
  jest.useFakeTimers();
  try {
    const fetch = jest.spyOn(globalThis, 'fetch');
    const interrupted =
      kind === 'dropped'
        ? new Response()
        : Response.json(
            { code: 'SERVER_NOT_READY' },
            {
              status: 503,
              headers: kind === 'not-taken' ? { 'x-lc-run-not-taken': '1' } : {},
            },
          );
    if (kind === 'dropped')
      jest.spyOn(interrupted, 'json').mockRejectedValueOnce(new TypeError('terminated'));
    fetch.mockResolvedValueOnce(interrupted);
    fetch.mockResolvedValueOnce(Response.json({}, { status: 403 }));
    fetch.mockResolvedValueOnce(Response.json({}, { status: 403 }));
    const extendPayload = jest.fn(() => ({ fixtureContext: 'external', text: 'ignored' }));
    const backend = createChatBackend({
      baseUrl: 'https://example.test',
      headers: () => ({}),
      extendPayload,
    });
    const send = () =>
      backend.sendMessages({
        chatId: 'new',
        trigger: 'submit-message',
        payload: {
          endpoint: EModelEndpoint.agents,
          conversationId: 'new',
          text: 'Hello',
          isContinued: false,
          isTemporary: false,
        },
      });
    const first = send().catch((error: unknown) => error);
    await jest.runAllTimersAsync();
    const failure = await first;
    expect(failure).toMatchObject({ response: { status: 403 } });
    expect(toStartGenerationError(failure)?.hadNetworkRetry === true).toBe(uncertain);
    await expect(send()).rejects.toMatchObject({ response: { status: 403 } });
    const [initial, retry, next] = fetch.mock.calls.map(
      ([, init]) => JSON.parse(String(init?.body)).clientRequestId,
    );
    expect(extendPayload).toHaveBeenCalledTimes(2);
    for (const [, init] of fetch.mock.calls) {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        fixtureContext: 'external',
        text: 'Hello',
      });
    }
    expect(initial).toEqual(expect.any(String));
    expect(retry).toBe(initial);
    expect(next).not.toBe(initial);
  } finally {
    jest.useRealTimers();
  }
});

it('sets transport-owned headers without duplicating case variants', async () => {
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ success: true }));
  const backend = createChatBackend({
    baseUrl: 'https://example.test',
    headers: () => ({
      'content-type': 'text/plain',
      'x-librechat-generation-protocol': '1',
      'x-tenant': 'fixture',
    }),
  });
  const { signal } = new AbortController();
  await backend.abort({ chatId: 'chat', endpoint: EModelEndpoint.agents }, { signal });
  expect(fetch.mock.calls[0][1]?.signal).toBe(signal);
  const headers = new Headers(fetch.mock.calls[0][1]?.headers);
  expect(headers.get('content-type')).toBe('application/json');
  expect(headers.get('x-librechat-generation-protocol')).toBe('2');
  expect(headers.get('x-tenant')).toBe('fixture');
});

describe('asynchronous headers', () => {
  /** A `headers` callback whose promises the test settles, one per call. */
  const deferred = () => {
    const calls: Array<{
      resolve: (fields: Record<string, string>) => void;
      reject: (error: unknown) => void;
    }> = [];
    const headers = jest.fn(
      () =>
        new Promise<Record<string, string>>((resolve, reject) => {
          calls.push({ resolve, reject });
        }),
    );
    return { calls, headers };
  };

  it('awaits a fresh promise before every request and sends the token it resolves to', async () => {
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json([]));
    let count = 0;
    const headers = jest.fn(async () => ({ Authorization: `Bearer token-${++count}` }));
    const backend = createChatBackend({ baseUrl: 'https://example.test', headers });
    await backend.listConversations();
    await backend.listAgents();
    await backend.downloadFile?.('owner', 'file');
    expect(headers).toHaveBeenCalledTimes(3);
    expect(
      fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization')),
    ).toEqual(['Bearer token-1', 'Bearer token-2', 'Bearer token-3']);
  });

  it('sends nothing until the headers resolve', async () => {
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json([]));
    const { calls, headers } = deferred();
    const backend = createChatBackend({ baseUrl: 'https://example.test', headers });
    const pending = backend.listConversations();
    await new Promise(process.nextTick);
    expect(fetch).not.toHaveBeenCalled();
    calls[0].resolve({ Authorization: 'Bearer late' });
    await pending;
    expect(new Headers(fetch.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer late');
  });

  it('fails the request with ERR_HEADERS when the headers reject or throw, and sends nothing', async () => {
    const fetch = jest.spyOn(globalThis, 'fetch');
    const cause = new Error('token service down');
    const rejected = createChatBackend({
      baseUrl: 'https://example.test',
      headers: () => Promise.reject(cause),
    });
    await expect(rejected.listConversations()).rejects.toMatchObject({
      code: 'ERR_HEADERS',
      message: 'Chat request headers could not be read',
      cause,
    });
    const thrown = createChatBackend({
      baseUrl: 'https://example.test',
      headers: () => {
        throw cause;
      },
    });
    await expect(thrown.downloadFile?.('owner', 'file')).rejects.toMatchObject({
      code: 'ERR_HEADERS',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not retry a turn whose start could not read its headers', async () => {
    const fetch = jest.spyOn(globalThis, 'fetch');
    const headers = jest.fn(() => Promise.reject(new Error('expired')));
    const backend = createChatBackend({ baseUrl: 'https://example.test', headers });
    await expect(
      backend.sendMessages({
        chatId: 'new',
        trigger: 'submit-message',
        payload: {
          endpoint: EModelEndpoint.agents,
          conversationId: 'new',
          text: 'Hello',
          isContinued: false,
          isTemporary: false,
        },
      }),
    ).rejects.toMatchObject({ code: 'ERR_HEADERS' });
    expect(headers).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects with the abort when the signal aborts while the headers are pending, and never sends', async () => {
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json([]));
    const { calls, headers } = deferred();
    const backend = createChatBackend({ baseUrl: 'https://example.test', headers });
    const controller = new AbortController();
    const pending = backend.loadMessages('chat', controller.signal);
    const download = backend.downloadFile?.('owner', 'file', controller.signal);
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    await expect(download).rejects.toBe(controller.signal.reason);
    calls.forEach((call) => call.resolve({ Authorization: 'Bearer late' }));
    await new Promise(process.nextTick);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects with the abort when the callback itself aborts the signal, and never sends', async () => {
    const fetch = jest.spyOn(globalThis, 'fetch');
    const controller = new AbortController();
    const backend = createChatBackend({
      baseUrl: 'https://example.test',
      headers: () => {
        controller.abort();
        return Promise.reject(new Error('signed out'));
      },
    });
    await expect(backend.listConversations(undefined, controller.signal)).rejects.toBe(
      controller.signal.reason,
    );
    await new Promise(process.nextTick);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never calls the headers for a signal that is already aborted', async () => {
    const fetch = jest.spyOn(globalThis, 'fetch');
    const headers = jest.fn(async () => ({}));
    const backend = createChatBackend({ baseUrl: 'https://example.test', headers });
    const controller = new AbortController();
    controller.abort();
    await expect(backend.listAgents(undefined, controller.signal)).rejects.toBe(
      controller.signal.reason,
    );
    expect(headers).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
