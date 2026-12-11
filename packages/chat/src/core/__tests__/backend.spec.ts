import { EModelEndpoint } from 'librechat-data-provider';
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

it('downloads only exact private Azure paths with current auth and no redirects', async () => {
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response('image'));
  let token = 'first';
  const backend = createChatBackend({
    baseUrl: 'https://example.test/deployment/',
    headers: () => ({ Authorization: `Bearer ${token}` }),
  });
  for (const path of [
    '/api/files/azure-private/file/file_1',
    '/api/files/azure-private/user/user_1/avatar',
    '/api/files/azure-private/agent/agent_1/avatar',
  ]) {
    await expect(backend.downloadImage?.(path)).resolves.toBeInstanceOf(Blob);
    expect(fetch).toHaveBeenLastCalledWith(
      `https://example.test/deployment${path}`,
      expect.objectContaining({ redirect: 'error' }),
    );
    token = 'refreshed';
  }
  expect(new Headers(fetch.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer first');
  expect(new Headers(fetch.mock.calls[2][1]?.headers).get('authorization')).toBe(
    'Bearer refreshed',
  );
  for (const path of [
    '//attacker.test/api/files/azure-private/file/file_1',
    'https://attacker.test/api/files/azure-private/file/file_1',
    '/api/files/azure-private/file/%2e%2e',
    '/api/files/azure-private/file/a%2Fb',
    '/api/files/azure-private/file/id/extra',
    '/api/files/azure-private/user/id',
    '/api/files/azure-private/agent/id/avatar/extra',
  ]) {
    await expect(backend.downloadImage?.(path)).rejects.toThrow('Invalid');
  }
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('retries a dropped start acknowledgement with one request identity per send', async () => {
  jest.useFakeTimers();
  try {
    const fetch = jest.spyOn(globalThis, 'fetch');
    const interrupted = new Response();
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
    const first = send();
    await Promise.all([
      expect(first).rejects.toMatchObject({ response: { status: 403 } }),
      jest.runAllTimersAsync(),
    ]);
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
  await backend.abort({ chatId: 'chat', endpoint: EModelEndpoint.agents });
  const headers = new Headers(fetch.mock.calls[0][1]?.headers);
  expect(headers.get('content-type')).toBe('application/json');
  expect(headers.get('x-librechat-generation-protocol')).toBe('2');
  expect(headers.get('x-tenant')).toBe('fixture');
});
