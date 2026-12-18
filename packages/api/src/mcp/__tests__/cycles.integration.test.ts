/** The reconnect limit with several people on one real SDK server, through the manager. */
import { Keyv } from 'keyv';
import type { IUser } from '@librechat/data-schemas';
import type { OAuthTestServer } from './helpers/oauthTestServer';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import type * as t from '~/mcp/types';
import { InMemoryTokenStore, createOAuthMCPServer } from './helpers/oauthTestServer';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { ConnectionsRepository } from '~/mcp/ConnectionsRepository';
import { FlowStateManager } from '~/flow/manager';
import { MCPConnection } from '~/mcp/connection';
import { MCPTokenStorage } from '~/mcp/oauth';
import { MCPManager } from '~/mcp/MCPManager';
import { mcpConfig } from '~/mcp/mcpConfig';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  encryptV2: jest.fn(async (value: string) => `enc:${value}`),
  decryptV2: jest.fn(async (value: string) => value.replace(/^enc:/, '')),
}));

jest.mock('~/auth', () => ({
  createSSRFSafeUndiciConnect: jest.fn(() => undefined),
  isOAuthUrlAllowed: jest.fn(() => false),
  isSSRFTarget: jest.fn(() => false),
  resolveHostnameSSRF: jest.fn(async () => false),
}));

jest.mock('~/auth/domain', () => ({ isMCPDomainAllowed: jest.fn(async () => true) }));

jest.setTimeout(60_000);

const SERVER = 'shared-server';
const OTHER_SERVER = 'other-server';
const CLIENT = 'test-client';
const BLOCKED = 'Circuit breaker is open';

describe('reconnect limit with several people on one server', () => {
  let server: OAuthTestServer;
  let manager: MCPManager;
  let store: InMemoryTokenStore;
  let config: t.ParsedServerConfig;
  let flowManager: FlowStateManager<MCPOAuthTokens | null>;
  let people: string[];

  beforeEach(async () => {
    server = await createOAuthMCPServer();
    store = new InMemoryTokenStore();
    people = [];
    flowManager = new FlowStateManager<MCPOAuthTokens | null>(new Keyv(), {
      ttl: 30_000,
      ci: true,
    });
    config = { type: 'streamable-http', url: server.url, source: 'yaml', requiresOAuth: true };
    jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      getServerConfig: jest.fn(async () => config),
      isAppServerConfig: jest.fn(async () => false),
      isHiddenFromPrincipal: jest.fn(async () => false),
      resolveAllowlists: jest.fn(async () => ({
        allowedDomains: null,
        allowedAddresses: null,
        useSSRFProtection: false,
      })),
    } as unknown as MCPServersRegistry);
    manager = new MCPManager();
    manager.appConnections = new ConnectionsRepository(undefined);
    jest.spyOn(manager.appConnections, 'has').mockResolvedValue(false);
  });

  afterEach(async () => {
    await Promise.all(
      people.flatMap((userId) =>
        [SERVER, OTHER_SERVER].map((name) => manager.disconnectUserConnection(userId, name)),
      ),
    );
    MCPConnection.clearCooldown(SERVER);
    MCPConnection.clearCooldown(OTHER_SERVER);
    jest.restoreAllMocks();
    await server.close();
  });

  const caller = (userId: string) => ({ id: userId, role: 'USER' }) as IUser;
  const tokenMethods = () => ({
    findToken: store.findToken,
    createToken: store.createToken,
    updateToken: store.updateToken,
    deleteTokens: store.deleteTokens,
    replaceTokenIfCurrent: jest.fn(),
  });

  async function signIn(userId: string, serverName = SERVER): Promise<MCPOAuthTokens> {
    people.push(userId);
    const query = new URLSearchParams({
      redirect_uri: 'http://localhost',
      state: 'sign-in',
      client_id: CLIENT,
      resource: server.resourceUrl,
    });
    const authorized = await fetch(new URL(`authorize?${query}`, server.url), {
      redirect: 'manual',
    });
    const code = new URL(authorized.headers.get('location') ?? '').searchParams.get('code') ?? '';
    const response = await fetch(new URL('token', server.url), {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: CLIENT,
        resource: server.resourceUrl,
      }),
    });
    const tokens: MCPOAuthTokens = await response.json();
    await MCPTokenStorage.storeTokens({
      userId,
      serverName,
      tokens,
      createToken: store.createToken,
      updateToken: store.updateToken,
      findToken: store.findToken,
      clientInfo: {
        client_id: CLIENT,
      },
      metadata: {
        issuer: server.url.replace(/\/$/, ''),
        authorization_endpoint: new URL('authorize', server.url).href,
        token_endpoint: new URL('token', server.url).href,
        response_types_supported: ['code'],
        server_url: server.url,
        client_source: 'dynamic',
        resource: server.resourceUrl,
      },
    });
    return tokens;
  }

  const connect = (userId: string, options: { serverName?: string; forceNew?: boolean } = {}) =>
    manager.getUserConnection({
      serverName: SERVER,
      user: caller(userId),
      flowManager,
      tokenMethods: tokenMethods(),
      ...options,
    });

  const discover = (userId: string) =>
    manager.discoverServerTools({
      serverName: SERVER,
      user: caller(userId),
      flowManager,
      tokenMethods: tokenMethods(),
    });

  /** Connects and drops until the limit stops it; returns how often it got through. */
  async function loop(userId: string): Promise<number> {
    for (let count = 0; count < mcpConfig.CB_MAX_CYCLES * 2; count++) {
      try {
        await connect(userId);
      } catch (error) {
        expect(String(error)).toContain(BLOCKED);
        return count;
      }
      await manager.disconnectUserConnection(userId, SERVER);
    }
    throw new Error('The limit never stopped the loop');
  }

  it('lets ten people sign in at once', async () => {
    const outcomes = await Promise.allSettled(
      Array.from({ length: 10 }, async (_, index) => {
        const userId = `person-${index}`;
        const before = await discover(userId);
        expect(before.oauthRequired).toBe(true);
        await signIn(userId);
        const tools = await (await connect(userId)).fetchTools();
        return tools.map((tool) => tool.name);
      }),
    );

    expect(outcomes).toEqual(
      Array.from({ length: 10 }, () => ({ status: 'fulfilled', value: ['echo'] })),
    );
  });

  it('does not count looking for tools before the sign-in', async () => {
    for (let count = 0; count < mcpConfig.CB_MAX_CYCLES + 1; count++) {
      expect((await discover('looking')).oauthRequired).toBe(true);
    }
    await signIn('looking');

    await expect(connect('looking')).resolves.toBeDefined();
  });

  it("stops one person's loop, not other people, and a forced retry lifts only its own", async () => {
    await Promise.all(['looping', 'retrying', 'other'].map((userId) => signIn(userId)));
    await signIn('looping', OTHER_SERVER);

    const counts = await Promise.all([loop('looping'), loop('retrying')]);
    expect(Math.max(...counts)).toBeLessThan(mcpConfig.CB_MAX_CYCLES);

    await expect(connect('other')).resolves.toBeDefined();
    await expect(connect('looping', { serverName: OTHER_SERVER })).resolves.toBeDefined();
    const appLevel = new MCPConnection({
      serverName: SERVER,
      serverConfig: config,
      oauthTokens: await signIn('app'),
    });
    await appLevel.connect();
    expect(await appLevel.isConnected()).toBe(true);
    await appLevel.dispose();

    await expect(connect('retrying', { forceNew: true })).resolves.toBeDefined();
    await expect(connect('looping')).rejects.toThrow(BLOCKED);
  });

  it('still stops everyone while the server fails', async () => {
    people.push('first', 'second');
    config = { ...config, url: 'http://127.0.0.1:1/mcp', requiresOAuth: false };
    await expect(connect('first')).rejects.toThrow();

    await expect(connect('second')).rejects.toThrow(BLOCKED);
  });
});
