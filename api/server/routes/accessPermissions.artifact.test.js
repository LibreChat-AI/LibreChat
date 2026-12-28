const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { createArtifactAccess } = require('@librechat/api');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, SystemCapabilities } = require('@librechat/data-schemas');
const {
  Permissions,
  SystemRoles,
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PermissionTypes,
} = require('librechat-data-provider');

/** Only sign-in and the deployment config are replaced; every check and every write is real. */
jest.mock('~/server/middleware/requireJwtAuth', () => (req, _res, next) => {
  req.user = { id: req.headers['x-user'], role: 'USER' };
  next();
});
jest.mock('~/server/middleware/checkBan', () => (_req, _res, next) => next());
jest.mock('~/server/middleware/config/app', () => (req, _res, next) => {
  req.config = {};
  next();
});
jest.mock('~/server/middleware/uaParser', () => (_req, _res, next) => next());

const db = require('~/models');
const { hasCapability } = require('~/server/middleware/roles/capabilities');

const limits = {
  fileSize: 1e6,
  versionSize: 1e6,
  files: 10,
  versions: 10,
  labelled: 5,
  uploads: 5,
};

describe('artifact grants', () => {
  let mongo;
  let app;
  let artifact;
  let owner;
  let manager;
  let stranger;
  const check = createArtifactAccess({ db, hasCapability });

  const addUser = async (name) => {
    const user = await mongoose.models.User.create({
      name,
      email: `${name}@example.com`,
      username: name,
      provider: 'local',
    });
    return user._id.toString();
  };
  const asUser = (id) => ({ id, role: SystemRoles.USER, idOnTheSource: null });
  const path = (id = artifact._id.toString()) => `/api/permissions/${ResourceType.ARTIFACT}/${id}`;
  const share = (by, body) => request(app).put(path()).set('x-user', by).send(body);
  const grantTo = (id, accessRoleId = AccessRoleIds.ARTIFACT_VIEWER) => ({
    updated: [{ type: PrincipalType.USER, id, accessRoleId }],
    removed: [],
    public: false,
  });
  const audits = () => mongoose.models.AuditLog.find({ action: /^acl\./ }).lean();

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
    createModels(mongoose);
    await db.initializeRoles();
    await db.seedDefaultRoles();
    app = express();
    app.use(express.json());
    app.use('/api/permissions', require('./accessPermissions'));
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  beforeEach(async () => {
    [owner, manager, stranger] = await Promise.all(['owner', 'manager', 'stranger'].map(addUser));
    const created = await db.createArtifact(
      {
        author: new mongoose.Types.ObjectId(owner),
        title: 'Quarterly numbers',
        kind: 'html',
        files: [{ path: 'index.html', content: 'private' }],
      },
      limits,
    );
    artifact = created.value.artifact;
    const role = await db.findRoleByIdentifier(AccessRoleIds.ARTIFACT_OWNER);
    await db.grantPermission(
      PrincipalType.USER,
      owner,
      ResourceType.ARTIFACT,
      artifact._id,
      role.permBits,
      owner,
      undefined,
      role._id,
    );
    await db.grantCapability({
      principalType: PrincipalType.USER,
      principalId: manager,
      capability: SystemCapabilities.MANAGE_ARTIFACTS,
    });
  });

  afterEach(async () => {
    const { User, Artifact, AclEntry, SystemGrant, AuditLog } = mongoose.models;
    await Promise.all([User, Artifact, AclEntry, SystemGrant].map((model) => model.deleteMany({})));
    await AuditLog.collection.deleteMany({});
    await db.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.ARTIFACTS]: { [Permissions.SHARE]: false },
    });
  });

  /**
   * A known property, accepted for the first release: management does not open content, but it
   * does cover grants, so a manager can grant themselves access first. The audit log shows it.
   */
  it('lets a manager change grants but not read content without one, and records the grant', async () => {
    const reads = () => check(asUser(manager), artifact._id.toString(), 'content');
    expect(await check(asUser(manager), artifact._id.toString(), 'metadata')).toMatchObject({
      ok: true,
    });
    expect(await reads()).toEqual({ ok: false, error: { code: 'not_found' } });

    expect((await share(manager, grantTo(manager))).status).toBe(200);

    expect(await reads()).toMatchObject({ ok: true });
    expect(await audits()).toEqual([
      expect.objectContaining({
        action: 'acl.granted',
        actor: expect.objectContaining({ id: manager }),
        target: expect.objectContaining({ id: artifact._id.toString() }),
        metadata: expect.objectContaining({ principalId: manager, previousPermBits: 0 }),
      }),
    ]);
  });

  it('refuses grant changes by a user without any grant', async () => {
    expect((await share(stranger, grantTo(stranger))).status).toBe(403);
    expect((await request(app).get(path()).set('x-user', stranger)).status).toBe(403);
    expect(await audits()).toEqual([]);
  });

  it('lets an owner share only when their role allows it', async () => {
    expect((await share(owner, grantTo(stranger))).status).toBe(403);
    await db.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.ARTIFACTS]: { [Permissions.SHARE]: true },
    });
    expect((await share(owner, grantTo(stranger))).status).toBe(200);
    expect(await check(asUser(stranger), artifact._id.toString(), 'content')).toMatchObject({
      ok: true,
    });
    expect(await check(asUser(stranger), artifact._id.toString(), 'edit')).toEqual({
      ok: false,
      error: { code: 'forbidden' },
    });
  });

  it('answers 404 for an artifact that is deleted or never existed', async () => {
    await db.tombstoneArtifact(artifact.artifactId);
    for (const id of [artifact._id.toString(), new mongoose.Types.ObjectId().toString(), 'junk']) {
      expect((await request(app).get(path(id)).set('x-user', owner)).status).toBe(404);
    }
  });
});
