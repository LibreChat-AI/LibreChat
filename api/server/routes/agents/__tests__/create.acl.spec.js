/** The shared jest setup stubs `~/config`; the route must reach the real MCP registry. */
jest.mock('~/config', () => jest.requireActual('~/config'));
jest.mock('~/server/services/Config', () => ({
  ...jest.requireActual('~/server/services/Config'),
  getAppConfig: jest.fn().mockResolvedValue({}),
  getCachedTools: jest.fn().mockResolvedValue({}),
}));

const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MCPServersRegistry } = require('@librechat/api');
const { createModels, createMethods } = require('@librechat/data-schemas');
const { getAppConfig } = require('~/server/services/Config');
const {
  SystemRoles,
  ResourceType,
  PrincipalType,
  AccessRoleIds,
  PermissionBits,
} = require('librechat-data-provider');

describe('POST /agents - owner grants', () => {
  let app;
  let mongoServer;
  let checkPermission;
  let alice;
  let currentUser;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    Object.assign(mongoose.models, createModels(mongoose));
    const methods = createMethods(mongoose);
    await methods.seedDefaultRoles();
    MCPServersRegistry.createInstance(mongoose, null, null);
    ({ checkPermission } = require('~/server/services/PermissionService'));

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = currentUser;
      next();
    });
    app.use('/agents', require('~/server/routes/agents/v1').v1);
  }, 60_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(async () => {
    const { User, Agent, AclEntry, CodeEnvironment } = mongoose.models;
    await Promise.all([
      User.deleteMany({}),
      Agent.deleteMany({}),
      AclEntry.deleteMany({}),
      CodeEnvironment.deleteMany({}),
    ]);
    alice = await User.create({ username: 'alice', email: 'alice@test.com' });
    currentUser = { id: alice._id.toString(), role: SystemRoles.USER };
  });

  it('stores both owner entries against the agent ObjectId and lets the creator manage it', async () => {
    const res = await request(app)
      .post('/agents')
      .send({ name: 'Created', provider: 'openai', model: 'gpt-4o' });

    expect(res.status).toBe(201);
    const agentObjectId = new mongoose.Types.ObjectId(res.body._id);

    const entries = await mongoose.models.AclEntry.find({
      principalType: PrincipalType.USER,
      principalId: alice._id,
    }).lean();
    const byType = Object.fromEntries(entries.map((entry) => [entry.resourceType, entry]));
    expect(Object.keys(byType).sort()).toEqual(
      [ResourceType.AGENT, ResourceType.REMOTE_AGENT].sort(),
    );

    const roles = await mongoose.models.AccessRole.find({
      _id: { $in: entries.map((entry) => entry.roleId) },
    }).lean();
    const roleIds = new Map(roles.map((role) => [role._id.toString(), role.accessRoleId]));
    for (const [resourceType, accessRoleId] of [
      [ResourceType.AGENT, AccessRoleIds.AGENT_OWNER],
      [ResourceType.REMOTE_AGENT, AccessRoleIds.REMOTE_AGENT_OWNER],
    ]) {
      const entry = byType[resourceType];
      expect(entry.resourceId).toBeInstanceOf(mongoose.Types.ObjectId);
      expect(entry.resourceId.equals(agentObjectId)).toBe(true);
      expect(roleIds.get(entry.roleId.toString())).toBe(accessRoleId);
    }

    for (const requiredPermission of [
      PermissionBits.VIEW,
      PermissionBits.EDIT,
      PermissionBits.DELETE,
      PermissionBits.SHARE,
    ]) {
      await expect(
        checkPermission({
          userId: alice._id,
          role: SystemRoles.USER,
          resourceType: ResourceType.AGENT,
          resourceId: agentObjectId,
          requiredPermission,
        }),
      ).resolves.toBe(true);
    }

    const fetched = await request(app).get(`/agents/${res.body.id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.id).toBe(res.body.id);
  });

  it('returns 409 and saves no agent when an attached code environment is being removed', async () => {
    getAppConfig.mockResolvedValue({
      endpoints: {
        agents: {
          statefulCodeSessions: {
            environments: [{ id: 'env-1', type: 'attached', workerId: 'worker-1' }],
          },
        },
      },
    });
    await mongoose.models.CodeEnvironment.create({
      environmentId: 'env-1',
      name: 'Env 1',
      type: 'attached',
      baseURL: 'https://env-1.test',
      controlPlaneId: 'control-plane-1',
      createdBy: alice._id,
      deletionStartedAt: new Date(),
    });

    try {
      const res = await request(app)
        .post('/agents')
        .send({
          name: 'Created',
          provider: 'openai',
          model: 'gpt-4o',
          code_environment_ids: ['env-1'],
        });

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'Code environment is being removed: env-1' });
      expect(await mongoose.models.Agent.countDocuments({})).toBe(0);
    } finally {
      getAppConfig.mockResolvedValue({});
    }
  });
});
