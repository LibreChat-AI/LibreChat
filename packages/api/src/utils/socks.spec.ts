import axios from 'axios';
import { request } from 'undici';
import { once } from 'node:events';
import { logger } from '@librechat/data-schemas';
import { createServer, get as httpGet } from 'node:http';
import { connect, createServer as createTCPServer } from 'node:net';
import {
  Agent as SecureAgent,
  createServer as createSecureServer,
  get as httpsGet,
} from 'node:https';
import type { AddressInfo, Server, Socket } from 'node:net';
import type { Dispatcher } from 'undici';
import type { Agent } from 'node:http';
import {
  getProxyDispatcher,
  warnUnsupportedSocks,
  getHttpsProxyAgent,
  applyAxiosProxyConfig,
} from './proxy';
import {
  createSSRFSafeAgents,
  createSSRFSafeProxyAgent,
  createSSRFSafeNodeProxyAgent,
} from '~/auth/agent';
import { createTestIdentity, SERVER_AUTH } from '~/files/credentials/certificate.helper';
import { createAxiosInstance, installSocksProxySupport } from './axios';
import { splitChain } from '~/files/credentials/cose';
import { createProxyAgent } from '~/mcp/proxy';

const proxyKeys = [
  'PROXY',
  'proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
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
      /* As a SOCKS server does, hang up on anything that is not SOCKS5, such as HTTP. */
      if (greeting[0] !== 5) {
        client.end();
        return;
      }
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

/** The status and body a Node client got through `agent`, or the message it failed with. */
function fetched(url: string, agent: Agent | undefined, ca?: string): Promise<string> {
  const get = url.startsWith('https:') ? httpsGet : httpGet;
  return new Promise((resolve) => {
    const call = get(url, { agent, ca }, (response) => {
      let body = '';
      response.on('data', (chunk) => (body += chunk));
      response.on('end', () => resolve(`${response.statusCode} ${body}`));
    });
    call.on('error', (error: Error & { code?: string }) => resolve(error.code ?? error.message));
    call.setTimeout(5_000, () => call.destroy(new Error('pending')));
  });
}

/** Both standard variables, as an operator behind a SOCKS proxy sets them. */
function useStandardProxy(proxy: string): void {
  process.env.HTTP_PROXY = proxy;
  process.env.HTTPS_PROXY = proxy;
}

describe('SOCKS schemes', () => {
  it('takes socks5h, under which the proxy looks the name up', async () => {
    const socks = await socksProxy();
    const port = await origin();
    process.env.PROXY = `socks5h://agent:p%40ss@127.0.0.1:${socks.port}`;
    const dispatcher = own(getProxyDispatcher(undefined, timeouts));

    expect(await outcome(`http://model.test:${port}/`, dispatcher)).toBe('200 ok');
    expect(socks.requests).toEqual([{ type: 3, port, login: 'agent:p@ss' }]);
  });

  it.each(['socks4', 'socks4a'])('refuses %s by name', async (scheme) => {
    const socks = await socksProxy();
    const port = await origin();
    process.env.PROXY = `${scheme}://agent:p%40ss@127.0.0.1:${socks.port}`;
    const url = `http://127.0.0.1:${port}/`;
    const secure = `https://127.0.0.1:${port}/`;

    const dispatched = await outcome(url, own(getProxyDispatcher(undefined, timeouts)));
    const agented = await fetched(secure, getHttpsProxyAgent(secure));

    expect(dispatched).toContain('SOCKS4 proxies are not supported');
    expect(agented).toContain('SOCKS4 proxies are not supported');
    expect(socks.requests).toEqual([]);
  });
});

describe('a SOCKS proxy for Node clients', () => {
  async function setup() {
    const socks = await socksProxy();
    const port = await origin();
    const proxy = `socks5://agent:p%40ss@127.0.0.1:${socks.port}`;
    const tunneled = [{ type: 3, port, login: 'agent:p@ss' }];
    return { socks, proxy, tunneled, url: `http://model.test:${port}/` };
  }

  it('verifies the certificate of an https target, against the CA the request names', async () => {
    const socks = await socksProxy();
    const { key, chain } = createTestIdentity(-1, 90, {
      usage: SERVER_AUTH,
      address: IPV6_LOOPBACK,
    });
    const server = createSecureServer({ key, cert: chain }, (_req, res) => res.end('ok'));
    const url = `https://[::1]:${await listen(server, '::1')}/`;
    process.env.PROXY = `socks5://127.0.0.1:${socks.port}`;

    expect(await fetched(url, getHttpsProxyAgent(url))).toContain('CERT');
    expect(await fetched(url, getHttpsProxyAgent(url), splitChain(chain)[1])).toBe('200 ok');
    expect(socks.requests).toHaveLength(2);
  });

  it('verifies an https target given as an IPv6 literal against that address', async () => {
    const socks = await socksProxy();
    const { key, chain } = createTestIdentity(-1, 90, {
      usage: SERVER_AUTH,
      address: Buffer.from('20010db8000000000000000000000001', 'hex'),
    });
    const server = createSecureServer({ key, cert: chain }, (_req, res) => res.end('ok'));
    const url = `https://[2001:db8::1]:${await listen(server, '::1')}/`;
    process.env.PROXY = `socks5://127.0.0.1:${socks.port}`;

    expect(await fetched(url, getHttpsProxyAgent(url), splitChain(chain)[1])).toBe('200 ok');
  });

  it('carries an axios request configured for the proxy', async () => {
    const { socks, proxy, tunneled, url } = await setup();
    process.env.PROXY = proxy;

    const response = await axios.get(url, applyAxiosProxyConfig({ timeout: 5_000 }, url));

    expect(response.data).toBe('ok');
    expect(socks.requests).toEqual(tunneled);
  });

  it('carries an axios request that chose no proxy, under the standard variables', async () => {
    const { socks, proxy, tunneled, url } = await setup();
    useStandardProxy(proxy);
    const client = axios.create();
    installSocksProxySupport(client);

    expect((await client.get(url, { timeout: 5_000 })).data).toBe('ok');
    expect((await createAxiosInstance().get(url, { timeout: 5_000 })).data).toBe('ok');
    expect(socks.requests).toEqual([...tunneled, ...tunneled]);
  });

  it.each(['localhost', '127.0.0.0/8', '10.0.0.0/8, 127.0.0.1/32'])(
    'leaves a host that NO_PROXY=%s covers for axios to axios',
    async (noProxy) => {
      const { socks, proxy } = await setup();
      const port = await origin();
      useStandardProxy(proxy);
      process.env.NO_PROXY = noProxy;
      const client = axios.create();
      installSocksProxySupport(client);

      expect((await client.get(`http://127.0.0.1:${port}/`, { timeout: 5_000 })).data).toBe('ok');
      expect(socks.requests).toEqual([]);
    },
  );

  it('sends everything through the lowercase proxy of createAxiosInstance, NO_PROXY or not', async () => {
    const { socks, proxy, tunneled, url } = await setup();
    const port = await origin();
    process.env.proxy = proxy;
    process.env.PROXY = 'http://127.0.0.1:9';
    process.env.NO_PROXY = 'internal.test';
    const client = createAxiosInstance();

    expect((await client.get(url, { timeout: 5_000 })).data).toBe('ok');
    expect((await client.get(`http://internal.test:${port}/`, { timeout: 5_000 })).data).toBe('ok');
    expect(socks.requests).toEqual([...tunneled, { ...tunneled[0], port }]);
  });

  it('keeps the TLS settings of the agent it takes the place of', async () => {
    const socks = await socksProxy();
    const { key, chain } = createTestIdentity(-1, 90, {
      usage: SERVER_AUTH,
      address: IPV6_LOOPBACK,
    });
    const server = createSecureServer({ key, cert: chain }, (_req, res) => res.end('ok'));
    const url = `https://[::1]:${await listen(server, '::1')}/`;
    const httpsAgent = new SecureAgent({ ca: splitChain(chain)[1] });
    useStandardProxy(`socks5://127.0.0.1:${socks.port}`);
    const client = axios.create();
    installSocksProxySupport(client);

    const bare = await client.get(url, { httpsAgent, timeout: 5_000 });
    const once = applyAxiosProxyConfig({ httpsAgent, timeout: 5_000 }, url);
    const configured = applyAxiosProxyConfig(once, url);

    expect(bare.data).toBe('ok');
    expect((await axios.get(url, configured)).data).toBe('ok');
    expect(socks.requests).toHaveLength(2);
  });

  it('applies the revocation list of the agent it takes the place of', async () => {
    const socks = await socksProxy();
    useStandardProxy(`socks5://127.0.0.1:${socks.port}`);
    const port = await origin();
    const client = axios.create();
    installSocksProxySupport(client);
    const httpsAgent = new SecureAgent({ crl: 'not a revocation list' });

    await expect(
      client.get(`https://model.test:${port}/`, { httpsAgent, timeout: 5_000 }),
    ).rejects.toThrow('CRL');
  });

  it('names the server as the agent it takes the place of does', async () => {
    const socks = await socksProxy();
    const names: string[] = [];
    const { key, chain } = createTestIdentity(-1, 90, {
      usage: SERVER_AUTH,
      address: IPV6_LOOPBACK,
    });
    const server = createSecureServer({
      key,
      cert: chain,
      SNICallback: (name, done) => {
        names.push(name);
        done(null);
      },
    });
    const url = `https://model.test:${await listen(server)}/`;
    useStandardProxy(`socks5://127.0.0.1:${socks.port}`);
    const client = axios.create();
    installSocksProxySupport(client);
    const httpsAgent = new SecureAgent({ servername: 'named.test' });

    await client.get(url, { httpsAgent, timeout: 5_000 }).catch(() => undefined);

    expect(names).toEqual(['named.test']);
  });

  it('refuses an axios request whose agents check the address', async () => {
    const { socks, proxy, url } = await setup();
    useStandardProxy(proxy);
    const client = axios.create();
    installSocksProxySupport(client);
    const refusal = 'SOCKS proxies are not supported for requests whose address is checked';

    await expect(client.get(url, { ...createSSRFSafeAgents() })).rejects.toThrow(refusal);
    expect(() => applyAxiosProxyConfig({ ...createSSRFSafeAgents() }, url)).toThrow(refusal);
    expect(socks.requests).toEqual([]);
  });

  it('says why an address-checked tunnel to a SOCKS proxy failed', async () => {
    const { proxy } = await setup();
    const agent = createSSRFSafeNodeProxyAgent(proxy);
    cleanups.push(() => agent.destroy());

    expect(await fetched('https://1.1.1.1/', agent)).toContain(
      'SOCKS proxies are not supported for requests whose address is checked',
    );
  });

  it('reports a proxy that is down by its connection error', async () => {
    const server = createTCPServer();
    const port = await listen(server);
    await new Promise((resolve) => server.close(resolve));
    process.env.PROXY = `socks5://agent:p%40ss@127.0.0.1:${port}`;
    const url = 'http://model.test/';

    const failure = await axios
      .get(url, applyAxiosProxyConfig({ timeout: 5_000 }, url))
      .catch((error: Error) => error);

    expect(failure).toHaveProperty('message', expect.stringContaining('ECONNREFUSED'));
  });
});

describe('a client that speaks only HTTP to its proxy', () => {
  it('is named in a warning, once, unless NO_PROXY covers it', () => {
    const warn = jest.spyOn(logger, 'warn');
    useStandardProxy('socks5://agent:p%40ss@127.0.0.1:1080');
    process.env.NO_PROXY = 'skipped.test';

    warnUnsupportedSocks('Skipped client', 'https://skipped.test/');
    warnUnsupportedSocks('Some client', 'https://store.test/path');
    warnUnsupportedSocks('Some client', 'https://store.test/path');

    process.env = { ...process.env, HTTP_PROXY: '', HTTPS_PROXY: '' };
    process.env.ALL_PROXY = 'socks5://127.0.0.1:1080';
    warnUnsupportedSocks('Client of ALL_PROXY', 'https://store.test/', { allProxy: true });

    const said = warn.mock.calls.map(([message]) => String(message));
    warn.mockRestore();
    expect(said).toEqual([
      expect.stringContaining('Some client does not support SOCKS'),
      expect.stringContaining('Client of ALL_PROXY does not support SOCKS'),
    ]);
    expect(said[0]).toContain('store.test');
  });
});

describe('a plain target of an agent-based client', () => {
  it('goes through the SOCKS proxy', async () => {
    const socks = await socksProxy();
    const port = await origin();
    const url = `http://model.test:${port}/`;
    process.env.PROXY = `socks5://agent:p%40ss@127.0.0.1:${socks.port}`;

    expect(await fetched(url, getHttpsProxyAgent(url))).toBe('200 ok');
    expect(socks.requests).toEqual([{ type: 3, port, login: 'agent:p@ss' }]);
  });

  it('is sent to the HTTP proxy by its whole URL', async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(`${req.url} ${req.headers['proxy-authorization']}`);
      res.end('proxied');
    });
    const port = await listen(server);
    const url = 'http://model.test:8001/keys';
    process.env.PROXY = `http://agent:p%40ss@127.0.0.1:${port}`;

    expect(await fetched(url, getHttpsProxyAgent(url))).toBe('200 proxied');
    expect(seen).toEqual([`${url} Basic ${Buffer.from('agent:p@ss').toString('base64')}`]);
  });

  it('names an HTTPS proxy in the handshake, as a server on a shared address needs', async () => {
    const names: string[] = [];
    const address = Buffer.from([127, 0, 0, 1]);
    const { key, chain } = createTestIdentity(-1, 90, { usage: SERVER_AUTH, address });
    const server = createSecureServer({
      key,
      cert: chain,
      SNICallback: (name, done) => {
        names.push(name);
        done(null);
      },
    });
    process.env.PROXY = `https://localhost:${await listen(server, 'localhost')}`;
    const url = 'http://model.test:8001/keys';

    await fetched(url, getHttpsProxyAgent(url));

    expect(names).toEqual(['localhost']);
  });
});

describe('a proxy URL that cannot be parsed', () => {
  const reason =
    /^(Invalid proxy URL( in the proxy variable)?|SOCKS proxies are not supported for .*)$/;
  const unusable = (scheme: string) => `${scheme}://127.0.0.1:99999`;
  const builders: Array<[string, (url: string) => unknown]> = [
    ['a configured dispatcher', (url) => getProxyDispatcher(url)],
    ['the environment dispatcher', (url) => ((process.env.PROXY = url), getProxyDispatcher())],
    [
      'a Node agent',
      (url) => ((process.env.PROXY = url), getHttpsProxyAgent('https://model.test/')),
    ],
    [
      'the agent of a plain target',
      (url) => ((process.env.PROXY = url), getHttpsProxyAgent('http://model.test/')),
    ],
    [
      'an axios request',
      (url) => ((process.env.PROXY = url), applyAxiosProxyConfig({}, 'http://model.test/')),
    ],
    ['an axios instance', (url) => ((process.env.proxy = url), createAxiosInstance())],
    ['an MCP dispatcher', (url) => createProxyAgent({ uri: url })],
    ['an address-checked dispatcher', (url) => createSSRFSafeProxyAgent(url, undefined)],
    ['an address-checked agent', (url) => createSSRFSafeNodeProxyAgent(url)],
    [
      'an agent that takes the place of another',
      (url) => (
        (process.env.PROXY = url),
        applyAxiosProxyConfig(
          { httpsAgent: new SecureAgent({ rejectUnauthorized: false }) },
          'https://model.test/',
        )
      ),
    ],
  ];

  it.each(builders)('is reported as one by %s', (_name, build) => {
    for (const scheme of ['http', 'socks4', 'socks5']) {
      expect(() => build(unusable(scheme))).toThrow(reason);
    }
  });

  it('is reported as one for a request that takes it from the standard variables', async () => {
    for (const value of ['http://127.0.0.1:99999', '127.0.0.1:99999']) {
      process.env.HTTP_PROXY = value;
      const server = axios.create();
      installSocksProxySupport(server);
      for (const client of [server, createAxiosInstance()]) {
        await expect(client.get('http://model.test/')).rejects.toThrow(/^Invalid proxy URL$/);
      }
    }
  });
});
