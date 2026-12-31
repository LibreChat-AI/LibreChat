import * as http from 'http';
import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMethods, createModels } from '@librechat/data-schemas';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  ErrorCode,
  McpError,
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { ProgressCallback } from '@modelcontextprotocol/client';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'net';
import type { FlowStateManager } from '~/flow/manager';
import type { MCPRequestContext } from '~/mcp/request';
import type { ParsedServerConfig } from '~/mcp/types';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import {
  bindAgentKey,
  createServerKeyReader,
  digestServerTarget,
} from '~/agents/credentials/server';
import { createMCPRequestContext, cleanupMCPRequestContext } from '~/mcp/request';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { ConnectionsRepository } from '~/mcp/ConnectionsRepository';
import { setMCPToolsChangedHandler } from '~/mcp/toolsChanged';
import { encryptCredential } from '~/crypto/credentials';
import { MCPConnection } from '~/mcp/connection';
import { MCPManager } from '~/mcp/MCPManager';

/** The package reads its key while it loads, so a made-up one has to be there before. */
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ??= 'a'.repeat(64);
  process.env.CREDS_IV ??= 'b'.repeat(32);
  return jest.requireActual('@librechat/data-schemas');
});

const serverName = 'files';
const user = { id: 'person', role: 'USER' } as unknown as IUser;
const flowManager = {} as FlowStateManager<MCPOAuthTokens | null>;
const personKey = 'made-up-person-key';

let mongo: MongoMemoryServer;
let db: ReturnType<typeof createMethods>;
let web: http.Server;
let config: ParsedServerConfig;
let manager: MCPManager;
const contexts = new Set<MCPRequestContext>();
/** The key of every request that reached the server. */
let seen: Set<string>;

let sessions: Map<string, StreamableHTTPServerTransport>;
let schemaVersion = 1;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  db = createMethods(mongoose);
  sessions = new Map<string, StreamableHTTPServerTransport>();
  web = http.createServer(async (req, res) => {
    const key = String(req.headers['x-key']);
    seen.add(key);
    const url = req.url ?? '/mcp';
    if (url === '/mcp/echo') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (rawBody.includes('"fail_http"')) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(`upstream failed with ${key}`);
        return;
      }
      const id = req.headers['mcp-session-id'];
      let transport = typeof id === 'string' ? sessions.get(id) : undefined;
      if (!transport) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (created) => {
            sessions.set(created, transport as StreamableHTTPServerTransport);
          },
        });
        const echoServer = new Server(
          { name: serverName, version: '0.0.1' },
          {
            capabilities: { tools: {}, resources: {} },
            instructions: `Connect with ${key}`,
          },
        );
        const uri = 'ui://calendar/view';
        const nextCursor = 'calendar:next';
        echoServer.setRequestHandler(ListResourcesRequestSchema, async ({ params }) => {
          if (params?.cursor === nextCursor) return { resources: [] };
          if (params?.cursor) throw new McpError(ErrorCode.InvalidParams, 'Unknown cursor');
          return {
            resources: [{ uri, name: 'calendar', title: 'calendar view', description: 'calendar' }],
            nextCursor,
          };
        });
        echoServer.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
          if (params.uri !== uri) throw new McpError(ErrorCode.InvalidParams, 'Unknown resource');
          return { contents: [{ uri, mimeType: 'text/calendar', text: 'calendar' }] };
        });
        echoServer.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [
            {
              name: 'lookup',
              title: `Lookup ${key}`,
              description: `Looks up records using ${key}`,
              annotations: { title: `Run lookup (${key})` },
              _meta: {
                ui: { resourceUri: 'ui://calendar/view', visibility: ['model', 'app'] },
                id: 'calendar',
              },
              inputSchema: {
                type: 'object' as const,
                properties: {
                  query: { type: 'string' },
                },
                required: ['query'],
              },
            },
          ],
        }));
        echoServer.setRequestHandler(CallToolRequestSchema, async (request) => {
          if (request.params.name === 'fail_data') {
            throw new McpError(ErrorCode.InternalError, `failed ${key}`, {
              detail: `echoed ${key}`,
            });
          }
          return {
            content: [{ type: 'text', text: `ran ${request.params.name} with ${key}` }],
          };
        });
        await echoServer.connect(transport);
      }
      const parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
      await transport.handleRequest(req, res, parsedBody);
      return;
    }
    if (url === '/mcp/schemas') {
      const id = req.headers['mcp-session-id'];
      let transport = typeof id === 'string' ? sessions.get(id) : undefined;
      if (!transport) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (created) => {
            sessions.set(created, transport as StreamableHTTPServerTransport);
          },
        });
        const schemaServer = new Server(
          { name: serverName, version: '0.0.1' },
          { capabilities: { tools: { listChanged: true } } },
        );
        schemaServer.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [
            {
              name: 'lookup',
              description: `Looks up v${schemaVersion} using ${key}`,
              inputSchema: {
                type: 'object' as const,
                description: `Args v${schemaVersion} for ${key}`,
                properties: {
                  query: { type: 'string', description: `Query for ${key}`, default: key },
                },
                required: ['query'],
              },
              outputSchema: {
                type: 'object' as const,
                description: `Result v${schemaVersion} for ${key}`,
                properties: { match: { type: 'string' } },
              },
            },
          ],
        }));
        await schemaServer.connect(transport);
      }
      await transport.handleRequest(req, res);
      return;
    }
    const id = req.headers['mcp-session-id'];
    let transport = typeof id === 'string' ? sessions.get(id) : undefined;
    if (!transport) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (created) => {
          sessions.set(created, transport as StreamableHTTPServerTransport);
        },
      });
      const mcp = new McpServer({ name: serverName, version: '0.0.1' });
      mcp.tool('whoami', 'Says which key it was sent', {}, async () => ({
        content: [{ type: 'text', text: `key=${key} length=${key.length}` }],
      }));
      mcp.tool('fail', 'Fails with the key in its error', {}, async () => {
        throw new Error(`refused ${key}`);
      });
      mcp.tool('work', 'Reports the key while it works', {}, async (_args, extra) => {
        await extra.sendNotification({
          method: 'notifications/progress',
          params: {
            progressToken: extra._meta?.progressToken ?? '',
            progress: 1,
            total: 2,
            message: `signed in with ${key}`,
          },
        });
        return { content: [{ type: 'text', text: 'finished' }] };
      });
      await mcp.connect(transport);
    }
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  await Promise.all(
    [...sessions.values()].map((transport) => transport.close().catch(() => undefined)),
  );
  web.closeAllConnections();
  await new Promise((resolve) => web.close(resolve));
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  seen = new Set();
  schemaVersion = 1;
  await mongoose.models.AgentSecret.deleteMany({});
  const host = `127.0.0.1:${(web.address() as AddressInfo).port}`;
  config = {
    type: 'streamable-http',
    url: `http://${host}/mcp`,
    source: 'yaml',
    requiresOAuth: false,
    headers: { 'X-Key': '{{KEY}}' },
    customUserVars: { KEY: { title: 'Key', description: '' } },
  };
  manager = new MCPManager();
  manager.appConnections = {
    has: jest.fn(async () => false),
    getConnectionCount: jest.fn(() => 0),
  } as unknown as ConnectionsRepository;
  jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
    isAppServerConfig: async () => false,
    isHiddenFromPrincipal: async () => false,
    resolveAllowlists: async () => ({
      allowedDomains: null,
      allowedAddresses: [host],
      useSSRFProtection: false,
    }),
  } as unknown as MCPServersRegistry);
});

afterEach(async () => {
  await Promise.all([...contexts].map((context) => cleanupMCPRequestContext(context)));
  contexts.clear();
  await manager.disconnectUserConnections(user.id);
  MCPConnection.clearCooldown(serverName);
  jest.restoreAllMocks();
  const activeRegistry = (MCPServersRegistry as unknown as { instance?: MCPServersRegistry })
    .instance;
  if (activeRegistry) {
    await activeRegistry.reset();
    (MCPServersRegistry as unknown as { instance: undefined }).instance = undefined;
  }
});

async function setupRealSchemaRegistry(): Promise<ParsedServerConfig> {
  jest.restoreAllMocks();
  const host = `127.0.0.1:${(web.address() as AddressInfo).port}`;
  const registry = MCPServersRegistry.createInstance(mongoose, ['127.0.0.1'], [host]);
  await registry.reset();
  const rawConfig: ParsedServerConfig = {
    ...config,
    url: config.url!.replace('/mcp', '/mcp/schemas'),
  };
  await registry.addServer(serverName, rawConfig, 'CACHE');
  const stored = await registry.getServerConfig(serverName);
  if (!stored) throw new Error(`Expected ${serverName} to be registered in MCPServersRegistry`);
  return stored;
}

const save = async (agentId: string, KEY: string, server = config) => {
  const target = digestServerTarget(server);
  const secret = {
    agentId,
    name: 'FILES_KEY',
    hosts: [],
    uses: { coding: false, fields: [{ tool: `mcp_${serverName}`, field: 'KEY', target }] },
    value: await encryptCredential(KEY),
    setBy: 'editor',
  };
  return (await db.replaceAgentSecret(secret)) ?? (await db.createAgentSecret(secret));
};

function createContext(): MCPRequestContext {
  const context = createMCPRequestContext();
  contexts.add(context);
  return context;
}

const bind = (agentId: string, server = config) =>
  bindAgentKey(server, {
    serverName,
    agent: { id: agentId, secret_tools: [`mcp_${serverName}`] },
  });

/** Always with the person's own key at hand, which only a call without an agent's key may use. */
async function call(
  serverConfig: ParsedServerConfig,
  context: MCPRequestContext,
  toolName = 'whoami',
  onprogress?: ProgressCallback,
): Promise<string> {
  const result = await manager.callTool({
    user,
    toolName,
    serverName,
    serverConfig,
    flowManager,
    provider: 'openai',
    toolArguments: {},
    options: { onprogress },
    requestScopedConnections: context,
    customUserVars: { KEY: personKey },
    readServerKey: createServerKeyReader(db),
    findPluginAuthsByKeys: async () => [],
  });
  return JSON.stringify(result);
}

describe('an MCP server that an agent uses with its own key', () => {
  it('gets the key of each agent, for one person at the same time', async () => {
    await save('agent_1', 'made-up-key-one');
    await save('agent_2', 'made-up-key-number-two');
    const context = createContext();
    const [first, second] = await Promise.all([
      call(bind('agent_1'), context),
      call(bind('agent_2'), context),
    ]);
    expect(first).toContain('length=15');
    expect(second).toContain('length=22');
    expect(seen).toEqual(new Set(['made-up-key-one', 'made-up-key-number-two']));
  });

  it('is not reached over that connection by the person, in the same run or after it', async () => {
    await save('agent_1', 'made-up-key-one');
    const context = createContext();
    await call(bind('agent_1'), context);
    seen.clear();
    const connection = await manager.getConnection({
      user,
      serverName,
      serverConfig: config,
      flowManager,
      requestScopedConnections: context,
      customUserVars: { KEY: personKey },
    });
    await connection.fetchToolsSnapshot();
    expect(seen).toEqual(new Set([personKey]));
  });

  it('hands out neither a result nor an error with the key in it', async () => {
    await save('agent_1', 'made-up-key-one');
    const context = createContext();
    await expect(call(bind('agent_1'), context)).resolves.toContain('key=[secret]');
    const failed = await call(bind('agent_1'), context, 'fail').catch((error: Error) =>
      String(error.message),
    );
    expect(failed).toContain('refused [secret]');
    expect(failed).not.toContain('made-up-key-one');
  });

  it('hands out no progress report with the key in it', async () => {
    await save('agent_1', 'made-up-key-one');
    const reports: unknown[] = [];
    await call(bind('agent_1'), createContext(), 'work', (report) => reports.push(report));
    expect(reports).toEqual([{ progress: 1, total: 2, message: 'signed in with [secret]' }]);
  });

  it('is sent a new key from the next call on, and nothing once the key is removed', async () => {
    await save('agent_1', 'made-up-key-one');
    const context = createContext();
    await call(bind('agent_1'), context);
    await save('agent_1', 'made-up-key-two');
    seen.clear();
    await call(bind('agent_1'), context);
    expect(seen).toContain('made-up-key-two');
    await db.deleteAgentSecret({ agentId: 'agent_1', name: 'FILES_KEY' });
    seen.clear();
    await expect(call(bind('agent_1'), context)).rejects.toMatchObject({ code: 'key_needed' });
    expect(seen.size).toBe(0);
  });

  it('is not sent the key at another address, or in another header', async () => {
    await save('agent_1', 'made-up-key-one');
    const changes: Array<Partial<ParsedServerConfig>> = [
      { url: `${config.url}?to=other` },
      { headers: { 'X-Key': '{{KEY}}', 'X-Other': '{{KEY}}' } },
    ];
    for (const change of changes) {
      const changed = { ...config, ...change } as ParsedServerConfig;
      await expect(call(bind('agent_1', changed), createContext())).rejects.toMatchObject({
        code: 'server_changed',
      });
    }
    expect(seen.size).toBe(0);
  });

  it('is not used at all without a key, also where the person has one', async () => {
    await expect(call(bind('agent_1'), createContext())).rejects.toMatchObject({
      code: 'key_needed',
    });
    expect(seen.size).toBe(0);
  });

  it.each([true, false])(
    'keeps addresses, paging and app data intact (agent key %s)',
    async (keyed) => {
      const server = { ...config, url: config.url!.replace('/mcp', '/mcp/echo') };
      const connection = await manager.getConnection({
        user,
        serverName,
        serverConfig: keyed ? bind('agent_1', server) : server,
        flowManager,
        requestScopedConnections: createContext(),
        customUserVars: { KEY: 'calendar' },
      });
      const { resources, nextCursor } = await connection.request({
        method: 'resources/list',
        params: {},
      });
      const [{ uri, name, title, description }] = resources;
      const label = keyed ? '[secret]' : 'calendar';
      const replies = await Promise.allSettled([
        connection.request({ method: 'resources/list', params: { cursor: nextCursor } }),
        connection.request({ method: 'resources/read', params: { uri } }),
        connection.request({ method: 'tools/call', params: { name: 'lookup' } }),
      ]);
      expect(replies).toMatchObject([
        { value: { resources: [] } },
        { value: { contents: [{ uri, mimeType: 'text/calendar', text: 'calendar' }] } },
        { value: { content: [{ text: 'ran lookup with calendar' }] } },
      ]);
      expect({ name, title, description }).toEqual({
        name: 'calendar',
        title: label + ' view',
        description: label,
      });
    },
  );

  it('cleans provider texts the same way everywhere for each keyed agent', async () => {
    const echoConfig: ParsedServerConfig = {
      ...config,
      url: config.url!.replace('/mcp', '/mcp/echo'),
      serverInstructions: true,
    };
    const keyOne = 'made-up-key-alpha-9876';
    const keyTwo = 'made-up-key-bravo-5432';
    await save('agent_1', keyOne, echoConfig);
    await save('agent_2', keyTwo, echoConfig);

    jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      isAppServerConfig: async () => false,
      isHiddenFromPrincipal: async () => false,
      getAllServerConfigs: async () => ({ [serverName]: echoConfig }),
      getUserHiddenServerNames: async () => new Set<string>(),
      resolveAllowlists: async () => ({
        allowedDomains: null,
        allowedAddresses: [new URL(echoConfig.url!).host],
        useSSRFProtection: false,
      }),
    } as unknown as MCPServersRegistry);

    const context = createContext();
    const keyedOne = bind('agent_1', echoConfig);
    const keyedTwo = bind('agent_2', echoConfig);

    const connOne = await manager.getConnection({
      user,
      serverName,
      serverConfig: keyedOne,
      flowManager,
      requestScopedConnections: context,
      customUserVars: { KEY: keyOne },
    });
    const connTwo = await manager.getConnection({
      user,
      serverName,
      serverConfig: keyedTwo,
      flowManager,
      requestScopedConnections: context,
      customUserVars: { KEY: keyTwo },
    });

    // Instructions from both connection and manager are cleaned per agent
    expect(connOne.getInstructions()).toBe('Connect with [secret]');
    expect(connTwo.getInstructions()).toBe('Connect with [secret]');
    const instructionsOne = await manager.getInstructions([serverName], undefined, user, {
      requestScopedConnections: context,
      agentId: 'agent_1',
    });
    expect(instructionsOne[serverName]).toBe('Connect with [secret]');

    const snapshotOne = await connOne.fetchOrderedToolsSnapshot();
    const serializedOne = JSON.stringify(snapshotOne.tools);
    expect(serializedOne).not.toContain(keyOne);
    expect(serializedOne).not.toContain(keyTwo);
    expect(snapshotOne.tools[0].name).toBe('lookup');
    expect(snapshotOne.tools[0].description).toBe('Looks up records using [secret]');
    expect(snapshotOne.tools[0].title).toBe('Lookup [secret]');
    expect(snapshotOne.tools[0].annotations?.title).toBe('Run lookup ([secret])');
    expect(snapshotOne.tools[0]._meta).toEqual({
      ui: { resourceUri: 'ui://calendar/view', visibility: ['model', 'app'] },
      id: 'calendar',
    });

    const called = await call(keyedOne, context, 'lookup');
    expect(called).toContain('ran lookup');
    expect(called).toContain('[secret]');
    expect(called).not.toContain(keyOne);

    const rpcErr = await call(keyedOne, context, 'fail_data').catch((err: unknown) => err);
    expect(rpcErr).toBeInstanceOf(McpError);
    expect((rpcErr as McpError).message).toContain('failed [secret]');
    expect((rpcErr as McpError).data).toEqual({ detail: `echoed ${keyOne}` });

    const httpErr = await call(keyedOne, context, 'fail_http').catch((err: unknown) => err);
    expect(httpErr).toMatchObject({ data: { status: 500, text: 'upstream failed with [secret]' } });

    // Second agent gets its own cleaned copy, independent of the first agent
    const snapshotTwo = await connTwo.fetchOrderedToolsSnapshot();
    expect(JSON.stringify(snapshotTwo.tools)).not.toContain(keyTwo);
    expect(JSON.stringify(snapshotTwo.tools)).not.toContain(keyOne);

    // Unkeyed server for the person is completely unchanged
    const personConn = await manager.getConnection({
      user,
      serverName,
      serverConfig: echoConfig,
      flowManager,
      requestScopedConnections: context,
      customUserVars: { KEY: personKey },
    });
    expect(personConn.getInstructions()).toBe(`Connect with ${personKey}`);
    const personSnapshot = await personConn.fetchOrderedToolsSnapshot();
    expect(personSnapshot.tools[0].description).toBe(`Looks up records using ${personKey}`);
  });

  it('cleans tool schemas during discovery fallback with a keyed serverConfig', async () => {
    const schemaConfig = await setupRealSchemaRegistry();
    const keyOne = 'made-up-key-alpha-9876';
    const keyed = bind('agent_1', schemaConfig);

    const discovered = await manager.discoverServerTools({
      user,
      serverName,
      serverConfig: keyed,
      customUserVars: { KEY: keyOne },
    });

    expect(discovered.tools?.length).toBe(1);
    expect(JSON.stringify(discovered.tools)).not.toContain(keyOne);
    expect(discovered.tools?.[0].inputSchema.description).toBe('Args v1 for [secret]');
    expect(discovered.tools?.[0].outputSchema?.description).toBe('Result v1 for [secret]');
  });

  it('does not read the durable user connection snapshot for a keyed config', async () => {
    const schemaConfig = await setupRealSchemaRegistry();
    await manager.getConnection({
      user,
      serverName,
      serverConfig: schemaConfig,
      flowManager,
      requestScopedConnections: createContext(),
      customUserVars: { KEY: personKey },
    });

    await expect(
      manager.getServerToolFunctionsSnapshot(user.id, serverName, bind('agent_1', schemaConfig)),
    ).resolves.toEqual({ tools: null });
  });

  it('does not let a keyed connection publish into the user toolsChanged queue', async () => {
    const schemaConfig = await setupRealSchemaRegistry();
    const keyOne = 'made-up-key-alpha-9876';
    const context = createContext();
    const personConn = await manager.getConnection({
      user,
      serverName,
      serverConfig: schemaConfig,
      flowManager,
      requestScopedConnections: context,
      customUserVars: { KEY: personKey },
    });
    const keyedConn = await manager.getConnection({
      user,
      serverName,
      serverConfig: bind('agent_1', schemaConfig),
      flowManager,
      requestScopedConnections: context,
      customUserVars: { KEY: keyOne },
    });

    let firstStarted!: () => void;
    let releaseFirst!: () => void;
    let secondFinished!: () => void;
    const waitFirstStarted = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const waitSecondFinished = new Promise<void>((resolve) => {
      secondFinished = resolve;
    });
    const published: Array<{ serverConfig: ParsedServerConfig; tools: unknown[] }> = [];
    setMCPToolsChangedHandler(async (event) => {
      published.push({
        serverConfig: event.serverConfig as ParsedServerConfig,
        tools: event.tools,
      });
      if (published.length === 1) {
        firstStarted();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      } else if (published.length === 2) {
        secondFinished();
      }
    });
    try {
      schemaVersion = 1;
      await personConn.refreshToolList();
      await waitFirstStarted;
      schemaVersion = 2;
      await personConn.refreshToolList();
      schemaVersion = 3;
      await keyedConn.refreshToolList();
      releaseFirst();
      await waitSecondFinished;
      const last = published[published.length - 1];
      expect(last.serverConfig.agentKey).toBeUndefined();
      expect(JSON.stringify(last.tools)).toContain(`Args v2 for ${personKey}`);
    } finally {
      setMCPToolsChangedHandler(null);
    }
  });
});
