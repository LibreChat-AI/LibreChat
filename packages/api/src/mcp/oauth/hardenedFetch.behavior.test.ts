import dns from 'node:dns';
import http from 'node:http';
import { inspect } from 'node:util';
import { connect, createServer, isIP } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import { createHardenedOAuthFetch, resetHardenedOAuthFetchDispatchers } from './hardenedFetch';

type TestServer = {
  port: number;
  requestCount: () => number;
  close: () => Promise<void>;
};

async function createLocalServer(
  hostname = 'localhost',
  redirect?: { status: 302 | 307; target: string },
): Promise<TestServer> {
  let requestCount = 0;
  const sockets = new Set<Socket>();
  const server = http.createServer((_req, res) => {
    requestCount += 1;
    if (redirect) {
      res.writeHead(redirect.status, { Location: redirect.target });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, hostname, resolve));
  const address = server.address() as AddressInfo;

  return {
    port: address.port,
    requestCount: () => requestCount,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) {
          socket.destroy();
        }
        sockets.clear();
        server.close(() => resolve());
      }),
  };
}

describe('createHardenedOAuthFetch request policy', () => {
  let server: TestServer;

  beforeEach(async () => {
    server = await createLocalServer();
  });

  afterEach(async () => {
    resetHardenedOAuthFetchDispatchers();
    await server.close();
  });

  it('blocks local OAuth requests unless the endpoint is explicitly trusted', async () => {
    const oauthFetch = createHardenedOAuthFetch();

    await expect(
      oauthFetch(`http://localhost:${server.port}/token`, {
        signal: AbortSignal.timeout(1000),
      }),
    ).rejects.toThrow();

    expect(server.requestCount()).toBe(0);
  });

  it('blocks private IP literals even when the DNS lookup is bypassed', async () => {
    const target = await createLocalServer('127.0.0.1');
    try {
      await expect(
        createHardenedOAuthFetch()(`http://127.0.0.1:${target.port}/token`),
      ).rejects.toThrow('OAuth endpoint targets a blocked address');
      expect(target.requestCount()).toBe(0);
    } finally {
      await target.close();
    }
  });

  it('permits an explicitly exempted private IP and port', async () => {
    const target = await createLocalServer('127.0.0.1');
    try {
      const response = await createHardenedOAuthFetch({
        allowedAddresses: [`127.0.0.1:${target.port}`],
      })(`http://127.0.0.1:${target.port}/token`);
      await expect(response.json()).resolves.toEqual({ ok: true });
      expect(target.requestCount()).toBe(1);
    } finally {
      await target.close();
    }
  });

  it('blocks private hosts that only match the domain allowlist', async () => {
    const oauthFetch = createHardenedOAuthFetch({ allowedDomains: ['localhost'] });
    await expect(oauthFetch(`http://localhost:${server.port}/token`)).rejects.toThrow();
    expect(server.requestCount()).toBe(0);
  });

  it('allows local OAuth endpoints with an explicit address and domain rule', async () => {
    const oauthFetch = createHardenedOAuthFetch({
      allowedDomains: ['localhost'],
      allowedAddresses: [`localhost:${server.port}`],
    });

    const response = await oauthFetch(`http://localhost:${server.port}/token`, {
      signal: AbortSignal.timeout(1000),
    });

    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(server.requestCount()).toBe(1);
  });

  it.each([302, 307] as const)(
    'does not follow a %i from an allowlisted OAuth endpoint to a private IP',
    async (status) => {
      const target = await createLocalServer('127.0.0.1');
      const redirector = await createLocalServer('localhost', {
        status,
        target: `http://127.0.0.1:${target.port}/internal`,
      });
      try {
        await expect(
          createHardenedOAuthFetch({
            allowedDomains: ['localhost'],
            allowedAddresses: [`localhost:${redirector.port}`],
          })(`http://localhost:${redirector.port}/token`, {
            method: 'POST',
            body: 'grant_type=refresh_token',
            redirect: 'follow',
          }),
        ).rejects.toThrow();
        expect(redirector.requestCount()).toBe(1);
        expect(target.requestCount()).toBe(0);
      } finally {
        await redirector.close();
        await target.close();
      }
    },
  );

  it('does not use address exemptions when domain policy is active but unmatched', async () => {
    const oauthFetch = createHardenedOAuthFetch({
      allowedDomains: ['trusted.example.com'],
      allowedAddresses: [`localhost:${server.port}`],
    });

    await expect(
      oauthFetch(`http://localhost:${server.port}/token`, {
        signal: AbortSignal.timeout(1000),
      }),
    ).rejects.toThrow();

    expect(server.requestCount()).toBe(0);
  });
});

describe('createHardenedOAuthFetch behind an outbound proxy', () => {
  type LookupCallback = (error: Error | null, addresses: dns.LookupAddress[]) => void;
  const proxyKeys = ['PROXY', 'proxy', 'NO_PROXY', 'no_proxy'] as const;
  const environment = { ...process.env };
  const asked = jest.fn();
  let proxy: http.Server;
  let target: TestServer;

  beforeEach(async () => {
    asked.mockClear();
    target = await createLocalServer('127.0.0.1');
    proxy = http.createServer();
    proxy.on('connect', (request, client: Socket) => {
      asked(request.url);
      const upstream = connect(target.port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        client.pipe(upstream).pipe(client);
      });
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    for (const key of proxyKeys) delete process.env[key];
    process.env.PROXY = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const lookup = jest.spyOn(dns, 'lookup') as unknown as jest.Mock;
    lookup.mockImplementation((host: string, _options: object, callback: LookupCallback) => {
      if (host === 'proxy-only.example.com') {
        const error = Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), {
          code: 'ENOTFOUND',
        });
        process.nextTick(callback, error, []);
        return;
      }
      /** A server that listens on a literal looks it up too. */
      const named = host === 'auth.example.com' ? '8.8.8.8' : '10.1.2.3';
      const address = isIP(host) ? host : named;
      process.nextTick(callback, null, [{ address, family: 4 }]);
    });
  });

  afterEach(async () => {
    resetHardenedOAuthFetchDispatchers();
    jest.restoreAllMocks();
    for (const key of proxyKeys) {
      if (environment[key] == null) delete process.env[key];
      else process.env[key] = environment[key];
    }
    await target.close();
    await new Promise((resolve) => proxy.close(resolve));
  });

  it('gives the proxy the checked address of the endpoint', async () => {
    const response = await createHardenedOAuthFetch()('http://auth.example.com/token');
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(asked.mock.calls).toEqual([['8.8.8.8:80']]);
  });

  it.each(['internal.example.com', 'proxy-only.example.com'])(
    'does not ask the proxy for %s, which has no public address here',
    async (host) => {
      await expect(createHardenedOAuthFetch()(`http://${host}/token`)).rejects.toThrow();
      expect(asked).not.toHaveBeenCalled();
    },
  );

  it('gives the proxy the name of a host that the operator lists', async () => {
    const oauthFetch = createHardenedOAuthFetch({
      allowedAddresses: ['proxy-only.example.com:80'],
    });
    const response = await oauthFetch('http://proxy-only.example.com/token');
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(asked.mock.calls).toEqual([['proxy-only.example.com:80']]);
  });

  it('connects directly to a host that NO_PROXY covers', async () => {
    process.env.NO_PROXY = '127.0.0.1';
    const response = await createHardenedOAuthFetch({
      allowedAddresses: [`127.0.0.1:${target.port}`],
    })(`http://127.0.0.1:${target.port}/token`);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(asked).not.toHaveBeenCalled();
  });

  describe('that the server sets itself', () => {
    const ownProxy = () => `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const ownHost = () => new URL(ownProxy()).host;

    beforeEach(() => {
      /** Nothing listens there, so a request that took the environment's proxy would fail. */
      process.env.PROXY = 'http://127.0.0.1:9';
    });

    it('is used for every host, whatever NO_PROXY says', async () => {
      process.env.NO_PROXY = '*';
      const oauthFetch = createHardenedOAuthFetch({ proxy: { proxyUrl: ownProxy() } });
      const response = await oauthFetch('http://auth.example.com/token');
      await expect(response.json()).resolves.toEqual({ ok: true });
      expect(asked.mock.calls).toEqual([['8.8.8.8:80']]);
    });

    it('is refused at a private address when librechat.yaml does not set it, cached or not', async () => {
      const proxyUrl = ownProxy();
      const allowedDomains = ['auth.example.com'];
      const url = 'http://auth.example.com/token';
      const stored = { proxyUrl, checked: true };
      await createHardenedOAuthFetch({ allowedDomains, proxy: { proxyUrl } })(url);
      await createHardenedOAuthFetch({
        allowedDomains,
        proxy: stored,
        allowedAddresses: [ownHost()],
      })(url);
      asked.mockClear();

      await expect(
        createHardenedOAuthFetch({ allowedDomains, proxy: stored })(url),
      ).rejects.toThrow('SSRF protection: the MCP proxy must have a public address');
      const named = proxyUrl.replace('127.0.0.1', 'proxy.example.com');
      await expect(
        createHardenedOAuthFetch({ allowedDomains, proxy: { proxyUrl: named, checked: true } })(
          url,
        ),
      ).rejects.toThrow();
      expect(asked).not.toHaveBeenCalled();
    });

    it('does not carry the requests of a server that has another proxy', async () => {
      const url = 'http://auth.example.com/token';
      await createHardenedOAuthFetch({ proxy: { proxyUrl: ownProxy() } })(url);
      asked.mockClear();
      await expect(
        createHardenedOAuthFetch({ proxy: { proxyUrl: 'http://127.0.0.1:9' } })(url),
      ).rejects.toThrow();
      expect(asked).not.toHaveBeenCalled();
    });

    it('does not show its password when it cannot be used', async () => {
      const failures = ['http://user:hunter2@127.0.0.1:9', 'http://user:hunter2@bad host'].map(
        (proxyUrl) =>
          createHardenedOAuthFetch({ proxy: { proxyUrl } })('http://auth.example.com/token').catch(
            (error: unknown) => error,
          ),
      );
      for (const error of await Promise.all(failures)) {
        expect(error).toHaveProperty('message');
        expect(inspect(error, { depth: 5 })).not.toContain('hunter2');
      }
    });

    describe('over SOCKS', () => {
      const named = jest.fn();
      const login = jest.fn();
      let socks: Server;

      beforeEach(async () => {
        named.mockClear();
        login.mockClear();
        /** Greeting, a login when offered, CONNECT with a host name, then a plain tunnel. */
        socks = createServer((client) => {
          client.on('error', () => undefined);
          const tunnel = () =>
            client.once('data', (request: Buffer) => {
              named(request.subarray(5, 5 + request[4]).toString());
              const upstream = connect(target.port, '127.0.0.1', () => {
                client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
                client.pipe(upstream).pipe(client);
              });
              upstream.on('error', () => client.destroy());
            });
          client.once('data', (greeting: Buffer) => {
            const method = greeting.includes(2, 2) ? 2 : 0;
            client.write(Buffer.from([5, method]));
            if (method === 0) {
              tunnel();
              return;
            }
            client.once('data', (auth: Buffer) => {
              const user = auth.subarray(2, 2 + auth[1]).toString();
              login(user, auth.subarray(3 + auth[1]).toString());
              client.write(Buffer.from([1, 0]));
              tunnel();
            });
          });
        });
        /** Both loopback addresses. */
        await new Promise<void>((resolve) => socks.listen(0, resolve));
      });

      afterEach(async () => {
        resetHardenedOAuthFetchDispatchers();
        await new Promise<void>((resolve) => socks.close(() => resolve()));
      });

      const socksFetch = (allowedAddresses: string[], allowedDomains?: string[]) =>
        createHardenedOAuthFetch({
          allowedDomains,
          allowedAddresses,
          proxy: { proxyUrl: `socks5://127.0.0.1:${(socks.address() as AddressInfo).port}` },
        })('http://auth.example.com/token');

      it('of the environment carries a listed host and no other', async () => {
        const { port } = socks.address() as AddressInfo;
        process.env.PROXY = `socks5://127.0.0.1:${port}`;
        const url = 'http://auth.example.com/token';

        await expect(
          createHardenedOAuthFetch()(url, { signal: AbortSignal.timeout(1000) }),
        ).rejects.toThrow('must be listed to be reached through SOCKS');
        expect(named).not.toHaveBeenCalled();
        const response = await createHardenedOAuthFetch({
          allowedAddresses: ['auth.example.com:80'],
        })(url);
        await expect(response.json()).resolves.toEqual({ ok: true });
        expect(named.mock.calls).toEqual([['auth.example.com']]);
      });

      it('gets the name of a listed host', async () => {
        const response = await socksFetch(['auth.example.com:80']);
        await expect(response.json()).resolves.toEqual({ ok: true });
        expect(named.mock.calls).toEqual([['auth.example.com']]);
      });

      it('of librechat.yaml at an IPv6 address gets its login decoded', async () => {
        const { port } = socks.address() as AddressInfo;
        const response = await createHardenedOAuthFetch({
          allowedAddresses: ['auth.example.com:80'],
          proxy: { proxyUrl: `socks5://ag%40nt:p%40ss@[::1]:${port}` },
        })('http://auth.example.com/token');

        await expect(response.json()).resolves.toEqual({ ok: true });
        expect(login.mock.calls).toEqual([['ag@nt', 'p@ss']]);
      });

      it('that librechat.yaml does not set is reached only when its address is exempt', async () => {
        const { port } = socks.address() as AddressInfo;
        const address = `127.0.0.1:${port}`;
        const stored = (allowedAddresses: string[], host = address) =>
          createHardenedOAuthFetch({
            allowedAddresses,
            proxy: { proxyUrl: `socks5://${host}`, checked: true },
          })('http://auth.example.com/token');

        await expect(stored(['auth.example.com:80'])).rejects.toThrow(
          'SSRF protection: the MCP proxy must have a public address',
        );
        /** A name is refused by the address its lookup returns. */
        await expect(
          stored(['auth.example.com:80'], `proxy.example.com:${port}`),
        ).rejects.toHaveProperty('cause.code', 'ESSRF');
        expect(named).not.toHaveBeenCalled();
        const response = await stored(['auth.example.com:80', address]);
        await expect(response.json()).resolves.toEqual({ ok: true });
        expect(named.mock.calls).toEqual([['auth.example.com']]);
      });

      it('is not asked for a host that is not listed, or listed outside the allowed domains', async () => {
        const listed = ['auth.example.com:80'];
        await expect(socksFetch([])).rejects.toThrow('auth.example.com:80');
        /** An exemption does not reach past the allowed domains, as for every OAuth request. */
        await expect(socksFetch(listed, ['mcp.example.com'])).rejects.toThrow(listed[0]);
        expect(named).not.toHaveBeenCalled();
      });
    });
  });
});
