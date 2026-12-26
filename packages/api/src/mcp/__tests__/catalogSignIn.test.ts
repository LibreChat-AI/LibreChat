/** Real-SDK coverage for listing the tools of servers the person has not signed in to. */
import { Keyv } from 'keyv';
import http from 'node:http';
import { logger } from '@librechat/data-schemas';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { ParsedServerConfig, ToolDiscoveryOptions } from '../types';
import type { MCPOAuthTokens } from '../oauth';
import { MCPServerCatalogRecoveryTracker, loadMCPServerCatalogs } from '../catalog/recovery';
import { MCPServersRegistry } from '../registry/MCPServersRegistry';
import { InMemoryTokenStore } from './helpers/oauthTestServer';
import { FlowStateManager } from '~/flow/manager';
import { MCPTokenStorage } from '../oauth';
import { MCPManager } from '../MCPManager';

jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ||= 'c'.repeat(64);
  return {
    ...jest.requireActual('@librechat/data-schemas'),
    logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  };
});
jest.mock('../registry/MCPServersRegistry', () => ({
  MCPServersRegistry: { getInstance: jest.fn() },
}));

jest.setTimeout(30_000);

/** What a server answers to a request without a good bearer. */
type Anonymous = 'challenge' | 'lists' | 'lists-challenge' | 'ping-challenge' | number;

describe('listing tools of servers that offer a sign-in', () => {
  let listener: http.Server;
  let base: string;
  let anonymous: Record<string, Anonymous>;
  let requests: Record<string, string[]>;
  let tokenReplies: Record<string, number>;
  let tokenErrors: Record<string, { error: string; error_description?: string }>;
  let store: InMemoryTokenStore;
  let tokenMethods: NonNullable<ToolDiscoveryOptions['tokenMethods']>;

  beforeAll(async () => {
    listener = http.createServer(async (req, res) => {
      const [, name, part] = new URL(req.url ?? '/', 'http://localhost').pathname.split('/');
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString();
      if (part === 'token') {
        (requests[name] ??= []).push('token');
        const status = tokenReplies[name] ?? 200;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(
            status === 200
              ? { access_token: 'good', token_type: 'Bearer', expires_in: 3600 }
              : (tokenErrors[name] ?? { error: 'invalid_grant' }),
          ),
        );
        return;
      }
      if (part !== 'mcp') {
        res.writeHead(404).end();
        return;
      }
      const body = req.method === 'POST' ? JSON.parse(raw) : undefined;
      (requests[name] ??= []).push(body?.method ?? req.method);
      const reply = anonymous[name];
      const refused =
        req.headers.authorization !== 'Bearer good' &&
        reply !== 'lists' &&
        !(reply === 'lists-challenge' && body?.method !== 'tools/list') &&
        !(reply === 'ping-challenge' && body?.method !== 'ping');
      if (refused) {
        const status = typeof reply === 'number' ? reply : 401;
        res.writeHead(status, status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}).end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      const server = new Server({ name, version: '1.0.0' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: 'read', inputSchema: { type: 'object' as const } }],
      }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      res.on('close', () => void server.close());
      await transport.handleRequest(req, res, body);
    });
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    listener.closeAllConnections();
    await new Promise((resolve) => listener.close(resolve));
  });

  let manager: MCPManager;
  let discovery: Partial<ToolDiscoveryOptions>;
  let flowManager: FlowStateManager<MCPOAuthTokens | null>;

  beforeEach(() => {
    jest.clearAllMocks();
    anonymous = {};
    requests = {};
    tokenReplies = {};
    tokenErrors = {};
    discovery = {};
    flowManager = new FlowStateManager<MCPOAuthTokens | null>(new Keyv(), {
      ttl: 60_000,
      ci: true,
    });
    store = new InMemoryTokenStore();
    tokenMethods = store as unknown as typeof tokenMethods;
    (MCPServersRegistry.getInstance as jest.Mock).mockReturnValue({
      isAppServerConfig: jest.fn().mockResolvedValue(false),
      getServerConfig: jest.fn(
        async (name: string, _user: string, servers: Record<string, ParsedServerConfig>) =>
          servers?.[name],
      ),
      resolveAllowlists: jest.fn().mockResolvedValue({
        allowedDomains: null,
        allowedAddresses: [base.replace('http://', '')],
        useSSRFProtection: false,
        mcpApps: { enabled: false },
      }),
    });
    manager = new (MCPManager as unknown as new () => MCPManager)();
  });

  const person = (id = 'ada') => ({ id: id, role: 'USER' }) as IUser;

  const server = (
    name: string,
    reply: Anonymous,
    overrides: Partial<ParsedServerConfig> = {},
  ): { serverName: string; serverConfig: ParsedServerConfig } => {
    anonymous[name] = reply;
    return {
      serverName: name,
      serverConfig: {
        type: 'streamable-http',
        url: `${base}/${name}/mcp`,
        source: 'yaml',
        requiresOAuth: true,
        ...overrides,
      } as ParsedServerConfig,
    };
  };

  type Listed = ReturnType<typeof server>;

  const signIn = (
    user: IUser,
    { serverName, serverConfig }: Listed,
    tokens: { access?: string; expiresIn?: number; refresh?: string; url?: string } = {},
  ) =>
    MCPTokenStorage.storeTokens({
      ...store,
      userId: user.id,
      serverName,
      tokens: {
        access_token: tokens.access ?? 'good',
        token_type: 'Bearer',
        expires_in: tokens.expiresIn ?? 3600,
        ...(tokens.refresh && { refresh_token: tokens.refresh }),
      },
      clientInfo: { client_id: 'made-up' },
      metadata: {
        server_url: tokens.url ?? (serverConfig as { url: string }).url,
        token_endpoint: `${base}/${serverName}/token`,
        client_source: 'dynamic',
      },
    });

  /** A fresh tracker stands for another person's page, a restart of the retry window or a new tab. */
  const list = async (
    user: IUser,
    servers: Listed[],
    recoveryTracker = new MCPServerCatalogRecoveryTracker(),
    userVars: Record<string, Record<string, string>> = {},
    recoveryPolicy?: { reauthRetryMs: number },
  ) => {
    const result = await loadMCPServerCatalogs(
      { user, servers, recoveryPolicy },
      {
        recoveryTracker,
        getCachedServerTools: async () => null,
        cacheServerTools: async () => undefined,
        getServerToolFunctionsSnapshot: async () => ({ tools: null }),
        loadUserMCPAuthMap: async () => userVars,
        getRecoveryGeneration: async () => 'generation-1',
        formatServerTools: () => ({}),
        discoverServerTools: (options) =>
          manager.discoverServerTools({ ...options, ...discovery, flowManager, tokenMethods }),
      },
    );
    return {
      tools: [...result.serverTools.keys()],
      needsSignIn: [...result.reauthRequiredServers],
    };
  };

  const loud = () => [
    ...(logger.warn as jest.Mock).mock.calls,
    ...(logger.error as jest.Mock).mock.calls,
  ];

  it.each([0, 1, 30, 100])(
    'asks each of %i servers once whether it lists without a sign-in',
    async (count) => {
      const servers = Array.from({ length: count }, (_, i) => server(`s${i}`, 'challenge'));
      const first = await list(person(), servers);
      expect(first).toEqual({ tools: [], needsSignIn: servers.map((entry) => entry.serverName) });
      expect(Object.values(requests).every((made) => made.length === 1)).toBe(true);

      requests = {};
      const again = await list(person(), servers);
      const colleague = await list(person('bob'), servers);

      expect(requests).toEqual({});
      expect(again).toEqual(first);
      expect(colleague).toEqual(first);
      expect(loud()).toEqual([]);
    },
  );

  it.each<[string, Parameters<typeof signIn>[2], { made: string[]; lists: boolean }]>([
    ['is valid', {}, { made: ['initialize', 'tools/list'], lists: true }],
    [
      'expired but can be refreshed',
      { access: 'old', expiresIn: -60, refresh: 'renew' },
      { made: ['token', 'initialize', 'tools/list'], lists: true },
    ],
    ['expired without a refresh token', { expiresIn: -60 }, { made: [], lists: false }],
    [
      'was made for an older address',
      { url: 'https://old.example.com/mcp' },
      { made: [], lists: false },
    ],
  ])('lists tools only where the stored sign-in %s', async (_label, tokens, { made, lists }) => {
    const entry = server('stored', 'challenge');
    await list(person('stranger'), [entry]);
    await signIn(person(), entry, tokens);
    requests = {};

    const listed = await list(person(), [entry]);

    const reached = (requests[entry.serverName] ?? []).filter((method) =>
      ['token', 'initialize', 'tools/list'].includes(method),
    );
    expect(reached).toEqual(made);
    expect(listed).toEqual(
      lists
        ? { tools: [entry.serverName], needsSignIn: [] }
        : { tools: [], needsSignIn: [entry.serverName] },
    );
    expect(loud()).toEqual([]);
  });

  it('reports a revoked refresh token as a missing sign-in without connecting', async () => {
    const entry = server('revoked', 'challenge');
    tokenReplies[entry.serverName] = 400;
    await list(person('stranger'), [entry]);
    await signIn(person(), entry, { access: 'old', expiresIn: -60, refresh: 'revoked' });
    requests = {};

    const listed = await list(person(), [entry]);

    expect(requests).toEqual({ [entry.serverName]: ['token'] });
    expect(listed).toEqual({ tools: [], needsSignIn: [entry.serverName] });
    expect(loud()).toEqual([]);
  });

  it('keeps an unreadable stored sign-in a fault and does not connect without it', async () => {
    const entry = server('unreadable', 'challenge');
    await signIn(person(), entry);
    for (const token of store.getAll()) token.token = 'not-encrypted';

    const listed = await list(person(), [entry]);

    expect(requests).toEqual({});
    expect(listed).toEqual({ tools: [], needsSignIn: [] });
    expect(logger.error).toHaveBeenCalled();
  });

  it('keeps showing the tools of a server that lists them without a sign-in', async () => {
    const open = server('open', 'lists');
    const closed = server('closed', 'lists-challenge');
    const late = server('late', 'ping-challenge');
    const expected = {
      tools: [open.serverName],
      needsSignIn: [open.serverName, closed.serverName, late.serverName],
    };

    expect(await list(person(), [open, closed, late])).toEqual(expected);
    expect(loud()).toEqual([]);
    requests = {};
    expect(await list(person('bob'), [open, closed, late])).toEqual(expected);

    expect(requests[open.serverName]).toContain('tools/list');
    expect(requests[closed.serverName]).toBeUndefined();
    expect(requests[late.serverName]).toBeUndefined();
  });

  it.each([403, 500])('asks again after a %i, which says nothing about a sign-in', async (code) => {
    const entry = server('fault', code);
    await list(person(), [entry]);
    expect(logger.error).toHaveBeenCalled();

    anonymous[entry.serverName] = 'lists';
    expect((await list(person('bob'), [entry])).tools).toEqual([entry.serverName]);
  });

  it('lists the tools once a sign-in is finished in another tab', async () => {
    const entry = server('tab', 'challenge');
    expect((await list(person(), [entry])).needsSignIn).toEqual([entry.serverName]);

    await signIn(person(), entry);

    expect(await list(person(), [entry])).toEqual({ tools: [entry.serverName], needsSignIn: [] });
    expect((await list(person('bob'), [entry])).tools).toEqual([]);
  });

  it('remembers a server that receives personal values for that person alone', async () => {
    const entry = server('personal', 'challenge', {
      headers: { 'X-Workspace': '{{WORKSPACE}}' },
      customUserVars: { WORKSPACE: { title: 'Workspace', description: '' } },
    });
    const values = (value: string) => ({ [`mcp_${entry.serverName}`]: { WORKSPACE: value } });
    await list(person(), [entry], undefined, values('one'));
    anonymous[entry.serverName] = 'lists';

    const same = await list(person(), [entry], undefined, values('one'));
    const other = await list(person('bob'), [entry], undefined, values('two'));

    expect(same.tools).toEqual([]);
    expect(other.tools).toEqual([entry.serverName]);
  });

  it('asks again when a person connects the server or its settings were edited', async () => {
    const connected = server('connected', 'challenge');
    const edited = server('edited', 'challenge');
    await list(person(), [connected, edited]);
    anonymous[connected.serverName] = anonymous[edited.serverName] = 'lists';
    expect((await list(person(), [connected, edited])).tools).toEqual([]);

    await manager.discoverServerTools({
      user: person(),
      serverName: connected.serverName,
      configServers: { [connected.serverName]: connected.serverConfig },
      flowManager,
      tokenMethods,
    });
    edited.serverConfig.updatedAt = Date.now();

    expect((await list(person(), [connected, edited])).tools).toEqual([
      connected.serverName,
      edited.serverName,
    ]);
  });

  it.each([
    ['30 minutes by default', 30, undefined],
    ['the configured retry time', 5, { reauthRetryMs: 5 * 60_000 }],
  ])('asks again after %s', async (_label, minutes, policy) => {
    const entry = server('retry', 'challenge');
    const start = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    const listAt = (name: string, minute: number) => {
      clock.mockReturnValue(start + minute * 60_000);
      return list(person(name), [entry], undefined, undefined, policy);
    };
    try {
      await listAt('ada', 0);
      anonymous[entry.serverName] = 'lists';
      expect((await listAt('bob', minutes - 1)).tools).toEqual([]);
      expect((await listAt('eve', minutes + 1)).tools).toEqual([entry.serverName]);
    } finally {
      clock.mockRestore();
    }
  });

  it('asks a server once for two pages that open together', async () => {
    const servers = [server('first', 'challenge'), server('second', 'challenge')];
    const needsSignIn = servers.map((entry) => entry.serverName);
    const tracker = new MCPServerCatalogRecoveryTracker();

    const pages = await Promise.all([
      list(person(), servers, tracker),
      list(person(), servers, tracker),
    ]);

    expect(pages).toEqual([
      { tools: [], needsSignIn },
      { tools: [], needsSignIn },
    ]);
    expect(Object.values(requests).map((made) => made.length)).toEqual([1, 1]);
  });

  it('remembers a server that is reached over SSE', async () => {
    const entry = server('sse', 'challenge', { type: 'sse' });
    const expected = { tools: [], needsSignIn: [entry.serverName] };
    expect(await list(person(), [entry])).toEqual(expected);
    expect(requests[entry.serverName].length).toBeGreaterThan(0);

    requests = {};
    expect(await list(person('bob'), [entry])).toEqual(expected);

    expect(requests).toEqual({});
    expect(loud()).toEqual([]);
  });

  it('keeps a server that cannot be reached a fault and asks it again', async () => {
    const entry = server('away', 'lists', { url: 'http://127.0.0.1:1/mcp' });
    (MCPServersRegistry.getInstance().resolveAllowlists as jest.Mock).mockResolvedValue({
      allowedDomains: null,
      allowedAddresses: ['127.0.0.1:1'],
      useSSRFProtection: false,
      mcpApps: { enabled: false },
    });

    for (const name of ['ada', 'bob']) {
      (logger.error as jest.Mock).mockClear();
      await list(person(name), [entry]);
      expect(logger.error).toHaveBeenCalled();
    }
  });

  it('does not ask a company-login server again for a person without that login', async () => {
    const entry = server('company', 'challenge', {
      requiresOAuth: false,
      obo: { scopes: 'api://made-up/.default' },
    });
    discovery = {
      oboTokenResolver: jest.fn(),
      upstreamTokenProvider: jest.fn().mockResolvedValue(null) as never,
    };
    const first = await list(person(), [entry]);
    expect(requests[entry.serverName]).toEqual(['initialize']);

    requests = {};
    expect(await list(person(), [entry])).toEqual(first);
    expect(requests).toEqual({});
    /** The missing login itself stays a warning: it can also mean the login is set up wrong. */
    expect(loud().filter(([message]) => !message.startsWith('[OBO] No valid OpenID'))).toEqual([]);
  });

  it('keeps a refused company token a fault', async () => {
    const entry = server('refused', 'challenge', {
      requiresOAuth: false,
      obo: { scopes: 'api://made-up/.default' },
    });
    discovery = {
      oboTokenResolver: jest.fn().mockResolvedValue({
        access_token: 'refused',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: '',
      }),
      upstreamTokenProvider: jest.fn().mockResolvedValue({ access_token: 'login' }) as never,
    };

    await list(person(), [entry]);

    expect(discovery.oboTokenResolver).toHaveBeenCalled();
    expect(loud()).not.toEqual([]);
  });

  it.each([
    { error: 'invalid_client', error_description: 'invalid_grant for this client' },
    { error: 'unauthorized_client', error_description: 'invalid_grant' },
    { error: 'invalid_grant', error_description: 'client_id mismatch' },
    { error: 'invalid_scope', error_description: 'not covered by the invalid_grant policy' },
  ])('keeps a setup error a fault although the answer names the grant: $error', async (body) => {
    const entry = server('client', 'challenge');
    tokenReplies[entry.serverName] = 400;
    tokenErrors[entry.serverName] = body;
    await signIn(person(), entry, { access: 'old', expiresIn: -60, refresh: 'renew' });

    await list(person(), [entry]);

    const refresh = loud().filter(([message]) => message.includes('Failed to refresh tokens'));
    expect(refresh).not.toEqual([]);
  });

  it.each(['Authorization', 'authorization'])(
    'keeps a refused key from the configuration a fault and asks again: %s',
    async (header) => {
      const entry = server('key', 'challenge', { headers: { [header]: 'Bearer wrong-key' } });

      const result = await list(person(), [entry]);

      expect(result).toEqual({ tools: [], needsSignIn: [entry.serverName] });
      expect(loud()).not.toEqual([]);

      anonymous[entry.serverName] = 'lists';
      expect((await list(person('bob'), [entry])).tools).toHaveLength(1);
    },
  );

  it.each<[string, Partial<ParsedServerConfig>]>([
    ['sign-in', {}],
    ['company', { obo: { scopes: 'api://made-up/.default' } }],
  ])('keeps a refused token that is still valid a fault: %s', async (_label, overrides) => {
    const entry = server('valid', 'challenge', overrides);
    if (overrides.obo) {
      discovery = {
        oboTokenResolver: jest.fn().mockResolvedValue({
          access_token: 'refused',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: '',
        }),
        upstreamTokenProvider: jest.fn().mockResolvedValue({ access_token: 'login' }) as never,
      };
    } else {
      await signIn(person(), entry, { access: 'refused' });
    }

    await list(person(), [entry]);

    expect(loud()).not.toEqual([]);
  });
});
