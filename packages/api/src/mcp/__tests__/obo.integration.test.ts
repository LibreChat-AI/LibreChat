import * as http from 'http';
import { randomUUID } from 'crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'net';
import type { OboTokenResolver } from '~/mcp/oauth/obo';
import type { FlowStateManager } from '~/flow/manager';
import type { ParsedServerConfig } from '~/mcp/types';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { ConnectionsRepository } from '~/mcp/ConnectionsRepository';
import { toMCPToolCallError } from '~/mcp/failure';
import { MCPConnection } from '~/mcp/connection';
import { MCPManager } from '~/mcp/MCPManager';

/** Every call checks the connection first, as one does that comes a minute after the last. */
jest.mock('~/mcp/mcpConfig', () => {
  const { mcpConfig } = jest.requireActual('~/mcp/mcpConfig');
  return { mcpConfig: { ...mcpConfig, CONNECTION_CHECK_TTL: 0 } };
});

const serverName = 'company';
const user = { id: 'person', role: 'USER', provider: 'openid', openidId: 'subject' } as IUser;
const flowManager = {} as FlowStateManager<MCPOAuthTokens | null>;
const signIn = async () => ({ access_token: 'sign-in', expires_at: Date.now() / 1000 + 3600 });

let web: http.Server;
let config: ParsedServerConfig;
let manager: MCPManager;
let sessions: Map<string, StreamableHTTPServerTransport>;
/** The tokens the server takes. */
let taken: Set<string>;
/** Whether it lists its tools to anybody. */
let isPublic: boolean;
/** The authorization of every request, in order. */
let bearers: (string | undefined)[];
let exchanged: number;

/** Makes a new token when it may not use the last one, as the exchange of the host does. */
const exchange = jest.fn<ReturnType<OboTokenResolver>, Parameters<OboTokenResolver>>(
  async (_user, _token, _scopes, fromCache) => {
    if (!fromCache || exchanged === 0) exchanged += 1;
    return { access_token: `token-${exchanged}`, expires_in: 3600 };
  },
);

beforeAll(async () => {
  web = http.createServer(async (req, res) => {
    const { authorization } = req.headers;
    bearers.push(authorization);
    const isTaken = taken.has(authorization?.replace('Bearer ', '') ?? '');
    if (!isTaken && !(isPublic && !authorization)) {
      req.resume();
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer error="invalid_token"' }).end();
      return;
    }
    const id = req.headers['mcp-session-id'];
    let transport = typeof id === 'string' ? sessions.get(id) : undefined;
    if (!transport) {
      const created = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (session) => void sessions.set(session, created),
      });
      const server = new McpServer({ name: serverName, version: '0.0.1' });
      server.registerTool('whoami', { description: 'Who calls' }, async () => ({
        content: [{ type: 'text', text: 'you' }],
      }));
      await server.connect(created);
      transport = created;
    }
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  web.closeAllConnections();
  await new Promise((resolve) => web.close(resolve));
});

beforeEach(() => {
  sessions = new Map();
  taken = new Set(['token-1']);
  isPublic = false;
  bearers = [];
  exchanged = 0;
  exchange.mockClear();
  const host = `127.0.0.1:${(web.address() as AddressInfo).port}`;
  config = {
    type: 'streamable-http',
    url: `http://${host}/mcp`,
    source: 'yaml',
    requiresOAuth: false,
    obo: { scopes: 'api://company/.default' },
  };
  manager = new MCPManager();
  manager.appConnections = {
    has: jest.fn(async () => false),
    getConnectionCount: jest.fn(() => 0),
  } as unknown as ConnectionsRepository;
  jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
    isAppServerConfig: async () => false,
    isHiddenFromPrincipal: async () => false,
    getServerConfig: async () => config,
    resolveAllowlists: async () => ({
      allowedDomains: null,
      allowedAddresses: [host],
      useSSRFProtection: false,
    }),
  } as unknown as MCPServersRegistry);
});

afterEach(async () => {
  await manager.disconnectUserConnections(user.id);
  await Promise.all([...sessions.values()].map((transport) => transport.close()));
  MCPConnection.clearCooldown(serverName);
  jest.restoreAllMocks();
});

const shared = {
  user,
  serverName,
  flowManager,
  oboTokenResolver: exchange,
  upstreamTokenProvider: signIn,
};
const call = () =>
  manager.callTool({
    ...shared,
    serverConfig: config,
    toolName: 'whoami',
    provider: 'openai',
    toolArguments: {},
  });
const forced = () => exchange.mock.calls.filter(([, , , fromCache]) => fromCache === false);

describe('a server that stops taking the token between two calls', () => {
  it('gets a new one when the connection check finds out', async () => {
    await expect(call()).resolves.toBeDefined();
    expect(forced()).toHaveLength(0);

    taken = new Set(['token-2']);
    await expect(call()).resolves.toBeDefined();
    expect(forced()).toHaveLength(1);
    expect(bearers[bearers.length - 1]).toBe('Bearer token-2');
  });

  it('is asked once more and not again when it takes no token at all', async () => {
    await call();
    taken = new Set();
    const error = await call().catch((failure: unknown) => failure);
    expect(forced()).toHaveLength(1);
    expect(
      toMCPToolCallError({ error, serverName, toolName: 'whoami', serverConfig: config }),
    ).toMatchObject({ message: expect.stringContaining('did not accept the sign-in') });
  });
});

describe('the tools of a server that lists them to anybody', () => {
  const list = () => manager.discoverServerTools({ ...shared, serverConfig: config });

  it('are listed with the token of the person', async () => {
    isPublic = true;
    await expect(list()).resolves.toMatchObject({ tools: [{ name: 'whoami' }] });
    expect(bearers).not.toContain(undefined);
  });

  it.each([
    ['no token can be made', async () => exchange.mockRejectedValueOnce(new Error('refused'))],
    ['the server does not take the token', async () => void (taken = new Set())],
  ])('are not listed without it when %s', async (_case, prepare) => {
    isPublic = true;
    await prepare();
    await expect(list()).resolves.toMatchObject({ tools: null, oauthRequired: false });
    expect(bearers).not.toContain(undefined);
  });
});
