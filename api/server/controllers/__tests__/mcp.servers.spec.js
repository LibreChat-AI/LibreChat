const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MCPServersRegistry } = require('@librechat/api');
const { SystemCapabilities } = require('@librechat/data-schemas');
const {
  SystemRoles,
  ResourceType,
  AccessRoleIds,
  PrincipalType,
} = require('librechat-data-provider');

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  getTransactionSupport: jest.fn().mockResolvedValue(false),
}));

jest.mock('~/server/services/GraphApiService', () => ({
  entraIdPrincipalFeatureEnabled: jest.fn().mockReturnValue(false),
  getUserOwnedEntraGroups: jest.fn().mockResolvedValue([]),
  getUserEntraGroups: jest.fn().mockResolvedValue([]),
  getEntraGroupDetailsBatch: jest.fn().mockResolvedValue([]),
  getGroupMembers: jest.fn().mockResolvedValue([]),
  getGroupOwners: jest.fn().mockResolvedValue([]),
}));

const mockRegistryInstance = {
  getServerConfig: jest.fn(),
  getStoredServerConfig: jest.fn(),
  inspectServerUpdate: jest.fn(),
  commitDBServerUpdate: jest.fn(),
  updateServer: jest.fn(),
  removeServer: jest.fn(),
  resolveAllowlists: jest.fn(),
};
const mockMcpManager = { disconnectUserConnection: jest.fn() };

jest.mock('~/config', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  getMCPManager: jest.fn(() => mockMcpManager),
  getMCPServersRegistry: jest.fn(() => mockRegistryInstance),
}));

const mockResolveAllMcpConfigs = jest.fn();
let mockConfig;
jest.mock('~/server/services/MCP', () => ({
  resolveConfigServers: jest.fn().mockResolvedValue({}),
  resolveMcpConfigNames: jest.fn().mockResolvedValue([]),
  resolveMcpConfigSnapshot: async (...args) => ({
    servers: await mockResolveAllMcpConfigs(...args),
    config: mockConfig,
  }),
}));

jest.mock('~/server/services/Config', () => ({
  cacheMCPServerTools: jest.fn(),
  getMCPToolsCacheGeneration: jest.fn().mockResolvedValue('test-generation'),
  getMCPServerTools: jest.fn(),
  invalidateCachedTools: jest.fn(),
}));

const mockMaybeUninstallOAuthMCP = jest.fn();
const {
  getMCPServersList,
  getMCPServerById,
  updateMCPServerController,
  deleteMCPServerController,
} = require('~/server/controllers/mcp');
const { grantPermission } = require('~/server/services/PermissionService');
const db = require('~/models');
const { seedDefaultRoles } = db;

let mongoServer;
let SystemGrant;
let AclEntry;
let User;

const yamlConfig = {
  type: 'streamable-http',
  url: 'https://internal.example.com/mcp',
  title: 'YAML Server',
  source: 'yaml',
  oauth: {
    client_id: 'client-id',
    authorization_url: 'https://internal.example.com/auth',
    token_url: 'https://internal.example.com/token',
  },
};

const createRes = () => {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

const createDbConfig = (dbId) => ({
  type: 'streamable-http',
  url: 'https://user.example.com/mcp',
  title: 'DB Server',
  source: 'user',
  dbId: String(dbId),
});

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri(), { autoIndex: false, autoCreate: false });

  const { createModels } = jest.requireActual('@librechat/data-schemas');
  createModels(mongoose);
  const dbModels = require('~/db/models');
  Object.assign(mongoose.models, dbModels);
  SystemGrant = dbModels.SystemGrant;
  AclEntry = dbModels.AclEntry;
  User = dbModels.User;

  await seedDefaultRoles();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

let existsSpy;

beforeEach(async () => {
  await SystemGrant.deleteMany({});
  await AclEntry.deleteMany({});
  await User.deleteMany({});
  mockResolveAllMcpConfigs.mockReset();
  mockRegistryInstance.getServerConfig.mockReset();
  mockRegistryInstance.getStoredServerConfig.mockReset();
  mockRegistryInstance.inspectServerUpdate.mockReset();
  mockRegistryInstance.commitDBServerUpdate.mockReset();
  mockRegistryInstance.updateServer.mockReset();
  mockRegistryInstance.removeServer.mockReset();
  mockRegistryInstance.resolveAllowlists.mockReset().mockResolvedValue({
    allowedDomains: ['https://oauth.example.com'],
    allowedAddresses: null,
  });
  mockMcpManager.disconnectUserConnection.mockReset().mockResolvedValue(undefined);
  mockMaybeUninstallOAuthMCP.mockReset().mockResolvedValue(undefined);
  const cacheService = require('~/server/services/Config');
  cacheService.invalidateCachedTools.mockReset().mockResolvedValue(undefined);
  cacheService.getMCPServerTools.mockReset().mockResolvedValue({ retained: {} });
  cacheService.getMCPToolsCacheGeneration.mockReset().mockResolvedValue('restored-generation');
  cacheService.cacheMCPServerTools.mockReset().mockResolvedValue(undefined);
  existsSpy = jest.spyOn(SystemGrant, 'exists');
});

afterEach(() => {
  existsSpy.mockRestore();
});

const seedManageMcpGrant = async (role = SystemRoles.ADMIN) => {
  await SystemGrant.create({
    principalType: PrincipalType.ROLE,
    principalId: role,
    capability: SystemCapabilities.MANAGE_MCP_SERVERS,
    grantedAt: new Date(),
  });
};

const createUser = async (role = SystemRoles.USER) => {
  const user = await User.create({
    name: 'Test User',
    email: `user-${new mongoose.Types.ObjectId().toString()}@example.com`,
    provider: 'local',
    role,
  });
  return { id: user._id.toString(), role, idOnTheSource: null };
};

describe('getMCPServersList', () => {
  beforeEach(() => {
    mockConfig = undefined;
  });

  it('skips the capability probe when no server is DB-backed', async () => {
    await seedManageMcpGrant();
    const reqUser = await createUser(SystemRoles.ADMIN);
    mockResolveAllMcpConfigs.mockResolvedValue({ yamlServer: { ...yamlConfig } });

    const res = createRes();
    await getMCPServersList({ user: reqUser }, res);

    expect(existsSpy).not.toHaveBeenCalled();
    const payload = res.json.mock.calls[0][0];
    expect(payload.yamlServer.title).toBe('YAML Server');
    expect(payload.yamlServer.url).toBeUndefined();
    expect(payload.yamlServer.oauth.authorization_url).toBeUndefined();
  });

  it('skips the probe entirely for an empty server map', async () => {
    const reqUser = await createUser();
    mockResolveAllMcpConfigs.mockResolvedValue({});

    const res = createRes();
    await getMCPServersList({ user: reqUser }, res);

    expect(existsSpy).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({});
  });

  it('exposes safe request-scoped metadata while redacting placeholder-bearing fields', async () => {
    const reqUser = await createUser();
    mockResolveAllMcpConfigs.mockResolvedValue({
      runtimeServer: {
        ...yamlConfig,
        headers: { 'X-Conversation': '{{LIBRECHAT_BODY_CONVERSATIONID}}' },
      },
    });

    const res = createRes();
    await getMCPServersList({ user: reqUser }, res);

    const payload = res.json.mock.calls[0][0];
    expect(payload.runtimeServer.requestScoped).toBe(true);
    expect(payload.runtimeServer.url).toBeUndefined();
    expect(payload.runtimeServer.headers).toBeUndefined();
  });

  it('applies the capability bypass to all servers when a DB-backed server is present', async () => {
    await seedManageMcpGrant();
    const reqUser = await createUser(SystemRoles.ADMIN);
    const dbId = new mongoose.Types.ObjectId();
    mockResolveAllMcpConfigs.mockResolvedValue({
      dbServer: createDbConfig(dbId),
      yamlServer: { ...yamlConfig },
    });

    const res = createRes();
    await getMCPServersList({ user: reqUser }, res);

    expect(existsSpy).toHaveBeenCalledTimes(1);
    const payload = res.json.mock.calls[0][0];
    expect(payload.dbServer.url).toBe('https://user.example.com/mcp');
    expect(payload.yamlServer.url).toBe('https://internal.example.com/mcp');
  });

  it('falls back to ACL EDIT for DB-backed servers without the capability', async () => {
    const reqUser = await createUser();
    const dbId = new mongoose.Types.ObjectId();
    await grantPermission({
      principalType: PrincipalType.USER,
      principalId: reqUser.id,
      resourceType: ResourceType.MCPSERVER,
      resourceId: dbId,
      accessRoleId: AccessRoleIds.MCPSERVER_EDITOR,
      grantedBy: reqUser.id,
    });
    mockResolveAllMcpConfigs.mockResolvedValue({
      dbServer: createDbConfig(dbId),
      yamlServer: { ...yamlConfig },
    });

    const res = createRes();
    await getMCPServersList({ user: reqUser }, res);

    expect(existsSpy).toHaveBeenCalledTimes(1);
    const payload = res.json.mock.calls[0][0];
    expect(payload.dbServer.url).toBe('https://user.example.com/mcp');
    expect(payload.yamlServer.url).toBeUndefined();
  });

  it('never returns an admin-stored credential, its ciphertext or its preview', async () => {
    await seedManageMcpGrant();
    const reqUser = await createUser(SystemRoles.ADMIN);
    const ciphertext = 'v3:0123456789abcdef0123456789abcdef:feedface';
    mockResolveAllMcpConfigs.mockResolvedValue({
      dbServer: createDbConfig(new mongoose.Types.ObjectId()),
      configServer: {
        type: 'streamable-http',
        url: 'https://config.example.com/mcp',
        title: 'Config Server',
        source: 'config',
        apiKey: {
          source: 'admin',
          authorization_type: 'bearer',
          key: 'sk-decrypted-admin-key',
          keyPreview: '...-key',
        },
        oauth: {
          client_id: 'client-id',
          client_secret: ciphertext,
          client_secretPreview: '...face',
          authorization_url: 'https://config.example.com/auth',
          token_url: 'https://config.example.com/token',
        },
      },
    });

    const res = createRes();
    await getMCPServersList({ user: reqUser }, res);

    const payload = res.json.mock.calls[0][0];
    /** The manager sees the destination, never the credential. */
    expect(payload.configServer.url).toBe('https://config.example.com/mcp');
    expect(payload.configServer.apiKey).toEqual({ source: 'admin', authorization_type: 'bearer' });
    expect(payload.configServer.oauth).toEqual({
      client_id: 'client-id',
      authorization_url: 'https://config.example.com/auth',
      token_url: 'https://config.example.com/token',
    });
    const body = JSON.stringify(payload);
    for (const secret of ['sk-decrypted-admin-key', '...-key', ciphertext, '...face']) {
      expect(body).not.toContain(secret);
    }
  });

  it('leaves DB-backed servers redacted for viewer-only ACL', async () => {
    const reqUser = await createUser();
    const dbId = new mongoose.Types.ObjectId();
    await grantPermission({
      principalType: PrincipalType.USER,
      principalId: reqUser.id,
      resourceType: ResourceType.MCPSERVER,
      resourceId: dbId,
      accessRoleId: AccessRoleIds.MCPSERVER_VIEWER,
      grantedBy: reqUser.id,
    });
    mockResolveAllMcpConfigs.mockResolvedValue({ dbServer: createDbConfig(dbId) });

    const res = createRes();
    await getMCPServersList({ user: reqUser }, res);

    expect(existsSpy).toHaveBeenCalledTimes(1);
    const payload = res.json.mock.calls[0][0];
    expect(payload.dbServer.title).toBe('DB Server');
    expect(payload.dbServer.url).toBeUndefined();
  });

  const contactConfig = { interfaceConfig: { mcpServers: { contacts: true } } };

  it('skips the owner lookup when MCP server contacts are disabled', async () => {
    const reqUser = await createUser();
    const dbId = new mongoose.Types.ObjectId();
    mockResolveAllMcpConfigs.mockResolvedValue({
      dbServer: { ...createDbConfig(dbId), author: reqUser.id },
    });
    const ownerLookup = jest.spyOn(db, 'getFirstOwnerIdsByResource');
    const userLookup = jest.spyOn(db, 'findOwnerContactUsers');

    mockConfig = { interfaceConfig: {} };
    const res = createRes();
    await getMCPServersList({ user: reqUser }, res);

    expect(ownerLookup).not.toHaveBeenCalled();
    expect(userLookup).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].dbServer.owner_contact).toBeUndefined();
    ownerLookup.mockRestore();
    userLookup.mockRestore();
  });

  it('returns configured support contact without an owner fallback', async () => {
    const reqUser = await createUser();
    const dbId = new mongoose.Types.ObjectId();
    mockResolveAllMcpConfigs.mockResolvedValue({
      dbServer: {
        ...createDbConfig(dbId),
        support_contact: { name: 'Support Team', email: 'support@example.com' },
      },
    });

    mockConfig = contactConfig;
    const res = createRes();
    await getMCPServersList({ user: reqUser }, res);

    const payload = res.json.mock.calls[0][0];
    expect(payload.dbServer.support_contact).toEqual({
      name: 'Support Team',
      email: 'support@example.com',
    });
    expect(payload.dbServer.owner_contact).toBeUndefined();
  });

  it('returns the first MCP owner as fallback contact after redaction', async () => {
    const reqUser = await createUser();
    const owner = await User.create({
      name: 'Server Owner',
      email: 'owner@example.com',
      provider: 'local',
      role: SystemRoles.USER,
    });
    const dbId = new mongoose.Types.ObjectId();
    await grantPermission({
      principalType: PrincipalType.USER,
      principalId: owner._id,
      resourceType: ResourceType.MCPSERVER,
      resourceId: dbId,
      accessRoleId: AccessRoleIds.MCPSERVER_OWNER,
      grantedBy: owner._id,
    });
    mockResolveAllMcpConfigs.mockResolvedValue({
      dbServer: { ...createDbConfig(dbId), author: reqUser.id },
    });

    mockConfig = contactConfig;
    const res = createRes();
    await getMCPServersList({ user: reqUser }, res);

    const payload = res.json.mock.calls[0][0];
    expect(payload.dbServer.url).toBeUndefined();
    expect(payload.dbServer.support_contact).toBeUndefined();
    expect(payload.dbServer.owner_contact).toEqual({ name: 'Server Owner' });
  });

  it('uses the legacy author fallback when no MCP owner ACL exists', async () => {
    const reqUser = await createUser();
    const author = await User.create({
      name: 'Legacy Author',
      email: 'legacy@example.com',
      provider: 'local',
      role: SystemRoles.USER,
    });
    const dbId = new mongoose.Types.ObjectId();
    mockResolveAllMcpConfigs.mockResolvedValue({
      dbServer: { ...createDbConfig(dbId), author: author._id.toString() },
    });

    mockConfig = contactConfig;
    const res = createRes();
    await getMCPServersList({ user: reqUser }, res);

    expect(res.json.mock.calls[0][0].dbServer.owner_contact).toEqual({ name: 'Legacy Author' });
  });

  it('does not add owner fallback to operator-managed servers', async () => {
    const reqUser = await createUser();
    mockResolveAllMcpConfigs.mockResolvedValue({ yamlServer: { ...yamlConfig } });

    mockConfig = contactConfig;
    const res = createRes();
    await getMCPServersList({ user: reqUser }, res);

    expect(res.json.mock.calls[0][0].yamlServer.owner_contact).toBeUndefined();
  });

  it('keeps the list available when owner lookup fails', async () => {
    const reqUser = await createUser();
    const dbId = new mongoose.Types.ObjectId();
    mockResolveAllMcpConfigs.mockResolvedValue({ dbServer: createDbConfig(dbId) });
    const ownerLookup = jest
      .spyOn(db, 'getFirstOwnerIdsByResource')
      .mockRejectedValueOnce(new Error('DB'));

    mockConfig = contactConfig;
    const res = createRes();
    await getMCPServersList({ user: reqUser }, res);

    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(res.json.mock.calls[0][0].dbServer.title).toBe('DB Server');
    expect(res.json.mock.calls[0][0].dbServer.owner_contact).toBeUndefined();
    ownerLookup.mockRestore();
  });
});

describe('getMCPServerById', () => {
  it('still runs the capability probe for YAML servers on the detail route', async () => {
    await seedManageMcpGrant();
    const reqUser = await createUser(SystemRoles.ADMIN);
    mockRegistryInstance.getServerConfig.mockResolvedValue({ ...yamlConfig });

    const res = createRes();
    await getMCPServerById({ user: reqUser, params: { serverName: 'yamlServer' } }, res);

    expect(existsSpy).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    expect(payload.url).toBe('https://internal.example.com/mcp');
    expect(payload.oauth.authorization_url).toBe('https://internal.example.com/auth');
  });

  it('redacts YAML server details for users without the capability', async () => {
    const reqUser = await createUser();
    mockRegistryInstance.getServerConfig.mockResolvedValue({ ...yamlConfig });

    const res = createRes();
    await getMCPServerById({ user: reqUser, params: { serverName: 'yamlServer' } }, res);

    expect(existsSpy).toHaveBeenCalledTimes(1);
    const payload = res.json.mock.calls[0][0];
    expect(payload.url).toBeUndefined();
    expect(payload.oauth.authorization_url).toBeUndefined();
  });

  it('does not resolve owner contacts on the detail route', async () => {
    const reqUser = await createUser();
    const ownerLookup = jest.spyOn(db, 'getFirstOwnerIdsByResource');
    mockRegistryInstance.getServerConfig.mockResolvedValue({ ...yamlConfig });

    const res = createRes();
    await getMCPServerById({ user: reqUser, params: { serverName: 'yamlServer' } }, res);

    expect(ownerLookup).not.toHaveBeenCalled();
    ownerLookup.mockRestore();
  });
});

describe('DB-backed server mutation fencing', () => {
  const updatedConfig = {
    type: 'streamable-http',
    url: 'https://updated.example.com/mcp',
    source: 'user',
  };

  it('inspects, fences, commits, fences cross-replica creations, and disconnects', async () => {
    const user = await createUser();
    mockRegistryInstance.getStoredServerConfig.mockResolvedValue(
      createDbConfig(new mongoose.Types.ObjectId()),
    );
    mockRegistryInstance.inspectServerUpdate.mockResolvedValue(updatedConfig);
    mockRegistryInstance.commitDBServerUpdate.mockResolvedValue({
      previous: {},
      next: updatedConfig,
    });
    const res = createRes();

    await updateMCPServerController(
      { user, params: { serverName: 'github' }, body: { config: updatedConfig } },
      res,
    );

    const { invalidateCachedTools } = require('~/server/services/Config');
    expect(invalidateCachedTools).toHaveBeenCalledWith({ userId: user.id, serverName: 'github' });
    expect(invalidateCachedTools).toHaveBeenCalledTimes(2);
    expect(mockMcpManager.disconnectUserConnection).toHaveBeenCalledWith(user.id, 'github');
    expect(mockRegistryInstance.inspectServerUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      invalidateCachedTools.mock.invocationCallOrder[0],
    );
    expect(invalidateCachedTools.mock.invocationCallOrder[0]).toBeLessThan(
      mockRegistryInstance.commitDBServerUpdate.mock.invocationCallOrder[0],
    );
    expect(mockRegistryInstance.commitDBServerUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      invalidateCachedTools.mock.invocationCallOrder[1],
    );
    expect(invalidateCachedTools.mock.invocationCallOrder[1]).toBeLessThan(
      mockMcpManager.disconnectUserConnection.mock.invocationCallOrder[0],
    );
    expect(res.status).toHaveBeenCalledWith(200);
    /** Updating reads the stored server directly once the route authorizes the request. */
    expect(mockRegistryInstance.getStoredServerConfig).toHaveBeenCalledWith('github');
  });

  it('does not fence the valid catalog when update inspection or persistence fails', async () => {
    const user = await createUser();
    const updateError = new Error('inspection failed');
    mockRegistryInstance.getStoredServerConfig.mockResolvedValue(
      createDbConfig(new mongoose.Types.ObjectId()),
    );
    mockRegistryInstance.inspectServerUpdate.mockRejectedValue(updateError);
    const res = createRes();

    await updateMCPServerController(
      { user, params: { serverName: 'github' }, body: { config: updatedConfig } },
      res,
    );

    expect(require('~/server/services/Config').invalidateCachedTools).not.toHaveBeenCalled();
    expect(mockRegistryInstance.commitDBServerUpdate).not.toHaveBeenCalled();
    expect(mockMcpManager.disconnectUserConnection).not.toHaveBeenCalled();
    expect(mockMaybeUninstallOAuthMCP).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
  });

  it('does not commit an inspected update when the distributed fence fails', async () => {
    const user = await createUser();
    mockRegistryInstance.getStoredServerConfig.mockResolvedValue(
      createDbConfig(new mongoose.Types.ObjectId()),
    );
    mockRegistryInstance.inspectServerUpdate.mockResolvedValue(updatedConfig);
    require('~/server/services/Config').invalidateCachedTools.mockRejectedValue(
      new Error('Redis unavailable'),
    );
    const res = createRes();

    await updateMCPServerController(
      { user, params: { serverName: 'github' }, body: { config: updatedConfig } },
      res,
    );

    expect(mockMcpManager.disconnectUserConnection).not.toHaveBeenCalled();
    expect(mockMaybeUninstallOAuthMCP).not.toHaveBeenCalled();
    expect(mockRegistryInstance.commitDBServerUpdate).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
  });

  it('restores the retained catalog when update persistence fails after fencing', async () => {
    const user = await createUser();
    const existingConfig = createDbConfig(new mongoose.Types.ObjectId());
    const retainedTools = { retained: { function: { name: 'retained' } } };
    mockRegistryInstance.getStoredServerConfig.mockResolvedValue(existingConfig);
    mockRegistryInstance.inspectServerUpdate.mockResolvedValue(updatedConfig);
    mockRegistryInstance.commitDBServerUpdate.mockRejectedValue(new Error('database unavailable'));
    require('~/server/services/Config').getMCPServerTools.mockResolvedValue(retainedTools);
    const res = createRes();

    await updateMCPServerController(
      { user, params: { serverName: 'github' }, body: { config: updatedConfig } },
      res,
    );

    expect(require('~/server/services/Config').cacheMCPServerTools).toHaveBeenCalledWith({
      userId: user.id,
      serverName: 'github',
      serverConfig: existingConfig,
      serverTools: retainedTools,
      publicationGeneration: 'restored-generation',
    });
    expect(mockMcpManager.disconnectUserConnection).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
  });

  it('continues an update when only local disconnect cleanup fails', async () => {
    const user = await createUser();
    mockRegistryInstance.getStoredServerConfig.mockResolvedValue(
      createDbConfig(new mongoose.Types.ObjectId()),
    );
    mockMcpManager.disconnectUserConnection.mockRejectedValue(new Error('dispose failed'));
    mockRegistryInstance.inspectServerUpdate.mockResolvedValue(updatedConfig);
    mockRegistryInstance.commitDBServerUpdate.mockResolvedValue({
      previous: {},
      next: updatedConfig,
    });
    const res = createRes();

    await updateMCPServerController(
      { user, params: { serverName: 'github' }, body: { config: updatedConfig } },
      res,
    );

    expect(mockRegistryInstance.commitDBServerUpdate).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('retries a transient post-commit fence failure before returning success', async () => {
    const user = await createUser();
    mockRegistryInstance.getStoredServerConfig.mockResolvedValue(
      createDbConfig(new mongoose.Types.ObjectId()),
    );
    mockRegistryInstance.inspectServerUpdate.mockResolvedValue(updatedConfig);
    mockRegistryInstance.commitDBServerUpdate.mockResolvedValue({
      previous: {},
      next: updatedConfig,
    });
    require('~/server/services/Config')
      .invalidateCachedTools.mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Redis MOVED'))
      .mockResolvedValueOnce(undefined);
    const res = createRes();

    await updateMCPServerController(
      { user, params: { serverName: 'github' }, body: { config: updatedConfig } },
      res,
    );

    expect(require('~/server/services/Config').invalidateCachedTools).toHaveBeenCalledTimes(3);
    expect(mockMcpManager.disconnectUserConnection).toHaveBeenCalledWith(user.id, 'github');
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('fences before deletion and fences cross-replica creations before disconnecting', async () => {
    const user = await createUser();
    mockRegistryInstance.getStoredServerConfig.mockResolvedValue(
      createDbConfig(new mongoose.Types.ObjectId()),
    );
    mockRegistryInstance.removeServer.mockResolvedValue(undefined);
    const res = createRes();

    await deleteMCPServerController(
      { user, params: { serverName: 'github' } },
      res,
      mockMaybeUninstallOAuthMCP,
    );

    expect(mockRegistryInstance.getStoredServerConfig).toHaveBeenCalledWith('github');
    const { invalidateCachedTools } = require('~/server/services/Config');
    expect(invalidateCachedTools).toHaveBeenCalledWith({ userId: user.id, serverName: 'github' });
    expect(invalidateCachedTools).toHaveBeenCalledTimes(2);
    expect(mockMcpManager.disconnectUserConnection).toHaveBeenCalledWith(user.id, 'github');
    expect(mockMaybeUninstallOAuthMCP).toHaveBeenCalledWith(
      user.id,
      'mcp_github',
      {
        mcpSettings: {
          allowedDomains: ['https://oauth.example.com'],
          allowedAddresses: null,
        },
      },
      expect.objectContaining({ source: 'user' }),
      { strictRevocation: undefined, retainFence: undefined },
    );
    expect(invalidateCachedTools.mock.invocationCallOrder[0]).toBeLessThan(
      mockRegistryInstance.removeServer.mock.invocationCallOrder[0],
    );
    expect(mockRegistryInstance.removeServer.mock.invocationCallOrder[0]).toBeLessThan(
      invalidateCachedTools.mock.invocationCallOrder[1],
    );
    expect(invalidateCachedTools.mock.invocationCallOrder[1]).toBeLessThan(
      mockMcpManager.disconnectUserConnection.mock.invocationCallOrder[0],
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('cleans credentials created by an authorized shared user during server deletion', async () => {
    const owner = await createUser();
    const sharedUser = await createUser();
    const dbId = new mongoose.Types.ObjectId();
    await grantPermission({
      principalType: PrincipalType.USER,
      principalId: sharedUser.id,
      resourceType: ResourceType.MCPSERVER,
      resourceId: dbId,
      accessRoleId: AccessRoleIds.MCPSERVER_VIEWER,
      grantedBy: owner.id,
    });
    mockRegistryInstance.getStoredServerConfig.mockResolvedValue(createDbConfig(dbId));
    mockRegistryInstance.removeServer.mockResolvedValue(undefined);
    const tokenSnapshot = jest
      .spyOn(mongoose.models.Token, 'distinct')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([new mongoose.Types.ObjectId(sharedUser.id)]);

    try {
      await deleteMCPServerController(
        { user: owner, params: { serverName: 'github' } },
        createRes(),
        mockMaybeUninstallOAuthMCP,
      );

      expect(tokenSnapshot).toHaveBeenCalledTimes(2);
      expect(mockMaybeUninstallOAuthMCP).toHaveBeenCalledWith(
        sharedUser.id,
        'mcp_github',
        expect.any(Object),
        expect.objectContaining({ dbId: dbId.toString() }),
        { strictRevocation: undefined, retainFence: undefined },
      );
      expect(require('~/server/services/Config').invalidateCachedTools).toHaveBeenCalledWith({
        userId: sharedUser.id,
        serverName: 'github',
      });
      expect(mockMcpManager.disconnectUserConnection).toHaveBeenCalledWith(sharedUser.id, 'github');
    } finally {
      tokenSnapshot.mockRestore();
    }
  });

  it('fences a viewer who holds no OAuth token when the server is deleted', async () => {
    const owner = await createUser();
    const viewer = await createUser();
    const dbId = new mongoose.Types.ObjectId();
    await grantPermission({
      principalType: PrincipalType.USER,
      principalId: viewer.id,
      resourceType: ResourceType.MCPSERVER,
      resourceId: dbId,
      accessRoleId: AccessRoleIds.MCPSERVER_VIEWER,
      grantedBy: owner.id,
    });
    mockRegistryInstance.getStoredServerConfig.mockResolvedValue(createDbConfig(dbId));
    mockRegistryInstance.removeServer.mockResolvedValue(undefined);
    const res = createRes();

    await deleteMCPServerController(
      { user: owner, params: { serverName: 'github' } },
      res,
      mockMaybeUninstallOAuthMCP,
    );

    expect(require('~/server/services/Config').invalidateCachedTools).toHaveBeenCalledWith({
      userId: viewer.id,
      serverName: 'github',
    });
    expect(mockMcpManager.disconnectUserConnection).toHaveBeenCalledWith(viewer.id, 'github');
    expect(mockMaybeUninstallOAuthMCP).toHaveBeenCalledWith(
      viewer.id,
      'mcp_github',
      expect.any(Object),
      expect.objectContaining({ dbId: dbId.toString() }),
      { strictRevocation: undefined, retainFence: undefined },
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('does not delete the registry entry when the distributed fence fails', async () => {
    const user = await createUser();
    require('~/server/services/Config').invalidateCachedTools.mockRejectedValue(
      new Error('Redis unavailable'),
    );
    const res = createRes();

    await deleteMCPServerController({ user, params: { serverName: 'github' } }, res);

    expect(mockMcpManager.disconnectUserConnection).not.toHaveBeenCalled();
    expect(mockRegistryInstance.removeServer).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
  });

  it('restores the retained catalog when deletion persistence fails after fencing', async () => {
    const user = await createUser();
    const existingConfig = createDbConfig(new mongoose.Types.ObjectId());
    const retainedTools = { retained: { function: { name: 'retained' } } };
    mockRegistryInstance.getStoredServerConfig.mockResolvedValue(existingConfig);
    mockRegistryInstance.removeServer.mockRejectedValue(new Error('Deletion failed'));
    require('~/server/services/Config').getMCPServerTools.mockResolvedValue(retainedTools);
    const res = createRes();

    await deleteMCPServerController({ user, params: { serverName: 'github' } }, res);

    expect(require('~/server/services/Config').cacheMCPServerTools).toHaveBeenCalledWith({
      userId: user.id,
      serverName: 'github',
      serverConfig: existingConfig,
      serverTools: retainedTools,
      publicationGeneration: 'restored-generation',
    });
    expect(mockMcpManager.disconnectUserConnection).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
  });
});

describe('stored server lookup when a name exists in both config file and database', () => {
  let realRegistry;
  let inspectSpy;

  beforeEach(async () => {
    await mongoose.models.MCPServer.deleteMany({});
    await mongoose.models.MCPName.deleteMany({});
    realRegistry = new MCPServersRegistry(mongoose);
    inspectSpy = jest
      .spyOn(realRegistry, 'inspect')
      .mockImplementation(async (_serverName, config) => ({
        ...config,
        requiresOAuth: config.requiresOAuth ?? false,
      }));
    require('~/config').getMCPServersRegistry.mockReturnValue(realRegistry);
  });

  afterEach(async () => {
    inspectSpy?.mockRestore();
    await realRegistry?.reset();
    require('~/config').getMCPServersRegistry.mockReturnValue(mockRegistryInstance);
  });

  it('reads the stored server when updating a name that also exists in the config file', async () => {
    const owner = await createUser(SystemRoles.USER);
    const manager = await createUser(SystemRoles.USER);
    await SystemGrant.create({
      principalType: PrincipalType.USER,
      principalId: new mongoose.Types.ObjectId(manager.id),
      capability: SystemCapabilities.MANAGE_MCP_SERVERS,
      grantedAt: new Date(),
    });
    const storedConfig = {
      type: 'streamable-http',
      url: 'https://stored.example.com/mcp',
      title: 'Shared Server',
      obo: { scopes: 'api://stored/read' },
    };
    const stored = await realRegistry.addServer('temp', storedConfig, 'DB', owner.id);
    await realRegistry.addServer(
      stored.serverName,
      {
        type: 'streamable-http',
        url: 'https://file.example.com/mcp',
        title: 'File Server',
      },
      'CACHE',
    );

    for (const caller of [owner, manager]) {
      const rejectedRes = createRes();
      await updateMCPServerController(
        {
          user: caller,
          params: { serverName: stored.serverName },
          body: {
            config: {
              type: 'streamable-http',
              url: 'https://changed.example.com/mcp',
              title: 'Shared Server',
            },
          },
        },
        rejectedRes,
      );

      expect(rejectedRes.status).toHaveBeenCalledWith(403);
    }
    const unchanged = await mongoose.models.MCPServer.findById(stored.config.dbId).lean();
    expect(unchanged.config.url).toBe('https://stored.example.com/mcp');
    expect(unchanged.config.obo).toEqual({ scopes: 'api://stored/read' });

    const updatedRes = createRes();
    await updateMCPServerController(
      {
        user: owner,
        params: { serverName: stored.serverName },
        body: {
          config: {
            ...storedConfig,
            title: 'Updated Stored Server',
          },
        },
      },
      updatedRes,
    );

    expect(updatedRes.status).toHaveBeenCalledWith(200);
    expect(require('~/server/services/Config').getMCPServerTools).toHaveBeenCalledWith(
      owner.id,
      stored.serverName,
      expect.objectContaining({
        source: 'user',
        dbId: stored.config.dbId,
        url: 'https://stored.example.com/mcp',
      }),
    );
    const updated = await mongoose.models.MCPServer.findById(stored.config.dbId).lean();
    expect(updated.config.title).toBe('Updated Stored Server');

    const keyed = await realRegistry.addServer(
      'temp',
      {
        type: 'streamable-http',
        url: 'https://keyed.example.com/mcp',
        title: 'Keyed Server',
        apiKey: { source: 'admin', authorization_type: 'bearer', key: 'stored-admin-key' },
      },
      'DB',
      owner.id,
    );
    inspectSpy.mockImplementation(async (_serverName, config) => {
      if (config.apiKey?.source === 'admin' && config.apiKey.key !== 'stored-admin-key') {
        throw new Error('Unauthorized');
      }
      return { ...config, requiresOAuth: config.requiresOAuth ?? false };
    });
    const keyedRes = createRes();
    await updateMCPServerController(
      {
        user: manager,
        params: { serverName: keyed.serverName },
        body: {
          config: {
            type: 'streamable-http',
            url: 'https://keyed.example.com/mcp',
            title: 'Keyed Server Updated',
            apiKey: { source: 'admin', authorization_type: 'bearer' },
          },
        },
      },
      keyedRes,
    );

    expect(keyedRes.status).toHaveBeenCalledWith(200);
    expect(await realRegistry.getStoredServerConfig(keyed.serverName)).toMatchObject({
      title: 'Keyed Server Updated',
      apiKey: expect.objectContaining({ source: 'admin', key: 'stored-admin-key' }),
    });
  });

  it('reads the stored server when deleting a name that also exists in the config file', async () => {
    const owner = await createUser(SystemRoles.USER);
    const viewer = await createUser(SystemRoles.USER);
    const manager = await createUser(SystemRoles.USER);
    await SystemGrant.create({
      principalType: PrincipalType.USER,
      principalId: new mongoose.Types.ObjectId(manager.id),
      capability: SystemCapabilities.MANAGE_MCP_SERVERS,
      grantedAt: new Date(),
    });
    const storedConfig = {
      type: 'streamable-http',
      url: 'https://stored.example.com/mcp',
      title: 'Stored OAuth Server',
      requiresOAuth: true,
      oauth: {
        client_id: 'stored-client',
        authorization_url: 'https://stored.example.com/auth',
        token_url: 'https://stored.example.com/token',
      },
    };
    const stored = await realRegistry.addServer('temp', storedConfig, 'DB', owner.id);
    await grantPermission({
      principalType: PrincipalType.USER,
      principalId: viewer.id,
      resourceType: ResourceType.MCPSERVER,
      resourceId: stored.config.dbId,
      accessRoleId: AccessRoleIds.MCPSERVER_VIEWER,
      grantedBy: owner.id,
    });
    await realRegistry.addServer(
      stored.serverName,
      {
        type: 'streamable-http',
        url: 'https://file.example.com/mcp',
        title: 'File Plain Server',
        requiresOAuth: false,
      },
      'CACHE',
    );

    const res = createRes();
    await deleteMCPServerController(
      { user: manager, params: { serverName: stored.serverName } },
      res,
      mockMaybeUninstallOAuthMCP,
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(await mongoose.models.MCPServer.findById(stored.config.dbId)).toBeNull();
    expect(await realRegistry.getServerConfig(stored.serverName, owner.id)).toMatchObject({
      source: 'yaml',
      title: 'File Plain Server',
    });

    const cacheService = require('~/server/services/Config');
    expect(cacheService.getMCPServerTools).toHaveBeenCalledWith(
      manager.id,
      stored.serverName,
      expect.objectContaining({
        source: 'user',
        dbId: stored.config.dbId,
        url: 'https://stored.example.com/mcp',
      }),
    );
    for (const sharedUserId of [owner.id, viewer.id]) {
      expect(cacheService.invalidateCachedTools).toHaveBeenCalledWith({
        userId: sharedUserId,
        serverName: stored.serverName,
      });
      expect(mockMcpManager.disconnectUserConnection).toHaveBeenCalledWith(
        sharedUserId,
        stored.serverName,
      );
    }
    for (const affectedUserId of [manager.id, owner.id, viewer.id]) {
      expect(mockMaybeUninstallOAuthMCP).toHaveBeenCalledWith(
        affectedUserId,
        `mcp_${stored.serverName}`,
        expect.any(Object),
        expect.objectContaining({
          source: 'user',
          dbId: stored.config.dbId,
          url: 'https://stored.example.com/mcp',
          requiresOAuth: true,
        }),
        { strictRevocation: undefined, retainFence: undefined },
      );
    }

    const auditEntry = await mongoose.models.AuditLog.findOne({
      action: 'mcp_server.deleted',
      'target.id': stored.serverName,
    })
      .sort({ _id: -1 })
      .lean();
    expect(auditEntry).toMatchObject({
      target: {
        type: 'mcp_server',
        id: stored.serverName,
        name: 'Stored OAuth Server',
      },
    });
  });
});
