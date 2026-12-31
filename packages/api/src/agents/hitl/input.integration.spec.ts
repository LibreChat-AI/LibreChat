import { z } from 'zod';
import { Keyv } from 'keyv';
import * as http from 'http';
import { randomUUID } from 'crypto';
import { MemorySaver } from '@langchain/langgraph';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import { Server as OldServer } from '@modelcontextprotocol/sdk/server/index.js';
import { Server, createMcpHandler, inputRequired } from '@modelcontextprotocol/server';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  Run,
  Providers,
  executeHooks,
  FakeChatModel,
  isToolInputInterrupt,
} from '@librechat/agents';
import {
  McpError,
  ErrorCode,
  ElicitResultSchema,
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult } from '@modelcontextprotocol/client';
import type { ServerContext } from '@modelcontextprotocol/server';
import type { Agents } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'net';
import type { ConnectionsRepository } from '~/mcp/ConnectionsRepository';
import type { MCPQuestionAccess } from '~/mcp/questions';
import type { MCPRequestContext } from '~/mcp/request';
import type { ParsedServerConfig } from '~/mcp/types';
import type { ToolInputResumeValue } from './input';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import type { ToolApprovalHook } from './hooks';
import { createMCPRequestContext, cleanupMCPRequestContext } from '~/mcp/request';
import { buildHITLRunWiring, buildToolApprovalExecutionConfig } from './runtime';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { askingToolHandler, resolveToolInputResume } from './input';
import { createToolExecuteHandler } from '../handlers';
import { createMCPStructuredTool } from '~/mcp/tools';
import { FlowStateManager } from '~/flow/manager';
import { MCPConnection } from '~/mcp/connection';
import { MCPManager } from '~/mcp/MCPManager';
import { endRefusedCalls } from './kept';

jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ??= 'a'.repeat(64);
  process.env.CREDS_IV ??= 'b'.repeat(32);
  return jest.requireActual('@librechat/data-schemas');
});

const serverName = 'calendar';
const user = { id: 'person', role: 'USER' } as unknown as IUser;
const store = new Keyv();
const flowManager = new FlowStateManager<MCPOAuthTokens | null>(store, { ttl: 600_000, ci: true });
const keptCalls = new FlowStateManager<string>(store, { ttl: 600_000, ci: true });
const text = (value: string): CallToolResult => ({ content: [{ type: 'text', text: value }] });

interface Received {
  tool: string;
  args?: Record<string, unknown>;
  answers?: Record<string, unknown>;
  state?: string;
  mayAsk?: boolean;
  /** The names of all parameters of a call to an older server. */
  more?: string[];
}

/** Serves one request the way a server of revision 2025-11-25 does. */
async function serveOld(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }
  const server = new OldServer(
    { name: serverName, version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: ['book', 'look'].map((name) => ({ name, inputSchema: { type: 'object' as const } })),
  }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    received.push({ tool: params.name, args: params.arguments, more: Object.keys(params).sort() });
    return params.name === 'book' ? bookOld() : { content: [{ type: 'text', text: 'free' }] };
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => void server.close());
  await server.connect(transport);
  await transport.handleRequest(req, res);
}

/** The sessions of the older server that can ask in the middle of a call. */
const sessions = new Map<string, StreamableHTTPServerTransport>();
let cancelled: number;
/** Why the last call was cancelled, as its server was told. */
let reason: string;

/** Serves one request the way a server of revision 2025-11-25 does that has sessions. */
async function serveSession(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let body = '';
  for await (const chunk of req) body += chunk;
  const message = body ? JSON.parse(body) : undefined;
  const known = sessions.get(String(req.headers['mcp-session-id']));
  if (known) return known.handleRequest(req, res, message);
  if (message?.method !== 'initialize') {
    res.writeHead(message ? 400 : 404).end();
    return;
  }
  const server = new OldServer(
    { name: serverName, version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: ['book', 'look'].map((name) => ({ name, inputSchema: { type: 'object' as const } })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    received.push({ tool: params.name, args: params.arguments });
    if (params.name !== 'book') return { content: [{ type: 'text', text: 'free' }] };
    extra.signal.addEventListener('abort', () => {
      cancelled += 1;
      reason = String(extra.signal.reason);
    });
    const reply = await extra.sendRequest(
      { method: 'elicitation/create', params: question },
      ElicitResultSchema,
      { signal: extra.signal },
    );
    return { content: [{ type: 'text', text: `booked ${JSON.stringify(reply)}` }] };
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: randomUUID,
    onsessioninitialized: (id) => void sessions.set(id, transport),
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, message);
}

let web: http.Server;
/** Whether the older server has sessions. */
let hasSessions: boolean;
/** What the older server with sessions asks. */
let question: { message: string; requestedSchema: { type: 'object'; properties: object } };
/** Whether the server speaks only the older revision. */
let old: boolean;
/** What `book` does on such a server. */
let bookOld: () => { content: { type: 'text'; text: string }[] };
let manager: MCPManager;
let serverConfig: ParsedServerConfig;
let context: MCPRequestContext;
let received: Received[];
/** What the tool `book` does; every other tool of the server just answers. */
let book: (call: Received) => CallToolResult | ReturnType<typeof inputRequired>;

const ask = (state?: string) =>
  inputRequired({
    inputRequests: {
      day: inputRequired.elicit({
        message: 'Which day?',
        requestedSchema: {
          type: 'object',
          properties: { day: { type: 'string', title: 'Day', enum: ['Monday', 'Friday'] } },
          required: ['day'],
        },
      }),
    },
    requestState: state,
  });

beforeAll(async () => {
  const handler = createMcpHandler(
    () => {
      const server = new Server(
        { name: serverName, version: '1.0.0' },
        { capabilities: { tools: {} } },
      );
      server.setRequestHandler('tools/list', () => ({
        tools: ['book', 'look'].map((name) => ({ name, inputSchema: { type: 'object' } })),
      }));
      server.setRequestHandler('tools/call', ({ params }, { mcpReq }: ServerContext) => {
        const call: Received = {
          tool: params.name,
          args: params.arguments,
          answers: mcpReq.inputResponses,
          state: mcpReq.requestState<string>(),
          mayAsk: JSON.stringify(mcpReq.envelope).includes('"elicitation":{"form":{},"url":{}}'),
        };
        received.push(call);
        return params.name === 'book' ? book(call) : text('free');
      });
      return server;
    },
    { legacy: 'reject' },
  );
  const serveNew = toNodeHandler(handler);
  const serve = (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (hasSessions) return serveSession(req, res);
    return old ? serveOld(req, res) : serveNew(req, res);
  };
  web = http.createServer((req, res) => void serve(req, res));
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  web.closeAllConnections();
  await new Promise((resolve) => web.close(resolve));
});

beforeEach(() => {
  received = [];
  old = false;
  cancelled = 0;
  reason = '';
  hasSessions = false;
  const host = `127.0.0.1:${(web.address() as AddressInfo).port}`;
  serverConfig = {
    type: 'streamable-http',
    url: `http://${host}/mcp`,
    protocol: 'auto',
    source: 'yaml',
    requiresOAuth: false,
  };
  context = createMCPRequestContext();
  manager = new MCPManager();
  manager.appConnections = {
    has: jest.fn(async () => false),
    getConnectionCount: jest.fn(() => 0),
  } as unknown as ConnectionsRepository;
  jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
    isAppServerConfig: async () => false,
    isHiddenFromPrincipal: async () => false,
    getServerConfig: async () => serverConfig,
    resolveAllowlists: async () => ({
      allowedDomains: null,
      allowedAddresses: [host],
      useSSRFProtection: false,
    }),
  } as unknown as MCPServersRegistry);
});

afterEach(async () => {
  await cleanupMCPRequestContext(context);
  await manager.disconnectUserConnections(user.id);
  MCPConnection.clearCooldown(serverName);
  jest.restoreAllMocks();
});

const pii = {
  starterPatterns: [],
  customPatterns: [{ id: 'code', label: 'code', regex: 'PROTECTED-[A-Z]+' }],
};
const filters = { toolArguments: { pii }, toolOutputs: { pii } };

const schema = z.looseObject({});
const nameOf = (tool: string) => `${tool}_mcp_${serverName}`;

/** Does what `MCP.js` does with a call: hands `question` on and leaves its errors as they are. */
const createTool = (toolName: string) =>
  Object.assign(
    createMCPStructuredTool(
      (toolArguments, config) => {
        const { question } = (config as { toolCall?: { question?: MCPQuestionAccess } }).toolCall!;
        return manager.callTool({
          user,
          toolName,
          question,
          keptCalls,
          serverName,
          flowManager,
          serverConfig,
          provider: 'openai',
          toolArguments: toolArguments as Record<string, unknown>,
          options: { signal: config?.signal },
          requestScopedConnections: context,
          findPluginAuthsByKeys: async () => [],
        });
      },
      {
        name: nameOf(toolName),
        description: '',
        schema,
        responseFormat: 'content_and_artifact',
      },
    ),
    { mcp: true as const, schema },
  );

async function build(
  saver: MemorySaver,
  tools: readonly string[] = [],
  {
    waits = true,
    maxToolInputRounds = 5,
    approval = false,
    isFiltered = false,
    isElsewhere = false,
    hook,
  }: {
    waits?: boolean;
    maxToolInputRounds?: number;
    approval?: boolean;
    isFiltered?: boolean;
    /** The run goes on in a process that does not keep the calls of the others. */
    isElsewhere?: boolean;
    hook?: ToolApprovalHook;
  } = {},
) {
  const wiring =
    approval || hook
      ? buildHITLRunWiring(
          { enabled: true, mode: 'bypass', ...(approval && { ask: ['*'] }) },
          {},
          [],
          hook ? [{ hook }] : [],
        )
      : undefined;
  let create = createToolExecuteHandler;
  let endRefused = endRefusedCalls;
  if (isElsewhere) {
    jest.isolateModules(() => {
      ({ endRefusedCalls: endRefused } = jest.requireActual<typeof import('./kept')>('./kept'));
      ({ createToolExecuteHandler: create } =
        jest.requireActual<typeof import('../handlers')>('../handlers'));
    });
  }
  const handler = create({
    keptCalls,
    loadTools: async () => ({
      loadedTools: [createTool('book'), createTool('look')],
      ...(isFiltered && { configurable: { req: { user, config: { filters } } } }),
    }),
  });
  if (waits) endRefused(wiring?.hooks, handler);
  const llmConfig = {
    provider: Providers.OPENAI,
    model: 'gpt-4o-mini',
    apiKey: 'test-placeholder',
    streaming: true,
    streamUsage: false,
  };
  const run = await Run.create({
    runId: 'run',
    graphConfig: {
      type: 'standard',
      llmConfig,
      agents: [
        {
          agentId: 'agent',
          provider: Providers.OPENAI,
          endpoint: Providers.OPENAI,
          clientOptions: llmConfig,
          instructions: '',
          tools: [],
          toolDefinitions: ['book', 'look'].map((tool) => ({
            name: nameOf(tool),
            description: '',
            parameters: { type: 'object' as const, properties: {} },
          })),
        },
      ],
      compileOptions: { checkpointer: saver },
    },
    returnContent: true,
    customHandlers: { on_tool_execute: waits ? askingToolHandler(handler) : handler },
    tokenCounter: (value) => String(value ?? '').length,
    indexTokenCountMap: {},
    ...(waits && { humanInTheLoop: { enabled: true, maxToolInputRounds } }),
    ...(wiring && { hooks: wiring.hooks }),
  });
  if (!run.Graph) throw new Error('The test run did not initialize its graph.');
  run.Graph.overrideModel = new FakeChatModel({
    responses: ['Done.'],
    ...(tools.length > 0 && {
      toolCalls: tools.map((tool) => ({
        id: `call-${tool}`,
        name: nameOf(tool),
        args: { title: 'Lunch' },
        type: 'tool_call' as const,
      })),
    }),
  });
  return run;
}

type TestRun = Awaited<ReturnType<typeof build>>;

const config = {
  configurable: {
    thread_id: 'chat',
    user_id: user.id,
    ...buildToolApprovalExecutionConfig('response', 1),
  },
  streamMode: 'values' as const,
  version: 'v2' as const,
};

const start = (run: TestRun) => run.processStream({ messages: [new HumanMessage('Book')] }, config);

function getQuestion(run: TestRun): Agents.ToolInputInterruptPayload {
  const payload = run.getInterrupt()?.payload;
  if (!isToolInputInterrupt(payload)) throw new Error('Expected a question');
  return payload as unknown as Agents.ToolInputInterruptPayload;
}

function answer(
  payload: Agents.ToolInputInterruptPayload,
  reply: Record<string, unknown>,
  key = 'day',
): ToolInputResumeValue {
  const read = resolveToolInputResume(payload, { 'call-book': { replies: { [key]: reply } } });
  if (!('resumeValue' in read)) throw new Error(read.error);
  return read.resumeValue;
}

const getOutputs = (run: TestRun) =>
  Object.fromEntries(
    (run.getRunMessages() ?? [])
      .filter((message) => message.getType() === 'tool')
      .map((message) => [message.name, String(message.content)]),
  );

const accept = { action: 'accept', content: { day: 'Friday' } };

const denies: ToolApprovalHook = () => ({ decision: 'deny', reason: 'not any more' });
const asks: ToolApprovalHook = () => ({ decision: 'ask' });
const changes: ToolApprovalHook = () => ({ updatedInput: { title: 'Dinner' } });
const fails: ToolApprovalHook = () => {
  throw new Error('broken');
};

describe('a question of an MCP server during a tool call', () => {
  it('waits, and sends the same call again with the answer and the state', async () => {
    book = ({ answers }) => (answers ? text('booked') : ask('opaque ✓ state'));
    const saver = new MemorySaver();
    const first = await build(saver, ['book', 'look']);
    await start(first);

    const payload = getQuestion(first);
    expect(payload.requests).toEqual([
      expect.objectContaining({
        round: 1,
        tool_call_id: 'call-book',
        request: {
          server: serverName,
          questions: [
            {
              key: 'day',
              kind: 'form',
              message: 'Which day?',
              fields: [expect.objectContaining({ kind: 'select', name: 'day', label: 'Day' })],
            },
          ],
        },
      }),
    ]);
    expect(JSON.stringify(first.getInterrupt())).not.toContain('opaque');

    const second = await build(saver);
    await second.resume(answer(payload, accept), config);

    expect(received.map(({ tool }) => tool).sort()).toEqual(['book', 'book', 'look']);
    const [asked, answered] = received.filter(({ tool }) => tool === 'book');
    expect(asked).toEqual({ tool: 'book', args: { title: 'Lunch' }, mayAsk: true });
    expect(answered).toEqual({
      tool: 'book',
      mayAsk: true,
      args: { title: 'Lunch' },
      answers: { day: accept },
      state: 'opaque ✓ state',
    });
    expect(second.getInterrupt()).toBeUndefined();
    expect(getOutputs(second)[nameOf('book')]).toContain('booked');
  });

  it('sends no state where the server gave none, and tells it of a refusal', async () => {
    book = ({ answers }) => (answers ? text('not booked') : ask());
    const saver = new MemorySaver();
    const first = await build(saver, ['book']);
    await start(first);
    const second = await build(saver);
    await second.resume(answer(getQuestion(first), { action: 'decline' }), config);
    expect(received[1]).toEqual({
      tool: 'book',
      mayAsk: true,
      args: { title: 'Lunch' },
      answers: { day: { action: 'decline' } },
    });
  });

  it('asks for an approval once, not again when the answer is there', async () => {
    book = ({ answers }) => (answers ? text('booked') : ask());
    const saver = new MemorySaver();
    const first = await build(saver, ['book'], { approval: true });
    await start(first);
    expect(first.getInterrupt()?.payload).toMatchObject({ type: 'tool_approval' });
    expect(received).toEqual([]);

    const second = await build(saver, [], { approval: true });
    await second.resume({ 'call-book': { type: 'approve' } }, config);
    const payload = getQuestion(second);
    expect(received).toHaveLength(1);

    const third = await build(saver, [], { approval: true });
    await third.resume(answer(payload, accept), config);
    expect(third.getInterrupt()).toBeUndefined();
    expect(received).toHaveLength(2);
    expect(getOutputs(third)[nameOf('book')]).toContain('booked');
  });

  it.each<[string, boolean, ToolApprovalHook, number]>([
    ['denies the call', false, denies, 1],
    ['wants an approval', false, asks, 1],
    ['fails', false, fails, 1],
    ['changes the arguments', false, changes, 1],
    ['denies the call', true, denies, 1],
    ['changes the arguments', true, changes, 1],
    ['wants an approval', true, asks, 2],
    ['fails', true, fails, 2],
  ])(
    'judges the call again after the answer, when a rule %s (approved before: %s)',
    async (_what, approval, hook, sent) => {
      book = ({ answers }) => (answers ? text('booked') : ask());
      const saver = new MemorySaver();
      const first = await build(saver, ['book'], { approval });
      await start(first);
      let asking = first;
      if (approval) {
        asking = await build(saver, [], { approval });
        await asking.resume({ 'call-book': { type: 'approve' } }, config);
      }
      const payload = getQuestion(asking);
      expect(received).toHaveLength(1);

      const last = await build(saver, [], { approval, hook });
      await last.resume(answer(payload, accept), config);
      expect(received).toHaveLength(sent);
      expect(last.getInterrupt()).toBeUndefined();
      const output = getOutputs(last)[nameOf('book')];
      if (sent === 2) expect(output).toContain('booked');
      else expect(output).not.toContain('booked');
    },
  );

  it('takes no answer for an approval, and no approval for an answer', async () => {
    book = ({ answers }) => (answers ? text('booked') : ask());
    const saver = new MemorySaver();
    const first = await build(saver, ['book'], { approval: true });
    await start(first);
    const answers = { 'call-book': accept };
    const second = await build(saver, [], { approval: true });
    await second.resume({ type: 'tool_input', id: 'other', answers }, config);
    expect(received).toEqual([]);

    const other = new MemorySaver();
    await start(await build(other, ['book']));
    expect(received).toHaveLength(1);
    const third = await build(other);
    await third.resume({ 'call-book': { type: 'approve' } }, config);
    expect(received).toHaveLength(1);
    expect(getQuestion(third).requests).toHaveLength(1);
  });

  it('fails a call that asks too often, and says so to the model', async () => {
    book = () => ask();
    const saver = new MemorySaver();
    const first = await build(saver, ['book'], { maxToolInputRounds: 1 });
    await start(first);
    const second = await build(saver, [], { maxToolInputRounds: 1 });
    await second.resume(answer(getQuestion(first), accept), config);
    expect(second.getInterrupt()).toBeUndefined();
    expect(received).toHaveLength(2);
    expect(getOutputs(second)[nameOf('book')]).toContain('did not');
  });

  it('ends at once where nobody can answer', async () => {
    book = () => ask();
    const run = await build(new MemorySaver(), ['book'], { waits: false });
    await start(run);
    expect(run.getInterrupt()).toBeUndefined();
    expect(received).toEqual([{ tool: 'book', args: { title: 'Lunch' }, mayAsk: false }]);
    expect(getOutputs(run)[nameOf('book')]).toContain('nobody can answer in this run');
  });

  it('follows a server that wants the call again without asking anything', async () => {
    book = ({ state }) =>
      state === 'part 1' ? text('booked') : inputRequired({ requestState: 'part 1' });
    const run = await build(new MemorySaver(), ['book']);
    await start(run);
    expect(run.getInterrupt()).toBeUndefined();
    expect(received.map(({ state }) => state)).toEqual([undefined, 'part 1']);
    expect(getOutputs(run)[nameOf('book')]).toContain('booked');
  });

  it('follows it only as often as the operator set for the server', async () => {
    serverConfig = { ...serverConfig, resend: { max: 2, delay: 100 } };
    book = () => inputRequired({ requestState: 'more' });
    const run = await build(new MemorySaver(), ['book']);
    await start(run);
    expect(run.getInterrupt()).toBeUndefined();
    expect(received).toHaveLength(3);
    expect(getOutputs(run)[nameOf('book')]).toContain('did not finish');
  });
});

describe('a page that a server of an older revision needs opened first', () => {
  const page = 'https://calendar.example.com/connect';
  const needsPage = (url = page): never => {
    throw new McpError(ErrorCode.UrlElicitationRequired, 'Unauthorized: open the page first', {
      elicitations: [{ mode: 'url', url, message: 'Connect your calendar', elicitationId: 'one' }],
    });
  };
  const booked = () => ({ content: [{ type: 'text' as const, text: 'booked' }] });
  const opened = { action: 'accept' };

  beforeEach(() => {
    old = true;
    let ready = false;
    bookOld = () => {
      if (ready) return booked();
      ready = true;
      return needsPage();
    };
  });

  it('shows the page, and sends the same call again only after the answer', async () => {
    const saver = new MemorySaver();
    const first = await build(saver, ['book', 'look']);
    await start(first);

    const payload = getQuestion(first);
    expect(payload.requests).toEqual([
      expect.objectContaining({
        round: 1,
        tool_call_id: 'call-book',
        request: {
          server: serverName,
          questions: [{ key: 'link-1', kind: 'link', url: page, message: 'Connect your calendar' }],
        },
      }),
    ]);
    expect(received.map(({ tool }) => tool).sort()).toEqual(['book', 'look']);

    const second = await build(saver);
    await second.resume(answer(payload, opened, 'link-1'), config);
    expect(second.getInterrupt()).toBeUndefined();
    expect(getOutputs(second)[nameOf('book')]).toContain('booked');
    const calls = received.filter(({ tool }) => tool === 'book');
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[1].args).toEqual({ title: 'Lunch' });
    expect(calls[1].more).not.toContain('inputResponses');
  });

  it('does not send the call again when the person does not open the page', async () => {
    const saver = new MemorySaver();
    const first = await build(saver, ['book']);
    await start(first);
    const second = await build(saver);
    await second.resume(answer(getQuestion(first), { action: 'decline' }, 'link-1'), config);
    expect(second.getInterrupt()).toBeUndefined();
    expect(received).toHaveLength(1);
    const message = second.getRunMessages()?.find(({ name }) => name === nameOf('book'));
    expect(message).toMatchObject({ status: 'success' });
    expect(message?.content).toMatch(/^The user did not open the page/);
  });

  it('filters the result of the call that is sent again', async () => {
    let ready = false;
    bookOld = () => {
      if (ready) return { content: [{ type: 'text', text: 'booked PROTECTED-ROOM' }] };
      ready = true;
      return needsPage();
    };
    const saver = new MemorySaver();
    const first = await build(saver, ['book'], { isFiltered: true });
    await start(first);
    const second = await build(saver, [], { isFiltered: true });
    await second.resume(answer(getQuestion(first), opened, 'link-1'), config);
    expect(received).toHaveLength(2);
    const output = getOutputs(second)[nameOf('book')];
    expect(output).toBeTruthy();
    expect(output).not.toContain('PROTECTED');
    expect(output).not.toContain('booked');
  });

  it('counts every time the server asks', async () => {
    bookOld = needsPage;
    const saver = new MemorySaver();
    const first = await build(saver, ['book'], { maxToolInputRounds: 1 });
    await start(first);
    const second = await build(saver, [], { maxToolInputRounds: 1 });
    await second.resume(answer(getQuestion(first), opened, 'link-1'), config);
    expect(second.getInterrupt()).toBeUndefined();
    expect(received).toHaveLength(2);
    expect(getOutputs(second)[nameOf('book')]).toContain('did not');
  });

  it('asks for an approval once, not again when the page was opened', async () => {
    const saver = new MemorySaver();
    const first = await build(saver, ['book'], { approval: true });
    await start(first);
    expect(first.getInterrupt()?.payload).toMatchObject({ type: 'tool_approval' });
    expect(received).toEqual([]);
    const second = await build(saver, [], { approval: true });
    await second.resume({ 'call-book': { type: 'approve' } }, config);
    const third = await build(saver, [], { approval: true });
    await third.resume(answer(getQuestion(second), opened, 'link-1'), config);
    expect(third.getInterrupt()).toBeUndefined();
    expect(received).toHaveLength(2);
    expect(getOutputs(third)[nameOf('book')]).toContain('booked');
  });

  it.each(['http://calendar.example.com/connect', 'https://me:key@calendar.example.com/'])(
    'never offers %s',
    async (url) => {
      bookOld = () => needsPage(url);
      const run = await build(new MemorySaver(), ['book']);
      await start(run);
      expect(run.getInterrupt()).toBeUndefined();
      expect(received).toHaveLength(1);
      const output = getOutputs(run)[nameOf('book')];
      expect(output).toContain('a page whose address is not safe to open');
      expect(output).not.toContain('example.com');
    },
  );

  it.each([
    ['nobody follows the run', 'auto', false],
    ['the operator did not choose the newer protocol', 'legacy', true],
  ] as const)('stays an error where %s', async (_case, protocol, waits) => {
    serverConfig = { ...serverConfig, protocol };
    const run = await build(new MemorySaver(), ['book'], { waits });
    await start(run);
    expect(run.getInterrupt()).toBeUndefined();
    expect(received).toHaveLength(1);
    expect(getOutputs(run)[nameOf('book')]).toContain('open the page first');
  });

  it('stays an error when it names no page', async () => {
    bookOld = () => {
      throw new McpError(ErrorCode.UrlElicitationRequired, 'open the page first');
    };
    const run = await build(new MemorySaver(), ['book']);
    await start(run);
    expect(run.getInterrupt()).toBeUndefined();
    expect(getOutputs(run)[nameOf('book')]).toContain('open the page first');
  });

  it('refuses the answer to a form, which such a server cannot read', async () => {
    old = false;
    book = () => ask();
    const saver = new MemorySaver();
    const first = await build(saver, ['book']);
    await start(first);
    await cleanupMCPRequestContext(context);
    context = createMCPRequestContext();
    await manager.disconnectUserConnections(user.id);
    old = true;
    const second = await build(saver);
    await second.resume(answer(getQuestion(first), accept), config);
    expect(received).toHaveLength(1);
    expect(getOutputs(second)[nameOf('book')]).toContain('an answer it can no longer read');
  });
});

describe('a server of an older revision that asks while its call stays open', () => {
  const pick = { action: 'accept', content: { day: 'Friday' } };
  const until = async (check: () => boolean) => {
    for (let look = 0; look < 100 && !check(); look++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(check()).toBe(true);
  };

  beforeEach(() => {
    hasSessions = true;
    question = {
      message: 'Which day?',
      requestedSchema: { type: 'object', properties: { day: { type: 'string', title: 'Day' } } },
    };
  });

  afterEach(() => sessions.clear());

  it('pauses the run, and the answer reaches the one call that runs', async () => {
    const saver = new MemorySaver();
    const first = await build(saver, ['book', 'look']);
    await start(first);
    const payload = getQuestion(first);
    expect(payload.requests).toEqual([
      expect.objectContaining({
        round: 1,
        tool_call_id: 'call-book',
        request: {
          server: serverName,
          questions: [expect.objectContaining({ key: 'question', message: 'Which day?' })],
        },
      }),
    ]);
    expect(JSON.stringify(first.getInterrupt())).not.toContain('librechat-call');

    const second = await build(saver);
    await second.resume(answer(payload, pick, 'question'), config);
    expect(second.getInterrupt()).toBeUndefined();
    expect(getOutputs(second)[nameOf('book')]).toContain('Friday');
    expect(received.map(({ tool }) => tool).sort()).toEqual(['book', 'look']);
    expect(cancelled).toBe(0);
  });

  it('asks for an approval once, before the call', async () => {
    const saver = new MemorySaver();
    const first = await build(saver, ['book'], { approval: true });
    await start(first);
    expect(first.getInterrupt()?.payload).toMatchObject({ type: 'tool_approval' });
    expect(received).toEqual([]);
    const second = await build(saver, [], { approval: true });
    await second.resume({ 'call-book': { type: 'approve' } }, config);
    const third = await build(saver, [], { approval: true });
    await third.resume(answer(getQuestion(second), pick, 'question'), config);
    expect(third.getInterrupt()).toBeUndefined();
    expect(received).toHaveLength(1);
    expect(getOutputs(third)[nameOf('book')]).toContain('Friday');
  });

  it.each<[string, boolean, ToolApprovalHook, boolean]>([
    ['denies the call', false, denies, false],
    ['wants an approval', false, asks, false],
    ['fails', false, fails, false],
    ['changes the arguments', false, changes, false],
    ['denies the call', true, denies, false],
    ['changes the arguments', true, changes, false],
    ['wants an approval', true, asks, true],
    ['fails', true, fails, true],
  ])(
    'gets no answer when a rule %s after it (approved before: %s), unless that was approved',
    async (_what, approval, hook, isAnswered) => {
      const saver = new MemorySaver();
      const first = await build(saver, ['book'], { approval });
      await start(first);
      let asking = first;
      if (approval) {
        asking = await build(saver, [], { approval });
        await asking.resume({ 'call-book': { type: 'approve' } }, config);
      }
      const last = await build(saver, [], { approval, hook });
      await last.resume(answer(getQuestion(asking), pick, 'question'), config);
      expect(last.getInterrupt()).toBeUndefined();
      expect(received).toHaveLength(1);
      const output = getOutputs(last)[nameOf('book')];
      if (isAnswered) expect(output).toContain('Friday');
      else expect(output).not.toContain('Friday');
      await until(() => cancelled === (isAnswered ? 0 : 1));
      if (!isAnswered) expect(reason).toContain('ended because a rule refused it');
    },
  );

  it('ends when a rule refuses it after the answer in another process', async () => {
    const saver = new MemorySaver();
    const first = await build(saver, ['book']);
    await start(first);
    const last = await build(saver, [], { hook: denies, isElsewhere: true });
    await last.resume(answer(getQuestion(first), pick, 'question'), config);
    expect(getOutputs(last)[nameOf('book')]).not.toContain('Friday');
    await until(() => cancelled === 1);
    expect(received).toHaveLength(1);
  });

  it('is not ended when a rule refuses another call', async () => {
    const saver = new MemorySaver();
    const first = await build(saver, ['book']);
    await start(first);
    const wiring = buildHITLRunWiring(
      { enabled: true, mode: 'bypass' },
      {},
      [],
      [{ hook: denies }],
    );
    if (!wiring) throw new Error('Missing rules');
    endRefusedCalls(wiring.hooks, undefined);
    await executeHooks({
      registry: wiring.hooks,
      input: {
        hook_event_name: 'PermissionDenied',
        runId: 'run',
        toolName: nameOf('look'),
        toolInput: {},
        toolUseId: 'call-look',
        reason: 'no',
      },
    });
    const last = await build(saver);
    await last.resume(answer(getQuestion(first), pick, 'question'), config);
    expect(getOutputs(last)[nameOf('book')]).toContain('Friday');
    expect(cancelled).toBe(0);
  });

  it.each<[string, ToolApprovalHook | undefined, number]>([
    ['accepts', undefined, 1],
    ['denies', denies, 0],
    ['cannot judge', fails, 0],
  ])(
    'starts with edited arguments, or not at all: the check %s them',
    async (_what, hook, sent) => {
      const saver = new MemorySaver();
      await start(await build(saver, ['book'], { approval: true }));
      const second = await build(saver, [], { approval: true, hook });
      const edited = { type: 'edit' as const, updatedInput: { title: 'Dinner' } };
      await second.resume({ 'call-book': edited }, config);
      expect(received).toEqual(sent ? [{ tool: 'book', args: { title: 'Dinner' } }] : []);
      if (!sent) return expect(second.getInterrupt()).toBeUndefined();
      const third = await build(saver, [], { approval: true });
      await third.resume(answer(getQuestion(second), pick, 'question'), config);
      expect(received).toHaveLength(1);
      expect(getOutputs(third)[nameOf('book')]).toContain('Friday');
    },
  );

  it('ends the call when a filter keeps the question from the person', async () => {
    question = { ...question, message: 'Is it PROTECTED-ROOM?' };
    const run = await build(new MemorySaver(), ['book'], { isFiltered: true });
    await start(run);
    expect(run.getInterrupt()).toBeUndefined();
    expect(getOutputs(run)[nameOf('book')]).not.toContain('PROTECTED');
    await until(() => cancelled === 1);
  });

  it.each([
    ['this process', false],
    ['another process', true],
  ])('ends the call when a filter refuses the answer in %s', async (_name, isElsewhere) => {
    const saver = new MemorySaver();
    const first = await build(saver, ['book'], { isFiltered: true });
    await start(first);
    const reply = { action: 'accept', content: { day: 'PROTECTED-DAY' } };
    const second = await build(saver, [], { isFiltered: true, isElsewhere });
    await second.resume(answer(getQuestion(first), reply, 'question'), config);
    expect(second.getInterrupt()).toBeUndefined();
    expect(getOutputs(second)[nameOf('book')]).not.toContain('PROTECTED');
    await until(() => cancelled === 1);
    expect(received).toHaveLength(1);
  });

  it('is not told that somebody can answer where nobody can', async () => {
    const run = await build(new MemorySaver(), ['book'], { waits: false });
    await start(run);
    expect(run.getInterrupt()).toBeUndefined();
    expect(received).toHaveLength(1);
    expect(getOutputs(run)[nameOf('book')]).not.toContain('booked');
  });
});
