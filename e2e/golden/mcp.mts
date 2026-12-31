import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Server, createMcpHandler, inputRequired } from '@modelcontextprotocol/server';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { Gate, Timeline } from './timeline.mts';
import { at, isRecord, readBody, readJson } from './json.mts';

/** One MCP request that mattered, with the headers LibreChat made from the run. */
export interface Call {
  server: string;
  method: string;
  tool?: string;
  args?: unknown;
  headers: Record<string, string>;
}

const PREFIX = 'x-golden-';
const SERVERS = new Set([
  ...['plain', 'bound', 'parented', 'locked', 'exchanged', 'traded'],
  ...['valued', 'keyed', 'renewed', 'placed'],
]);
/** What `/token` hands out and `/locked` then accepts. */
const ACCESS = 'golden-access';
/** One red pixel. */
const PICTURE =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

/**
 * Real MCP servers, one per path, behind one port:
 * - `/plain`: no values from the run in its headers
 * - `/bound` and `/parented`: headers made from the request (see `config.mts`)
 * - `/locked`: answers 401 without the token that `/token` gives for a sign-in
 * - `/exchanged` and `/keyed`: take any token but the `refused` ones and note it in `bearers`
 * - `/valued`: a header made from a value the person saved
 * - `/placed`: an address made from one
 * - `/renewed`: answers 401 without the latest token that `/grant` gave, until `expire`
 * - `/asking`: speaks only the revision in which a tool can ask the person something
 */
export class Mcp {
  calls: Call[] = [];
  /** While set, every request waits here before it is answered. */
  hold: Gate | undefined;
  /**
   * How many tool calls a case makes at once. They may arrive in any order, so each waits for the
   * others, which shows that they are made together, and they are answered sorted by argument.
   */
  together = 0;
  private waiting: { key: string; answer: () => void }[] = [];
  /** While set, every tool call waits here, after it was noted. */
  holdTool: Gate | undefined;
  /** What `/exchanged` and `/keyed` were sent as authorization. */
  bearers: string[] = [];
  /** Tokens that `/exchanged` and `/keyed` answer with 401. */
  refused = new Set<string>();
  /** How `/grant` was asked for tokens. */
  grants: string[] = [];
  private latest: string | undefined;
  private granted = 0;
  /** Servers that answer as if they were gone. */
  down = new Set<string>();
  private asking = createAsking();
  private sessions = new Map<
    string,
    { server: string; transport: StreamableHTTPServerTransport }
  >();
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

  /** From now on `/renewed` refuses the token it took before. */
  expire(): void {
    this.latest = undefined;
    this.grants = [];
  }

  async stop(): Promise<void> {
    this.hold?.open();
    this.holdTool?.open();
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  clear(): void {
    this.calls = [];
    this.bearers = [];
    this.refused.clear();
    this.hold = undefined;
    this.together = 0;
    this.waiting = [];
    this.holdTool = undefined;
    this.down.clear();
  }

  private async answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const name = new URL(req.url ?? '/', 'http://mcp').pathname.slice(1);
    if (name === 'token') {
      req.resume();
      this.timeline.add('mcp', 'token');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: ACCESS, token_type: 'Bearer', expires_in: 3600 }));
      return;
    }
    if (name === 'grant') {
      const form = new URLSearchParams(await readBody(req));
      this.grants.push(form.get('grant_type') ?? '');
      this.latest = `renewable-${++this.granted}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const refresh = `again-${this.granted}`;
      const given = { access_token: this.latest, refresh_token: refresh, token_type: 'Bearer' };
      res.end(JSON.stringify({ ...given, expires_in: 3600 }));
      return;
    }
    const isRefused = !this.latest || req.headers.authorization !== `Bearer ${this.latest}`;
    if (name === 'renewed' && isRefused) {
      req.resume();
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer error="invalid_token"' }).end();
      return;
    }
    if (name === 'locked' && req.headers.authorization !== `Bearer ${ACCESS}`) {
      req.resume();
      await this.hold?.opened;
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      return;
    }
    if ((name !== 'asking' && !SERVERS.has(name)) || this.down.has(name)) {
      req.resume();
      res.writeHead(404).end();
      return;
    }

    if (['exchanged', 'traded', 'keyed'].includes(name)) {
      const bearer = req.headers.authorization ?? '';
      if (this.refused.has(bearer)) {
        req.resume();
        res.writeHead(401, { 'WWW-Authenticate': 'Bearer error="invalid_token"' }).end();
        return;
      }
      this.bearers.push(bearer);
    }
    const body = req.method === 'POST' ? await readJson(req) : undefined;
    this.note(name, req, body);
    if (this.hold) await this.hold.opened;
    if (this.together > 0 && at(body, 'method') === 'tools/call')
      await this.meet(JSON.stringify(at(body, 'params')));
    if (at(body, 'method') === 'tools/call') await this.holdTool?.opened;
    if (name === 'asking') {
      if (at(body, 'params', 'name') !== 'insist') return this.asking(req, res, body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: at(body, 'id'), result: QUESTION }));
      return;
    }

    const header = req.headers['mcp-session-id'];
    let transport = typeof header === 'string' ? this.sessions.get(header)?.transport : undefined;
    if (!transport) {
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
      await tools(name).connect(transport);
    }
    await transport.handleRequest(req, res, body);
    if (req.method === 'DELETE' && typeof header === 'string') this.sessions.delete(header);
    else if (transport.sessionId)
      this.sessions.set(transport.sessionId, { server: name, transport });
  }

  /** Waits until all the calls of a round are here, then for this one's place among them. */
  private meet(key: string): Promise<void> {
    return new Promise((resolve) => {
      this.waiting.push({ key, answer: resolve });
      if (this.waiting.length < this.together) return;
      const round = this.waiting.sort((a, b) => (a.key < b.key ? -1 : 1));
      this.waiting = [];
      /* Far enough apart for the app to have handled one answer when the next arrives. */
      round.forEach(({ answer }, index) => setTimeout(answer, index * 150));
    });
  }

  /** What a server was asked since the last `clear`, also apart from tool calls. */
  asked(server: string): string[] {
    return this.calls.filter((call) => call.server === server).map(({ method }) => method);
  }

  /** How many connections to a server the app has opened and not ended. */
  open(server: string): number {
    return [...this.sessions.values()].filter((session) => session.server === server).length;
  }

  /** The tool calls of the case, those made at once sorted as they were answered. */
  toolCalls(): Call[] {
    const calls = this.calls.filter((call) => call.method === 'tools/call');
    if (this.together === 0) return calls;
    const key = (call: Call) => JSON.stringify([call.tool, call.args]);
    return calls.sort((a, b) => (key(a) < key(b) ? -1 : 1));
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

const QUESTION = inputRequired({
  inputRequests: {
    name: inputRequired.elicit({
      message: 'Who are you?',
      requestedSchema: { type: 'object', properties: { name: { type: 'string' } } },
    }),
  },
});

const BOOKING = inputRequired({
  inputRequests: {
    table: inputRequired.elicit({
      message: 'Who comes, and when?',
      requestedSchema: {
        type: 'object',
        properties: {
          day: { type: 'string', format: 'date', title: 'Day' },
          people: { type: 'integer', minimum: 1, maximum: 12, title: 'People' },
          place: { type: 'string', enum: ['Inside', 'Terrace'], title: 'Where to sit' },
          note: { type: 'string', title: 'Note' },
        },
        required: ['day', 'people', 'place'],
      },
    }),
  },
});

/**
 * `ask` and `insist` ask who the person is. The SDK refuses the question of `ask` where the call
 * does not say that somebody can answer. `insist` asks all the same, which is answered above,
 * without it. `book` returns what it was answered.
 */
function createAsking() {
  const inputSchema = { type: 'object' as const, properties: {} };
  const handler = createMcpHandler(
    () => {
      const info = { name: 'golden-asking', version: '1.0.0' };
      const server = new Server(info, { capabilities: { tools: {} } });
      server.setRequestHandler('tools/list', () => ({
        tools: ['ask', 'insist', 'book'].map((name) => ({
          name,
          description: `Asks the person something (${name}).`,
          inputSchema,
        })),
      }));
      server.setRequestHandler('tools/call', ({ params }, { mcpReq }) => {
        if (params.name !== 'book') return QUESTION;
        const answers = mcpReq.inputResponses;
        if (!answers) return BOOKING;
        return { content: [{ type: 'text', text: `Booked with ${JSON.stringify(answers)}` }] };
      });
      return server;
    },
    { legacy: 'reject' },
  );
  return toNodeHandler(handler);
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
  server.registerTool('draw', { description: 'Returns a picture.', inputSchema }, () => ({
    content: [
      { type: 'text', text: 'One red pixel' },
      { type: 'image', data: PICTURE, mimeType: 'image/png' },
    ],
  }));
  return server;
}
