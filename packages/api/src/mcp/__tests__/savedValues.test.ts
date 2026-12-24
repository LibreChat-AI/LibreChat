import { z } from 'zod';
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { IUser, IPluginAuth, PluginAuthMethods } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { ParsedServerConfig, RequestScopedMCPConnectionStore } from '~/mcp/types';
import type { ConnectionsRepository } from '~/mcp/ConnectionsRepository';
import type { FlowStateManager } from '~/flow/manager';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import { createMCPRequestContext, cleanupMCPRequestContext } from '~/mcp/request';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { MCPConnection } from '~/mcp/connection';
import { MCPManager } from '~/mcp/MCPManager';

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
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

jest.mock('~/auth/domain', () => ({ isMCPDomainAllowed: jest.fn(async () => true) }));

jest.mock('~/crypto/credentials', () => ({
  decryptCredential: jest.fn(async (value: string) => value),
}));

const SERVER = 'notes';
const user = { id: 'saved-values-user', role: 'USER' } as unknown as IUser;
const flowManager = {} as FlowStateManager<MCPOAuthTokens | null>;

describe('saved values of an MCP server', () => {
  let http: Server;
  let url: string;
  let manager: MCPManager;
  /** The key each `tools/call` reached the server with, from its URL and from its header. */
  let calls: { url: string | null; header: string | undefined }[];
  let saved: Record<string, string>;
  let findPluginAuthsByKeys: PluginAuthMethods['findPluginAuthsByKeys'];

  beforeEach(async () => {
    calls = [];
    saved = {};
    findPluginAuthsByKeys = async ({ userId, pluginKeys }) =>
      Object.entries(saved).map(
        ([authField, value]) =>
          ({ userId, authField, value, pluginKey: pluginKeys[0] }) as IPluginAuth,
      );
    http = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk as Buffer);
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      if (body?.method === 'tools/call') {
        calls.push({
          url: new URL(req.url ?? '', 'http://localhost').searchParams.get('key'),
          header: req.headers['x-key'] as string | undefined,
        });
      }
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const mcp = new McpServer({ name: SERVER, version: '1.0.0' });
      mcp.tool('echo', 'Echo', { value: z.string() }, async ({ value }) => ({
        content: [{ type: 'text', text: value }],
      }));
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp?key={{KEY}}`;

    jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      isAppServerConfig: jest.fn().mockResolvedValue(false),
      isHiddenFromPrincipal: jest.fn().mockResolvedValue(false),
      resolveAllowlists: jest.fn(async () => ({
        allowedDomains: null,
        allowedAddresses: null,
        useSSRFProtection: false,
      })),
    } as unknown as MCPServersRegistry);
    manager = new MCPManager();
    manager.appConnections = {
      has: jest.fn(async () => false),
      getConnectionCount: jest.fn(() => 0),
    } as unknown as ConnectionsRepository;
  });

  afterEach(async () => {
    await manager.disconnectUserConnections(user.id);
    MCPConnection.clearCooldown(SERVER);
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
  });

  const config = (headers: Record<string, string> = {}): ParsedServerConfig => ({
    type: 'streamable-http',
    url,
    source: 'yaml',
    requiresOAuth: false,
    initTimeout: 5000,
    headers: { 'X-Key': '{{KEY}}', ...headers },
    customUserVars: { KEY: { title: 'Key', description: 'Your key' } },
  });

  /** A call from a turn that started while `started` was saved. */
  const call = (
    started: Record<string, string>,
    serverConfig = config(),
    requestScopedConnections?: RequestScopedMCPConnectionStore,
  ) =>
    manager.callTool({
      user,
      serverName: SERVER,
      serverConfig,
      toolName: 'echo',
      provider: 'openai',
      toolArguments: { value: 'hi' },
      customUserVars: started,
      findPluginAuthsByKeys,
      requestBody: { messageId: 'message-1' },
      requestScopedConnections,
      flowManager,
    });

  it('uses a changed value for the next call of a running turn, on every part of the request', async () => {
    saved = { KEY: 'first' };
    await call({ KEY: 'first' });
    saved = { KEY: 'second' };
    await call({ KEY: 'first' });

    expect(calls).toEqual([
      { url: 'first', header: 'first' },
      { url: 'second', header: 'second' },
    ]);
  });

  it('replaces a connection the turn shares between its calls', async () => {
    const context = createMCPRequestContext();
    const scoped = config({ 'X-Message': '{{LIBRECHAT_BODY_MESSAGEID}}' });
    try {
      saved = { KEY: 'first' };
      await call({ KEY: 'first' }, scoped, context);
      saved = { KEY: 'second' };
      await call({ KEY: 'first' }, scoped, context);
    } finally {
      await cleanupMCPRequestContext(context);
    }

    expect(calls.map((sent) => sent.url)).toEqual(['first', 'second']);
  });

  it('serves parallel calls that follow a change from one replacement', async () => {
    saved = { KEY: 'first' };
    await call({ KEY: 'first' });
    saved = { KEY: 'second' };
    await Promise.all([1, 2, 3, 4].map(() => call({ KEY: 'first' })));

    expect(calls.slice(1).map((sent) => sent.url)).toEqual(Array(4).fill('second'));
  });

  it('keeps the open connection while the values stay the same', async () => {
    saved = { KEY: 'first' };
    await call({ KEY: 'first' });
    const opened = manager.getUserConnections(user.id)?.get(SERVER);
    await call({ KEY: 'first' });

    expect(opened).toBeDefined();
    expect(manager.getUserConnections(user.id)?.get(SERVER)).toBe(opened);
  });

  it('sends nothing once a required value is deleted', async () => {
    saved = { KEY: 'first' };
    await call({ KEY: 'first' });
    saved = {};

    await expect(call({ KEY: 'first' })).rejects.toThrow('[KEY] which are not set');
    expect(calls).toHaveLength(1);
  });

  it('calls without an optional value until one is saved, and again after it is deleted', async () => {
    const optional = {
      ...config(),
      customUserVars: { KEY: { title: 'Key', description: 'Your key', optional: true } },
    };
    await call({}, optional);
    saved = { KEY: 'mine' };
    await call({}, optional);
    saved = {};
    await call({ KEY: 'mine' }, optional);

    expect(calls).toEqual([
      { url: '', header: undefined },
      { url: 'mine', header: 'mine' },
      { url: '', header: undefined },
    ]);
  });

  it('fails the call when the values cannot be read, without the cause', async () => {
    saved = { KEY: 'first' };
    await call({ KEY: 'first' });
    findPluginAuthsByKeys = async () => {
      throw new Error('connection to db-internal refused');
    };

    const failure = await call({ KEY: 'first' }).catch((error: Error) => error);
    expect(failure).toMatchObject({ message: expect.stringContaining('could not be read') });
    expect((failure as Error).message).not.toContain('db-internal');
    expect(calls).toHaveLength(1);
  });

  it('does not hand a connection being opened with other values to a waiting caller', async () => {
    const open = (KEY: string) =>
      manager.getUserConnection({
        user,
        serverName: SERVER,
        serverConfig: config(),
        customUserVars: { KEY },
        flowManager,
      });
    const [first, second] = await Promise.all([open('first'), open('second')]);

    expect(second).not.toBe(first);
    expect(manager.getUserConnections(user.id)?.get(SERVER)).toBe(second);
  });
});
