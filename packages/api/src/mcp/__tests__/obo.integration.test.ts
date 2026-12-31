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
import { createMCPAppBindingCodec } from '~/mcp/apps/binding';
import { toMCPToolCallError } from '~/mcp/failure';
import { MCPConnection } from '~/mcp/connection';
import { MCPManager } from '~/mcp/MCPManager';
import { mcpConfig } from '~/mcp/mcpConfig';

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
  manager = new MCPManager(undefined, undefined, createMCPAppBindingCodec('secret'));
  manager.appConnections = {
    has: jest.fn(async () => false),
    getConnectionCount: jest.fn(() => 0),
    getPooledConnection: jest.fn(() => undefined),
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
const call = (overrides: Partial<Parameters<MCPManager['callTool']>[0]> = {}) =>
  manager.callTool({
    ...shared,
    serverConfig: config,
    toolName: 'whoami',
    provider: 'openai',
    toolArguments: {},
    ...overrides,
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

describe('concurrent calls on a shared OBO connection when a token is rejected', () => {
  beforeEach(() => {
    mcpConfig.CONNECTION_CHECK_TTL = 60_000;
  });

  afterEach(() => {
    mcpConfig.CONNECTION_CHECK_TTL = 0;
  });

  it('renews once and answers concurrent calls and a later call on the same session', async () => {
    await expect(call()).resolves.toBeDefined();
    expect(sessions.size).toBe(1);

    taken = new Set(['token-2']);
    let releaseCall2Stale!: () => void;
    const call2StaleGate = new Promise<void>((resolve) => {
      releaseCall2Stale = resolve;
    });
    let call2ResolvedStale!: () => void;
    const call2ResolvedStaleGate = new Promise<void>((resolve) => {
      call2ResolvedStale = resolve;
    });

    let phase2Cached = 0;
    const customExchange = jest.fn<ReturnType<OboTokenResolver>, Parameters<OboTokenResolver>>(
      async (_user, _token, _scopes, fromCache) => {
        if (!fromCache) {
          exchanged += 1;
          return { access_token: `token-${exchanged}`, expires_in: 3600 };
        }
        phase2Cached += 1;
        if (phase2Cached === 2) {
          // Hold Call 2's stale token-1 response until Call 1 is paused mid-retry with token-2.
          await call2StaleGate;
          queueMicrotask(call2ResolvedStale);
          return { access_token: 'token-1', expires_in: 3600 };
        }
        return { access_token: `token-${exchanged}`, expires_in: 3600 };
      },
    );

    let authorizeCalls = 0;
    const call1 = call({
      oboTokenResolver: customExchange,
      scheduledMCPInvocation: {
        identity: {
          scheduleId: 's',
          ownerId: user.id,
          tenantId: null,
          agentId: 'root',
          invocationMode: 'delegated' as const,
        },
        enrolled: false,
        agentId: 'root',
        authorize: async () => {
          authorizeCalls += 1;
          if (authorizeCalls === 2) {
            // Pause Call 1's retry AFTER setRequestHeaders(token-2) and BEFORE POST dispatch,
            // while Call 2 returns stale token-1 and runs its header setup.
            releaseCall2Stale();
            await call2ResolvedStaleGate;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        },
      },
    });
    const call2 = call({ oboTokenResolver: customExchange });

    const results = await Promise.all([call1, call2]);
    expect(results).toHaveLength(2);
    expect(sessions.size).toBe(1);
    expect(
      customExchange.mock.calls.filter(([, , , fromCache]) => fromCache === false),
    ).toHaveLength(1);

    // A later call arriving after renewal finishes reuses the same session and renewed token.
    await expect(call({ oboTokenResolver: customExchange })).resolves.toBeDefined();
    expect(sessions.size).toBe(1);
    expect(
      customExchange.mock.calls.filter(([, , , fromCache]) => fromCache === false),
    ).toHaveLength(1);
    expect(bearers[bearers.length - 1]).toBe('Bearer token-2');
  });

  it('keeps a sibling call running when another call aborts during renewal, and surfaces provider refusal', async () => {
    await expect(call()).resolves.toBeDefined();

    // Case 1: abort one call while the shared renewal is in flight
    taken = new Set(['token-2']);
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let refreshStarted!: () => void;
    const refreshStartedGate = new Promise<void>((resolve) => {
      refreshStarted = resolve;
    });

    let currentAccess = 'sign-in-1';
    let inFlightRenewal: Promise<{ access_token: string; expires_at: number }> | undefined;
    let refreshCount = 0;
    const provider: Parameters<MCPManager['callTool']>[0]['upstreamTokenProvider'] = async (
      opts,
    ) => {
      if (opts?.forceRefresh) {
        inFlightRenewal ??= (async () => {
          refreshCount += 1;
          refreshStarted();
          await refreshGate;
          currentAccess = 'sign-in-2';
          return { access_token: currentAccess, expires_at: Date.now() / 1000 + 3600 };
        })().finally(() => {
          inFlightRenewal = undefined;
        });
        return inFlightRenewal;
      }
      return { access_token: currentAccess, expires_at: Date.now() / 1000 + 3600 };
    };

    const customExchange = jest.fn<ReturnType<OboTokenResolver>, Parameters<OboTokenResolver>>(
      async (_user, assertion, _scopes, fromCache) => {
        if (assertion === 'sign-in-1' && !fromCache) {
          throw Object.assign(new Error('invalid_grant'), { error: 'invalid_grant', status: 400 });
        }
        return {
          access_token: assertion === 'sign-in-2' ? 'token-2' : 'token-1',
          expires_in: 3600,
        };
      },
    );

    const abortCall1 = new AbortController();
    const call1 = call({
      oboTokenResolver: customExchange,
      upstreamTokenProvider: provider,
      options: { signal: abortCall1.signal },
    });
    const call2 = call({
      oboTokenResolver: customExchange,
      upstreamTokenProvider: provider,
    });

    await refreshStartedGate;
    abortCall1.abort(new Error('user stopped'));
    releaseRefresh();

    await expect(call1).rejects.toThrow();
    await expect(call2).resolves.toBeDefined();
    expect(refreshCount).toBe(1);

    // Case 2: provider refuses renewal on concurrent calls -> neither fails with "Connection is not active"
    taken = new Set();
    const refusedProvider: Parameters<MCPManager['callTool']>[0]['upstreamTokenProvider'] = async (
      opts,
    ) => {
      if (opts?.forceRefresh) {
        throw Object.assign(new Error('refresh_refused'), {
          error: 'invalid_grant',
          status: 400,
        });
      }
      return { access_token: 'sign-in-2', expires_at: Date.now() / 1000 + 3600 };
    };
    const refusedExchange = jest.fn<ReturnType<OboTokenResolver>, Parameters<OboTokenResolver>>(
      async (_user, _assertion, _scopes, fromCache) => {
        if (!fromCache) {
          throw Object.assign(new Error('invalid_grant'), { error: 'invalid_grant', status: 400 });
        }
        return { access_token: 'token-2', expires_in: 3600 };
      },
    );

    const failures = await Promise.all([
      call({ oboTokenResolver: refusedExchange, upstreamTokenProvider: refusedProvider }).catch(
        (err: unknown) => err,
      ),
      call({ oboTokenResolver: refusedExchange, upstreamTokenProvider: refusedProvider }).catch(
        (err: unknown) => err,
      ),
    ]);
    for (const err of failures) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain('Connection is not active');
    }
  });

  it('re-exchanges when the connection check inside callTool encounters a rejected OBO token', async () => {
    await expect(call()).resolves.toBeDefined();
    taken = new Set(['token-2']);

    // Expire the connection-check TTL right after checkoutConnection succeeded, while callTool's
    // initial applyOboAuthorization runs, so callTool's own connection.isConnected() sends a ping.
    const ttlExpiringExchange = jest.fn<ReturnType<OboTokenResolver>, Parameters<OboTokenResolver>>(
      async (_user, _token, _scopes, fromCache) => {
        if (!fromCache) {
          exchanged += 1;
          return { access_token: `token-${exchanged}`, expires_in: 3600 };
        }
        mcpConfig.CONNECTION_CHECK_TTL = 0;
        return { access_token: `token-${exchanged}`, expires_in: 3600 };
      },
    );

    await expect(call({ oboTokenResolver: ttlExpiringExchange })).resolves.toBeDefined();
    expect(
      ttlExpiringExchange.mock.calls.filter(([, , , fromCache]) => fromCache === false),
    ).toHaveLength(1);
    expect(bearers[bearers.length - 1]).toBe('Bearer token-2');
  });

  it('reuses a sibling renewed token instead of forcing a second exchange when a paused call hits 401', async () => {
    await expect(call()).resolves.toBeDefined();
    expect(sessions.size).toBe(1);

    taken = new Set(['token-2']);
    let releaseCall2!: () => void;
    const call2Gate = new Promise<void>((resolve) => {
      releaseCall2 = resolve;
    });
    let call2Paused!: () => void;
    const call2PausedGate = new Promise<void>((resolve) => {
      call2Paused = resolve;
    });
    let call2AuthorizeCalls = 0;

    // Launch Call 2 first so it resolves cached token-1 and pauses inside authorize before dispatch.
    const call2 = call({
      scheduledMCPInvocation: {
        identity: {
          scheduleId: 's',
          ownerId: user.id,
          tenantId: null,
          agentId: 'root',
          invocationMode: 'delegated' as const,
        },
        enrolled: false,
        agentId: 'root',
        authorize: async () => {
          call2AuthorizeCalls += 1;
          if (call2AuthorizeCalls === 1) {
            call2Paused();
            await call2Gate;
          }
        },
      },
    });
    await call2PausedGate;

    // Call 1 hits 401 on token-1, forces a single exchange to token-2, and completes.
    await expect(call()).resolves.toBeDefined();
    expect(forced()).toHaveLength(1);

    // Call 2 resumes with its isolated token-1, gets 401, and reuses cached token-2 without forcing.
    releaseCall2();
    await expect(call2).resolves.toBeDefined();
    expect(sessions.size).toBe(1);
    expect(forced()).toHaveLength(1);
    expect(bearers[bearers.length - 1]).toBe('Bearer token-2');
  });

  it('clears rejected status when a forced exchange returns the same token so later calls reuse the cache', async () => {
    await expect(call()).resolves.toBeDefined();

    // Transient server fault: rejects the call once, then accepts the same token-1 returned by forced exchange.
    let acceptAfterForced = true;
    const sameTokenExchange = jest.fn<ReturnType<OboTokenResolver>, Parameters<OboTokenResolver>>(
      async (_user, _token, _scopes, fromCache) => {
        if (!fromCache && acceptAfterForced) {
          taken = new Set(['token-1']);
        }
        return { access_token: 'token-1', expires_in: 3600 };
      },
    );

    taken = new Set();
    await expect(call({ oboTokenResolver: sameTokenExchange })).resolves.toBeDefined();
    expect(
      sameTokenExchange.mock.calls.filter(([, , , fromCache]) => fromCache === false),
    ).toHaveLength(1);

    // Three subsequent calls must use the cache (1 cached lookup each, 0 further forced exchanges).
    sameTokenExchange.mockClear();
    for (let i = 0; i < 3; i += 1) {
      await expect(call({ oboTokenResolver: sameTokenExchange })).resolves.toBeDefined();
    }
    expect(
      sameTokenExchange.mock.calls.filter(([, , , fromCache]) => fromCache === false),
    ).toHaveLength(0);
    expect(sameTokenExchange).toHaveBeenCalledTimes(3);

    // If the server keeps refusing the same token, the call fails without looping and the next tries once again.
    acceptAfterForced = false;
    taken = new Set();
    sameTokenExchange.mockClear();
    await expect(call({ oboTokenResolver: sameTokenExchange })).rejects.toThrow();
    expect(
      sameTokenExchange.mock.calls.filter(([, , , fromCache]) => fromCache === false),
    ).toHaveLength(1);

    await expect(call({ oboTokenResolver: sameTokenExchange })).rejects.toThrow();
    expect(
      sameTokenExchange.mock.calls.filter(([, , , fromCache]) => fromCache === false),
    ).toHaveLength(2);
  });

  it('clears rejected status in runAppOperation when a forced exchange returns the same token without looping', async () => {
    const host = `127.0.0.1:${(web.address() as AddressInfo).port}`;
    const sameTokenExchange = jest.fn<ReturnType<OboTokenResolver>, Parameters<OboTokenResolver>>(
      async () => ({ access_token: 'token-1', expires_in: 3600 }),
    );
    const runDirect = () =>
      manager.withServer(
        {
          user,
          serverName,
          flowManager,
          connectionTarget: { serverConfig: config, connectionOwner: 'operator' },
          allowlists: {
            allowedDomains: null,
            allowedAddresses: [host],
            useSSRFProtection: false,
          },
          oboTokenResolver: sameTokenExchange,
          upstreamTokenProvider: signIn,
          onOAuthCredentialsChanging: async () => async () => undefined,
        },
        (server) => server.callTool('whoami', {}),
      );

    await expect(runDirect()).resolves.toBeDefined();

    // Transient server fault: rejects the direct call; forced exchange returns the same token-1 so
    // isReplaced is false and runAppOperation fails cleanly without looping.
    sameTokenExchange.mockClear();
    taken = new Set();
    await expect(runDirect()).rejects.toThrow();
    expect(
      sameTokenExchange.mock.calls.filter(([, , , fromCache]) => fromCache === false),
    ).toHaveLength(1);

    // Server accepts token-1 again: three later operations reuse the cache with no forced exchange.
    taken = new Set(['token-1']);
    sameTokenExchange.mockClear();
    for (let i = 0; i < 3; i += 1) {
      await expect(runDirect()).resolves.toBeDefined();
    }
    expect(
      sameTokenExchange.mock.calls.filter(([, , , fromCache]) => fromCache === false),
    ).toHaveLength(0);
    expect(sameTokenExchange).toHaveBeenCalledTimes(3);
  });
});
