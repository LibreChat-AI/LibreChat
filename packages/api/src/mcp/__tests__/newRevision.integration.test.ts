/**
 * `protocol: auto`: what `MCPConnection` does with a server of protocol revision 2026-07-28 beyond
 * the plain requests in `revisions.integration.test.ts`, and with older servers that do not
 * understand the question for the revision.
 */
import * as http from 'http';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Server, createMcpHandler, inputRequired } from '@modelcontextprotocol/server';
import type { CallToolResult, Tool, Transport } from '@modelcontextprotocol/client';
import type { ServerContext } from '@modelcontextprotocol/server';
import type { IncomingMessage, ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import type { MCPOptions } from '~/mcp/types';
import { normalizeJsonSchema, resolveJsonSchemaRefs } from '~/mcp/zod';
import { RESET_ON_PROGRESS } from '~/mcp/deadline';
import { formatToolContent } from '~/mcp/parsers';
import { MCPConnection } from '~/mcp/connection';
import { mcpConfig } from '~/mcp/mcpConfig';

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

interface Message {
  id?: number | string;
  method: string;
}
interface Asked {
  method: string;
  headers: IncomingMessage['headers'];
}
type Intercept = (message: Message, res: ServerResponse, req: IncomingMessage) => boolean;
type Answer = ReturnType<typeof inputRequired> | CallToolResult;
type Run = (args: Record<string, unknown>, context: ServerContext) => Answer | Promise<Answer>;

const closing: Array<() => Promise<unknown>> = [];
const text = (value: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
});
const tool = (name: string, properties: Tool['inputSchema']['properties'] = {}): Tool => ({
  name,
  inputSchema: { type: 'object', properties },
});

async function until(check: () => boolean, limit = 8000): Promise<void> {
  const end = Date.now() + limit;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function listen(handler: http.RequestListener): Promise<string> {
  const listener = http.createServer(handler);
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  closing.push(async () => {
    listener.closeAllConnections();
    await new Promise((resolve) => listener.close(resolve));
  });
  const { port } = listener.address() as AddressInfo;
  return `http://127.0.0.1:${port}/mcp`;
}

async function readBody(req: IncomingMessage): Promise<Message | undefined> {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body ? JSON.parse(body) : undefined;
}

/** A server that speaks only 2026-07-28. `intercept` may answer a request in its place. */
async function openNew(tools: Tool[], run: Run = text) {
  const asked: Asked[] = [];
  const state = { tools, pageSize: Infinity, intercept: (() => false) as Intercept };
  const streams = new Set<ServerResponse>();
  const handler = createMcpHandler(
    () => {
      const server = new Server(
        { name: 'new', version: '1.0.0' },
        { capabilities: { tools: { listChanged: true }, resources: { listChanged: true } } },
      );
      server.setRequestHandler('tools/list', ({ params }) => {
        const start = Number(params?.cursor ?? 0);
        const end = start + state.pageSize;
        return {
          tools: state.tools.slice(start, end),
          ...(end < state.tools.length && { nextCursor: String(end) }),
        };
      });
      server.setRequestHandler('tools/call', ({ params }, context) =>
        run(params.arguments ?? {}, context),
      );
      return server;
    },
    { legacy: 'reject' },
  );
  const handle = toNodeHandler(handler);
  const url = await listen(async (req, res) => {
    const message = await readBody(req);
    const method = message?.method ?? String(req.method);
    asked.push({ method, headers: req.headers });
    if (message && state.intercept(message, res, req)) return;
    if (method === 'subscriptions/listen') streams.add(res);
    await handle(req, res, message);
  });
  const count = (method: string) => asked.filter((entry) => entry.method === method).length;
  const dropStreams = () => {
    for (const stream of streams) stream.destroy();
    streams.clear();
  };
  return { url, asked, count, state, notify: handler.notify, dropStreams };
}

let opened = 0;

async function connect(
  serverConfig: MCPOptions,
  startProgram?: ConstructorParameters<typeof MCPConnection>[0]['startProgram'],
): Promise<MCPConnection> {
  const connection = new MCPConnection({
    serverName: `new-${++opened}`,
    serverConfig: { ...serverConfig, protocol: 'auto' },
    startProgram,
  });
  connection.on('error', () => undefined);
  closing.unshift(() => connection.dispose());
  await connection.connect();
  return connection;
}

/** Answers a call the way a server must when its headers do not repeat the arguments. */
function refuseHeaders({ id }: Message, res: ServerResponse): boolean {
  const error = { code: -32020, message: 'Header mismatch' };
  res.writeHead(400, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id, error }));
  return true;
}

const at = (url: string): MCPOptions => ({ type: 'streamable-http', url });

const call = (connection: MCPConnection, name: string, args: Record<string, unknown> = {}) =>
  connection.request(
    { method: 'tools/call', params: { name, arguments: args } },
    { timeout: 5000 },
  );

beforeEach(() => {
  jest.replaceProperty(mcpConfig, 'CONNECTION_CHECK_TTL', 0);
});

afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  jest.restoreAllMocks();
});

describe('a server of protocol revision 2026-07-28', () => {
  it('reports a changed list on the stream that is opened for it', async () => {
    const server = await openNew([tool('first')]);
    const connection = await connect(at(server.url));
    const onTools = jest.fn();
    const onResources = jest.fn();
    connection.on('toolsChanged', (tools: Tool[]) => onTools(tools.map(({ name }) => name)));
    connection.on('resourcesChanged', onResources);
    await until(() => server.count('subscriptions/listen') === 1);

    server.state.tools = [tool('first'), tool('second')];
    await until(() => {
      server.notify.toolsChanged();
      return onTools.mock.calls.length > 0;
    });
    expect(onTools).toHaveBeenLastCalledWith(['first', 'second']);
    server.notify.resourcesChanged();
    await until(() => onResources.mock.calls.length > 0);
  });

  it('opens a lost stream again and then reads the list once', async () => {
    const server = await openNew([tool('first')]);
    const connection = await connect(at(server.url));
    const onTools = jest.fn();
    connection.on('toolsChanged', onTools);
    await until(() => server.count('subscriptions/listen') === 1);
    await call(connection, 'first');

    server.state.tools = [tool('second')];
    server.dropStreams();
    await until(() => onTools.mock.calls.length > 0);
    expect(server.count('subscriptions/listen')).toBe(2);
    expect(server.count('tools/list')).toBe(1);
    expect(connection.getConnectionState()).toBe('connected');
  });

  it('works on when the server refuses the stream', async () => {
    const server = await openNew([tool('first')]);
    server.state.intercept = ({ method }, res) => {
      if (method !== 'subscriptions/listen') return false;
      res.writeHead(500).end('no streams here');
      return true;
    };
    const connection = await connect(at(server.url));
    await until(() => server.count('subscriptions/listen') === 2);
    expect(await call(connection, 'first')).toMatchObject(text({}));
    expect(server.count('server/discover')).toBe(2);
  });

  it('opens no stream again after the connection is closed', async () => {
    const server = await openNew([tool('first')]);
    const connection = await connect(at(server.url));
    await until(() => server.count('subscriptions/listen') === 1);
    await connection.disconnect();
    const before = server.asked.length;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(server.asked).toHaveLength(before);
  });

  it('keeps the connection and other calls when one request fails', async () => {
    let finish: () => void = () => undefined;
    const waiting = new Promise<void>((resolve) => (finish = resolve));
    const server = await openNew([tool('first')]);
    const connection = await connect(at(server.url));
    let calls = 0;
    server.state.intercept = ({ method, id }, res) => {
      if (method !== 'tools/call') return false;
      if (++calls > 1) {
        res.writeHead(503).end('busy');
        return true;
      }
      const result = { ...text('late'), resultType: 'complete' };
      res.writeHead(200, { 'content-type': 'application/json' });
      void waiting.then(() => res.end(JSON.stringify({ jsonrpc: '2.0', id, result })));
      return true;
    };
    const first = call(connection, 'first');
    await until(() => calls === 1);
    await expect(call(connection, 'first')).rejects.toThrow('busy');
    finish();
    expect(await first).toMatchObject(text('late'));
    expect(connection.getConnectionState()).toBe('connected');
    expect(server.count('tools/call')).toBe(2);
  });

  it('asks for its health with the question for the revision', async () => {
    const server = await openNew([]);
    const connection = await connect(at(server.url));
    const before = server.count('server/discover');
    expect(await connection.isConnected()).toBe(true);
    expect(server.count('server/discover')).toBe(before + 1);
    expect(server.count('ping')).toBe(0);
    server.state.intercept = (_message, res) => {
      res.writeHead(503).end();
      return true;
    };
    expect(await connection.isConnected()).toBe(false);
  });

  it('refuses a question of the server, as no person can answer it yet', async () => {
    const server = await openNew([tool('first')], () =>
      inputRequired({
        inputRequests: {
          name: inputRequired.elicit({
            message: 'Who are you?',
            requestedSchema: { type: 'object', properties: { name: { type: 'string' } } },
          }),
        },
      }),
    );
    const connection = await connect(at(server.url));
    await expect(call(connection, 'first')).rejects.toThrow('client capabilities do not declare');
    expect(server.count('tools/call')).toBe(1);

    server.state.intercept = ({ method, id }, res) => {
      if (method !== 'tools/call') return false;
      const result = { resultType: 'input_required', requestState: 'state' };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      return true;
    };
    await expect(call(connection, 'first')).rejects.toThrow(
      'The server needs an answer from the person',
    );
    expect(server.count('tools/call')).toBe(2);
  });

  it('reads a list of several pages', async () => {
    const names = ['first', 'second', 'third'];
    const server = await openNew(names.map((name) => tool(name)));
    server.state.pageSize = 1;
    const connection = await connect(at(server.url));
    expect((await connection.fetchTools()).map(({ name }) => name)).toEqual(names);
    expect(server.count('tools/list')).toBe(3);
  });

  it('gives a call more time while the server reports progress', async () => {
    const server = await openNew([tool('slow')], async (_args, { mcpReq }) => {
      const progressToken = mcpReq._meta?.progressToken;
      for (let progress = 1; progress <= 5; progress++) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        if (progressToken == null) continue;
        await mcpReq.notify({
          method: 'notifications/progress',
          params: { progressToken, progress },
        });
      }
      return text('done');
    });
    const connection = await connect(at(server.url));
    const request = {
      method: 'tools/call' as const,
      params: { name: 'slow', arguments: {} },
    };
    const options = { timeout: 1000, ...RESET_ON_PROGRESS };
    expect(await connection.request(request, options)).toMatchObject(text('done'));
  });

  it('keeps sibling tools with an empty input schema and boolean output properties', async () => {
    const server = await openNew([]);
    const tools = [
      tool('first'),
      { name: 'empty', inputSchema: {} },
      {
        ...tool('output'),
        outputSchema: { type: 'object', properties: { data: true, hidden: false } },
      },
    ];
    server.state.intercept = ({ method, id }, res) => {
      if (method !== 'tools/list') return false;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: { resultType: 'complete', ttlMs: 0, cacheScope: 'private', tools },
        }),
      );
      return true;
    };
    const connection = await connect(at(server.url));
    expect(await connection.fetchToolsSnapshot()).toMatchObject({
      complete: true,
      tools: [
        { name: 'first' },
        { name: 'empty', inputSchema: { type: 'object' } },
        { name: 'output', outputSchema: { properties: { data: {}, hidden: { not: {} } } } },
      ],
    });
  });

  it('takes any JSON Schema and any structured answer', async () => {
    const odd: Tool = {
      name: 'odd',
      inputSchema: {
        type: 'object',
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $defs: { node: { anyOf: [{ $ref: '#/$defs/node' }, { type: 'null' }] } },
        properties: { a: true, b: { prefixItems: [{ type: 'string' }], items: false } },
        unevaluatedProperties: false,
      },
      outputSchema: { type: 'array', items: { type: 'number' } },
    };
    const server = await openNew([odd], () => ({ content: [], structuredContent: [1, 2] }));
    const connection = await connect(at(server.url));
    const [listed] = await connection.fetchTools();
    expect(listed.inputSchema).toEqual({
      ...odd.inputSchema,
      properties: { ...odd.inputSchema.properties, a: {} },
    });
    expect(normalizeJsonSchema(resolveJsonSchemaRefs(listed.inputSchema))).toMatchObject({
      type: 'object',
    });
    const answer = await call(connection, 'odd');
    expect(formatToolContent(answer, 'openai')[0]).toContain('[\n  1,\n  2\n]');
  });

  describe('arguments that go into headers too', () => {
    const marked = tool('marked', {
      city: { type: 'string', 'x-mcp-header': 'City' },
      place: {
        type: 'object',
        properties: { floor: { type: 'integer', 'x-mcp-header': 'Floor' } },
      },
    });
    const args = { city: 'Köln', place: { floor: 3 } };

    it('are sent as the tool asks for', async () => {
      const server = await openNew([marked]);
      const connection = await connect(at(server.url));
      await connection.fetchTools();
      expect(await call(connection, 'marked', args)).toMatchObject(text(args));
      const [{ headers }] = server.asked.filter(({ method }) => method === 'tools/call');
      expect(headers).toMatchObject({
        'mcp-param-city': '=?base64?S8O2bG4=?=',
        'mcp-param-floor': '3',
      });
    });

    it('keeps wide schemas within the catalog budget, with and without header marks', async () => {
      const properties = Object.fromEntries(
        Array.from({ length: 4_000 }, (_, i) => [`field${i}`, { type: 'string' }]),
      );
      const server = await openNew([
        tool('wide', properties),
        tool('wide_marked', { ...properties, ...marked.inputSchema.properties }),
      ]);
      const connection = await connect(at(server.url));

      expect((await connection.fetchTools()).map(({ name }) => name)).toEqual([
        'wide',
        'wide_marked',
      ]);
      expect(await call(connection, 'wide_marked', args)).toMatchObject(text(args));
      const [{ headers }] = server.asked.filter(({ method }) => method === 'tools/call');
      expect(headers['mcp-param-floor']).toBe('3');
    });

    it('are looked up when a server refuses the call for them', async () => {
      const ran = jest.fn(text);
      const server = await openNew([marked], ran);
      server.state.intercept = (message, res, { headers }) =>
        message.method === 'tools/call' &&
        headers['mcp-param-city'] == null &&
        refuseHeaders(message, res);
      const connection = await connect(at(server.url));
      expect(await call(connection, 'marked', args)).toMatchObject(text(args));
      expect(ran).toHaveBeenCalledTimes(1);
      expect(server.count('tools/call')).toBe(2);
      expect(server.count('tools/list')).toBe(1);
    });

    it('do not make a refused call go out twice when the list says nothing new', async () => {
      const server = await openNew([tool('first')]);
      const connection = await connect(at(server.url));
      server.state.intercept = (message, res) =>
        message.method === 'tools/call' && refuseHeaders(message, res);
      await expect(call(connection, 'first')).rejects.toMatchObject({ code: -32020 });
      expect(server.count('tools/call')).toBe(1);
    });

    it('leave out a tool that marks them wrongly', async () => {
      const wrong = tool('wrong', { a: { type: 'number', 'x-mcp-header': 'A' } });
      const server = await openNew([wrong, marked]);
      const connection = await connect(at(server.url));
      expect((await connection.fetchTools()).map(({ name }) => name)).toEqual(['marked']);
    });
  });

  it('never takes a header from the settings for one of the protocol', async () => {
    const server = await openNew([tool('first')]);
    const headers = { 'MCP-Protocol-Version': '2025-06-18', 'Mcp-Name': 'other', 'X-Team': 'a' };
    const connection = await connect({ type: 'streamable-http', url: server.url, headers });
    connection.setRequestHeaders({ ...headers, 'X-Team': 'b' });
    expect(await call(connection, 'first')).toMatchObject(text({}));
    const [sent] = server.asked.filter(({ method }) => method === 'tools/call');
    expect(sent.headers).toMatchObject({
      'mcp-protocol-version': '2026-07-28',
      'mcp-name': 'first',
      'x-team': 'b',
    });
  });
});

describe('an older server that does not understand the question', () => {
  const greet = (message: Message | undefined, res: ServerResponse) => {
    if (!message || message.id == null) return void res.writeHead(message ? 202 : 405).end();
    const result =
      message.method === 'initialize'
        ? {
            capabilities: {},
            protocolVersion: '2025-06-18',
            serverInfo: { name: 'old', version: '1.0.0' },
          }
        : {};
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  };

  it.each<[string, (res: ServerResponse) => unknown]>([
    ['fails', (res) => res.writeHead(500).end('Internal Server Error')],
    ['says nothing', () => undefined],
    [
      'answers with a page',
      (res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<p>'),
    ],
    ['refuses in its own words', (res) => res.writeHead(400).end('Bad Request')],
  ])('is greeted the old way when it %s', async (_name, answer) => {
    const asked: string[] = [];
    const url = await listen(async (req, res) => {
      const message = await readBody(req);
      asked.push(message?.method ?? String(req.method));
      if (message?.method === 'server/discover') return void answer(res);
      greet(message, res);
    });
    const connection = await connect({ type: 'streamable-http', url, initTimeout: 2000 });
    expect(await connection.isConnected()).toBe(true);
    expect(asked.filter((method) => method === 'server/discover')).toHaveLength(1);
    expect(asked.filter((method) => method === 'initialize')).toHaveLength(1);
  });

  it('falls back when the header timeout expires before the revision probe', async () => {
    const url = await listen(async (req, res) => {
      const message = await readBody(req);
      if (message?.method !== 'server/discover') greet(message, res);
    });
    const connection = await connect({ ...at(url), timeout: 500, initTimeout: 4000 });
    expect(await connection.isConnected()).toBe(true);
  });

  it('is not greeted when nobody answers at its address', async () => {
    const url = await listen(() => undefined);
    await closing.splice(0)[0]();
    await expect(connect(at(url))).rejects.toThrow('fetch failed');
  });

  /** Ends at any first message but a greeting, like servers built with the Rust SDK. */
  const PROGRAM = `
    let greeted = false;
    require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
      const { id, method } = JSON.parse(line);
      if (!greeted && method !== 'initialize') process.exit(1);
      greeted = true;
      if (id === undefined) return;
      const result = method === 'initialize'
        ? { capabilities: {}, protocolVersion: '2025-06-18', serverInfo: { name: 'old', version: '1' } }
        : {};
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });`;
  const program: MCPOptions = { type: 'stdio', command: process.execPath, args: ['-e', PROGRAM] };

  /** Stands for the programs that run in the agent host: the question goes to the real one. */
  function wrap(inner: Transport): Transport & { stderr: null; pid: null } {
    const outer: Transport & { stderr: null; pid: null } = {
      stderr: null,
      pid: null,
      start: () => inner.start(),
      close: () => inner.close(),
      send: (message) => inner.send(message),
    };
    inner.onmessage = (message) => outer.onmessage?.(message);
    inner.onclose = () => outer.onclose?.();
    inner.onerror = (error) => outer.onerror?.(error);
    return outer;
  }

  it('is started again when it is a program that ends, and asked no second time', async () => {
    let started = 0;
    const connection = await connect(program, (parameters) => {
      started++;
      return wrap(new StdioClientTransport(parameters));
    });
    expect(await connection.isConnected()).toBe(true);
    expect(started).toBe(2);
    await connection.connect();
    expect(started).toBe(3);
  });

  it('is asked in a program of its own in this process', async () => {
    const connection = await connect(program);
    expect(await connection.isConnected()).toBe(true);
  });
});
