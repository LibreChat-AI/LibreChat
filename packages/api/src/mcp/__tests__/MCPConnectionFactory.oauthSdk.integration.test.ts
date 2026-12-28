import { Keyv } from 'keyv';
import { inspect } from 'util';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels, logger, tenantStorage } from '@librechat/data-schemas';
import {
  AgentCapabilities,
  Constants,
  FileSources,
  Permissions,
  PermissionTypes,
} from 'librechat-data-provider';
import type { TokenMethods, IUser, IRole } from '@librechat/data-schemas';
import type {
  OAuthClientInformation,
  OAuthStoredClientMetadata,
  MCPOAuthTokens,
} from '~/mcp/oauth';
import type { MCPOAuthFlowMetadata } from '~/mcp/oauth';
import type * as t from '~/mcp/types';
import {
  MockKeyv,
  InMemoryTokenStore,
  createOAuthMCPServer,
  type OAuthTestServer,
  type OAuthTestServerOptions,
} from './helpers/oauthTestServer';
import {
  mcpFailure,
  endMCPLoad,
  getMCPLoad,
  noteMCPLoadFailure,
} from '~/agents/authority/readiness';
import { createOAuthCallback, getMCPOAuthLeaseId, shouldAwaitOAuthSignIn } from '~/mcp/oauth';
import { resetHardenedOAuthFetchDispatchers } from '~/mcp/oauth/hardenedFetch';
import { createTriggerExecutionContext } from '~/agents/authority/context';
import { checkMCPLoad, resolveEventMCPStrict } from '~/agents/remote/mcp';
import { persistMCPAuthorizationTransaction } from '~/mcp/authorization';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { MCPConnectionFactory } from '~/mcp/MCPConnectionFactory';
import { MCPTokenStorage, MCPOAuthHandler } from '~/mcp/oauth';
import { createScheduleMCPPreflight } from '~/schedules/mcp';
import { getMCPRequestContext } from '~/mcp/request';
import { asTurn } from '~/agents/chat/turn.helper';
import { FlowStateManager } from '~/flow/manager';
import { MCPConnection } from '~/mcp/connection';
import { MCPManager } from '~/mcp/MCPManager';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
  encryptV2: jest.fn(async (val: string) => `enc:${val}`),
  decryptV2: jest.fn(async (val: string) => val.replace(/^enc:/, '')),
}));

jest.mock('~/auth', () => ({
  createSSRFSafeUndiciConnect: jest.fn(() => undefined),
  isOAuthUrlAllowed: jest.fn(() => false),
  isSSRFTarget: jest.fn(() => false),
  resolveHostnameSSRF: jest.fn(async () => false),
}));

jest.mock('~/mcp/mcpConfig', () => ({
  mcpConfig: {
    CONNECTION_CHECK_TTL: 0,
    OAUTH_HANDLING_TIMEOUT: 10 * 60 * 1000,
    USER_CONNECTION_IDLE_TIMEOUT: 30 * 60 * 1000,
    TOOLS_LIST_MAX_PAGES: 50,
    TOOLS_LIST_MAX_TOOLS: 1000,
    TOOLS_LIST_MAX_BYTES: 5 * 1024 * 1024,
    TOOLS_LIST_TIMEOUT_MS: 30000,
  },
}));

class TokenLoadingFactory extends MCPConnectionFactory {
  public constructor(basic: t.BasicConnectionOptions, options: t.OAuthConnectionOptions) {
    super(basic, options);
  }

  public loadTokens() {
    return this.getOAuthTokens();
  }
}

const SERVER_NAME = 'sdk-oauth-server';
const USER_ID = 'sdk-user';
const CLIENT_ID = 'librechat-sdk-test-client';

async function safeDisconnect(conn: MCPConnection | null): Promise<void> {
  if (!conn) {
    return;
  }
  (conn as unknown as { shouldStopReconnecting: boolean }).shouldStopReconnecting = true;
  conn.removeAllListeners();
  await conn.disconnect().catch(() => undefined);
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function createFlowManager(): FlowStateManager<MCPOAuthTokens | null> {
  return new FlowStateManager(new MockKeyv<MCPOAuthTokens | null>() as unknown as Keyv, {
    ttl: 30000,
    ci: true,
  });
}

async function issueTokens(server: OAuthTestServer, scope = 'read'): Promise<MCPOAuthTokens> {
  const authUrl = new URL('authorize', server.url);
  authUrl.searchParams.set('redirect_uri', 'http://localhost');
  authUrl.searchParams.set('state', 'sdk-test');
  authUrl.searchParams.set('client_id', CLIENT_ID);
  authUrl.searchParams.set('scope', scope);
  authUrl.searchParams.set('resource', server.resourceUrl);

  const authRes = await fetch(authUrl, { redirect: 'manual' });
  const location = authRes.headers.get('location');
  if (!location) {
    throw new Error(`Authorization failed with ${authRes.status}`);
  }
  const code = new URL(location).searchParams.get('code');
  if (!code) {
    throw new Error('Authorization response did not include a code');
  }

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: CLIENT_ID,
    resource: server.resourceUrl,
  });
  const tokenRes = await fetch(new URL('token', server.url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!tokenRes.ok) {
    throw new Error(`Token exchange failed: ${tokenRes.status} ${await tokenRes.text()}`);
  }
  const tokens = (await tokenRes.json()) as {
    access_token: string;
    token_type: string;
    expires_in: number;
    refresh_token?: string;
    scope?: string;
  };
  return {
    ...tokens,
    obtained_at: Date.now(),
    expires_at: Date.now() + tokens.expires_in * 1000,
  };
}

async function storeTokens(
  tokenStore: Pick<TokenMethods, 'createToken' | 'updateToken' | 'findToken'>,
  server: OAuthTestServer,
  tokens: MCPOAuthTokens,
  scope = 'read',
  userId = USER_ID,
): Promise<MCPOAuthTokens> {
  const clientInfo: OAuthClientInformation = {
    client_id: CLIENT_ID,
    redirect_uris: ['http://localhost'],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope,
  };
  const metadata: OAuthStoredClientMetadata = {
    issuer: server.url.replace(/\/$/, ''),
    authorization_endpoint: new URL('authorize', server.url).href,
    token_endpoint: new URL('token', server.url).href,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: scope.split(/\s+/).filter(Boolean),
    server_url: server.url,
    client_source: 'dynamic',
    resource: server.resourceUrl,
  };

  return MCPTokenStorage.storeTokens({
    userId,
    serverName: SERVER_NAME,
    tokens,
    createToken: tokenStore.createToken,
    updateToken: tokenStore.updateToken,
    findToken: tokenStore.findToken,
    clientInfo,
    metadata,
  });
}

describe('MCPConnectionFactory OAuth against real SDK Streamable HTTP server', () => {
  let server: OAuthTestServer;
  let connection: MCPConnection | null;
  let tokenStore: InMemoryTokenStore;

  beforeEach(() => {
    MCPConnection.clearCooldown(SERVER_NAME);
    connection = null;
    tokenStore = new InMemoryTokenStore();
  });

  afterEach(async () => {
    await safeDisconnect(connection);
    resetHardenedOAuthFetchDispatchers();
    if (server) {
      await server.close();
    }
    jest.clearAllMocks();
  });

  it('tries unauthenticated public tool listing only once when an OAuth server has no token', async () => {
    const postHeaders: Array<string | undefined> = [];
    server = await createOAuthMCPServer({
      onResourceRequest: (request) => {
        if (request.method === 'POST') postHeaders.push(request.headers.authorization);
      },
    });
    const result = await MCPConnectionFactory.discoverTools(
      {
        serverName: SERVER_NAME,
        serverConfig: { type: 'streamable-http', url: server.url, requiresOAuth: true },
      },
      {
        useOAuth: true,
        user: { id: USER_ID } as IUser,
        flowManager: createFlowManager(),
        tokenMethods: {
          findToken: tokenStore.findToken,
          createToken: tokenStore.createToken,
          replaceTokenIfCurrent: jest.fn(),
          updateToken: tokenStore.updateToken,
          deleteTokens: tokenStore.deleteTokens,
        },
      },
    );

    expect(result).toMatchObject({ tools: null, connection: null, oauthRequired: true });
    expect(postHeaders).toEqual([undefined]);
  });

  it('keeps rejected refreshed credentials unauthorized across discovery and status reads', async () => {
    server = await createOAuthMCPServer({ issueRefreshTokens: true, rejectRefreshTokens: 1 });
    const initial = await issueTokens(server);
    await storeTokens(tokenStore, server, { ...initial, expires_at: Date.now() - 1000 });
    const tokenMethods = {
      findToken: tokenStore.findToken,
      createToken: tokenStore.createToken,
      replaceTokenIfCurrent: jest.fn(),
      updateToken: tokenStore.updateToken,
      deleteTokens: tokenStore.deleteTokens,
    };
    const result = await MCPConnectionFactory.discoverTools(
      {
        serverName: SERVER_NAME,
        serverConfig: { type: 'streamable-http', url: server.url, requiresOAuth: true },
      },
      {
        useOAuth: true,
        user: { id: USER_ID } as IUser,
        flowManager: createFlowManager(),
        tokenMethods,
      },
    );
    connection = result.connection;
    const hasStoredAuthorization = () =>
      MCPTokenStorage.hasStoredAuthorization({
        userId: USER_ID,
        serverName: SERVER_NAME,
        findToken: tokenStore.findToken,
        validateClientBinding: (clientInfo, metadata) =>
          MCPOAuthHandler.assertStoredClientBinding(SERVER_NAME, server.url, clientInfo, metadata),
      });

    expect(result.oauthRequired).toBe(true);
    expect(
      server.tokenRequests.filter((request) => request.grantType === 'refresh_token'),
    ).toHaveLength(1);
    await expect(hasStoredAuthorization()).resolves.toEqual({
      authorized: false,
      signInEnded: true,
    });

    await storeTokens(tokenStore, server, await issueTokens(server));
    await expect(hasStoredAuthorization()).resolves.toEqual({
      authorized: true,
      signInEnded: false,
    });
  });

  it('does not cancel finished SDK requests when a shared run signal is aborted', async () => {
    let resourcePosts = 0;
    server = await createOAuthMCPServer({
      onResourceRequest: (request) => {
        if (request.method === 'POST') resourcePosts += 1;
      },
    });
    const tokens = await issueTokens(server);
    await storeTokens(tokenStore, server, tokens);
    const flowManager = createFlowManager();
    const tokenMethods = {
      findToken: tokenStore.findToken,
      createToken: tokenStore.createToken,
      replaceTokenIfCurrent: jest.fn(),
      updateToken: tokenStore.updateToken,
      deleteTokens: tokenStore.deleteTokens,
    };
    const serverConfig = {
      type: 'streamable-http' as const,
      url: server.url,
      requiresOAuth: true,
    };
    connection = await MCPConnectionFactory.create(
      { serverName: SERVER_NAME, serverConfig },
      { useOAuth: true, user: { id: USER_ID } as IUser, flowManager, tokenMethods },
    );
    const manager = new MCPManager();
    jest.spyOn(manager, 'getConnection').mockResolvedValue(connection);
    const registrySpy = jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      isAppServerConfig: jest.fn().mockResolvedValue(false),
      isHiddenFromPrincipal: jest.fn().mockResolvedValue(false),
      resolveAllowlists: jest.fn().mockResolvedValue({
        allowedDomains: null,
        allowedAddresses: null,
        useSSRFProtection: false,
      }),
    } as unknown as MCPServersRegistry);
    const controller = new AbortController();
    try {
      for (let index = 0; index < 3; index += 1) {
        await expect(
          manager.callTool({
            user: { id: USER_ID } as IUser,
            serverName: SERVER_NAME,
            serverConfig,
            toolName: 'echo',
            toolArguments: { message: `call ${index}` },
            provider: 'openai',
            flowManager,
            tokenMethods,
            options: { signal: controller.signal },
          }),
        ).resolves.toBeDefined();
      }
      const completedPosts = resourcePosts;
      controller.abort(new Error('Run ended'));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(resourcePosts).toBe(completedPosts);
    } finally {
      registrySpy.mockRestore();
    }
  });

  it('refreshes an expired callback for the active connection and token waiter after publication settles', async () => {
    server = await createOAuthMCPServer({
      issueRefreshTokens: true,
      rotateRefreshTokens: true,
      requireResourceParameter: true,
    });
    const flowManager = new FlowStateManager<MCPOAuthTokens>(new Keyv(), {
      ttl: 30000,
      ci: true,
    });
    const tokenMethods = {
      findToken: tokenStore.findToken,
      createToken: tokenStore.createToken,
      replaceTokenIfCurrent: jest.fn(),
      updateToken: tokenStore.updateToken,
      deleteTokens: tokenStore.deleteTokens,
    };
    const basic = {
      serverName: SERVER_NAME,
      serverConfig: {
        type: 'streamable-http' as const,
        url: server.url,
        initTimeout: 15000,
        requiresOAuth: true,
        oauthRefreshCoordination: true,
      },
    };
    const options = {
      useOAuth: true as const,
      user: { id: USER_ID } as IUser,
      flowManager,
      tokenMethods,
    };
    let waitingTokens: Promise<MCPOAuthTokens | null> | undefined;
    let published = false;
    let waiterReachedFence = false;
    const acquireLease = flowManager.acquireLease.bind(flowManager);
    jest.spyOn(flowManager, 'acquireLease').mockImplementation((...args) => {
      if (published) waiterReachedFence = true;
      return acquireLease(...args);
    });
    let openingStarted = false;
    let urlStarted = false;
    let releaseOpening!: () => void;
    let releaseURL!: () => void;
    const opening = new Promise<void>((resolve) => {
      releaseOpening = resolve;
    });
    const url = new Promise<void>((resolve) => {
      releaseURL = resolve;
    });
    const publishPrompt = createOAuthCallback({
      runStepEmitter: async () => {
        openingStarted = true;
        await opening;
      },
      runStepDeltaEmitter: async () => {
        urlStarted = true;
        await url;
      },
    });
    const oauthStart = jest.fn(
      async (authorizationUrl: string, publicationOptions?: t.OAuthStartOptions) => {
        await publishPrompt(authorizationUrl, publicationOptions);
        // Follow the actual authorization URL (including PKCE), then use the same exchange and
        // persistence transaction as the callback route. Only the elapsed lifetime is injected.
        const response = await fetch(authorizationUrl, { redirect: 'manual' });
        const code = new URL(response.headers.get('location')!).searchParams.get('code')!;
        const flowId = MCPOAuthHandler.generateFlowId(USER_ID, SERVER_NAME);
        const state = await flowManager.getFlowState(flowId, 'mcp_oauth');
        const metadata = state!.metadata as MCPOAuthFlowMetadata;
        const tokenFlowId = MCPOAuthHandler.generateTokenFlowId(USER_ID, SERVER_NAME);
        await flowManager.initFlow(tokenFlowId, 'mcp_get_tokens');
        waitingTokens = new TokenLoadingFactory(basic, options).loadTokens();
        void waitingTokens.catch(() => undefined);

        await MCPOAuthHandler.completeOAuthFlow(
          flowId,
          code,
          flowManager,
          {},
          async (exchanged, completeAuthorization) => {
            server.issuedTokens.delete(exchanged.access_token);
            return persistMCPAuthorizationTransaction<MCPOAuthTokens>(
              {
                scope: { userId: USER_ID, serverName: SERVER_NAME },
                flowIds: [flowId, MCPOAuthHandler.generateTokenFlowId(USER_ID, SERVER_NAME)],
                tokens: { ...exchanged, expires_at: Date.now() - 1000 },
                completeAuthorization: completeAuthorization!,
                persistTokens: (tokens, onStoreCommitted) =>
                  MCPTokenStorage.storeTokens({
                    ...tokenMethods,
                    flowManager,
                    userId: USER_ID,
                    serverName: SERVER_NAME,
                    tokens,
                    clientInfo: metadata.clientInfo,
                    metadata: MCPOAuthHandler.buildStoredClientMetadata(
                      metadata.metadata,
                      metadata.resourceMetadata,
                      metadata.serverUrl,
                      metadata.clientSource,
                    ),
                    onStoreCommitted: async (stored) => {
                      await onStoreCommitted(stored);
                      published = true;
                      // Completion wakes the token waiter before storeTokens releases its lease.
                      // It must not consume the refresh token while rollback is still possible.
                      await waitFor(() => waiterReachedFence);
                      expect(
                        server.tokenRequests.filter((r) => r.grantType === 'refresh_token'),
                      ).toHaveLength(0);
                    },
                  }),
              },
              {
                ensureServerActive: async () => true,
                inactiveServerError: () => new Error('Server deleted'),
                invalidateRecoveryGeneration: async () => 'callback-publication',
                flowManager,
                retryDelaysMs: [0],
              },
            );
          },
        );
      },
    );
    const connecting = MCPConnectionFactory.create(basic, { ...options, oauthStart });
    void connecting.catch(() => undefined);
    let openingFenced = false;
    let urlFenced = false;
    try {
      await waitFor(() => openingStarted);
      const duringOpening = await flowManager.acquireLease(
        getMCPOAuthLeaseId(USER_ID, SERVER_NAME),
        { advanceGeneration: true, waitMs: 0 },
      );
      openingFenced = duringOpening == null;
      await duringOpening?.release();
      releaseOpening();
      await waitFor(() => urlStarted);
      const duringURL = await flowManager.acquireLease(getMCPOAuthLeaseId(USER_ID, SERVER_NAME), {
        advanceGeneration: true,
        waitMs: 0,
      });
      urlFenced = duringURL == null;
      await duringURL?.release();
    } finally {
      releaseOpening();
      releaseURL();
    }
    connection = await connecting;
    expect(openingFenced).toBe(true);
    expect(urlFenced).toBe(true);
    const loaded = await waitingTokens;
    expect(loaded).not.toBeNull();
    expect(server.issuedTokens.has(loaded!.access_token)).toBe(true);
    expect(await connection.isConnected()).toBe(true);
    expect((await connection.fetchTools()).some((tool) => tool.name === 'echo')).toBe(true);
    expect(oauthStart).toHaveBeenCalledTimes(1);
    expect(server.tokenRequests.filter((r) => r.grantType === 'refresh_token')).toHaveLength(1);
  });

  it.each([
    {
      status: 503,
      error: 'temporarily_unavailable',
      scope: 'read',
      discovery: false,
      coordinate: false,
    },
    { status: 503, error: 'invalid_client', scope: 'read', discovery: false, coordinate: false },
    { status: 429, error: 'invalid_grant', scope: '', discovery: false, coordinate: false },
    { status: 429, error: 'invalid_scope', scope: 'read', discovery: true, coordinate: true },
    { status: 503, error: 'invalid_client', scope: 'read', discovery: true, coordinate: true },
    { status: 408, error: 'invalid_grant', scope: '', discovery: false, coordinate: true },
  ])(
    'preserves authorization through HTTP $status ($error, discovery=$discovery), then retries without consent',
    async ({ status, error, scope, discovery, coordinate }) => {
      let unavailable = true;
      server = await createOAuthMCPServer({
        issueRefreshTokens: true,
        rotateRefreshTokens: true,
        requireResourceParameter: true,
        refreshFailure: () =>
          unavailable ? { status, body: JSON.stringify({ error }) } : undefined,
      });
      const initial = await issueTokens(server, scope);
      await storeTokens(tokenStore, server, { ...initial, expires_at: Date.now() - 1000 }, scope);
      const flowManager = createFlowManager();
      const oauthStart = jest.fn();
      const tokenMethods = {
        findToken: tokenStore.findToken,
        createToken: tokenStore.createToken,
        updateToken: tokenStore.updateToken,
        deleteTokens: tokenStore.deleteTokens,
      };
      const snapshot = () =>
        Promise.all([
          tokenStore.findToken({
            userId: USER_ID,
            type: 'mcp_oauth_refresh',
            identifier: `mcp:${SERVER_NAME}:refresh`,
          }),
          tokenStore.findToken({
            userId: USER_ID,
            type: 'mcp_oauth_client',
            identifier: `mcp:${SERVER_NAME}:client`,
          }),
        ]);
      const before = await snapshot();
      const basic = {
        serverName: SERVER_NAME,
        serverConfig: {
          type: 'streamable-http' as const,
          url: server.url,
          initTimeout: 15000,
          requiresOAuth: true,
          oauthRefreshCoordination: coordinate,
        },
      };
      const options = {
        useOAuth: true as const,
        user: { id: USER_ID } as IUser,
        flowManager,
        tokenMethods,
        oauthStart,
        returnOnOAuth: true,
      };
      const attempt = () =>
        discovery
          ? MCPConnectionFactory.discoverTools(basic, options)
          : MCPConnectionFactory.create(basic, options);
      await expect(attempt()).rejects.toMatchObject({ name: 'MCPTokenRefreshUnavailableError' });
      expect(oauthStart).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
      expect(server.issuedRefreshTokens.has(initial.refresh_token!)).toBe(true);
      expect(server.tokenRequests.filter((r) => r.grantType === 'refresh_token')).toHaveLength(1);

      unavailable = false;
      const recovered = await attempt();
      connection = 'connection' in recovered ? recovered.connection : recovered;
      expect(connection).not.toBeNull();
      expect(await connection!.isConnected()).toBe(true);
      expect((await connection!.fetchTools()).some((tool) => tool.name === 'echo')).toBe(true);
      expect(oauthStart).not.toHaveBeenCalled();
      expect(server.tokenRequests.filter((r) => r.grantType === 'authorization_code')).toHaveLength(
        1,
      );
      expect(server.tokenRequests.filter((r) => r.grantType === 'refresh_token')).toHaveLength(2);
      const [rotated] = await snapshot();
      expect(rotated?.token).not.toBe(before[0]?.token);
      expect(server.issuedRefreshTokens.has(rotated!.token.replace(/^enc:/, ''))).toBe(true);
    },
  );

  it.each(['invalid_client', 'invalid_grant'])(
    'still requests consent for a permanent HTTP 400 %s',
    async (error) => {
      const secret = 'sentinel-provider-refresh-credential';
      server = await createOAuthMCPServer({
        issueRefreshTokens: true,
        refreshFailure: () => ({
          status: 400,
          body: JSON.stringify({ error, error_description: secret }),
        }),
      });
      const initial = await issueTokens(server);
      await storeTokens(tokenStore, server, { ...initial, expires_at: Date.now() - 1000 });
      const oauthStart = jest.fn();
      const flowManager = createFlowManager();
      try {
        await expect(
          MCPConnectionFactory.create(
            {
              serverName: SERVER_NAME,
              serverConfig: { type: 'streamable-http', url: server.url, requiresOAuth: true },
            },
            {
              useOAuth: true,
              user: { id: USER_ID } as IUser,
              flowManager,
              returnOnOAuth: true,
              oauthStart,
              tokenMethods: {
                findToken: tokenStore.findToken,
                createToken: tokenStore.createToken,
                replaceTokenIfCurrent: jest.fn(),
                updateToken: tokenStore.updateToken,
                deleteTokens: tokenStore.deleteTokens,
              },
            },
          ),
        ).rejects.toThrow('OAuth flow initiated');
        expect(oauthStart).toHaveBeenCalledTimes(1);
        expect(inspect(jest.mocked(logger.error).mock.calls, { depth: null })).not.toContain(
          secret,
        );
      } finally {
        await flowManager.deleteFlow(
          MCPOAuthHandler.generateFlowId(USER_ID, SERVER_NAME),
          'mcp_oauth',
        );
      }
    },
  );

  it('silently refreshes a server-rejected token and reconnects with the MCP resource parameter', async () => {
    server = await createOAuthMCPServer({
      issueRefreshTokens: true,
      requireResourceParameter: true,
      tokenScopes: ['read'],
      scopesSupported: ['read'],
    });
    const initialTokens = await issueTokens(server);
    await storeTokens(tokenStore, server, initialTokens);

    server.issuedTokens.delete(initialTokens.access_token);

    connection = await MCPConnectionFactory.create(
      {
        serverName: SERVER_NAME,
        serverConfig: {
          type: 'streamable-http',
          url: server.url,
          initTimeout: 15000,
        },
      },
      {
        useOAuth: true,
        user: { id: USER_ID } as IUser,
        flowManager: createFlowManager(),
        tokenMethods: {
          findToken: tokenStore.findToken,
          createToken: tokenStore.createToken,
          replaceTokenIfCurrent: jest.fn(),
          updateToken: tokenStore.updateToken,
          deleteTokens: tokenStore.deleteTokens,
        },
      },
    );

    expect(await connection.isConnected()).toBe(true);
    const tools = await connection.fetchTools();
    expect(tools.some((tool) => tool.name === 'echo')).toBe(true);

    const refreshRequest = server.tokenRequests.find(
      (request) => request.grantType === 'refresh_token',
    );
    expect(refreshRequest).toEqual(
      expect.objectContaining({
        resource: server.resourceUrl,
        clientId: CLIENT_ID,
      }),
    );

    const storedAccessToken = await tokenStore.findToken({
      userId: USER_ID,
      type: 'mcp_oauth',
      identifier: `mcp:${SERVER_NAME}`,
    });
    expect(storedAccessToken?.token).not.toBe(`enc:${initialTokens.access_token}`);
  });

  it('recovers a tool call rejected after connection and retries with the refreshed token', async () => {
    server = await createOAuthMCPServer({
      issueRefreshTokens: true,
      requireResourceParameter: true,
      tokenScopes: ['read'],
      scopesSupported: ['read'],
    });
    const initialTokens = await issueTokens(server);
    await storeTokens(tokenStore, server, initialTokens);
    const flowManager = createFlowManager();
    const tokenMethods = {
      findToken: tokenStore.findToken,
      createToken: tokenStore.createToken,
      replaceTokenIfCurrent: jest.fn(),
      updateToken: tokenStore.updateToken,
      deleteTokens: tokenStore.deleteTokens,
    };
    const serverConfig = {
      type: 'streamable-http' as const,
      url: server.url,
      initTimeout: 15000,
      requiresOAuth: true,
    };

    connection = await MCPConnectionFactory.create(
      { serverName: SERVER_NAME, serverConfig },
      {
        useOAuth: true,
        user: { id: USER_ID } as IUser,
        flowManager,
        tokenMethods,
      },
    );
    server.issuedTokens.delete(initialTokens.access_token);
    const isConnectedSpy = jest.spyOn(connection, 'isConnected').mockResolvedValueOnce(true);

    const manager = new MCPManager();
    jest.spyOn(manager, 'getConnection').mockResolvedValue(connection);
    const registrySpy = jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      isAppServerConfig: jest.fn().mockResolvedValue(false),
      isHiddenFromPrincipal: jest.fn().mockResolvedValue(false),
      resolveAllowlists: jest.fn().mockResolvedValue({
        allowedDomains: null,
        allowedAddresses: null,
        useSSRFProtection: false,
      }),
    } as unknown as MCPServersRegistry);
    const oauthStart = jest.fn(async (_authorizationUrl: string): Promise<void> => undefined);

    try {
      await expect(
        manager.callTool({
          user: { id: USER_ID } as IUser,
          serverName: SERVER_NAME,
          serverConfig,
          toolName: 'echo',
          toolArguments: { message: 'runtime refresh' },
          provider: 'openai',
          flowManager,
          tokenMethods,
          oauthStart,
        }),
      ).resolves.toBeDefined();

      expect(
        server.tokenRequests.filter((request) => request.grantType === 'refresh_token'),
      ).toHaveLength(1);
      expect(oauthStart).not.toHaveBeenCalled();
    } finally {
      isConnectedSpy.mockRestore();
      registrySpy.mockRestore();
    }
  });

  it.each([undefined, true])(
    'coalesces concurrent rejection persistence and refresh (coordination: %s)',
    async (oauthRefreshCoordination) => {
      server = await createOAuthMCPServer({
        issueRefreshTokens: true,
        refreshGate: async () => {
          server.issuedTokens.clear();
        },
      });
      const initialTokens = await storeTokens(tokenStore, server, await issueTokens(server));
      const flowManager = createFlowManager();
      let rejectionStarted!: () => void;
      let releaseRejection!: () => void;
      let firstRecoveryDone!: () => void;
      const started = new Promise<void>((resolve) => (rejectionStarted = resolve));
      const blocked = new Promise<void>((resolve) => (releaseRejection = resolve));
      const recovered = new Promise<void>((resolve) => (firstRecoveryDone = resolve));
      let holdingRejection = false;
      const updateToken: TokenMethods['updateToken'] = async (query, update) => {
        const marker =
          update.metadata instanceof Map
            ? update.metadata.get('rejected_credential_set_id')
            : update.metadata?.rejected_credential_set_id;
        if (marker === initialTokens.credential_set_id) {
          holdingRejection = true;
          rejectionStarted();
          await blocked;
          holdingRejection = false;
        }
        return tokenStore.updateToken(query, update);
      };
      const basic = {
        serverName: SERVER_NAME,
        serverConfig: {
          type: 'streamable-http' as const,
          url: server.url,
          requiresOAuth: true,
          oauthRefreshCoordination,
        },
        ephemeralConnection: true,
      };
      const options = {
        useOAuth: true as const,
        user: { id: USER_ID } as IUser,
        flowManager,
        tokenMethods: {
          findToken: tokenStore.findToken,
          createToken: tokenStore.createToken,
          replaceTokenIfCurrent: jest.fn(),
          updateToken,
          deleteTokens: tokenStore.deleteTokens,
        },
      };
      connection = await MCPConnectionFactory.create(basic, options);
      const second = await MCPConnectionFactory.create(basic, options);
      const cleanFirst = MCPConnectionFactory.attachRequestOAuthHandler(basic, options, connection);
      const cleanSecond = MCPConnectionFactory.attachRequestOAuthHandler(basic, options, second);
      type RecoveryHandler = (challenge: {
        serverUrl: string;
        rejectedCredentialSetId?: string;
      }) => Promise<void>;
      const firstHandler = connection.listeners(
        'oauthReauthenticationRequired',
      )[0] as RecoveryHandler;
      const secondHandler = second.listeners('oauthReauthenticationRequired')[0] as RecoveryHandler;
      const acquireLease = flowManager.acquireLease.bind(flowManager);
      const acquireSpy = jest
        .spyOn(flowManager, 'acquireLease')
        .mockImplementation(async (...args) => {
          if (holdingRejection) await recovered;
          return acquireLease(...args);
        });
      const generationSpy = jest.spyOn(flowManager, 'getLeaseGeneration');
      const challenge = {
        serverUrl: server.url,
        rejectedCredentialSetId: initialTokens.credential_set_id,
      };
      try {
        server.issuedTokens.delete(initialTokens.access_token);
        const firstRecovery = firstHandler(challenge);
        void firstRecovery.then(firstRecoveryDone, firstRecoveryDone);
        await started;
        const secondRecovery = secondHandler(challenge);
        await waitFor(() => generationSpy.mock.calls.length >= 2);
        releaseRejection();
        await Promise.all([firstRecovery, secondRecovery]);

        expect(
          server.tokenRequests.filter((request) => request.grantType === 'refresh_token'),
        ).toHaveLength(1);
        expect(connection.getOAuthCredentialSetId()).toBe(second.getOAuthCredentialSetId());
        cleanFirst();
        cleanSecond();
        await Promise.all([connection.disconnect(), second.disconnect()]);
        await Promise.all([connection.connect(), second.connect()]);
        const tools = await Promise.all([connection.fetchTools(), second.fetchTools()]);
        expect(tools.every((catalog) => catalog.some((tool) => tool.name === 'echo'))).toBe(true);
      } finally {
        releaseRejection();
        firstRecoveryDone();
        cleanFirst();
        cleanSecond();
        acquireSpy.mockRestore();
        generationSpy.mockRestore();
        await safeDisconnect(second);
      }
    },
  );

  it.each([undefined, false, true])(
    'joins a token-loader refresh during 401 recovery (coordination: %s)',
    async (oauthRefreshCoordination) => {
      server = await createOAuthMCPServer({
        issueRefreshTokens: true,
        refreshGate: async () => server.issuedTokens.clear(),
      });
      const initial = await storeTokens(tokenStore, server, await issueTokens(server));
      const flowManager = createFlowManager();
      const basic = {
        serverName: SERVER_NAME,
        serverConfig: {
          type: 'streamable-http' as const,
          url: server.url,
          requiresOAuth: true,
          oauthRefreshCoordination,
        },
      };
      const options = {
        useOAuth: true as const,
        user: { id: USER_ID } as IUser,
        flowManager,
        tokenMethods: {
          findToken: tokenStore.findToken,
          createToken: tokenStore.createToken,
          replaceTokenIfCurrent: jest.fn(),
          updateToken: tokenStore.updateToken,
          deleteTokens: tokenStore.deleteTokens,
        },
      };
      connection = await MCPConnectionFactory.create(basic, options);
      const cleanup = MCPConnectionFactory.attachRequestOAuthHandler(basic, options, connection);
      type RecoveryHandler = (challenge: {
        serverUrl: string;
        rejectedCredentialSetId?: string;
      }) => Promise<void>;
      const recover = connection.listeners('oauthReauthenticationRequired')[0] as RecoveryHandler;
      let publicationStarted!: () => void;
      let releasePublication!: () => void;
      let rejectionStarted!: () => void;
      const started = new Promise<void>((resolve) => (publicationStarted = resolve));
      const blocked = new Promise<void>((resolve) => (releasePublication = resolve));
      const rejection = new Promise<void>((resolve) => (rejectionStarted = resolve));
      const acquireLease = flowManager.acquireLease.bind(flowManager);
      const acquireSpy = jest.spyOn(flowManager, 'acquireLease').mockImplementation((...args) => {
        rejectionStarted();
        return acquireLease(...args);
      });
      try {
        server.issuedTokens.delete(initial.access_token);
        await tokenStore.updateToken(
          { userId: USER_ID, type: 'mcp_oauth', identifier: `mcp:${SERVER_NAME}` },
          { expiresIn: -1 },
        );
        const loading = new TokenLoadingFactory(basic, {
          ...options,
          flowManager: createFlowManager(),
          onOAuthCredentialsChanging: async () => async () => {
            publicationStarted();
            await blocked;
            return 'loader-publication';
          },
        }).loadTokens();
        void loading.catch(() => undefined);
        await started;
        const recovering = recover({
          serverUrl: server.url,
          rejectedCredentialSetId: initial.credential_set_id,
        });
        void recovering.catch(() => undefined);
        await rejection;
        releasePublication();
        const [loaded] = await Promise.all([loading, recovering]);

        expect(
          server.tokenRequests.filter((request) => request.grantType === 'refresh_token'),
        ).toHaveLength(1);
        expect(server.issuedTokens.has(loaded!.access_token)).toBe(true);
        cleanup();
        await connection.disconnect();
        await connection.connect();
        expect(loaded?.credential_set_id).toBe(connection.getOAuthCredentialSetId());
        expect(connection.getOAuthApprovalEpoch()).toBe(initial.credential_set_id);
        expect((await connection.fetchTools()).some((tool) => tool.name === 'echo')).toBe(true);
      } finally {
        releasePublication();
        cleanup();
        acquireSpy.mockRestore();
      }
    },
  );

  it('lets an in-flight request finish before a concurrent OAuth reconnect', async () => {
    let markSlowRequestStarted: (() => void) | undefined;
    let releaseFirstSlowRequest: (() => void) | undefined;
    const slowRequestStarted = new Promise<void>((resolve) => {
      markSlowRequestStarted = resolve;
    });
    const firstSlowRequestBlocked = new Promise<void>((resolve) => {
      releaseFirstSlowRequest = resolve;
    });
    let slowRequestCount = 0;
    server = await createOAuthMCPServer({
      issueRefreshTokens: true,
      requireResourceParameter: true,
      tokenScopes: ['read'],
      scopesSupported: ['read'],
      echoHandler: async (message) => {
        if (message === 'slow borrower' && slowRequestCount++ === 0) {
          markSlowRequestStarted?.();
          await firstSlowRequestBlocked;
        }
        return `echo: ${message}`;
      },
    });
    const initialTokens = await issueTokens(server);
    await storeTokens(tokenStore, server, initialTokens);
    const flowManager = createFlowManager();
    const tokenMethods = {
      findToken: tokenStore.findToken,
      createToken: tokenStore.createToken,
      replaceTokenIfCurrent: jest.fn(),
      updateToken: tokenStore.updateToken,
      deleteTokens: tokenStore.deleteTokens,
    };
    const serverConfig = {
      type: 'streamable-http' as const,
      url: server.url,
      initTimeout: 15000,
      requiresOAuth: true,
    };

    connection = await MCPConnectionFactory.create(
      { serverName: SERVER_NAME, serverConfig },
      {
        useOAuth: true,
        user: { id: USER_ID } as IUser,
        flowManager,
        tokenMethods,
      },
    );
    const connectSpy = jest.spyOn(connection, 'connect');
    const isConnectedSpy = jest.spyOn(connection, 'isConnected').mockResolvedValue(true);

    const manager = new MCPManager();
    jest.spyOn(manager, 'getConnection').mockResolvedValue(connection);
    const registrySpy = jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      isAppServerConfig: jest.fn().mockResolvedValue(false),
      isHiddenFromPrincipal: jest.fn().mockResolvedValue(false),
      resolveAllowlists: jest.fn().mockResolvedValue({
        allowedDomains: null,
        allowedAddresses: null,
        useSSRFProtection: false,
      }),
    } as unknown as MCPServersRegistry);
    const oauthStart = jest.fn(async (_authorizationUrl: string): Promise<void> => undefined);
    const callTool = (message: string) =>
      manager.callTool({
        user: { id: USER_ID } as IUser,
        serverName: SERVER_NAME,
        serverConfig,
        toolName: 'echo',
        toolArguments: { message },
        provider: 'openai',
        flowManager,
        tokenMethods,
        oauthStart,
      });

    try {
      const slowCall = callTool('slow borrower');
      await slowRequestStarted;
      server.issuedTokens.delete(initialTokens.access_token);

      const recoveringCall = callTool('recovery owner');
      await waitFor(
        () =>
          server.tokenRequests.filter((request) => request.grantType === 'refresh_token').length ===
          1,
      );

      expect(connectSpy).not.toHaveBeenCalled();
      expect(slowRequestCount).toBe(1);
      releaseFirstSlowRequest?.();

      await expect(Promise.all([slowCall, recoveringCall])).resolves.toHaveLength(2);
      expect(
        server.tokenRequests.filter((request) => request.grantType === 'refresh_token'),
      ).toHaveLength(1);
      expect(slowRequestCount).toBe(1);
      expect(oauthStart).not.toHaveBeenCalled();
    } finally {
      releaseFirstSlowRequest?.();
      connectSpy.mockRestore();
      isConnectedSpy.mockRestore();
      registrySpy.mockRestore();
    }
  });

  it('escalates to interactive OAuth when the resource rejects refreshed tokens during reconnect', async () => {
    server = await createOAuthMCPServer({
      issueRefreshTokens: true,
      requireResourceParameter: true,
      tokenScopes: ['read'],
      scopesSupported: ['read'],
      rejectRefreshTokens: 10,
    });
    const initialTokens = await issueTokens(server);
    await storeTokens(tokenStore, server, initialTokens);
    const flowManager = createFlowManager();
    const tokenMethods = {
      findToken: tokenStore.findToken,
      createToken: tokenStore.createToken,
      replaceTokenIfCurrent: jest.fn(),
      updateToken: tokenStore.updateToken,
      deleteTokens: tokenStore.deleteTokens,
    };
    const serverConfig = {
      type: 'streamable-http' as const,
      url: server.url,
      initTimeout: 15000,
      requiresOAuth: true,
    };

    connection = await MCPConnectionFactory.create(
      { serverName: SERVER_NAME, serverConfig },
      {
        useOAuth: true,
        user: { id: USER_ID } as IUser,
        flowManager,
        tokenMethods,
      },
    );
    server.issuedTokens.delete(initialTokens.access_token);
    const isConnectedSpy = jest.spyOn(connection, 'isConnected').mockResolvedValueOnce(true);

    const manager = new MCPManager();
    jest.spyOn(manager, 'getConnection').mockResolvedValue(connection);
    const registrySpy = jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      isAppServerConfig: jest.fn().mockResolvedValue(false),
      isHiddenFromPrincipal: jest.fn().mockResolvedValue(false),
      resolveAllowlists: jest.fn().mockResolvedValue({
        allowedDomains: null,
        allowedAddresses: null,
        useSSRFProtection: false,
      }),
    } as unknown as MCPServersRegistry);
    const oauthStart = jest.fn(
      async (_url: string, options?: t.OAuthStartOptions): Promise<void> => {
        options?.onPublished?.();
        const authorizedTokens = await issueTokens(server);
        const storedTokens = await storeTokens(tokenStore, server, authorizedTokens);
        const flowId = MCPOAuthHandler.generateFlowId(USER_ID, SERVER_NAME);
        await flowManager.completeFlow(flowId, 'mcp_oauth', storedTokens);
      },
    );

    try {
      await expect(
        manager.callTool({
          user: { id: USER_ID } as IUser,
          serverName: SERVER_NAME,
          serverConfig,
          toolName: 'echo',
          toolArguments: { message: 'interactive fallback' },
          provider: 'openai',
          flowManager,
          tokenMethods,
          oauthStart,
        }),
      ).resolves.toBeDefined();

      expect(
        server.tokenRequests.filter((request) => request.grantType === 'refresh_token'),
      ).toHaveLength(1);
      expect(oauthStart).toHaveBeenCalledTimes(1);
    } finally {
      isConnectedSpy.mockRestore();
      registrySpy.mockRestore();
    }
  });

  it('starts OAuth once the resource rejects the tokens a refresh issued while connecting', async () => {
    server = await createOAuthMCPServer({
      issueRefreshTokens: true,
      requireResourceParameter: true,
      tokenScopes: ['read'],
      scopesSupported: ['read'],
      rejectRefreshTokens: 10,
    });
    const initialTokens = await issueTokens(server);
    await storeTokens(tokenStore, server, initialTokens);
    server.issuedTokens.delete(initialTokens.access_token);

    const oauthStart = jest.fn(async (_authorizationUrl: string): Promise<void> => undefined);
    await expect(
      MCPConnectionFactory.create(
        {
          serverName: SERVER_NAME,
          serverConfig: {
            type: 'streamable-http',
            url: server.url,
            initTimeout: 15000,
          },
        },
        {
          useOAuth: true,
          user: { id: USER_ID } as IUser,
          flowManager: createFlowManager(),
          tokenMethods: {
            findToken: tokenStore.findToken,
            createToken: tokenStore.createToken,
            replaceTokenIfCurrent: jest.fn(),
            updateToken: tokenStore.updateToken,
            deleteTokens: tokenStore.deleteTokens,
          },
          returnOnOAuth: true,
          oauthStart,
        },
      ),
    ).rejects.toThrow();

    expect(
      server.tokenRequests.filter((request) => request.grantType === 'refresh_token'),
    ).toHaveLength(1);
    expect(oauthStart).toHaveBeenCalledTimes(1);
    const authorizationUrl = new URL(oauthStart.mock.calls[0][0]);
    expect(authorizationUrl.searchParams.get('resource')).toBe(server.resourceUrl);
    await expect(
      MCPTokenStorage.hasStoredAuthorization({
        userId: USER_ID,
        serverName: SERVER_NAME,
        findToken: tokenStore.findToken,
        validateClientBinding: (clientInfo, metadata) =>
          MCPOAuthHandler.assertStoredClientBinding(SERVER_NAME, server.url, clientInfo, metadata),
      }),
    ).resolves.toEqual({ authorized: false, signInEnded: true });
  });

  it('does not silently refresh an SDK insufficient_scope challenge before starting OAuth', async () => {
    server = await createOAuthMCPServer({
      issueRefreshTokens: true,
      requireResourceParameter: true,
      tokenScopes: ['read'],
      requiredScopes: ['write'],
      scopesSupported: ['write'],
    });
    const initialTokens = await issueTokens(server);
    await storeTokens(tokenStore, server, initialTokens);

    const oauthStart = jest.fn(async (_authorizationUrl: string): Promise<void> => undefined);
    await expect(
      MCPConnectionFactory.create(
        {
          serverName: SERVER_NAME,
          serverConfig: {
            type: 'streamable-http',
            url: server.url,
            initTimeout: 15000,
          },
        },
        {
          useOAuth: true,
          user: { id: USER_ID } as IUser,
          flowManager: createFlowManager(),
          tokenMethods: {
            findToken: tokenStore.findToken,
            createToken: tokenStore.createToken,
            replaceTokenIfCurrent: jest.fn(),
            updateToken: tokenStore.updateToken,
            deleteTokens: tokenStore.deleteTokens,
          },
          returnOnOAuth: true,
          oauthStart,
        },
      ),
    ).rejects.toThrow();

    expect(
      server.tokenRequests.filter((request) => request.grantType === 'refresh_token'),
    ).toHaveLength(0);
    expect(oauthStart).toHaveBeenCalledTimes(1);
    const authorizationUrl = new URL(oauthStart.mock.calls[0][0]);
    expect(authorizationUrl.searchParams.get('resource')).toBe(server.resourceUrl);
    expect(authorizationUrl.searchParams.get('scope')).toBe('write');
  });

  function scheduleProbe(tokenMethods: TokenMethods, flowManager = createFlowManager()) {
    const config: t.ParsedServerConfig = {
      type: 'streamable-http',
      url: server.url,
      requiresOAuth: true,
    };
    jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      isAppServerConfig: async () => false,
      isHiddenFromPrincipal: async () => false,
      resolveAllowlists: async () => ({
        allowedDomains: [new URL(server.url).host],
        allowedAddresses: [new URL(server.url).host],
        useSSRFProtection: true,
      }),
    } as unknown as MCPServersRegistry);
    const manager = new MCPManager();
    const preflight = createScheduleMCPPreflight({
      resolveAgentGraphAccess: async () => {
        throw new Error('Unexpected agent graph lookup');
      },
      getAgentGraphNodes: async () => [
        {
          id: 'agent',
          provider: 'openAI',
          model: 'gpt-test',
          tools: [`echo${Constants.mcp_delimiter}${SERVER_NAME}`],
        },
      ],
      getModelsConfig: async () => ({ openAI: ['gpt-test'] }),
      getRoleByName: async () =>
        ({
          permissions: { [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true } },
        }) as IRole,
      getUser: async (id) =>
        ({ id, tenantId: tenantStorage.getStore()?.tenantId, role: 'USER' }) as IUser,
      getAppConfig: async () => ({
        config: {},
        fileStrategy: FileSources.local,
        imageOutputType: 'png',
        endpoints: { agents: { capabilities: [AgentCapabilities.tools] } },
      }),
      ensureConfigServers: async () => ({}),
      getServerConfigs: async () => ({ [SERVER_NAME]: config }),
      findPluginAuthsByKeys: async () => [],
      connect: (options) =>
        manager.getConnection({
          ...options,
          flowManager,
          tokenMethods,
        }),
    });
    return (user: { id: string; tenantId?: string }) =>
      preflight('agent', user, { concurrency: 1, scheduleId: 'schedule' });
  }

  describe('scheduled readiness with stored direct OAuth', () => {
    it('does not reuse a stored direct OAuth grant across schedule owners or tenants', async () => {
      const mongo = await MongoMemoryServer.create();
      try {
        await mongoose.connect(mongo.getUri(), { autoIndex: false });
        createModels(mongoose);
        const methods = createMethods(mongoose);
        const owner = { id: new mongoose.Types.ObjectId().toString(), tenantId: 'tenant-a' };
        const other = { id: new mongoose.Types.ObjectId().toString(), tenantId: owner.tenantId };
        const sameId = { ...owner, tenantId: 'tenant-b' };
        const authorized: string[] = [];
        server = await createOAuthMCPServer({
          issueRefreshTokens: true,
          requireResourceParameter: true,
          onResourceRequest: ({ headers }) => {
            if (headers.authorization) authorized.push(headers.authorization);
          },
        });
        const tokens = await issueTokens(server);
        await tenantStorage.run({ tenantId: owner.tenantId, userId: owner.id }, async () => {
          await storeTokens(methods, server, tokens, 'read', owner.id);
        });
        const probe = scheduleProbe(methods);
        const check = (principal: typeof owner) =>
          tenantStorage.run({ tenantId: principal.tenantId, userId: principal.id }, async () =>
            probe(principal),
          );
        const ready = [{ server: SERVER_NAME, status: 'ready' }];
        await expect(check(owner)).resolves.toEqual(ready);
        expect(authorized).toContain(`Bearer ${tokens.access_token}`);
        authorized.length = 0;
        for (const principal of [other, sameId]) {
          await expect(check(principal)).rejects.toMatchObject({
            code: 'mcp_reauth_required',
            outcomes: [{ server: SERVER_NAME, status: 'mcp_reauth_required' }],
          });
        }
        expect(authorized).toEqual([]);
        expect(server.tokenRequests.map(({ grantType }) => grantType)).toEqual([
          'authorization_code',
        ]);
        await expect(check(owner)).resolves.toEqual(ready);
      } finally {
        await mongoose.disconnect();
        await mongo.stop();
      }
    }, 30_000);

    it.each([
      { grant: 'fresh', status: 'ready', refreshes: 0 },
      { grant: 'expired', status: 'ready', refreshes: 1 },
      { grant: 'absent', status: 'mcp_reauth_required', refreshes: 0 },
      { grant: 'revoked', status: 'mcp_reauth_required', refreshes: 1 },
      { grant: 'no refresh token', status: 'mcp_reauth_required', refreshes: 0 },
      { grant: 'provider unavailable', status: 'mcp_unavailable', refreshes: 1 },
      { grant: 'store unavailable', status: 'mcp_unavailable', refreshes: 0 },
    ])('reports $status when the grant is $grant', async ({ grant, status, refreshes }) => {
      const detail = 'sentinel provider or store detail';
      server = await createOAuthMCPServer({
        issueRefreshTokens: grant !== 'no refresh token',
        rotateRefreshTokens: true,
        requireResourceParameter: true,
        refreshFailure: () => {
          if (grant === 'revoked') return { status: 400, body: '{"error":"invalid_grant"}' };
          if (grant === 'provider unavailable') {
            return {
              status: 503,
              body: JSON.stringify({ error: 'temporarily_unavailable', error_description: detail }),
            };
          }
        },
      });
      if (grant !== 'absent') {
        const tokens = await issueTokens(server);
        await storeTokens(tokenStore, server, {
          ...tokens,
          expires_at: grant === 'fresh' ? tokens.expires_at : Date.now() - 1000,
        });
      }
      const findToken: TokenMethods['findToken'] = async (...args) => {
        if (grant === 'store unavailable') throw new Error(detail);
        return tokenStore.findToken(...args);
      };
      const check = () =>
        scheduleProbe({
          findToken,
          createToken: tokenStore.createToken,
          replaceTokenIfCurrent: async () => {
            throw new Error('Unexpected conditional token replacement');
          },
          updateToken: tokenStore.updateToken,
          deleteTokens: tokenStore.deleteTokens,
        })({ id: USER_ID });

      const outcomes = [{ server: SERVER_NAME, status }];
      if (status === 'ready') {
        await expect(check()).resolves.toEqual(outcomes);
        await expect(check()).resolves.toEqual(outcomes);
      } else {
        await expect(check()).rejects.toMatchObject({
          code: status,
          outcomes,
          message: `${status}: ${JSON.stringify(outcomes)}`,
        });
      }
      expect(
        server.tokenRequests.filter((request) => request.grantType === 'refresh_token'),
      ).toHaveLength(refreshes);
      expect(
        server.tokenRequests.filter((request) => request.grantType === 'authorization_code'),
      ).toHaveLength(grant === 'absent' ? 0 : 1);
    });
  });

  describe('a caller nobody can sign in for', () => {
    const user = { id: USER_ID } as IUser;
    const reauthRequired = { name: 'OAuthPromptUnattendedError', code: 'mcp_reauth_required' };
    let restore: Array<() => void> = [];

    afterEach(() => {
      for (const undo of restore) undo();
      restore = [];
    });

    function deferred() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => (resolve = done));
      return { promise, resolve };
    }

    /** The registry, as far as opening a connection to the test server asks it. */
    function allowServer(): void {
      const registrySpy = jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
        isAppServerConfig: jest.fn().mockResolvedValue(false),
        isHiddenFromPrincipal: jest.fn().mockResolvedValue(false),
        resolveAllowlists: jest.fn().mockResolvedValue({
          allowedDomains: [new URL(server.url).host],
          allowedAddresses: [new URL(server.url).host],
          useSSRFProtection: true,
        }),
      } as unknown as MCPServersRegistry);
      restore.push(() => registrySpy.mockRestore());
    }

    /** A live connection whose access token the resource has since revoked. */
    async function connectThenRevoke(options: OAuthTestServerOptions = {}) {
      server = await createOAuthMCPServer({
        issueRefreshTokens: true,
        requireResourceParameter: true,
        tokenScopes: ['read'],
        scopesSupported: ['read'],
        ...options,
      });
      const initialTokens = await issueTokens(server);
      await storeTokens(tokenStore, server, initialTokens);
      const flowManager = createFlowManager();
      const tokenMethods = {
        findToken: tokenStore.findToken,
        createToken: tokenStore.createToken,
        replaceTokenIfCurrent: jest.fn(),
        updateToken: tokenStore.updateToken,
        deleteTokens: tokenStore.deleteTokens,
      };
      const serverConfig = {
        type: 'streamable-http' as const,
        url: server.url,
        initTimeout: 15000,
        requiresOAuth: true,
      };
      connection = await MCPConnectionFactory.create(
        { serverName: SERVER_NAME, serverConfig },
        { useOAuth: true, user, flowManager, tokenMethods },
      );
      server.issuedTokens.delete(initialTokens.access_token);
      const isConnectedSpy = jest.spyOn(connection, 'isConnected').mockResolvedValueOnce(true);
      const manager = new MCPManager();
      jest.spyOn(manager, 'getConnection').mockResolvedValue(connection);
      const registrySpy = jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
        isAppServerConfig: jest.fn().mockResolvedValue(false),
        isHiddenFromPrincipal: jest.fn().mockResolvedValue(false),
        resolveAllowlists: jest.fn().mockResolvedValue({
          allowedDomains: null,
          allowedAddresses: null,
          useSSRFProtection: false,
        }),
      } as unknown as MCPServersRegistry);
      restore.push(
        () => isConnectedSpy.mockRestore(),
        () => registrySpy.mockRestore(),
      );

      const callTool = (
        overrides: Partial<Parameters<MCPManager['callTool']>[0]> = {},
      ): Promise<t.FormattedToolResponse> =>
        manager.callTool({
          user,
          serverName: SERVER_NAME,
          serverConfig,
          toolName: 'echo',
          toolArguments: { message: 'unattended' },
          provider: 'openai',
          flowManager,
          tokenMethods,
          ...overrides,
        });
      /** What the owner does in the browser: authorize, then the callback completes the flow. */
      const completeSignIn = async () => {
        const stored = await storeTokens(tokenStore, server, await issueTokens(server));
        await flowManager.completeFlow(
          MCPOAuthHandler.generateFlowId(USER_ID, SERVER_NAME),
          'mcp_oauth',
          stored,
        );
      };
      /** The owner's browser: shown the prompt, signs in only when the test says so. */
      const shown = deferred();
      const signIn = deferred();
      const ownerOAuthStart = jest.fn(
        async (_url: string, startOptions?: t.OAuthStartOptions): Promise<void> => {
          startOptions?.onPublished?.();
          shown.resolve();
          await signIn.promise;
          await completeSignIn();
        },
      );
      const refreshes = () =>
        server.tokenRequests.filter((request) => request.grantType === 'refresh_token').length;
      return { callTool, ownerOAuthStart, shown, signIn, refreshes };
    }

    it('does not start a sign-in or wait for one when it opens a connection', async () => {
      server = await createOAuthMCPServer({ requireResourceParameter: true });
      allowServer();
      const neverPublished = jest.fn();
      const flowManager = createFlowManager();

      await expect(
        new MCPManager().getUserConnection({
          serverName: SERVER_NAME,
          user,
          serverConfig: {
            type: 'streamable-http',
            url: server.url,
            initTimeout: 15000,
            requiresOAuth: true,
          },
          flowManager,
          tokenMethods: {
            findToken: tokenStore.findToken,
            createToken: tokenStore.createToken,
            replaceTokenIfCurrent: jest.fn(),
            updateToken: tokenStore.updateToken,
            deleteTokens: tokenStore.deleteTokens,
          },
          oauthStart: neverPublished,
          unattended: true,
        }),
      ).rejects.toMatchObject(reauthRequired);

      /** Unguarded, this call publishes the prompt and waits out the OAuth handling timeout. */
      expect(neverPublished).not.toHaveBeenCalled();
      /** A pending one would show the person a sign-in under way that they cannot get to. */
      const flowId = MCPOAuthHandler.generateFlowId(USER_ID, SERVER_NAME);
      expect(await flowManager.getFlowState(flowId, 'mcp_oauth')).toBeFalsy();
    });

    describe('when it opens a connection and returns on sign-in, as a tool load does', () => {
      const flowId = MCPOAuthHandler.generateFlowId(USER_ID, SERVER_NAME);

      async function signInRequired() {
        server = await createOAuthMCPServer({ requireResourceParameter: true });
        allowServer();
        const flowManager = createFlowManager();
        const manager = new MCPManager();
        const open = (options: Pick<t.UserMCPConnectionOptions, 'unattended' | 'oauthStart'>) =>
          manager.getUserConnection({
            serverName: SERVER_NAME,
            user,
            serverConfig: {
              type: 'streamable-http',
              url: server.url,
              initTimeout: 15000,
              requiresOAuth: true,
            },
            flowManager,
            tokenMethods: {
              findToken: tokenStore.findToken,
              createToken: tokenStore.createToken,
              replaceTokenIfCurrent: jest.fn(),
              updateToken: tokenStore.updateToken,
              deleteTokens: tokenStore.deleteTokens,
            },
            returnOnOAuth: true,
            ...options,
          });
        /** The owner's own run, attended: shown the prompt, which stays open for them. */
        const ownerPrompt = async () => {
          const shown = deferred();
          const owner = open({
            oauthStart: async (_url, startOptions) => {
              startOptions?.onPublished?.();
              shown.resolve();
            },
          }).catch(() => undefined);
          await shown.promise;
          await owner;
          expect((await flowManager.getFlowState(flowId, 'mcp_oauth'))?.status).toBe('PENDING');
        };
        return { open, flowManager, ownerPrompt };
      }

      it('needs sign-in when no sign-in is open for the server', async () => {
        const { open, flowManager } = await signInRequired();
        const neverPublished = jest.fn();
        const error = await open({ unattended: true, oauthStart: neverPublished }).catch(
          (reason: unknown) => reason,
        );
        expect(error).toMatchObject(reauthRequired);
        expect(mcpFailure({ error })).toEqual({ status: 'mcp_reauth_required' });
        expect(neverPublished).not.toHaveBeenCalled();
        expect(await flowManager.getFlowState(flowId, 'mcp_oauth')).toBeFalsy();
      });

      it("needs sign-in while the owner's sign-in is open", async () => {
        const { open, ownerPrompt } = await signInRequired();
        await ownerPrompt();
        const error = await open({ unattended: true }).catch((reason: unknown) => reason);
        expect(error).toMatchObject(reauthRequired);
        expect(mcpFailure({ error })).toEqual({ status: 'mcp_reauth_required' });
      });

      it("needs sign-in when the owner's sign-in ends as the caller reaches it", async () => {
        const { open, flowManager, ownerPrompt } = await signInRequired();
        await ownerPrompt();
        // The owner's wait ends right after the caller's connection first finds their prompt open.
        const read = flowManager.getFlowState.bind(flowManager);
        let reads = 0;
        jest.spyOn(flowManager, 'getFlowState').mockImplementation(async (id, type) => {
          const state = await read(id, type);
          if (id === flowId && state?.status === 'PENDING' && ++reads === 1) {
            await flowManager.failFlow(flowId, 'mcp_oauth', 'sign-in wait timed out');
          }
          return state;
        });

        const error = await open({ unattended: true }).catch((reason: unknown) => reason);

        expect(reads).toBeGreaterThan(0);
        expect(error).toMatchObject(reauthRequired);
        expect(mcpFailure({ error })).toEqual({ status: 'mcp_reauth_required' });
      });

      describe('for a run started by an event an API key posted', () => {
        const agentId = 'agent_a';

        /** The tool load of such a run, opening the server as its trusted context says to. */
        async function eventRun(
          mcpStrict: boolean,
          open: Awaited<ReturnType<typeof signInRequired>>['open'],
        ) {
          const req = {
            user: { id: USER_ID },
            ...asTurn({ triggered: true }),
            body: {
              agent_id: agentId,
              clientRequestId: 'trigger_abc',
              agentTrigger: {
                event: {
                  id: 'event-1',
                  type: 'review.submitted',
                  occurredAt: 1_000,
                  source: { type: 'remote_api_key', id: 'key-1' },
                },
              },
            },
          };
          const run = createTriggerExecutionContext(req);
          const deps = { getAgentApiKeyById: async () => ({ mcpStrict }) };
          await resolveEventMCPStrict(req, null, deps, run);
          const context = getMCPRequestContext(req, undefined, { cleanupOnResponse: false });
          const prompted = jest.fn();
          const error = await open({ unattended: run?.unattended, oauthStart: prompted }).catch(
            (reason: unknown) => reason,
          );
          noteMCPLoadFailure(context, SERVER_NAME, { error });
          endMCPLoad(context, agentId, [{ server: SERVER_NAME, listed: false }]);
          // The run has a generation stream, which is what an attended run is prompted on.
          const waits = shouldAwaitOAuthSignIn({
            streamId: 'stream-1',
            unattended: run?.unattended,
            pending: 1,
          });
          return { req, prompted, waits };
        }

        const needsSignIn = { server: SERVER_NAME, agentId, status: 'mcp_reauth_required' };

        it.each([
          ['no sign-in is open', false],
          ["the owner's sign-in is open", true],
        ])('goes on without the server, named on the run, when %s', async (_label, opened) => {
          const { open, ownerPrompt } = await signInRequired();
          if (opened) await ownerPrompt();

          const { req, prompted, waits } = await eventRun(false, open);

          expect(prompted).not.toHaveBeenCalled();
          expect(waits).toBe(false);
          expect(checkMCPLoad(req)).toEqual([{ ...needsSignIn, skipped: true }]);
          expect(getMCPLoad(req)).toEqual([{ ...needsSignIn, skipped: true }]);
        });

        it('is refused before it starts when its key is strict', async () => {
          const { open } = await signInRequired();

          const { req, prompted, waits } = await eventRun(true, open);

          expect(prompted).not.toHaveBeenCalled();
          expect(waits).toBe(false);
          expect(() => checkMCPLoad(req)).toThrow(
            expect.objectContaining({ code: 'mcp_reauth_required', outcomes: [needsSignIn] }),
          );
          expect(getMCPLoad(req)).toEqual([needsSignIn]);
        });
      });
    });

    it('fails a rejected tool call that only a person could recover', async () => {
      const { callTool, refreshes } = await connectThenRevoke({ rejectRefreshTokens: 10 });
      const neverPublished = jest.fn();

      await expect(
        callTool({ unattended: true, oauthStart: neverPublished }),
      ).rejects.toMatchObject(reauthRequired);

      expect(refreshes()).toBe(1);
      expect(neverPublished).not.toHaveBeenCalled();
    });

    it('still recovers through a silent refresh', async () => {
      const { callTool, refreshes } = await connectThenRevoke();
      const neverPublished = jest.fn();

      await expect(
        callTool({ unattended: true, oauthStart: neverPublished }),
      ).resolves.toBeDefined();

      expect(refreshes()).toBe(1);
      expect(neverPublished).not.toHaveBeenCalled();
    });

    it("leaves the owner's open sign-in running and does not wait on it", async () => {
      const { callTool, ownerOAuthStart, shown, signIn } = await connectThenRevoke({
        rejectRefreshTokens: 1,
      });

      const ownerCall = callTool({ oauthStart: ownerOAuthStart });
      await shown.promise;

      await expect(callTool({ unattended: true })).rejects.toMatchObject(reauthRequired);
      expect(ownerOAuthStart).toHaveBeenCalledTimes(1);

      signIn.resolve();
      await expect(ownerCall).resolves.toBeDefined();
    });

    it('leaves a shared recovery when it stops being silent', async () => {
      const refreshHeld = deferred();
      const releaseRefresh = deferred();
      const { callTool, ownerOAuthStart, shown, signIn } = await connectThenRevoke({
        rejectRefreshTokens: 1,
        refreshGate: () => {
          refreshHeld.resolve();
          return releaseRefresh.promise;
        },
      });

      const ownerCall = callTool({ oauthStart: ownerOAuthStart });
      await refreshHeld.promise;
      let outcome: unknown;
      const unattendedCall = callTool({ unattended: true }).then(
        () => (outcome = 'resolved'),
        (error) => (outcome = error),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(outcome).toBeUndefined();

      releaseRefresh.resolve();
      await unattendedCall;
      expect(outcome).toMatchObject(reauthRequired);
      await shown.promise;

      signIn.resolve();
      await expect(ownerCall).resolves.toBeDefined();
    });
  });
});
