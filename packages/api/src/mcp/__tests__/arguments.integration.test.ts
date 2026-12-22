import { z } from 'zod';
import * as http from 'http';
import { randomUUID } from 'crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import type { IUser } from '@librechat/data-schemas';
import type { Socket } from 'net';
import type { FlowStateManager } from '~/flow/manager';
import type { ParsedServerConfig } from '~/mcp/types';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { getFreePort } from '~/mcp/__tests__/helpers/oauthTestServer';
import { ConnectionsRepository } from '~/mcp/ConnectionsRepository';
import { createTurnUsage } from '~/insights/record';
import { MCPConnection } from '~/mcp/connection';
import { MCPManager } from '~/mcp/MCPManager';

jest.mock('@librechat/data-schemas', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
  getTenantId: jest.fn(() => undefined),
  tenantStorage: {
    getStore: jest.fn(() => undefined),
    run: jest.fn((_context: object, fn: () => unknown) => fn()),
  },
}));

jest.mock('~/auth', () => ({
  createSSRFSafeUndiciConnect: jest.fn(() => undefined),
  isOAuthUrlAllowed: jest.fn(() => false),
  isSSRFTarget: jest.fn(() => false),
  resolveHostnameSSRF: jest.fn(async () => false),
}));

jest.mock('~/auth/domain', () => ({
  isMCPDomainAllowed: jest.fn(async () => true),
}));

interface ValidatingTestServer {
  url: string;
  composedUrl: string;
  receivedSearchArgs: Array<Record<string, unknown>>;
  receivedOptionalArgs: Array<Record<string, unknown>>;
  receivedComposedArgs: Array<Record<string, unknown>>;
  close: () => Promise<void>;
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

async function createValidatingTestServer(): Promise<ValidatingTestServer> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const receivedSearchArgs: Array<Record<string, unknown>> = [];
  const receivedOptionalArgs: Array<Record<string, unknown>> = [];
  const receivedComposedArgs: Array<Record<string, unknown>> = [];

  const httpServer = http.createServer(async (req, res) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    let transport = sessionId ? sessions.get(sessionId) : undefined;
    const isNew = !transport;

    if (!transport) {
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
      if (req.url === '/composed') {
        const server = new Server(
          { name: 'composed-schema-server', version: '0.0.1' },
          { capabilities: { tools: {} } },
        );
        server.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [
            {
              name: 'composed_search',
              description: 'Search with allOf-required scope and optional cursor',
              inputSchema: {
                type: 'object',
                properties: {
                  scope: { type: 'string' },
                  cursor: { type: 'string' },
                },
                allOf: [{ required: ['scope'] }],
              },
            },
            {
              name: 'external_ref_search',
              description: 'Search with unresolved external $ref in allOf',
              inputSchema: {
                type: 'object',
                properties: {
                  scope: { type: 'string' },
                  cursor: { type: 'string' },
                },
                allOf: [{ $ref: 'https://example.com/required-scope.json' }],
              },
            },
            {
              name: 'dependent_search',
              description: 'Search whose dependentSchemas trigger enables value',
              inputSchema: {
                type: 'object',
                properties: {
                  mode: { type: 'string' },
                  cursor: { type: 'string' },
                },
                dependentSchemas: {
                  mode: { properties: { value: { type: 'string' } } },
                },
                unevaluatedProperties: false,
              },
            },
          ],
        }));
        server.setRequestHandler(CallToolRequestSchema, async (request) => {
          const args = (request.params.arguments ?? {}) as Record<string, unknown>;
          if (request.params.name === 'external_ref_search') {
            if (!Object.prototype.hasOwnProperty.call(args, 'scope')) {
              throw new McpError(ErrorCode.InvalidParams, 'Missing required argument: scope');
            }
            receivedComposedArgs.push({ ...args });
            return { content: [{ type: 'text', text: JSON.stringify(args) }] };
          }
          if (request.params.name === 'dependent_search') {
            if (
              Object.prototype.hasOwnProperty.call(args, 'value') &&
              !Object.prototype.hasOwnProperty.call(args, 'mode')
            ) {
              throw new McpError(ErrorCode.InvalidParams, 'Unevaluated property: value');
            }
            if (args.cursor === '') {
              throw new McpError(ErrorCode.InvalidParams, 'cursor must not be empty');
            }
            receivedComposedArgs.push({ ...args });
            return { content: [{ type: 'text', text: JSON.stringify(args) }] };
          }
          if (!Object.prototype.hasOwnProperty.call(args, 'scope')) {
            throw new McpError(ErrorCode.InvalidParams, 'Missing required argument: scope');
          }
          if (args.cursor === '') {
            throw new McpError(ErrorCode.InvalidParams, 'cursor must not be empty');
          }
          receivedComposedArgs.push({ ...args });
          return { content: [{ type: 'text', text: JSON.stringify(args) }] };
        });
        await server.connect(transport);
      } else {
        const mcp = new McpServer({ name: 'validating-mcp-server', version: '0.0.1' });
        mcp.tool(
          'search',
          'Search with optional non-empty cursor',
          {
            q: z.string(),
            scope: z.string(),
            cursor: z.string().min(1).optional(),
            limit: z.number().int().optional(),
            filters: z.object({ tag: z.string().optional() }).optional(),
          },
          async (args) => {
            receivedSearchArgs.push({ ...args });
            return { content: [{ type: 'text', text: JSON.stringify(args) }] };
          },
        );
        mcp.tool(
          'accepts_empty',
          'Accepts explicit empty string for optional note',
          {
            note: z.string().optional(),
          },
          async (args) => {
            receivedOptionalArgs.push({ ...args });
            return { content: [{ type: 'text', text: JSON.stringify(args) }] };
          },
        );
        await mcp.connect(transport);
      }
    }

    await transport.handleRequest(req, res);

    if (isNew && transport.sessionId) {
      const id = transport.sessionId;
      sessions.set(id, transport);
      transport.onclose = () => sessions.delete(id);
    }
  });

  const destroySockets = trackSockets(httpServer);
  const port = await getFreePort();
  await new Promise<void>((resolve) => httpServer.listen(port, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    composedUrl: `http://127.0.0.1:${port}/composed`,
    receivedSearchArgs,
    receivedOptionalArgs,
    receivedComposedArgs,
    close: async () => {
      const closing = [...sessions.values()].map((transport) =>
        transport.close().catch(() => undefined),
      );
      sessions.clear();
      await Promise.all(closing);
      await destroySockets();
    },
  };
}

const user = { id: 'mcp-args-user', role: 'USER' } as unknown as IUser;
const flowManager = {} as FlowStateManager<MCPOAuthTokens | null>;

function createManager(): MCPManager {
  const manager = new MCPManager();
  manager.appConnections = {
    has: jest.fn(async () => false),
    getConnectionCount: jest.fn(() => 0),
    getPooledConnection: jest.fn(() => undefined),
  } as unknown as ConnectionsRepository;
  return manager;
}

describe('MCPManager.callTool omitEmptyOptionalArgs (real MCP SDK)', () => {
  let server: ValidatingTestServer;
  let manager: MCPManager;

  beforeEach(async () => {
    server = await createValidatingTestServer();
    manager = createManager();
    jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      isAppServerConfig: jest.fn().mockResolvedValue(false),
      isHiddenFromPrincipal: jest.fn().mockResolvedValue(false),
      resolveAllowlists: jest.fn(async () => ({
        allowedDomains: null,
        allowedAddresses: null,
        useSSRFProtection: false,
      })),
    } as unknown as MCPServersRegistry);
  });

  afterEach(async () => {
    await manager.disconnectUserConnections(user.id);
    MCPConnection.clearCooldown('strict-server');
    MCPConnection.clearCooldown('composed-server');
    jest.restoreAllMocks();
    await server.close();
  });

  it('preserves empty-string optional arguments by default when omitEmptyOptionalArgs is unset', async () => {
    const config: ParsedServerConfig = {
      type: 'streamable-http',
      url: server.url,
      source: 'yaml',
      requiresOAuth: false,
      initTimeout: 2000,
    };

    const outcomes: string[] = [];
    const turnUsage = createTurnUsage({
      user,
      enabled: true,
      secret: 'test',
      write: async ({ itemId, failed }) => {
        outcomes.push(itemId + (failed ? '/failed' : '/succeeded'));
      },
    });
    const [noteResult] = await manager.callTool({
      turnUsage,
      user,
      serverName: 'strict-server',
      serverConfig: config,
      toolName: 'accepts_empty',
      provider: 'openai',
      toolArguments: { note: '' },
      flowManager,
    });

    expect(noteResult).toBe(JSON.stringify({ note: '' }));
    expect(server.receivedOptionalArgs).toEqual([{ note: '' }]);

    const [rejectedResult] = await manager.callTool({
      turnUsage,
      user,
      serverName: 'strict-server',
      serverConfig: config,
      toolName: 'search',
      provider: 'openai',
      toolArguments: {
        q: 'agenda',
        scope: '',
        cursor: '',
        limit: 0,
        filters: { tag: '' },
      },
      flowManager,
    });

    await new Promise((resolve) => setImmediate(resolve));
    expect(outcomes).toEqual(['config:strict-server/succeeded', 'config:strict-server/failed']);
    expect(String(rejectedResult)).toContain('cursor');
    expect(server.receivedSearchArgs).toHaveLength(0);
  });

  it('omits empty-string optional arguments so the validating MCP SDK server succeeds when enabled', async () => {
    const config = {
      type: 'streamable-http',
      url: server.url,
      source: 'yaml',
      requiresOAuth: false,
      initTimeout: 2000,
      omitEmptyOptionalArgs: true,
    } as ParsedServerConfig;

    const [result] = await manager.callTool({
      user,
      serverName: 'strict-server',
      serverConfig: config,
      toolName: 'search',
      provider: 'openai',
      toolArguments: {
        q: 'agenda',
        scope: '',
        cursor: '',
        limit: 0,
        filters: { tag: '' },
      },
      flowManager,
    });

    expect(result).toBe(JSON.stringify({ q: 'agenda', scope: '', limit: 0, filters: { tag: '' } }));
    expect(server.receivedSearchArgs).toEqual([
      { q: 'agenda', scope: '', limit: 0, filters: { tag: '' } },
    ]);
    expect(Object.prototype.hasOwnProperty.call(server.receivedSearchArgs[0], 'cursor')).toBe(
      false,
    );
  });

  it('preserves arguments required by composed allOf schemas while omitting optional empty strings', async () => {
    const fetchSnapshotSpy = jest.spyOn(MCPConnection.prototype, 'fetchOrderedToolsSnapshot');
    const config: ParsedServerConfig = {
      type: 'streamable-http',
      url: server.composedUrl,
      source: 'yaml',
      requiresOAuth: false,
      initTimeout: 2000,
      omitEmptyOptionalArgs: true,
    };

    const [first] = await manager.callTool({
      user,
      serverName: 'composed-server',
      serverConfig: config,
      toolName: 'composed_search',
      provider: 'openai',
      toolArguments: { scope: '', cursor: '' },
      flowManager,
    });
    const [second] = await manager.callTool({
      user,
      serverName: 'composed-server',
      serverConfig: config,
      toolName: 'composed_search',
      provider: 'openai',
      toolArguments: { scope: '', cursor: '' },
      flowManager,
    });

    expect(first).toBe(JSON.stringify({ scope: '' }));
    expect(second).toBe(JSON.stringify({ scope: '' }));
    expect(server.receivedComposedArgs).toEqual([{ scope: '' }, { scope: '' }]);
    expect(fetchSnapshotSpy).toHaveBeenCalledTimes(1);
  });

  it('fails closed using the raw server schema when inputSchema contains an unresolved external $ref', async () => {
    const config: ParsedServerConfig = {
      type: 'streamable-http',
      url: server.composedUrl,
      source: 'yaml',
      requiresOAuth: false,
      initTimeout: 2000,
      omitEmptyOptionalArgs: true,
    };

    const [result] = await manager.callTool({
      user,
      serverName: 'composed-server',
      serverConfig: config,
      toolName: 'external_ref_search',
      provider: 'openai',
      toolArguments: { scope: '', cursor: '' },
      flowManager,
    });

    expect(result).toBe(JSON.stringify({ scope: '', cursor: '' }));
    expect(server.receivedComposedArgs).toEqual([{ scope: '', cursor: '' }]);
  });

  it('preserves dependentSchemas trigger keys while omitting optional empty strings', async () => {
    const config: ParsedServerConfig = {
      type: 'streamable-http',
      url: server.composedUrl,
      source: 'yaml',
      requiresOAuth: false,
      initTimeout: 2000,
      omitEmptyOptionalArgs: true,
    };

    const [result] = await manager.callTool({
      user,
      serverName: 'composed-server',
      serverConfig: config,
      toolName: 'dependent_search',
      provider: 'openai',
      toolArguments: { mode: '', value: 'x', cursor: '' },
      flowManager,
    });

    expect(result).toBe(JSON.stringify({ mode: '', value: 'x' }));
    expect(server.receivedComposedArgs).toEqual([{ mode: '', value: 'x' }]);
  });
});
