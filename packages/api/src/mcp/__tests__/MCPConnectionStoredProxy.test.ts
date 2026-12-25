import dns from 'node:dns';
import http from 'node:http';
import { once } from 'node:events';
import { createServer, isIP } from 'node:net';
import type { AddressInfo, Server } from 'node:net';
import type * as t from '../types';
import { MCPConnection } from '../connection';

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

type LookupCallback = (error: Error | null, addresses: dns.LookupAddress[]) => void;

const TARGET = '192.0.2.10:9443';
const HOST_ADDRESSES: Record<string, string> = {
  'mcp.example.com': '8.8.8.8',
  'internal.example.com': '10.1.2.3',
};

describe('MCP connections through a configured proxy', () => {
  let proxy: http.Server;
  let port: number;
  let connection: MCPConnection | undefined;
  const asked = jest.fn();
  let servers = 0;

  beforeEach(async () => {
    asked.mockClear();
    proxy = http.createServer();
    proxy.on('connect', (request, socket) => {
      asked(request.url);
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    port = (proxy.address() as AddressInfo).port;
    const lookup = jest.spyOn(dns, 'lookup') as unknown as jest.Mock;
    lookup.mockImplementation((host: string, _options: object, callback: LookupCallback) => {
      /** As real DNS answers an IPv6 address that still has its brackets. */
      if (host === 'proxy-only.example.com' || host.startsWith('[')) {
        const error = Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), {
          code: 'ENOTFOUND',
        });
        process.nextTick(callback, error, []);
        return;
      }
      const address = isIP(host) ? host : (HOST_ADDRESSES[host] ?? '127.0.0.1');
      process.nextTick(callback, null, [{ address, family: 4 }]);
    });
  });

  afterEach(async () => {
    await connection?.disconnect().catch(() => undefined);
    connection = undefined;
    await new Promise((resolve) => proxy.close(resolve));
    jest.restoreAllMocks();
  });

  async function connect(
    type: 'streamable-http' | 'sse',
    host: string,
    storedProxy: boolean,
    allowed: string[] = [],
    target = TARGET,
    scheme = 'http://',
  ) {
    const serverConfig: t.ParsedServerConfig = {
      type,
      url: `https://${target}/mcp`,
      proxy: `${scheme}${host}:${port}`,
      ...(storedProxy && { storedProxy }),
    };
    connection = new MCPConnection({
      /** Failed attempts count per server name, and too many block the next one. */
      serverName: `proxied-${servers++}`,
      serverConfig,
      useSSRFProtection: true,
      allowedAddresses: [TARGET, ...allowed],
    });
    await connection.connect().catch(() => undefined);
  }

  describe.each(['streamable-http', 'sse'] as const)('%s', (type) => {
    it.each(['127.0.0.1', 'localhost', 'proxy.example.com'])(
      'does not use a stored proxy at the private address of %s',
      async (host) => {
        await connect(type, host, true);
        expect(asked).not.toHaveBeenCalled();
      },
    );

    it('uses a stored proxy that the operator exempts', async () => {
      await connect(type, 'proxy.example.com', true, [`proxy.example.com:${port}`]);
      expect(asked).toHaveBeenCalledWith(TARGET);
    });

    it('gives the proxy the checked address of a host name', async () => {
      await connect(type, '127.0.0.1', false, [], 'mcp.example.com');
      expect(asked).toHaveBeenCalledWith('8.8.8.8:443');
      expect(asked).not.toHaveBeenCalledWith('mcp.example.com:443');
    });

    it.each(['internal.example.com', 'proxy-only.example.com'])(
      'does not ask the proxy for %s, which has no public address here',
      async (target) => {
        await connect(type, '127.0.0.1', false, [], target);
        expect(asked).not.toHaveBeenCalled();
      },
    );

    it.each(['mcp.example.com', 'proxy-only.example.com'])(
      'gives the proxy the name of %s when the operator lists it',
      async (target) => {
        await connect(type, '127.0.0.1', false, [`${target}:443`], target);
        expect(asked).toHaveBeenCalledWith(`${target}:443`);
      },
    );

    it('uses the private proxy of librechat.yaml', async () => {
      await connect(type, '127.0.0.1', false);
      expect(asked).toHaveBeenCalledWith(TARGET);
    });

    describe('over SOCKS5', () => {
      const greeted = jest.fn();
      let socks: Server;

      beforeEach(async () => {
        greeted.mockClear();
        /** Takes a username and password, notes the CONNECT target, then refuses the tunnel. */
        socks = createServer((client) => {
          client.on('error', () => undefined);
          client.once('data', () => {
            greeted();
            client.write(Buffer.from([5, 2]));
            client.once('data', (auth: Buffer) => {
              const user = auth.subarray(2, 2 + auth[1]).toString();
              const password = auth.subarray(3 + auth[1]).toString();
              client.write(Buffer.from([1, 0]));
              client.once('data', (request: Buffer) => {
                const host = [...request.subarray(4, 8)].join('.');
                asked(`${host}:${request.readUInt16BE(8)}`, `${user}:${password}`);
                client.end(Buffer.from([5, 1, 0, 1, 0, 0, 0, 0, 0, 0]));
              });
            });
          });
        });
        /** Both loopback addresses. */
        socks.listen(0);
        await once(socks, 'listening');
        port = (socks.address() as AddressInfo).port;
      });

      afterEach(async () => {
        await connection?.disconnect().catch(() => undefined);
        await new Promise((resolve) => socks.close(resolve));
      });

      const scheme = 'socks5://agent:p%40ss@';

      it('uses a stored proxy that the operator exempts', async () => {
        await connect(
          type,
          'proxy.example.com',
          true,
          [`proxy.example.com:${port}`],
          TARGET,
          scheme,
        );
        expect(asked).toHaveBeenCalledWith(TARGET, 'agent:p@ss');
      });

      it.each(['127.0.0.1', 'localhost', 'proxy.example.com'])(
        'does not reach a stored proxy at the private address of %s',
        async (host) => {
          await connect(type, host, true, [], TARGET, scheme);
          expect(greeted).not.toHaveBeenCalled();
        },
      );

      it.each(['127.0.0.1', '[::1]'])(
        'logs in to the proxy of librechat.yaml at %s with the decoded password',
        async (host) => {
          await connect(type, host, false, [], TARGET, scheme);
          expect(asked).toHaveBeenCalledWith(TARGET, 'agent:p@ss');
        },
      );

      it('keeps a percent sign that starts no escape', async () => {
        await connect(type, '127.0.0.1', false, [], TARGET, 'socks5://agent:p@ss%@');
        expect(asked).toHaveBeenCalledWith(TARGET, 'agent:p@ss%');
      });

      it.each(['[::1]', '[::ffff:127.0.0.1]'])(
        'reaches a stored proxy at %s only when the operator exempts it',
        async (host) => {
          await connect(type, host, true, [], TARGET, scheme);
          expect(greeted).not.toHaveBeenCalled();

          await connection?.disconnect().catch(() => undefined);
          await connect(type, host, true, [`${host}:${port}`], TARGET, scheme);
          expect(asked).toHaveBeenCalledWith(TARGET, 'agent:p@ss');
        },
      );
    });
  });
});
