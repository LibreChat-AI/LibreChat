const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const mockGetMCPManager = jest.fn();
const mockInvalidateCachedTools = jest.fn();
const mockPersistMCPAuthorizationFenceRetry = jest.fn();
const mockClearMCPAuthorizationFenceRetry = jest.fn();

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createEmailChangeService: jest.fn(() => ({
    requestEmailChange: jest.fn(),
    confirmEmailChange: jest.fn(),
  })),
  createEmailChangeDeps: jest.fn(() => ({})),
}));

/** Real plugin-auth persistence; only the user plugin list is stubbed. */
jest.mock('~/models', () => {
  const _mongoose = require('mongoose');
  const { createModels, createMethods } = require('@librechat/data-schemas');
  createModels(_mongoose);
  const { findOnePluginAuth, updatePluginAuth, deletePluginAuth } = createMethods(_mongoose);
  return {
    findOnePluginAuth,
    updatePluginAuth,
    deletePluginAuth,
    updateUserPlugins: jest.fn().mockResolvedValue(undefined),
    findToken: jest.fn(),
    deleteTokens: jest.fn(),
  };
});

jest.mock('~/server/services/twoFactorService', () => ({
  verifyOTPOrBackupCode: jest.fn(),
}));

jest.mock('~/server/services/AuthService', () => ({
  verifyEmail: jest.fn(),
  resendVerificationEmail: jest.fn(),
}));

jest.mock('~/config', () => ({
  getMCPManager: (...args) => mockGetMCPManager(...args),
  getFlowStateManager: jest.fn(),
  getMCPServersRegistry: jest.fn(),
}));

jest.mock('~/server/services/Config/getCachedTools', () => ({
  invalidateCachedTools: (...args) => mockInvalidateCachedTools(...args),
}));

jest.mock('~/server/services/MCPAuthorizationFenceRetry', () => ({
  persistMCPAuthorizationFenceRetry: (...args) => mockPersistMCPAuthorizationFenceRetry(...args),
  clearMCPAuthorizationFenceRetry: (...args) => mockClearMCPAuthorizationFenceRetry(...args),
}));

jest.mock('~/server/services/Files/process', () => ({
  processDeleteRequest: jest.fn().mockResolvedValue({ deletedFileIds: [], failedFileIds: [] }),
}));

jest.mock('~/server/services/Agents/triggers', () => ({
  drainAgentTriggerDeliveriesForUser: jest.fn(),
  prepareAgentTriggerUserPurge: jest.fn(),
  cancelAgentTriggerUserPurge: jest.fn(),
  purgeAgentTriggerDeliveriesForUser: jest.fn(),
}));

jest.mock('~/server/services/Endpoints/agents/subagentThreadStore', () => ({
  cancelAndDrainForOwner: jest.fn(),
}));

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn().mockResolvedValue({}),
}));

jest.mock('~/cache', () => ({
  getLogStores: jest.fn().mockReturnValue({}),
}));

const { getUserPluginAuthValue } = require('~/server/services/PluginService');
const { updateUserPluginsController } = require('~/server/controllers/UserController');

const userId = new mongoose.Types.ObjectId().toString();
const pluginKey = 'mcp_vars-server';
const otherPluginKey = 'mcp_other-server';

let mongoServer;
let mcpManager;

function createResponse() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
}

async function save(auth, key = pluginKey) {
  const res = createResponse();
  await updateUserPluginsController(
    {
      config: {},
      user: { id: userId, _id: userId, plugins: [], role: 'USER' },
      body: { pluginKey: key, action: 'install', auth },
    },
    res,
  );
  return res;
}

const read = (field, key = pluginKey) => getUserPluginAuthValue(userId, field, false, key);

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  jest.clearAllMocks();
  await mongoose.models.PluginAuth.deleteMany({});
  mcpManager = { disconnectUserConnection: jest.fn().mockResolvedValue(undefined) };
  mockGetMCPManager.mockReturnValue(mcpManager);
  mockInvalidateCachedTools.mockResolvedValue(undefined);
  mockPersistMCPAuthorizationFenceRetry.mockResolvedValue('retry-v1');
  mockClearMCPAuthorizationFenceRetry.mockResolvedValue(undefined);
});

describe('updateUserPluginsController MCP customUserVars', () => {
  it('stores every value on a first-time set', async () => {
    const res = await save({ KEY_A: 'synthetic-a', KEY_B: 'synthetic-b' });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(await read('KEY_A')).toBe('synthetic-a');
    expect(await read('KEY_B')).toBe('synthetic-b');
    expect(mcpManager.disconnectUserConnection).toHaveBeenCalledWith(userId, 'vars-server');
  });

  it('keeps the stored values of fields a save leaves empty', async () => {
    await save({ KEY_A: 'synthetic-a', KEY_B: 'synthetic-b', KEY_C: 'synthetic-c' });

    const res = await save({ KEY_A: 'rotated-a', KEY_B: '', KEY_C: '' });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(await read('KEY_A')).toBe('rotated-a');
    expect(await read('KEY_B')).toBe('synthetic-b');
    expect(await read('KEY_C')).toBe('synthetic-c');
  });

  it('clears only the field sent as null, and only for this server', async () => {
    await save({ KEY_A: 'synthetic-a', KEY_B: 'synthetic-b' });
    await save({ KEY_A: 'other-a' }, otherPluginKey);

    const res = await save({ KEY_A: null, KEY_B: '' });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(await read('KEY_A')).toBeNull();
    expect(await read('KEY_B')).toBe('synthetic-b');
    expect(await read('KEY_A', otherPluginKey)).toBe('other-a');
    expect(mcpManager.disconnectUserConnection).toHaveBeenLastCalledWith(userId, 'vars-server');
  });

  it('treats a save with only empty fields as a no-op', async () => {
    await save({ KEY_A: 'synthetic-a' });
    jest.clearAllMocks();

    const res = await save({ KEY_A: '', KEY_B: '' });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(await read('KEY_A')).toBe('synthetic-a');
    expect(await read('KEY_B')).toBeNull();
    expect(mockPersistMCPAuthorizationFenceRetry).not.toHaveBeenCalled();
    expect(mcpManager.disconnectUserConnection).not.toHaveBeenCalled();
  });

  it('revokes the named variable of one server and keeps the same variable of another', async () => {
    await save({ KEY_A: 'other-a' }, otherPluginKey);
    await save({ KEY_A: 'synthetic-a' });

    const res = createResponse();
    await updateUserPluginsController(
      {
        config: {},
        user: { id: userId, _id: userId, plugins: [], role: 'USER' },
        body: { pluginKey, action: 'uninstall', auth: { KEY_A: '' } },
      },
      res,
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(await read('KEY_A')).toBeNull();
    expect(await read('KEY_A', otherPluginKey)).toBe('other-a');
  });
});
