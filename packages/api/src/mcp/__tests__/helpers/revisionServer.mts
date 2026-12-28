/**
 * One small MCP server that speaks the older protocol revisions (`old`), 2026-07-28 (`new`) or
 * both, over stdio, Streamable HTTP or SSE, with or without a bearer token.
 *
 * It runs as a program of its own, so the client under test shares neither memory nor mocks with
 * it, and it writes one JSON line per message it receives to `--log`. By hand:
 *
 *   node revisionServer.mts --revision both --transport http --port 4000 --log requests.jsonl
 *
 * SSE exists only in the older revisions.
 */
import { parseArgs } from 'node:util';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { Server as OldServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Server as NewServer, createMcpHandler } from '@modelcontextprotocol/server';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { IncomingMessage, ServerResponse } from 'node:http';

type Handle = (req: IncomingMessage, res: ServerResponse, body: unknown) => Promise<void>;

const { values: settings } = parseArgs({
  options: {
    revision: { type: 'string', default: 'old' },
    transport: { type: 'string', default: 'stdio' },
    port: { type: 'string', default: '0' },
    token: { type: 'string' },
    log: { type: 'string' },
  },
});

const write = (entry: Record<string, unknown>): void => {
  if (settings.log) appendFileSync(settings.log, `${JSON.stringify(entry)}\n`);
};

const info = { name: 'revision-server', version: '1.0.0' };
const capabilities = { tools: {} };
const schema = { type: 'object' as const, properties: { text: { type: 'string' } } };
const WAIT_LIMIT = 10_000;

/** Two pages, so a client that reads only the first is noticed. */
const listTools = (cursor?: string) =>
  cursor === 'second'
    ? { tools: [{ name: 'last', inputSchema: schema }] }
    : {
        tools: [
          { name: 'echo', inputSchema: schema },
          { name: 'wait', inputSchema: schema },
        ],
        nextCursor: 'second',
      };

/** `wait` ends when the call is cancelled, and says so in the log. */
async function callTool(name: string, args: Record<string, unknown> = {}, signal: AbortSignal) {
  if (name === 'wait') {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, WAIT_LIMIT);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        write({ event: 'stopped' });
        resolve();
      });
    });
  }
  return { content: [{ type: 'text' as const, text: String(args.text ?? '') }] };
}

function buildOld(): OldServer {
  const server = new OldServer(info, { capabilities });
  server.setRequestHandler(ListToolsRequestSchema, ({ params }) => listTools(params?.cursor));
  server.setRequestHandler(CallToolRequestSchema, ({ params }, { signal }) =>
    callTool(params.name, params.arguments, signal),
  );
  return server;
}

function buildNew(): NewServer {
  const server = new NewServer(info, { capabilities });
  server.setRequestHandler('tools/list', async ({ params }) => listTools(params?.cursor));
  server.setRequestHandler('tools/call', ({ params }, { mcpReq }) =>
    callTool(params.name, params.arguments, mcpReq.signal),
  );
  return server;
}

const legacy = settings.revision === 'new' ? 'reject' : 'stateless';

async function runStdio(): Promise<void> {
  let rest = '';
  process.stdin.on('data', (chunk: Buffer) => {
    const lines = (rest + chunk.toString()).split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) write({ method: JSON.parse(line).method, bytes: line.length });
  });
  if (settings.revision === 'old') {
    await buildOld().connect(new StdioServerTransport());
    return;
  }
  serveStdio(buildNew, { legacy: settings.revision === 'new' ? 'reject' : 'serve' });
}

function handleOldHttp(): Handle {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  return async (req, res, body) => {
    const id = req.headers['mcp-session-id'];
    const known = typeof id === 'string' ? sessions.get(id) : undefined;
    if (known) return known.handleRequest(req, res, body);
    if (id) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0","error":{"code":-32001,"message":"Session not found"},"id":null}');
      return;
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (created) => void sessions.set(created, transport),
      onsessionclosed: (closed) => void sessions.delete(closed),
    });
    await buildOld().connect(transport);
    await transport.handleRequest(req, res, body);
  };
}

function handleSse(): Handle {
  const sessions = new Map<string, SSEServerTransport>();
  return async (req, res, body) => {
    if (req.method === 'GET') {
      const transport = new SSEServerTransport('/mcp', res);
      sessions.set(transport.sessionId, transport);
      await buildOld().connect(transport);
      return;
    }
    const id = new URL(req.url ?? '/', 'http://localhost').searchParams.get('sessionId') ?? '';
    const transport = sessions.get(id);
    if (transport) return transport.handlePostMessage(req, res, body);
    res.writeHead(404).end();
  };
}

function pickHandle(): Handle {
  if (settings.transport === 'sse') return handleSse();
  if (settings.revision === 'old') return handleOldHttp();
  return toNodeHandler(createMcpHandler(buildNew, { legacy }));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

function runHttp(): void {
  const handle = pickHandle();
  const server = createServer(async (req, res) => {
    const text = await readBody(req);
    const body = text ? JSON.parse(text) : undefined;
    const entry = { method: body?.method ?? req.method, bytes: text.length };
    if (settings.token && req.headers.authorization !== `Bearer ${settings.token}`) {
      write({ ...entry, status: 401 });
      res.writeHead(401, { 'www-authenticate': 'Bearer error="invalid_token"' }).end();
      return;
    }
    write(entry);
    await handle(req, res, body);
  });
  server.listen(Number(settings.port), '127.0.0.1', () => {
    const address = server.address();
    if (address && typeof address === 'object') write({ event: 'listening', port: address.port });
  });
}

write({ event: 'start', pid: process.pid });
if (settings.transport === 'stdio') void runStdio();
else runHttp();
