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
      headers: expect.objectContaining({ Authorization: 'Bearer first' }),
    }),
  );
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    'https://example.test/deployment/api/agents?requiredPermission=1&cursor=next%3Fpage',
    expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer second' }),
    }),
  );
  expect(fetch).toHaveBeenNthCalledWith(
    3,
    'https://example.test/deployment/api/messages/id%2Fslash',
    expect.objectContaining({ signal }),
  );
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
    const backend = createChatBackend({ baseUrl: 'https://example.test', headers: () => ({}) });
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
    const first = expect(send()).rejects.toMatchObject({ response: { status: 403 } });
    await jest.runAllTimersAsync();
    await first;
    await expect(send()).rejects.toMatchObject({ response: { status: 403 } });
    const [initial, retry, next] = fetch.mock.calls.map(
      ([, init]) => JSON.parse(String(init?.body)).clientRequestId,
    );
    expect(initial).toEqual(expect.any(String));
    expect(retry).toBe(initial);
    expect(next).not.toBe(initial);
  } finally {
    jest.useRealTimers();
  }
});
