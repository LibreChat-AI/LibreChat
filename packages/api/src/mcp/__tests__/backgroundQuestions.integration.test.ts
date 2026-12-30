/**
 * A tool that was started in the background and whose server asks the person. Nobody can be asked
 * there, so the call ends with the reason, and a run of the API that waits for its background tasks
 * does not wait for an answer. Both servers are real ones: one of
 * protocol revision 2026-07-28 and one of an older revision.
 */
import { Keyv } from 'keyv';
import * as http from 'http';
import { randomUUID } from 'crypto';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { tool as createTool } from '@librechat/agents/langchain/tools';
import { Server as OldServer } from '@modelcontextprotocol/sdk/server/index.js';
import { Server, createMcpHandler, inputRequired } from '@modelcontextprotocol/server';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'net';
import type { ConnectionsRepository } from '~/mcp/ConnectionsRepository';
import type { MCPQuestionAccess } from '~/mcp/questions';
import type { ParsedServerConfig } from '~/mcp/types';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { backgroundTaskRegistry } from '~/agents/background';
import { createToolExecuteHandler } from '~/agents/handlers';
import { createRunTasks } from '~/agents/remote/tasks';
import { FlowStateManager } from '~/flow/manager';
import { MCPConnection } from '~/mcp/connection';
import { MCPManager } from '~/mcp/MCPManager';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const serverName = 'calendar';
const toolName = 'book_room';
const user = { id: '64b1f0c2a1d2e3f405162738', role: 'USER' } as IUser;
const conversationId = 'conversation';
const listed = { name: toolName, inputSchema: { type: 'object' as const } };
const message = 'Which room?';
const requestedSchema = {
  type: 'object' as const,
  properties: { room: { type: 'string' as const } },
};

let calls = 0;

const askNew = toNodeHandler(
  createMcpHandler(
    () => {
      const server = new Server(
        { name: serverName, version: '1.0.0' },
        { capabilities: { tools: {} } },
      );
      server.setRequestHandler('tools/list', () => ({ tools: [listed] }));
      server.setRequestHandler('tools/call', () => {
        calls += 1;
        return inputRequired({
          inputRequests: { room: inputRequired.elicit({ message, requestedSchema }) },
        });
      });
      return server;
    },
    { legacy: 'reject' },
  ),
);

const transports = new Map<string, StreamableHTTPServerTransport>();

async function askOld(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: { method?: string } | undefined,
): Promise<void> {
  if (body?.method === 'server/discover') {
    res.writeHead(400, { 'content-type': 'application/json' }).end('{}');
    return;
  }
  const known = transports.get(String(req.headers['mcp-session-id']));
  if (known) return known.handleRequest(req, res, body);
  const server = new OldServer(
    { name: serverName, version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [listed] }));
  server.setRequestHandler(CallToolRequestSchema, async () => {
    calls += 1;
    const answer = await server.elicitInput({ message, requestedSchema });
    return { content: [{ type: 'text', text: JSON.stringify(answer) }] };
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: randomUUID,
    onsessioninitialized: (id) => void transports.set(id, transport),
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

let web: http.Server;
let manager: MCPManager;

beforeAll(async () => {
  web = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    await (req.url === '/old' ? askOld(req, res, body) : askNew(req, res, body));
  });
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  web.closeAllConnections();
  await new Promise((resolve) => web.close(resolve));
});

beforeEach(() => {
  calls = 0;
  manager = new MCPManager();
  manager.appConnections = {
    has: jest.fn(async () => false),
    getConnectionCount: jest.fn(() => 0),
  } as unknown as ConnectionsRepository;
});

afterEach(async () => {
  await manager.disconnectUserConnections(user.id);
  MCPConnection.clearCooldown(serverName);
  transports.clear();
  jest.restoreAllMocks();
});

/** Starts the tool in the background of a run, and gives back what the run saw when it waited. */
async function runInBackground(path: string) {
  const host = `127.0.0.1:${(web.address() as AddressInfo).port}`;
  const serverConfig: ParsedServerConfig = {
    type: 'streamable-http',
    url: `http://${host}${path}`,
    protocol: 'auto',
    source: 'yaml',
    requiresOAuth: false,
  };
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
  const store = new Keyv();
  const name = `${toolName}_mcp_${serverName}`;
  const questions: (MCPQuestionAccess | undefined)[] = [];
  const tool = createTool(
    async (_input, config) => {
      const question: MCPQuestionAccess | undefined = config?.toolCall?.question;
      questions.push(question);
      return manager.callTool({
        user,
        toolName,
        question,
        serverName,
        serverConfig,
        provider: 'openai',
        toolArguments: {},
        keptCalls: new FlowStateManager<string>(store, { ttl: 600_000, ci: true }),
        flowManager: new FlowStateManager<MCPOAuthTokens | null>(store, { ttl: 600_000, ci: true }),
        options: { signal: config?.signal },
        findPluginAuthsByKeys: async () => [],
      });
    },
    { name, description: '', schema: listed.inputSchema, responseFormat: 'content_and_artifact' },
  );
  const handler = createToolExecuteHandler({
    backgroundEndsWithRun: true,
    loadTools: async () => ({ loadedTools: [Object.assign(tool, { mcp: true })] }),
  });
  const id = randomUUID();
  await new Promise<unknown>((resolve, reject) => {
    void handler.handle('on_tool_execute', {
      toolCalls: [{ id, name, args: { run_in_background: true } }],
      agentId: 'agent_1',
      configurable: {
        req: { user, body: { conversationId } },
        backgroundToolNames: [name],
      },
      metadata: { thread_id: conversationId, run_id: id },
      resolve,
      reject,
    } as Parameters<typeof handler.handle>[1]);
  });
  const read = () =>
    backgroundTaskRegistry.list(user.id, conversationId).find((task) => task.messageId === id);
  expect(read()?.status).toBe('running');
  const tasks = createRunTasks({
    conversationId,
    runId: id,
    userId: user.id,
    signal: AbortSignal.timeout(10_000),
    agents: [{ backgroundToolNames: [name] }],
  });
  const news = await tasks?.finish();
  return { task: read(), news, questions };
}

describe('a background tool whose server asks the person', () => {
  it.each([
    ['a server of revision 2026-07-28', '/new', 'nobody can answer in this run'],
    ['a server of an older revision', '/old', 'Client does not support'],
  ])('ends at once with the reason: %s', async (_name, path, reason) => {
    const { task, news, questions } = await runInBackground(path);
    expect(questions).toEqual([undefined]);
    expect(task).toMatchObject({
      status: 'error',
      error: expect.stringContaining(reason),
    });
    expect(news).toContain(`${task?.id} (${toolName}_mcp_${serverName}): error`);
    expect(calls).toBe(1);
  });
});
