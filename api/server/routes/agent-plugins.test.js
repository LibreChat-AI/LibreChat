const JSZip = require('jszip');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { Readable } = require('node:stream');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');
const {
  Permissions,
  SystemRoles,
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PermissionTypes,
} = require('librechat-data-provider');

/** Only sign-in, the deployment config and the disk are replaced; every check is real. */
jest.mock('passport', () => ({
  authenticate: (_strategy, _options, done) => (req) =>
    done(null, { id: req.headers['x-user'], role: 'USER', termsAccepted: true }),
}));
/** Answers everything that is not a browser. */
jest.mock('~/server/middleware/uaParser', () => (_req, _res, next) => next());
let mockLibrary;
jest.mock('~/server/services/Config', () => ({
  ...jest.requireActual('~/server/services/Config'),
  getAppConfig: jest.fn(async () => ({
    fileStrategy: 'local',
    config: { agentPlugins: { library: mockLibrary } },
  })),
}));
const mockFiles = new Map();
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: () => ({
    saveBuffer: async ({ userId, fileName, buffer }) => {
      const filepath = `/uploads/${userId}/${fileName}`;
      mockFiles.set(filepath, buffer);
      return filepath;
    },
    getDownloadStream: async (_req, filepath) => Readable.from([mockFiles.get(filepath)]),
    deleteFile: async (_req, { filepath }) => mockFiles.delete(filepath),
  }),
}));

const db = require('~/models');

const pack = (text = 'Write it well.') => {
  const zip = new JSZip();
  zip.file(
    'plugin.json',
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
      name: 'kit',
    }),
  );
  zip.file(
    'skills/report/SKILL.md',
    `---\nname: report\ndescription: Writes a report\n---\n${text}`,
  );
  return zip.generateAsync({ type: 'nodebuffer' });
};

describe('/api/agent-plugins', () => {
  let mongo;
  let app;
  let owner;
  let reader;

  const call = (method, url, by = owner) => request(app)[method](url).set('x-user', by);
  const upload = (url, file, fields = {}) => {
    const sent = call('post', `/api/agent-plugins${url}`).attach('file', file, 'kit.zip');
    return Object.entries(fields).reduce((form, [name, text]) => form.field(name, text), sent);
  };
  const allow = (permissions) =>
    db.updateAccessPermissions(SystemRoles.USER, { [PermissionTypes.PLUGINS]: permissions });
  const addUser = async (name) => {
    const user = await mongoose.models.User.create({
      name,
      username: name,
      provider: 'local',
      email: `${name}@example.com`,
    });
    return user._id.toString();
  };
  const add = async (file) => {
    const { body } = await upload('/preview', file);
    return upload('', file, { checksum: body.checksum });
  };

  beforeAll(async () => {
    process.env.BAN_VIOLATIONS = 'false';
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    createModels(mongoose);
    /** Sharing takes a lock, which gives up when its indexes are not built in two seconds. */
    await mongoose.models.ResourceLock.createIndexes();
    await db.initializeRoles();
    await db.seedDefaultRoles();
    app = express();
    app.use(express.json());
    app.use('/api/agent-plugins', require('./agent-plugins'));
    app.use('/api/permissions', require('./accessPermissions'));
    [owner, reader] = await Promise.all(['owner', 'reader'].map(addUser));
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  beforeEach(async () => {
    mockLibrary = undefined;
    await allow({ [Permissions.USE]: true, [Permissions.CREATE]: true, [Permissions.SHARE]: true });
  });

  it('is closed for a role until it is allowed', async () => {
    const stored = await db.getRoleByName(SystemRoles.USER);
    expect(stored.permissions[PermissionTypes.PLUGINS]).toBeDefined();
    await allow({ [Permissions.USE]: false, [Permissions.CREATE]: false });
    expect((await call('get', '/api/agent-plugins')).status).toBe(403);
    await allow({ [Permissions.USE]: true });
    expect((await call('get', '/api/agent-plugins')).body).toEqual({ plugins: [] });
    const sent = { address: 'acme/kits' };
    expect((await call('post', '/api/agent-plugins/preview').send(sent)).status).toBe(403);
    expect((await call('post', '/api/agent-plugins').send(sent)).status).toBe(403);
  });

  it('adds an uploaded plugin, shares it, updates it and removes it', async () => {
    const file = await pack();
    const added = await add(file);
    expect(added.status).toBe(201);
    const url = `/api/agent-plugins/${added.body.id}`;
    expect((await call('get', url, reader)).status).toBe(404);

    const viewer = {
      type: PrincipalType.USER,
      id: reader,
      accessRoleId: AccessRoleIds.PLUGIN_VIEWER,
    };
    const grants = `/api/permissions/${ResourceType.PLUGIN}/${added.body.id}`;
    const body = { updated: [viewer], removed: [], public: false };
    expect((await call('put', grants, reader).send(body)).status).toBe(403);
    expect((await call('put', grants).send(body)).status).toBe(200);

    const { plugins } = (await call('get', '/api/agent-plugins', reader)).body;
    expect(plugins).toMatchObject([{ name: 'kit', isOwn: false, owner: 'owner' }]);
    const on = await call('put', `${url}/install`, reader).send({ enabled: true, accept: 1 });
    expect(on.body).toEqual({ enabled: true, version: 1 });
    const { text } = (await call('get', `${url}/skills/report`, reader)).body;
    expect(text).toContain('Write it well.');

    const next = await pack('Write it better.');
    const shown = await upload(`/${added.body.id}/preview`, next);
    expect(shown.body).toMatchObject({ isCurrent: false, added: [] });
    const { checksum } = shown.body;
    const updated = await upload(`/${added.body.id}/versions`, next, { checksum });
    expect(updated.body).toMatchObject({ version: 2, isWaiting: false });

    expect((await call('delete', url, reader)).status).toBe(403);
    expect((await call('delete', url)).status).toBe(204);
    expect((await call('get', url, reader)).status).toBe(404);
    expect((await call('get', grants)).status).toBe(404);

    const { clearPlugins } = require('~/server/services/AgentPlugins');
    await clearPlugins();
    expect(mockFiles.size).toBe(0);
    expect(await mongoose.models.Plugin.countDocuments({})).toBe(0);
  });

  it('refuses a file above the configured size and a second file', async () => {
    mockLibrary = { maxZipBytes: 1024 };
    const large = await upload('/preview', Buffer.alloc(4096));
    expect(large.status).toBe(413);
    expect(large.body).toEqual({ error: { code: 'plugin_too_large' } });
    const file = await pack('x');
    const both = await upload('/preview', file).attach('file', file, 'other.zip');
    expect(both.status).toBe(400);
  });
});
