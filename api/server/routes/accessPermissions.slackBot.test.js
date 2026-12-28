const express = require('express');
const request = require('supertest');
const { MongoMemoryServer, MongoMemoryReplSet } = require('mongodb-memory-server');
const {
  SystemRoles,
  ResourceType,
  AccessRoleIds,
  PrincipalType,
} = require('librechat-data-provider');

/** Only sign-in and the deployment config are replaced; every check and every write is real. */
jest.mock('~/server/middleware/requireJwtAuth', () => (req, _res, next) => {
  const tenantId = req.headers['x-tenant'] ?? 'org-a';
  req.user = { id: req.headers['x-user'], role: 'USER', tenantId };
  jest.requireActual('@librechat/data-schemas').tenantStorage.run({ tenantId }, next);
});
jest.mock('~/server/middleware/checkBan', () => (_req, _res, next) => next());
jest.mock('~/server/middleware/config/app', () => (req, _res, next) => {
  req.config = {};
  next();
});
jest.mock('~/server/middleware/uaParser', () => (_req, _res, next) => next());
const mockChannels = { enabled: true, transport: 'webhook', slackApp: { enabled: true } };
jest.mock('~/server/services/Config', () => ({
  ...jest.requireActual('~/server/services/Config'),
  getAppConfig: async () => ({ endpoints: { agents: { channels: mockChannels } } }),
}));

/**
 * A process serves one database, and the database methods remember whether it has transactions,
 * so each topology loads its own modules.
 */
let mongoose;
let db;
let createModels;
let tenantStorage;
let SystemCapabilities;
let createSlackWorkspaceStorage;
let AccessControlService;

function load() {
  jest.resetModules();
  mongoose = require('mongoose');
  ({
    createModels,
    tenantStorage,
    SystemCapabilities,
    createSlackWorkspaceStorage,
  } = require('@librechat/data-schemas'));
  ({ AccessControlService } = require('@librechat/api'));
  db = require('~/models');
}

const { USER, GROUP, ROLE, PUBLIC } = PrincipalType;
const MANAGER = AccessRoleIds.SLACK_BOT_MANAGER;
const scoped = (work) => tenantStorage.run({ tenantId: 'org-a' }, work);

describe.each([
  ['a standalone server', () => MongoMemoryServer.create()],
  ['a replica set', () => MongoMemoryReplSet.create({ replSet: { count: 1 } })],
])('sharing who manages a Slack bot on %s', (kind, start) => {
  /** With transactions a stopped save changes nothing; without, it may only take access away. */
  const atomic = kind === 'a replica set';
  let mongo;
  let app;
  let store;
  let users;
  let group;
  let workspaceId;

  const path = (suffix = workspaceId) => `/api/permissions/${ResourceType.SLACK_BOT}/${suffix}`;
  const read = (by = users.admin, url = path()) => request(app).get(url).set('x-user', by);
  const change = async (body, by = users.admin) => {
    const { revision } = (await read()).body;
    return request(app)
      .put(path())
      .set('x-user', by)
      .send({ revision, updated: [], removed: [], ...body });
  };
  const to = (id, type = USER) => ({ type, id, accessRoleId: MANAGER });
  const manages = (userId) =>
    scoped(async () => (await store.metadata(workspaceId, userId)).canManageBot);
  const names = async () => (await read()).body.principals.map(({ type, id }) => [type, id]);

  const addUser = async (name, tenantId = 'org-a', capabilities = []) => {
    const user = await mongoose.models.User.create({
      name,
      tenantId,
      email: `${name}@example.com`,
      username: name,
      provider: 'local',
      role: SystemRoles.USER,
    });
    const id = user._id.toString();
    for (const capability of capabilities) {
      await tenantStorage.run({ tenantId }, () =>
        db.grantCapability({ principalType: USER, principalId: id, capability, tenantId }),
      );
    }
    return id;
  };

  const connect = async () => {
    const stateHash = new mongoose.Types.ObjectId().toString();
    const installer = users.admin;
    await store.startInstall({
      stateHash,
      userId: installer,
      appId: 'A1',
      clientId: '1.2',
      expiresAt: new Date(Date.now() + 60_000),
    });
    const flow = await store.claimInstall(stateHash, installer, new Date());
    const { workspace } = await store.completeInstall(
      stateHash,
      flow.callbackId,
      {
        appId: 'A1',
        teamId: 'T1',
        teamName: 'Team',
        botUserId: 'U1',
        scopes: [],
        encryptedBotToken: 'token',
      },
      new Date(),
    );
    return workspace.workspaceId;
  };

  beforeAll(async () => {
    load();
    mongo = await start();
    await mongoose.connect(mongo.getUri());
    createModels(mongoose);
    await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
    await db.initializeRoles();
    await db.seedDefaultRoles();
    store = createSlackWorkspaceStorage(mongoose);
    app = express();
    app.use(express.json());
    app.use('/api/permissions', require('./accessPermissions'));
    /* A database and every model's indexes, which a busy machine does not build in 30 s. */
  }, 120_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    mockChannels.maxBotManagers = 50;
    const { User, Group, AclEntry, SystemGrant, SlackWorkspace } = mongoose.models;
    await Promise.all(
      [User, Group, AclEntry, SystemGrant, SlackWorkspace].map((model) =>
        model.collection.deleteMany({}),
      ),
    );
    await mongoose.models.SlackInstallGeneration.collection.deleteMany({});
    await mongoose.models.AuditLog.collection.deleteMany({});
    const { ACCESS_ADMIN, MANAGE_AGENTS } = SystemCapabilities;
    users = {
      admin: await addUser('admin', 'org-a', [ACCESS_ADMIN, MANAGE_AGENTS]),
      agents: await addUser('agents', 'org-a', [MANAGE_AGENTS]),
      listed: await addUser('listed'),
      member: await addUser('member'),
      nobody: await addUser('nobody'),
      elsewhere: await addUser('elsewhere', 'org-b', [ACCESS_ADMIN, MANAGE_AGENTS]),
    };
    const created = await mongoose.models.Group.create({
      name: 'Support',
      tenantId: 'org-a',
      source: 'local',
      memberIds: [users.member],
    });
    group = created._id.toString();
    await scoped(() =>
      store.configureApp(
        { appId: 'A1', clientId: '1.2', encryptedClientSecret: 's', encryptedSigningSecret: 's' },
        users.admin,
      ),
    );
    workspaceId = await scoped(connect);
  });

  it('gives a person, a group, a role and everyone, and takes each away again', async () => {
    const shared = [to(users.listed), to(group, GROUP), to(SystemRoles.ADMIN, ROLE)];
    expect((await change({ updated: shared })).status).toBe(200);
    expect(await names()).toEqual(
      expect.arrayContaining([
        [USER, users.admin],
        [USER, users.listed],
        [GROUP, group],
        [ROLE, SystemRoles.ADMIN],
      ]),
    );
    expect(await manages(users.listed)).toBe(true);
    expect(await manages(users.member)).toBe(true);
    expect(await manages(users.nobody)).toBe(false);

    expect((await change({ public: true, publicAccessRoleId: MANAGER })).status).toBe(200);
    expect((await read()).body.public).toBe(true);
    expect(await manages(users.nobody)).toBe(true);

    const both = await change({
      public: true,
      publicAccessRoleId: MANAGER,
      removed: [{ type: PUBLIC }],
    });
    expect(both.body.results.public).toBe(false);
    expect(await manages(users.nobody)).toBe(false);
    await change({ public: true, publicAccessRoleId: MANAGER });

    expect((await change({ public: false, removed: shared })).status).toBe(200);
    expect(await names()).toEqual([[USER, users.admin]]);
    for (const userId of [users.listed, users.member, users.nobody]) {
      expect(await manages(userId)).toBe(false);
    }
  });

  it.each([false, true])('audits individual grants alongside groups=%s', async (mixed) => {
    const updated = [to(users.listed), ...(mixed ? [to(group, GROUP)] : [])];
    expect((await change({ updated })).status).toBe(200);
    const grants = await mongoose.models.AuditLog.find({
      action: 'acl.granted',
      outcome: 'success',
    }).lean();
    expect(grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          metadata: expect.objectContaining({ principalType: USER, principalId: users.listed }),
        }),
        ...(mixed
          ? [
              expect.objectContaining({
                metadata: expect.objectContaining({ principalType: GROUP, principalId: group }),
              }),
            ]
          : []),
      ]),
    );
  });

  it('refuses individual grants during an audit outage but still lets administrators revoke them', async () => {
    expect((await change({ updated: [to(users.listed)] })).status).toBe(200);
    jest
      .spyOn(mongoose.models.AuditLog, 'create')
      .mockRejectedValue(new Error('audit unavailable'));
    expect((await change({ updated: [to(users.nobody)] })).status).toBe(500);
    expect(await manages(users.nobody)).toBe(false);
    expect((await change({ removed: [to(users.listed)] })).status).toBe(200);
    expect(await manages(users.listed)).toBe(false);
  });

  it('is closed to everyone but a Slack administrator, on every route of the type', async () => {
    await change({ updated: [to(users.listed)] });
    const routes = [
      path(),
      path('roles'),
      path('effective/all'),
      `${path()}/effective`,
      `/api/permissions/slack%42ot/${workspaceId}`,
    ];
    for (const by of [users.listed, users.agents, users.nobody]) {
      for (const url of routes) {
        expect((await read(by, url)).status).toBe(403);
      }
      const { revision } = (await read()).body;
      const put = await request(app)
        .put(path())
        .set('x-user', by)
        .send({ revision, updated: [to(users.nobody)], removed: [] });
      expect(put.status).toBe(403);
    }
    expect(await manages(users.nobody)).toBe(false);
    expect((await read(users.admin, path('roles'))).body).toMatchObject([
      { accessRoleId: MANAGER },
    ]);
  });

  it('shows nothing of a workspace to another organization', async () => {
    const response = await read(users.elsewhere).set('x-tenant', 'org-b');
    expect(response.status).toBe(404);
  });

  it('refuses a save over a change that the sender has not seen', async () => {
    const { revision } = (await read()).body;
    expect((await change({ updated: [to(group, GROUP)] })).status).toBe(200);
    const stale = await request(app)
      .put(path())
      .set('x-user', users.admin)
      .send({ revision, updated: [to(users.listed)], removed: [] });

    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('SLACK_BOT_SHARING_CHANGED');
    expect(await manages(users.listed)).toBe(false);
    expect(await manages(users.member)).toBe(true);
  });

  const state = async () => {
    const { revision, principals, public: everyone } = (await read()).body;
    return { revision, principals: principals.map(({ type, id }) => [type, id]), everyone };
  };
  const can = () => Promise.all([users.listed, users.member, users.nobody].map(manages));

  it.each([
    [
      'before any entry is written',
      () => AccessControlService.prototype,
      'bulkUpdateResourcePermissions',
    ],
    ['before entries are removed', () => mongoose.models.AclEntry, 'deleteMany'],
    ['before people are added', () => mongoose.models.SlackWorkspace, 'updateOne'],
  ])('leaves no more than was chosen after a stop %s', async (point, target, method) => {
    await change({ updated: [to(users.listed), to(group, GROUP)] });
    expect(await can()).toEqual([true, true, false]);
    const real = target()[method];
    let calls = 0;
    jest.spyOn(target(), method).mockImplementation(function (...args) {
      /* The first write of the workspace is the claim; the second adds the people. */
      if (method === 'updateOne' && ++calls < 2) return real.apply(this, args);
      throw new Error('stopped');
    });

    const answer = await change({
      removed: [to(users.listed), to(group, GROUP)],
      updated: [to(users.nobody), to(SystemRoles.USER, ROLE)],
    });
    jest.restoreAllMocks();

    expect(answer.status).toBe(503);
    expect(await can()).toEqual(atomic ? [true, true, false] : [false, false, false]);
    if (!atomic) expect(answer.body.code).toBe('SLACK_BOT_SHARING_INCOMPLETE');
  });

  it('names the audit log for a refused save only when nothing of it stayed', async () => {
    await change({ updated: [to(users.listed)] });
    jest
      .spyOn(mongoose.models.AuditLog, 'create')
      .mockRejectedValue(new Error('audit unavailable'));

    const added = await change({ updated: [to(group, GROUP)] });
    expect(added.body.code).toBe('PERMISSION_AUDIT_UNAVAILABLE');
    expect(await can()).toEqual([true, false, false]);

    const mixed = await change({ updated: [to(group, GROUP)], removed: [to(users.listed)] });
    expect(await can()).toEqual([atomic, false, false]);
    expect(mixed.body.code).toBe(
      atomic ? 'PERMISSION_AUDIT_UNAVAILABLE' : 'SLACK_BOT_SHARING_INCOMPLETE',
    );
  });

  it('lets one of two administrators save at the same moment, and the other change nothing', async () => {
    const { revision } = (await read()).body;
    const save = (updated) =>
      request(app).put(path()).set('x-user', users.admin).send({ revision, updated, removed: [] });
    const [first, second] = await Promise.all([
      save([to(users.listed), to(group, GROUP)]),
      save([to(users.nobody), to(SystemRoles.ADMIN, ROLE)]),
    ]);

    expect([first.status, second.status].sort()).toEqual([200, 409]);
    expect(await can()).toEqual(first.status === 200 ? [true, true, false] : [false, false, true]);
  });

  it('refuses a wrong entry before the first write', async () => {
    await change({ updated: [to(users.listed), to(group, GROUP)] });
    await mongoose.models.User.updateOne(
      { _id: users.nobody },
      { $set: { agentTriggerDeletionStartedAt: new Date() } },
    );
    const before = await state();
    const removed = [to(users.listed), to(group, GROUP)];
    const refused = [
      [{ removed: [...removed, to('not-an-id', GROUP)] }, undefined],
      [{ removed: [...removed, to('   ', ROLE)] }, undefined],
      [
        { removed: [to(users.listed.toUpperCase())], updated: [to(users.listed)] },
        'SLACK_BOT_SHARING_BOTH',
      ],
      [{ removed: [to(' USER ', ROLE)], updated: [to('USER', ROLE)] }, 'SLACK_BOT_SHARING_BOTH'],
      [{ removed, updated: [to(group, GROUP)] }, 'SLACK_BOT_SHARING_BOTH'],
      [{ removed, updated: [to(users.listed)] }, 'SLACK_BOT_SHARING_BOTH'],
      [{ removed, updated: [to(users.nobody)], public: true, publicAccessRoleId: MANAGER }],
      [{ removed, updated: [to(new mongoose.Types.ObjectId().toString(), GROUP)] }],
      [{ removed, updated: [to('NO_SUCH_ROLE', ROLE)] }],
    ];
    for (const [body, code] of refused) {
      const answer = await change(body);
      expect(answer.status).toBe(400);
      expect(answer.body.code).toBe(code);
      expect(await state()).toEqual(before);
    }
  });

  it('drops a held entry that names nothing to remove, and saves on', async () => {
    const stored = mongoose.models.SlackWorkspace.collection;
    await stored.updateOne({ workspaceId }, { $set: { revoking: ['role:   ', 'group:nope'] } });

    expect((await change({ updated: [to(group, GROUP)] })).status).toBe(200);
    expect(await manages(users.member)).toBe(true);
    expect((await stored.findOne({ workspaceId })).revoking).toBeUndefined();
  });

  it('clears what an unfinished save still holds with a save of people alone', async () => {
    await change({ updated: [to(group, GROUP)] });
    const stored = mongoose.models.SlackWorkspace.collection;
    await stored.updateOne({ workspaceId }, { $set: { revoking: [`group:${group}`] } });

    expect((await change({ updated: [to(users.listed)] })).status).toBe(200);

    expect((await stored.findOne({ workspaceId })).revoking).toBeUndefined();
    expect(await mongoose.models.AclEntry.countDocuments({ principalType: GROUP })).toBe(0);
  });

  it('reports a committed save as done while the entries for older servers cannot be written', async () => {
    const { AclEntry, AuditLog } = mongoose.models;
    jest.spyOn(AclEntry, 'insertMany').mockRejectedValue(new Error('unavailable'));

    const answer = await change({ updated: [to(users.listed), to(group, GROUP)] });

    expect(answer.status).toBe(200);
    expect(await can()).toEqual([true, true, false]);
    expect(await AuditLog.countDocuments({ outcome: 'success' })).toBeGreaterThan(0);
    expect(await AuditLog.countDocuments({ outcome: 'failure' })).toBe(0);
  });

  it('says to use a group when the list of single people is full', async () => {
    mockChannels.maxBotManagers = 1;
    const response = await change({ updated: [to(users.listed)] });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('SLACK_BOT_MANAGERS_LIMIT');
    expect((await change({ updated: [to(group, GROUP)] })).status).toBe(200);
    expect((await change({ removed: [to(users.admin)] })).status).toBe(200);
  });

  it('forgets a deleted group and everything of a disconnected workspace', async () => {
    await change({ updated: [to(group, GROUP), to(SystemRoles.ADMIN, ROLE)] });
    await scoped(() =>
      db.deleteAclEntries({
        principalType: GROUP,
        principalId: new mongoose.Types.ObjectId(group),
      }),
    );
    expect(await names()).toEqual([
      [USER, users.admin],
      [ROLE, SystemRoles.ADMIN],
    ]);

    await change({ public: true, publicAccessRoleId: MANAGER });
    await scoped(() => store.disconnect(workspaceId));
    expect((await read()).status).toBe(404);
    expect(await mongoose.models.AclEntry.countDocuments({ principalType: PUBLIC })).toBe(0);
  });
});
