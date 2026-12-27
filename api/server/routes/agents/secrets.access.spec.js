const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const {
  PrincipalType,
  PrincipalModel,
  ResourceType,
  PermissionBits,
} = require('librechat-data-provider');

/** The package reads its key while it loads, so a made-up one has to be there before. */
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ??= 'a'.repeat(64);
  process.env.CREDS_IV ??= 'b'.repeat(32);
  return jest.requireActual('@librechat/data-schemas');
});

jest.mock('~/models', () => {
  const mongoose = require('mongoose');
  const { createModels, createMethods } = require('@librechat/data-schemas');
  createModels(mongoose);
  return createMethods(mongoose);
});

jest.mock('~/server/services/PermissionService', () => {
  const mongoose = require('mongoose');
  const { AccessControlService } = require('@librechat/api');
  const acl = new AccessControlService(mongoose);
  return { checkPermission: (args) => acl.checkPermission(args) };
});

jest.mock('~/server/middleware', () => {
  const loadConfig = (req, _res, next) => next();
  return {
    ...jest.requireActual('~/server/middleware/accessResources/canAccessAgentResource'),
    configMiddleware: loadConfig,
    strictConfigMiddleware: loadConfig,
  };
});

/** What reaches MCP servers starts the whole application, and no key here is one for a server. */
jest.mock('~/server/services/MCP', () => ({
  resolveAllMcpConfigs: jest.fn(async () => ({})),
  userCanUseMCPServers: jest.fn(async () => true),
}));
jest.mock('~/server/services/Config/mcp', () => ({ getMCPServerTools: jest.fn() }));
jest.mock('~/server/services/Schedules/mcp', () => ({ readinessDeps: {} }));

const db = require('~/models');
const router = require('./secrets');

const secret = 'made-up-flux-key';
let mongoServer;
let actor;
let agent;
let app;

async function grant(permBits) {
  await mongoose.models.AclEntry.create({
    principalType: PrincipalType.USER,
    principalModel: PrincipalModel.USER,
    principalId: actor._id,
    resourceType: ResourceType.AGENT,
    resourceId: agent._id,
    permBits,
  });
}

const url = (slot = '') => `/api/agents/${agent.id}/secrets${slot}`;
const save = () =>
  request(app)
    .put(url('/flux'))
    .send({ fields: { FLUX_API_KEY: secret } });

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(mongoServer.getUri());
  await db.seedDefaultRoles();
  await db.initializeRoles();
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: String(actor._id), _id: actor._id, role: 'USER' };
    next();
  });
  app.use('/api/agents/:id/secrets', router);
}, 30000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  for (const model of ['Agent', 'AclEntry', 'User', 'AgentSecret']) {
    await mongoose.models[model].deleteMany({});
  }
  actor = await mongoose.models.User.create({
    name: 'Made-up Person',
    email: 'person@example.test',
    role: 'USER',
    provider: 'local',
  });
  agent = await db.createAgent({
    id: 'agent_keys',
    name: 'Made-up Agent',
    provider: 'test',
    model: 'test-model',
    author: new mongoose.Types.ObjectId(),
    tools: ['flux'],
    tool_keys: { flux: 'agent' },
  });
});

describe('the routes for the keys of an agent', () => {
  it.each([
    ['nothing', null],
    ['the right to run the agent', PermissionBits.VIEW],
  ])('are closed to a person with %s', async (_name, bits) => {
    if (bits != null) await grant(bits);
    const answers = [
      await request(app).get(url()),
      await save(),
      await request(app).delete(url('/flux')),
    ];
    expect(answers.map(({ status }) => status)).toEqual([403, 403, 403]);
    expect(JSON.stringify(answers.map(({ body }) => body))).not.toContain('flux');
    await expect(mongoose.models.AgentSecret.countDocuments()).resolves.toBe(0);
  });

  it('let an editor save, list and remove a key', async () => {
    await grant(PermissionBits.VIEW | PermissionBits.EDIT);
    expect((await save()).status).toBe(200);
    const listed = await request(app).get(url());
    expect(listed.body.slots).toEqual([
      expect.objectContaining({
        slot: 'flux',
        attached: true,
        choice: 'agent',
        secret: expect.objectContaining({ fields: ['FLUX_API_KEY'] }),
      }),
    ]);
    expect(listed.text).not.toContain(secret);
    expect(listed.body.audience).toEqual({ public: false, users: 1, groups: 0, roles: 0 });
    expect((await request(app).delete(url('/flux'))).status).toBe(200);
    expect((await request(app).get(url())).body.slots[0]).not.toHaveProperty('secret');
  });
});
