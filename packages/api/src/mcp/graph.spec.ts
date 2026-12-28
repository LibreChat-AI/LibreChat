import * as http from 'http';
import { randomUUID } from 'crypto';
import { logger } from '@librechat/data-schemas';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'net';
import type { GraphTokenResolver } from '~/utils/graph';
import type { FlowStateManager } from '~/flow/manager';
import type { ParsedServerConfig } from '~/mcp/types';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import { MCPServerInspector } from '~/mcp/registry/MCPServerInspector';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { ConnectionsRepository } from '~/mcp/ConnectionsRepository';
import { MCPManager } from '~/mcp/MCPManager';

const PLACEHOLDER = '{{LIBRECHAT_GRAPH_ACCESS_TOKEN}}';
const LATER = 4102444800;
const flowManager = {} as FlowStateManager<MCPOAuthTokens | null>;

function createMcp(): McpServer {
  const mcp = new McpServer({ name: 'graph-test', version: '0.0.1' });
  mcp.tool('ping', 'Answers', {}, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
  return mcp;
}

/** A server that takes a request with or without a token, and keeps what it has received. */
async function startServer() {
  const received: string[] = [];
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const streams = new Map<string, SSEServerTransport>();
  const server = http.createServer(async (req, res) => {
    received.push(`${req.url} ${JSON.stringify(req.headers)}`);
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/sse') {
      const transport = new SSEServerTransport('/messages', res);
      streams.set(transport.sessionId, transport);
      return createMcp().connect(transport);
    }
    if (url.pathname === '/messages') {
      return streams.get(url.searchParams.get('sessionId') ?? '')?.handlePostMessage(req, res);
    }
    const known = sessions.get(String(req.headers['mcp-session-id']));
    const transport =
      known ?? new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
    if (!known) await createMcp().connect(transport);
    await transport.handleRequest(req, res);
    if (transport.sessionId) sessions.set(transport.sessionId, transport);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    received,
    host: `127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

type Call = Parameters<MCPManager['callTool']>[0];

describe('a chat with a server that asks for a token of Microsoft Graph', () => {
  const byHeader = { headers: { 'X-Graph': `Bearer ${PLACEHOLDER}`, 'X-Other': 'stays' } };
  const company = {
    id: 'graph-user',
    role: 'USER',
    provider: 'openid',
    openidId: 'subject',
    federatedTokens: { access_token: 'sign-in', refresh_token: 'renew', expires_at: LATER },
  } as unknown as IUser;
  const password = { id: 'graph-user', role: 'USER', provider: 'local' } as unknown as IUser;
  const make = jest.fn<ReturnType<GraphTokenResolver>, Parameters<GraphTokenResolver>>();
  let server: Awaited<ReturnType<typeof startServer>>;
  let config: Record<string, unknown>;
  let serverName: string;
  let manager: MCPManager;

  const serverConfig = () =>
    ({
      type: 'streamable-http',
      url: `http://${server.host}/mcp`,
      source: 'yaml',
      requiresOAuth: false,
      initTimeout: 2_000,
      ...config,
    }) as unknown as ParsedServerConfig;
  const call = (user: IUser, options: Partial<Call> = {}) =>
    manager.callTool({
      user,
      serverName,
      flowManager,
      toolName: 'ping',
      provider: 'openai',
      graphTokenResolver: make,
      serverConfig: serverConfig(),
      ...options,
    });

  beforeEach(async () => {
    server = await startServer();
    config = byHeader;
    serverName = `graph-${randomUUID()}`;
    make.mockReset();
    make.mockImplementation(async (_user, signIn) => ({
      access_token: `graph.${signIn}`,
      token_type: 'Bearer',
      expires_in: 3_600,
      scope: '',
    }));
    manager = new MCPManager();
    manager.appConnections = {
      has: async () => false,
      getConnectionCount: () => 0,
    } as unknown as ConnectionsRepository;
    jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      isAppServerConfig: async () => false,
      isHiddenFromPrincipal: async () => false,
      getServerConfig: async () => serverConfig(),
      resolveAllowlists: async () => ({
        allowedDomains: null,
        allowedAddresses: [server.host],
        useSSRFProtection: true,
      }),
    } as unknown as MCPServersRegistry);
  });

  afterEach(async () => {
    await manager.disconnectUserConnections(company.id);
    await server.close();
    jest.restoreAllMocks();
    /** What a plugin has written goes out as it is. */
    const isLiteral = config.source === 'plugin';
    if (!isLiteral && server.received.some((entry) => entry.includes('LIBRECHAT_GRAPH'))) {
      throw new Error('The server has received the placeholder.');
    }
  });

  const transports = [
    ['HTTP', {}],
    ['SSE', { type: 'sse', path: 'sse' }],
  ] as const;
  const use = (transport: { type?: string; path?: string }) => {
    config = {
      ...byHeader,
      ...(transport.type && { type: transport.type }),
      ...(transport.path && { url: `http://${server.host}/${transport.path}` }),
    };
  };

  it.each(transports)('sends the token with every request, over %s', async (_name, transport) => {
    use(transport);
    await call(company);
    expect(server.received.length).toBeGreaterThan(1);
    for (const entry of server.received) {
      expect(entry).toContain('"x-graph":"Bearer graph.sign-in"');
    }
  });

  it.each(transports)(
    'leaves the header out for a password account and goes on, over %s',
    async (_name, transport) => {
      use(transport);
      expect(JSON.stringify(await call(password))).toContain('pong');
      expect(server.received.length).toBeGreaterThan(1);
      for (const entry of server.received) {
        expect(entry).not.toContain('x-graph');
        expect(entry).toContain('"x-other":"stays"');
      }
      expect(make).not.toHaveBeenCalled();
    },
  );

  const signedOut = { ...company, federatedTokens: undefined } as unknown as IUser;
  const old = {
    ...company,
    federatedTokens: { access_token: 'old', refresh_token: 'renew', expires_at: 1 },
  } as unknown as IUser;
  const failing = (error: object) => () =>
    Promise.reject(Object.assign(new Error('Said by the provider: sign-in'), error));
  const again = /sign in again/;

  describe.each<[string, IUser, Partial<Call>, RegExp]>([
    ['has no sign-in', signedOut, {}, again],
    ['has an old sign-in', old, {}, again],
    ['has a session that ended', company, { upstreamTokenProvider: failing({}) }, again],
    ['is refused a token', company, { graphTokenResolver: failing({ status: 400 }) }, again],
    ['gets an outage', company, { graphTokenResolver: failing({ status: 503 }) }, /retry/],
    ['is where nothing makes a token', company, { graphTokenResolver: undefined }, again],
  ])('when a person with a company account %s', (_what, user, options, message) => {
    it('sends nothing, and says what to do', async () => {
      const written: string[] = [];
      for (const level of ['error', 'warn'] as const) {
        jest.spyOn(logger, level).mockImplementation((...entry: unknown[]) => {
          written.push(entry.map((part) => JSON.stringify(part) + String(part)).join(' '));
          return logger;
        });
      }
      await expect(call(user, options)).rejects.toThrow(message);
      expect(server.received).toEqual([]);
      expect(written.filter((entry) => entry.includes('Said by the provider'))).toEqual([]);
    });

    it('sends nothing over a connection that is open', async () => {
      await call(company);
      const before = server.received.filter((entry) => entry.includes('/mcp')).length;
      await expect(call(user, options)).rejects.toThrow(message);
      expect(server.received).toHaveLength(before);
    });
  });

  it('gives a new sign-in of the session preference over the one of the request', async () => {
    await call(old, {
      upstreamTokenProvider: async () => ({ access_token: 'renewed', expires_at: LATER }),
    });
    expect(server.received[0]).toContain('"x-graph":"Bearer graph.renewed"');
    expect(make.mock.calls.every(([, signIn]) => signIn === 'renewed')).toBe(true);
  });

  it('asks the host of a run without a session, and else takes the sign-in of the run', async () => {
    const asked: unknown[] = [];
    await call(company, {
      upstreamTokenProviderResolver: ({ target } = {}) => {
        asked.push(target?.mcpServer);
        return async () => ({ access_token: 'of-the-host', expires_at: LATER });
      },
    });
    expect(asked).toContain(serverName);
    expect(server.received[0]).toContain('"x-graph":"Bearer graph.of-the-host"');
    serverName = `graph-${randomUUID()}`;
    server.received.length = 0;
    await call(company, { upstreamTokenProviderResolver: () => undefined });
    expect(server.received[0]).toContain('"x-graph":"Bearer graph.sign-in"');
  });

  it('stops for a password account when the token belongs in the address', async () => {
    config = { url: `http://${server.host}/mcp?token=${PLACEHOLDER}` };
    await expect(call(password)).rejects.toThrow(again);
    expect(server.received).toEqual([]);
    await call(company);
    expect(server.received[0]).toContain('/mcp?token=graph.sign-in');
  });

  it('keeps to the same rule when it only lists the tools', async () => {
    const list = (user: IUser) =>
      manager.discoverServerTools({ user, serverName, flowManager, graphTokenResolver: make });
    await expect(list(signedOut)).rejects.toThrow(again);
    expect(server.received).toEqual([]);
    expect((await list(password)).tools).toHaveLength(1);
    expect(server.received.some((entry) => entry.includes('x-graph'))).toBe(false);
  });

  it.each([
    ['headers', 0],
    ['requestHeaders', 1],
  ])('starts without a person and still gives each one a token, for %s', async (field, tools) => {
    config = { [field]: byHeader.headers };
    const started = await MCPServerInspector.inspect(serverName, serverConfig(), undefined, null, [
      server.host,
    ]);
    expect(started.inspectionFailed).toBeUndefined();
    expect(Object.keys(started.toolFunctions ?? {})).toHaveLength(tools);
    /** No connection is shared. Each person gets their own. */
    expect(await new ConnectionsRepository().get(serverName)).toBeNull();
    expect(server.received.some((entry) => entry.includes('x-graph'))).toBe(false);
    server.received.length = 0;

    expect(JSON.stringify(await call(company, { serverConfig: started }))).toContain('pong');
    for (const entry of server.received) {
      expect(entry).toContain('"x-graph":"Bearer graph.sign-in"');
    }
  });

  it('makes no token for the server of a plugin', async () => {
    config = { source: 'plugin', headers: { 'X-Graph': PLACEHOLDER } };
    await call(company);
    expect(server.received.filter((entry) => entry.includes('sign-in'))).toEqual([]);
    expect(make).not.toHaveBeenCalled();
  });
});
