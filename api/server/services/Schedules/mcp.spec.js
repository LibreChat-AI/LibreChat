const mockResolve = jest.fn();
const mockCreatePreflight = jest.fn((deps) => ({ deps }));

jest.mock('@librechat/api', () => ({
  createScheduleMCPPreflight: (...args) => mockCreatePreflight(...args),
}));
jest.mock('librechat-data-provider', () => ({ CacheKeys: { FLOWS: 'flows' } }));
jest.mock('~/config', () => ({
  getMCPManager: jest.fn(),
  getMCPServersRegistry: jest.fn(),
  getFlowStateManager: jest.fn(),
}));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/controllers/ModelController', () => ({ getModelsConfig: jest.fn() }));
jest.mock('~/server/services/GraphTokenService', () => ({ getGraphApiToken: jest.fn() }));
jest.mock('~/server/services/OboTokenService', () => ({ exchangeOboToken: jest.fn() }));
jest.mock('~/server/services/OboPolicyService', () => ({ createOboTrustChecker: jest.fn() }));
jest.mock('~/cache', () => ({ getLogStores: jest.fn() }));
jest.mock('~/models', () => ({}));
jest.mock('./obo', () => ({ resolve: (...args) => mockResolve(...args) }));
jest.mock('./consent', () => ({ execution: {} }));

describe('scheduled MCP preflight host wiring', () => {
  beforeEach(() => {
    mockResolve.mockClear();
    mockCreatePreflight.mockClear();
  });

  it('installs the scheduled OBO resolver by default and lets a host override it', () => {
    const scheduledObo = require('./obo');
    const { createMCPPreflight } = require('./mcp');
    expect(mockCreatePreflight).toHaveBeenCalledWith(
      expect.objectContaining({ resolveUpstreamTokenProvider: scheduledObo.resolve }),
    );

    const custom = jest.fn();
    createMCPPreflight({ resolveUpstreamTokenProvider: custom });
    expect(mockCreatePreflight).toHaveBeenLastCalledWith(
      expect.objectContaining({ resolveUpstreamTokenProvider: custom }),
    );
  });
});
