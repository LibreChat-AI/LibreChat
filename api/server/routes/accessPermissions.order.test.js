const express = require('express');
const request = require('supertest');
const { MongoMemoryServer, MongoMemoryReplSet } = require('mongodb-memory-server');
const {
  SystemRoles,
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PermissionTypes,
} = require('librechat-data-provider');

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (_req, _res, next) => next(),
  checkBan: (_req, _res, next) => next(),
  uaParser: (_req, _res, next) => next(),
  canAccessResource: jest.requireActual('~/server/middleware/accessResources/canAccessResource')
    .canAccessResource,
  configMiddleware: (req, _res, next) => {
    req.config = {};
    next();
  },
}));
jest.mock('~/server/services/Config', () => ({}));
jest.mock('~/models', () => ({ ...jest.requireActual('~/models'), getRoleByName: jest.fn() }));

const backends = [
  ['a single server', () => MongoMemoryServer.create()],
  ['a replica set', () => MongoMemoryReplSet.create({ replSet: { count: 1 } })],
];

describe.each(backends)('sharing changes that wait for each other on %s', (_backend, create) => {
  let mongoose;
  let server;
  let app;
  let db;
  let agent;
  let people;
  let grantPermission;

  beforeAll(async () => {
    /** The service remembers what its database can do, so each database gets its own modules. */
    jest.resetModules();
    mongoose = require('mongoose');
    server = await create();
    await mongoose.connect(server.getUri());
    require('@librechat/data-schemas').createModels(mongoose);
    await Promise.all(
      ['ResourceLock', 'AclEntry', 'AccessRole', 'Agent', 'User', 'AuditLog'].map((name) =>
        mongoose.models[name].createIndexes(),
      ),
    );
    db = require('~/models');
    await db.seedDefaultRoles();
    ({ grantPermission } = require('~/server/services/PermissionService'));
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const user = people[req.headers['x-person']];
      req.user = { ...user.toObject(), id: user._id.toString() };
      next();
    });
    app.use('/api/permissions', require('./accessPermissions'));
  }, 60000);

  afterAll(async () => {
    await mongoose.disconnect();
    await server.stop();
  });

  beforeEach(async () => {
    const { User, AclEntry, Agent } = mongoose.models;
    await Promise.all([User.deleteMany({}), AclEntry.deleteMany({}), Agent.deleteMany({})]);
    db.getRoleByName.mockResolvedValue({
      permissions: { [PermissionTypes.AGENTS]: { USE: true, SHARE: true, SHARE_PUBLIC: true } },
    });
    people = {};
    for (const name of ['first', 'second', 'third', 'admin']) {
      people[name] = await User.create({
        name,
        email: `${name}@example.com`,
        provider: 'local',
        role: name === 'admin' ? SystemRoles.ADMIN : SystemRoles.USER,
      });
    }
    agent = await db.createAgent({
      id: 'agent_order',
      name: 'Agent',
      provider: 'openai',
      model: 'gpt-4',
      author: people.first._id,
    });
    for (const name of ['first', 'second']) {
      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: people[name]._id,
        resourceType: ResourceType.AGENT,
        resourceId: agent._id,
        accessRoleId: AccessRoleIds.AGENT_OWNER,
        grantedBy: people.first._id,
      });
    }
  });

  afterEach(() => jest.restoreAllMocks());

  const change = (person, body) =>
    request(app)
      .put(`/api/permissions/${ResourceType.AGENT}/${agent._id}`)
      .set('x-person', person)
      .send({ updated: [], removed: [], ...body })
      .then((response) => response);
  const idOf = (name) => people[name]._id.toString();
  const add = (name) => ({
    updated: [
      { type: PrincipalType.USER, id: idOf(name), accessRoleId: AccessRoleIds.AGENT_VIEWER },
    ],
  });
  const remove = (name) => ({ removed: [{ type: PrincipalType.USER, id: idOf(name) }] });
  const isShared = async (name) =>
    (await mongoose.models.AclEntry.countDocuments({
      resourceId: agent._id,
      principalId: people[name]._id,
    })) > 0;

  /** The first change removes `second` and is still being saved when the other one arrives. */
  const removeSlowly = async (then) => {
    const { AclEntry } = mongoose.models;
    const write = AclEntry.deleteMany.bind(AclEntry);
    let started;
    const writing = new Promise((resolve) => (started = resolve));
    jest.spyOn(AclEntry, 'deleteMany').mockImplementationOnce(async (...args) => {
      started();
      await new Promise((resolve) => setTimeout(resolve, 500));
      return write(...args);
    });
    const first = change('first', remove('second'));
    await writing;
    const [removal, other] = await Promise.all([first, then()]);
    return { removal, other };
  };

  it('checks the right of a person again when it is their turn', async () => {
    const { removal, other } = await removeSlowly(() => change('second', add('third')));
    expect(removal.status).toBe(200);
    const { status, body } = await change('second', add('third'));
    expect(status).toBe(403);
    expect([other.status, other.body]).toEqual([status, body]);
    expect(await isShared('third')).toBe(false);
  });

  it('saves the change of an administrator, who needs no share of their own', async () => {
    const { removal, other } = await removeSlowly(() => change('admin', add('third')));
    expect([removal.status, other.status]).toEqual([200, 200]);
    expect([await isShared('second'), await isShared('third')]).toEqual([false, true]);
  });

  it('saves the change of a person who still may share', async () => {
    const { removal, other } = await removeSlowly(() => change('first', add('third')));
    expect([removal.status, other.status]).toEqual([200, 200]);
    expect([await isShared('second'), await isShared('third')]).toEqual([false, true]);
  });
});
