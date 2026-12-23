import { createA2AFetch } from './fetch';

describe('plain HTTP', () => {
  const limits = { connectTimeoutMs: 1000, maxResponseBytes: 1000 };
  /** Aborted before it leaves, so a request that is let through reaches nobody. */
  const signal = AbortSignal.abort();
  const allowedAddresses = ['127.0.0.1:8000', '10.0.0.9:8000'];

  it.each([
    ['a public host', 'http://agent.example/rpc', {}],
    [
      'a public host when allowed inside a network',
      'http://agent.example/',
      { allowInsecureHttp: true },
    ],
    ['a private host', 'http://10.0.0.9:8000/rpc', { allowedAddresses }],
  ])('is refused for %s, with a credential and without', async (_name, url, options) => {
    for (const credentials of [undefined, { authorization: 'Bearer token-1' }]) {
      const send = createA2AFetch({ ...limits, ...options, credentials });
      await expect(send(url, { signal })).rejects.toThrow('plaintext');
    }
  });

  it.each([
    ['this machine', 'http://127.0.0.1:8000/rpc', { allowedAddresses }],
    [
      'a listed address, when told to',
      'http://10.0.0.9:8000/rpc',
      { allowedAddresses, allowInsecureHttp: true },
    ],
  ])('is allowed for %s', async (_name, url, options) => {
    const send = createA2AFetch({ ...limits, ...options });
    await expect(send(url, { signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});
