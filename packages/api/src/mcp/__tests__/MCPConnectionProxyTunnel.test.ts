/**
 * Real sockets and real modules, nothing mocked: the CONNECT handshake with a proxy is made by a
 * client undici builds itself, so only a request that goes through a proxy shows which timeouts
 * that client carries.
 */
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo, Server, Socket } from 'node:net';
import { MCPConnection } from '~/mcp/connection';

type PrivateConnection = {
  agents: Array<{ destroy: () => Promise<void> }>;
  createFetchFunction: (
    getHeaders: () => Record<string, string> | null | undefined,
    timeout?: number,
    sseBodyTimeout?: number,
    configuredSecretHeaderKeys?: ReadonlySet<string>,
    baseUrl?: string,
  ) => (input: string, init?: { method: string; body: string }) => Promise<unknown>;
};

/** What `promise` settled with (`resolved` or the transport error code), or `pending`. */
async function settle(promise: Promise<unknown>, ms: number): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve('pending'), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        () => 'resolved',
        (error: { code?: string; cause?: { code?: string } }) =>
          error.cause?.code ?? error.code ?? String(error),
      ),
      pending,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('MCP proxy CONNECT tunnel', () => {
  const url = 'https://mcp.example.com/mcp';
  const sockets = new Set<Socket>();
  let proxy: Server | undefined;
  let conn: MCPConnection | undefined;

  afterEach(async () => {
    const { agents = [] } = (conn ?? {}) as Partial<PrivateConnection>;
    await Promise.all(agents.map((agent) => agent.destroy()));
    conn?.removeAllListeners();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    const server = proxy;
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    conn = undefined;
    proxy = undefined;
  });

  it('gives up on a silent proxy at the server timeout', async () => {
    /** Accepts the TCP connection and never answers the CONNECT request. */
    proxy = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => proxy?.listen(0, '127.0.0.1', resolve));
    conn = new MCPConnection({
      serverName: 'silent-proxy',
      serverConfig: {
        type: 'streamable-http',
        url,
        proxy: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
      },
      useSSRFProtection: false,
    });
    const customFetch = (conn as unknown as PrivateConnection).createFetchFunction.call(
      conn,
      () => null,
      500,
      undefined,
      undefined,
      url,
    );

    const outcome = await settle(customFetch(url, { method: 'POST', body: '{}' }), 5_000);

    expect(outcome).toBe('UND_ERR_HEADERS_TIMEOUT');
  });
});

describe('MCP requests through a SOCKS proxy', () => {
  const url = 'http://mcp.example.com/mcp';
  const sockets = new Set<Socket>();
  const servers: Server[] = [];
  let conn: MCPConnection | undefined;

  async function listen(server: Server): Promise<number> {
    servers.push(server);
    server.on('connection', (socket: Socket) => sockets.add(socket));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return (server.address() as AddressInfo).port;
  }

  /** A server that answers a GET with headers and one chunk, then goes quiet, and ignores a POST. */
  async function connection(): Promise<PrivateConnection['createFetchFunction']> {
    const target = await listen(
      createHttpServer((request, response) => {
        if (request.method !== 'GET') return;
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(': open\n\n');
      }),
    );
    const proxy = await listen(
      createServer((client) => {
        client.on('error', () => undefined);
        client.once('data', () => {
          client.write(Buffer.from([5, 0]));
          client.once('data', () => {
            const upstream = connect(target, '127.0.0.1', () => {
              client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
              client.pipe(upstream).pipe(client);
            });
            upstream.on('error', () => client.destroy());
          });
        });
      }),
    );
    conn = new MCPConnection({
      serverName: 'socks-timeouts',
      serverConfig: { type: 'streamable-http', url, proxy: `socks5://127.0.0.1:${proxy}` },
      useSSRFProtection: false,
    });
    return (conn as unknown as PrivateConnection).createFetchFunction.bind(conn);
  }

  afterEach(async () => {
    const { agents = [] } = (conn ?? {}) as Partial<PrivateConnection>;
    await Promise.all(agents.map((agent) => agent.destroy()));
    conn?.removeAllListeners();
    conn = undefined;
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await Promise.all(
      servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
    );
  });

  it('gives up on a request with no answer at the server timeout', async () => {
    const customFetch = (await connection())(() => null, 500);

    const outcome = await settle(customFetch(url, { method: 'POST', body: '{}' }), 5_000);

    expect(outcome).toBe('UND_ERR_HEADERS_TIMEOUT');
  }, 20_000);

  it('gives up on a quiet event stream at its read timeout', async () => {
    const customFetch = (await connection())(() => null, 30_000, 500);
    const response = (await customFetch(url)) as { text: () => Promise<string> };

    const outcome = await settle(response.text(), 5_000);

    expect(outcome).toBe('UND_ERR_BODY_TIMEOUT');
  }, 20_000);
});
