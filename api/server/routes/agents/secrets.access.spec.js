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
  return {
    checkPermission: (args) => acl.checkPermission(args),
    findAccessibleResources: (args) => acl.findAccessibleResources(args),
  };
});

jest.mock('~/server/middleware', () => {
  const loadConfig = (req, _res, next) => next();
  return {
    ...jest.requireActual('~/server/middleware/accessResources/canAccessAgentResource'),
    configMiddleware: loadConfig,
    strictConfigMiddleware: loadConfig,
  };
});

/** What reaches MCP servers starts the whole application, and no secret here is for a server. */
jest.mock('~/server/services/MCP', () => ({
  resolveAllMcpConfigs: jest.fn(async () => ({})),
  userCanUseMCPServers: jest.fn(async () => true),
}));

const db = require('~/models');
const { editors, mine } = require('./secrets');

const value = 'made-up-shop-token';
const body = { hosts: ['api.example.com'], uses: { coding: true } };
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

const url = (name = '') => `/api/agents/${agent.id}/secrets${name}`;
const own = (name = '') => `/api/agents/secrets/mine/${agent.id}${name}`;
const add = () =>
  request(app)
    .post(url())
    .send({ ...body, name: 'SHOP_TOKEN', value });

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
  app.use('/api/agents/secrets/mine', mine);
  app.use('/api/agents/:id/secrets', editors);
}, 30000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  for (const model of ['Agent', 'AclEntry', 'User', 'AgentSecret', 'OwnAgentSecret']) {
    await mongoose.models[model].deleteMany({});
  }
  actor = await mongoose.models.User.create({
    name: 'Made-up Person',
    email: 'person@example.test',
    role: 'USER',
    provider: 'local',
  });
  agent = await db.createAgent({
    id: 'agent_secrets',
    name: 'Made-up Agent',
    provider: 'test',
    model: 'test-model',
    author: new mongoose.Types.ObjectId(),
  });
});

describe('the routes for the secrets of an agent', () => {
  it.each([
    ['nothing', null],
    ['the right to run the agent', PermissionBits.VIEW],
  ])('are closed to a person with %s', async (_name, bits) => {
    if (bits != null) await grant(bits);
    const answers = [
      await request(app).get(url()),
      await add(),
      await request(app)
        .put(url('/SHOP_TOKEN'))
        .send({ ...body, value }),
      await request(app).delete(url('/SHOP_TOKEN')),
    ];
    expect(answers.map(({ status }) => status)).toEqual([403, 403, 403, 403]);
    await expect(mongoose.models.AgentSecret.countDocuments()).resolves.toBe(0);
  });

  it('let an editor add, change, list and remove a secret', async () => {
    await grant(PermissionBits.VIEW | PermissionBits.EDIT);
    expect((await add()).status).toBe(201);
    const changed = await request(app)
      .put(url('/SHOP_TOKEN'))
      .send({ ...body, note: 'Read access is enough' });
    expect(changed.status).toBe(200);
    const listed = await request(app).get(url());
    expect(listed.body.secrets).toEqual([
      expect.objectContaining({
        ...body,
        uses: { coding: true, fields: [] },
        name: 'SHOP_TOKEN',
        note: 'Read access is enough',
      }),
    ]);
    expect(listed.text).not.toContain(value);
    expect(listed.body.audience).toEqual({ public: false, users: 1, groups: 0, roles: 0 });
    expect((await request(app).delete(url('/SHOP_TOKEN'))).status).toBe(204);
    expect((await request(app).get(url())).body.secrets).toEqual([]);
  });
});

describe('the routes for the values of a person', () => {
  const save = () => request(app).put(own('/SHOP_TOKEN')).send({ value, hosts: body.hosts });

  beforeEach(async () => {
    await db.createAgentSecret({
      ...body,
      agentId: agent.id,
      name: 'SHOP_TOKEN',
      value: 'sealed',
      setBy: String(new mongoose.Types.ObjectId()),
    });
  });

  it('are closed to a person who cannot run the agent', async () => {
    const answers = [await request(app).get(own()), await save()];
    expect(answers.map(({ status }) => status)).toEqual([403, 403]);
    await expect(mongoose.models.OwnAgentSecret.countDocuments()).resolves.toBe(0);
  });

  it('let a person who runs the agent save, list and remove a value', async () => {
    await grant(PermissionBits.VIEW);
    expect((await save()).status).toBe(200);
    const listed = await request(app).get('/api/agents/secrets/mine');
    expect(listed.body.secrets).toEqual([
      expect.objectContaining({ agentId: agent.id, name: 'SHOP_TOKEN', hosts: body.hosts }),
    ]);
    expect(listed.text).not.toContain(value);
    expect((await request(app).delete(own('/SHOP_TOKEN'))).status).toBe(204);
    expect((await request(app).get('/api/agents/secrets/mine')).body.secrets).toEqual([]);
  });
});
