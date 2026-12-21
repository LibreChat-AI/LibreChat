/** Real-SDK coverage for a server that accepts the connection but gives no tool list. */
import http from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { AddressInfo } from 'node:net';
import type { ParsedServerConfig } from '../types';
import { getMCPToolListFailureReason } from '../reinitialize';
import { MCPConnection } from '../connection';

jest.setTimeout(20_000);

type Reply = { status: number; body?: string } | 'rpc-error' | 'tools';

describe('a tool list that fails after the connection was accepted', () => {
  let listener: http.Server;
  let url: string;
  let connection: MCPConnection | undefined;
  let replies: Reply[];
  let capabilities: { tools?: object; prompts?: object };

  beforeAll(async () => {
    listener = http.createServer(async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const reply =
        body.method === 'tools/list' && replies.length > 1 ? replies.shift() : replies[0];
      if (body.method === 'tools/list' && typeof reply === 'object') {
        res.writeHead(reply.status).end(reply.body);
        return;
      }
      const server = new Server({ name: 'listing', version: '1.0.0' }, { capabilities });
      if (capabilities.tools) {
        server.setRequestHandler(ListToolsRequestSchema, async () => {
          if (reply === 'rpc-error') throw new Error('OAuth authentication failed (401)');
          return { tools: [{ name: 'ping', inputSchema: { type: 'object' as const } }] };
        });
      }
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      res.on('close', () => void server.close());
      await transport.handleRequest(req, res, body);
    });
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`;
  });

  afterAll(async () => {
    await new Promise((resolve) => listener.close(resolve));
  });

  beforeEach(() => {
    capabilities = { tools: {} };
  });

  afterEach(async () => {
    await connection?.dispose();
    connection = undefined;
  });

  const config = (overrides: Partial<ParsedServerConfig> = {}): ParsedServerConfig =>
    ({
      type: 'streamable-http',
      url,
      headers: { Authorization: 'Bearer {{SAVED_KEY}}' },
      customUserVars: { SAVED_KEY: { title: 'Key', description: '' } },
      requiresOAuth: false,
      ...overrides,
    }) as ParsedServerConfig;

  const connect = async (...listed: Reply[]) => {
    replies = listed;
    connection = new MCPConnection({ serverName: 'listing', serverConfig: config() });
    await connection.connectClient();
    return connection;
  };

  it.each<[string, Reply, string]>([
    ['401', { status: 401 }, 'credentials_rejected'],
    ['403', { status: 403, body: 'no' }, 'credentials_rejected'],
    ['500 that quotes a 401', { status: 500, body: 'HTTP 401 OAuth' }, 'initialization_failed'],
    ['JSON-RPC error that quotes a 401', 'rpc-error', 'initialization_failed'],
  ])('names the reason after a %s', async (_label, reply, reason) => {
    const snapshot = await (await connect(reply)).fetchOrderedToolsSnapshot();

    expect(snapshot).toMatchObject({ tools: [], complete: false });
    expect(getMCPToolListFailureReason(snapshot, config())).toBe(reason);
    expect(getMCPToolListFailureReason(snapshot, config({ requiresOAuth: true }))).toBe(
      'initialization_failed',
    );
  });

  it('reports no failure for a server that offers no tools', async () => {
    capabilities = { prompts: {} };
    const snapshot = await (await connect('tools')).fetchOrderedToolsSnapshot();

    expect(snapshot.complete).toBe(false);
    expect(getMCPToolListFailureReason(snapshot, config())).toBeUndefined();
  });

  it.each<[string, (live: MCPConnection) => Promise<unknown>]>([
    ['a refresh', (live) => live.refreshToolList()],
    ['the first read of a shared connection', (live) => live.fetchToolsSnapshot()],
  ])('reports no failure once %s gave a list', async (_label, read) => {
    const live = await connect('tools', 'rpc-error');
    await read(live);
    const snapshot = await live.fetchOrderedToolsSnapshot();

    expect(snapshot.complete).toBe(false);
    expect(getMCPToolListFailureReason(snapshot, config())).toBeUndefined();
  });

  it('reports no failure when the caller cancelled', async () => {
    const live = await connect({ status: 401 });
    const controller = new AbortController();
    const read = live.fetchOrderedToolsSnapshot(undefined, controller.signal);
    controller.abort();

    expect(getMCPToolListFailureReason(await read, config())).toBeUndefined();
  });

  it('reports no failure for a list that loads', async () => {
    const snapshot = await (await connect('tools')).fetchOrderedToolsSnapshot();

    expect(snapshot.complete).toBe(true);
    expect(getMCPToolListFailureReason(snapshot, config())).toBeUndefined();
  });
});
