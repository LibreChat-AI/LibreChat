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
