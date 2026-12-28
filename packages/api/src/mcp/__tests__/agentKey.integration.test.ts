import * as http from 'http';
import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMethods, createModels } from '@librechat/data-schemas';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { ProgressCallback } from '@modelcontextprotocol/client';
import type { IPluginAuth, IUser } from '@librechat/data-schemas';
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
import { encryptCredential } from '~/crypto/credentials';
import { withOwnAccessCheck } from '~/agents/ownAccess';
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

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  db = createMethods(mongoose);
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  web = http.createServer(async (req, res) => {
    const key = String(req.headers['x-key']);
    seen.add(key);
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
  web.closeAllConnections();
  await new Promise((resolve) => web.close(resolve));
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  seen = new Set();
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
  manager = new MCPManager(undefined, undefined, undefined, createServerKeyReader(db));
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
  saved: IPluginAuth[] = [],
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
    findPluginAuthsByKeys: async () => saved,
  });
  return JSON.stringify(result);
}

/** Runs the work as a run whose answer others can read, which is refused its person's access. */
const inPublicRun = (work: () => Promise<void>) =>
  new Promise<void>((resolve, reject) =>
    withOwnAccessCheck({ allow: async () => false }, () => void work().then(resolve, reject)),
  );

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

  it('is reached in a run that others can read, which is not asked about the person', async () => {
    await save('agent_1', 'made-up-key-one');
    await inPublicRun(async () => {
      await expect(call(bind('agent_1'), createContext())).resolves.toContain('length=15');
    });
    expect(seen).toEqual(new Set(['made-up-key-one']));
  });

  it('takes nothing of the person in such a run once the choice is switched off', async () => {
    await save('agent_1', 'made-up-key-one');
    await inPublicRun(async () => {
      const context = createContext();
      await call(bind('agent_1'), context);
      await db.deleteAgentSecret({ agentId: 'agent_1', name: 'FILES_KEY' });
      seen.clear();
      await expect(call(bind('agent_1'), context)).rejects.toMatchObject({ code: 'key_needed' });
      /** An agent that is read after the change takes the person's value, which this run may not. */
      const own = {
        userId: user.id,
        pluginKey: `mcp_${serverName}`,
        authField: 'KEY',
        value: await encryptCredential(personKey),
      } as IPluginAuth;
      await expect(call(config, context, 'whoami', undefined, [own])).rejects.toThrow(
        'could not be read',
      );
    });
    expect(seen.size).toBe(0);
  });
});
