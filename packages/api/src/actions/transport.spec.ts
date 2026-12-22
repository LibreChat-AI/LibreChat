import axios from 'axios';
import http from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { TokenExchangeMethodEnum } from 'librechat-data-provider';
import { logger, mergeConfigOverrides } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { getActionTransport } from './transport';
import { getAccessToken } from '~/oauth/tokens';

/** Decryption has its own spec, and its key would have to be set before the imports. */
jest.mock('./crypto', () => ({ decryptSensitiveValue: async (value: string) => value }));

/** `.invalid` never resolves (RFC 6761), so only the proxy can reach these names. */
const LISTED = 'listed.actions.invalid';
const OTHER = 'other.actions.invalid';

/** Real proxy, real target and the machine's own resolver: only the network is local. */
describe('Action outbound transport', () => {
  const saved = {
    http_proxy: process.env.http_proxy,
    https_proxy: process.env.https_proxy,
    no_proxy: process.env.no_proxy,
  };
  const sockets = new Set<Duplex>();
  const target = http.createServer((request, response) => response.end(`got ${request.url}`));
  const proxy = http.createServer();
  let warn: jest.SpyInstance;
  let tunnels: string[] = [];
  let forwarded = 0;
  let port = 0;

  beforeAll(async () => {
    proxy.on('request', (_request, response) => {
      forwarded++;
      response.end();
    });
    proxy.on('connect', (request, client: Duplex) => {
      tunnels.push(request.url ?? '');
      const upstream = connect(port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        upstream.pipe(client).pipe(upstream);
      });
      for (const socket of [client, upstream]) {
        sockets.add(socket);
        socket.on('error', () => undefined);
      }
    });
    target.listen(0, '127.0.0.1');
    proxy.listen(0, '127.0.0.1');
    await Promise.all([once(target, 'listening'), once(proxy, 'listening')]);
    port = (target.address() as AddressInfo).port;
  });

  beforeEach(() => {
    const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    Object.assign(process.env, { http_proxy: url, https_proxy: url, no_proxy: '' });
    tunnels = [];
    forwarded = 0;
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  });

  afterEach(() => warn.mockRestore());

  afterAll(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
    sockets.forEach((socket) => socket.destroy());
    await Promise.all([target, proxy].map((server) => new Promise((done) => server.close(done))));
  });

  const send = (
    host: string,
    { allowed, listed }: { allowed?: string[]; listed?: string[] } = {},
  ) => {
    const origin = `http://${host}:${port}`;
    return axios.get(`${origin}/items`, {
      ...getActionTransport(origin, allowed, listed),
      timeout: 20_000,
    });
  };

  it.each([['localhost'], ['127.0.0.1']])(
    'refuses %s, a private address here, listed or not, before the proxy is asked',
    async (host) => {
      await expect(send(host)).rejects.toMatchObject({ code: 'ESSRF' });
      await expect(send(host, { listed: [host] })).rejects.toMatchObject({ code: 'ESSRF' });
      expect(tunnels).toEqual([]);
    },
  );

  it.each([
    ['localhost', 'localhost'],
    ['localhost', '127.0.0.1'],
    ['127.0.0.1', '127.0.0.1'],
  ])('reaches %s when %s is exempt, by the address resolved here', async (host, exempt) => {
    const { data } = await send(host, { allowed: [`${exempt}:${port}`, `[::1]:${port}`] });

    expect(data).toBe('got /items');
    expect(tunnels[tunnels.length - 1]).toMatch(
      new RegExp(`^(127\\.0\\.0\\.1|\\[::1\\]):${port}$`),
    );
    expect(forwarded).toBe(0);
  });

  it('checks the address of a direct connection when the proxy is bypassed', async () => {
    process.env.no_proxy = '*';

    await expect(send('127.0.0.1')).rejects.toMatchObject({ code: 'ESSRF' });
    await expect(send('localhost')).rejects.toMatchObject({ code: 'ESSRF' });
    expect((await send('127.0.0.1', { allowed: [`127.0.0.1:${port}`] })).data).toBe('got /items');
    expect(tunnels).toEqual([]);
  });

  describe('for a name only the proxy can look up', () => {
    it.each([
      ['host', LISTED],
      ['wildcard', '*.actions.invalid'],
      ['origin', `http://${LISTED}`],
    ])('leaves it to the proxy when librechat.yaml lists its %s', async (_kind, rule) => {
      const { data } = await send(LISTED, { listed: [rule] });

      expect(data).toBe('got /items');
      expect(tunnels).toEqual([`${LISTED}:${port}`]);
      expect(warn).not.toHaveBeenCalled();
    });

    it.each([
      ['no list', undefined],
      ['an empty list', []],
      ['another host', [OTHER]],
      ['another scheme', [`https://${LISTED}`]],
      ['another port', [`http://${LISTED}:1`]],
    ])('refuses it with %s, and says what to set', async (_kind, listed) => {
      await expect(send(LISTED, { listed })).rejects.toThrow(LISTED);

      expect(tunnels).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      const [[message]] = warn.mock.calls;
      expect(message).toContain(`http://${LISTED}:${port},`);
      expect(message).toContain('actions.allowedDomains in librechat.yaml');
      expect(message).not.toContain('/items');
    });

    it('does not reuse the transport of a listed host for another one', async () => {
      const listed = [LISTED];

      await send(LISTED, { listed });
      await expect(send(OTHER, { listed })).rejects.toThrow(OTHER);
      expect(tunnels).toEqual([`${LISTED}:${port}`]);
    });

    it('refuses it when only a stored override lists it', async () => {
      const yaml = { actions: { allowedDomains: [OTHER] } };
      const merged = mergeConfigOverrides({ config: yaml, ...yaml } as unknown as AppConfig, [
        {
          principalType: 'role',
          principalId: 'ADMIN',
          priority: 10,
          overrides: {
            actions: { allowedDomains: [LISTED] },
            config: { actions: { allowedDomains: [LISTED] } },
          },
        } as unknown as Parameters<typeof mergeConfigOverrides>[1][number],
      ]);
      const listed = merged.config.actions?.allowedDomains;

      expect(merged.actions?.allowedDomains).toEqual([LISTED]);
      expect(listed).toEqual([OTHER]);
      warn.mockClear();
      await expect(send(LISTED, { listed })).rejects.toThrow(LISTED);
      expect(tunnels).toEqual([]);
    });

    it.each([
      ['asks the proxy', [LISTED], [`${LISTED}:443`]],
      ['refuses', undefined, []],
    ])('%s for an OAuth token request with the list %j', async (_kind, listed, expected) => {
      jest.spyOn(logger, 'error').mockImplementationOnce(() => logger);

      /** The target speaks no TLS, so the exchange fails either way: the tunnel is what counts. */
      await expect(
        getAccessToken(
          {
            code: 'code',
            userId: 'user',
            identifier: 'user:action',
            client_url: `https://${LISTED}/token`,
            redirect_uri: 'https://chat.example.com/callback',
            token_exchange_method: TokenExchangeMethodEnum.DefaultPost,
            encrypted_oauth_client_id: 'id',
            encrypted_oauth_client_secret: 'secret',
            operatorDomains: listed,
          },
          { findToken: jest.fn(), updateToken: jest.fn(), createToken: jest.fn() },
        ),
      ).rejects.toThrow('Error exchanging OAuth code');
      expect(tunnels).toEqual(expected);
    });
  });
});
