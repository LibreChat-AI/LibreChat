import { z } from 'zod';
import * as http from 'http';
import { tool as createTool } from '@langchain/core/tools';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import type { IncomingMessage, ServerResponse } from 'http';
import type { ToolExecuteResult } from '@librechat/agents';
import type { AddressInfo } from 'net';
import type { MCPOptions } from '~/mcp/types';
import { isMCPServerRefusal, isMCPTransportAuthenticationError } from '~/mcp/errors';
import { createToolExecuteHandler } from '~/agents/handlers';
import { allowSkillUse } from '~/skills/learning.helper';
import { buildAppProxyErrorResponse } from '~/mcp/apps';
import { MCPConnection } from '~/mcp/connection';
import { mcpConfig } from '~/mcp/mcpConfig';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

interface Message {
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}
type Reply = (message: Message, res: ServerResponse, req: IncomingMessage) => void;

const send = (res: ServerResponse, body: object) =>
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
const result =
  (value: object): Reply =>
  ({ id }, res) =>
    send(res, { jsonrpc: '2.0', id, result: value });
const refusal =
  (code: number, message: string): Reply =>
  ({ id }, res) =>
    send(res, { jsonrpc: '2.0', id, error: { code, message } });
const status =
  (code: number, body: string, headers = {}): Reply =>
  (_message, res) =>
    void res.writeHead(code, headers).end(body);
const initialize = (capabilities: object): Reply =>
  result({
    capabilities,
    protocolVersion: '2025-06-18',
    serverInfo: { name: 'old', version: '1.0.0' },
    instructions: 'Read this first',
  });

const tool = (name: string, extra = {}) => ({ name, inputSchema: { type: 'object' }, ...extra });
const closing: Array<() => Promise<unknown>> = [];

/** A server that answers each method as the test says, and notes what it was asked. */
async function openServer(replies: Record<string, Reply>) {
  const asked: Message[] = [];
  const all: Record<string, Reply> = {
    ping: result({}),
    initialize: initialize({ tools: {} }),
    'tools/list': result({ tools: [tool('echo')] }),
    ...replies,
  };
  const listener = http.createServer(async (req, res) => {
    if (req.method !== 'POST') return void res.writeHead(405).end();
    let text = '';
    for await (const chunk of req) text += chunk;
    const message: Message = JSON.parse(text);
    asked.push(message);
    const reply = all[message.method] ?? status(202, '');
    reply(message, res, req);
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  closing.push(async () => {
    listener.closeAllConnections();
    await new Promise((resolve) => listener.close(resolve));
  });
  const { port } = listener.address() as AddressInfo;
  const options: MCPOptions = { type: 'streamable-http', url: `http://127.0.0.1:${port}/mcp` };
  return { options, count: (method: string) => asked.filter((m) => m.method === method).length };
}

let opened = 0;

function open(serverConfig: MCPOptions): MCPConnection {
  const connection = new MCPConnection({ serverName: `old-${++opened}`, serverConfig });
  connection.on('error', () => undefined);
  closing.unshift(() => connection.dispose());
  return connection;
}

const call = (connection: MCPConnection, signal?: AbortSignal) =>
  connection.request(
    { method: 'tools/call', params: { name: 'echo', arguments: {} } },
    { signal, timeout: 5000 },
  );

beforeEach(() => {
  jest.replaceProperty(mcpConfig, 'CONNECTION_CHECK_TTL', 0);
});

afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  jest.restoreAllMocks();
});

describe('servers of the revisions before 2026-07-28', () => {
  it('stays connected to a server that does not know ping', async () => {
    const { options, count } = await openServer({ ping: refusal(-32601, 'Unknown') });
    const connection = open(options);

    await connection.connect();

    expect(await connection.isConnected()).toBe(true);
    expect(count('tools/list')).toBe(2);
  });

  it('gives a refused call its number, in the error and in its text', async () => {
    const { options } = await openServer({ 'tools/call': refusal(-32602, 'Bad arguments') });
    const connection = open(options);
    await connection.connect();

    const error = await call(connection).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({ code: -32602, message: 'MCP error -32602: Bad arguments' });
  });

  it('gives a call that took too long its number', async () => {
    const { options } = await openServer({ 'tools/call': () => undefined });
    const connection = open(options);
    await connection.connect();

    await expect(
      connection.request(
        { method: 'tools/call', params: { name: 'echo', arguments: {} } },
        { timeout: 50 },
      ),
    ).rejects.toMatchObject({ code: -32001, message: 'MCP error -32001: Request timed out' });
  });

  it('gives a call whose connection was closed its number', async () => {
    let arrived!: () => void;
    const pending = new Promise<void>((resolve) => (arrived = resolve));
    const { options } = await openServer({ 'tools/call': () => arrived() });
    const connection = open(options);
    await connection.connect();
    const failure = call(connection).catch((reason: unknown) => reason);

    await pending;
    await connection.disconnect();

    expect(await failure).toMatchObject({ code: -32000 });
  });

  it('stops at a 429 that says so in its status only', async () => {
    const { options, count } = await openServer({ initialize: status(429, 'Slow down') });
    const connection = open(options);

    await expect(connection.connect()).rejects.toThrow('Slow down');
    await connection.connectClient();

    expect(count('initialize')).toBe(1);
  });

  it.each([
    ['5', ' The server requested a wait of 5 seconds.'],
    ['0', ' The server requested a wait of 0 seconds.'],
    [
      'Wed, 21 Oct 2037 07:28:00 GMT',
      ' The server requested a wait until Wed, 21 Oct 2037 07:28:00 GMT.',
    ],
    ['401 invalid', ''],
    [undefined, ''],
  ])('reports Retry-After %s to the agent without replaying the call', async (value, wait) => {
    let limited = true;
    const { options } = await openServer({
      'tools/call': (message, res, req) => {
        if (limited) {
          limited = false;
          if (value) res.setHeader('Retry-After', value);
          return status(429, 'Busy')(message, res, req);
        }
        result({ content: [{ type: 'text', text: 'Ready' }] })(message, res, req);
      },
    });
    const connection = open(options);
    await connection.connect();
    const probe = createTool(() => call(connection), {
      name: 'echo',
      schema: z.object({}),
      description: 'Echo',
    });
    const handler = createToolExecuteHandler({
      checkSkillUse: allowSkillUse,
      loadTools: async () => ({ loadedTools: [probe] }),
    });
    const [failure] = await new Promise<ToolExecuteResult[]>((resolve, reject) =>
      handler.handle('on_tool_execute', {
        toolCalls: [{ id: 'first', name: 'echo', args: {} }],
        resolve,
        reject,
      }),
    );
    expect(failure).toMatchObject({
      status: 'error',
      errorKind: 'environment',
      errorMessage: `MCP server rate limit reached (HTTP 429).${wait}`,
    });
    await expect(call(connection)).resolves.toMatchObject({ content: [{ text: 'Ready' }] });
  });

  it('preserves rate limits when an app reads a resource', async () => {
    const { options } = await openServer({
      initialize: initialize({ resources: {} }),
      'resources/read': status(429, 'Busy', { 'Retry-After': '45' }),
    });
    const connection = new MCPConnection({
      serverName: 'reader',
      serverConfig: options,
      capabilityProfile: 'apps',
    });
    closing.unshift(() => connection.dispose());
    await connection.connect();
    const response = await connection
      .request({ method: 'resources/read', params: { uri: 'ui://app' } })
      .catch((error) => buildAppProxyErrorResponse(error, 'Failed to read resource'));
    expect(response).toMatchObject({
      status: 429,
      body: { message: expect.stringContaining('45 seconds') },
    });
  });

  it('opens a new session when the server lost the old one', async () => {
    let lost = false;
    const { options, count } = await openServer({
      initialize: (message, res, req) => {
        res.setHeader('mcp-session-id', 'session');
        initialize({ tools: {} })(message, res, req);
      },
      'tools/call': (message, res, req) => {
        lost = !lost;
        (lost ? status(404, 'Gone') : result({ content: [] }))(message, res, req);
      },
    });
    const connection = open(options);
    await connection.connect();
    const reconnected = new Promise<void>((resolve) =>
      connection.on('connectionChange', (state) => state === 'connected' && resolve()),
    );

    await expect(call(connection)).rejects.toThrow('Gone');
    await reconnected;

    expect(count('initialize')).toBe(2);
    await expect(call(connection)).resolves.toMatchObject({ content: [] });
  }, 15000);

  it.each([
    ['without a reason', {}],
    ['for more scope', { 'www-authenticate': 'Bearer error="insufficient_scope", scope="all"' }],
  ])('knows a 403 %s as a refusal of the server', async (_reason, headers) => {
    const { options } = await openServer({ initialize: status(403, 'No', headers) });
    const connection = open(options);
    const asked = new Promise<unknown>((resolve) =>
      connection.on('oauthRequired', ({ error }) => {
        resolve(error);
        connection.emit('oauthFailed', new Error('Not signed in'));
      }),
    );

    const error = await connection.connect().catch((reason: unknown) => reason);

    expect(error).toBe(await asked);
    expect(isMCPServerRefusal(error)).toBe(true);
    expect(isMCPTransportAuthenticationError(error)).toBe(true);
  });

  it('reads no more pages of a tool list than the limit allows', async () => {
    jest.replaceProperty(mcpConfig, 'TOOLS_LIST_MAX_PAGES', 2);
    let page = 0;
    const { options, count } = await openServer({
      'tools/list': (message, res, req) =>
        result({ tools: [tool(`t${++page}`)], nextCursor: String(page) })(message, res, req),
    });
    const connection = open(options);
    await connection.connect();

    const tools = await connection.fetchTools();

    expect(tools.map(({ name }) => name)).toEqual(['t1', 't2']);
    expect(count('tools/list')).toBe(2);
  });

  it('asks a server for its tools, resources and prompts even if it names none of them', async () => {
    const { options } = await openServer({
      initialize: initialize({}),
      'prompts/list': result({ prompts: [{ name: 'p' }] }),
      'resources/list': result({ resources: [{ name: 'r', uri: 'r://1' }] }),
    });
    const connection = open(options);
    await connection.connect();

    expect(await connection.fetchTools()).toHaveLength(1);
    expect(await connection.fetchPrompts()).toHaveLength(1);
    expect(await connection.fetchResources()).toHaveLength(1);
  });

  it('passes on an answer that does not match the output schema of its tool', async () => {
    const outputSchema = {
      type: 'object',
      properties: { sum: { type: 'number' } },
      required: ['sum'],
    };
    const answer = { content: [], structuredContent: { sum: 'three' } };
    const { options } = await openServer({
      'tools/list': result({ tools: [tool('echo', { outputSchema })] }),
      'tools/call': result(answer),
    });
    const connection = open(options);
    await connection.connect();
    await connection.fetchTools();

    await expect(call(connection)).resolves.toEqual(answer);
  });

  it('tells the server about a cancelled call, and keeps the reason in the error', async () => {
    let arrived!: () => void;
    const pending = new Promise<void>((resolve) => (arrived = resolve));
    let cancelled!: (params: unknown) => void;
    const notice = new Promise<unknown>((resolve) => (cancelled = resolve));
    const { options } = await openServer({
      'tools/call': () => arrived(),
      'notifications/cancelled': (message, res) => {
        cancelled(message.params);
        res.writeHead(202).end();
      },
    });
    const connection = open(options);
    await connection.connect();
    const controller = new AbortController();
    const failure = call(connection, controller.signal).catch((reason: unknown) => reason);

    await pending;
    controller.abort();

    expect(await failure).toMatchObject({
      code: -32001,
      message: expect.stringContaining('AbortError'),
    });
    expect(await notice).toMatchObject({ reason: expect.stringContaining('AbortError') });
  });

  it('sends nothing for a call that was cancelled before', async () => {
    const { options, count } = await openServer({ 'tools/call': result({ content: [] }) });
    const connection = open(options);
    await connection.connect();
    const reason = new Error('stopped');

    await expect(call(connection, AbortSignal.abort(reason))).rejects.toBe(reason);

    expect(count('tools/call')).toBe(0);
  });

  it('remembers what the server said of itself after the connection is closed', async () => {
    const { options } = await openServer({});
    const connection = open(options);
    await connection.connect();

    await connection.disconnect();

    expect(connection.getServerCapabilities()).toEqual({ tools: {} });
    expect(connection.getInstructions()).toBe('Read this first');
  });

  it.each([200, 202])('does not wait for the end of a %i that carries no answer', async (code) => {
    const { options } = await openServer({
      'notifications/initialized': (_message, res) => {
        res.writeHead(code, { 'content-type': 'text/event-stream' });
        res.write(': open\n\n');
      },
    });
    const connection = open({ ...options, initTimeout: 3000 });

    await connection.connect();

    expect(await connection.fetchTools()).toHaveLength(1);
  });

  it('keeps a program that also writes other lines to its output', async () => {
    const program = `
      require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method } = JSON.parse(line);
        if (id == null) return;
        const result = {
          initialize: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'old', version: '1' } },
          'tools/list': { tools: [{ name: String(process.pid), inputSchema: { type: 'object' } }] },
        }[method] ?? {};
        console.log('Handling ' + method);
        console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
      });`;
    const connection = open({ type: 'stdio', command: process.execPath, args: ['-e', program] });
    const states: string[] = [];
    await connection.connect();
    connection.on('connectionChange', (state) => states.push(state));

    const [first] = await connection.fetchTools();
    const [second] = await connection.fetchTools();

    expect(second.name).toBe(first.name);
    expect(states).toEqual([]);
  });
});
