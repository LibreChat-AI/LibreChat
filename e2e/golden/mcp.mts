import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { Gate, Timeline } from './timeline.mts';
import { isRecord, readJson } from './json.mts';

/** One MCP request that mattered, with the headers LibreChat made from the run. */
export interface Call {
  server: string;
  method: string;
  tool?: string;
  args?: unknown;
  headers: Record<string, string>;
}

const PREFIX = 'x-golden-';
const SERVERS = new Set(['plain', 'bound', 'parented']);

/**
 * Real MCP servers, one per path, behind one port:
 * - `/plain`: no values from the run in its headers
 * - `/bound` and `/parented`: headers made from the request (see `config.mts`)
 * - `/locked`: answers 401 until someone signs in
 */
export class Mcp {
  calls: Call[] = [];
  /** While set, every request waits here before it is answered. */
  hold: Gate | undefined;
  private sessions = new Map<string, StreamableHTTPServerTransport>();
  private server: http.Server;
  private timeline: Timeline;

  constructor(timeline: Timeline) {
    this.timeline = timeline;
    this.server = http.createServer((req, res) => {
      this.answer(req, res).catch(() => res.destroy());
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const address = this.server.address();
    if (address == null || typeof address === 'string') throw new Error('MCP server has no port');
    return `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    this.hold?.open();
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  clear(): void {
    this.calls = [];
    this.hold = undefined;
  }

  private async answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const name = new URL(req.url ?? '/', 'http://mcp').pathname.slice(1);
    if (name === 'locked') {
      req.resume();
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      return;
    }
    if (!SERVERS.has(name)) {
      req.resume();
      res.writeHead(404).end();
      return;
    }

    const body = req.method === 'POST' ? await readJson(req) : undefined;
    this.note(name, req, body);
    if (this.hold) await this.hold.opened;

    const header = req.headers['mcp-session-id'];
    let transport = typeof header === 'string' ? this.sessions.get(header) : undefined;
    if (!transport) {
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
      await tools(name).connect(transport);
    }
    await transport.handleRequest(req, res, body);
    if (transport.sessionId) this.sessions.set(transport.sessionId, transport);
  }

  private note(server: string, req: http.IncomingMessage, body: unknown): void {
    if (!isRecord(body) || typeof body.method !== 'string') return;
    const method = body.method;
    const params = isRecord(body.params) ? body.params : {};
    const tool = typeof params.name === 'string' && method === 'tools/call' ? params.name : '';
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (key.startsWith(PREFIX)) headers[key.slice(PREFIX.length)] = String(value);
    }
    this.calls.push({ server, method, ...(tool && { tool, args: params.arguments }), headers });
    this.timeline.add('mcp', tool ? `${server} ${tool}` : `${server} ${method}`);
  }
}

function tools(name: string): McpServer {
  const server = new McpServer({ name: `golden-${name}`, version: '1.0.0' });
  const inputSchema = { value: z.string().optional() };
  for (const tool of ['echo', 'guarded']) {
    server.registerTool(
      tool,
      { description: `Returns its value (${tool}).`, inputSchema },
      (args) => ({
        content: [{ type: 'text', text: `${name} ${tool} ${args.value ?? 'nothing'}` }],
      }),
    );
  }
  return server;
}
