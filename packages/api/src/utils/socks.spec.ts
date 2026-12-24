import { request } from 'undici';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { connect, createServer as createTCPServer } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import type { Dispatcher } from 'undici';
import { createTestIdentity, SERVER_AUTH } from '~/files/credentials/certificate.helper';
import { splitChain } from '~/files/credentials/cose';
import { createProxyAgent } from '~/mcp/proxy';
import { getProxyDispatcher } from './proxy';

const proxyKeys = [
  'PROXY',
  'proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
];
const originalEnv = process.env;
const timeouts = { bodyTimeout: 0, headersTimeout: 500 };
const IPV6_LOOPBACK = Buffer.from('00000000000000000000000000000001', 'hex');
const cleanups: Array<() => Promise<unknown> | unknown> = [];

beforeEach(() => {
  process.env = { ...originalEnv };
  for (const key of proxyKeys) delete process.env[key];
});
afterEach(async () => {
  process.env = originalEnv;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(server: Server, host = '127.0.0.1'): Promise<number> {
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined).on('close', () => sockets.delete(socket));
  });
  server.listen(0, host);
  await once(server, 'listening');
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return (server.address() as AddressInfo).port;
}

interface SocksRequest {
  login?: string;
  /** 1 is an IPv4 address, 3 a domain name and 4 an IPv6 address. */
  type: number;
  port: number;
}

/** A SOCKS5 proxy. The only names it can look up end in `.test`, and mean its own machine. */
async function socksProxy(host = '127.0.0.1'): Promise<{ port: number; requests: SocksRequest[] }> {
  const requests: SocksRequest[] = [];
  const tunnel = (client: Socket, login?: string) =>
    client.once('data', (data) => {
      const type = data[3];
      const port = data.readUInt16BE(data.length - 2);
      requests.push({ type, port, ...(login != null && { login }) });
      const reply = (code: number) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
      const name = data.subarray(5, 5 + data[4]).toString();
      if (type === 3 && !name.endsWith('.test')) {
        client.end(reply(4));
        return;
      }
      const address = type === 4 ? '::1' : '127.0.0.1';
      const upstream = connect(port, address, () => {
        client.write(reply(0));
        client.pipe(upstream).pipe(client);
      });
      upstream.on('error', () => client.end(reply(5)));
      cleanups.push(() => upstream.destroy());
    });
  const server = createTCPServer((client) =>
    client.once('data', (greeting) => {
      const wantsLogin = greeting.subarray(2).includes(2);
      client.write(Buffer.from([5, wantsLogin ? 2 : 0]));
      if (!wantsLogin) {
        tunnel(client);
        return;
      }
      client.once('data', (data) => {
        const user = data.subarray(2, 2 + data[1]).toString();
        const password = data.subarray(3 + data[1]).toString();
        client.write(Buffer.from([1, 0]));
        tunnel(client, `${user}:${password}`);
      });
    }),
  );
  return { port: await listen(server, host), requests };
}

/** An HTTP proxy that records what it was asked to tunnel to, and refuses. */
async function connectProxy(): Promise<{ url: string; tunneled: string[] }> {
  const tunneled: string[] = [];
  const server = createServer();
  server.on('connect', (req, client) => {
    tunneled.push(req.url ?? '');
    client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  return { url: `http://127.0.0.1:${await listen(server)}`, tunneled };
}

/** An HTTP server that answers `ok`, except on `/silent`. */
async function origin(host = '127.0.0.1'): Promise<number> {
  const server = createServer((req, res) => {
    if (req.url !== '/silent') res.end('ok');
  });
  return listen(server, host);
}

function own(dispatcher: Dispatcher | undefined): Dispatcher {
  if (!dispatcher) throw new Error('expected a proxy dispatcher');
  cleanups.push(() => dispatcher.destroy());
  return dispatcher;
}

/** The status and body of a request, or the code it failed with, or `pending` after `ms`. */
async function outcome(url: string, dispatcher: Dispatcher, ms = 5_000): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve('pending'), ms);
  });
  const answer = request(url, { dispatcher }).then(
    async (response) => `${response.statusCode} ${await response.body.text()}`,
    (error: { code?: string }) => error.code ?? String(error),
  );
  try {
    return await Promise.race([answer, pending]);
  } finally {
    clearTimeout(timer);
  }
}

describe.each(['explicit', 'environment'])('a SOCKS proxy from the %s setting', (source) => {
  function dispatcherFor(proxy: string): Dispatcher {
    if (source === 'environment') process.env.PROXY = proxy;
    return own(getProxyDispatcher(source === 'explicit' ? proxy : undefined, timeouts));
  }

  it('connects to an IPv6 proxy with the login decoded', async () => {
    const socks = await socksProxy('::1');
    const port = await origin();
    /* The last `%` starts no escape, so it is part of the password. */
    const dispatcher = dispatcherFor(`socks5://agent:p%40ss%@[::1]:${socks.port}`);

    expect(await outcome(`http://model.test:${port}/`, dispatcher)).toBe('200 ok');
    expect(socks.requests).toEqual([{ type: 3, port, login: 'agent:p@ss%' }]);
  });

  it('gives up on a request with no answer at the configured headers timeout', async () => {
    const socks = await socksProxy();
    const port = await origin();
    const dispatcher = dispatcherFor(`socks5://127.0.0.1:${socks.port}`);

    expect(await outcome(`http://model.test:${port}/silent`, dispatcher)).toBe(
      'UND_ERR_HEADERS_TIMEOUT',
    );
  });
});

describe('HTTP and SOCKS proxies from the standard variables', () => {
  it.each([
    { socksVariable: 'HTTP_PROXY', httpVariable: 'HTTPS_PROXY', throughSocks: 'http' },
    { socksVariable: 'HTTPS_PROXY', httpVariable: 'HTTP_PROXY', throughSocks: 'https' },
  ])(
    'sends only $throughSocks targets through the SOCKS proxy of $socksVariable',
    async ({ socksVariable, httpVariable, throughSocks }) => {
      const socks = await socksProxy();
      const http = await connectProxy();
      const direct = await origin();
      process.env[socksVariable] = `socks5://agent:p%40ss@127.0.0.1:${socks.port}`;
      process.env[httpVariable] = http.url;
      process.env.NO_PROXY = '127.0.0.1';
      const dispatcher = own(getProxyDispatcher(undefined, timeouts));
      const other = throughSocks === 'http' ? 'https' : 'http';

      await outcome(`${throughSocks}://model.test:8001/`, dispatcher);
      await outcome(`${other}://model.test:8002/`, dispatcher);

      expect(socks.requests).toEqual([{ type: 3, port: 8001, login: 'agent:p@ss' }]);
      expect(http.tunneled).toEqual(['model.test:8002']);
      expect(await outcome(`http://127.0.0.1:${direct}/`, dispatcher)).toBe('200 ok');
      expect(socks.requests).toHaveLength(1);
    },
  );

  it('sends https targets through a SOCKS HTTP_PROXY when HTTPS_PROXY is unset', async () => {
    const socks = await socksProxy();
    process.env.HTTP_PROXY = `socks5://agent:p%40ss@127.0.0.1:${socks.port}`;
    const dispatcher = own(getProxyDispatcher(undefined, timeouts));

    await outcome('https://model.test:8001/', dispatcher);

    expect(socks.requests).toEqual([{ type: 3, port: 8001, login: 'agent:p@ss' }]);
  });
});

describe('targets of an MCP SOCKS proxy', () => {
  async function secureOrigin(certified: Buffer): Promise<{ port: number; ca: string }> {
    const { key, chain } = createTestIdentity(-1, 90, { usage: SERVER_AUTH, address: certified });
    const server = createSecureServer({ key, cert: chain }, (_req, res) => res.end('ok'));
    const [, authority] = splitChain(chain);
    return { port: await listen(server, '::1'), ca: authority };
  }

  it('gives up on a TLS handshake that never completes', async () => {
    const socks = await socksProxy();
    const port = await listen(createTCPServer());
    const dispatcher = own(
      createProxyAgent({ uri: `socks5://127.0.0.1:${socks.port}`, ...timeouts }),
    );

    expect(await outcome(`https://model.test:${port}/`, dispatcher, 15_000)).toBe(
      'UND_ERR_CONNECT_TIMEOUT',
    );
  }, 30_000);

  it('asks for an IPv6 literal as an address and verifies the certificate against it', async () => {
    const socks = await socksProxy();
    const { port, ca } = await secureOrigin(IPV6_LOOPBACK);
    const dispatcher = own(
      createProxyAgent({ uri: `socks5://127.0.0.1:${socks.port}`, requestTls: { ca } }),
    );

    expect(await outcome(`https://[::1]:${port}/`, dispatcher)).toBe('200 ok');
    expect(socks.requests).toEqual([{ type: 4, port }]);
  });

  it('refuses a certificate issued for another address', async () => {
    const socks = await socksProxy();
    const { port, ca } = await secureOrigin(Buffer.from([10, 0, 0, 1]));
    const dispatcher = own(
      createProxyAgent({ uri: `socks5://127.0.0.1:${socks.port}`, requestTls: { ca } }),
    );

    expect(await outcome(`https://[::1]:${port}/`, dispatcher)).toBe(
      'ERR_TLS_CERT_ALTNAME_INVALID',
    );
  });
});
