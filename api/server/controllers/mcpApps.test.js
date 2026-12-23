const mockController = {
  readMCPResource: jest.fn(),
  listMCPResources: jest.fn(),
  listMCPResourceTemplates: jest.fn(),
  appToolCall: jest.fn(),
  validateMCPApp: jest.fn(),
  serveMCPSandbox: jest.fn(),
  requireMCPAppsEnabled: jest.fn(),
};

jest.mock('@librechat/data-schemas', () => ({ logger: { error: jest.fn() } }));
jest.mock('@librechat/api', () => ({
  createMCPSession: jest.fn(() => ({ fromSession: true })),
  createMCPAppsController: jest.fn(() => mockController),
}));
jest.mock('~/config', () => ({
  getMCPManager: jest.fn(),
  getFlowStateManager: jest.fn(),
  getMCPServersRegistry: jest.fn(),
}));
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(),
  invalidateCachedTools: jest.fn(),
}));
jest.mock('~/server/services/OpenIDSessionRefresh', () => ({
  createOpenIDSessionTokenProvider: jest.fn(),
}));
jest.mock('~/models', () => ({
  findPluginAuthsByKeys: jest.fn(),
  findToken: jest.fn(),
  createToken: jest.fn(),
  updateToken: jest.fn(),
  deleteTokens: jest.fn(),
}));
jest.mock('~/cache', () => ({ getLogStores: jest.fn() }));
jest.mock('~/server/services/MCPAuthorizationFenceRetry', () => ({
  clearMCPAuthorizationFenceRetry: jest.fn(),
  persistMCPAuthorizationFenceRetry: jest.fn(),
}));

const fs = require('fs');
const { CacheKeys } = require('librechat-data-provider');
const { createMCPAppsController, createMCPSession } = require('@librechat/api');
const { getMCPManager, getFlowStateManager, getMCPServersRegistry } = require('~/config');
const { getAppConfig, invalidateCachedTools } = require('~/server/services/Config');
const { createOpenIDSessionTokenProvider } = require('~/server/services/OpenIDSessionRefresh');
const models = require('~/models');
const { getLogStores } = require('~/cache');
const {
  clearMCPAuthorizationFenceRetry,
  persistMCPAuthorizationFenceRetry,
} = require('~/server/services/MCPAuthorizationFenceRetry');

describe('MCP Apps controller wiring', () => {
  const originalAncestors = process.env.MCP_SANDBOX_FRAME_ANCESTORS;

  beforeEach(() => jest.clearAllMocks());
  afterEach(() => {
    if (originalAncestors === undefined) {
      delete process.env.MCP_SANDBOX_FRAME_ANCESTORS;
    } else {
      process.env.MCP_SANDBOX_FRAME_ANCESTORS = originalAncestors;
    }
  });

  it('exports the typed controller handlers and binds server dependencies', async () => {
    process.env.MCP_SANDBOX_FRAME_ANCESTORS = 'https://host.example.com';
    const resolveCachedAppServerConfig = jest.fn().mockResolvedValue({
      serverConfig: { type: 'sse' },
      connectionOwner: 'operator',
    });
    getLogStores.mockReturnValue('flow-store');
    getFlowStateManager.mockReturnValue('flow-manager');
    getMCPServersRegistry.mockReturnValue({
      resolveCachedAppServerConfig,
    });
    getAppConfig.mockResolvedValue({ mcpSettings: { apps: true } });
    jest.isolateModules(() => {
      expect(require('./mcpApps')).toBe(mockController);
    });

    expect(createMCPAppsController).toHaveBeenCalledTimes(1);
    const dependencies = createMCPAppsController.mock.calls[0][0];
    const session = createMCPSession.mock.calls[0][0];
    const request = { user: { id: 'user-1', role: 'USER', tenantId: 'tenant-1' } };

    expect(dependencies.fromSession).toBe(true);
    expect(session.getManager).toBe(getMCPManager);
    expect(session.getRegistry).toBe(getMCPServersRegistry);
    const appOperationBudget = {};
    getMCPManager.mockReturnValueOnce({ appOperationBudget });
    expect(dependencies.getOperationBudget()).toBe(appOperationBudget);
    expect(dependencies.readSandboxFile).toBe(fs.readFileSync);
    expect(dependencies.sandboxFrameAncestors).toBe('https://host.example.com');
    expect(session.getFlowManager()).toBe('flow-manager');
    expect(getLogStores).toHaveBeenCalledWith(CacheKeys.FLOWS);
    await expect(dependencies.getAppConfig(request)).resolves.toEqual({
      mcpSettings: { apps: true },
    });
    expect(getAppConfig).toHaveBeenCalledWith({
      role: 'USER',
      userId: 'user-1',
      tenantId: 'tenant-1',
      failClosed: true,
    });
    await expect(dependencies.getSandboxCspLimits()).resolves.toEqual({
      maxSourcesPerDirective: 32,
      maxSerializedLength: 4096,
    });
    expect(getAppConfig).toHaveBeenCalledWith({ baseOnly: true, failClosed: true });
    const cachedArgs = {
      serverName: 'srv',
      userId: 'user-1',
      role: 'USER',
      mcpConfig: {},
    };
    await expect(dependencies.resolveCachedAppServerConfig(cachedArgs)).resolves.toEqual({
      serverConfig: { type: 'sse' },
      connectionOwner: 'operator',
    });
    expect(resolveCachedAppServerConfig).toHaveBeenCalledWith(cachedArgs);
    expect(dependencies.findPluginAuthsByKeys).toBe(models.findPluginAuthsByKeys);
    expect(session.tokenMethods).toEqual({
      findToken: models.findToken,
      createToken: models.createToken,
      updateToken: models.updateToken,
      deleteTokens: models.deleteTokens,
    });
    expect(session).toMatchObject({
      createOpenIDSessionTokenProvider,
      invalidateRecoveryGeneration: invalidateCachedTools,
      persistPublicationRetry: persistMCPAuthorizationFenceRetry,
      clearPublicationRetry: clearMCPAuthorizationFenceRetry,
    });
  });
});
