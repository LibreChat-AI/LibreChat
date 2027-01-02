const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { randomUUID } = require('node:crypto');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { ErrorController } = require('@librechat/api');
const { createModels } = require('@librechat/data-schemas');
const {
  Permissions,
  SystemRoles,
  ViolationTypes,
  ResourceType,
  AccessRoleIds,
  PermissionTypes,
  exhibitsConfigSchema,
} = require('librechat-data-provider');

/** Only sign-in and the deployment config are replaced; every check and every write is real. */
let mockExhibits;
jest.mock('passport', () => ({
  authenticate: (_strategy, _options, done) => (req) =>
    done(null, { id: req.headers['x-user'], role: 'USER', termsAccepted: true }),
}));
let mockOverridesDown = false;
jest.mock('~/server/services/Config', () => ({
  ...jest.requireActual('~/server/services/Config'),
  /** Like the real one: without its overrides it answers with the base config, unless told not to. */
  getAppConfig: jest.fn(async ({ failClosed } = {}) => {
    if (mockOverridesDown && failClosed) {
      throw new Error('secret detail');
    }
    return { exhibits: mockExhibits, fileStrategy: 'local' };
  }),
}));

/** Who may show artifacts in a frame. Without it no address is given out. */
process.env.DOMAIN_CLIENT = 'https://chat.example.com';

const getLogStores = require('~/cache/getLogStores');
const db = require('~/models');

const page = { title: 'Report', kind: 'html', files: [{ path: 'index.html', content: 'Hi' }] };

const drawing = { size: [800, 600], marks: [{ type: 'pin', box: [500, 500, 0, 0] }] };
const report = {
  renderId: 'one',
  status: 'ok',
  errors: [],
  failedRequests: [],
  violations: [],
};

describe('/api/artifacts', () => {
  let mongo;
  let app;
  let user;
  let commands;

  const call = (method, url = '', body) =>
    request(app)[method](`/api/artifacts${url}`).set('x-user', user).send(body);
  const allow = (permissions) =>
    db.updateAccessPermissions(SystemRoles.USER, { [PermissionTypes.ARTIFACTS]: permissions });

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { monitorCommands: true });
    createModels(mongoose);
    await db.initializeRoles();
    await db.seedDefaultRoles();
    /** Index builds run in the background and would show up among a request's commands. */
    await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
    mongoose.connection
      .getClient()
      .on('commandStarted', ({ command, commandName }) =>
        commands.push(`${commandName} ${command[commandName]}`),
      );
    app = express();
    app.use(express.json());
    app.use('/api/artifacts', require('./exhibits'));
    app.use(ErrorController);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  beforeEach(async () => {
    commands = [];
    mockOverridesDown = false;
    process.env.BAN_VIOLATIONS = 'false';
    user = new mongoose.Types.ObjectId().toString();
    mockExhibits = exhibitsConfigSchema.parse({ enabled: true });
    await allow({ [Permissions.USE]: true, [Permissions.CREATE]: true });
  });

  it('is off by default, and then answers every route without one database query', async () => {
    const { url } = await call('post', '', page).then(({ body }) => ({
      url: `/${body.artifact.artifactId}`,
    }));
    const routes = [
      ['get', ''],
      ['post', '', page],
      ['get', url],
      ['patch', url, { expectedRevision: 1, title: 'Other' }],
      ['delete', url],
      ['get', `${url}/archive`],
      ['post', `${url}/archive`],
      ['delete', `${url}/archive`],
      ['get', `${url}/versions`],
      ['post', `${url}/versions`, { baseVersion: 1 }],
      ['get', `${url}/versions/1`],
      ['get', `${url}/versions/1/view`],
      ['patch', `${url}/versions/1`, { label: 'Final' }],
      ['post', `${url}/versions/1/report`, report],
      ['post', `${url}/versions/1/markup`, drawing],
      ['get', `${url}/versions/1/records?viewer=${user}`],
      ['post', `${url}/versions/1/records?viewer=${user}`, {}],
      ['get', `${url}/versions/1/files/index.html`],
      ['get', `${url}/versions/1/consent`],
      ['post', `${url}/versions/1/consent`, { stamp: 'a', allow: [] }],
      ['post', `${url}/versions/1/calls`, { calls: [{ name: 'sales' }] }],
    ];
    for (const exhibits of [undefined, exhibitsConfigSchema.parse({})]) {
      mockExhibits = exhibits;
      commands = [];
      for (const [method, path, body] of routes) {
        const response = await call(method, path, body);
        expect(response.status).toBe(404);
        expect(response.body).toEqual({ error: { code: 'not_found' } });
      }
      expect(commands).toEqual([]);
    }
  });

  it('lets people take back consent when they may use nothing of it any more', async () => {
    const { body } = await call('post', '', page);
    const { artifactId } = body.artifact;
    const expiresAt = new Date(Date.now() + 60_000);
    const answers = [{ page: 'one', calls: [], expiresAt }];
    await db.saveArtifactConsent({ artifactId, user, answers, revision: null });
    mockExhibits = undefined;
    await allow({ [Permissions.USE]: false });
    const response = await call('delete', `/${artifactId}/consent`);
    expect([response.status, response.body]).toEqual([200, { withdrawn: true }]);
    expect(await db.getArtifactConsent({ artifactId, user })).toBeNull();
  });

  it('refuses a banned account on every route, before anything is looked up or written', async () => {
    const { body } = await call('post', '', page);
    const url = `/${body.artifact.artifactId}`;
    process.env.BAN_VIOLATIONS = 'true';
    expect((await call('get', url)).status).toBe(200);
    await getLogStores(ViolationTypes.BAN).set(user, { expiresAt: Date.now() + 60_000 });
    commands = [];
    for (const [method, path, sent] of [
      ['get', ''],
      ['post', '', page],
      ['get', `${url}/versions/1/view`],
      ['get', `${url}/versions/1/files/index.html`],
      ['get', `${url}/versions/1/records?viewer=${user}`],
      ['post', `${url}/versions/1/records?viewer=${user}`, {}],
      ['post', `${url}/versions`, { baseVersion: 1 }],
      ['delete', url],
    ]) {
      expect((await call(method, path, sent)).status).toBe(403);
    }
    expect(commands.filter((command) => / (artifact|aclentries)/.test(command))).toEqual([]);
  });

  it('refuses a request when the overrides that could switch it off cannot be read', async () => {
    mockOverridesDown = true;
    for (const [method, body] of [['get'], ['post', page]]) {
      const response = await call(method, '', body);
      expect(response.status).toBe(500);
      expect(response.text).not.toContain('secret detail');
    }
    expect(await mongoose.models.Artifact.countDocuments({ author: user })).toBe(0);
  });

  it('creates an artifact its creator owns and serves its file', async () => {
    const created = await call('post', '', page);
    expect(created.status).toBe(201);
    const { _id, artifactId } = created.body.artifact;
    const role = await db.findRoleByIdentifier(AccessRoleIds.ARTIFACT_OWNER);
    const grants = await mongoose.models.AclEntry.find({ resourceId: _id }).lean();
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      resourceType: ResourceType.ARTIFACT,
      permBits: role.permBits,
      roleId: role._id,
    });
    expect(grants[0].principalId.toString()).toBe(user);
    const file = await call('get', `/${artifactId}/versions/1/files/index.html`);
    expect(file.body.toString()).toBe('Hi');
  });

  it('gives the address of a version only to people who may read it', async () => {
    const origin = { url: 'https://artifacts.example.com' };
    const url = `/${(await call('post', '', page)).body.artifact.artifactId}/versions`;
    const unavailable = await call('get', `${url}/1/view`);
    expect(unavailable.status).toBe(503);
    expect(unavailable.body).toEqual({ error: { code: 'view_unavailable' } });

    mockExhibits = exhibitsConfigSchema.parse({ enabled: true, origin });
    const { status, headers, body } = await call('get', `${url}/1/view`);
    expect(status).toBe(200);
    expect(headers['cache-control']).toBe('no-store');
    expect(body.url).toMatch(
      /^https:\/\/artifacts\.example\.com\/exhibit\/[\w-]+\.[\w-]{43}\/view$/,
    );
    expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(body).toMatchObject({ artifact: { title: 'Report' }, version: { number: 1 } });
    expect((await call('get', `${url}/2/view`)).status).toBe(404);

    const owner = user;
    user = new mongoose.Types.ObjectId().toString();
    const refused = await call('get', `${url}/1/view`);
    expect(refused.status).toBe(404);
    expect(refused.text).not.toContain('exhibit/');
    user = owner;
    await allow({ [Permissions.USE]: false, [Permissions.CREATE]: true });
    expect((await call('get', `${url}/1/view`)).status).toBe(403);
  });

  it('limits record changes per person, independently of reads and uploads', async () => {
    const records = { enabled: true, maxPerMinute: 1 };
    mockExhibits = exhibitsConfigSchema.parse({ enabled: true, records });
    const make = async () => {
      const { body } = await call('post', '', { ...page, records: true }).expect(201);
      return `/${body.artifact.artifactId}/versions/1/records?viewer=${user}`;
    };
    const change = { action: 'add', id: randomUUID(), values: { shipment: 'A' } };
    const first = await make();
    await call('get', first).expect(200);
    await call('post', first, change).expect(200);
    const second = await make();
    await call('post', second, change).expect(429, { error: { code: 'too_many_record_changes' } });
    expect((await call('get', second)).body.rows).toEqual([]);
    user = new mongoose.Types.ObjectId().toString();
    await call('post', await make(), change).expect(200);
  });

  it('takes as many drawings in a minute as the settings say', async () => {
    const markup = { enabled: true, maxPerMinute: 2 };
    mockExhibits = exhibitsConfigSchema.parse({ enabled: true, markup });
    const { body } = await call('post', '', page);
    const url = `/${body.artifact.artifactId}/versions/1/markup`;
    const answers = [];
    for (let i = 0; i < 3; i++) {
      answers.push(await call('post', url, drawing));
    }
    expect(answers.map(({ status }) => status)).toEqual([201, 201, 429]);
    expect(answers[2].body).toEqual({ error: { code: 'too_many_markups' } });
  });

  it('takes a number of reports in a minute that the settings decide, for each person', async () => {
    mockExhibits = exhibitsConfigSchema.parse({ enabled: true, reports: { maxPerMinute: 2 } });
    const send = async () => {
      const { body } = await call('post', '', page);
      const url = `/${body.artifact.artifactId}/versions/1/report`;
      const sent = [await call('post', url, report), await call('post', url, report)];
      return [...sent, await call('post', url, report)];
    };
    for (let person = 0; person < 2; person++) {
      const answers = await send();
      expect(answers.map(({ status }) => status)).toEqual([204, 204, 429]);
      expect(answers[2].body).toEqual({ error: { code: 'too_many_reports' } });
      user = new mongoose.Types.ObjectId().toString();
    }
  });

  it('needs the role permission to use artifacts, and a second one only to create them', async () => {
    const url = `/${(await call('post', '', page)).body.artifact.artifactId}`;
    const publish = () => call('post', `${url}/versions`, { baseVersion: 1, title: 'Second' });

    await allow({ [Permissions.USE]: true, [Permissions.CREATE]: false });
    expect((await call('post', '', page)).status).toBe(403);
    expect((await publish()).status).toBe(201);

    await allow({ [Permissions.USE]: false, [Permissions.CREATE]: true });
    for (const [method, path, body] of [
      ['get', ''],
      ['get', url],
      ['post', '', page],
      ['delete', url],
    ]) {
      expect((await call(method, path, body)).status).toBe(403);
    }
  });
});
