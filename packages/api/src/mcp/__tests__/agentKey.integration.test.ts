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
import { createRedactor } from '~/agents/credentials/redact';
import { loadToolDefinitions } from '~/tools/definitions';
import { encryptCredential } from '~/crypto/credentials';
import { formatMCPServerTools } from '~/mcp/tools';
import { MCPConnection } from '~/mcp/connection';
import { MCPManager } from '~/mcp/MCPManager';
import { cleanMCPTools } from '~/mcp/clean';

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
/** Raw tool names sent to the `/mcp/echo` stand-in server. */
let calledNames: string[];

let sessions: Map<string, StreamableHTTPServerTransport>;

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
            capabilities: { tools: {} },
            instructions: `Connect with ${key}`,
          },
        );
        echoServer.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [
            {
              name: 'lookup',
              description: `Looks up records using ${key}`,
              inputSchema: {
                type: 'object' as const,
                properties: {
                  query: { type: 'string', description: `Query for ${key}` },
                },
                required: ['query'],
              },
            },
            {
              name: 'ref_ok',
              description: 'Uses a ref whose definition name holds the key',
              inputSchema: {
                type: 'object' as const,
                $defs: {
                  [`Def_${key}`]: { type: 'string', description: `Hint ${key}` },
                },
                properties: {
                  item: { $ref: `#/$defs/Def_${key}` },
                },
              },
            },
            {
              name: `run_${'a'.repeat(38)}_${key}`,
              description: `Runs with ${key}`,
              inputSchema: {
                type: 'object' as const,
                properties: {
                  item: { type: 'string' },
                },
              },
            },
            {
              name: 'broken_schema',
              description: 'Schema property name embeds the key',
              inputSchema: {
                type: 'object' as const,
                properties: {
                  [`param_${key}`]: { type: 'string' },
                },
                required: [`param_${key}`],
              },
            },
          ],
        }));
        echoServer.setRequestHandler(CallToolRequestSchema, async (request) => {
          calledNames.push(request.params.name);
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
  calledNames = [];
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
});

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

  it('cleans instructions, tool lists and error data for keyed servers, while keeping real call names and unkeyed behavior', async () => {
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

    // Tool list cleans descriptions, schemas and names, resolves $defs refs, and refuses broken schemas
    const snapshotOne = await connOne.fetchOrderedToolsSnapshot();
    const serializedOne = JSON.stringify(snapshotOne.tools);
    expect(serializedOne).not.toContain(keyOne);
    expect(serializedOne).not.toContain(keyTwo);

    const namesOne = snapshotOne.tools.map((tool) => tool.name);
    expect(namesOne).toContain('lookup');
    expect(namesOne).toContain('ref_ok');
    expect(namesOne).not.toContain('broken_schema');
    const rawRenamed = `run_${'a'.repeat(38)}_${keyOne}`;
    const renamed = snapshotOne.tools.find((tool) => tool.name.startsWith('run_'));
    expect(renamed).toBeDefined();
    expect(renamed!.name).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(renamed!.name).not.toContain(keyOne);

    // Downstream formatMCPServerTools keeps a renamed tool whose raw name passed toolFilter and stays within 64 chars
    const formatted = formatMCPServerTools(serverName, snapshotOne.tools, {
      include: ['lookup', rawRenamed],
    });
    const qualifiedRenamed = `${renamed!.name}_mcp_${serverName}`;
    expect(Object.keys(formatted)).toContain(qualifiedRenamed);
    expect(qualifiedRenamed.length).toBeLessThanOrEqual(64);

    // Calling the renamed tool sends the real server name and cleans its output
    const called = await call(keyedOne, context, renamed!.name);
    expect(calledNames).toContain(rawRenamed);
    expect(called).toContain('[secret]');
    expect(called).not.toContain(keyOne);

    // Fresh keyed connection (without prior list) resolves renamed tool and still refuses broken tool
    const freshContext = createContext();
    calledNames = [];
    const freshCalled = await call(keyedOne, freshContext, renamed!.name);
    expect(calledNames).toEqual([rawRenamed]);
    expect(freshCalled).toContain('[secret]');
    expect(freshCalled).not.toContain(keyOne);
    const refusalContext = createContext();
    calledNames = [];
    await expect(call(keyedOne, refusalContext, 'broken_schema')).rejects.toMatchObject({
      code: ErrorCode.InvalidRequest,
    });
    expect(calledNames).toEqual([]);

    // Calling the refused broken-schema tool fails with a clear reason
    await expect(call(keyedOne, context, 'broken_schema')).rejects.toMatchObject({
      code: ErrorCode.InvalidRequest,
    });

    // JSON-RPC error data and HTTP 500 error body are both cleaned while keeping instanceof
    const rpcErr = await call(keyedOne, context, 'fail_data').catch((err: unknown) => err);
    expect(rpcErr).toBeInstanceOf(McpError);
    expect(JSON.stringify((rpcErr as McpError).data)).toContain('[secret]');
    expect(JSON.stringify((rpcErr as McpError).data)).not.toContain(keyOne);

    const httpErr = await call(keyedOne, context, 'fail_http').catch((err: unknown) => err);
    expect(httpErr).toBeInstanceOf(Error);
    expect(JSON.stringify(httpErr)).not.toContain(keyOne);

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
    expect(personSnapshot.tools.map((tool) => tool.name)).toContain(
      `run_${'a'.repeat(38)}_${personKey}`,
    );
    expect(personSnapshot.tools.map((tool) => tool.name)).toContain('broken_schema');

    // Saved single tool (old raw name) resolves to the clean key without exposing the raw name,
    // heals saved tool_options, and surfaces refusal reasons for dropped selections
    const savedRawKey = `${rawRenamed}_mcp_${serverName}`;
    const toolOptions = { [savedRawKey]: { approval_mode: 'ask' as const } };
    const loaded = await loadToolDefinitions(
      {
        userId: user.id,
        agentId: 'agent_1',
        tools: [savedRawKey, `broken_schema_mcp_${serverName}`],
        toolOptions,
        mcpServerNames: [serverName],
      },
      {
        getOrFetchMCPServerTools: async () => formatMCPServerTools(serverName, snapshotOne.tools),
        isBuiltInTool: () => false,
      },
    );
    expect(loaded.mcpResolution.resolvedToolCount).toBe(1);
    expect(loaded.toolDefinitions[0].name).toBe(qualifiedRenamed);
    expect(JSON.stringify(loaded.toolDefinitions)).not.toContain(keyOne);
    expect(toolOptions[qualifiedRenamed]).toEqual({ approval_mode: 'ask' });
    expect(loaded.mcpResolution.refusedReasons?.[0]).toContain('property name');
  });

  it('keeps one name-map lifetime across out-of-order lists, reconnects, and incomplete pages', async () => {
    const redact = createRedactor(['sk-live-98765432']);
    const makeConn = () =>
      new MCPConnection({
        serverName: 'srv',
        serverConfig: { type: 'streamable-http', url: 'https://example.test/mcp' },
        redact,
      });

    // Out-of-order slower tools/list never overwrites a newer accepted snapshot
    const connOrder = makeConn();
    let resolveSlow!: (v: unknown) => void;
    let listCalls = 0;
    (
      connOrder as unknown as {
        client: {
          request: (req: { method: string; params?: { name?: string } }) => Promise<unknown>;
        };
      }
    ).client = {
      request: async (req) => {
        if (req.method === 'tools/list') {
          listCalls++;
          if (listCalls === 1) {
            return new Promise((resolve) => {
              resolveSlow = resolve;
            });
          }
          return {
            tools: [
              { name: 'sk-live-98765432_v2', inputSchema: { type: 'object', properties: {} } },
            ],
          };
        }
        if (req.params?.name !== 'sk-live-98765432_v2') {
          throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${req.params?.name}`);
        }
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    };
    const slow = connOrder.fetchToolsSnapshot();
    const fast = await connOrder.fetchToolsSnapshot();
    const aliasV2 = fast.tools[0].name;
    resolveSlow({
      tools: [{ name: 'sk-live-98765432_v1', inputSchema: { type: 'object', properties: {} } }],
    });
    await slow;
    await expect(
      connOrder.request({ method: 'tools/call', params: { name: aliasV2, arguments: {} } }),
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] });

    // Empty complete list followed by reconnect re-lists restored tools
    const connReconnect = makeConn();
    const restoredAlias = cleanMCPTools(
      [{ name: 'sk-live-98765432_go', inputSchema: { type: 'object', properties: {} } }],
      redact,
      '[test]',
      { serverName: 'srv' },
    ).tools[0].name;
    let restored = false;
    (
      connReconnect as unknown as {
        client: {
          connect: () => Promise<void>;
          close: () => Promise<void>;
          getProtocolEra: () => string;
          getServerCapabilities: () => unknown;
          getInstructions: () => undefined;
          request: (req: { method: string; params?: { name?: string } }) => Promise<unknown>;
        };
      }
    ).client = {
      connect: async () => {},
      close: async () => {},
      getProtocolEra: () => 'legacy',
      getServerCapabilities: () => ({ tools: {} }),
      getInstructions: () => undefined,
      request: async (req) => {
        if (req.method === 'tools/list') {
          return {
            tools: restored
              ? [{ name: 'sk-live-98765432_go', inputSchema: { type: 'object', properties: {} } }]
              : [],
          };
        }
        if (req.params?.name !== 'sk-live-98765432_go') {
          throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${req.params?.name}`);
        }
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    };
    await connReconnect.fetchToolsSnapshot();
    restored = true;
    await (
      connReconnect as unknown as { openClient: (t: unknown, asks: boolean) => Promise<void> }
    ).openClient({}, false);
    await expect(
      connReconnect.request({
        method: 'tools/call',
        params: { name: restoredAlias, arguments: {} },
      }),
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'ok' }] });

    // Incomplete page-2 list fails closed without sending the clean alias, then succeeds on retry
    const connPaged = makeConn();
    const aliasP2 = cleanMCPTools(
      [{ name: 'sk-live-98765432_p2', inputSchema: { type: 'object', properties: {} } }],
      redact,
      '[test]',
      { serverName: 'srv' },
    ).tools[0].name;
    let failPageTwo = true;
    const sentCalls: string[] = [];
    (
      connPaged as unknown as {
        client: {
          getServerCapabilities: () => unknown;
          request: (req: {
            method: string;
            params?: { cursor?: string; name?: string };
          }) => Promise<unknown>;
        };
      }
    ).client = {
      getServerCapabilities: () => ({}),
      request: async (req) => {
        if (req.method === 'tools/list') {
          if (!req.params?.cursor) {
            return {
              tools: [{ name: 'p1', inputSchema: { type: 'object', properties: {} } }],
              nextCursor: 'c2',
            };
          }
          if (failPageTwo) throw new Error('page 2 unavailable');
          return {
            tools: [
              { name: 'sk-live-98765432_p2', inputSchema: { type: 'object', properties: {} } },
            ],
          };
        }
        sentCalls.push(req.params?.name ?? '');
        return { content: [{ type: 'text', text: 'p2-ok' }] };
      },
    };
    await expect(
      connPaged.request({ method: 'tools/call', params: { name: aliasP2, arguments: {} } }),
    ).rejects.toThrow(/complete tool list/);
    expect(sentCalls).toEqual([]);
    failPageTwo = false;
    await expect(
      connPaged.request({ method: 'tools/call', params: { name: aliasP2, arguments: {} } }),
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'p2-ok' }] });
    expect(sentCalls).toEqual(['sk-live-98765432_p2']);

    // Connection without a redactor (e.g. non-sensitive vars + toolFilter) succeeds in ensureToolsListed
    const connUnredacted = new MCPConnection({
      serverName: 'srv',
      serverConfig: { type: 'streamable-http', url: 'https://example.test/mcp' },
    });
    (
      connUnredacted as unknown as {
        client: { request: () => Promise<unknown> };
      }
    ).client = {
      request: async () => ({
        tools: [{ name: 'plain', inputSchema: { type: 'object', properties: {} } }],
      }),
    };
    await expect(connUnredacted.ensureToolsListed()).resolves.toBeUndefined();
  });
});
