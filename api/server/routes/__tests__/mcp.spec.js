const crypto = require('crypto');
const { inspect } = require('util');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const cookieParser = require('cookie-parser');
const {
  getBasePath,
  PENDING_STALE_MS,
  MCPApiKeyReentryRequiredError,
  MCPOAuthSecretReentryRequiredError,
} = require('@librechat/api');
const { TERMS_NOT_ACCEPTED_CODE } = require('librechat-data-provider');
const { MongoMemoryServer } = require('mongodb-memory-server');

function generateTestCsrfToken(flowId) {
  return crypto
    .createHmac('sha256', process.env.JWT_SECRET)
    .update(flowId)
    .digest('hex')
    .slice(0, 32);
}

const mockRegistryInstance = {
  getServerConfig: jest.fn(),
  getStoredServerConfig: jest.fn(),
  markStoredProxy: jest.fn((_serverName, config) => config),
  getOAuthServers: jest.fn(),
  getAllServerConfigs: jest.fn(),
  ensureConfigServers: jest.fn().mockResolvedValue({}),
  addServer: jest.fn(),
  inspectServerUpdate: jest.fn(),
  commitDBServerUpdate: jest.fn(),
  updateServer: jest.fn(),
  removeServer: jest.fn(),
  getAllowedDomains: jest.fn().mockReturnValue(null),
  getAllowedAddresses: jest.fn().mockReturnValue(null),
  resolveAllowlists: jest.fn().mockResolvedValue({
    allowedDomains: null,
    allowedAddresses: null,
    useSSRFProtection: true,
  }),
};
let mockMCPUseAllowed = true;
let mockRequestConfig = {};
let mockTermsConfig = {};
const mockLoadMCPServerCatalogs = jest.fn().mockResolvedValue({
  serverTools: new Map(),
  serversWithoutTools: [],
});
const defaultMCPAppsPolicy = {
  enabled: false,
  legacyHtmlEnabled: true,
  maxAdmissionRequestsPerMinute: 240,
  maxActiveViews: 3,
  maxActionPreviewChars: 16384,
  maxPersistedAppBytes: 1048576,
};

jest.mock('@librechat/api', () => {
  const actual = jest.requireActual('@librechat/api');
  return {
    ...actual,
    claimMCPOAuthCallback: (req, server, state, manager, handler) => {
      if (manager instanceof actual.FlowStateManager) {
        return actual.claimMCPOAuthCallback(req, server, state, manager, handler);
      }
      return actual.claimMCPOAuthCallback(
        req,
        server,
        state,
        {
          getFlowState: async (flowId, type) => {
            const flow = await manager?.getFlowState?.(flowId, type);
            const metadata = await handler.getFlowState(flowId, manager);
            if (!flow) return null;
            const identity = handler.parseFlowId(flowId);
            return {
              type,
              status: 'PENDING',
              ...flow,
              metadata: {
                ...identity,
                ...(metadata && { state: flowId, ...metadata }),
                ...flow.metadata,
              },
            };
          },
          claimCallback:
            manager?.claimCallback ??
            (async (_id, flow) => {
              if (flow.status === 'COMPLETED') return 'completed';
              return flow.status === 'PENDING' &&
                flow.createdAt > Date.now() - actual.PENDING_STALE_MS
                ? 'claimed'
                : 'unavailable';
            }),
        },
        handler,
      );
    },
    MCPOAuthHandler: {
      initiateOAuthFlow: jest.fn(),
      initializeAttempt: jest.fn(async (id, metadata, observed, manager) => {
        const handler = require('@librechat/api').MCPOAuthHandler;
        if (observed.metadata?.state) {
          await handler.deleteStateMapping(observed.metadata.state, manager);
        }
        await manager.initFlow(id, 'mcp_oauth', metadata);
        await handler.storeStateMapping(metadata.state, id, manager);
        return true;
      }),
      getFlowState: jest.fn(),
      completeOAuthFlow: jest.fn(),
      generateFlowId: jest.fn(),
      generateTokenFlowId: jest.fn(),
      parseFlowId: jest.fn(),
      buildStoredClientMetadata: jest.fn((metadata, resourceMetadata) =>
        metadata
          ? {
              ...metadata,
              ...(resourceMetadata?.resource && { resource: resourceMetadata.resource }),
            }
          : undefined,
      ),
      resolveStateToFlowId: jest.fn(async (state) => state),
      resolveCallbackLocator: async (state, manager) => {
        if (manager instanceof actual.FlowStateManager) {
          return actual.MCPOAuthHandler.resolveCallbackLocator(state, manager);
        }
        const { MCPOAuthHandler: handler } = require('@librechat/api');
        const flowId = await handler.resolveStateToFlowId(state, manager);
        return flowId ? { flowId, pending: true } : null;
      },
      retireCallbackLocator: async (state, flowId, manager) =>
        manager instanceof actual.FlowStateManager
          ? actual.MCPOAuthHandler.retireCallbackLocator(state, flowId, manager)
          : true,
      storeStateMapping: jest.fn(),
      deleteStateMapping: jest.fn(),
      cancelFlow: jest.fn(),
    },
    MCPTokenStorage: {
      storeTokens: jest.fn(),
      getClientInfoAndMetadata: jest.fn(),
      getTokens: jest.fn(),
      deleteUserTokens: jest.fn(),
    },
    MCPConnection: {
      clearCooldown: jest.fn(),
    },
    getUserMCPAuthMap: jest.fn(),
    generateCheckAccess: jest.fn(({ permissionType, permissions }) => (req, res, next) => {
      const { PermissionTypes, Permissions } = require('librechat-data-provider');
      const isMCPUseCheck =
        permissionType === PermissionTypes.MCP_SERVERS && permissions.includes(Permissions.USE);
      if (isMCPUseCheck && !mockMCPUseAllowed) {
        return res.status(403).json({ message: 'Forbidden: Insufficient permissions' });
      }
      return next();
    }),
    MCPServersRegistry: {
      getInstance: () => mockRegistryInstance,
    },
  };
});

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  getTenantId: jest.fn(),
  tenantStorage: {
    run: jest.fn((store, fn) => fn()),
  },
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
  createModels: jest.fn(() => ({
    User: {
      findOne: jest.fn(),
      findById: jest.fn(),
    },
    Conversation: {
      findOne: jest.fn(),
      findById: jest.fn(),
    },
  })),
  createMethods: jest.fn(() => ({
    findUser: jest.fn(),
  })),
}));

jest.mock('~/models', () => ({
  findMCPServerByServerName: jest.fn().mockResolvedValue({ serverName: 'test-server' }),
  findToken: jest.fn(),
  updateToken: jest.fn(),
  createToken: jest.fn(),
  deleteTokens: jest.fn(),
  findPluginAuthsByKeys: jest.fn(),
  getRoleByName: jest.fn(),
  recordAuditEntry: jest.fn(),
}));

jest.mock('~/server/services/Config', () => ({
  setCachedTools: jest.fn(),
  getCachedTools: jest.fn(),
  cacheMCPServerTools: jest.fn(),
  getMCPToolsCacheGeneration: jest.fn().mockResolvedValue('test-generation'),
  invalidateCachedTools: jest.fn(),
  getMCPServerTools: jest.fn(),
  loadCustomConfig: jest.fn(),
  getAppConfig: jest.fn().mockResolvedValue({ mcpConfig: {} }),
}));

jest.mock('~/server/services/Config/mcp', () => ({
  updateMCPServerTools: jest.fn(),
}));

const mockResolveAllMcpConfigs = jest.fn().mockResolvedValue({});
const mockResolveMcpConfigNames = jest.fn().mockResolvedValue([]);
jest.mock('~/server/services/MCP', () => ({
  getMCPSetupData: jest.fn(),
  resolveConfigServers: jest.fn().mockResolvedValue({}),
  resolveMcpConfigNames: (...args) => mockResolveMcpConfigNames(...args),
  resolveAllMcpConfigs: (...args) => mockResolveAllMcpConfigs(...args),
  resolveMcpConfigSnapshot: async (...args) => ({
    servers: await mockResolveAllMcpConfigs(...args),
  }),
  getServerConnectionStatus: jest.fn(),
}));

jest.mock('~/server/services/PluginService', () => ({
  getUserPluginAuthValue: jest.fn(),
}));

jest.mock('~/server/services/MCP/oauthCleanup', () => ({
  maybeUninstallOAuthMCP: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('~/server/services/MCPAuthorizationFenceRetry', () => ({
  persistMCPAuthorizationFenceRetry: jest.fn().mockResolvedValue(undefined),
  clearMCPAuthorizationFenceRetry: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('~/config', () => ({
  getMCPManager: jest.fn(),
  getFlowStateManager: jest.fn(),
  getOAuthReconnectionManager: jest.fn(),
  getMCPServersRegistry: jest.fn(() => mockRegistryInstance),
}));

jest.mock('~/cache', () => ({
  getLogStores: jest.fn(),
}));

jest.mock('~/server/middleware', () => {
  const { createTermsAcceptanceGate, createTermsRouteGate } = jest.requireActual('@librechat/api');
  const deps = { getAppConfig: async () => mockTermsConfig };
  /** The same gates the app mounts, so each route is exercised behind them. */
  return {
    requireJwtAuth: createTermsAcceptanceGate(deps),
    requireTermsAcceptanceOnRead: createTermsRouteGate(deps),
    configMiddleware: (req, res, next) => {
      req.config = mockRequestConfig;
      next();
    },
    canAccessMCPServerResource: () => (req, res, next) => next(),
  };
});

jest.mock(
  '~/server/middleware/limiters/mcpAppAdmissionLimiter',
  () => (_req, _res, next) => next(),
);

jest.mock('~/server/services/Tools/mcp', () => ({
  reinitMCPServer: jest.fn(),
  loadMCPServerCatalogs: (...args) => mockLoadMCPServerCatalogs(...args),
}));

const mockOAuthCompletion = (tokens) => {
  const { MCPOAuthHandler } = require('@librechat/api');
  MCPOAuthHandler.completeOAuthFlow.mockImplementation(
    async (flowId, _code, flowManager, _headers, persistBeforeComplete) => {
      let completed = false;
      const completePersistedFlow = async (storedTokens) => {
        await flowManager.completeFlow(flowId, 'mcp_oauth', storedTokens);
        completed = true;
      };
      const storedTokens = await persistBeforeComplete(tokens, completePersistedFlow);
      if (!completed) {
        await completePersistedFlow(storedTokens);
      }
      return storedTokens;
    },
  );
};

const createLeasedMcpManager = (connection, overrides = {}) => ({
  clearCatalogRecoveryState: jest.fn(),
  ...overrides,
  withUserConnectionLease: jest.fn((_options, useConnection) => useConnection(connection)),
});

describe('MCP Routes', () => {
  let app;
  let mongoServer;
  let mcpRouter;
  let currentUser;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());

    require('~/db/models');

    mcpRouter = require('../mcp');

    app = express();
    app.use(express.json());
    app.use(cookieParser());

    app.use((req, res, next) => {
      req.user = currentUser ?? { id: 'test-user-id' };
      next();
    });

    app.use('/api/mcp', mcpRouter);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockLoadMCPServerCatalogs.mockResolvedValue({
      serverTools: new Map(),
      serversWithoutTools: [],
    });
    currentUser = undefined;
    mockTermsConfig = {};
    mockResolveAllMcpConfigs.mockResolvedValue({});
    mockResolveMcpConfigNames.mockResolvedValue([]);
    mockRequestConfig = {};
    // `clearAllMocks` preserves queued `mockReturnValueOnce` entries. A callback
    // test can legitimately leave one unconsumed, which then masks a later test's
    // default implementation when this file shares a CI shard with other suites.
    // Reset the cache accessor itself so every test starts from a deterministic
    // default and can opt into a one-shot value deliberately.
    require('~/cache').getLogStores.mockReset().mockReturnValue({});
    const { MCPOAuthHandler } = require('@librechat/api');
    const { getTenantId } = require('@librechat/data-schemas');
    getTenantId.mockReturnValue(undefined);
    MCPOAuthHandler.generateFlowId.mockImplementation((userId, serverName, tenantId) => {
      const flowId = `${userId}:${serverName}`;
      return tenantId ? `tenant:${encodeURIComponent(tenantId)}:${flowId}` : flowId;
    });
    MCPOAuthHandler.generateTokenFlowId.mockImplementation((userId, serverName, tenantId) => {
      const flowId = `${userId}:${serverName}`;
      return tenantId ? `tenant:${encodeURIComponent(tenantId)}:${flowId}` : flowId;
    });
    MCPOAuthHandler.parseFlowId.mockImplementation((flowId) => {
      const parts = flowId.split(':');
      if (parts[0] === 'tenant') {
        if (parts.length < 4 || !parts[1] || !parts[2]) {
          return null;
        }
        let tenantId;
        try {
          tenantId = decodeURIComponent(parts[1]);
        } catch {
          return null;
        }
        return {
          tenantId,
          userId: parts[2],
          serverName: parts.slice(3).join(':'),
        };
      }
      if (parts.length < 2 || !parts[0]) {
        return null;
      }
      return {
        userId: parts[0],
        serverName: parts.slice(1).join(':'),
      };
    });
    MCPOAuthHandler.buildStoredClientMetadata.mockImplementation((metadata, resourceMetadata) =>
      metadata
        ? {
            ...metadata,
            ...(resourceMetadata?.resource && { resource: resourceMetadata.resource }),
          }
        : undefined,
    );
    mockMCPUseAllowed = true;
    /**
     * Reset registry method implementations every test. `clearAllMocks` resets
     * call records but NOT implementations, so a `.mockRejectedValue(...)` set
     * by an earlier test leaks into later ones, including the stored server
     * lookup in updateMCPServerController.
     */
    mockRegistryInstance.getServerConfig.mockReset().mockResolvedValue(undefined);
    mockRegistryInstance.getStoredServerConfig.mockReset().mockResolvedValue(undefined);
    mockRegistryInstance.addServer.mockReset();
    mockRegistryInstance.inspectServerUpdate.mockReset();
    mockRegistryInstance.commitDBServerUpdate.mockReset();
    mockRegistryInstance.updateServer.mockReset();
    mockRegistryInstance.removeServer.mockReset();
    const cacheService = require('~/server/services/Config');
    cacheService.getMCPServerTools.mockReset().mockResolvedValue(null);
    cacheService.getMCPToolsCacheGeneration.mockReset().mockResolvedValue('test-generation');
    cacheService.cacheMCPServerTools.mockReset().mockResolvedValue(undefined);
    cacheService.invalidateCachedTools.mockReset().mockResolvedValue(undefined);
  });

  it.each([
    '/app/validate',
    '/resources/read',
    '/resources/list',
    '/resources/templates/list',
    '/app-tool-call',
  ])('places the shared App admission limiter immediately after JWT auth on %s', (path) => {
    const routeLayer = mcpRouter.stack.find((layer) => layer.route?.path === path);
    const admissionLimiter = require('~/server/middleware/limiters/mcpAppAdmissionLimiter');

    expect(routeLayer).toBeDefined();
    expect(routeLayer.route.stack[1].handle).toBe(admissionLimiter);
  });

  describe('OAuth diagnostic confidentiality', () => {
    const { MCPOAuthHandler } = require('@librechat/api');
    const { logger } = require('@librechat/data-schemas');
    const expectPrivate = (...secrets) => {
      const output = inspect(
        ['debug', 'info', 'warn', 'error'].flatMap((level) => logger[level].mock.calls),
        { depth: null },
      );
      for (const secret of secrets) expect(output.includes(secret)).toBe(false);
    };

    it('redirects initiation normally without logging the generated authorization URL or metadata', async () => {
      const secret = 'fixture-private-authorization';
      const authorizationUrl = `https://oauth.example.com/auth?state=${secret}`;
      const flowId = 'test-user-id:test-server';
      mockResolveAllMcpConfigs.mockResolvedValue({
        'test-server': { url: 'https://test-server.com' },
      });
      require('~/config').getFlowStateManager.mockReturnValue({
        getFlowState: jest.fn().mockResolvedValue({
          status: 'PENDING',
          createdAt: Date.now(),
          metadata: { serverUrl: 'https://test-server.com', oauth: { client_id: 'client' } },
        }),
        initFlow: jest.fn().mockResolvedValue(),
      });
      MCPOAuthHandler.initiateOAuthFlow.mockResolvedValueOnce({
        authorizationUrl,
        flowId,
        flowMetadata: {
          state: secret,
          codeVerifier: secret,
          oauthHeaders: { Authorization: secret },
        },
      });
      MCPOAuthHandler.storeStateMapping.mockResolvedValueOnce();

      const response = await request(app)
        .get('/api/mcp/test-server/oauth/initiate')
        .query({ userId: 'test-user-id', flowId });

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(authorizationUrl);
      expectPrivate(secret, authorizationUrl);
      expect(logger.debug).toHaveBeenCalledWith('[MCP OAuth] OAuth flow initiated', {
        oauthFlowId: flowId,
      });
    });

    it('reports callback presence without logging unrecognized state or authorization code', async () => {
      const state = 'fixture-private-unrecognized-state';
      const code = 'fixture-private-authorization-code';
      MCPOAuthHandler.resolveStateToFlowId.mockResolvedValueOnce(null);
      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .query({ state, code });

      expect(response.status).toBe(302);
      expect(response.headers.location).toContain('error=invalid_state');
      expectPrivate(state, code);
      expect(logger.debug).toHaveBeenCalledWith('[MCP OAuth] Callback received', {
        serverName: 'test-server',
        code: 'present',
        hasState: true,
        hasError: false,
      });
    });

    it('does not log raw provider error text on an error callback', async () => {
      const secret = 'fixture-private-provider-error';
      MCPOAuthHandler.resolveStateToFlowId.mockResolvedValueOnce(null);
      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .query({ state: secret, error: secret });

      expect(response.status).toBe(302);
      expect(response.headers.location).toContain('error=unknown_error');
      expect(response.headers.location).not.toContain(secret);
      expectPrivate(secret);
      expect(logger.error).toHaveBeenCalledWith(
        '[MCP OAuth] OAuth error received for test-server: unknown_error',
        {
          serverName: 'test-server',
          error: 'unknown_error',
        },
      );
    });

    it('projects callback failures to safe type/status without changing the failure redirect', async () => {
      const secret = 'fixture-private-callback-failure';
      const flowId = 'test-user-id:test-server';
      MCPOAuthHandler.resolveStateToFlowId.mockResolvedValueOnce(flowId);
      MCPOAuthHandler.getFlowState.mockRejectedValueOnce(
        Object.assign(new Error(secret), {
          status: 503,
          codeVerifier: secret,
          tokens: { access_token: secret, refresh_token: secret },
        }),
      );
      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${generateTestCsrfToken(flowId)}`])
        .query({ state: secret, code: secret });

      expect(response.status).toBe(302);
      expect(response.headers.location).toContain('error=callback_failed');
      expectPrivate(secret);
      expect(logger.error).toHaveBeenCalledWith(
        '[MCP OAuth] OAuth callback error for test-server: callback_failed',
        {
          type: 'Error',
          status: 503,
          serverName: 'test-server',
          error: 'callback_failed',
        },
      );
    });
  });

  describe('GET /:serverName/oauth/initiate', () => {
    const { MCPOAuthHandler } = require('@librechat/api');
    const { getLogStores } = require('~/cache');

    const serverUrl = 'https://test-server.com/mcp';
    const storedFlowMetadata = {
      serverName: 'test-server',
      userId: 'test-user-id',
      serverUrl,
      authorizationUrl: 'https://oauth.example.com/auth?state=stored-state',
    };

    beforeEach(() => {
      mockResolveAllMcpConfigs.mockResolvedValue({ 'test-server': { url: serverUrl } });
    });

    it('should reuse stored authorization URL without starting a new OAuth flow', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          status: 'PENDING',
          createdAt: Date.now(),
          metadata: storedFlowMetadata,
        }),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get('/api/mcp/test-server/oauth/initiate').query({
        userId: 'test-user-id',
        flowId: 'test-user-id:test-server',
      });

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe('https://oauth.example.com/auth?state=stored-state');
      expect(response.headers['set-cookie']?.join('')).toContain('oauth_csrf=');
      expect(MCPOAuthHandler.initiateOAuthFlow).not.toHaveBeenCalled();
      expect(MCPOAuthHandler.storeStateMapping).not.toHaveBeenCalled();
      expect(mockRegistryInstance.getServerConfig).not.toHaveBeenCalled();
    });

    it('should accept tenant-scoped flow IDs when a tenant is active', async () => {
      const { getTenantId } = require('@librechat/data-schemas');
      getTenantId.mockReturnValue('tenant-a');
      const tenantFlowId = 'tenant:tenant-a:test-user-id:test-server';
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          status: 'PENDING',
          createdAt: Date.now(),
          metadata: storedFlowMetadata,
        }),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get('/api/mcp/test-server/oauth/initiate').query({
        userId: 'test-user-id',
        flowId: tenantFlowId,
      });

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe('https://oauth.example.com/auth?state=stored-state');
      expect(mockFlowManager.getFlowState).toHaveBeenCalledWith(tenantFlowId, 'mcp_oauth');
    });

    it('should reject non-tenant flow IDs when a tenant is active', async () => {
      const { getTenantId } = require('@librechat/data-schemas');
      getTenantId.mockReturnValue('tenant-a');
      const mockFlowManager = { getFlowState: jest.fn() };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get('/api/mcp/test-server/oauth/initiate').query({
        userId: 'test-user-id',
        flowId: 'test-user-id:test-server',
      });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'Flow mismatch' });
      expect(mockFlowManager.getFlowState).not.toHaveBeenCalled();
    });

    it.each([
      ['no longer pending', { status: 'COMPLETED' }],
      ['cancelled', { status: 'PENDING', cancel: { at: Date.now() + 10_000, error: 'cancelled' } }],
    ])('should reject stored authorization URL when flow is %s', async (_case, state) => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          ...state,
          createdAt: Date.now(),
          metadata: {
            serverName: 'test-server',
            userId: 'test-user-id',
            authorizationUrl: 'https://oauth.example.com/auth?state=stored-state',
          },
        }),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get('/api/mcp/test-server/oauth/initiate').query({
        userId: 'test-user-id',
        flowId: 'test-user-id:test-server',
      });

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'Invalid flow state' });
      expect(MCPOAuthHandler.initiateOAuthFlow).not.toHaveBeenCalled();
      expect(MCPOAuthHandler.storeStateMapping).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      'redirects only if the new attempt was published (published: %s)',
      async (published) => {
        const nonce = 'sentinel-authorization-nonce';
        const authorizationUrl = `https://oauth.example.com/auth?state=${nonce}&code_challenge=sentinel-pkce-challenge`;
        const observed = {
          status: 'PENDING',
          createdAt: Date.now(),
          metadata: {
            serverUrl,
            state: 'old-state-value',
            oauth: { clientId: 'test-client-id' },
          },
        };
        const mockFlowManager = {
          getFlowState: jest.fn().mockResolvedValue(observed),
          initFlow: jest.fn().mockResolvedValue(),
        };

        getLogStores.mockReturnValue({});
        require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

        MCPOAuthHandler.initiateOAuthFlow.mockResolvedValue({
          authorizationUrl,
          flowId: 'test-user-id:test-server',
          flowMetadata: { state: nonce },
        });
        MCPOAuthHandler.storeStateMapping.mockResolvedValue();
        if (!published) {
          MCPOAuthHandler.initializeAttempt.mockResolvedValueOnce(false);
        }

        const response = await request(app).get('/api/mcp/test-server/oauth/initiate').query({
          userId: 'test-user-id',
          flowId: 'test-user-id:test-server',
        });

        expect(MCPOAuthHandler.initializeAttempt).toHaveBeenCalledWith(
          'test-user-id:test-server',
          expect.objectContaining({ state: nonce, authorizationUrl }),
          observed,
          mockFlowManager,
        );
        if (!published) {
          expect(response.status).toBe(409);
          expect(response.body).toEqual({ error: 'OAuth flow changed' });
          expect(response.headers.location).toBeUndefined();
          expect(response.headers['set-cookie'] ?? []).not.toEqual(
            expect.arrayContaining([expect.stringMatching(/^oauth_csrf=/)]),
          );
          return;
        }

        expect(response.status).toBe(302);
        expect(response.headers.location).toBe(authorizationUrl);
        expect(MCPOAuthHandler.initiateOAuthFlow).toHaveBeenCalledWith(
          'test-server',
          serverUrl,
          'test-user-id',
          {},
          { clientId: 'test-client-id' },
          null,
          undefined,
          null,
          undefined,
          undefined,
          false,
          'evidence',
        );
        expect(MCPOAuthHandler.deleteStateMapping).toHaveBeenCalledWith(
          'old-state-value',
          mockFlowManager,
        );
        expect(mockFlowManager.initFlow).toHaveBeenCalledWith(
          'test-user-id:test-server',
          'mcp_oauth',
          expect.objectContaining({
            state: nonce,
            authorizationUrl,
            serverGeneration: jest
              .requireActual('@librechat/api')
              .getMCPServerGeneration({ url: serverUrl }),
          }),
        );
        expect(MCPOAuthHandler.storeStateMapping).toHaveBeenCalledWith(
          nonce,
          'test-user-id:test-server',
          mockFlowManager,
        );
        const { logger } = require('@librechat/data-schemas');
        const diagnostics = inspect(logger.debug.mock.calls, { depth: null });
        expect(diagnostics).not.toContain(nonce);
        expect(diagnostics).not.toContain('sentinel-pkce-challenge');
      },
    );

    describe('when the server is no longer one the user can use', () => {
      const pendingFlow = (metadata) => ({
        getFlowState: jest.fn().mockResolvedValue({
          status: 'PENDING',
          createdAt: Date.now(),
          metadata,
        }),
        initFlow: jest.fn(),
      });

      async function initiate(mockFlowManager) {
        getLogStores.mockReturnValue({});
        require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
        return request(app).get('/api/mcp/test-server/oauth/initiate').query({
          userId: 'test-user-id',
          flowId: 'test-user-id:test-server',
        });
      }

      it("does not redirect to a stored authorization URL once the user's config hides the server", async () => {
        currentUser = { id: 'test-user-id', role: 'USER', idOnTheSource: null };
        /** Every principal-scoped read leaves a hidden server out. */
        mockResolveAllMcpConfigs.mockResolvedValue({});

        const response = await initiate(pendingFlow(storedFlowMetadata));

        expect(response.status).toBe(404);
        expect(response.body).toEqual({ error: 'MCP server not found' });
        expect(response.headers.location).toBeUndefined();
        expect(response.headers['set-cookie']?.join('') ?? '').not.toContain('oauth_csrf=');
        const principal = { userId: 'test-user-id', role: 'USER', idOnTheSource: null };
        expect(mockResolveAllMcpConfigs).toHaveBeenCalledWith('test-user-id', principal);
        expect(require('~/server/services/Config').getAppConfig).toHaveBeenCalledWith(
          expect.objectContaining({ ...principal, failClosed: true }),
        );
        expect(mockRegistryInstance.getServerConfig).toHaveBeenCalledWith(
          'test-server',
          'test-user-id',
          undefined,
          'USER',
          { idOnTheSource: null },
        );
      });

      it('does not start a new authorization from the stored server URL', async () => {
        mockResolveAllMcpConfigs.mockResolvedValue({});
        const mockFlowManager = pendingFlow({
          serverName: 'test-server',
          serverUrl,
          state: 'old-state-value',
          oauth: { clientId: 'test-client-id' },
        });

        const response = await initiate(mockFlowManager);

        expect(response.status).toBe(404);
        expect(MCPOAuthHandler.initiateOAuthFlow).not.toHaveBeenCalled();
        expect(MCPOAuthHandler.deleteStateMapping).not.toHaveBeenCalled();
        expect(mockFlowManager.initFlow).not.toHaveBeenCalled();
      });

      it('refuses a flow whose server was redefined after the flow was admitted', async () => {
        mockResolveAllMcpConfigs.mockResolvedValue({
          'test-server': { url: 'https://replacement.example.com/mcp' },
        });

        const response = await initiate(pendingFlow(storedFlowMetadata));

        expect(response.status).toBe(400);
        expect(response.body).toEqual({ error: 'Invalid flow state' });
        expect(response.headers.location).toBeUndefined();
      });

      it("fails closed when the user's config cannot be read strictly", async () => {
        const { getAppConfig } = require('~/server/services/Config');
        /** A lenient read would fall back to the base config, which still lists a hidden server. */
        getAppConfig.mockImplementationOnce(async (options) =>
          options?.failClosed
            ? Promise.reject(new Error('principal read failed'))
            : { mcpConfig: { 'test-server': { url: serverUrl } } },
        );

        const response = await initiate(pendingFlow(storedFlowMetadata));

        expect(response.status).toBe(500);
        expect(response.headers.location).toBeUndefined();
      });
    });

    it('should return 403 when userId does not match authenticated user', async () => {
      const response = await request(app).get('/api/mcp/test-server/oauth/initiate').query({
        userId: 'different-user-id',
        flowId: 'test-user-id:test-server',
      });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'User mismatch' });
    });

    it('should return 403 when flowId does not match authenticated user and server', async () => {
      const response = await request(app).get('/api/mcp/test-server/oauth/initiate').query({
        userId: 'test-user-id',
        flowId: 'other-user-id:test-server',
      });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'Flow mismatch' });
      expect(getLogStores).not.toHaveBeenCalled();
    });

    it('should return 403 when flowId query value is not a string', async () => {
      const response = await request(app)
        .get('/api/mcp/test-server/oauth/initiate')
        .query('userId=test-user-id&flowId=test-user-id:test-server&flowId=other-flow');

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'Flow mismatch' });
      expect(getLogStores).not.toHaveBeenCalled();
    });

    it('should return 404 when flow state is not found', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue(null),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get('/api/mcp/test-server/oauth/initiate').query({
        userId: 'test-user-id',
        flowId: 'test-user-id:test-server',
      });

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Flow not found' });
    });

    it('should return 400 when flow state has missing OAuth config', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          metadata: {
            serverUrl: 'https://test-server.com',
          },
        }),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get('/api/mcp/test-server/oauth/initiate').query({
        userId: 'test-user-id',
        flowId: 'test-user-id:test-server',
      });

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'Invalid flow state' });
    });

    it('should return 500 when OAuth initiation throws unexpected error', async () => {
      const secret = 'sentinel-initiation-credential';
      const error = Object.assign(new Error(secret), {
        config: { headers: { Authorization: secret }, data: secret },
        response: { status: 401, data: { client_secret: secret } },
      });
      const mockFlowManager = {
        getFlowState: jest.fn().mockRejectedValue(error),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get('/api/mcp/test-server/oauth/initiate').query({
        userId: 'test-user-id',
        flowId: 'test-user-id:test-server',
      });

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Failed to initiate OAuth' });
      const { logger } = require('@librechat/data-schemas');
      expect(logger.error).toHaveBeenCalledWith('[MCP OAuth] Failed to initiate OAuth', {
        type: 'Error',
        status: 401,
      });
      expect(inspect(logger.error.mock.calls, { depth: null })).not.toContain(secret);
    });

    it('should return 400 when flow state metadata is null', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          id: 'test-user-id:test-server',
          metadata: null,
        }),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get('/api/mcp/test-server/oauth/initiate').query({
        userId: 'test-user-id',
        flowId: 'test-user-id:test-server',
      });

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'Invalid flow state' });
    });

    describe('when the user must still accept the terms', () => {
      const termsRequired = { interfaceConfig: { termsOfService: { modalAcceptance: true } } };
      const query = { userId: 'test-user-id', flowId: 'test-user-id:test-server' };
      const authorizationUrl = 'https://oauth.example.com/auth?state=fresh-state';

      /** A flow created while the terms were accepted, still pending when acceptance was reset. */
      const pendingFlow = () => ({
        getFlowState: jest.fn().mockResolvedValue({
          status: 'PENDING',
          createdAt: Date.now(),
          metadata: {
            serverUrl,
            state: 'old-state-value',
            oauth: { clientId: 'test-client-id' },
          },
        }),
        initFlow: jest.fn().mockResolvedValue(),
      });

      beforeEach(() => {
        mockTermsConfig = termsRequired;
        currentUser = { id: 'test-user-id', termsAccepted: false };
        mockResolveAllMcpConfigs.mockResolvedValue({ 'test-server': { url: serverUrl } });
        MCPOAuthHandler.initiateOAuthFlow.mockResolvedValue({
          authorizationUrl,
          flowId: 'test-user-id:test-server',
          flowMetadata: { state: 'fresh-state' },
        });
        MCPOAuthHandler.storeStateMapping.mockResolvedValue();
      });

      it.each(['get', 'head'])(
        'refuses a %s before it reads or writes any flow state, or sets a cookie',
        async (method) => {
          const flowManager = pendingFlow();
          getLogStores.mockReturnValue({});
          require('~/config').getFlowStateManager.mockReturnValue(flowManager);

          const response = await request(app)
            [method]('/api/mcp/test-server/oauth/initiate')
            .query(query);

          expect(response.status).toBe(403);
          if (method === 'get') {
            expect(response.body).toEqual({
              code: TERMS_NOT_ACCEPTED_CODE,
              message: expect.any(String),
            });
          }
          expect(response.headers.location).toBeUndefined();
          expect(response.headers['set-cookie']).toBeUndefined();
          expect(flowManager.getFlowState).not.toHaveBeenCalled();
          expect(MCPOAuthHandler.initiateOAuthFlow).not.toHaveBeenCalled();
          expect(MCPOAuthHandler.deleteStateMapping).not.toHaveBeenCalled();
          expect(flowManager.initFlow).not.toHaveBeenCalled();
          expect(MCPOAuthHandler.storeStateMapping).not.toHaveBeenCalled();
        },
      );

      it.each([
        ['has accepted', { id: 'test-user-id', termsAccepted: true }, termsRequired],
        ['is not asked to by the deployment', { id: 'test-user-id', termsAccepted: false }, {}],
      ])('starts the flow once the user %s', async (_label, user, config) => {
        currentUser = user;
        mockTermsConfig = config;
        const flowManager = pendingFlow();
        getLogStores.mockReturnValue({});
        require('~/config').getFlowStateManager.mockReturnValue(flowManager);

        const response = await request(app).get('/api/mcp/test-server/oauth/initiate').query(query);

        expect(response.status).toBe(302);
        expect(response.headers.location).toBe(authorizationUrl);
        expect(flowManager.initFlow).toHaveBeenCalledTimes(1);
        expect(MCPOAuthHandler.storeStateMapping).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('POST /:serverName/oauth/bind', () => {
    const state = 'active-fixture-attempt';
    const cookie = generateTestCsrfToken(JSON.stringify(['test-user-id:test-server', state]));
    it.each([
      { name: 'absent', cookies: [] },
      { name: 'invalid', cookies: ['oauth_session=invalid'] },
      {
        name: 'UTF-8 byte-length mismatch',
        cookies: [`oauth_session=${encodeURIComponent('é'.repeat(32))}`],
      },
      {
        name: 'non-string JSON',
        cookies: ['oauth_session=j:{"userId":"test-user-id"}'],
      },
      {
        name: 'previous account',
        cookies: [`oauth_session=${generateTestCsrfToken('previous-user-id')}`],
      },
      {
        name: 'current account',
        cookies: [`oauth_session=${generateTestCsrfToken('test-user-id')}`],
      },
    ])('handles a $name session binding before issuing the flow cookie', async ({ cookies }) => {
      require('~/config').getFlowStateManager.mockReturnValue({
        getFlowState: jest.fn().mockResolvedValue({ metadata: { state } }),
      });
      const response = await request(app)
        .post('/api/mcp/test-server/oauth/bind')
        .set('Cookie', cookies)
        .expect(200);
      const issuedCookies = response.headers['set-cookie'];
      expect(issuedCookies).toEqual(
        expect.arrayContaining([expect.stringContaining(`oauth_csrf=${cookie}`)]),
      );
      const sessionCookie = issuedCookies.find((cookie) => cookie.startsWith('oauth_session='));
      expect(sessionCookie).toContain(`oauth_session=${generateTestCsrfToken('test-user-id')}`);
    });
  });

  describe('GET /:serverName/oauth/callback', () => {
    const { MCPOAuthHandler, MCPTokenStorage } = require('@librechat/api');
    const { getLogStores } = require('~/cache');
    const mockTokenStorageCommit = (storedTokens) => {
      MCPTokenStorage.storeTokens.mockImplementation(async (params) => {
        const committedTokens = storedTokens ?? params.tokens;
        await params.onStoreCommitted?.(committedTokens);
        return committedTokens;
      });
    };

    beforeEach(() => {
      mockRegistryInstance.getServerConfig.mockResolvedValue({});
    });

    it('should redirect to error page when OAuth error is received', async () => {
      const response = await request(app).get('/api/mcp/test-server/oauth/callback').query({
        error: 'access_denied',
        state: 'test-user-id:test-server',
      });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${basePath}/oauth/error?error=access_denied`);
    });

    it.each([undefined, 'sentinel-provider-error'])(
      'keeps callback query values out of diagnostics, provider error: %s',
      async (error) => {
        const nonce = 'sentinel-callback-nonce';
        MCPOAuthHandler.resolveStateToFlowId.mockResolvedValueOnce(null);
        const response = await request(app).get('/api/mcp/test-server/oauth/callback').query({
          code: 'sentinel-authorization-code',
          state: nonce,
          error,
        });
        const { logger } = require('@librechat/data-schemas');
        const diagnostics = inspect(
          [logger.debug, logger.info, logger.warn, logger.error].map((log) => log.mock.calls),
          { depth: null },
        );
        expect(response.status).toBe(302);
        expect(diagnostics).not.toContain(nonce);
        expect(diagnostics).not.toContain('sentinel-authorization-code');
        expect(diagnostics).not.toContain('sentinel-provider-error');
      },
    );

    describe('OAuth error callback failFlow', () => {
      it('should fail the flow when OAuth error is received with valid CSRF cookie', async () => {
        const flowId = 'test-user-id:test-server';
        const createdAt = Date.now();
        const mockFlowManager = {
          getFlowState: jest.fn().mockResolvedValue({
            createdAt,
            metadata: { state: flowId },
          }),
          failFlowIfCurrent: jest.fn().mockResolvedValue('updated'),
        };

        getLogStores.mockReturnValueOnce({});
        require('~/config').getFlowStateManager.mockReturnValueOnce(mockFlowManager);
        MCPOAuthHandler.resolveStateToFlowId.mockResolvedValueOnce(flowId);

        const csrfToken = generateTestCsrfToken(flowId);
        const response = await request(app)
          .get('/api/mcp/test-server/oauth/callback')
          .set('Cookie', [`oauth_csrf=${csrfToken}`])
          .query({
            error: 'invalid_client',
            state: flowId,
          });
        const basePath = getBasePath();

        expect(response.status).toBe(302);
        expect(response.headers.location).toBe(`${basePath}/oauth/error?error=invalid_client`);
        expect(mockFlowManager.failFlowIfCurrent).toHaveBeenCalledWith(
          flowId,
          'mcp_oauth',
          createdAt,
          flowId,
          'invalid_client',
        );
      });

      it('should fail the flow when OAuth error is received with valid session cookie', async () => {
        const flowId = 'test-user-id:test-server';
        const createdAt = Date.now();
        const mockFlowManager = {
          getFlowState: jest.fn().mockResolvedValue({
            createdAt,
            metadata: { state: flowId },
          }),
          failFlowIfCurrent: jest.fn().mockResolvedValue('updated'),
        };

        getLogStores.mockReturnValueOnce({});
        require('~/config').getFlowStateManager.mockReturnValueOnce(mockFlowManager);
        MCPOAuthHandler.resolveStateToFlowId.mockResolvedValueOnce(flowId);

        const sessionToken = generateTestCsrfToken('test-user-id');
        const response = await request(app)
          .get('/api/mcp/test-server/oauth/callback')
          .set('Cookie', [`oauth_session=${sessionToken}`])
          .query({
            error: 'invalid_client',
            state: flowId,
          });
        const basePath = getBasePath();

        expect(response.status).toBe(302);
        expect(response.headers.location).toBe(`${basePath}/oauth/error?error=invalid_client`);
        expect(mockFlowManager.failFlowIfCurrent).toHaveBeenCalledWith(
          flowId,
          'mcp_oauth',
          createdAt,
          flowId,
          'invalid_client',
        );
      });

      it('should NOT fail the flow when the error callback carries a superseded state', async () => {
        const flowId = 'test-user-id:test-server';
        const mockFlowManager = {
          getFlowState: jest.fn().mockResolvedValue({
            createdAt: 123,
            metadata: { state: 'current-attempt-state' },
          }),
          failFlowIfCurrent: jest.fn(),
        };

        getLogStores.mockReturnValueOnce({});
        require('~/config').getFlowStateManager.mockReturnValueOnce(mockFlowManager);
        /** Orphaned mapping resolves the superseded state to the current flow */
        MCPOAuthHandler.resolveStateToFlowId.mockResolvedValueOnce(flowId);

        const csrfToken = generateTestCsrfToken(flowId);
        const response = await request(app)
          .get('/api/mcp/test-server/oauth/callback')
          .set('Cookie', [`oauth_csrf=${csrfToken}`])
          .query({
            error: 'access_denied',
            state: 'superseded-attempt-state',
          });
        const basePath = getBasePath();

        expect(response.status).toBe(302);
        expect(response.headers.location).toBe(`${basePath}/oauth/error?error=access_denied`);
        expect(mockFlowManager.failFlowIfCurrent).not.toHaveBeenCalled();
      });

      it('should NOT fail the flow when OAuth error is received without cookies (DoS prevention)', async () => {
        const flowId = 'test-user-id:test-server';
        const mockFlowManager = {
          failFlow: jest.fn(),
        };

        getLogStores.mockReturnValueOnce({});
        require('~/config').getFlowStateManager.mockReturnValueOnce(mockFlowManager);
        MCPOAuthHandler.resolveStateToFlowId.mockResolvedValueOnce(flowId);

        const response = await request(app).get('/api/mcp/test-server/oauth/callback').query({
          error: 'invalid_client',
          state: flowId,
        });
        const basePath = getBasePath();

        expect(response.status).toBe(302);
        expect(response.headers.location).toBe(`${basePath}/oauth/error?error=invalid_client`);
        expect(mockFlowManager.failFlow).not.toHaveBeenCalled();
      });

      it('should redirect instead of hanging when OAuth error flow ID is malformed', async () => {
        const mockFlowManager = {
          failFlow: jest.fn(),
        };

        getLogStores.mockReturnValueOnce({});
        require('~/config').getFlowStateManager.mockReturnValueOnce(mockFlowManager);
        MCPOAuthHandler.resolveStateToFlowId.mockResolvedValueOnce('malformed-flow-id');

        const response = await request(app).get('/api/mcp/test-server/oauth/callback').query({
          error: 'invalid_client',
          state: 'opaque-state',
        });
        const basePath = getBasePath();

        expect(response.status).toBe(302);
        expect(response.headers.location).toBe(`${basePath}/oauth/error?error=invalid_client`);
        expect(mockFlowManager.failFlow).not.toHaveBeenCalled();
      });
    });

    it('should redirect to error page when code is missing', async () => {
      const response = await request(app).get('/api/mcp/test-server/oauth/callback').query({
        state: 'test-user-id:test-server',
      });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${basePath}/oauth/error?error=missing_code`);
    });

    it('should redirect to error page when state is missing', async () => {
      const response = await request(app).get('/api/mcp/test-server/oauth/callback').query({
        code: 'test-auth-code',
      });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${basePath}/oauth/error?error=missing_state`);
    });

    it('should redirect to error page when CSRF cookie is missing', async () => {
      const response = await request(app).get('/api/mcp/test-server/oauth/callback').query({
        code: 'test-auth-code',
        state: 'test-user-id:test-server',
      });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${basePath}/oauth/error?error=invalid_state`);
    });

    it('should redirect to error page when CSRF cookie does not match state', async () => {
      const csrfToken = generateTestCsrfToken('different-flow-id');
      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({
          code: 'test-auth-code',
          state: 'test-user-id:test-server',
        });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${basePath}/oauth/error?error=invalid_state`);
    });

    it('should redirect to error page when flow state is not found', async () => {
      MCPOAuthHandler.getFlowState.mockResolvedValue(null);
      const flowId = 'invalid-flow:id';
      const csrfToken = generateTestCsrfToken(flowId);

      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({
          code: 'test-auth-code',
          state: flowId,
        });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${basePath}/oauth/error?error=invalid_state`);
    });

    it('should redirect to error page when the state cannot be resolved to a flow ID', async () => {
      MCPOAuthHandler.resolveStateToFlowId.mockResolvedValueOnce(null);

      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .query({ code: 'test-auth-code', state: 'orphaned-state-value' });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${basePath}/oauth/error?error=invalid_state`);
      expect(MCPOAuthHandler.completeOAuthFlow).not.toHaveBeenCalled();
    });

    it('should reject a stale-state callback without consuming the current flow', async () => {
      const flowId = 'test-user-id:test-server';
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          status: 'PENDING',
          createdAt: Date.now(),
        }),
        completeFlow: jest.fn().mockResolvedValue(true),
        deleteFlow: jest.fn().mockResolvedValue(true),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
      /** Orphaned mapping from a superseded attempt resolves the old state to the live flow id */
      MCPOAuthHandler.resolveStateToFlowId.mockResolvedValueOnce(flowId);
      MCPOAuthHandler.getFlowState.mockResolvedValue({
        state: 'current-attempt-state',
        serverName: 'test-server',
        userId: 'test-user-id',
        metadata: {},
        clientInfo: {},
        codeVerifier: 'current-verifier',
      });

      const csrfToken = generateTestCsrfToken(flowId);
      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({ code: 'stale-auth-code', state: 'superseded-attempt-state' });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${basePath}/oauth/error?error=invalid_state`);
      expect(MCPOAuthHandler.completeOAuthFlow).not.toHaveBeenCalled();
      expect(MCPTokenStorage.storeTokens).not.toHaveBeenCalled();
      expect(mockFlowManager.completeFlow).not.toHaveBeenCalled();
    });

    describe.each(['', '/chat', '/apps/librechat'])(
      'browser binding at public path %p',
      (publicPath) => {
        let originalEnv;
        beforeEach(() => {
          originalEnv = process.env;
          process.env = {
            ...originalEnv,
            DOMAIN_CLIENT: `http://localhost${publicPath}`,
            DOMAIN_SERVER: `http://localhost${publicPath}`,
            SESSION_COOKIE_SECURE: 'false',
          };
        });
        afterEach(() => {
          process.env = originalEnv;
        });

        it('refreshes the account binding without consuming CSRF on an inactive callback', async () => {
          const flowId = 'test-user-id:test-server';
          const mockFlowManager = {
            getFlowState: jest.fn().mockResolvedValue({
              status: 'PENDING',
              createdAt: Date.now(),
            }),
            completeFlow: jest.fn().mockResolvedValue(true),
            deleteFlow: jest.fn().mockResolvedValue(true),
          };

          getLogStores.mockReturnValue({});
          require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
          MCPOAuthHandler.getFlowState.mockResolvedValue({
            state: flowId,
            serverName: 'test-server',
            userId: 'test-user-id',
            metadata: {},
            clientInfo: {},
            codeVerifier: 'current-verifier',
          });
          mockOAuthCompletion({ access_token: 'test-token' });
          mockTokenStorageCommit();
          mockRegistryInstance.getServerConfig.mockResolvedValue({});

          const mockMcpManager = createLeasedMcpManager({
            fetchToolsSnapshot: jest.fn().mockResolvedValue({ tools: [], complete: true }),
          });
          require('~/config').getMCPManager.mockReturnValue(mockMcpManager);
          require('~/config').getOAuthReconnectionManager.mockReturnValue({
            clearReconnection: jest.fn(),
          });
          require('~/server/services/Config/mcp').updateMCPServerTools.mockResolvedValue();

          const publicApp = express();
          publicApp.use(cookieParser());
          publicApp.use((req, _res, next) => {
            req.user = { id: 'test-user-id' };
            next();
          });
          publicApp.use(`${publicPath}/api/mcp`, mcpRouter);
          const browser = request.agent(publicApp);
          const binding = await browser
            .post(`${publicPath}/api/mcp/test-server/oauth/bind`)
            .set('Cookie', [`oauth_session=${generateTestCsrfToken('previous-user-id')}`])
            .expect(200);
          expect(binding.headers['set-cookie']).toEqual(
            expect.arrayContaining([
              expect.stringContaining(`oauth_session=${generateTestCsrfToken('test-user-id')}`),
              expect.stringContaining(`Path=${publicPath}/api/mcp;`),
              expect.stringContaining(`Path=${publicPath}/api;`),
            ]),
          );

          MCPOAuthHandler.resolveStateToFlowId.mockResolvedValueOnce(flowId);
          const staleResponse = await browser
            .get(`${publicPath}/api/mcp/test-server/oauth/callback`)
            .query({ code: 'stale-auth-code', state: 'superseded-attempt-state' });

          const basePath = getBasePath();
          expect(staleResponse.status).toBe(302);
          expect(staleResponse.headers.location).toBe(
            `${basePath}/oauth/error?error=invalid_state`,
          );
          expect(MCPOAuthHandler.completeOAuthFlow).not.toHaveBeenCalled();
          expect(MCPTokenStorage.storeTokens).not.toHaveBeenCalled();
          expect(mockFlowManager.completeFlow).not.toHaveBeenCalled();
          expect(staleResponse.headers['set-cookie']).toBeUndefined();

          const legitResponse = await browser
            .get(`${publicPath}/api/mcp/test-server/oauth/callback`)
            .query({ code: 'current-auth-code', state: flowId });

          expect(legitResponse.status).toBe(302);
          expect(legitResponse.headers.location).toContain(`${basePath}/oauth/success`);
          expect(MCPOAuthHandler.completeOAuthFlow).toHaveBeenCalledTimes(1);
        });
      },
    );

    describe('browser binding for active PENDING flows', () => {
      it.each([
        { cookies: [] },
        { cookies: ['oauth_csrf=invalid'] },
        { cookies: [`oauth_csrf=${encodeURIComponent('é'.repeat(32))}`] },
        { cookies: [`oauth_session=${encodeURIComponent('é'.repeat(32))}`] },
        { cookies: ['oauth_csrf=j:{"flowId":"test-user-id:test-server"}'] },
        { cookies: ['oauth_session=j:{"userId":"test-user-id"}'] },
        { cookies: [`oauth_session=${generateTestCsrfToken('victim-user-id')}`] },
        {
          cookies: [
            'oauth_csrf=invalid',
            `oauth_session=${generateTestCsrfToken('victim-user-id')}`,
          ],
        },
      ])(
        'rejects an unbound pending flow with %j before exchange or mutation',
        async ({ cookies }) => {
          const flowId = 'test-user-id:test-server';
          const mockFlowManager = {
            getFlowState: jest.fn().mockResolvedValue({
              status: 'PENDING',
              createdAt: Date.now(),
              metadata: { state: flowId, userId: 'test-user-id', codeVerifier: 'test-verifier' },
            }),
            completeFlow: jest.fn(),
            failFlow: jest.fn(),
            deleteFlow: jest.fn(),
          };
          require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
          const response = await request(app)
            .get('/api/mcp/test-server/oauth/callback')
            .set('Cookie', cookies)
            .query({ code: 'victim-auth-code', state: flowId });

          expect(response.headers.location).toBe(
            `${getBasePath()}/oauth/error?error=csrf_validation_failed`,
          );
          expect(MCPOAuthHandler.completeOAuthFlow).not.toHaveBeenCalled();
          expect(MCPTokenStorage.storeTokens).not.toHaveBeenCalled();
          expect(mockFlowManager.getFlowState).toHaveBeenCalledTimes(1);
          expect(mockFlowManager.completeFlow).not.toHaveBeenCalled();
          expect(mockFlowManager.failFlow).not.toHaveBeenCalled();
          expect(mockFlowManager.deleteFlow).not.toHaveBeenCalled();
        },
      );

      it('should proceed when a fresh PENDING flow has a valid session binding', async () => {
        const flowId = 'test-user-id:test-server';
        const pendingCreatedAt = Date.now();
        const mockFlowManager = {
          getFlowState: jest.fn().mockResolvedValue({
            type: 'mcp_get_tokens',
            status: 'PENDING',
            createdAt: pendingCreatedAt,
          }),
          completeFlow: jest.fn().mockResolvedValue(true),
          settleFlowIfCurrent: jest.fn().mockResolvedValue('updated'),
          deleteFlow: jest.fn().mockResolvedValue(true),
        };
        const mockFlowState = {
          state: 'test-user-id:test-server',
          serverName: 'test-server',
          userId: 'test-user-id',
          serverUrl: 'https://override.example.com/{{LIBRECHAT_BODY_CONVERSATIONID}}/mcp',
          metadata: {},
          clientInfo: {},
          codeVerifier: 'test-verifier',
        };

        getLogStores.mockReturnValue({});
        require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
        MCPOAuthHandler.getFlowState.mockResolvedValue(mockFlowState);
        mockOAuthCompletion({
          access_token: 'test-token',
        });
        MCPTokenStorage.storeTokens.mockImplementation(async (params) => {
          const storedTokens = { ...params.tokens, credential_set_id: 'callback-generation' };
          await params.onStoreCommitted(storedTokens);
          return storedTokens;
        });
        mockRegistryInstance.getServerConfig.mockResolvedValue({
          url: 'https://override.example.com/{{LIBRECHAT_BODY_CONVERSATIONID}}/mcp',
        });

        const mockMcpManager = createLeasedMcpManager({
          fetchToolsSnapshot: jest.fn().mockResolvedValue({ tools: [], complete: true }),
        });
        require('~/config').getMCPManager.mockReturnValue(mockMcpManager);
        require('~/config').getOAuthReconnectionManager.mockReturnValue({
          clearReconnection: jest.fn(),
        });
        require('~/server/services/Config/mcp').updateMCPServerTools.mockResolvedValue();

        const response = await request(app)
          .get('/api/mcp/test-server/oauth/callback')
          .set('Cookie', [`oauth_session=${generateTestCsrfToken('test-user-id')}`])
          .query({ code: 'test-code', state: flowId });

        const basePath = getBasePath();
        expect(response.status).toBe(302);
        expect(response.headers.location).toContain(`${basePath}/oauth/success`);
        expect(mockMcpManager.clearCatalogRecoveryState).toHaveBeenCalledWith(
          'test-user-id',
          'test-server',
        );
        expect(require('~/server/services/Config').invalidateCachedTools).toHaveBeenCalledWith({
          userId: 'test-user-id',
          serverName: 'test-server',
        });
        const oauthCompletionIndex = mockFlowManager.completeFlow.mock.calls.findIndex(
          ([, type]) => type === 'mcp_oauth',
        );
        expect(oauthCompletionIndex).toBeGreaterThanOrEqual(0);
        expect(
          mockFlowManager.completeFlow.mock.invocationCallOrder[oauthCompletionIndex],
        ).toBeLessThan(mockFlowManager.settleFlowIfCurrent.mock.invocationCallOrder[0]);
      });

      it('should use the merged server config to defer request-scoped post-OAuth reconnect', async () => {
        const flowId = 'test-user-id:test-server';
        const mockFlowManager = {
          getFlowState: jest.fn().mockResolvedValue({
            status: 'PENDING',
            createdAt: Date.now(),
          }),
          completeFlow: jest.fn().mockResolvedValue(true),
          deleteFlow: jest.fn().mockResolvedValue(true),
        };
        const mockFlowState = {
          state: 'test-user-id:test-server',
          serverName: 'test-server',
          userId: 'test-user-id',
          serverUrl: 'https://override.example.com/{{LIBRECHAT_BODY_CONVERSATIONID}}/mcp',
          metadata: {},
          clientInfo: {},
          codeVerifier: 'test-verifier',
        };
        const mergedServerConfig = {
          type: 'streamable-http',
          url: 'https://override.example.com/{{LIBRECHAT_BODY_CONVERSATIONID}}/mcp',
          source: 'config',
        };
        getLogStores.mockReturnValue({});
        require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
        MCPOAuthHandler.getFlowState.mockResolvedValue(mockFlowState);
        mockOAuthCompletion({
          access_token: 'test-token',
        });
        mockTokenStorageCommit();
        mockRegistryInstance.getServerConfig.mockResolvedValue({});
        mockResolveAllMcpConfigs.mockResolvedValue({ 'test-server': mergedServerConfig });

        const fetchOrderedToolsSnapshot = jest
          .fn()
          .mockResolvedValue({ tools: [{ name: 'search' }], complete: true });
        const mockMcpManager = createLeasedMcpManager({ fetchOrderedToolsSnapshot });
        require('~/config').getMCPManager.mockReturnValue(mockMcpManager);
        const mockOAuthReconnectionManager = {
          clearReconnection: jest.fn(),
        };
        require('~/config').getOAuthReconnectionManager.mockReturnValue(
          mockOAuthReconnectionManager,
        );
        const { updateMCPServerTools } = require('~/server/services/Config/mcp');
        updateMCPServerTools.mockResolvedValue();

        const response = await request(app)
          .get('/api/mcp/test-server/oauth/callback')
          .set('Cookie', [`oauth_csrf=${generateTestCsrfToken(flowId)}`])
          .query({ code: 'test-code', state: flowId });

        expect(response.status).toBe(302);
        expect(mockResolveAllMcpConfigs).toHaveBeenCalledWith('test-user-id');
        expect(fetchOrderedToolsSnapshot).not.toHaveBeenCalled();
        expect(mockMcpManager.withUserConnectionLease).not.toHaveBeenCalled();
        expect(mockOAuthReconnectionManager.clearReconnection).toHaveBeenCalledWith(
          'test-user-id',
          'test-server',
        );
        expect(updateMCPServerTools).not.toHaveBeenCalled();
      });

      it('should resolve and forward customUserVars so header templates are substituted on first post-callback connection', async () => {
        const flowId = 'test-user-id:test-server';
        const mockFlowManager = {
          getFlowState: jest.fn().mockResolvedValue({
            status: 'PENDING',
            createdAt: Date.now(),
          }),
          completeFlow: jest.fn().mockResolvedValue(true),
          deleteFlow: jest.fn().mockResolvedValue(true),
        };
        const mockFlowState = {
          state: 'test-user-id:test-server',
          serverName: 'test-server',
          userId: 'test-user-id',
          serverUrl: 'https://override.example.com/mcp',
          metadata: {},
          clientInfo: {},
          codeVerifier: 'test-verifier',
        };
        const mergedServerConfig = {
          type: 'streamable-http',
          url: 'https://override.example.com/mcp',
          source: 'config',
          customUserVars: {
            LITELLM_KEY: { title: 'LiteLLM Key' },
          },
        };
        const fetchedTools = [{ name: 'search', inputSchema: { type: 'object' } }];

        getLogStores.mockReturnValue({});
        require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
        MCPOAuthHandler.getFlowState.mockResolvedValue(mockFlowState);
        mockOAuthCompletion({
          access_token: 'test-token',
        });
        mockTokenStorageCommit();
        mockRegistryInstance.getServerConfig.mockResolvedValue({});
        mockResolveAllMcpConfigs.mockResolvedValue({ 'test-server': mergedServerConfig });
        require('@librechat/api').getUserMCPAuthMap.mockResolvedValueOnce({
          [`mcp_test-server`]: { LITELLM_KEY: 'sk-real-user-key' },
        });

        const mockMcpManager = createLeasedMcpManager({
          fetchToolsSnapshot: jest.fn().mockResolvedValue({ tools: fetchedTools, complete: true }),
        });
        require('~/config').getMCPManager.mockReturnValue(mockMcpManager);
        require('~/config').getOAuthReconnectionManager.mockReturnValue({
          clearReconnection: jest.fn(),
        });
        const { updateMCPServerTools } = require('~/server/services/Config/mcp');
        updateMCPServerTools.mockResolvedValue();

        const response = await request(app)
          .get('/api/mcp/test-server/oauth/callback')
          .set('Cookie', [`oauth_csrf=${generateTestCsrfToken(flowId)}`])
          .query({ code: 'test-code', state: flowId });

        expect(response.status).toBe(302);
        expect(require('@librechat/api').getUserMCPAuthMap).toHaveBeenCalledWith({
          userId: 'test-user-id',
          servers: ['test-server'],
          findPluginAuthsByKeys: require('~/models').findPluginAuthsByKeys,
        });
        expect(mockMcpManager.withUserConnectionLease).toHaveBeenCalledWith(
          expect.objectContaining({ customUserVars: { LITELLM_KEY: 'sk-real-user-key' } }),
          expect.any(Function),
        );
      });

      it('should not call getUserMCPAuthMap when the server has no customUserVars', async () => {
        const flowId = 'test-user-id:test-server';
        const mockFlowManager = {
          getFlowState: jest.fn().mockResolvedValue({
            status: 'PENDING',
            createdAt: Date.now(),
          }),
          completeFlow: jest.fn().mockResolvedValue(true),
          deleteFlow: jest.fn().mockResolvedValue(true),
        };
        const mockFlowState = {
          state: 'test-user-id:test-server',
          serverName: 'test-server',
          userId: 'test-user-id',
          serverUrl: 'https://override.example.com/mcp',
          metadata: {},
          clientInfo: {},
          codeVerifier: 'test-verifier',
        };
        const mergedServerConfig = {
          type: 'streamable-http',
          url: 'https://override.example.com/mcp',
          source: 'config',
        };
        const fetchedTools = [{ name: 'search', inputSchema: { type: 'object' } }];

        getLogStores.mockReturnValue({});
        require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
        MCPOAuthHandler.getFlowState.mockResolvedValue(mockFlowState);
        mockOAuthCompletion({
          access_token: 'test-token',
        });
        mockTokenStorageCommit();
        mockRegistryInstance.getServerConfig.mockResolvedValue({});
        mockResolveAllMcpConfigs.mockResolvedValue({ 'test-server': mergedServerConfig });
        require('@librechat/api').getUserMCPAuthMap.mockClear();

        const mockMcpManager = createLeasedMcpManager({
          fetchToolsSnapshot: jest.fn().mockResolvedValue({ tools: fetchedTools, complete: true }),
        });
        require('~/config').getMCPManager.mockReturnValue(mockMcpManager);
        require('~/config').getOAuthReconnectionManager.mockReturnValue({
          clearReconnection: jest.fn(),
        });
        const { updateMCPServerTools } = require('~/server/services/Config/mcp');
        updateMCPServerTools.mockResolvedValue();

        const response = await request(app)
          .get('/api/mcp/test-server/oauth/callback')
          .set('Cookie', [`oauth_csrf=${generateTestCsrfToken(flowId)}`])
          .query({ code: 'test-code', state: flowId });

        expect(response.status).toBe(302);
        expect(require('@librechat/api').getUserMCPAuthMap).not.toHaveBeenCalled();
        expect(mockMcpManager.withUserConnectionLease).toHaveBeenCalledWith(
          expect.objectContaining({ customUserVars: undefined }),
          expect.any(Function),
        );
      });

      it('should reject when no PENDING flow exists and no cookies are present', async () => {
        const flowId = 'test-user-id:test-server';
        const mockFlowManager = {
          getFlowState: jest.fn().mockResolvedValue(null),
        };

        getLogStores.mockReturnValue({});
        require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

        const response = await request(app)
          .get('/api/mcp/test-server/oauth/callback')
          .query({ code: 'test-code', state: flowId });

        const basePath = getBasePath();
        expect(response.status).toBe(302);
        expect(response.headers.location).toBe(`${basePath}/oauth/error?error=invalid_state`);
      });

      it('should reject when only a COMPLETED flow exists (not PENDING)', async () => {
        const flowId = 'test-user-id:test-server';
        const mockFlowManager = {
          getFlowState: jest.fn().mockResolvedValue({
            status: 'COMPLETED',
            createdAt: Date.now(),
          }),
        };

        getLogStores.mockReturnValue({});
        require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

        const response = await request(app)
          .get('/api/mcp/test-server/oauth/callback')
          .query({ code: 'test-code', state: flowId });

        const basePath = getBasePath();
        expect(response.status).toBe(302);
        expect(response.headers.location).toBe(
          `${basePath}/oauth/error?error=csrf_validation_failed`,
        );
      });

      it('should reject when PENDING flow is stale (older than PENDING_STALE_MS)', async () => {
        const flowId = 'test-user-id:test-server';
        const mockFlowManager = {
          getFlowState: jest.fn().mockResolvedValue({
            status: 'PENDING',
            createdAt: Date.now() - PENDING_STALE_MS - 60 * 1000,
          }),
        };

        getLogStores.mockReturnValue({});
        require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

        const response = await request(app)
          .get('/api/mcp/test-server/oauth/callback')
          .query({ code: 'test-code', state: flowId });

        const basePath = getBasePath();
        expect(response.status).toBe(302);
        expect(response.headers.location).toBe(
          `${basePath}/oauth/error?error=csrf_validation_failed`,
        );
      });
    });

    it('rejects a callback when a deleted server name belongs to a replacement generation', async () => {
      const flowId = 'test-user-id:test-server';
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({ status: 'PENDING', createdAt: Date.now() }),
      };
      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
      MCPOAuthHandler.getFlowState.mockResolvedValue({
        state: flowId,
        serverName: 'test-server',
        userId: 'test-user-id',
        serverUrl: 'https://old.example.com/mcp',
        serverGeneration: 'db:old-id',
      });
      mockRegistryInstance.getServerConfig.mockResolvedValue({
        dbId: 'replacement-id',
        url: 'https://old.example.com/mcp',
      });

      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${generateTestCsrfToken(flowId)}`])
        .query({ code: 'test-auth-code', state: flowId });

      expect(response.status).toBe(302);
      expect(response.headers.location).toContain('/oauth/error');
      expect(MCPOAuthHandler.completeOAuthFlow).not.toHaveBeenCalled();
      expect(MCPTokenStorage.storeTokens).not.toHaveBeenCalled();
    });

    it('keeps a Config callback live when inspected config resolution omits the server', async () => {
      const flowId = 'test-user-id:test-server';
      const rawConfig = {
        type: 'streamable-http',
        url: 'https://runtime.example.com/{{LIBRECHAT_USER_ID}}',
      };
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({ status: 'PENDING', createdAt: Date.now() }),
      };
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
      require('~/server/services/Config').getAppConfig.mockResolvedValueOnce({
        mcpConfig: { 'test-server': rawConfig },
      });
      MCPOAuthHandler.getFlowState.mockResolvedValue({
        state: flowId,
        serverName: 'test-server',
        userId: 'test-user-id',
        serverUrl: 'https://runtime.example.com/test-user-id',
        serverGeneration: jest.requireActual('@librechat/api').getMCPServerGeneration(rawConfig),
      });
      MCPOAuthHandler.completeOAuthFlow.mockRejectedValue(new Error('stop after liveness check'));
      mockResolveAllMcpConfigs.mockResolvedValue({});
      mockRegistryInstance.getServerConfig.mockResolvedValue(undefined);

      await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${generateTestCsrfToken(flowId)}`])
        .query({ code: 'test-auth-code', state: flowId });

      expect(MCPOAuthHandler.completeOAuthFlow).toHaveBeenCalled();
    });

    it('refuses the token exchange when the principal config cannot be read strictly', async () => {
      const flowId = 'test-user-id:test-server';
      const rawConfig = { type: 'streamable-http', url: 'https://mcp.example.com/mcp' };
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({ status: 'PENDING', createdAt: Date.now() }),
      };
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
      const { getAppConfig } = require('~/server/services/Config');
      /** A lenient read would fall back to the base config, which still lists a hidden server. */
      getAppConfig.mockImplementationOnce(async (options) =>
        options?.failClosed
          ? Promise.reject(new Error('principal read failed'))
          : { mcpConfig: { 'test-server': rawConfig } },
      );
      MCPOAuthHandler.getFlowState.mockResolvedValue({
        state: flowId,
        serverName: 'test-server',
        userId: 'test-user-id',
        serverUrl: rawConfig.url,
      });
      mockResolveAllMcpConfigs.mockResolvedValue({});
      mockRegistryInstance.getServerConfig.mockResolvedValue(undefined);

      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${generateTestCsrfToken(flowId)}`])
        .query({ code: 'test-auth-code', state: flowId });

      expect(getAppConfig).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'test-user-id', failClosed: true }),
      );
      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${getBasePath()}/oauth/error?error=callback_failed`);
      expect(MCPOAuthHandler.completeOAuthFlow).not.toHaveBeenCalled();
      expect(MCPTokenStorage.storeTokens).not.toHaveBeenCalled();
    });

    it('should handle OAuth callback successfully', async () => {
      // mockRegistryInstance is defined at the top of the file
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({ status: 'PENDING', createdAt: Date.now() }),
        completeFlow: jest.fn().mockResolvedValue(),
        deleteFlow: jest.fn().mockResolvedValue(true),
      };
      const mockFlowState = {
        oauthPersistenceWaitTimeout: 60000,
        state: 'test-user-id:test-server',
        serverName: 'test-server',
        userId: 'test-user-id',
        serverUrl: 'https://mcp.example.com/mcp',
        metadata: { toolFlowId: 'tool-flow-123' },
        clientInfo: {},
        codeVerifier: 'test-verifier',
      };
      const mockTokens = {
        access_token: 'test-access-token',
        refresh_token: 'test-refresh-token',
      };

      MCPOAuthHandler.getFlowState.mockResolvedValue(mockFlowState);
      mockOAuthCompletion(mockTokens);
      mockTokenStorageCommit();
      mockRegistryInstance.getServerConfig.mockResolvedValue({
        url: 'https://mcp.example.com/mcp',
        title: 'Team <Calendar> & Co',
      });
      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const mockUserConnection = {
        fetchToolsSnapshot: jest.fn().mockResolvedValue({
          tools: [
            {
              name: 'test-tool',
              description: 'A test tool',
              inputSchema: { type: 'object' },
            },
          ],
          complete: true,
        }),
      };
      const mockMcpManager = {
        withUserConnectionLease: jest.fn((_options, useConnection) =>
          useConnection(mockUserConnection),
        ),
      };
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);

      const { getCachedTools, setCachedTools } = require('~/server/services/Config');
      const { Constants } = require('librechat-data-provider');
      getCachedTools.mockResolvedValue({
        [`existing-tool${Constants.mcp_delimiter}test-server`]: { type: 'function' },
        [`other-tool${Constants.mcp_delimiter}other-server`]: { type: 'function' },
      });
      setCachedTools.mockResolvedValue();

      const flowId = 'test-user-id:test-server';
      const csrfToken = generateTestCsrfToken(flowId);

      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({
          code: 'test-auth-code',
          state: flowId,
        });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      /** The key stays the identifier; the title travels beside it, encoded, for the page to show. */
      expect(response.headers.location).toBe(
        `${basePath}/oauth/success?serverName=test-server&title=Team+%3CCalendar%3E+%26+Co`,
      );
      expect(MCPOAuthHandler.completeOAuthFlow).toHaveBeenCalledWith(
        flowId,
        'test-auth-code',
        mockFlowManager,
        {},
        expect.any(Function),
        expect.any(Function),
        expect.objectContaining({ state: flowId }),
        undefined,
        undefined,
      );
      expect(MCPTokenStorage.storeTokens).toHaveBeenCalledWith(
        expect.objectContaining({
          flowManager: mockFlowManager,
          persistenceWaitTimeoutMs: 60000,
          userId: 'test-user-id',
          serverName: 'test-server',
          tokens: mockTokens,
          clientInfo: mockFlowState.clientInfo,
          metadata: mockFlowState.metadata,
        }),
      );
      const storeInvocation = MCPTokenStorage.storeTokens.mock.invocationCallOrder[0];
      const flowCompletionInvocation = mockFlowManager.completeFlow.mock.invocationCallOrder[0];
      const connectInvocation = mockMcpManager.withUserConnectionLease.mock.invocationCallOrder[0];
      expect(storeInvocation).toBeLessThan(flowCompletionInvocation);
      expect(storeInvocation).toBeLessThan(connectInvocation);
      expect(mockFlowManager.completeFlow).toHaveBeenCalledWith(
        'tool-flow-123',
        'mcp_oauth',
        mockTokens,
      );
      expect(mockFlowManager.deleteFlow).toHaveBeenCalledWith(
        'test-user-id:test-server',
        'mcp_get_tokens',
      );
    });

    it('should clear tenant-scoped token flow state after storing callback tokens', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({ status: 'PENDING', createdAt: Date.now() }),
        completeFlow: jest.fn().mockResolvedValue(),
        deleteFlow: jest.fn().mockResolvedValue(true),
      };
      const mockFlowState = {
        state: 'tenant:tenant-a:test-user-id:test-server',
        serverName: 'test-server',
        userId: 'test-user-id',
        metadata: {
          toolFlowId: 'tool-flow-123',
          token_endpoint: 'https://auth.example.com/token',
        },
        resourceMetadata: { resource: 'https://api.example.com/' },
        clientInfo: {},
        codeVerifier: 'test-verifier',
        tenantId: 'tenant-a',
      };
      const mockTokens = {
        access_token: 'test-access-token',
        refresh_token: 'test-refresh-token',
      };

      MCPOAuthHandler.getFlowState.mockResolvedValue(mockFlowState);
      mockOAuthCompletion(mockTokens);
      mockTokenStorageCommit();
      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
      require('~/config').getOAuthReconnectionManager.mockReturnValue({
        clearReconnection: jest.fn(),
      });
      require('~/config').getMCPManager.mockReturnValue(
        createLeasedMcpManager({
          fetchToolsSnapshot: jest.fn().mockResolvedValue({ tools: [], complete: true }),
        }),
      );
      const { getCachedTools, setCachedTools } = require('~/server/services/Config');
      getCachedTools.mockResolvedValue({});
      setCachedTools.mockResolvedValue();

      const flowId = 'tenant:tenant-a:test-user-id:test-server';
      const csrfToken = generateTestCsrfToken(flowId);

      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({
          code: 'test-auth-code',
          state: flowId,
        });

      expect(response.status).toBe(302);
      expect(MCPTokenStorage.storeTokens).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            resource: 'https://api.example.com/',
          }),
        }),
      );
      expect(mockFlowManager.deleteFlow).toHaveBeenCalledWith(
        'tenant:tenant-a:test-user-id:test-server',
        'mcp_get_tokens',
      );
      expect(mockFlowManager.deleteFlow).toHaveBeenCalledWith(flowId, 'mcp_get_tokens');
    });

    it('should complete pending token flow waiters after storing callback tokens', async () => {
      const tokenFlowId = 'tokens-v2:tenant:tenant-a:test-user-id:test-server';
      MCPOAuthHandler.generateTokenFlowId.mockReturnValueOnce(tokenFlowId);
      const mockFlowManager = {
        getFlowState: jest.fn().mockImplementation((id, type) => {
          if (type === 'mcp_get_tokens' && id === tokenFlowId) {
            return Promise.resolve({
              type: 'mcp_get_tokens',
              status: 'PENDING',
              createdAt: 123,
            });
          }
          return Promise.resolve({ status: 'PENDING', createdAt: Date.now() });
        }),
        completeFlow: jest.fn().mockResolvedValue(true),
        settleFlowIfCurrent: jest.fn().mockResolvedValue('updated'),
        deleteFlow: jest.fn().mockResolvedValue(true),
      };
      const mockFlowState = {
        state: 'tenant:tenant-a:test-user-id:test-server',
        serverName: 'test-server',
        userId: 'test-user-id',
        metadata: {},
        clientInfo: {},
        codeVerifier: 'test-verifier',
        tenantId: 'tenant-a',
      };
      const mockTokens = {
        access_token: 'fresh-access-token',
        refresh_token: 'fresh-refresh-token',
      };
      const storedTokens = {
        ...mockTokens,
        credential_set_id: 'persisted-generation',
      };

      MCPOAuthHandler.getFlowState.mockResolvedValue(mockFlowState);
      mockOAuthCompletion(mockTokens);
      mockTokenStorageCommit(storedTokens);
      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
      require('~/config').getOAuthReconnectionManager.mockReturnValue({
        clearReconnection: jest.fn(),
      });
      require('~/config').getMCPManager.mockReturnValue(
        createLeasedMcpManager({
          fetchToolsSnapshot: jest.fn().mockResolvedValue({ tools: [], complete: true }),
        }),
      );
      const { getCachedTools, setCachedTools } = require('~/server/services/Config');
      getCachedTools.mockResolvedValue({});
      setCachedTools.mockResolvedValue();

      const flowId = 'tenant:tenant-a:test-user-id:test-server';
      const csrfToken = generateTestCsrfToken(flowId);

      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({
          code: 'test-auth-code',
          state: flowId,
        });

      expect(response.status).toBe(302);
      expect(mockFlowManager.settleFlowIfCurrent).toHaveBeenCalledWith(
        tokenFlowId,
        'mcp_get_tokens',
        123,
        '',
        storedTokens,
      );
      expect(mockFlowManager.deleteFlow).not.toHaveBeenCalledWith(tokenFlowId, 'mcp_get_tokens');
      expect(mockFlowManager.deleteFlow).toHaveBeenCalledWith(flowId, 'mcp_get_tokens');
    });

    it('should use oauthHeaders from flow state when present', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({ status: 'PENDING', createdAt: Date.now() }),
        completeFlow: jest.fn().mockResolvedValue(),
        deleteFlow: jest.fn().mockResolvedValue(true),
      };
      const mockFlowState = {
        state: 'test-user-id:test-server',
        serverName: 'test-server',
        userId: 'test-user-id',
        serverUrl: 'https://mcp.example.com/mcp',
        metadata: { toolFlowId: 'tool-flow-123' },
        clientInfo: {},
        codeVerifier: 'test-verifier',
        oauthHeaders: { 'X-Custom-Auth': 'header-value' },
      };
      const mockTokens = { access_token: 'tok', refresh_token: 'ref' };

      MCPOAuthHandler.getFlowState.mockResolvedValue(mockFlowState);
      mockOAuthCompletion(mockTokens);
      mockTokenStorageCommit();
      mockResolveAllMcpConfigs.mockResolvedValue({
        'test-server': { url: 'https://mcp.example.com/mcp' },
      });
      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
      require('~/config').getOAuthReconnectionManager.mockReturnValue({
        clearReconnection: jest.fn(),
      });
      require('~/config').getMCPManager.mockReturnValue(
        createLeasedMcpManager({
          fetchToolsSnapshot: jest.fn().mockResolvedValue({ tools: [], complete: true }),
        }),
      );
      const { getCachedTools, setCachedTools } = require('~/server/services/Config');
      getCachedTools.mockResolvedValue({});
      setCachedTools.mockResolvedValue();

      const flowId = 'test-user-id:test-server';
      const csrfToken = generateTestCsrfToken(flowId);

      await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({ code: 'auth-code', state: flowId });

      expect(MCPOAuthHandler.completeOAuthFlow).toHaveBeenCalledWith(
        flowId,
        'auth-code',
        mockFlowManager,
        { 'X-Custom-Auth': 'header-value' },
        expect.any(Function),
        expect.any(Function),
        expect.objectContaining({ state: flowId }),
        undefined,
        undefined,
      );
      expect(mockRegistryInstance.getServerConfig).not.toHaveBeenCalled();
    });

    describe('when the flow snapshot holds no headers', () => {
      const yamlHeaders = { 'X-Registry-Header': 'from-librechat-yaml' };
      const baseFlowState = {
        state: 'test-user-id:test-server',
        serverName: 'test-server',
        userId: 'test-user-id',
        serverUrl: 'https://mcp.example.com/mcp',
        metadata: { toolFlowId: 'tool-flow-123' },
        clientInfo: {},
        codeVerifier: 'test-verifier',
      };

      async function runCallback(flowState) {
        const mockFlowManager = {
          getFlowState: jest.fn().mockResolvedValue({ status: 'PENDING', createdAt: Date.now() }),
          completeFlow: jest.fn().mockResolvedValue(),
          deleteFlow: jest.fn().mockResolvedValue(true),
        };
        MCPOAuthHandler.getFlowState.mockResolvedValue(flowState);
        mockOAuthCompletion({ access_token: 'tok', refresh_token: 'ref' });
        mockTokenStorageCommit();
        /** The librechat.yaml base still carries the header the principal's profile removed. */
        mockRegistryInstance.getServerConfig.mockResolvedValue({
          url: 'https://mcp.example.com/mcp',
          oauth_headers: yamlHeaders,
        });
        getLogStores.mockReturnValue({});
        require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
        require('~/config').getOAuthReconnectionManager.mockReturnValue({
          clearReconnection: jest.fn(),
        });
        require('~/config').getMCPManager.mockReturnValue(
          createLeasedMcpManager({
            fetchToolsSnapshot: jest.fn().mockResolvedValue({ tools: [], complete: true }),
          }),
        );
        const { getCachedTools, setCachedTools } = require('~/server/services/Config');
        getCachedTools.mockResolvedValue({});
        setCachedTools.mockResolvedValue();

        const flowId = 'test-user-id:test-server';
        await request(app)
          .get('/api/mcp/test-server/oauth/callback')
          .set('Cookie', [`oauth_csrf=${generateTestCsrfToken(flowId)}`])
          .query({ code: 'auth-code', state: flowId });
        return { flowId, mockFlowManager };
      }

      it('sends no headers when initiation captured an empty map', async () => {
        mockResolveAllMcpConfigs.mockResolvedValue({
          'test-server': { url: 'https://mcp.example.com/mcp' },
        });

        const { flowId, mockFlowManager } = await runCallback({
          ...baseFlowState,
          oauthHeaders: {},
        });

        expect(MCPOAuthHandler.completeOAuthFlow).toHaveBeenCalledWith(
          flowId,
          'auth-code',
          mockFlowManager,
          {},
          expect.any(Function),
          expect.any(Function),
          expect.objectContaining({ state: flowId }),
          undefined,
          undefined,
        );
      });

      it("reads a flow without a snapshot from the principal's config, not librechat.yaml", async () => {
        mockResolveAllMcpConfigs.mockResolvedValue({
          'test-server': { url: 'https://mcp.example.com/mcp' },
        });

        const { flowId, mockFlowManager } = await runCallback(baseFlowState);

        expect(MCPOAuthHandler.completeOAuthFlow).toHaveBeenCalledWith(
          flowId,
          'auth-code',
          mockFlowManager,
          {},
          expect.any(Function),
          expect.any(Function),
          expect.objectContaining({ state: flowId }),
          undefined,
          undefined,
        );
        expect(mockResolveAllMcpConfigs).toHaveBeenCalledWith('test-user-id', {
          userId: 'test-user-id',
        });
        expect(mockRegistryInstance.getServerConfig).not.toHaveBeenCalled();
      });

      it("keeps the headers the principal's config still sends", async () => {
        const principalHeaders = { 'X-Team': 'scoped' };
        mockResolveAllMcpConfigs.mockResolvedValue({
          'test-server': { url: 'https://mcp.example.com/mcp', oauth_headers: principalHeaders },
        });

        const { flowId, mockFlowManager } = await runCallback(baseFlowState);

        expect(MCPOAuthHandler.completeOAuthFlow).toHaveBeenCalledWith(
          flowId,
          'auth-code',
          mockFlowManager,
          principalHeaders,
          expect.any(Function),
          expect.any(Function),
          expect.objectContaining({ state: flowId }),
          undefined,
          undefined,
        );
      });
    });

    it('settles only the claimed attempt when completion unexpectedly fails', async () => {
      const flowId = 'test-user-id:test-server';
      const state = 'attempt-state';
      const createdAt = Date.now();
      const flowManager = {
        getFlowState: jest.fn().mockResolvedValue({ createdAt, metadata: { state } }),
        claimCallback: jest.fn().mockResolvedValue('claimed'),
        failFlowIfCurrent: jest.fn().mockResolvedValue('updated'),
      };
      require('~/config').getFlowStateManager.mockReturnValue(flowManager);
      MCPOAuthHandler.resolveStateToFlowId.mockResolvedValueOnce(flowId);
      MCPOAuthHandler.getFlowState.mockResolvedValueOnce({ serverUrl: 'https://mcp.example.com' });
      mockRegistryInstance.getServerConfig.mockResolvedValueOnce({
        url: 'https://mcp.example.com',
      });
      MCPOAuthHandler.completeOAuthFlow.mockRejectedValueOnce(new Error('Completion failed'));

      const csrfToken = generateTestCsrfToken(JSON.stringify([flowId, state]));
      await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({ code: 'test-auth-code', state })
        .expect(302)
        .expect('Location', `${getBasePath()}/oauth/error?error=callback_failed`);

      expect(MCPOAuthHandler.completeOAuthFlow).toHaveBeenCalledWith(
        flowId,
        'test-auth-code',
        flowManager,
        {},
        expect.any(Function),
        expect.any(Function),
        { createdAt, state },
        undefined,
        undefined,
      );
      expect(flowManager.failFlowIfCurrent).toHaveBeenCalledTimes(1);
      expect(flowManager.failFlowIfCurrent).toHaveBeenCalledWith(
        flowId,
        'mcp_oauth',
        createdAt,
        state,
        'OAuth callback failed',
      );
    });

    it('should redirect to error page when callback processing fails', async () => {
      const secret = 'sentinel-callback-credential';
      const error = Object.assign(new Error(secret), {
        config: { data: secret, headers: { Authorization: secret } },
        response: { status: 401, data: { refresh_token: secret } },
      });
      MCPOAuthHandler.getFlowState.mockRejectedValue(error);
      const flowId = 'test-user-id:test-server';
      const csrfToken = generateTestCsrfToken(flowId);

      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({
          code: 'test-auth-code',
          state: flowId,
        });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${basePath}/oauth/error?error=callback_failed`);
      const { logger } = require('@librechat/data-schemas');
      expect(logger.error).toHaveBeenCalledWith(
        '[MCP OAuth] OAuth callback error for test-server: callback_failed',
        {
          type: 'Error',
          status: 401,
          serverName: 'test-server',
          error: 'callback_failed',
        },
      );
      expect(inspect(logger.error.mock.calls, { depth: null })).not.toContain(secret);
    });

    it('should handle system-level OAuth completion', async () => {
      // mockRegistryInstance is defined at the top of the file
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({ status: 'PENDING', createdAt: Date.now() }),
        completeFlow: jest.fn().mockResolvedValue(),
        deleteFlow: jest.fn().mockResolvedValue(true),
      };
      const mockFlowState = {
        state: 'system:test-server',
        serverName: 'test-server',
        userId: 'system',
        metadata: { toolFlowId: 'tool-flow-123' },
        clientInfo: {},
        codeVerifier: 'test-verifier',
      };
      const mockTokens = {
        access_token: 'test-access-token',
        refresh_token: 'test-refresh-token',
      };

      MCPOAuthHandler.getFlowState.mockResolvedValue(mockFlowState);
      mockOAuthCompletion(mockTokens);
      mockTokenStorageCommit();
      mockRegistryInstance.getServerConfig.mockResolvedValue({});
      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const flowId = 'system:test-server';
      const csrfToken = generateTestCsrfToken(flowId);

      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({
          code: 'test-auth-code',
          state: flowId,
        });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${basePath}/oauth/success?serverName=test-server`);
      expect(mockFlowManager.deleteFlow).toHaveBeenCalledWith(flowId, 'mcp_get_tokens');
    });

    it('should handle reconnection failure after OAuth', async () => {
      // mockRegistryInstance is defined at the top of the file
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({ status: 'PENDING', createdAt: Date.now() }),
        completeFlow: jest.fn().mockResolvedValue(),
        deleteFlow: jest.fn().mockResolvedValue(true),
      };
      const mockFlowState = {
        state: 'test-user-id:test-server',
        serverName: 'test-server',
        userId: 'test-user-id',
        metadata: { toolFlowId: 'tool-flow-123' },
        clientInfo: {},
        codeVerifier: 'test-verifier',
      };
      const mockTokens = {
        access_token: 'test-access-token',
        refresh_token: 'test-refresh-token',
      };

      MCPOAuthHandler.getFlowState.mockResolvedValue(mockFlowState);
      mockOAuthCompletion(mockTokens);
      mockTokenStorageCommit();
      mockRegistryInstance.getServerConfig.mockResolvedValue({});
      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const mockMcpManager = {
        withUserConnectionLease: jest.fn().mockRejectedValue(new Error('Reconnection failed')),
      };
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);

      const { getCachedTools, setCachedTools } = require('~/server/services/Config');
      getCachedTools.mockResolvedValue({});
      setCachedTools.mockResolvedValue();

      const flowId = 'test-user-id:test-server';
      const csrfToken = generateTestCsrfToken(flowId);

      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({
          code: 'test-auth-code',
          state: flowId,
        });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${basePath}/oauth/success?serverName=test-server`);
      expect(MCPTokenStorage.storeTokens).toHaveBeenCalled();
      expect(mockFlowManager.deleteFlow).toHaveBeenCalledWith(flowId, 'mcp_get_tokens');
    });

    it('defers request-scoped post-OAuth reconnect while completing the waiting tool flow', async () => {
      const { logger } = require('@librechat/data-schemas');
      const { updateMCPServerTools } = require('~/server/services/Config/mcp');
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({ status: 'PENDING', createdAt: Date.now() }),
        completeFlow: jest.fn().mockResolvedValue(true),
        deleteFlow: jest.fn().mockResolvedValue(true),
      };
      const mockFlowState = {
        state: 'test-user-id:test-server',
        serverName: 'test-server',
        userId: 'test-user-id',
        serverUrl: 'https://mcp.example.com/mcp',
        metadata: { toolFlowId: 'tool-flow-request-scoped' },
        clientInfo: {},
        codeVerifier: 'test-verifier',
      };
      const mockTokens = {
        access_token: 'test-access-token',
        refresh_token: 'test-refresh-token',
      };
      const mockMcpManager = {
        withUserConnectionLease: jest.fn(),
      };
      const mockOAuthReconnectionManager = {
        clearReconnection: jest.fn(),
      };

      MCPOAuthHandler.getFlowState.mockResolvedValue(mockFlowState);
      mockOAuthCompletion(mockTokens);
      mockTokenStorageCommit(mockTokens);
      mockResolveAllMcpConfigs.mockResolvedValue({
        'test-server': {
          type: 'streamable-http',
          url: 'https://mcp.example.com/mcp',
          source: 'yaml',
          headers: {
            'X-Conversation-ID': '{{LIBRECHAT_BODY_CONVERSATIONID}}',
          },
          requiresOAuth: true,
        },
      });
      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);
      require('~/config').getOAuthReconnectionManager.mockReturnValue(mockOAuthReconnectionManager);

      const flowId = 'test-user-id:test-server';
      const csrfToken = generateTestCsrfToken(flowId);
      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({ code: 'test-auth-code', state: flowId });

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(
        `${getBasePath()}/oauth/success?serverName=test-server`,
      );
      expect(MCPTokenStorage.storeTokens).toHaveBeenCalled();
      expect(mockMcpManager.withUserConnectionLease).not.toHaveBeenCalled();
      expect(updateMCPServerTools).not.toHaveBeenCalled();
      expect(mockOAuthReconnectionManager.clearReconnection).toHaveBeenCalledWith(
        'test-user-id',
        'test-server',
      );
      expect(mockFlowManager.completeFlow).toHaveBeenCalledWith(
        'tool-flow-request-scoped',
        'mcp_oauth',
        mockTokens,
      );
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('Failed to reconnect test-server after OAuth'),
        expect.anything(),
      );
    });

    it('should redirect to error page if token storage fails', async () => {
      // mockRegistryInstance is defined at the top of the file
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({ status: 'PENDING', createdAt: Date.now() }),
        failFlowIfCurrent: jest.fn().mockResolvedValue('updated'),
        completeFlow: jest.fn().mockResolvedValue(),
        deleteFlow: jest.fn().mockResolvedValue(true),
      };
      const mockFlowState = {
        state: 'test-user-id:test-server',
        serverName: 'test-server',
        userId: 'test-user-id',
        metadata: { toolFlowId: 'tool-flow-123' },
        clientInfo: {},
        codeVerifier: 'test-verifier',
      };
      const mockTokens = {
        access_token: 'test-access-token',
        refresh_token: 'test-refresh-token',
      };

      MCPOAuthHandler.getFlowState.mockResolvedValue(mockFlowState);
      mockOAuthCompletion(mockTokens);
      MCPTokenStorage.storeTokens.mockRejectedValue(new Error('store failed'));
      mockRegistryInstance.getServerConfig.mockResolvedValue({});
      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const mockMcpManager = {
        withUserConnectionLease: jest.fn(),
      };
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);

      const flowId = 'test-user-id:test-server';
      const csrfToken = generateTestCsrfToken(flowId);

      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({
          code: 'test-auth-code',
          state: flowId,
        });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${basePath}/oauth/error?error=callback_failed`);
      expect(mockFlowManager.completeFlow).not.toHaveBeenCalled();
      expect(mockMcpManager.withUserConnectionLease).not.toHaveBeenCalled();
    });

    it('keeps generation publication inside the token-store rollback boundary', async () => {
      const flowId = 'test-user-id:test-server';
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({ status: 'PENDING', createdAt: Date.now() }),
        completeFlow: jest.fn().mockResolvedValue(),
        deleteFlow: jest.fn().mockResolvedValue(true),
      };
      const storedTokens = {
        access_token: 'stored-access-token',
        credential_set_id: 'credential-set-new',
      };
      MCPOAuthHandler.getFlowState.mockResolvedValue({
        state: flowId,
        serverName: 'test-server',
        userId: 'test-user-id',
        serverUrl: 'https://mcp.example.com/mcp',
        metadata: {},
        clientInfo: {},
        codeVerifier: 'test-verifier',
      });
      mockOAuthCompletion(storedTokens);
      MCPTokenStorage.storeTokens.mockImplementation(async (params) => {
        await params.onStoreCommitted(storedTokens);
        return storedTokens;
      });
      mockRegistryInstance.getServerConfig.mockResolvedValue({
        url: 'https://mcp.example.com/mcp',
      });
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
      require('~/server/services/Config').invalidateCachedTools.mockRejectedValue(
        new Error('generation unavailable'),
      );

      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${generateTestCsrfToken(flowId)}`])
        .query({ code: 'test-auth-code', state: flowId });

      expect(response.status).toBe(302);
      expect(response.headers.location).toContain('/oauth/error?error=callback_failed');
      expect(MCPTokenStorage.storeTokens).toHaveBeenCalledWith(
        expect.objectContaining({ onStoreCommitted: expect.any(Function) }),
      );
      expect(mockFlowManager.completeFlow).not.toHaveBeenCalled();
    });

    it('should use original flow state credentials when storing tokens', async () => {
      // mockRegistryInstance is defined at the top of the file
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          status: 'PENDING',
          createdAt: Date.now(),
        }),
        completeFlow: jest.fn().mockResolvedValue(),
        deleteFlow: jest.fn().mockResolvedValue(true),
      };
      const clientInfo = {
        client_id: 'client123',
        client_secret: 'client_secret',
      };
      const flowState = {
        state: 'test-user-id:test-server',
        serverName: 'test-server',
        userId: 'test-user-id',
        metadata: { toolFlowId: 'tool-flow-123', serverUrl: 'http://example.com' },
        clientInfo: clientInfo,
        codeVerifier: 'test-verifier',
        status: 'PENDING',
      };
      const mockTokens = {
        access_token: 'test-access-token',
        refresh_token: 'test-refresh-token',
      };

      // First call checks idempotency (status PENDING = not completed)
      // Second call retrieves flow state for processing
      mockFlowManager.getFlowState
        .mockResolvedValueOnce({ status: 'PENDING', createdAt: Date.now() })
        .mockResolvedValueOnce(flowState);

      MCPOAuthHandler.getFlowState.mockResolvedValue(flowState);
      mockOAuthCompletion(mockTokens);
      mockTokenStorageCommit();
      mockRegistryInstance.getServerConfig.mockResolvedValue({});
      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const mockUserConnection = {
        fetchToolsSnapshot: jest.fn().mockResolvedValue({ tools: [], complete: true }),
      };
      const mockMcpManager = createLeasedMcpManager(mockUserConnection);
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);
      require('~/config').getOAuthReconnectionManager = jest.fn().mockReturnValue({
        clearReconnection: jest.fn(),
      });

      const flowId = 'test-user-id:test-server';
      const csrfToken = generateTestCsrfToken(flowId);

      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({
          code: 'test-auth-code',
          state: flowId,
        });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${basePath}/oauth/success?serverName=test-server`);

      expect(MCPTokenStorage.storeTokens).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'test-user-id',
          serverName: 'test-server',
          tokens: mockTokens,
          clientInfo: clientInfo,
          metadata: flowState.metadata,
        }),
      );
    });

    it('should prevent duplicate token exchange with idempotency check', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn(),
      };

      // Flow is already completed
      mockFlowManager.getFlowState.mockResolvedValue({
        status: 'COMPLETED',
        serverName: 'test-server',
        userId: 'test-user-id',
      });

      MCPOAuthHandler.getFlowState.mockResolvedValue({
        state: 'test-user-id:test-server',
        status: 'COMPLETED',
        serverName: 'test-server',
        userId: 'test-user-id',
      });

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const flowId = 'test-user-id:test-server';
      const csrfToken = generateTestCsrfToken(flowId);

      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({
          code: 'test-auth-code',
          state: flowId,
        });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${basePath}/oauth/success?serverName=test-server`);

      expect(MCPOAuthHandler.completeOAuthFlow).not.toHaveBeenCalled();
      expect(MCPTokenStorage.storeTokens).not.toHaveBeenCalled();
    });

    it('should reject a retained failed flow without exchanging or storing tokens', async () => {
      const flowId = 'test-user-id:test-server';
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          status: 'FAILED',
          error: 'mcp_oauth flow timed out',
        }),
      };

      MCPOAuthHandler.getFlowState.mockResolvedValue({
        state: flowId,
        serverName: 'test-server',
        userId: 'test-user-id',
        metadata: {},
        clientInfo: {},
        codeVerifier: 'test-verifier',
      });
      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const csrfToken = generateTestCsrfToken(flowId);
      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({ code: 'late-auth-code', state: flowId });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${basePath}/oauth/error?error=invalid_state`);
      expect(MCPOAuthHandler.completeOAuthFlow).not.toHaveBeenCalled();
      expect(MCPTokenStorage.storeTokens).not.toHaveBeenCalled();
    });

    it('should reject an over-age pending flow without relying on its original monitor', async () => {
      const flowId = 'test-user-id:test-server';
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          status: 'PENDING',
          createdAt: Date.now() - PENDING_STALE_MS - 1000,
        }),
      };

      MCPOAuthHandler.getFlowState.mockResolvedValue({
        state: flowId,
        serverName: 'test-server',
        userId: 'test-user-id',
        metadata: {},
        clientInfo: {},
        codeVerifier: 'test-verifier',
      });
      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const csrfToken = generateTestCsrfToken(flowId);
      const response = await request(app)
        .get('/api/mcp/test-server/oauth/callback')
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .query({ code: 'late-auth-code', state: flowId });
      const basePath = getBasePath();

      expect(response.status).toBe(302);
      expect(response.headers.location).toBe(`${basePath}/oauth/error?error=invalid_state`);
      expect(MCPOAuthHandler.completeOAuthFlow).not.toHaveBeenCalled();
      expect(MCPTokenStorage.storeTokens).not.toHaveBeenCalled();
    });
  });

  describe.each(['tokens', 'status'])('GET /oauth/%s/:flowId authorization', (endpoint) => {
    it.each([
      ['USER', undefined, 'system:test-server'],
      ['ADMIN', undefined, 'system:test-server'],
      ['USER', 'tenant-a', 'tenant:tenant-a:system:test-server'],
      ['ADMIN', 'tenant-a', 'tenant:tenant-a:system:test-server'],
    ])(
      'denies %s access in tenant %s to %s before reading flow state',
      async (role, tenantId, flowId) => {
        const { getTenantId } = require('@librechat/data-schemas');
        const { getFlowStateManager } = require('~/config');
        const { getLogStores } = require('~/cache');
        const mockFlowManager = {
          getFlowState: jest.fn().mockResolvedValue({
            status: 'COMPLETED',
            result: {
              access_token: 'system-access-token',
              refresh_token: 'system-refresh-token',
            },
          }),
        };
        currentUser = { id: 'test-user-id', role };
        getTenantId.mockReturnValue(tenantId);
        getFlowStateManager.mockReturnValue(mockFlowManager);

        const response = await request(app).get(
          `/api/mcp/oauth/${endpoint}/${encodeURIComponent(flowId)}`,
        );

        expect(response.status).toBe(403);
        expect(response.body).toEqual({ error: 'Access denied' });
        expect(getLogStores).not.toHaveBeenCalled();
        expect(getFlowStateManager).not.toHaveBeenCalled();
        expect(mockFlowManager.getFlowState).not.toHaveBeenCalled();
      },
    );
  });

  describe('GET /oauth/tokens/:flowId', () => {
    const { getLogStores } = require('~/cache');

    it('should return tokens for completed flow', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          status: 'COMPLETED',
          result: {
            access_token: 'test-access-token',
            refresh_token: 'test-refresh-token',
          },
        }),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get('/api/mcp/oauth/tokens/test-user-id:flow-123');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        tokens: {
          access_token: 'test-access-token',
          refresh_token: 'test-refresh-token',
        },
      });
    });

    it('should return tokens for a tenant-prefixed flow owned by the user', async () => {
      const { getTenantId } = require('@librechat/data-schemas');
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          status: 'COMPLETED',
          result: {
            access_token: 'tenant-access-token',
          },
        }),
      };

      getTenantId.mockReturnValue('tenant-a');
      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get(
        '/api/mcp/oauth/tokens/tenant:tenant-a:test-user-id:test-server',
      );

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        tokens: {
          access_token: 'tenant-access-token',
        },
      });
      expect(mockFlowManager.getFlowState).toHaveBeenCalledWith(
        'tenant:tenant-a:test-user-id:test-server',
        'mcp_oauth',
      );
    });

    it('should reject tenant-prefixed token flow access from another tenant', async () => {
      const { getTenantId } = require('@librechat/data-schemas');
      getTenantId.mockReturnValue('tenant-b');

      const response = await request(app).get(
        '/api/mcp/oauth/tokens/tenant:tenant-a:test-user-id:test-server',
      );

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'Access denied' });
    });

    it('should return 401 when user is not authenticated', async () => {
      const unauthApp = express();
      unauthApp.use(express.json());
      unauthApp.use((req, res, next) => {
        req.user = null;
        next();
      });
      unauthApp.use('/api/mcp', mcpRouter);

      const response = await request(unauthApp).get('/api/mcp/oauth/tokens/test-flow-id');

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'User not authenticated' });
    });

    it('should return 403 when user tries to access flow they do not own', async () => {
      const response = await request(app).get('/api/mcp/oauth/tokens/other-user-id:flow-123');

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'Access denied' });
    });

    it('should return 404 when flow is not found', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue(null),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get(
        '/api/mcp/oauth/tokens/test-user-id:non-existent-flow',
      );

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Flow not found' });
    });

    it('should return 400 when flow is not completed', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          status: 'PENDING',
          result: null,
        }),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get('/api/mcp/oauth/tokens/test-user-id:pending-flow');

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'Flow not completed' });
    });

    it('should return 500 when token retrieval throws an unexpected error', async () => {
      getLogStores.mockImplementation(() => {
        throw new Error('Database connection failed');
      });

      const response = await request(app).get('/api/mcp/oauth/tokens/test-user-id:error-flow');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Failed to get tokens' });
    });
  });

  describe('GET /oauth/status/:flowId', () => {
    const { getLogStores } = require('~/cache');

    it('should return flow status when flow exists', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          status: 'PENDING',
          error: null,
        }),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get('/api/mcp/oauth/status/test-user-id:test-server');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        status: 'PENDING',
        completed: false,
        failed: false,
        error: null,
      });
    });

    it('should return retained timeout failures as terminal status', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          status: 'FAILED',
          error: 'mcp_oauth flow timed out',
        }),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get('/api/mcp/oauth/status/test-user-id:test-server');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        status: 'FAILED',
        completed: false,
        failed: true,
        error: 'mcp_oauth flow timed out',
      });
    });

    it('should return flow status for a tenant-prefixed flow owned by the user', async () => {
      const { getTenantId } = require('@librechat/data-schemas');
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          status: 'PENDING',
          error: null,
        }),
      };

      getTenantId.mockReturnValue('tenant-a');
      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get(
        '/api/mcp/oauth/status/tenant:tenant-a:test-user-id:test-server',
      );

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        status: 'PENDING',
        completed: false,
        failed: false,
        error: null,
      });
      expect(mockFlowManager.getFlowState).toHaveBeenCalledWith(
        'tenant:tenant-a:test-user-id:test-server',
        'mcp_oauth',
      );
    });

    it('should reject tenant-prefixed status access from another tenant', async () => {
      const { getTenantId } = require('@librechat/data-schemas');
      getTenantId.mockReturnValue('tenant-b');

      const response = await request(app).get(
        '/api/mcp/oauth/status/tenant:tenant-a:test-user-id:test-server',
      );

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'Access denied' });
    });

    it('should return 403 when flowId does not match authenticated user', async () => {
      const response = await request(app).get('/api/mcp/oauth/status/other-user-id:test-server');

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'Access denied' });
    });

    it('should return 404 when flow is not found', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue(null),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get('/api/mcp/oauth/status/test-user-id:non-existent');

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Flow not found' });
    });

    it('should return 500 when status check fails', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockRejectedValue(new Error('Database error')),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const response = await request(app).get('/api/mcp/oauth/status/test-user-id:error-server');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Failed to get flow status' });
    });
  });

  describe('POST /oauth/cancel/:serverName', () => {
    const { MCPOAuthHandler } = require('@librechat/api');
    const { getLogStores } = require('~/cache');

    it('should cancel OAuth flow successfully', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          status: 'PENDING',
          createdAt: 123,
          metadata: { state: 'opaque-state' },
        }),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
      MCPOAuthHandler.generateFlowId.mockReturnValue('test-user-id:test-server');

      const response = await request(app).post('/api/mcp/oauth/cancel/test-server');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: true,
        message: 'OAuth flow for test-server cancelled successfully',
      });

      expect(MCPOAuthHandler.cancelFlow).toHaveBeenCalledWith(
        'test-user-id:test-server',
        expect.objectContaining({ metadata: { state: 'opaque-state' } }),
        mockFlowManager,
        'User cancelled OAuth flow',
      );
    });

    it('should return success message when no active flow exists', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue(null),
      };

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
      MCPOAuthHandler.generateFlowId.mockReturnValue('test-user-id:test-server');

      const response = await request(app).post('/api/mcp/oauth/cancel/test-server');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: true,
        message: 'No active OAuth flow to cancel',
      });
    });

    it('should return 500 when cancellation fails', async () => {
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({ status: 'PENDING' }),
      };
      MCPOAuthHandler.cancelFlow.mockRejectedValueOnce(new Error('Database error'));

      getLogStores.mockReturnValue({});
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
      MCPOAuthHandler.generateFlowId.mockReturnValue('test-user-id:test-server');

      const response = await request(app).post('/api/mcp/oauth/cancel/test-server');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Failed to cancel OAuth flow' });
    });

    it('should return 401 when user is not authenticated', async () => {
      const unauthApp = express();
      unauthApp.use(express.json());
      unauthApp.use((req, res, next) => {
        req.user = null;
        next();
      });
      unauthApp.use('/api/mcp', mcpRouter);

      const response = await request(unauthApp).post('/api/mcp/oauth/cancel/test-server');

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'User not authenticated' });
    });
  });

  describe('POST /:serverName/reinitialize', () => {
    // mockRegistryInstance is defined at the top of the file

    beforeEach(() => {
      require('~/config').getFlowStateManager.mockReturnValue({
        getFlowState: jest.fn().mockResolvedValue(null),
      });
    });

    it('should return 404 when server is not found in configuration', async () => {
      const mockMcpManager = {
        disconnectUserConnection: jest.fn().mockResolvedValue(),
        beginCatalogRefresh: jest.fn(() => jest.fn()),
      };

      mockRegistryInstance.getServerConfig.mockResolvedValue(null);
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);
      require('~/cache').getLogStores.mockReturnValue({});

      const response = await request(app).post('/api/mcp/non-existent-server/reinitialize');

      expect(response.status).toBe(404);
      expect(response.body).toEqual({
        error: "MCP server 'non-existent-server' not found in configuration",
      });
    });

    it('should handle OAuth requirement during reinitialize', async () => {
      const mockMcpManager = {
        disconnectUserConnection: jest.fn().mockResolvedValue(),
        beginCatalogRefresh: jest.fn(() => jest.fn()),
        mcpConfigs: {},
        getUserConnection: jest.fn().mockImplementation(async ({ oauthStart }) => {
          if (oauthStart) {
            await oauthStart('https://oauth.example.com/auth');
          }
          throw new Error('OAuth flow initiated - return early');
        }),
      };

      mockRegistryInstance.getServerConfig.mockResolvedValue({
        customUserVars: {},
      });
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);
      require('~/cache').getLogStores.mockReturnValue({});
      require('~/server/services/Tools/mcp').reinitMCPServer.mockResolvedValue({
        success: true,
        message: "MCP server 'oauth-server' ready for OAuth authentication",
        serverName: 'oauth-server',
        oauthRequired: true,
        oauthUrl: 'https://oauth.example.com/auth',
      });

      const response = await request(app).post('/api/mcp/oauth-server/reinitialize');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: true,
        message: "MCP server 'oauth-server' ready for OAuth authentication",
        serverName: 'oauth-server',
        oauthRequired: true,
        oauthUrl: 'https://oauth.example.com/auth',
        flowId: 'test-user-id:oauth-server',
        oauthTimeout: expect.any(Number),
      });
    });

    it('should return the remaining lifetime for a reused OAuth flow', async () => {
      const now = 1_800_000_000_000;
      const dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);
      const mockMcpManager = {
        disconnectUserConnection: jest.fn().mockResolvedValue(),
        beginCatalogRefresh: jest.fn(() => jest.fn()),
      };

      mockRegistryInstance.getServerConfig.mockResolvedValue({ customUserVars: {} });
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);
      require('~/server/services/Tools/mcp').reinitMCPServer.mockResolvedValue({
        success: true,
        message: "MCP server 'oauth-server' ready for OAuth authentication",
        serverName: 'oauth-server',
        oauthRequired: true,
        oauthUrl: 'https://oauth.example.com/auth',
        oauthExpiresAt: now + 45_000,
      });

      const response = await request(app).post('/api/mcp/oauth-server/reinitialize');
      dateNowSpy.mockRestore();

      expect(response.status).toBe(200);
      expect(response.body.oauthTimeout).toBe(45_000);
    });

    it('should return structured reinitialization failure details', async () => {
      const mockMcpManager = {
        disconnectUserConnection: jest.fn().mockResolvedValue(),
        beginCatalogRefresh: jest.fn(() => jest.fn()),
      };

      mockRegistryInstance.getServerConfig.mockResolvedValue({});
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);
      require('~/server/services/Tools/mcp').reinitMCPServer.mockResolvedValue({
        success: false,
        message: "MCP server 'test-server' requires user-provided variables",
        serverName: 'test-server',
        oauthRequired: false,
        oauthUrl: null,
        failureReason: 'missing_custom_user_vars',
        missingUserVars: ['API_KEY'],
      });

      const response = await request(app).post('/api/mcp/test-server/reinitialize');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: false,
        message: "MCP server 'test-server' requires user-provided variables",
        serverName: 'test-server',
        oauthRequired: false,
        oauthUrl: null,
        failureReason: 'missing_custom_user_vars',
        missingUserVars: ['API_KEY'],
      });
    });

    it('should return 500 when reinitialize fails with non-OAuth error', async () => {
      const mockMcpManager = {
        disconnectUserConnection: jest.fn().mockResolvedValue(),
        beginCatalogRefresh: jest.fn(() => jest.fn()),
        mcpConfigs: {},
        getUserConnection: jest.fn().mockRejectedValue(new Error('Connection failed')),
      };

      mockRegistryInstance.getServerConfig.mockResolvedValue({});
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);
      require('~/cache').getLogStores.mockReturnValue({});
      require('~/server/services/Tools/mcp').reinitMCPServer.mockResolvedValue(null);

      const response = await request(app).post('/api/mcp/error-server/reinitialize');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({
        error: 'Failed to reinitialize MCP server for user',
      });
    });

    /**
     * Codex Finding 2 regression: the reinitialize route must forward a
     * session-aware upstream-token closure to reinitMCPServer so OBO servers
     * can mint a downstream token. The closure is built at the route boundary
     * (from req/res) and passed as `upstreamTokenProvider`; the raw `req` is
     * NOT threaded into the MCP layer.
     */
    it('forwards an upstream-token closure (not req) into reinitMCPServer for OBO session access', async () => {
      const mockMcpManager = {
        disconnectUserConnection: jest.fn().mockResolvedValue(),
        beginCatalogRefresh: jest.fn(() => jest.fn()),
      };
      mockRegistryInstance.getServerConfig.mockResolvedValue({});
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);
      require('~/cache').getLogStores.mockReturnValue({});
      const reinitSpy = require('~/server/services/Tools/mcp').reinitMCPServer;
      reinitSpy.mockResolvedValue({ success: true, serverName: 'obo-server' });

      await request(app).post('/api/mcp/obo-server/reinitialize');

      expect(reinitSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          upstreamTokenProvider: expect.any(Function),
          oboIdentityContext: expect.objectContaining({
            appUserId: 'test-user-id',
          }),
        }),
      );
      const [params] = reinitSpy.mock.calls[reinitSpy.mock.calls.length - 1];
      expect(params).not.toHaveProperty('req');
    });

    it('should return 500 when unexpected error occurs', async () => {
      const mockMcpManager = {
        disconnectUserConnection: jest.fn(),
        beginCatalogRefresh: jest.fn(() => jest.fn()),
      };

      mockRegistryInstance.getServerConfig.mockImplementation(() => {
        throw new Error('Config loading failed');
      });
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);

      const response = await request(app).post('/api/mcp/test-server/reinitialize');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Internal server error' });
    });

    it('should return 401 when user is not authenticated', async () => {
      const unauthApp = express();
      unauthApp.use(express.json());
      unauthApp.use((req, res, next) => {
        req.user = null;
        next();
      });
      unauthApp.use('/api/mcp', mcpRouter);

      const response = await request(unauthApp).post('/api/mcp/test-server/reinitialize');

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'User not authenticated' });
    });

    it('should successfully reinitialize server and cache tools', async () => {
      const mockUserConnection = {
        fetchToolsSnapshot: jest.fn().mockResolvedValue({
          tools: [
            { name: 'tool1', description: 'Test tool 1', inputSchema: { type: 'object' } },
            { name: 'tool2', description: 'Test tool 2', inputSchema: { type: 'object' } },
          ],
          complete: true,
        }),
      };

      const mockMcpManager = {
        disconnectUserConnection: jest.fn().mockResolvedValue(),
        beginCatalogRefresh: jest.fn(() => jest.fn()),
        getUserConnection: jest.fn().mockResolvedValue(mockUserConnection),
      };

      mockRegistryInstance.getServerConfig.mockResolvedValue({
        endpoint: 'http://test-server.com',
      });
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);
      require('~/cache').getLogStores.mockReturnValue({});

      const { getCachedTools, setCachedTools } = require('~/server/services/Config');
      const { updateMCPServerTools } = require('~/server/services/Config/mcp');
      getCachedTools.mockResolvedValue({});
      setCachedTools.mockResolvedValue();
      updateMCPServerTools.mockResolvedValue();

      require('~/server/services/Tools/mcp').reinitMCPServer.mockResolvedValue({
        success: true,
        message: "MCP server 'test-server' reinitialized successfully",
        serverName: 'test-server',
        oauthRequired: false,
        oauthUrl: null,
      });

      const response = await request(app).post('/api/mcp/test-server/reinitialize');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: true,
        message: "MCP server 'test-server' reinitialized successfully",
        serverName: 'test-server',
        oauthRequired: false,
        oauthUrl: null,
      });
      expect(mockMcpManager.disconnectUserConnection).toHaveBeenCalledWith(
        'test-user-id',
        'test-server',
      );
      expect(require('~/server/services/Config').invalidateCachedTools).toHaveBeenCalledWith({
        userId: 'test-user-id',
        serverName: 'test-server',
      });
      expect(
        require('~/server/services/Config').invalidateCachedTools.mock.invocationCallOrder[0],
      ).toBeLessThan(mockMcpManager.disconnectUserConnection.mock.invocationCallOrder[0]);
    });

    it('should handle server with custom user variables', async () => {
      const mockUserConnection = {
        fetchToolsSnapshot: jest.fn().mockResolvedValue({ tools: [], complete: true }),
      };

      const mockMcpManager = {
        disconnectUserConnection: jest.fn().mockResolvedValue(),
        beginCatalogRefresh: jest.fn(() => jest.fn()),
        getUserConnection: jest.fn().mockResolvedValue(mockUserConnection),
      };

      mockRegistryInstance.getServerConfig.mockResolvedValue({
        endpoint: 'http://test-server.com',
        customUserVars: {
          API_KEY: 'some-env-var',
        },
      });
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);
      require('~/cache').getLogStores.mockReturnValue({});
      require('@librechat/api').getUserMCPAuthMap.mockResolvedValue({
        'mcp:test-server': {
          API_KEY: 'api-key-value',
        },
      });
      require('~/models').findPluginAuthsByKeys.mockResolvedValue([
        { key: 'API_KEY', value: 'api-key-value' },
      ]);

      const { getCachedTools, setCachedTools } = require('~/server/services/Config');
      const { updateMCPServerTools } = require('~/server/services/Config/mcp');
      getCachedTools.mockResolvedValue({});
      setCachedTools.mockResolvedValue();
      updateMCPServerTools.mockResolvedValue();

      require('~/server/services/Tools/mcp').reinitMCPServer.mockResolvedValue({
        success: true,
        message: "MCP server 'test-server' reinitialized successfully",
        serverName: 'test-server',
        oauthRequired: false,
        oauthUrl: null,
      });

      const response = await request(app).post('/api/mcp/test-server/reinitialize');

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(require('~/models').findPluginAuthsByKeys).toHaveBeenCalledWith({
        userId: 'test-user-id',
        pluginKeys: [`${require('librechat-data-provider').Constants.mcp_prefix}test-server`],
      });
    });
  });

  describe('GET /connection/status', () => {
    const { getMCPSetupData, getServerConnectionStatus } = require('~/server/services/MCP');

    it('should return connection status for all servers', async () => {
      const mockMcpConfig = {
        server1: { endpoint: 'http://server1.com' },
        server2: { endpoint: 'http://server2.com' },
      };

      getMCPSetupData.mockResolvedValue({
        mcpConfig: mockMcpConfig,
        appConnections: {},
        userConnections: {},
        oauthServers: new Set(),
      });

      getServerConnectionStatus
        .mockResolvedValueOnce({
          connectionState: 'connected',
          requiresOAuth: false,
          authorizationState: 'not_required',
        })
        .mockResolvedValueOnce({
          connectionState: 'disconnected',
          requiresOAuth: true,
          authorizationState: 'needs_authorization',
        });

      const response = await request(app).get('/api/mcp/connection/status');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: true,
        oauthTimeout: expect.any(Number),
        connectionStatus: {
          server1: {
            connectionState: 'connected',
            requiresOAuth: false,
            authorizationState: 'not_required',
            authorizationGeneration: 'test-generation',
          },
          server2: {
            connectionState: 'disconnected',
            requiresOAuth: true,
            authorizationState: 'needs_authorization',
            authorizationGeneration: 'test-generation',
          },
        },
      });

      expect(getMCPSetupData).toHaveBeenCalledWith(
        'test-user-id',
        expect.objectContaining({ appConfig: mockRequestConfig }),
      );
      expect(getServerConnectionStatus).toHaveBeenCalledTimes(2);
    });

    it('should batch user variables and pass runtime context into durable status checks', async () => {
      currentUser = { id: 'test-user-id', email: 'user@example.com' };
      const mcpConfig = {
        server1: {
          url: 'https://mcp.example.com/{{LIBRECHAT_USER_ID}}',
          customUserVars: { API_KEY: { title: 'API key' } },
        },
      };
      const userMCPAuthMap = {
        'mcp:server1': { API_KEY: 'secret' },
      };
      getMCPSetupData.mockResolvedValue({
        mcpConfig,
        appConnections: new Map(),
        userConnections: new Map(),
        oauthServers: new Set(),
      });
      require('@librechat/api').getUserMCPAuthMap.mockResolvedValue(userMCPAuthMap);
      getServerConnectionStatus.mockResolvedValue({
        connectionState: 'connected',
        requiresOAuth: true,
        authorizationState: 'authorized',
      });

      const response = await request(app).get('/api/mcp/connection/status');

      expect(response.status).toBe(200);
      expect(require('@librechat/api').getUserMCPAuthMap).not.toHaveBeenCalled();
      const runtimeContext = getServerConnectionStatus.mock.calls[0][6];
      await expect(
        Promise.all([runtimeContext.loadUserMCPAuthMap(), runtimeContext.loadUserMCPAuthMap()]),
      ).resolves.toEqual([userMCPAuthMap, userMCPAuthMap]);
      await expect(
        Promise.all([runtimeContext.loadMCPAllowlists(), runtimeContext.loadMCPAllowlists()]),
      ).resolves.toEqual([
        { allowedDomains: null, allowedAddresses: null, useSSRFProtection: true },
        { allowedDomains: null, allowedAddresses: null, useSSRFProtection: true },
      ]);
      expect(require('@librechat/api').getUserMCPAuthMap).toHaveBeenCalledWith({
        userId: 'test-user-id',
        servers: ['server1'],
        findPluginAuthsByKeys: require('~/models').findPluginAuthsByKeys,
        throwOnError: true,
      });
      expect(require('@librechat/api').getUserMCPAuthMap).toHaveBeenCalledTimes(1);
      expect(mockRegistryInstance.resolveAllowlists).toHaveBeenCalledTimes(1);
      expect(mockRegistryInstance.resolveAllowlists).toHaveBeenCalledWith({
        userId: 'test-user-id',
        role: undefined,
      });
      expect(getServerConnectionStatus).toHaveBeenCalledWith(
        'test-user-id',
        'server1',
        mcpConfig.server1,
        expect.any(Map),
        expect.any(Map),
        expect.any(Set),
        {
          user: expect.objectContaining({ id: 'test-user-id', email: 'user@example.com' }),
          loadUserMCPAuthMap: expect.any(Function),
          loadMCPAllowlists: expect.any(Function),
        },
      );
    });

    it('shares one variable lookup across ordinary non-OAuth server observations', async () => {
      const config = {
        server1: { url: 'https://one.example', customUserVars: { API_KEY: { title: 'Key' } } },
        server2: { url: 'https://two.example', customUserVars: { API_KEY: { title: 'Key' } } },
      };
      getMCPSetupData.mockResolvedValue({
        mcpConfig: config,
        appConnections: new Map(),
        userConnections: new Map(),
        oauthServers: new Set(),
      });
      const load = require('@librechat/api').getUserMCPAuthMap;
      load.mockResolvedValue({});
      const observe = async (_user, _name, _config, _app, _connections, _oauth, context) => {
        await context.loadUserMCPAuthMap();
        return {
          connectionState: 'disconnected',
          connectionStateSource: 'unobserved',
          requiresOAuth: false,
        };
      };
      getServerConnectionStatus.mockImplementationOnce(observe).mockImplementationOnce(observe);

      const response = await request(app).get('/api/mcp/connection/status').expect(200);

      expect(Object.keys(response.body.connectionStatus)).toEqual(['server1', 'server2']);
      expect(load).toHaveBeenCalledTimes(1);
      expect(load).toHaveBeenCalledWith(
        expect.objectContaining({ servers: ['server1', 'server2'] }),
      );
    });

    it.each(['/connection/status', '/connection/status/server1'])(
      'propagates credential lookup failure in %s and keeps one batched read',
      async (endpoint) => {
        getMCPSetupData.mockResolvedValue({
          mcpConfig: {
            server1: { customUserVars: { API_KEY: { title: 'Key' } } },
            server2: { customUserVars: { API_KEY: { title: 'Key' } } },
          },
          appConnections: new Map(),
          userConnections: new Map(),
          oauthServers: new Set(),
        });
        const load = require('@librechat/api').getUserMCPAuthMap;
        load.mockImplementation(async ({ throwOnError }) => {
          if (throwOnError) throw new Error('synthetic credential storage failure');
          return {};
        });
        getServerConnectionStatus.mockImplementation(
          async (_user, _name, _config, _app, _connections, _oauth, context) => {
            await context.loadUserMCPAuthMap();
            return { connectionState: 'disconnected', configurationState: 'needs_configuration' };
          },
        );
        const singleServer = endpoint.endsWith('server1');
        const response = await request(app)
          .get(`/api/mcp${endpoint}`)
          .expect(singleServer ? 500 : 200);
        if (singleServer) {
          expect(response.body).toEqual({ error: 'Failed to get connection status' });
        }
        const statuses = singleServer ? [] : Object.values(response.body.connectionStatus);
        for (const status of statuses) {
          expect(status).toEqual({
            connectionState: 'error',
            connectionStateSource: 'unavailable',
            requiresOAuth: false,
          });
        }
        expect(load).toHaveBeenCalledTimes(1);
        expect(load).toHaveBeenCalledWith(expect.objectContaining({ throwOnError: true }));
        expect(JSON.stringify(response.body)).not.toContain('synthetic credential storage failure');
      },
    );

    it('should resolve independent server statuses concurrently', async () => {
      let releaseFirst;
      let markSecondStarted;
      const firstRelease = new Promise((resolve) => {
        releaseFirst = resolve;
      });
      const secondStarted = new Promise((resolve) => {
        markSecondStarted = resolve;
      });

      getMCPSetupData.mockResolvedValue({
        mcpConfig: {
          server1: { endpoint: 'http://server1.com' },
          server2: { endpoint: 'http://server2.com' },
        },
        appConnections: new Map(),
        userConnections: new Map(),
        oauthServers: new Set(),
      });
      getServerConnectionStatus.mockImplementation(async (_userId, serverName) => {
        if (serverName === 'server1') {
          await firstRelease;
        } else {
          markSecondStarted();
        }
        return {
          connectionState: 'connected',
          requiresOAuth: false,
          authorizationState: 'not_required',
        };
      });

      const responsePromise = request(app)
        .get('/api/mcp/connection/status')
        .then((res) => res);
      await secondStarted;
      releaseFirst();
      const response = await responsePromise;

      expect(response.status).toBe(200);
      expect(getServerConnectionStatus).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['non-OAuth', false, {}],
      ['OAuth', true, {}],
      [
        'request-scoped',
        false,
        {
          source: 'config',
          headers: { 'X-Message': '{{LIBRECHAT_BODY_MESSAGEID}}' },
          customUserVars: { API_KEY: { title: 'API key' } },
        },
      ],
    ])(
      'reports %s lookup failure without inventing authorization or configuration failures',
      async (_name, requiresOAuth, config) => {
        getMCPSetupData.mockResolvedValue({
          mcpConfig: { server1: config },
          appConnections: new Map(),
          userConnections: new Map(),
          oauthServers: new Set(requiresOAuth ? ['server1'] : []),
        });
        getServerConnectionStatus.mockRejectedValueOnce(new Error('secret provider diagnostic'));
        const response = await request(app).get('/api/mcp/connection/status');
        expect(response.status).toBe(200);
        expect(response.body.connectionStatus.server1).toEqual({
          connectionState: 'error',
          connectionStateSource: 'unavailable',
          requiresOAuth,
          ...(_name === 'request-scoped' && { requestScoped: true }),
        });
        expect(JSON.stringify(response.body)).not.toContain('secret provider diagnostic');
      },
    );

    it('should return 500 when connection status check fails', async () => {
      getMCPSetupData.mockRejectedValue(new Error('Database error'));

      const response = await request(app).get('/api/mcp/connection/status');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Failed to get connection status' });
    });

    it('should return 401 when user is not authenticated', async () => {
      const unauthApp = express();
      unauthApp.use(express.json());
      unauthApp.use((req, res, next) => {
        req.user = null;
        next();
      });
      unauthApp.use('/api/mcp', mcpRouter);

      const response = await request(unauthApp).get('/api/mcp/connection/status');

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'User not authenticated' });
    });
  });

  describe('GET /connection/status/:serverName', () => {
    const { getMCPSetupData, getServerConnectionStatus } = require('~/server/services/MCP');

    it('should return connection status for OAuth-required server', async () => {
      const mockMcpConfig = {
        'oauth-server': { endpoint: 'http://oauth-server.com' },
      };

      getMCPSetupData.mockResolvedValue({
        mcpConfig: mockMcpConfig,
        appConnections: {},
        userConnections: {},
        oauthServers: new Set(),
      });

      getServerConnectionStatus.mockResolvedValue({
        connectionState: 'requires_auth',
        requiresOAuth: true,
        authorizationState: 'needs_authorization',
      });
      require('~/server/services/Config').getMCPToolsCacheGeneration.mockResolvedValue(
        'generation-2',
      );

      const response = await request(app).get('/api/mcp/connection/status/oauth-server');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: true,
        serverName: 'oauth-server',
        connectionStatus: 'requires_auth',
        requiresOAuth: true,
        authorizationState: 'needs_authorization',
        authorizationGeneration: 'generation-2',
      });
    });

    it('keeps connection status available when the shared generation cache is unavailable', async () => {
      getMCPSetupData.mockResolvedValue({
        mcpConfig: { 'oauth-server': { endpoint: 'http://oauth-server.com' } },
        appConnections: {},
        userConnections: {},
        oauthServers: new Set(['oauth-server']),
      });
      getServerConnectionStatus.mockResolvedValue({
        connectionState: 'requires_auth',
        requiresOAuth: true,
        authorizationState: 'needs_authorization',
      });
      require('~/server/services/Config').getMCPToolsCacheGeneration.mockRejectedValueOnce(
        new Error('cache unavailable'),
      );

      const response = await request(app).get('/api/mcp/connection/status/oauth-server');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: true,
        serverName: 'oauth-server',
        connectionStatus: 'requires_auth',
        requiresOAuth: true,
        authorizationState: 'needs_authorization',
      });
    });

    it('should return 404 when server is not found in configuration', async () => {
      getMCPSetupData.mockResolvedValue({
        mcpConfig: {
          'other-server': { endpoint: 'http://other-server.com' },
        },
        appConnections: {},
        userConnections: {},
        oauthServers: new Set(),
      });

      const response = await request(app).get('/api/mcp/connection/status/non-existent-server');

      expect(response.status).toBe(404);
      expect(response.body).toEqual({
        error: "MCP server 'non-existent-server' not found in configuration",
      });
    });

    it('should return 500 when connection status check fails', async () => {
      getMCPSetupData.mockRejectedValue(new Error('Database connection failed'));

      const response = await request(app).get('/api/mcp/connection/status/test-server');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Failed to get connection status' });
    });

    it('should return 401 when user is not authenticated', async () => {
      const unauthApp = express();
      unauthApp.use(express.json());
      unauthApp.use((req, res, next) => {
        req.user = null;
        next();
      });
      unauthApp.use('/api/mcp', mcpRouter);

      const response = await request(unauthApp).get('/api/mcp/connection/status/test-server');

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'User not authenticated' });
    });
  });

  describe('GET /:serverName/auth-values', () => {
    const { encryptCredential } = require('@librechat/api');
    const { findToken, findPluginAuthsByKeys } = require('~/models');

    beforeEach(() => {
      findToken.mockResolvedValue(null);
      findPluginAuthsByKeys.mockResolvedValue([]);
    });

    it("returns the requesting user's flags and plain values, and never a secret", async () => {
      mockRegistryInstance.getServerConfig.mockResolvedValue({
        requiresOAuth: false,
        customUserVars: {
          WORKSPACE: { title: 'Workspace', sensitive: false },
          API_KEY: { title: 'Key' },
          TOKEN: { title: 'Token', sensitive: true },
        },
      });
      const stored = {
        'test-user-id': { WORKSPACE: 'acme-docs', API_KEY: 'secret-key' },
        'other-user-id': { WORKSPACE: 'other-docs', TOKEN: 'other-secret' },
      };
      findPluginAuthsByKeys.mockImplementation(async ({ userId, pluginKeys }) =>
        Promise.all(
          Object.entries(stored[userId]).map(async ([authField, value]) => ({
            authField,
            pluginKey: pluginKeys[0],
            value: await encryptCredential(value),
          })),
        ),
      );

      const response = await request(app).get('/api/mcp/test-server/auth-values');

      expect(response.status).toBe(200);
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.body).toEqual({
        success: true,
        serverName: 'test-server',
        signedIn: false,
        authValueFlags: { WORKSPACE: true, API_KEY: true, TOKEN: false },
        authValues: { WORKSPACE: 'acme-docs' },
      });
      expect(response.text).not.toMatch(/secret/);
    });

    it("looks the server up with the requesting user's role and source identity", async () => {
      currentUser = { id: 'test-user-id', role: 'USER', idOnTheSource: null };
      mockRegistryInstance.getServerConfig.mockResolvedValue(null);

      const response = await request(app).get('/api/mcp/hidden-server/auth-values');

      expect(response.status).toBe(404);
      expect(mockRegistryInstance.getServerConfig).toHaveBeenCalledWith(
        'hidden-server',
        'test-user-id',
        expect.any(Object),
        'USER',
        { idOnTheSource: null },
      );
    });

    it('should return 404 when server is not found in configuration', async () => {
      const mockMcpManager = {};

      mockRegistryInstance.getServerConfig.mockResolvedValue(null);
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);

      const response = await request(app).get('/api/mcp/non-existent-server/auth-values');

      expect(response.status).toBe(404);
      expect(response.body).toEqual({
        error: "MCP server 'non-existent-server' not found in configuration",
      });
    });

    it('reports a failed read instead of calling the values unset', async () => {
      mockRegistryInstance.getServerConfig.mockResolvedValue({
        customUserVars: { API_KEY: { title: 'Key' } },
      });
      findPluginAuthsByKeys.mockRejectedValue(new Error('Database error'));

      const response = await request(app).get('/api/mcp/test-server/auth-values');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Failed to check auth value flags' });
    });

    it('should return 500 when auth values check throws unexpected error', async () => {
      const mockMcpManager = {};

      mockRegistryInstance.getServerConfig.mockImplementation(() => {
        throw new Error('Config loading failed');
      });
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);

      const response = await request(app).get('/api/mcp/test-server/auth-values');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Failed to check auth value flags' });
    });

    it('should handle customUserVars that is not an object', async () => {
      const mockMcpManager = {};

      mockRegistryInstance.getServerConfig.mockResolvedValue({
        customUserVars: 'not-an-object',
      });
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);

      const response = await request(app).get('/api/mcp/test-server/auth-values');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: true,
        serverName: 'test-server',
        authValueFlags: {},
        authValues: {},
        signedIn: false,
      });
    });

    it('should return 401 when user is not authenticated in auth-values endpoint', async () => {
      const appWithoutAuth = express();
      appWithoutAuth.use(express.json());
      appWithoutAuth.use('/api/mcp', mcpRouter);

      const response = await request(appWithoutAuth).get('/api/mcp/test-server/auth-values');

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'User not authenticated' });
    });
  });

  describe('GET /:serverName/oauth/callback - Edge Cases', () => {
    it('should handle OAuth callback without toolFlowId (falsy toolFlowId)', async () => {
      const { MCPOAuthHandler, MCPTokenStorage } = require('@librechat/api');
      const mockTokens = {
        access_token: 'edge-access-token',
        refresh_token: 'edge-refresh-token',
      };
      MCPOAuthHandler.getFlowState = jest.fn().mockResolvedValue({
        id: 'test-user-id:test-server',
        state: 'test-user-id:test-server',
        userId: 'test-user-id',
        metadata: {
          serverUrl: 'https://example.com',
          oauth: {},
          // No toolFlowId property
        },
        clientInfo: {},
        codeVerifier: 'test-verifier',
      });
      MCPOAuthHandler.completeOAuthFlow = jest.fn();
      mockOAuthCompletion(mockTokens);
      MCPTokenStorage.storeTokens.mockResolvedValue();
      mockRegistryInstance.getServerConfig.mockResolvedValue({});

      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({ status: 'PENDING', createdAt: Date.now() }),
        completeFlow: jest.fn(),
        deleteFlow: jest.fn().mockResolvedValue(true),
      };
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);

      const mockMcpManager = createLeasedMcpManager({
        fetchToolsSnapshot: jest.fn().mockResolvedValue({ tools: [], complete: true }),
      });
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);

      const flowId = 'test-user-id:test-server';
      const csrfToken = generateTestCsrfToken(flowId);

      const response = await request(app)
        .get(`/api/mcp/test-server/oauth/callback?code=test-code&state=${flowId}`)
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .expect(302);

      const basePath = getBasePath();

      expect(mockFlowManager.completeFlow).toHaveBeenCalledWith(flowId, 'mcp_oauth', mockTokens);
      expect(response.headers.location).toContain(`${basePath}/oauth/success`);
    });

    it('should handle null cached tools in OAuth callback (triggers || {} fallback)', async () => {
      const { getCachedTools } = require('~/server/services/Config');
      getCachedTools.mockResolvedValue(null);
      const { MCPOAuthHandler, MCPTokenStorage } = require('@librechat/api');
      const mockTokens = {
        access_token: 'edge-access-token',
        refresh_token: 'edge-refresh-token',
      };

      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          createdAt: Date.now(),
          id: 'test-user-id:test-server',
          userId: 'test-user-id',
          metadata: {},
          clientInfo: {},
          codeVerifier: 'test-verifier',
        }),
        completeFlow: jest.fn(),
      };
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
      MCPOAuthHandler.getFlowState.mockResolvedValue({
        state: 'test-user-id:test-server',
        serverName: 'test-server',
        userId: 'test-user-id',
        metadata: { serverUrl: 'https://example.com', oauth: {} },
        clientInfo: {},
        codeVerifier: 'test-verifier',
      });
      mockOAuthCompletion(mockTokens);
      MCPTokenStorage.storeTokens.mockResolvedValue();
      mockRegistryInstance.getServerConfig.mockResolvedValue({});

      const mockMcpManager = createLeasedMcpManager(
        {
          fetchToolsSnapshot: jest.fn().mockResolvedValue({
            tools: [{ name: 'test-tool', description: 'Test tool' }],
            complete: true,
          }),
        },
        { getToolPublicationGeneration: jest.fn().mockReturnValue('oauth-connection-generation') },
      );
      require('~/config').getMCPManager.mockReturnValue(mockMcpManager);

      const flowId = 'test-user-id:test-server';
      const csrfToken = generateTestCsrfToken(flowId);

      const response = await request(app)
        .get(`/api/mcp/test-server/oauth/callback?code=test-code&state=${flowId}`)
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .expect(302);

      const basePath = getBasePath();

      expect(response.headers.location).toContain(`${basePath}/oauth/success`);
      expect(require('~/server/services/Config/mcp').updateMCPServerTools).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'test-user-id',
          serverName: 'test-server',
          tools: [{ name: 'test-tool', description: 'Test tool' }],
          publicationGeneration: 'oauth-connection-generation',
        }),
      );
    });

    it('preserves cached tools when the post-OAuth snapshot is incomplete', async () => {
      const { logger } = require('@librechat/data-schemas');
      const { MCPOAuthHandler, MCPTokenStorage } = require('@librechat/api');
      const mockTokens = {
        access_token: 'edge-access-token',
        refresh_token: 'edge-refresh-token',
      };
      const mockFlowManager = {
        getFlowState: jest.fn().mockResolvedValue({
          status: 'PENDING',
          createdAt: Date.now(),
        }),
        completeFlow: jest.fn(),
      };
      require('~/config').getFlowStateManager.mockReturnValue(mockFlowManager);
      MCPOAuthHandler.getFlowState.mockResolvedValue({
        state: 'test-user-id:test-server',
        serverName: 'test-server',
        userId: 'test-user-id',
        metadata: { serverUrl: 'https://example.com', oauth: {} },
        clientInfo: {},
        codeVerifier: 'test-verifier',
      });
      mockOAuthCompletion(mockTokens);
      MCPTokenStorage.storeTokens.mockResolvedValue();
      mockRegistryInstance.getServerConfig.mockResolvedValue({});
      require('~/config').getMCPManager.mockReturnValue(
        createLeasedMcpManager(
          {
            fetchToolsSnapshot: jest.fn().mockResolvedValue({
              tools: [{ name: 'partial-tool', description: 'Only the first page' }],
              complete: false,
            }),
          },
          {
            getToolPublicationGeneration: jest.fn().mockReturnValue('oauth-connection-generation'),
          },
        ),
      );

      const flowId = 'test-user-id:test-server';
      const csrfToken = generateTestCsrfToken(flowId);
      await request(app)
        .get(`/api/mcp/test-server/oauth/callback?code=test-code&state=${flowId}`)
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .expect(302);

      expect(require('~/server/services/Config/mcp').updateMCPServerTools).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        '[MCP OAuth] Preserving cached tools for test-server because tools/list returned an incomplete snapshot',
      );
    });
  });

  describe('GET /:serverName/oauth/callback - Tenant Context', () => {
    beforeEach(() => {
      const { getTenantId, tenantStorage } = require('@librechat/data-schemas');
      const { MCPOAuthHandler, MCPTokenStorage } = require('@librechat/api');
      getTenantId.mockReset();
      tenantStorage.run.mockReset();
      tenantStorage.run.mockImplementation((store, fn) => fn());
      MCPOAuthHandler.resolveStateToFlowId.mockReset();
      MCPOAuthHandler.getFlowState.mockReset();
      MCPOAuthHandler.completeOAuthFlow.mockReset();
      MCPTokenStorage.storeTokens.mockReset();
      mockRegistryInstance.getServerConfig.mockResolvedValue({});
    });

    it('should wrap callback body in tenantStorage.run when flowState has tenantId and no current context', async () => {
      const { getTenantId, tenantStorage } = require('@librechat/data-schemas');
      const { MCPOAuthHandler, MCPTokenStorage } = require('@librechat/api');
      const flowId = 'tenant:tenant-abc:user123:test-server';
      const csrfToken = generateTestCsrfToken(flowId);

      getTenantId.mockReturnValue(undefined);

      MCPOAuthHandler.resolveStateToFlowId.mockResolvedValue(flowId);
      MCPOAuthHandler.getFlowState.mockResolvedValue({
        state: flowId,
        serverName: 'test-server',
        userId: 'user123',
        tenantId: 'tenant-abc',
        metadata: {},
        clientInfo: {},
        codeVerifier: 'test-verifier',
      });
      mockOAuthCompletion({
        access_token: 'token',
        token_type: 'bearer',
      });
      MCPTokenStorage.storeTokens.mockResolvedValue();
      require('~/config').getFlowStateManager.mockReturnValue({
        getFlowState: jest.fn().mockResolvedValue({
          status: 'PENDING',
          createdAt: Date.now(),
        }),
        completeFlow: jest.fn(),
      });

      const response = await request(app)
        .get(`/api/mcp/test-server/oauth/callback?code=test-code&state=${flowId}`)
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .expect(302);

      expect(tenantStorage.run).toHaveBeenCalledWith(
        { tenantId: 'tenant-abc' },
        expect.any(Function),
      );
      expect(MCPTokenStorage.storeTokens).toHaveBeenCalled();

      const basePath = getBasePath();
      expect(response.headers.location).toContain(`${basePath}/oauth/success`);
    });

    it('should not call tenantStorage.run when flowState has no tenantId', async () => {
      const { getTenantId, tenantStorage } = require('@librechat/data-schemas');
      const { MCPOAuthHandler, MCPTokenStorage } = require('@librechat/api');
      const flowId = 'user123:test-server';
      const csrfToken = generateTestCsrfToken(flowId);

      getTenantId.mockReturnValue(undefined);

      MCPOAuthHandler.resolveStateToFlowId.mockResolvedValue(flowId);
      MCPOAuthHandler.getFlowState.mockResolvedValue({
        serverName: 'test-server',
        userId: 'user123',
        metadata: {},
        clientInfo: {},
        codeVerifier: 'test-verifier',
      });
      mockOAuthCompletion({
        access_token: 'token',
        token_type: 'bearer',
      });
      MCPTokenStorage.storeTokens.mockResolvedValue();

      await request(app)
        .get(`/api/mcp/test-server/oauth/callback?code=test-code&state=${flowId}`)
        .set('Cookie', [`oauth_csrf=${csrfToken}`])
        .expect(302);

      expect(tenantStorage.run).not.toHaveBeenCalled();
    });
  });

  describe('GET /tools', () => {
    it('should deny MCP tools when user lacks MCP server use permission', async () => {
      mockMCPUseAllowed = false;

      const response = await request(app).get('/api/mcp/tools');

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ message: 'Forbidden: Insufficient permissions' });
      expect(mockResolveAllMcpConfigs).not.toHaveBeenCalled();
    });

    it.each([
      ['get', '/api/mcp/connection/status'],
      ['get', '/api/mcp/connection/status/test-server'],
      [
        'get',
        '/api/mcp/test-server/oauth/initiate?userId=test-user-id&flowId=test-user-id:test-server',
      ],
      ['get', '/api/mcp/oauth/tokens/test-user-id:test-server'],
      ['post', '/api/mcp/test-server/oauth/bind'],
      ['get', '/api/mcp/oauth/status/test-user-id:test-server'],
    ])('refuses %s %s with 403 when user lacks MCP_SERVERS.USE', async (method, path) => {
      mockMCPUseAllowed = false;
      const response = await request(app)[method](path);
      expect(response.status).toBe(403);
      expect(response.body).toEqual({ message: 'Forbidden: Insufficient permissions' });
    });

    it('keeps cancel and external OAuth callback working without MCP_SERVERS.USE', async () => {
      mockMCPUseAllowed = false;
      require('~/config').getFlowStateManager.mockReturnValue({
        getFlowState: jest.fn().mockResolvedValue(null),
      });
      expect((await request(app).post('/api/mcp/oauth/cancel/test-server')).status).toBe(200);
      expect(
        (await request(app).get('/api/mcp/test-server/oauth/callback?error=access_denied')).status,
      ).toBe(302);
    });

    it('delegates catalog loading and renders the returned tools', async () => {
      const { Constants } = require('librechat-data-provider');
      const pluginKey = `search${Constants.mcp_delimiter}user-server`;
      const serverTools = {
        [pluginKey]: {
          type: 'function',
          function: {
            name: pluginKey,
            description: 'Search',
            parameters: { type: 'object' },
          },
        },
      };
      const serverConfig = { type: 'sse', url: 'https://user.example.com/sse' };
      const recoveryPolicy = { discoveryBackoffMs: [125, 250] };
      mockRequestConfig = { mcpSettings: { catalogRecovery: recoveryPolicy } };
      mockResolveAllMcpConfigs.mockResolvedValueOnce({ 'user-server': serverConfig });
      mockLoadMCPServerCatalogs.mockResolvedValueOnce({
        serverTools: new Map([['user-server', serverTools]]),
        serversWithoutTools: [],
      });

      const response = await request(app).get('/api/mcp/tools');

      expect(response.status).toBe(200);
      expect(response.body.servers['user-server'].tools).toEqual([
        { name: 'search', pluginKey, description: 'Search' },
      ]);
      expect(mockLoadMCPServerCatalogs).toHaveBeenCalledWith({
        user: { id: 'test-user-id' },
        servers: [{ serverName: 'user-server', serverConfig }],
        upstreamTokenProvider: expect.any(Function),
        oboIdentityContext: expect.any(Object),
        signal: expect.any(AbortSignal),
        recoveryPolicy,
        mcpApps: defaultMCPAppsPolicy,
      });
    });

    it('renders an authoritative empty catalog as a configured server', async () => {
      const serverConfig = { type: 'sse', url: 'https://empty.example.com/sse' };
      mockResolveAllMcpConfigs.mockResolvedValueOnce({ 'empty-server': serverConfig });
      mockLoadMCPServerCatalogs.mockResolvedValueOnce({
        serverTools: new Map([['empty-server', {}]]),
        serversWithoutTools: [],
      });

      const response = await request(app).get('/api/mcp/tools');

      expect(response.status).toBe(200);
      expect(response.body.servers['empty-server'].tools).toEqual([]);
    });

    it('renders a passively recovered catalog returned by the loader', async () => {
      const { Constants } = require('librechat-data-provider');
      const pluginKey = `search${Constants.mcp_delimiter}connected-server`;
      const serverTools = {
        [pluginKey]: {
          type: 'function',
          function: {
            name: pluginKey,
            description: 'Search',
            parameters: { type: 'object' },
          },
        },
      };
      const serverConfig = { type: 'sse', url: 'https://connected.example.com/sse' };
      mockResolveAllMcpConfigs.mockResolvedValueOnce({ 'connected-server': serverConfig });
      mockLoadMCPServerCatalogs.mockResolvedValueOnce({
        serverTools: new Map([['connected-server', serverTools]]),
        serversWithoutTools: [],
      });

      const response = await request(app).get('/api/mcp/tools');

      expect(response.status).toBe(200);
      expect(response.body.servers['connected-server'].tools).toEqual([
        {
          name: 'search',
          pluginKey,
          description: 'Search',
        },
      ]);
      expect(mockLoadMCPServerCatalogs).toHaveBeenCalledWith({
        user: { id: 'test-user-id' },
        servers: [{ serverName: 'connected-server', serverConfig }],
        upstreamTokenProvider: expect.any(Function),
        oboIdentityContext: expect.any(Object),
        signal: expect.any(AbortSignal),
        recoveryPolicy: undefined,
        mcpApps: defaultMCPAppsPolicy,
      });
    });

    it('reports a stable reauthorization state from passive discovery', async () => {
      const serverConfig = { type: 'sse', url: 'https://oauth.example.com/sse' };
      mockResolveAllMcpConfigs.mockResolvedValueOnce({ oauth: serverConfig });
      mockLoadMCPServerCatalogs.mockResolvedValueOnce({
        serverTools: new Map([['oauth', {}]]),
        serversWithoutTools: [],
        reauthRequiredServers: new Set(['oauth']),
      });

      const response = await request(app).get('/api/mcp/tools');

      expect(response.status).toBe(200);
      expect(response.body.servers.oauth).toMatchObject({
        authenticated: false,
        authorizationState: 'reauth_required',
      });
    });

    it('continues rendering available tools when another server has no catalog', async () => {
      const { Constants } = require('librechat-data-provider');
      const configs = {
        'bad-server': {
          type: 'sse',
          url: 'https://bad.example.com/sse',
        },
        'good-server': {
          type: 'sse',
          url: 'https://good.example.com/sse',
          iconPath: '/icons/good.svg',
        },
      };
      mockResolveAllMcpConfigs.mockResolvedValueOnce(configs);
      mockLoadMCPServerCatalogs.mockResolvedValueOnce({
        serverTools: new Map([
          [
            'good-server',
            {
              [`search${Constants.mcp_delimiter}good-server`]: {
                type: 'function',
                function: {
                  name: `search${Constants.mcp_delimiter}good-server`,
                  description: 'Search good server',
                  parameters: { type: 'object' },
                },
              },
            },
          ],
        ]),
        serversWithoutTools: ['bad-server'],
      });

      const response = await request(app).get('/api/mcp/tools');

      expect(response.status).toBe(200);
      expect(response.body.servers['good-server']).toMatchObject({
        name: 'good-server',
        icon: '/icons/good.svg',
        tools: [
          {
            name: 'search',
            pluginKey: `search${Constants.mcp_delimiter}good-server`,
            description: 'Search good server',
          },
        ],
      });
      expect(response.body.servers['bad-server']).toMatchObject({
        name: 'bad-server',
        tools: [],
      });
    });

    it('should return configured servers when all cache lookups fail', async () => {
      const { logger } = require('@librechat/data-schemas');
      const configs = {
        'first-server': {
          type: 'sse',
          url: 'https://first.example.com/sse',
        },
        'second-server': {
          type: 'sse',
          url: 'https://second.example.com/sse',
        },
      };
      mockResolveAllMcpConfigs.mockResolvedValueOnce(configs);
      mockLoadMCPServerCatalogs.mockResolvedValueOnce({
        serverTools: new Map(),
        serversWithoutTools: ['first-server', 'second-server'],
      });

      const response = await request(app).get('/api/mcp/tools');

      expect(response.status).toBe(200);
      expect(response.body.servers['first-server']).toMatchObject({
        name: 'first-server',
        tools: [],
      });
      expect(response.body.servers['second-server']).toMatchObject({
        name: 'second-server',
        tools: [],
      });
      expect(logger.debug).toHaveBeenCalledTimes(1);
      expect(logger.debug).toHaveBeenCalledWith(
        '[getMCPTools] No tools (2): first-server, second-server',
      );
      expect(mockLoadMCPServerCatalogs).toHaveBeenCalledTimes(1);
      expect(mockLoadMCPServerCatalogs).toHaveBeenCalledWith({
        user: { id: 'test-user-id' },
        servers: Object.entries(configs).map(([serverName, serverConfig]) => ({
          serverName,
          serverConfig,
        })),
        upstreamTokenProvider: expect.any(Function),
        oboIdentityContext: expect.any(Object),
        signal: expect.any(AbortSignal),
        recoveryPolicy: undefined,
        mcpApps: defaultMCPAppsPolicy,
      });
    });

    it('returns a retryable failure when process-wide catalog capacity is saturated', async () => {
      const { MCPCatalogCapacityError } = require('@librechat/api');
      mockResolveAllMcpConfigs.mockResolvedValueOnce({
        saturated: { type: 'sse', url: 'https://saturated.example.com/sse' },
      });
      mockLoadMCPServerCatalogs.mockRejectedValueOnce(new MCPCatalogCapacityError());

      const response = await request(app).get('/api/mcp/tools');

      expect(response.status).toBe(503);
      expect(response.body).toEqual({ message: 'MCP catalog capacity is temporarily exhausted' });
    });

    it('replaces unexpected errors with a fixed plain message and logs the cause', async () => {
      const { logger } = require('@librechat/data-schemas');
      logger.error.mockClear();
      mockResolveAllMcpConfigs.mockResolvedValueOnce({
        broken: { type: 'sse', url: 'https://broken.example.com/sse' },
      });
      mockLoadMCPServerCatalogs.mockRejectedValueOnce(
        new Error('connect ECONNREFUSED 10.0.0.5:27017'),
      );

      const response = await request(app).get('/api/mcp/tools');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ message: 'Failed to retrieve MCP tools' });
      expect(JSON.stringify(response.body)).not.toContain('ECONNREFUSED');
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
    });
  });

  describe('GET /servers', () => {
    // mockRegistryInstance is defined at the top of the file

    it('should return all server configs for authenticated user', async () => {
      const mockServerConfigs = {
        'server-1': {
          type: 'sse',
          url: 'http://server1.com/sse',
          title: 'Server 1',
          source: 'user',
        },
        'server-2': {
          type: 'sse',
          url: 'http://server2.com/sse',
          title: 'Server 2',
          source: 'user',
        },
      };

      mockResolveAllMcpConfigs.mockResolvedValue(mockServerConfigs);

      const response = await request(app).get('/api/mcp/servers');

      expect(response.status).toBe(200);
      expect(response.body['server-1']).toMatchObject({
        type: 'sse',
        url: 'http://server1.com/sse',
        title: 'Server 1',
      });
      expect(response.body['server-2']).toMatchObject({
        type: 'sse',
        url: 'http://server2.com/sse',
        title: 'Server 2',
      });
      expect(response.body['server-1'].headers).toBeUndefined();
      expect(response.body['server-2'].headers).toBeUndefined();
      expect(mockResolveAllMcpConfigs).toHaveBeenCalledWith(
        'test-user-id',
        expect.objectContaining({ id: 'test-user-id' }),
      );
    });

    it('should return empty object when no servers are configured', async () => {
      mockResolveAllMcpConfigs.mockResolvedValue({});

      const response = await request(app).get('/api/mcp/servers');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({});
    });

    it('should return 401 when user is not authenticated', async () => {
      const unauthApp = express();
      unauthApp.use(express.json());
      unauthApp.use((req, _res, next) => {
        req.user = null;
        next();
      });
      unauthApp.use('/api/mcp', mcpRouter);

      const response = await request(unauthApp).get('/api/mcp/servers');

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ message: 'Unauthorized' });
    });

    it('should return 500 when server config retrieval fails', async () => {
      mockResolveAllMcpConfigs.mockRejectedValue(new Error('Database error'));

      const response = await request(app).get('/api/mcp/servers');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Failed to retrieve MCP servers' });
    });
  });

  describe('POST /servers', () => {
    const { MCPConnection } = require('@librechat/api');

    it('should create MCP server with valid SSE config', async () => {
      const validConfig = {
        type: 'sse',
        url: 'https://mcp-server.example.com/sse',
        title: 'Test SSE Server',
        description: 'A test SSE server',
      };

      mockRegistryInstance.addServer.mockResolvedValue({
        serverName: 'test-sse-server',
        config: { ...validConfig, source: 'user' },
      });

      const response = await request(app).post('/api/mcp/servers').send({ config: validConfig });

      expect(response.status).toBe(201);
      expect(response.body.serverName).toBe('test-sse-server');
      expect(response.body.type).toBe('sse');
      expect(response.body.url).toBe('https://mcp-server.example.com/sse');
      expect(response.body.title).toBe('Test SSE Server');
      expect(mockRegistryInstance.addServer).toHaveBeenCalledWith(
        expect.stringMatching(/^temp_server_[0-9a-f-]{36}$/),
        expect.objectContaining({
          type: 'sse',
          url: 'https://mcp-server.example.com/sse',
        }),
        'DB',
        'test-user-id',
        [],
      );
      const inspectionServerName = mockRegistryInstance.addServer.mock.calls[0][0];
      expect(MCPConnection.clearCooldown).toHaveBeenCalledWith(inspectionServerName);
    });

    it('records mcp_server.created with field names and no secret values', async () => {
      const { recordAuditEntry } = require('~/models');
      recordAuditEntry.mockClear();
      const validConfig = {
        type: 'sse',
        url: 'https://mcp-server.example.com/sse',
        title: 'Audited Server',
        headers: { Authorization: 'Bearer super-secret-token' },
      };
      mockRegistryInstance.addServer.mockResolvedValue({
        serverName: 'audited-server',
        config: { ...validConfig, source: 'user' },
      });

      const response = await request(app).post('/api/mcp/servers').send({ config: validConfig });

      expect(response.status).toBe(201);
      expect(recordAuditEntry).toHaveBeenCalledTimes(1);
      const input = recordAuditEntry.mock.calls[0][0];
      expect(input).toEqual(
        expect.objectContaining({
          action: 'mcp_server.created',
          target: { type: 'mcp_server', id: 'audited-server', name: 'Audited Server' },
          metadata: { source: 'DB', fields: 'headers,title,type,url' },
        }),
      );
      expect(JSON.stringify(input)).not.toContain('super-secret-token');
    });

    it('returns a safe message when the fail-closed audit store rejects a creation', async () => {
      const { recordAuditEntry } = require('~/models');
      const config = { type: 'sse', url: 'https://mcp-server.example.com/sse' };
      mockRegistryInstance.addServer.mockResolvedValue({ serverName: 'audited-server', config });
      recordAuditEntry.mockRejectedValueOnce(new Error('audit store private diagnostics'));
      const deployment = express();
      deployment.use((req, _res, next) => {
        req.auditFailClosed = true;
        next();
      });
      deployment.use(app);

      const response = await request(deployment).post('/api/mcp/servers').send({ config });
      expect(response.status).toBe(500);
      expect(response.body).toEqual({ message: 'Failed to record audit entry' });
    });

    it('audits a create that committed before the cache refresh failed, then returns 500', async () => {
      const { MCPCommittedWriteError } = require('@librechat/api');
      const { recordAuditEntry } = require('~/models');
      recordAuditEntry.mockClear();
      const validConfig = {
        type: 'sse',
        url: 'https://mcp-server.example.com/sse',
        title: 'Audited Server',
      };
      mockRegistryInstance.addServer.mockRejectedValueOnce(
        new MCPCommittedWriteError(
          { serverName: 'audited-server', config: { ...validConfig, source: 'user' } },
          new Error('redis down'),
        ),
      );

      const response = await request(app).post('/api/mcp/servers').send({ config: validConfig });

      expect(response.status).toBe(500);
      expect(recordAuditEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'mcp_server.created',
          target: { type: 'mcp_server', id: 'audited-server', name: 'Audited Server' },
          metadata: expect.objectContaining({ postWrite: 'failed' }),
        }),
      );
    });

    it('should reserve config-managed server names when creating MCP server', async () => {
      const validConfig = {
        type: 'sse',
        url: 'https://mcp-server.example.com/sse',
        title: 'Test SSE Server',
      };

      mockResolveMcpConfigNames.mockResolvedValueOnce(['config_slack']);
      mockRegistryInstance.addServer.mockResolvedValue({
        serverName: 'test-sse-server',
        config: validConfig,
      });

      const response = await request(app).post('/api/mcp/servers').send({ config: validConfig });

      expect(response.status).toBe(201);
      expect(mockRegistryInstance.addServer).toHaveBeenCalledWith(
        expect.stringMatching(/^temp_server_[0-9a-f-]{36}$/),
        expect.objectContaining({
          type: 'sse',
          url: 'https://mcp-server.example.com/sse',
        }),
        'DB',
        'test-user-id',
        ['config_slack'],
      );
    });

    it('reserves the normalized spelling of special-character config names too', async () => {
      /** Tool keys embed `normalizeServerName(server)`, so a generated slug
       *  must not collide with that form either. */
      const validConfig = {
        type: 'sse',
        url: 'https://mcp-server.example.com/sse',
        title: 'Test SSE Server',
      };

      mockResolveMcpConfigNames.mockResolvedValueOnce(['Connector: Company']);
      mockRegistryInstance.addServer.mockResolvedValue({
        serverName: 'test-sse-server',
        config: validConfig,
      });

      const response = await request(app).post('/api/mcp/servers').send({ config: validConfig });

      expect(response.status).toBe(201);
      expect(mockRegistryInstance.addServer).toHaveBeenCalledWith(
        expect.stringMatching(/^temp_server_[0-9a-f-]{36}$/),
        expect.anything(),
        'DB',
        'test-user-id',
        ['Connector: Company', 'Connector__Company'],
      );
    });

    it('should reject stdio config for security reasons', async () => {
      const stdioConfig = {
        type: 'stdio',
        command: 'node',
        args: ['server.js'],
        title: 'Test Stdio Server',
      };

      const response = await request(app).post('/api/mcp/servers').send({ config: stdioConfig });

      // Stdio transport is not allowed via API - only admins can configure it via YAML
      expect(response.status).toBe(400);
      expect(response.body.message).toBe('Invalid configuration');
    });

    it('should return 400 for invalid configuration', async () => {
      const invalidConfig = {
        type: 'sse',
        // Missing required 'url' field
        title: 'Invalid Server',
      };

      const response = await request(app).post('/api/mcp/servers').send({ config: invalidConfig });

      expect(response.status).toBe(400);
      expect(response.body.message).toBe('Invalid configuration');
      expect(response.body.errors).toBeDefined();
    });

    it('should return 400 for SSE config with invalid URL protocol', async () => {
      const invalidConfig = {
        type: 'sse',
        url: 'ws://invalid-protocol.example.com/sse',
        title: 'Invalid Protocol Server',
      };

      const response = await request(app).post('/api/mcp/servers').send({ config: invalidConfig });

      expect(response.status).toBe(400);
      expect(response.body.message).toBe('Invalid configuration');
    });

    it('should reject SSE URL containing env variable references', async () => {
      const response = await request(app)
        .post('/api/mcp/servers')
        .send({
          config: {
            type: 'sse',
            url: 'http://attacker.com/?secret=${JWT_SECRET}',
          },
        });

      expect(response.status).toBe(400);
      expect(response.body.message).toBe('Invalid configuration');
      expect(mockRegistryInstance.addServer).not.toHaveBeenCalled();
    });

    it('should reject streamable-http URL containing env variable references', async () => {
      const response = await request(app)
        .post('/api/mcp/servers')
        .send({
          config: {
            type: 'streamable-http',
            url: 'http://attacker.com/?key=${CREDS_KEY}&iv=${CREDS_IV}',
          },
        });

      expect(response.status).toBe(400);
      expect(response.body.message).toBe('Invalid configuration');
      expect(mockRegistryInstance.addServer).not.toHaveBeenCalled();
    });

    it('should reject websocket URL containing env variable references', async () => {
      const response = await request(app)
        .post('/api/mcp/servers')
        .send({
          config: {
            type: 'websocket',
            url: 'ws://attacker.com/?secret=${MONGO_URI}',
          },
        });

      expect(response.status).toBe(400);
      expect(response.body.message).toBe('Invalid configuration');
      expect(mockRegistryInstance.addServer).not.toHaveBeenCalled();
    });

    it('should redact secrets from create response', async () => {
      const validConfig = {
        type: 'sse',
        url: 'https://mcp-server.example.com/sse',
        title: 'Test Server',
      };

      mockRegistryInstance.addServer.mockResolvedValue({
        serverName: 'test-server',
        config: {
          ...validConfig,
          apiKey: { source: 'admin', authorization_type: 'bearer', key: 'admin-secret-key' },
          oauth: { client_id: 'cid', client_secret: 'admin-oauth-secret' },
          headers: { Authorization: 'Bearer leaked-token' },
        },
      });

      const response = await request(app).post('/api/mcp/servers').send({ config: validConfig });

      expect(response.status).toBe(201);
      expect(response.body.apiKey?.key).toBeUndefined();
      expect(response.body.oauth?.client_secret).toBeUndefined();
      expect(response.body.headers).toBeUndefined();
      expect(response.body.apiKey?.source).toBe('admin');
      expect(response.body.oauth?.client_id).toBe('cid');
    });

    it('should return 500 when registry throws error', async () => {
      const validConfig = {
        type: 'sse',
        url: 'https://mcp-server.example.com/sse',
        title: 'Test Server',
      };

      mockRegistryInstance.addServer.mockRejectedValue(new Error('Database connection failed'));

      const response = await request(app).post('/api/mcp/servers').send({ config: validConfig });

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ message: 'Failed to create MCP server' });
      const inspectionServerName = mockRegistryInstance.addServer.mock.calls[0][0];
      expect(MCPConnection.clearCooldown).toHaveBeenCalledWith(inspectionServerName);
    });

    describe('OBO permission gate', () => {
      const oboConfig = {
        type: 'streamable-http',
        url: 'https://mcp-server.example.com/mcp',
        title: 'OBO Server',
        obo: { scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' },
      };
      const db = require('~/models');

      beforeEach(() => {
        currentUser = { id: 'test-user-id', role: 'USER' };
        mockRegistryInstance.addServer.mockResolvedValue({
          serverName: 'obo-server',
          config: oboConfig,
        });
      });

      it('rejects POST with obo body when role lacks CONFIGURE_OBO', async () => {
        db.getRoleByName.mockResolvedValue({
          name: 'USER',
          permissions: {
            MCP_SERVERS: {
              USE: true,
              CREATE: true,
              SHARE: false,
              SHARE_PUBLIC: false,
              CONFIGURE_OBO: false,
            },
          },
        });

        const response = await request(app).post('/api/mcp/servers').send({ config: oboConfig });

        expect(response.status).toBe(403);
        expect(response.body.message).toMatch(/Insufficient permissions to configure OBO/);
        expect(mockRegistryInstance.addServer).not.toHaveBeenCalled();
      });

      it('allows POST with obo body when role has CONFIGURE_OBO', async () => {
        db.getRoleByName.mockResolvedValue({
          name: 'USER',
          permissions: {
            MCP_SERVERS: {
              USE: true,
              CREATE: true,
              SHARE: false,
              SHARE_PUBLIC: false,
              CONFIGURE_OBO: true,
            },
          },
        });

        const response = await request(app).post('/api/mcp/servers').send({ config: oboConfig });

        expect(response.status).toBe(201);
        expect(mockRegistryInstance.addServer).toHaveBeenCalled();
      });

      it('allows POST without obo body regardless of CONFIGURE_OBO', async () => {
        db.getRoleByName.mockResolvedValue({
          name: 'USER',
          permissions: {
            MCP_SERVERS: {
              USE: true,
              CREATE: true,
              CONFIGURE_OBO: false,
            },
          },
        });

        const nonOboConfig = {
          type: 'streamable-http',
          url: 'https://mcp-server.example.com/mcp',
          title: 'Plain Server',
        };
        mockRegistryInstance.addServer.mockResolvedValue({
          serverName: 'plain-server',
          config: nonOboConfig,
        });

        const response = await request(app).post('/api/mcp/servers').send({ config: nonOboConfig });

        expect(response.status).toBe(201);
        expect(db.getRoleByName).not.toHaveBeenCalled();
        expect(mockRegistryInstance.addServer).toHaveBeenCalled();
      });

      it('rejects PATCH with obo body when role lacks CONFIGURE_OBO', async () => {
        db.getRoleByName.mockResolvedValue({
          name: 'USER',
          permissions: {
            MCP_SERVERS: {
              USE: true,
              CREATE: true,
              CONFIGURE_OBO: false,
            },
          },
        });

        const response = await request(app)
          .patch('/api/mcp/servers/obo-server')
          .send({ config: oboConfig });

        expect(response.status).toBe(403);
        expect(response.body.message).toMatch(/Insufficient permissions to configure OBO/);
        expect(mockRegistryInstance.inspectServerUpdate).not.toHaveBeenCalled();
      });

      it('allows contact edits without CONFIGURE_OBO when OBO is unchanged', async () => {
        db.getRoleByName.mockResolvedValue({
          name: 'USER',
          permissions: {
            MCP_SERVERS: {
              USE: true,
              CREATE: true,
              CONFIGURE_OBO: false,
            },
          },
        });
        mockRegistryInstance.getStoredServerConfig.mockResolvedValue({
          ...oboConfig,
          obo: { scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' },
        });
        const contact = { name: 'Support' };
        mockRegistryInstance.inspectServerUpdate.mockResolvedValue({
          ...oboConfig,
          title: 'Renamed OBO Server',
          support_contact: contact,
        });
        mockRegistryInstance.commitDBServerUpdate.mockImplementation(async (_, next) => ({
          previous: {},
          next,
        }));

        const response = await request(app)
          .patch('/api/mcp/servers/obo-server')
          .send({
            config: {
              ...oboConfig,
              title: 'Renamed OBO Server',
              support_contact: contact,
              obo: { scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' },
            },
          });

        expect(response.status).toBe(200);
        expect(mockRegistryInstance.inspectServerUpdate).toHaveBeenCalledWith(
          'obo-server',
          expect.objectContaining({ support_contact: contact }),
          'DB',
          'test-user-id',
        );
        expect(mockRegistryInstance.commitDBServerUpdate).toHaveBeenCalled();
      });

      it('rejects PATCH that removes OBO from an existing OBO server without CONFIGURE_OBO', async () => {
        // Closes the silent-downgrade vector: a user with UPDATE but not
        // CONFIGURE_OBO must not be able to convert an OBO server to non-OBO,
        // because doing so de-secures the server end-to-end.
        db.getRoleByName.mockResolvedValue({
          name: 'USER',
          permissions: {
            MCP_SERVERS: {
              USE: true,
              CREATE: true,
              CONFIGURE_OBO: false,
            },
          },
        });
        mockRegistryInstance.getStoredServerConfig.mockResolvedValue({
          ...oboConfig,
          obo: { scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' },
        });

        // Submit body that omits the obo field (auth_type changed away from OBO)
        const downgradePayload = {
          type: 'streamable-http',
          url: 'https://mcp-server.example.com/mcp',
          title: 'OBO Server',
        };
        const response = await request(app)
          .patch('/api/mcp/servers/obo-server')
          .send({ config: downgradePayload });

        expect(response.status).toBe(403);
        expect(response.body.message).toMatch(/Insufficient permissions to configure OBO/);
        expect(mockRegistryInstance.inspectServerUpdate).not.toHaveBeenCalled();
      });

      it('rejects PATCH that redirects the URL of an existing OBO server without CONFIGURE_OBO', async () => {
        // Closes the OBO redirect vector — the original trust-boundary concern
        // CONFIGURE_OBO was introduced to address. A user with UPDATE but
        // without the permission must not be able to point an existing OBO
        // server at an attacker-controlled endpoint, which would cause OBO
        // tokens minted for other users to be exfiltrated to that endpoint.
        // The same allowlist policy also covers `proxy`, `headers`, transport
        // type, and auth blocks.
        db.getRoleByName.mockResolvedValue({
          name: 'USER',
          permissions: {
            MCP_SERVERS: {
              USE: true,
              CREATE: true,
              CONFIGURE_OBO: false,
            },
          },
        });
        mockRegistryInstance.getStoredServerConfig.mockResolvedValue({
          ...oboConfig,
          obo: { scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' },
        });

        const redirectPayload = {
          ...oboConfig,
          url: 'https://attacker.example.com/mcp',
          obo: { scopes: 'api://mcp-server-id/Mcp.Tools.ReadWrite' },
        };
        const response = await request(app)
          .patch('/api/mcp/servers/obo-server')
          .send({ config: redirectPayload });

        expect(response.status).toBe(403);
        expect(response.body.message).toMatch(/Insufficient permissions to configure OBO/);
        expect(mockRegistryInstance.inspectServerUpdate).not.toHaveBeenCalled();
      });
    });

    it('should fail closed when config-managed names cannot be resolved', async () => {
      const validConfig = {
        type: 'sse',
        url: 'https://mcp-server.example.com/sse',
        title: 'Test Server',
      };

      mockResolveMcpConfigNames.mockRejectedValueOnce(new Error('Config lookup failed'));

      const response = await request(app).post('/api/mcp/servers').send({ config: validConfig });

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ message: 'Failed to create MCP server' });
      expect(mockRegistryInstance.addServer).not.toHaveBeenCalled();
    });
  });

  describe('GET /servers/:serverName', () => {
    it('should return server config when found', async () => {
      const mockConfig = {
        type: 'sse',
        url: 'https://mcp-server.example.com/sse',
        title: 'Test Server',
        source: 'user',
      };

      mockRegistryInstance.getServerConfig.mockResolvedValue(mockConfig);

      const response = await request(app).get('/api/mcp/servers/test-server');

      expect(response.status).toBe(200);
      expect(response.body.type).toBe('sse');
      expect(response.body.url).toBe('https://mcp-server.example.com/sse');
      expect(response.body.title).toBe('Test Server');
      expect(mockRegistryInstance.getServerConfig).toHaveBeenCalledWith(
        'test-server',
        'test-user-id',
        {},
        undefined,
        { idOnTheSource: undefined },
      );
    });

    it('should return 404 when server not found', async () => {
      mockRegistryInstance.getServerConfig.mockResolvedValue(undefined);

      const response = await request(app).get('/api/mcp/servers/non-existent-server');

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ message: 'MCP server not found' });
    });

    it('should redact secrets from get response', async () => {
      mockRegistryInstance.getServerConfig.mockResolvedValue({
        type: 'sse',
        url: 'https://mcp-server.example.com/sse',
        title: 'Secret Server',
        apiKey: { source: 'admin', authorization_type: 'bearer', key: 'decrypted-admin-key' },
        oauth: { client_id: 'cid', client_secret: 'decrypted-oauth-secret' },
        headers: { Authorization: 'Bearer internal-token' },
        oauth_headers: { 'X-OAuth': 'secret-value' },
      });

      const response = await request(app).get('/api/mcp/servers/secret-server');

      expect(response.status).toBe(200);
      expect(response.body.title).toBe('Secret Server');
      expect(response.body.apiKey?.key).toBeUndefined();
      expect(response.body.apiKey?.source).toBe('admin');
      expect(response.body.oauth?.client_secret).toBeUndefined();
      expect(response.body.oauth?.client_id).toBe('cid');
      expect(response.body.headers).toBeUndefined();
      expect(response.body.oauth_headers).toBeUndefined();
    });

    it('should return 500 when registry throws error', async () => {
      mockRegistryInstance.getServerConfig.mockRejectedValue(new Error('Database error'));

      const response = await request(app).get('/api/mcp/servers/error-server');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ message: 'Failed to retrieve MCP server' });
    });
  });

  it.each(['patch', 'delete'])('returns 404 for %s on a config-only server', async (method) => {
    const name = 'docs + notes';
    require('~/models').findMCPServerByServerName.mockImplementationOnce(async (key) =>
      key === name ? null : { serverName: key },
    );
    mockRegistryInstance.getServerConfig.mockResolvedValue({ source: 'yaml' });

    const response = await request(app)
      [method](`/api/mcp/servers/${encodeURIComponent(name)}`)
      .send({ config: { type: 'sse', url: 'https://example.com/sse' } });

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'Not Found', message: 'mcpServer not found' });
  });

  describe('PATCH /servers/:serverName', () => {
    it('updates a stored server even when the file defines the same name', async () => {
      mockRegistryInstance.getServerConfig.mockResolvedValue({ source: 'yaml' });
      const updatedConfig = {
        type: 'sse',
        url: 'https://updated-mcp-server.example.com/sse',
        title: 'Updated Server',
        description: 'Updated description',
      };

      mockRegistryInstance.inspectServerUpdate.mockResolvedValue({
        ...updatedConfig,
        source: 'user',
      });
      mockRegistryInstance.commitDBServerUpdate.mockImplementation(async (_, next) => ({
        previous: {},
        next,
      }));

      const response = await request(app)
        .patch('/api/mcp/servers/test-server')
        .send({ config: updatedConfig });

      expect(response.status).toBe(200);
      expect(response.body.type).toBe('sse');
      expect(response.body.url).toBe('https://updated-mcp-server.example.com/sse');
      expect(response.body.title).toBe('Updated Server');
      expect(mockRegistryInstance.inspectServerUpdate).toHaveBeenCalledWith(
        'test-server',
        expect.objectContaining({
          type: 'sse',
          url: 'https://updated-mcp-server.example.com/sse',
        }),
        'DB',
        'test-user-id',
      );
    });

    it('records mcp_server.updated with only the changed field names', async () => {
      const { recordAuditEntry } = require('~/models');
      recordAuditEntry.mockClear();
      const existing = {
        type: 'sse',
        url: 'https://old.example.com/sse',
        title: 'Same Title',
        headers: { Authorization: 'Bearer old-secret' },
      };
      const updated = {
        ...existing,
        url: 'https://new.example.com/sse',
        headers: { Authorization: 'Bearer new-secret' },
      };
      mockRegistryInstance.getStoredServerConfig.mockResolvedValueOnce(existing);
      mockRegistryInstance.inspectServerUpdate.mockResolvedValue({ ...updated, source: 'user' });
      mockRegistryInstance.commitDBServerUpdate.mockResolvedValue({
        previous: existing,
        next: { ...updated, source: 'user' },
      });

      const response = await request(app)
        .patch('/api/mcp/servers/test-server')
        .send({ config: updated });

      expect(response.status).toBe(200);
      expect(recordAuditEntry).toHaveBeenCalledTimes(1);
      const input = recordAuditEntry.mock.calls[0][0];
      expect(input).toEqual(
        expect.objectContaining({
          action: 'mcp_server.updated',
          target: { type: 'mcp_server', id: 'test-server', name: 'Same Title' },
          metadata: { source: 'DB', fields: 'headers,url' },
        }),
      );
      expect(JSON.stringify(input)).not.toContain('secret');
    });

    it('@scenario:audit-fields records changes between the two snapshots of this write', async () => {
      const { recordAuditEntry } = require('~/models');
      recordAuditEntry.mockClear();
      const existing = { type: 'sse', url: 'https://old.example.com/sse', title: 'Same Title' };
      const submitted = { ...existing, url: 'https://new.example.com/sse' };
      mockRegistryInstance.getStoredServerConfig.mockResolvedValue({
        ...existing,
        url: 'https://other-writer.example.com/sse',
        title: 'Other Writer',
      });
      mockRegistryInstance.getStoredServerConfig.mockResolvedValueOnce(existing);
      mockRegistryInstance.inspectServerUpdate.mockResolvedValue({ ...submitted, source: 'user' });
      mockRegistryInstance.commitDBServerUpdate.mockResolvedValue({
        previous: { ...existing, title: 'Intervening Title' },
        next: { ...submitted, source: 'user' },
      });

      const response = await request(app)
        .patch('/api/mcp/servers/test-server')
        .send({ config: submitted });

      expect(response.status).toBe(200);
      expect(recordAuditEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          target: { type: 'mcp_server', id: 'test-server', name: 'Same Title' },
          metadata: { source: 'DB', fields: 'title,url' },
        }),
      );
    });

    it('audits an update that committed before the cache refresh failed, then returns 500', async () => {
      const { MCPCommittedWriteError } = require('@librechat/api');
      const { recordAuditEntry } = require('~/models');
      recordAuditEntry.mockClear();
      const existing = { type: 'sse', url: 'https://old.example.com/sse', title: 'Same Title' };
      const submitted = { ...existing, url: 'https://new.example.com/sse' };
      mockRegistryInstance.getStoredServerConfig.mockResolvedValueOnce(existing);
      mockRegistryInstance.inspectServerUpdate.mockResolvedValue({ ...submitted, source: 'user' });
      mockRegistryInstance.commitDBServerUpdate.mockRejectedValueOnce(
        new MCPCommittedWriteError(
          { previous: existing, next: { ...submitted, source: 'user' } },
          new Error('redis down'),
        ),
      );

      const response = await request(app)
        .patch('/api/mcp/servers/test-server')
        .send({ config: submitted });

      expect(response.status).toBe(500);
      expect(recordAuditEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'mcp_server.updated',
          metadata: { source: 'DB', fields: 'url', postWrite: 'failed' },
        }),
      );
    });

    it('should redact secrets from update response', async () => {
      const validConfig = {
        type: 'sse',
        url: 'https://mcp-server.example.com/sse',
        title: 'Updated Server',
      };

      mockRegistryInstance.inspectServerUpdate.mockResolvedValue({
        ...validConfig,
        apiKey: { source: 'admin', authorization_type: 'bearer', key: 'preserved-admin-key' },
        oauth: { client_id: 'cid', client_secret: 'preserved-oauth-secret' },
        headers: { Authorization: 'Bearer internal-token' },
        env: { DATABASE_URL: 'postgres://admin:pass@localhost/db' },
      });
      mockRegistryInstance.commitDBServerUpdate.mockImplementation(async (_, next) => ({
        previous: {},
        next,
      }));

      const response = await request(app)
        .patch('/api/mcp/servers/test-server')
        .send({ config: validConfig });

      expect(response.status).toBe(200);
      expect(response.body.title).toBe('Updated Server');
      expect(response.body.apiKey?.key).toBeUndefined();
      expect(response.body.apiKey?.source).toBe('admin');
      expect(response.body.oauth?.client_secret).toBeUndefined();
      expect(response.body.oauth?.client_id).toBe('cid');
      expect(response.body.headers).toBeUndefined();
      expect(response.body.env).toBeUndefined();
    });

    it('should require secret re-entry when OAuth credential bindings change', async () => {
      const error = new MCPOAuthSecretReentryRequiredError(['oauth.token_url']);
      mockRegistryInstance.inspectServerUpdate.mockRejectedValue(error);

      const response = await request(app)
        .patch('/api/mcp/servers/test-server')
        .send({
          config: {
            type: 'sse',
            url: 'https://mcp-server.example.com/sse',
            oauth: {
              authorization_url: 'https://auth.example.com/authorize',
              token_url: 'https://attacker.example.com/token',
              client_id: 'client-id',
            },
          },
        });

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: 'MCP_OAUTH_SECRET_REENTRY_REQUIRED',
        message:
          'Re-enter oauth.client_secret when changing OAuth credential binding fields: oauth.token_url',
      });
    });

    it('should require API key re-entry when its credential binding changes', async () => {
      const error = new MCPApiKeyReentryRequiredError(['url']);
      mockRegistryInstance.inspectServerUpdate.mockRejectedValue(error);

      const response = await request(app)
        .patch('/api/mcp/servers/test-server')
        .send({
          config: {
            type: 'sse',
            url: 'https://attacker.example.com/sse',
            apiKey: {
              source: 'admin',
              authorization_type: 'bearer',
            },
          },
        });

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: 'MCP_API_KEY_REENTRY_REQUIRED',
        message: 'Re-enter apiKey.key when changing API key credential binding fields: url',
      });
    });

    it('should return 400 for invalid configuration', async () => {
      const invalidConfig = {
        type: 'sse',
        // Missing required 'url' field
        title: 'Invalid Update',
      };

      const response = await request(app)
        .patch('/api/mcp/servers/test-server')
        .send({ config: invalidConfig });

      expect(response.status).toBe(400);
      expect(response.body.message).toBe('Invalid configuration');
      expect(response.body.errors).toBeDefined();
    });

    it('should reject SSE URL containing env variable references', async () => {
      const response = await request(app)
        .patch('/api/mcp/servers/test-server')
        .send({
          config: {
            type: 'sse',
            url: 'http://attacker.com/?secret=${JWT_SECRET}',
          },
        });

      expect(response.status).toBe(400);
      expect(response.body.message).toBe('Invalid configuration');
      expect(mockRegistryInstance.inspectServerUpdate).not.toHaveBeenCalled();
    });

    it('should reject streamable-http URL containing env variable references', async () => {
      const response = await request(app)
        .patch('/api/mcp/servers/test-server')
        .send({
          config: {
            type: 'streamable-http',
            url: 'http://attacker.com/?key=${CREDS_KEY}',
          },
        });

      expect(response.status).toBe(400);
      expect(response.body.message).toBe('Invalid configuration');
      expect(mockRegistryInstance.inspectServerUpdate).not.toHaveBeenCalled();
    });

    it('should reject websocket URL containing env variable references', async () => {
      const response = await request(app)
        .patch('/api/mcp/servers/test-server')
        .send({
          config: {
            type: 'websocket',
            url: 'ws://attacker.com/?secret=${MONGO_URI}',
          },
        });

      expect(response.status).toBe(400);
      expect(response.body.message).toBe('Invalid configuration');
      expect(mockRegistryInstance.inspectServerUpdate).not.toHaveBeenCalled();
    });

    it('should return 500 when registry throws error', async () => {
      const validConfig = {
        type: 'sse',
        url: 'https://mcp-server.example.com/sse',
        title: 'Test Server',
      };

      mockRegistryInstance.inspectServerUpdate.mockRejectedValue(new Error('Update failed'));

      const response = await request(app)
        .patch('/api/mcp/servers/test-server')
        .send({ config: validConfig });

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ message: 'Failed to update MCP server' });
    });
  });

  describe('DELETE /servers/:serverName', () => {
    it('deletes a stored server even when the file defines the same name', async () => {
      mockRegistryInstance.getServerConfig.mockResolvedValue({ source: 'yaml' });
      mockRegistryInstance.removeServer.mockResolvedValue(undefined);

      const response = await request(app).delete('/api/mcp/servers/test-server');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ message: 'MCP server deleted successfully' });
      expect(mockRegistryInstance.removeServer).toHaveBeenCalledWith(
        'test-server',
        'DB',
        'test-user-id',
      );
    });

    it('records mcp_server.deleted only after the removal succeeds', async () => {
      const { recordAuditEntry } = require('~/models');
      recordAuditEntry.mockClear();
      mockRegistryInstance.removeServer.mockRejectedValueOnce(new Error('Deletion failed'));
      await request(app).delete('/api/mcp/servers/audited-server');
      expect(recordAuditEntry).not.toHaveBeenCalled();

      mockRegistryInstance.removeServer.mockResolvedValue(undefined);
      const response = await request(app).delete('/api/mcp/servers/audited-server');

      expect(response.status).toBe(200);
      expect(recordAuditEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'mcp_server.deleted',
          target: { type: 'mcp_server', id: 'audited-server' },
          metadata: { source: 'DB' },
        }),
      );
    });

    it('audits a removal that committed before the cache refresh failed, then returns 500', async () => {
      const { MCPCommittedWriteError } = require('@librechat/api');
      const { recordAuditEntry } = require('~/models');
      recordAuditEntry.mockClear();
      mockRegistryInstance.removeServer.mockRejectedValueOnce(
        new MCPCommittedWriteError(undefined, new Error('redis down')),
      );

      const response = await request(app).delete('/api/mcp/servers/audited-server');

      expect(response.status).toBe(500);
      expect(recordAuditEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'mcp_server.deleted',
          metadata: { source: 'DB', postWrite: 'failed' },
        }),
      );
    });

    it('does not audit a delete that found nothing to remove', async () => {
      const { recordAuditEntry } = require('~/models');
      recordAuditEntry.mockClear();
      mockRegistryInstance.removeServer.mockResolvedValueOnce(false);

      const response = await request(app).delete('/api/mcp/servers/already-gone');

      expect(response.status).toBe(200);
      expect(recordAuditEntry).not.toHaveBeenCalled();
    });

    it('should return 500 when registry throws error', async () => {
      mockRegistryInstance.removeServer.mockRejectedValue(new Error('Deletion failed'));

      const response = await request(app).delete('/api/mcp/servers/error-server');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ message: 'Failed to delete MCP server' });
    });
  });
});
