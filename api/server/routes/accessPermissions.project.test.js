const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels, SystemCapabilities } = require('@librechat/data-schemas');
const {
  Permissions,
  SystemRoles,
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PermissionBits,
  PermissionTypes,
} = require('librechat-data-provider');

/** Only sign-in and the deployment config are replaced; every check and every write is real. */
jest.mock('~/server/middleware/requireJwtAuth', () => (req, _res, next) => {
  req.user = { id: req.headers['x-user'], role: 'USER', tenantId: req.headers['x-tenant'] };
  next();
});
jest.mock('~/server/middleware/checkBan', () => (_req, _res, next) => next());
jest.mock('~/server/middleware/config/app', () => (req, _res, next) => {
  req.config = {};
  next();
});
jest.mock('~/server/middleware/uaParser', () => (_req, _res, next) => next());

const db = require('~/models');

const { USER, GROUP, ROLE, PUBLIC } = PrincipalType;
const { PROJECT_VIEWER, PROJECT_EDITOR, PROJECT_OWNER } = AccessRoleIds;

describe('sharing a chat project', () => {
  let mongo;
  let app;
  let projectId;
  let owner;
  let viewer;
  let editor;
  let manager;

  const addUser = async (name) => {
    const user = await mongoose.models.User.create({
      name,
      email: `${name}@example.com`,
      username: name,
      provider: 'local',
      role: SystemRoles.USER,
    });
    return user._id.toString();
  };
  const path = (id = projectId) => `/api/permissions/${ResourceType.PROJECT}/${id}`;
  const read = (by, id) => request(app).get(path(id)).set('x-user', by);
  const change = (by, body, id) => request(app).put(path(id)).set('x-user', by).send(body);
  const to = (id, accessRoleId = PROJECT_VIEWER, type = USER) => ({ type, id, accessRoleId });
  const bits = async (by) =>
    (await request(app).get(`${path()}/effective`).set('x-user', by)).body.permissionBits;
  const chat = (user, conversationId, project = projectId) =>
    mongoose.models.Conversation.create({
      user,
      conversationId,
      title: conversationId,
      endpoint: 'openAI',
      chatProjectId: project,
    });
  const filed = async () =>
    (await mongoose.models.Conversation.find({ chatProjectId: projectId }).lean())
      .map(({ conversationId }) => conversationId)
      .sort();
  const eventually = async (expected) => {
    for (let tries = 0; tries < 50; tries++) {
      if (JSON.stringify(await filed()) === JSON.stringify(expected)) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await filed()).toEqual(expected);
  };
  const audits = () => mongoose.models.AuditLog.find({ action: /^acl\./ }).lean();
  const allow = (permissions) =>
    db.updateAccessPermissions(SystemRoles.USER, { [PermissionTypes.PROJECTS]: permissions });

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
    [owner, viewer, editor, manager] = await Promise.all(
      ['owner', 'viewer', 'editor', 'manager'].map(addUser),
    );
    projectId = (await db.createChatProject(owner, { name: 'Launch' }))._id.toString();
    await db.grantCapability({
      principalType: USER,
      principalId: manager,
      capability: SystemCapabilities.MANAGE_PROJECTS,
    });
    await allow({
      [Permissions.USE]: true,
      [Permissions.SHARE]: true,
      [Permissions.SHARE_GROUPS]: true,
      [Permissions.SHARE_PUBLIC]: true,
    });
  });

  afterEach(async () => {
    const { User, Group, ChatProject, Conversation, AclEntry, SystemGrant, AuditLog } =
      mongoose.models;
    const used = [User, Group, ChatProject, Conversation, AclEntry, SystemGrant];
    await Promise.all(used.map((model) => model.deleteMany({})));
    await AuditLog.collection.deleteMany({});
  });

  it('lets the owner add members, shows the owner first and records the grants', async () => {
    const updated = [to(viewer), to(editor, PROJECT_EDITOR)];
    expect((await change(owner, { updated })).status).toBe(200);

    const { body } = await read(owner);
    expect(body.principals.map(({ id, accessRoleId }) => [id, accessRoleId])).toEqual([
      [owner, PROJECT_OWNER],
      [viewer, PROJECT_VIEWER],
      [editor, PROJECT_EDITOR],
    ]);
    expect(body.principals[0]).toMatchObject({ name: 'owner', email: 'owner@example.com' });
    expect(await bits(owner)).toBe(15);
    expect(await bits(viewer)).toBe(PermissionBits.VIEW);
    expect(await bits(editor)).toBe(PermissionBits.VIEW | PermissionBits.EDIT);
    expect(await bits(manager)).toBe(0);
    expect((await audits()).map(({ action, actor }) => [action, actor.id])).toEqual([
      ['acl.granted', owner],
      ['acl.granted', owner],
    ]);
  });

  it('lets nobody but the owner see or change the members, a manager included', async () => {
    await change(owner, { updated: [to(viewer), to(editor, PROJECT_EDITOR)] });
    for (const [user, status] of [
      [viewer, 403],
      [editor, 403],
      [manager, 404],
    ]) {
      expect((await read(user)).status).toBe(status);
      expect((await change(user, { updated: [to(user, PROJECT_EDITOR)] })).status).toBe(status);
    }
    expect(await bits(manager)).toBe(0);
    expect(await bits(viewer)).toBe(PermissionBits.VIEW);
  });

  it('answers 404 for a project that does not exist', async () => {
    for (const id of [new mongoose.Types.ObjectId().toString(), 'junk']) {
      expect((await read(owner, id)).status).toBe(404);
      expect((await change(owner, { updated: [to(viewer)] }, id)).status).toBe(404);
    }
  });

  it('refuses the owner from another tenant like a stranger', async () => {
    const project = { name: 'Elsewhere', user: owner, tenantId: 'tenant-a' };
    const id = (await mongoose.models.ChatProject.create(project))._id.toString();
    const from = (tenant) => [
      read(owner, id).set('x-tenant', tenant),
      change(owner, { updated: [to(viewer)] }, id).set('x-tenant', tenant),
      change(owner, { removed: [{ type: USER, id: viewer }] }, id).set('x-tenant', tenant),
    ];
    for (const answer of from('tenant-b')) {
      expect((await answer).status).toBe(404);
    }
    expect(await mongoose.models.AclEntry.countDocuments({ resourceId: id })).toBe(0);
    expect((await read(owner, id)).status).toBe(404);
    expect((await from('tenant-a')[0]).status).toBe(200);
  });

  it.each([
    ['may no longer share', { [Permissions.SHARE]: false, [Permissions.SHARE_GROUPS]: false }, 200],
    ['may no longer use projects', { [Permissions.USE]: false }, 403],
  ])('lets an owner whose role %s take access back, not give it', async (_label, off, reading) => {
    await change(owner, {
      updated: [to(viewer), to(editor, PROJECT_EDITOR)],
      public: true,
      publicAccessRoleId: PROJECT_VIEWER,
    });
    await chat(viewer, 'of-viewer');
    await allow({ ...off, [Permissions.SHARE_PUBLIC]: false });
    const remove = { removed: [{ type: USER, id: viewer }] };
    const count = () => mongoose.models.AclEntry.countDocuments({});
    const everyone = { public: true, publicAccessRoleId: PROJECT_VIEWER };

    expect((await change(owner, { updated: [to(manager)] })).status).toBe(403);
    expect((await change(owner, { updated: [to(manager)], ...remove })).status).toBe(403);
    expect((await change(owner, { ...everyone, ...remove })).status).toBe(403);
    expect(await count()).toBe(3);

    expect((await change(viewer, remove)).status).toBe(403);
    expect((await change(owner, { ...remove, public: false })).status).toBe(200);
    expect(await count()).toBe(1);
    await eventually([]);
    expect((await read(owner)).status).toBe(reading);
  });

  it('asks the role for each kind of sharing', async () => {
    const group = await mongoose.models.Group.create({ name: 'Team', source: 'local' });
    const everyone = { public: true, publicAccessRoleId: PROJECT_VIEWER };
    await allow({
      [Permissions.SHARE]: true,
      [Permissions.SHARE_GROUPS]: false,
      [Permissions.SHARE_PUBLIC]: false,
    });
    expect((await change(owner, { updated: [to(viewer)] })).status).toBe(200);
    expect((await change(owner, { updated: [to(group._id, undefined, GROUP)] })).status).toBe(403);
    expect((await change(owner, { updated: [], ...everyone })).status).toBe(403);

    await allow({ [Permissions.SHARE]: false });
    expect((await change(owner, { updated: [to(editor)] })).status).toBe(403);
    expect(await mongoose.models.AclEntry.countDocuments({})).toBe(1);

    await allow({ [Permissions.USE]: false });
    expect((await read(owner)).status).toBe(403);
  });

  it.each([
    ['the owner as a member', () => ({ updated: [to(owner)] }), 'PROJECT_OWNER_FIXED'],
    ['removing the owner', () => ({ removed: [{ type: USER, id: owner }] }), 'PROJECT_OWNER_FIXED'],
    ['a second owner', () => ({ updated: [to(viewer, PROJECT_OWNER)] }), 'PROJECT_ROLE_INVALID'],
    [
      'the role of another resource',
      () => ({ updated: [to(viewer, AccessRoleIds.AGENT_EDITOR)] }),
      'PROJECT_ROLE_INVALID',
    ],
    [
      'everyone as editors',
      () => ({ updated: [], public: true, publicAccessRoleId: PROJECT_EDITOR }),
      'PROJECT_PUBLIC_VIEW_ONLY',
    ],
    [
      'everyone as editors, sent as a member',
      () => ({ updated: [to(null, PROJECT_EDITOR, PUBLIC)] }),
      'PROJECT_PUBLIC_VIEW_ONLY',
    ],
  ])('refuses %s', async (_label, body, code) => {
    const answer = await change(owner, body());
    expect(answer.status).toBe(400);
    expect(answer.body.code).toBe(code);
    expect(await mongoose.models.AclEntry.countDocuments({})).toBe(0);
  });

  it('moves out the chats of a person who lost the project, and nobody else', async () => {
    await change(owner, { updated: [to(viewer), to(editor, PROJECT_EDITOR)] });
    const other = (await db.createChatProject(viewer, { name: 'Own' }))._id.toString();
    await Promise.all([
      chat(owner, 'of-owner'),
      chat(viewer, 'of-viewer'),
      chat(editor, 'of-editor'),
      chat(viewer, 'elsewhere', other),
    ]);

    const answer = await change(owner, { removed: [{ type: USER, id: viewer }] });

    expect(answer.status).toBe(200);
    expect(await filed()).toEqual(['of-editor', 'of-owner']);
    expect(await mongoose.models.Conversation.countDocuments({ user: viewer })).toBe(2);
    expect(await mongoose.models.Conversation.countDocuments({ chatProjectId: other })).toBe(1);
  });

  it('keeps the chats of a person who still has the project through a role', async () => {
    const role = to(SystemRoles.USER, PROJECT_VIEWER, ROLE);
    await change(owner, { updated: [to(viewer), role] });
    await chat(viewer, 'of-viewer');
    await change(owner, { removed: [{ type: USER, id: viewer }] });
    expect(await filed()).toEqual(['of-viewer']);
  });

  it('moves out everybody who had it only through what was taken back', async () => {
    await change(owner, {
      updated: [to(editor, PROJECT_EDITOR)],
      public: true,
      publicAccessRoleId: PROJECT_VIEWER,
    });
    await Promise.all([
      chat(owner, 'of-owner'),
      chat(viewer, 'of-viewer'),
      chat(editor, 'of-editor'),
    ]);
    expect((await change(owner, { updated: [], public: false })).status).toBe(200);
    await eventually(['of-editor', 'of-owner']);
  });

  it('keeps the chats, and the removal, when access cannot be looked up', async () => {
    await change(owner, { updated: [to(viewer)] });
    await chat(viewer, 'of-viewer');
    const lookup = jest.spyOn(mongoose.models.User, 'findById').mockImplementation(() => {
      throw new Error('down');
    });
    const answer = await change(owner, { removed: [{ type: USER, id: viewer }] });
    lookup.mockRestore();
    expect(answer.status).toBe(200);
    expect(await bits(viewer)).toBe(0);
    expect(await filed()).toEqual(['of-viewer']);
  });
});
