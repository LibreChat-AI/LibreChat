/**
 * Integration tests for a Streamable HTTP server whose `GET` SSE stream cannot be opened.
 *
 * The stream is optional: requests and their responses travel over `POST`. These drive a real
 * client transport against a real in-process server that serves `POST` normally while the `GET`
 * fails the way a gateway in front of the server makes it fail — never answering, or answering
 * with its own error status — and assert the session, and the calls running on it, survive.
 */

import * as net from 'net';
import * as http from 'http';
import { randomUUID } from 'crypto';
import { logger } from '@librechat/data-schemas';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Socket } from 'net';
import { MCPConnection } from '~/mcp/connection';

jest.mock('@librechat/data-schemas', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('~/auth', () => ({
  createSSRFSafeUndiciConnect: jest.fn(() => undefined),
  isOAuthUrlAllowed: jest.fn(() => false),
  isSSRFTarget: jest.fn(() => false),
  resolveHostnameSSRF: jest.fn(async () => false),
}));

jest.mock('~/mcp/mcpConfig', () => ({
  mcpConfig: {
    CONNECTION_CHECK_TTL: 0,
    TOOLS_LIST_MAX_PAGES: 50,
    TOOLS_LIST_MAX_TOOLS: 1000,
    TOOLS_LIST_MAX_BYTES: 5 * 1024 * 1024,
    TOOLS_LIST_TIMEOUT_MS: 30000,
  },
}));

/** How the server treats a `GET` on the MCP endpoint. */
type StreamBehavior =
  /** Accepts the request and never sends response headers. */
  | 'hang'
  /** Answers with a gateway-style error status. */
  | 'unavailable'
  /** Answers that the session is unknown. */
  | 'session-lost'
  /** Opens once per session, drops the socket, then refuses every reopen. */
  | 'open-then-unavailable';

interface StreamTestServer {
  url: string;
  getRequests: () => number;
  close: () => Promise<void>;
}

const SLOW_TOOL_MS = 3500;

function listenOnEphemeralPort(httpServer: http.Server): Promise<number> {
  return new Promise((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => {
      const addr = httpServer.address() as net.AddressInfo;
      resolve(addr.port);
    });
  });
}

function trackSockets(httpServer: http.Server): () => Promise<void> {
  const sockets = new Set<Socket>();
  httpServer.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      httpServer.close(() => resolve());
    });
}

/**
 * Serves `POST` from a real `StreamableHTTPServerTransport`, so the client negotiates a genuine
 * session and its tool calls are real requests, and answers `GET` according to `behavior`.
 */
async function createStreamTestServer(behavior: StreamBehavior): Promise<StreamTestServer> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const openedSessions = new Set<string>();
  let getRequests = 0;

  const httpServer = http.createServer(async (req, res) => {
    if (req.method === 'GET') {
      getRequests += 1;
      const streamSid = (req.headers['mcp-session-id'] as string | undefined) ?? '';

      if (behavior === 'hang') {
        return;
      }

      if (behavior === 'session-lost') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Not Found' } }));
        return;
      }

      if (behavior === 'open-then-unavailable' && !openedSessions.has(streamSid)) {
        openedSessions.add(streamSid);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
        });
        res.write(': open\n\n');
        setTimeout(() => req.socket.destroy(), 50);
        return;
      }

      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('Service Unavailable');
      return;
    }

    const sid = req.headers['mcp-session-id'] as string | undefined;
    let transport = sid ? sessions.get(sid) : undefined;
    const isNewTransport = !transport;

    if (!transport) {
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
      const mcp = new McpServer({ name: 'test-stream-open', version: '0.0.1' });
      mcp.tool('echo', 'Answers immediately', {}, async () => ({
        content: [{ type: 'text', text: 'echo' }],
      }));
      mcp.tool('slow', 'Answers after a delay', {}, async () => {
        await new Promise((resolve) => setTimeout(resolve, SLOW_TOOL_MS));
        return { content: [{ type: 'text', text: 'slow' }] };
      });
      await mcp.connect(transport);
    }

    await transport.handleRequest(req, res);

    if (isNewTransport && transport.sessionId) {
      const registeredId = transport.sessionId;
      sessions.set(registeredId, transport);
      transport.onclose = () => sessions.delete(registeredId);
    }
  });

  const destroySockets = trackSockets(httpServer);
  const port = await listenOnEphemeralPort(httpServer);

  return {
    url: `http://127.0.0.1:${port}/`,
    getRequests: () => getRequests,
    close: async () => {
      const closing = [...sessions.values()].map((t) => t.close().catch(() => undefined));
      sessions.clear();
      await Promise.all(closing);
      await destroySockets();
    },
  };
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function countMatching(mock: jest.Mock, needle: string): number {
  return mock.mock.calls.filter((call) => String(call[0]).includes(needle)).length;
}

function sessionIdOf(conn: MCPConnection): string | undefined {
  return (conn as unknown as { transport?: { sessionId?: string } }).transport?.sessionId;
}

function recordEscalations(conn: MCPConnection): string[] {
  const escalations: string[] = [];
  conn.on('connectionChange', (state: string) => {
    if (state === 'error') {
      escalations.push(state);
    }
  });
  return escalations;
}

async function safeDisconnect(conn: MCPConnection | null): Promise<void> {
  if (!conn) {
    return;
  }
  (conn as unknown as { shouldStopReconnecting: boolean }).shouldStopReconnecting = true;
  conn.removeAllListeners();
  await conn.disconnect();
}

describe('MCPConnection SSE stream that cannot be opened', () => {
  let server: StreamTestServer | null;
  let conn: MCPConnection | null;

  const warnMock = logger.warn as jest.Mock;
  const errorMock = logger.error as jest.Mock;

  beforeEach(() => {
    server = null;
    conn = null;
    jest.clearAllMocks();
  });

  afterEach(async () => {
    MCPConnection.clearCooldown('test');
    await safeDisconnect(conn);
    conn = null;
    await server?.close();
  });

  it('finishes a tool call in flight when the stream is refused', async () => {
    const srv = await createStreamTestServer('unavailable');
    server = srv;
    const connection = new MCPConnection({
      serverName: 'test',
      serverConfig: { type: 'streamable-http', url: srv.url },
      useSSRFProtection: false,
    });
    conn = connection;
    const escalations = recordEscalations(connection);

    await connection.connect();
    const sessionId = sessionIdOf(connection);
    expect(sessionId).toBeTruthy();

    /** Outlasts the 2-3 s backoff after which a rebuild would close the transport under it. */
    const result = await connection.client.callTool({ name: 'slow', arguments: {} });

    expect(result.content).toEqual([{ type: 'text', text: 'slow' }]);
    expect(srv.getRequests()).toBe(1);
    expect(escalations).toEqual([]);
    expect(sessionIdOf(connection)).toBe(sessionId);
    expect(countMatching(warnMock, 'SSE stream could not be opened')).toBe(1);
    expect(countMatching(errorMock, 'Transport error')).toBe(0);
  }, 15000);

  it('keeps the session when the stream request never answers', async () => {
    const srv = await createStreamTestServer('hang');
    server = srv;
    const connection = new MCPConnection({
      serverName: 'test',
      /** The request timeout is also how long the client waits for the stream's headers. */
      serverConfig: { type: 'streamable-http', url: srv.url, timeout: 1000 },
      useSSRFProtection: false,
    });
    conn = connection;
    const escalations = recordEscalations(connection);

    await connection.connect();
    const sessionId = sessionIdOf(connection);
    expect(sessionId).toBeTruthy();

    await waitForCondition(() => countMatching(warnMock, 'SSE stream could not be opened') > 0);

    expect(escalations).toEqual([]);
    expect(countMatching(errorMock, 'Transport error')).toBe(0);

    const result = await connection.client.callTool({ name: 'echo', arguments: {} });

    expect(result.content).toEqual([{ type: 'text', text: 'echo' }]);
    expect(srv.getRequests()).toBe(1);
    expect(sessionIdOf(connection)).toBe(sessionId);
    expect(await connection.isConnected()).toBe(true);
  }, 15000);

  it('still rebuilds when the stream request reports the session lost', async () => {
    const srv = await createStreamTestServer('session-lost');
    server = srv;
    const connection = new MCPConnection({
      serverName: 'test',
      serverConfig: { type: 'streamable-http', url: srv.url },
      useSSRFProtection: false,
    });
    conn = connection;
    const escalations = recordEscalations(connection);

    await connection.connect();
    /** Observe the escalation without the rebuild it starts reopening the stream in a loop. */
    (connection as unknown as { shouldStopReconnecting: boolean }).shouldStopReconnecting = true;

    await waitForCondition(() => escalations.length > 0);

    expect(countMatching(warnMock, 'session lost')).toBeGreaterThan(0);
    expect(countMatching(warnMock, 'SSE stream could not be opened')).toBe(0);
  }, 15000);

  it('leaves a dropped stream to the SDK retry budget before rebuilding', async () => {
    const srv = await createStreamTestServer('open-then-unavailable');
    server = srv;
    const connection = new MCPConnection({
      serverName: 'test',
      serverConfig: { type: 'streamable-http', url: srv.url },
      useSSRFProtection: false,
    });
    conn = connection;

    /** Stream requests the server had seen each time the connection escalated. */
    const requestsAtEscalation: number[] = [];
    connection.on('connectionChange', (state: string) => {
      if (state === 'error') {
        requestsAtEscalation.push(srv.getRequests());
      }
    });

    await connection.connect();
    /** Keep the first session in place so the SDK's whole retry sequence is observable. */
    (connection as unknown as { shouldStopReconnecting: boolean }).shouldStopReconnecting = true;

    await waitForCondition(() => requestsAtEscalation.length > 0);

    /** The stream opened once and both of the SDK's reopen attempts were refused. */
    expect(requestsAtEscalation).toEqual([3]);
    expect(countMatching(errorMock, 'Transport error')).toBe(1);
  }, 20000);
});
