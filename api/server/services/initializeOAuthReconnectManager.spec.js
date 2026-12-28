const mockCreateOAuthReconnectionManager = jest.fn();
const mockGetAppConfig = jest.fn();

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), error: jest.fn() },
}));

jest.mock('@librechat/api', () => ({
  createOAuthReconnectionTracker: (config) => ({ type: 'tracker', config }),
  createMCPCredentialsChanging: (deps) => Object.assign(jest.fn(), { deps }),
}));

jest.mock('librechat-data-provider', () => ({
  CacheKeys: { FLOWS: 'flows' },
}));

jest.mock('~/config', () => ({
  createOAuthReconnectionManager: (...args) => mockCreateOAuthReconnectionManager(...args),
  getFlowStateManager: jest.fn(() => ({ type: 'flow-manager' })),
  getMCPManager: jest.fn(() => ({ clearCatalogRecoveryState: jest.fn() })),
}));

jest.mock('~/models', () => ({
  findToken: jest.fn(),
  updateToken: jest.fn(),
  createToken: jest.fn(),
  deleteTokens: jest.fn(),
}));

jest.mock('~/cache', () => ({ getLogStores: jest.fn(() => ({})) }));

jest.mock('~/server/services/Config', () => ({
  getAppConfig: (...args) => mockGetAppConfig(...args),
  invalidateCachedTools: jest.fn(),
}));

jest.mock('~/server/services/MCPAuthorizationFenceRetry', () => ({
  clearMCPAuthorizationFenceRetry: jest.fn(),
  persistMCPAuthorizationFenceRetry: jest.fn(),
}));

const initializeOAuthReconnectManager = require('./initializeOAuthReconnectManager');

describe('initializeOAuthReconnectManager', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCreateOAuthReconnectionManager.mockResolvedValue(undefined);
    mockGetAppConfig.mockResolvedValue({});
  });

  it('hands the reconnects the callback that reads the settings of their person', async () => {
    await initializeOAuthReconnectManager();

    /* Startup reads only the base config for the tracker; the per-user policy stays lazy. */
    expect(mockGetAppConfig).toHaveBeenCalledTimes(1);
    expect(mockGetAppConfig).toHaveBeenCalledWith({ baseOnly: true });
    const [, , tracker, , changing] = mockCreateOAuthReconnectionManager.mock.calls[0];
    expect(tracker).toMatchObject({ type: 'tracker' });
    expect(changing).toBe(initializeOAuthReconnectManager.changeCredentials);

    const { getAppConfig } = changing.deps;
    await getAppConfig({ tenantId: 'tenant-a', userId: 'user-1' });
    expect(mockGetAppConfig).toHaveBeenLastCalledWith({ tenantId: 'tenant-a', userId: 'user-1' });
    const { clearMCPAuthorizationFenceRetry, persistMCPAuthorizationFenceRetry } = jest.requireMock(
      '~/server/services/MCPAuthorizationFenceRetry',
    );
    expect(changing.deps).toMatchObject({
      getManager: jest.requireMock('~/config').getMCPManager,
      clearPublicationRetry: clearMCPAuthorizationFenceRetry,
      persistPublicationRetry: persistMCPAuthorizationFenceRetry,
      invalidateRecoveryGeneration: jest.requireMock('~/server/services/Config')
        .invalidateCachedTools,
    });
  });
});
