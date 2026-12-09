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

it('reuses one extended body across retries but reads request headers again', async () => {
  jest.useFakeTimers();
  try {
    const fetch = jest.spyOn(globalThis, 'fetch');
    fetch.mockRejectedValueOnce(new TypeError('offline'));
    fetch.mockResolvedValueOnce(Response.json({ error: 'denied' }, { status: 403 }));
    const extendPayload = jest.fn(() => ({ context: 'extra', text: 'override' }));
    let attempt = 0;
    const backend = createChatBackend({
      baseUrl: 'https://example.test',
      headers: () => ({ 'X-Attempt': String(++attempt) }),
      extendPayload,
    });
    const sent = backend.sendMessages({
      chatId: 'chat',
      trigger: 'submit-message',
      payload: {
        endpoint: EModelEndpoint.agents,
        text: 'original',
        conversationId: 'chat',
        isContinued: false,
        isTemporary: false,
      },
    });
    const rejected = expect(sent).rejects.toMatchObject({ response: { status: 403 } });
    await jest.runAllTimersAsync();
    await rejected;
    expect(extendPayload).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1]?.body).toBe(fetch.mock.calls[1][1]?.body);
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toMatchObject({
      context: 'extra',
      text: 'original',
    });
    expect(fetch.mock.calls[1][1]?.headers).toMatchObject({ 'X-Attempt': '2' });
  } finally {
    jest.useRealTimers();
  }
});
