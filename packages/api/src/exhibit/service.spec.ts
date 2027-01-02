import os from 'node:os';
import path from 'node:path';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { promises as fs, createReadStream } from 'node:fs';
import {
  SystemCapabilities,
  tenantStorage,
  createMethods,
  createModels,
  AppService,
  logger,
} from '@librechat/data-schemas';
import {
  FileSources,
  SystemRoles,
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  exhibitsConfigSchema,
} from 'librechat-data-provider';
import type { FiltersConfig, TArtifactDetail, TArtifactFileInput } from 'librechat-data-provider';
import type { AllMethods, AppConfig } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';
import type {
  ArtifactCaller,
  ArtifactOutcome,
  ArtifactService,
  ArtifactServiceDeps,
} from './service';
import type { HasCapabilityFn } from '~/middleware/capabilities';
import type { ArtifactStorageStrategy } from './store';
import type { ArtifactBuilder } from './builder';
import type { ViewLinks } from './origin';
import { createArtifactService, exhibitCapabilities } from './service';
import { ContentFilterError } from '~/middleware/contentFilter';
import { createArtifactHandlers } from './handlers';
import { createArtifactAccess } from './access';
import { createArtifactStore } from './store';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe]);
const KB = 1024;
const notFound = { error: { code: 'not_found' } };
const forbidden = { error: { code: 'forbidden' } };

let root: string;
let server: MongoMemoryServer;
let db: AllMethods;
let service: ArtifactService;
let app: express.Express;
let config: AppConfig;
let settings: Record<string, unknown>;
let filters: FiltersConfig | undefined;
let grantPermission: jest.Mock<
  Promise<unknown>,
  Parameters<ArtifactServiceDeps['grantPermission']>
>;

const managers = new Set<string>();
const linked = new Set<string>();
let sharing = true;
/** The program of the Code API, reduced to a script that holds its sources. */
const build = jest.fn<ReturnType<ArtifactBuilder['build']>, Parameters<ArtifactBuilder['build']>>(
  async (_caller, { files }) => ({
    ok: true,
    value: {
      toolchain: 'tools-1',
      files: [
        { path: 'index.html', content: '<div id="root"></div>' },
        { path: 'index.js', content: files.map(({ path, content }) => path + content).join('|') },
        ...files.filter(({ content }) => typeof content !== 'string'),
      ],
    },
  }),
);
const errors = jest.fn();
const links = jest.fn<ReturnType<ViewLinks>, Parameters<ViewLinks>>(({ artifactId, version }) => ({
  url: `https://view.example/${artifactId}/${version}`,
  expiresAt: new Date('2027-01-01'),
}));
const onDisk = (filepath: string) => path.join(root, filepath.replace('/uploads/', ''));

/** The local file strategy, reduced to what a store needs, on a real directory. */
const disk = {
  saveBuffer: jest.fn(async ({ userId, fileName, buffer }) => {
    await fs.mkdir(path.join(root, userId), { recursive: true });
    await fs.writeFile(path.join(root, userId, fileName), buffer);
    return `/uploads/${userId}/${fileName}`;
  }),
  getDownloadStream: jest.fn(async (_req, filepath) => createReadStream(onDisk(filepath))),
  deleteFile: jest.fn(async (_req, { filepath }) => fs.rm(onDisk(filepath), { force: true })),
} satisfies ArtifactStorageStrategy;

async function grant(
  userId: string,
  resourceId: string,
  accessRoleId: AccessRoleIds,
  expiredAt?: Date,
): Promise<void> {
  const role = await db.findRoleByIdentifier(accessRoleId);
  if (!role) {
    throw new Error(`${accessRoleId} was not seeded`);
  }
  await db.grantPermission(
    PrincipalType.USER,
    userId,
    ResourceType.ARTIFACT,
    resourceId,
    role.permBits,
    userId,
    undefined,
    role._id,
    expiredAt,
  );
}

beforeAll(async () => {
  logger.silent = true;
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'exhibit-'));
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  db = createMethods(mongoose);
  config = await AppService({ config: {} });
  grantPermission = jest.fn(({ principalId, resourceId, accessRoleId }) =>
    grant(principalId, resourceId, accessRoleId),
  );
  const hasCapability: HasCapabilityFn = async ({ id }, capability) =>
    capability === SystemCapabilities.MANAGE_ARTIFACTS && managers.has(id);
  service = createArtifactService({
    db,
    hasCapability,
    grantPermission,
    logger: { error: errors },
    store: createArtifactStore({
      getFileStrategy: () => FileSources.local,
      getStrategyFunctions: () => disk,
    }),
    check: createArtifactAccess({ db, hasCapability }),
    builder: { build },
    chats: { waiting: async () => 'no' },
    links: {
      enabled: () => sharing,
      among: async (asked) =>
        new Set(asked.map(({ artifactId }) => artifactId).filter((id) => linked.has(id))),
    },
  });
  const { requireEnabled, ...handlers } = createArtifactHandlers({
    logger: { error: errors },
    links,
    service,
  });

  /** What the route's middleware does before a handler runs: sign-in, tenant, settings, switch. */
  type Run = (typeof handlers)['get'];
  const on =
    (run: Run): RequestHandler =>
    (req, res) => {
      const tenantId = req.get('x-tenant');
      const id = req.get('x-user') ?? '';
      const exhibits = exhibitsConfigSchema.parse({ enabled: true, ...settings });
      const ready = Object.assign(req, {
        user: { id, role: SystemRoles.USER, tenantId, idOnTheSource: null },
        config: { ...config, exhibits, filters },
      });
      const start = () => requireEnabled(ready, res, () => void run(ready, res));
      return tenantId ? tenantStorage.run({ tenantId }, start) : start();
    };

  const router = express.Router();
  router.get('/', on(handlers.list));
  router.post('/', on(handlers.create));
  router.get('/:id', on(handlers.get));
  router.patch('/:id', on(handlers.update));
  router.delete('/:id', on(handlers.remove));
  router.post('/:id/copy', on(handlers.copy));
  router.get('/:id/archive', on(handlers.exposure));
  router.post('/:id/archive', on(handlers.archive));
  router.delete('/:id/archive', on(handlers.unarchive));
  router.get('/:id/versions', on(handlers.listVersions));
  router.post('/:id/versions', on(handlers.publish));
  router.get('/:id/versions/:number', on(handlers.getVersion));
  router.get('/:id/versions/:number/view', on(handlers.view));
  router.patch('/:id/versions/:number', on(handlers.label));
  router.post('/:id/versions/:number/report', on(handlers.report));
  router.post('/:id/versions/:number/markup', on(handlers.markup));
  router.post('/:id/versions/:number/notes', on(handlers.keepNotes));
  router.get('/:id/versions/:number/records', on(handlers.listRecords));
  router.post('/:id/versions/:number/records', on(handlers.changeRecord));
  router.get('/:id/notes', on(handlers.listNotes));
  router.put('/:id/note-names', on(handlers.nameNotes));
  router.delete('/:id/notes/:noteId', on(handlers.removeNote));
  router.get('/:id/versions/:number/files/*path', on(handlers.getFile));
  app = express();
  app.use(express.json({ limit: '3mb' }));
  app.use('/a', router);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
  await fs.rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  settings = {};
  filters = undefined;
  managers.clear();
  linked.clear();
  sharing = true;
  jest.clearAllMocks();
  await mongoose.connection.dropDatabase();
  await db.seedDefaultRoles();
});

type Method = 'get' | 'post' | 'patch' | 'delete' | 'put';
const newUser = () => new mongoose.Types.ObjectId().toString();
const call = (user: string, method: Method, url = '', body?: object, tenant?: string) => {
  const sent = request(app)[method](`/a${url}`).set('x-user', user);
  if (url.includes('/records')) {
    sent.query({ viewer: user });
  }
  if (tenant) {
    sent.set('x-tenant', tenant);
  }
  return body ? sent.send(body) : sent;
};
const text = (name: string, content = name): TArtifactFileInput => ({ path: name, content });
const page = (files = [text('index.html', '<h1>Hi</h1>')]) => ({
  title: 'Report',
  kind: 'html',
  files,
});

async function create(user: string, body: object = page(), tenant?: string) {
  const response = await call(user, 'post', '', body, tenant);
  expect(response.status).toBe(201);
  const detail: TArtifactDetail = response.body;
  return { ...detail, url: `/${detail.artifact.artifactId}` };
}

describe('what a signed-in client is told', () => {
  it('advertises the refresh period only when both records and the library are enabled', () => {
    const told = (exhibits: object) =>
      exhibitCapabilities({ ...config, exhibits: exhibitsConfigSchema.parse(exhibits) })
        .exhibitsRecords;
    expect(told({ enabled: true })).toBeUndefined();
    expect(told({ enabled: false, records: { enabled: true } })).toBeUndefined();
    expect(told({ enabled: true, records: { enabled: true } })).toEqual({ refreshSeconds: 5 });
    expect(told({ enabled: true, records: { enabled: true, refreshSeconds: 10 } })).toEqual({
      refreshSeconds: 10,
    });
    for (const records of [
      { maxRows: 1001 },
      { maxRowBytes: 8193 },
      { maxPerMinute: 0 },
      { refreshSeconds: 0 },
    ]) {
      expect(exhibitsConfigSchema.safeParse({ records }).success).toBe(false);
    }
  });

  it('hears of drawing only where that is on', () => {
    const told = (exhibits: object) =>
      exhibitCapabilities({ ...config, exhibits: exhibitsConfigSchema.parse(exhibits) })
        .exhibitsMarkup;
    expect(told({ enabled: true })).toBeUndefined();
    expect(told({ enabled: true, markup: { enabled: true } })).toBe(true);
    expect(told({ enabled: false, markup: { enabled: true } })).toBeUndefined();
  });

  it('hears of kept notes only where drawing is on as well', () => {
    const told = (markup: object) =>
      exhibitCapabilities({
        ...config,
        exhibits: exhibitsConfigSchema.parse({ enabled: true, markup }),
      }).exhibitsNotes;
    expect(told({ enabled: true })).toBeUndefined();
    expect(told({ keep: true })).toBeUndefined();
    expect(told({ enabled: true, keep: true })).toBe(true);
  });

  it('has limits for kept notes that a deployment can raise only so far', () => {
    const { markup } = exhibitsConfigSchema.shape;
    expect(markup.parse(undefined)).toMatchObject({ maxNotes: 500, maxNotesPerPerson: 100 });
    expect(markup.parse({ keep: true })).toMatchObject({ maxNotes: 500, maxNotesPerPerson: 100 });
    const isTaken = (limits: object) => markup.safeParse(limits).success;
    expect(isTaken({ maxNotes: 2_000, maxNotesPerPerson: 500 })).toBe(true);
    expect([isTaken({ maxNotes: 2_001 }), isTaken({ maxNotesPerPerson: 501 })]).toEqual([
      false,
      false,
    ]);
  });

  it('has what the browser goes by for live data, only while that is on', () => {
    const told = (live: object) =>
      exhibitCapabilities({
        ...config,
        exhibits: exhibitsConfigSchema.parse({ enabled: true, live }),
      }).exhibitsLive;
    expect(told({ enabled: false, cacheSeconds: 5 })).toBeUndefined();
    expect(told({ enabled: true })).toEqual({ cacheSeconds: 60, minRefreshSeconds: 60 });
    expect(told({ enabled: true, cacheSeconds: 0, minRefreshSeconds: 30 })).toEqual({
      cacheSeconds: 0,
      minRefreshSeconds: 30,
    });
  });

  it('gives the largest file in bytes with the library, and nothing without it', () => {
    const on = (settings: object): AppConfig => ({
      ...config,
      exhibits: exhibitsConfigSchema.parse(settings),
    });
    expect(exhibitCapabilities(on({ enabled: true, fileSizeLimit: 0.5 }))).toEqual({
      exhibitsEnabled: true,
      exhibitsFileSizeLimit: 524_288,
    });
    expect(exhibitCapabilities(on({ enabled: true }))).toEqual({
      exhibitsEnabled: true,
      exhibitsFileSizeLimit: 2 * 1024 * 1024,
    });
    expect(exhibitCapabilities(on({ enabled: false, fileSizeLimit: 5 }))).toEqual({
      exhibitsEnabled: false,
    });
  });
});

describe('shared records', () => {
  const owner = newUser();
  const dashboard = { ...page(), records: true };
  const add = (shipment: string) => ({
    action: 'add',
    id: randomUUID(),
    values: { shipment, sent: true, quantity: 2 },
  });

  beforeEach(() => {
    settings.records = { enabled: true };
  });

  it('requires both the deployment setting and a new page that requests records', async () => {
    const { url } = await create(owner);
    expect((await call(owner, 'get', `${url}/versions/1/records`)).status).toBe(404);
    const made = await create(owner, dashboard);
    expect(made.artifact).toMatchObject({ isLive: true, records: true });
    expect(made.version.live).toEqual({ calls: {} });
    settings.records = {};
    expect((await call(owner, 'post', '', dashboard)).status).toBe(403);
    const path = `${made.url}/versions/1/records`;
    expect((await call(owner, 'get', path)).status).toBe(403);
    expect((await call(owner, 'post', path, add('A'))).status).toBe(403);
  });

  it('lets contributors append, keeps design separate and rechecks every reader', async () => {
    const { url, artifact } = await create(owner, dashboard);
    const path = `${url}/versions/1/records`;
    const [viewer, contributor, editor, manager] = [newUser(), newUser(), newUser(), newUser()];
    managers.add(manager);
    await request(app).get(`/a${path}`).set('x-user', owner).query({ viewer: editor }).expect(403);
    await grant(viewer, artifact._id, AccessRoleIds.ARTIFACT_VIEWER);
    await grant(contributor, artifact._id, AccessRoleIds.ARTIFACT_CONTRIBUTOR);
    await grant(editor, artifact._id, AccessRoleIds.ARTIFACT_EDITOR);
    expect((await call(manager, 'get', path)).status).toBe(404);
    expect((await call(viewer, 'post', path, add('A'))).status).toBe(403);
    expect(
      (await call(contributor, 'post', `${url}/versions`, { baseVersion: 1, ...page() })).status,
    ).toBe(403);
    const change = add('Shipment #42');
    expect((await call(contributor, 'post', path, change)).status).toBe(200);
    expect((await call(contributor, 'post', path, change)).status).toBe(200);
    const seen = await call(viewer, 'get', path);
    expect(seen.headers['cache-control']).toBe('no-store');
    expect(seen.body).toMatchObject({
      canAdd: false,
      canEdit: false,
      rows: [{ id: change.id, values: change.values }],
    });
    const same = `${path}?since=${seen.body.revision}`;
    expect((await call(contributor, 'get', same)).body).toEqual({
      revision: seen.body.revision,
      canAdd: true,
      canEdit: false,
    });
    const row = seen.body.rows[0];
    const remove = { action: 'remove', id: row.id, revision: row.revision };
    expect((await call(contributor, 'post', path, remove)).status).toBe(403);
    expect((await call(contributor, 'post', path, { action: 'replace', ...row })).status).toBe(403);
    expect((await call(editor, 'post', path, remove)).status).toBe(200);
    expect((await call(viewer, 'get', same)).body.rows).toEqual([]);
    const revoked = await db.revokePermission({
      principalType: PrincipalType.USER,
      principalId: viewer,
      resourceId: artifact._id,
      resourceType: ResourceType.ARTIFACT,
    });
    expect(revoked).toBe(1);
    expect((await call(viewer, 'get', same)).status).toBe(404);
  });

  it('keeps external calls, embeds and outbound links out of the records page', async () => {
    settings.live = { enabled: true };
    settings.embeds = { enabled: true };
    const live = { calls: { sales: { server: 'warehouse', tool: 'sales' } } };
    const embeds = { other: { artifact: 'artifact_other', version: 1 } };
    const files = [text('index.html', '<a href="https://example.com/shop">Shop</a>')];
    const { url, artifact } = await create(owner, { ...dashboard, files });
    for (const extra of [{ live }, { embeds }]) {
      await call(owner, 'post', '', { ...dashboard, ...extra }).expect(400, {
        error: { code: 'invalid_request' },
      });
      await call(owner, 'post', `${url}/versions`, { baseVersion: 1, ...extra }).expect(400, {
        error: { code: 'invalid_request' },
      });
    }
    const served = await db.getServedArtifact({ artifactId: artifact.artifactId, version: 1 });
    expect(served?.live?.links).toEqual([]);
  });

  it('applies file content rules to shared data before saving it', async () => {
    const { url } = await create(owner, dashboard);
    const path = `${url}/versions/1/records`;
    filters = { files: rule };
    const blocked = await call(owner, 'post', path, add(secret));
    expect(blocked.status).toBe(400);
    expect(blocked.body).toMatchObject({
      error: 'content_filter_block',
      source: 'file',
      field: 'content',
    });
    expect(blocked.text).not.toContain(secret);
    expect((await call(owner, 'get', path)).body.rows).toEqual([]);
  });

  it('distinguishes failed reads and writes from empty data without disclosing entries', async () => {
    const { url } = await create(owner, dashboard);
    const path = `${url}/versions/1/records`;
    const failure = new Error('PRIVATE shipment');
    const response = { error: { code: 'server_error' } };
    jest.spyOn(db, 'getArtifactRecords').mockRejectedValueOnce(failure);
    await call(owner, 'get', path).expect(500, response);
    jest.spyOn(mongoose.models.Artifact, 'updateOne').mockRejectedValueOnce(failure);
    await call(owner, 'post', path, add('PRIVATE shipment')).expect(500, response);
    expect(errors).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(errors.mock.calls)).not.toContain('PRIVATE');
    expect((await call(owner, 'get', path)).body.rows).toEqual([]);
  });

  it('accepts independent submissions and refuses stale edits to the same row', async () => {
    const { url } = await create(owner, dashboard);
    const path = `${url}/versions/1/records`;
    const saves = await Promise.all(['A', 'B'].map((id) => call(owner, 'post', path, add(id))));
    expect(saves.map(({ status }) => status)).toEqual([200, 200]);
    const { rows } = (await call(owner, 'get', path)).body;
    expect(rows).toHaveLength(2);
    const edits = await Promise.all(
      ['Arrived', 'Delayed'].map((status) =>
        call(owner, 'post', path, { action: 'replace', ...rows[0], values: { status } }),
      ),
    );
    expect(edits.map(({ status }) => status).sort()).toEqual([200, 409]);
    const old = { action: 'remove', id: rows[0].id, revision: rows[0].revision };
    expect((await call(owner, 'post', path, old)).body.error.code).toBe('record_conflict');
    expect((await call(owner, 'get', path)).body.rows).toHaveLength(2);
  });

  it('retains rows on edits and restores, never on copies or in the source or metadata', async () => {
    const { url, artifact } = await create(owner, dashboard);
    const path = `${url}/versions/1/records`;
    const change = add('Shipment #73');
    await call(owner, 'post', path, change).expect(200);
    expect((await db.getArtifact(artifact.artifactId))?.rows).toBeUndefined();
    expect((await call(owner, 'get', url)).text).not.toContain('Shipment #73');
    const copy = await call(owner, 'post', `${url}/copy`, { version: 1 });
    expect(
      (await call(owner, 'get', `/${copy.body.artifact.artifactId}/versions/1/records`)).body.rows,
    ).toEqual([]);
    const files = [text('index.html', '<h1>New layout</h1>')];
    const next = await call(owner, 'post', `${url}/versions`, { baseVersion: 1, files });
    expect(next.body.version.live).toEqual({ calls: {} });
    expect((await call(owner, 'get', path)).status).toBe(404);
    expect((await call(owner, 'post', path, add('stale'))).status).toBe(404);
    await call(owner, 'post', `${url}/versions`, { baseVersion: 2, from: 1 }).expect(201);
    const restored = `${url}/versions/3/records`;
    expect((await call(owner, 'get', restored)).body.rows).toMatchObject([
      { values: change.values },
    ]);
    await call(owner, 'post', `${url}/archive`).expect(200);
    expect((await call(owner, 'get', restored)).status).toBe(404);
    await call(owner, 'delete', url).expect(204);
    expect(
      (await mongoose.models.Artifact.findById(artifact._id).select('+rows'))?.rows,
    ).toBeUndefined();
  });

  it('enforces field and byte limits, the row quota even under contention and tenant scope', async () => {
    settings.records = { enabled: true, maxRows: 1, maxRowBytes: 100 };
    const { url } = await create(owner, dashboard, 'warehouse');
    const path = `${url}/versions/1/records`;
    const save = (data: object) => call(owner, 'post', path, data, 'warehouse');
    expect((await call(owner, 'get', path, undefined, 'other')).status).toBe(404);
    expect((await call(owner, 'post', path, add('wrong'), 'other')).status).toBe(404);
    expect((await save({ ...add('A'), values: { shipment: { nested: true } } })).status).toBe(400);
    expect((await save(add('あ'.repeat(60)))).status).toBe(413);
    const saves = await Promise.all([save(add('A')), save(add('B'))]);
    expect(saves.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(saves.find(({ status }) => status === 409)?.body.error.code).toBe('records_full');
  });
});

describe('life of an artifact', () => {
  it('creates, reads, renames, archives and deletes', async () => {
    const user = newUser();
    const { artifact, version, url } = await create(user, { ...page(), description: 'Numbers' });
    expect(artifact).toMatchObject({
      title: 'Report',
      description: 'Numbers',
      author: user,
      currentVersion: 1,
      permissions: 15,
    });
    expect(version).toMatchObject({ number: 1, entry: 'index.html', fileCount: 1, totalSize: 11 });
    expect((await call(user, 'get', url)).body).toEqual({ artifact, version });

    const renamed = await call(user, 'patch', url, { expectedRevision: 1, title: 'New' });
    expect(renamed.body).toMatchObject({ title: 'New', revision: 2, description: 'Numbers' });
    const stale = await call(user, 'patch', url, { expectedRevision: 1, title: 'Late' });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({
      code: 'revision_conflict',
      current: { artifact: { title: 'New', revision: 2, permissions: 15 }, version: null },
    });

    expect((await call(user, 'post', `${url}/archive`)).body.archivedAt).toEqual(
      expect.any(String),
    );
    expect((await call(user, 'get')).body.data).toEqual([]);
    expect((await call(user, 'get', '?archived=true')).body.data).toHaveLength(1);
    const exposure = () => call(user, 'get', `${url}/archive`);
    expect((await exposure()).body).toEqual({ waiting: 'no' });
    linked.add(artifact.artifactId);
    const latest = await exposure();
    expect(latest.headers['cache-control']).toBe('private, no-store');
    expect(latest.body).toEqual({ waiting: 'yes' });
    expect((await call(user, 'delete', `${url}/archive`)).body.archivedAt).toBeUndefined();

    const removed = await call(user, 'delete', url);
    expect(removed.status).toBe(204);
    expect((await call(user, 'get', url)).body).toEqual(notFound);
    expect((await call(user, 'delete', url)).status).toBe(404);
    expect(await mongoose.models.AclEntry.countDocuments()).toBe(0);
    expect(await mongoose.models.ArtifactVersion.countDocuments()).toBe(0);
  });

  it('publishes, restores and labels versions', async () => {
    const user = newUser();
    const { url } = await create(user, page([text('index.html', 'one'), text('old.css')]));
    const second = await call(user, 'post', `${url}/versions`, {
      baseVersion: 1,
      files: [text('index.html', 'two')],
      remove: ['old.css'],
      label: 'Draft',
      title: 'Second',
    });
    expect(second.status).toBe(201);
    expect(second.body.artifact).toMatchObject({ title: 'Second', currentVersion: 2 });
    expect(second.body.version).toMatchObject({ number: 2, label: 'Draft', fileCount: 1 });

    const restored = await call(user, 'post', `${url}/versions`, { baseVersion: 2, from: 1 });
    expect(restored.body.version).toMatchObject({ number: 3, fileCount: 2 });
    const file = await call(user, 'get', `${url}/versions/3/files/index.html`);
    expect(file.body.toString()).toBe('one');

    const cleared = await call(user, 'patch', `${url}/versions/2`, { label: null });
    expect(cleared.body.label).toBeUndefined();
    const first = await call(user, 'get', `${url}/versions?limit=2`);
    expect(first.body.data.map(({ number }: { number: number }) => number)).toEqual([3, 2]);
    expect(first.body.data[0].files).toBeUndefined();
    const rest = await call(user, 'get', `${url}/versions?before=${first.body.nextBefore}`);
    expect(rest.body).toMatchObject({ data: [{ number: 1 }], nextBefore: null });
    expect((await call(user, 'get', `${url}/versions/1`)).body.version.number).toBe(1);
    expect((await call(user, 'get', `${url}/versions/9`)).body).toEqual({
      error: { code: 'version_not_found' },
    });
    const stranger = new mongoose.Types.ObjectId().toString();
    expect((await call(stranger, 'get', `${url}/versions/9`)).body).toEqual(notFound);
  });

  it('lets one of several writers win and gives the others the live version', async () => {
    const user = newUser();
    const { url } = await create(user);
    const results = await Promise.all(
      ['a', 'b', 'c'].map((name) =>
        call(user, 'post', `${url}/versions`, { baseVersion: 1, files: [text(name)] }),
      ),
    );
    expect(results.map(({ status }) => status).sort()).toEqual([201, 409, 409]);
    const { body: live } = await call(user, 'get', url);
    const late = await call(user, 'post', `${url}/versions`, { baseVersion: 1, files: [] });
    expect(late.status).toBe(409);
    expect(late.body).toEqual({ error: { code: 'version_conflict', current: live } });
  });

  it('leaves nothing behind when the owner cannot be recorded', async () => {
    const user = newUser();
    grantPermission.mockRejectedValueOnce(new Error('secret detail'));
    const response = await call(user, 'post', '', page());
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: { code: 'server_error' } });
    expect(await db.countArtifacts(user)).toBe(0);
    expect(await mongoose.models.ArtifactVersion.countDocuments()).toBe(0);
  });

  it('confirms a deletion whose cleanup failed, because the sweep finishes it', async () => {
    const user = newUser();
    const { url } = await create(user);
    jest
      .spyOn(mongoose.models.ArtifactVersion, 'deleteMany')
      .mockRejectedValueOnce(new Error('database down'));
    expect((await call(user, 'delete', url)).status).toBe(204);
    expect((await call(user, 'get', url)).status).toBe(404);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(await mongoose.models.Artifact.countDocuments({ deletingAt: { $exists: true } })).toBe(
      1,
    );
  });
});

describe('lists', () => {
  it('separates own from shared, with the bits held on each', async () => {
    const [owner, reader] = [newUser(), newUser()];
    const { artifact } = await create(owner);
    const own = await create(reader);
    await create(owner);
    await grant(reader, artifact._id, AccessRoleIds.ARTIFACT_EDITOR);
    const mine = await call(reader, 'get');
    expect(mine.body).toEqual({ data: [own.artifact], nextCursor: null });
    const shared = await call(reader, 'get', '?scope=shared');
    expect(shared.body.data).toEqual([{ ...artifact, permissions: 3 }]);
    expect((await call(owner, 'get', '?scope=shared')).body.data).toEqual([]);
  });

  it('names who made what others shared, and says what everyone can see', async () => {
    const [{ _id }, { _id: nameless }] = await mongoose.models.User.create([
      { name: 'Ada', email: 'ada@example.com', provider: 'local', role: SystemRoles.USER },
      { email: 'nameless@example.com', provider: 'local', role: SystemRoles.USER },
    ]);
    const [ada, reader] = [_id.toString(), newUser()];
    const [first, second] = [await create(ada), await create(nameless.toString())];
    await grant(reader, first.artifact._id, AccessRoleIds.ARTIFACT_VIEWER);
    const role = await db.findRoleByIdentifier(AccessRoleIds.ARTIFACT_VIEWER);
    await db.grantPermission(
      PrincipalType.PUBLIC,
      null,
      ResourceType.ARTIFACT,
      second.artifact._id,
      role?.permBits ?? 0,
    );
    const { body } = await call(reader, 'get', '?scope=shared');
    expect(body.data).toEqual([
      { ...second.artifact, permissions: 1, everyone: true },
      { ...first.artifact, permissions: 1, owner: 'Ada' },
    ]);
    expect(JSON.stringify(body)).not.toContain('example.com');
    expect((await call(ada, 'get')).body.data).toEqual([first.artifact]);
    expect((await call(ada, 'get', '?scope=all')).body.data).toEqual([
      { ...second.artifact, permissions: 1, everyone: true },
      first.artifact,
    ]);
  });

  it('says which ones have a public link, only to whoever may share them', async () => {
    const [owner, reader] = [newUser(), newUser()];
    const [first, second] = [await create(owner), await create(owner)];
    await grant(reader, first.artifact._id, AccessRoleIds.ARTIFACT_EDITOR);
    linked.add(first.artifact.artifactId);
    const mine = await call(owner, 'get');
    expect(mine.body.data).toEqual([second.artifact, { ...first.artifact, isLinked: true }]);
    const shared = await call(reader, 'get', '?scope=all');
    expect(shared.body.data).toHaveLength(1);
    expect(JSON.stringify(shared.body)).not.toContain('isLinked');
  });

  it('finds part of a title, taken literally, only in what the person may see', async () => {
    const [user, other] = [newUser(), newUser()];
    for (const title of ['Budget 2026', 'budget (draft)', 'Plan']) {
      await create(user, { ...page(), title });
    }
    await create(other, { ...page(), title: 'Secret budget' });
    const find = async (query: string, scope = 'mine') => {
      const url = `?scope=${scope}&query=${encodeURIComponent(query)}`;
      const { body } = await call(user, 'get', url);
      return body.data.map(({ title }: { title: string }) => title);
    };
    expect(await find('BUDGET')).toEqual(['budget (draft)', 'Budget 2026']);
    expect(await find('budget (')).toEqual(['budget (draft)']);
    expect(await find('.*')).toEqual([]);
    expect(await find('secret', 'shared')).toEqual([]);
    expect(await find('  ')).toHaveLength(3);
    expect((await call(user, 'get', `?query=${'x'.repeat(201)}`)).status).toBe(400);
  });

  it('pages through everything once and refuses a cursor it did not give out', async () => {
    const user = newUser();
    for (let i = 0; i < 5; i++) {
      await create(user, { ...page(), title: `${i}` });
    }
    const titles: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const { body } = await call(user, 'get', `?limit=2${cursor && `&cursor=${cursor}`}`);
      titles.push(...body.data.map(({ title }: { title: string }) => title));
      cursor = body.nextCursor;
    }
    expect(titles).toEqual(['4', '3', '2', '1', '0']);
    for (const query of ['?cursor=nonsense', '?limit=0', '?limit=x', '?scope=every']) {
      const response = await call(user, 'get', query);
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: { code: 'invalid_request' } });
    }
  });

  it('reports an outage instead of an empty list', async () => {
    const user = newUser();
    await create(user);
    jest.spyOn(mongoose.models.AclEntry, 'find').mockImplementationOnce(() => {
      throw new Error('secret detail');
    });
    const response = await call(user, 'get');
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: { code: 'server_error' } });
  });
});

describe('the address of the newest version', () => {
  const view = (user: string, url: string, number: string | number = 'live') =>
    call(user, 'get', `${url}/versions/${number}/view`);

  it('follows what is published, and names the version that it shows', async () => {
    const user = newUser();
    const { artifact, url } = await create(user);
    const address = `https://view.example/${artifact.artifactId}`;
    expect((await view(user, url)).body).toMatchObject({
      artifact: { title: 'Report', currentVersion: 1 },
      version: { number: 1 },
      url: `${address}/1`,
    });
    await call(user, 'post', `${url}/versions`, { baseVersion: 1, files: [text('b.css')] });
    const second = await view(user, url);
    expect(second.body).toMatchObject({ version: { number: 2 }, url: `${address}/2` });
    expect(second.headers['cache-control']).toBe('no-store');
    expect((await view(user, url, 1)).body.url).toBe(`${address}/1`);
  });

  it('is there when the version was replaced between two reads', async () => {
    const user = newUser();
    const { url } = await create(user);
    jest.spyOn(db, 'getArtifactVersion').mockResolvedValueOnce(null);
    expect((await view(user, url)).body.version.number).toBe(1);
  });

  it('is only asked for by that name', async () => {
    const user = newUser();
    const { url } = await create(user);
    for (const number of ['newest', '0', '-1', 'LIVE']) {
      expect((await view(user, url, number)).body).toEqual(notFound);
    }
    expect((await view(user, url, 2)).body).toEqual({ error: { code: 'version_not_found' } });
    expect((await call(user, 'get', `${url}/versions/live`)).body).toEqual(notFound);
  });
});

const report = {
  renderId: 'one',
  status: 'errors',
  errors: [{ message: 'PRIVATE words of a page' }],
  failedRequests: [],
  violations: [],
};
const drawing = {
  size: [800, 600],
  marks: [{ type: 'box', box: [20, 140, 900, 240], element: { name: 'h1#top', text: 'Hi' } }],
};

const kept = {
  isNamed: true,
  size: [800, 600],
  marks: [
    { type: 'pin', points: [[500, 250]], scroll: 96, note: 'Bigger' },
    {
      type: 'box',
      points: [
        [0, 0],
        [1000, 40],
      ],
      scroll: 0,
      isInPart: true,
    },
  ],
};

describe('access', () => {
  beforeEach(() => {
    settings = { markup: { enabled: true, keep: true } };
  });

  const routes: [string, Method, string, object?][] = [
    ['get', 'get', ''],
    ['versions', 'get', '/versions'],
    ['version', 'get', '/versions/1'],
    ['file', 'get', '/versions/1/files/index.html'],
    ['view', 'get', '/versions/1/view'],
    ['newest', 'get', '/versions/live/view'],
    ['report', 'post', '/versions/1/report', report],
    ['markup', 'post', '/versions/1/markup', drawing],
    ['notes', 'get', '/notes'],
    ['keep', 'post', '/versions/1/notes', kept],
    ['names', 'put', '/note-names', { isNamed: true }],
    ['rename', 'patch', '', { expectedRevision: 1, title: 'Other' }],
    ['publish', 'post', '/versions', { baseVersion: 1, files: [text('b.css')] }],
    ['label', 'patch', '/versions/1', { label: 'Final' }],
    ['exposure', 'get', '/archive'],
    ['archive', 'post', '/archive'],
    ['unarchive', 'delete', '/archive'],
    ['delete', 'delete', ''],
  ];
  const all = (status: number) => Object.fromEntries(routes.map(([name]) => [name, status]));
  const looks = { view: 200, newest: 200 };
  const saves = { report: 204, markup: 201 };
  const seen = { get: 200, versions: 200, version: 200, file: 200, notes: 200 };
  const reads = { ...seen, ...saves, ...looks };
  const life = { exposure: 200, archive: 200, unarchive: 200, delete: 204 };

  it.each<[string, AccessRoleIds | 'manager' | null, Record<string, number>]>([
    ['nobody', null, all(404)],
    ['a viewer', AccessRoleIds.ARTIFACT_VIEWER, { ...all(403), ...reads }],
    ['a commenter', AccessRoleIds.ARTIFACT_COMMENTER, { ...all(403), ...reads, keep: 201 }],
    [
      'an editor',
      AccessRoleIds.ARTIFACT_EDITOR,
      { ...all(403), ...reads, keep: 201, rename: 200, publish: 201, label: 200 },
    ],
    [
      'an owner',
      AccessRoleIds.ARTIFACT_OWNER,
      { ...reads, ...life, keep: 201, names: 200, rename: 200, publish: 201, label: 200 },
    ],
    ['a manager', 'manager', { ...all(404), ...life, get: 200 }],
  ])('gives %s exactly their routes', async (_name, role, expected) => {
    const caller = newUser();
    const statuses: Record<string, number> = {};
    for (const [name, method, suffix, body] of routes) {
      const { artifact, url } = await create(newUser());
      if (role === 'manager') {
        managers.add(caller);
      } else if (role) {
        await grant(caller, artifact._id, role);
      }
      const response = await call(caller, method, `${url}${suffix}`, body);
      statuses[name] = response.status;
      /** A refusal carries its code and nothing that was read before the check. */
      if (response.status === 404) {
        expect(response.body).toEqual(notFound);
      }
      if (response.status === 403) {
        expect(response.body).toEqual(forbidden);
      }
      if (response.status >= 400) {
        expect(response.headers.etag).not.toContain(artifact.artifactId);
        expect(response.headers['content-disposition']).toBeUndefined();
      }
    }
    expect(statuses).toEqual(expected);
  });

  it('shows a manager the record without its files', async () => {
    const { artifact, url } = await create(newUser());
    const manager = newUser();
    managers.add(manager);
    expect((await call(manager, 'get', url)).body).toEqual({
      artifact: { ...artifact, permissions: 0, managed: true },
      version: null,
    });
    await mongoose.models.User.create({
      _id: artifact.author,
      name: 'Ada',
      email: 'ada@example.com',
      provider: 'local',
    });
    expect((await call(manager, 'get', url)).body.owner).toBe('Ada');
    expect((await call(manager, 'get', '?scope=shared')).body.data).toEqual([]);
  });

  it('tells a manager who may also view an artifact that they can archive and delete it', async () => {
    const owner = newUser();
    const { artifact, url } = await create(owner);
    const manager = newUser();
    await grant(manager, artifact._id, AccessRoleIds.ARTIFACT_VIEWER);
    const reader = newUser();
    await grant(reader, artifact._id, AccessRoleIds.ARTIFACT_VIEWER);
    managers.add(manager);
    expect((await call(manager, 'get', url)).body.artifact.managed).toBe(true);
    expect((await call(manager, 'get', '?scope=shared')).body.data[0].managed).toBe(true);
    /** A grant that allows it already needs no mark, and a mere viewer gets none. */
    for (const [who, query] of [
      [owner, url],
      [owner, '?scope=mine'],
      [reader, url],
      [reader, '?scope=shared'],
    ] as const) {
      const { body } = await call(who, 'get', query);
      expect((body.artifact ?? body.data[0]).managed).toBeUndefined();
    }
    expect((await call(manager, 'delete', url)).status).toBeLessThan(300);
  });

  it('asks a manager without a share grant unless sharing is off for everyone', async () => {
    const { url } = await create(newUser());
    const manager = newUser();
    managers.add(manager);
    await call(manager, 'post', `${url}/archive`);
    const check = () => call(manager, 'get', `${url}/archive`);
    expect((await check()).body).toEqual({ waiting: 'maybe' });
    sharing = false;
    expect((await check()).body).toEqual({ waiting: 'no' });
  });

  it('stops at an expired grant', async () => {
    const { artifact, url } = await create(newUser());
    const reader = newUser();
    const past = new Date(Date.now() - 1000);
    await grant(reader, artifact._id, AccessRoleIds.ARTIFACT_VIEWER, past);
    expect((await call(reader, 'get', url)).body).toEqual(notFound);
    expect((await call(reader, 'get', '?scope=shared')).body.data).toEqual([]);
  });

  it('keeps tenants apart, even for a grant on the same ids', async () => {
    const user = newUser();
    const { url, artifact } = await tenantStorage.run({ tenantId: 'a' }, async () => {
      await db.seedDefaultRoles();
      return create(user, page(), 'a');
    });
    expect((await call(user, 'get', url, undefined, 'a')).status).toBe(200);
    await tenantStorage.run({ tenantId: 'b' }, async () => {
      await db.seedDefaultRoles();
      await grant(user, artifact._id, AccessRoleIds.ARTIFACT_OWNER);
    });
    managers.add(user);
    for (const [, method, suffix, body] of routes) {
      const response = await call(user, method, `${url}${suffix}`, body, 'b');
      expect(response.body).toEqual(notFound);
    }
    expect((await call(user, 'get', '', undefined, 'b')).body.data).toEqual([]);
    expect((await call(user, 'get', url, undefined, 'a')).body.artifact.title).toBe('Report');
  });

  it('answers 404 without reading anything while the library is off', async () => {
    const user = newUser();
    const { url } = await create(user);
    settings = { enabled: false };
    for (const [, method, suffix, body] of routes) {
      const response = await call(user, method, `${url}${suffix}`, body);
      expect(response.status).toBe(404);
      expect(response.body).toEqual(notFound);
    }
  });
});

describe('reports', () => {
  const stored = (artifactId: string, user: string, number = 1) =>
    db.getArtifactReport({ artifactId, number, user, source: 'viewer' });

  it('belong to the person who sent them, and last as long as the setting says', async () => {
    settings = { reports: { retentionDays: 2, maxPerMinute: 30 } };
    const [owner, reader] = [newUser(), newUser()];
    const { artifact, url } = await create(owner);
    await grant(reader, artifact._id, AccessRoleIds.ARTIFACT_VIEWER);
    const sent = await call(reader, 'post', `${url}/versions/1/report`, { ...report, user: owner });
    expect(sent.status).toBe(204);
    expect(await stored(artifact.artifactId, owner)).toBeNull();
    const row = await stored(artifact.artifactId, reader);
    expect(row).toMatchObject(report);
    const days = ((row?.expiresAt.getTime() ?? 0) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(1.99);
    expect(days).toBeLessThanOrEqual(2);
  });

  it('are taken only for a version that the person can open', async () => {
    const [owner, stranger, manager] = [newUser(), newUser(), newUser()];
    managers.add(manager);
    const { artifact, url } = await create(owner, page(), 'acme');
    const send = (user: string, number = 1, tenant = 'acme') =>
      call(user, 'post', `${url}/versions/${number}/report`, report, tenant);
    const answers = [await send(stranger), await send(manager), await send(owner, 1, 'other')];
    expect(answers.map(({ status }) => status)).toEqual([404, 404, 404]);
    expect((await send(owner, 2)).body).toEqual({ error: { code: 'version_not_found' } });
    expect(await mongoose.models.ArtifactReport.countDocuments()).toBe(0);
    expect((await send(owner)).status).toBe(204);
    const row = { artifactId: artifact.artifactId, tenantId: 'acme', source: 'viewer', number: 1 };
    const rows = await mongoose.models.ArtifactReport.find().lean();
    expect(rows).toEqual([expect.objectContaining(row)]);
    expect(String(rows[0].user)).toBe(owner);
  });

  it('are refused when they are too large or no report', async () => {
    const owner = newUser();
    const { url } = await create(owner);
    const send = (sent: object) => call(owner, 'post', `${url}/versions/1/report`, sent);
    const large = await send({ ...report, errors: [{ message: 'a'.repeat(17 * 1024) }] });
    expect([large.status, large.body]).toEqual([413, { error: { code: 'report_too_large' } }]);
    expect((await send({ html: '<b>' })).status).toBe(400);
  });

  it('leave nothing of their text in the log when they cannot be saved', async () => {
    const owner = newUser();
    const { url } = await create(owner);
    const failure = new Error('PRIVATE words of a page');
    jest.spyOn(mongoose.models.ArtifactReport, 'updateOne').mockRejectedValueOnce(failure);
    const sent = await call(owner, 'post', `${url}/versions/1/report`, report);
    expect([sent.status, sent.body]).toEqual([500, { error: { code: 'server_error' } }]);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errors.mock.calls)).not.toContain('PRIVATE');
  });

  it('work with a configuration that an earlier release left without their settings', async () => {
    settings = { reports: undefined };
    const owner = newUser();
    const { url } = await create(owner);
    expect((await call(owner, 'post', `${url}/versions/1/report`, report)).status).toBe(204);
  });
});

describe('files', () => {
  const open = (user: string, url: string, name: string) =>
    call(user, 'get', `${url}/versions/1/files/${name}`);

  it('returns the bytes of binary files of any size', async () => {
    const user = newUser();
    const large = Buffer.alloc(100 * KB, 0xff);
    const files: TArtifactFileInput[] = [
      text('index.html'),
      { path: 'img/small.png', content: PNG.toString('base64'), encoding: 'base64' },
      { path: 'large.bin', content: large.toString('base64'), encoding: 'base64' },
    ];
    const { url, version } = await create(user, page(files));
    expect(version.files.map(({ size }) => size)).toEqual([PNG.length, 10, large.length]);
    expect((await open(user, url, 'img/small.png')).body.equals(PNG)).toBe(true);
    expect((await open(user, url, 'large.bin')).body.equals(large)).toBe(true);
    expect(await mongoose.models.ArtifactBlob.countDocuments({ storage: { $exists: true } })).toBe(
      2,
    );
  });

  it('treats text the same however it was encoded', async () => {
    const user = newUser();
    const content = '﻿grüße';
    const encoded = Buffer.from(content).toString('base64');
    const { url, version } = await create(
      user,
      page([text('index.html', content), { path: 'b.txt', content: encoded, encoding: 'base64' }]),
    );
    expect(new Set(version.files.map(({ sha256 }) => sha256)).size).toBe(1);
    expect(disk.saveBuffer).not.toHaveBeenCalled();
    expect((await open(user, url, 'b.txt')).body.toString()).toBe(content);
  });

  it('never serves a file as a page', async () => {
    const user = newUser();
    const { url } = await create(user, page([text('a "b".html', '<script>1</script>')]));
    const response = await open(user, url, encodeURIComponent('a "b".html'));
    expect(response.headers).toMatchObject({
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="a \\"b\\".html"',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "sandbox; default-src 'none'",
      'cache-control': 'private, max-age=0, must-revalidate',
    });
  });

  it('answers an unchanged file without loading it, but only to someone who may read it', async () => {
    const user = newUser();
    const { url, version } = await create(user, page([text('index.html', 'x'.repeat(100 * KB))]));
    const etag = `"${version.files[0].sha256}"`;
    const again = await open(user, url, 'index.html').set('If-None-Match', etag);
    expect(again.status).toBe(304);
    expect(disk.getDownloadStream).not.toHaveBeenCalled();
    const stranger = await open(newUser(), url, 'index.html').set('If-None-Match', etag);
    expect(stranger.status).toBe(404);
    expect(stranger.headers.etag).not.toBe(etag);
  });

  it('answers an unreadable object with an error and no cache headers', async () => {
    const user = newUser();
    const { url, version } = await create(user, page([text('index.html', 'x'.repeat(100 * KB))]));
    disk.getDownloadStream.mockRejectedValueOnce(new Error('secret detail'));
    const response = await open(user, url, 'index.html');
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: { code: 'server_error' } });
    expect(response.headers.etag).not.toContain(version.files[0].sha256);
    expect((await open(user, url, 'missing.html')).body).toEqual(notFound);
  });
});

describe('limits', () => {
  const sized = (bytes: number, name = 'index.html') => text(name, 'x'.repeat(bytes));

  it.each([
    ['fileSizeLimit', { fileSizeLimit: 1 / KB }, [sized(KB)], [sized(KB + 1)], 'file_too_large'],
    [
      'versionSizeLimit',
      { versionSizeLimit: 2 / KB },
      [sized(KB), sized(KB, 'b')],
      [sized(KB), sized(KB + 1, 'b')],
      'version_too_large',
    ],
    [
      'maxFiles',
      { maxFiles: 2 },
      ['index.html', 'b'].map((n) => text(n)),
      ['a', 'b', 'c'].map((n) => text(n)),
      'too_many_files',
    ],
  ])('%s holds at its boundary', async (_name, limit, allowed, refused, code) => {
    const user = newUser();
    settings = limit;
    await create(user, page(allowed));
    const response = await call(user, 'post', '', page(refused));
    expect(response.status).toBe(code === 'too_many_files' ? 400 : 413);
    expect(response.body.error.code).toBe(code);
  });

  it('counts the decoded bytes of a binary file', async () => {
    const user = newUser();
    settings = { fileSizeLimit: 1 / KB };
    const binary = (bytes: number) => [
      {
        path: 'index.html',
        content: Buffer.alloc(bytes, 0xff).toString('base64'),
        encoding: 'base64' as const,
      },
    ];
    await create(user, page(binary(KB)));
    const response = await call(user, 'post', '', page(binary(KB + 1)));
    expect(response.body.error).toEqual({ code: 'file_too_large', path: 'index.html' });
  });

  it('holds artifacts per user, versions and labels to their limits', async () => {
    const [user, other] = [newUser(), newUser()];
    settings = { maxPerUser: 1, maxVersions: 2, maxLabelled: 1 };
    const { url } = await create(user);
    const over = await call(user, 'post', '', page());
    expect(over.status).toBe(403);
    expect(over.body).toEqual({ error: { code: 'artifact_limit' } });
    await create(other);

    for (const baseVersion of [1, 2]) {
      const body = { baseVersion, files: [text('b', `${baseVersion}`)] };
      expect((await call(user, 'post', `${url}/versions`, body)).status).toBe(201);
    }
    expect((await call(user, 'get', `${url}/versions`)).body.data).toHaveLength(2);
    expect((await call(user, 'patch', `${url}/versions/2`, { label: 'A' })).status).toBe(200);
    const label = await call(user, 'patch', `${url}/versions/3`, { label: 'B' });
    expect(label.status).toBe(400);
    expect(label.body.error.code).toBe('too_many_labels');

    await call(user, 'delete', url);
    await create(user);
  });

  it('answers malformed input with a code', async () => {
    const user = newUser();
    const { url } = await create(user);
    const bad = { path: 'index.html', content: 'no base64!', encoding: 'base64' };
    const cases: [Method, string, object, object][] = [
      ['post', '', { title: 'No files', kind: 'html' }, { code: 'invalid_request' }],
      ['post', '', { ...page(), kind: 'pdf' }, { code: 'invalid_request' }],
      ['post', '', { ...page(), files: [bad] }, { code: 'invalid_encoding', path: 'index.html' }],
      ['post', '', page([text('../x')]), { code: 'invalid_path', path: '../x' }],
      ['post', '', { ...page(), title: ' ' }, { code: 'invalid_title' }],
      ['post', `${url}/versions`, { files: [] }, { code: 'invalid_request' }],
      ['patch', url, { expectedRevision: 1 }, { code: 'invalid_request' }],
      ['patch', `${url}/versions/1`, {}, { code: 'invalid_request' }],
    ];
    for (const [method, suffix, body, error] of cases) {
      const response = await call(user, method, suffix, body);
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error });
    }
  });
});

const secret = 'zebra-4711';
const rule = {
  pii: { customPatterns: [{ id: 'key', label: 'test key', regex: 'zebra-[0-9]+' }] },
};

describe('content filters', () => {
  it('applies the rules for files to everything a user stores', async () => {
    const user = newUser();
    const { url } = await create(user);
    filters = { files: rule };
    const encoded = Buffer.from(secret).toString('base64');
    const cases: [Method, string, object, string][] = [
      ['post', '', { ...page(), title: secret }, 'name'],
      ['post', '', { ...page(), description: secret }, 'content'],
      ['post', '', page([text(secret, 'x')]), 'name'],
      ['post', '', page([text('index.html', secret)]), 'content'],
      ['post', '', page([{ ...text('index.html', encoded), encoding: 'base64' }]), 'content'],
      ['post', `${url}/versions`, { baseVersion: 1, files: [text('b', secret)] }, 'content'],
      ['post', `${url}/versions`, { baseVersion: 1, title: secret }, 'name'],
      ['post', `${url}/versions`, { baseVersion: 1, label: secret }, 'name'],
      ['patch', url, { expectedRevision: 1, title: secret }, 'name'],
      ['patch', url, { expectedRevision: 1, description: secret }, 'content'],
      ['patch', `${url}/versions/1`, { label: secret }, 'name'],
    ];
    for (const [method, suffix, body, field] of cases) {
      const response = await call(user, method, suffix, body);
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: 'content_filter_block', source: 'file', field });
      expect(JSON.stringify(response.body)).not.toContain(secret);
    }
    expect(await db.countArtifacts(user)).toBe(1);
    expect((await call(user, 'get', url)).body.artifact).toMatchObject({
      currentVersion: 1,
      revision: 1,
    });
  });

  it('refuses files it cannot inspect only where the rules say so', async () => {
    const user = newUser();
    const body = page([
      { path: 'index.html', content: PNG.toString('base64'), encoding: 'base64' },
    ]);
    filters = { files: rule };
    await create(user, body);
    filters = { files: { pii: { ...rule.pii, uninspectable: 'block' } } };
    for (const opaque of [body, page([text('index.html', 'a\0b')])]) {
      const response = await call(user, 'post', '', opaque);
      expect(response.status).toBe(400);
      expect(response.body.error).toBe('content_filter_uninspectable');
    }
    await create(user);
  });
});

describe('copies', () => {
  const LARGE = 'large '.repeat(20 * KB);
  const files = [
    text('index.html', 'first'),
    text('large.txt', LARGE),
    { path: 'logo.png', content: PNG.toString('base64'), encoding: 'base64' as const },
    text('z/again.txt', 'first'),
  ];
  const read = async (user: string, url: string, number: number, path: string) => {
    const response = await call(user, 'get', `${url}/versions/${number}/files/${path}`);
    expect(response.status).toBe(200);
    return Buffer.from(response.body);
  };
  const shared = async (role = AccessRoleIds.ARTIFACT_VIEWER) => {
    const [owner, reader] = [newUser(), newUser()];
    const body = { ...page(files), description: 'Numbers', entry: 'index.html' };
    const source = await create(owner, body);
    await grant(reader, source.artifact._id, role);
    return { owner, reader, ...source };
  };

  /** Dropping the database took the unique indexes along, and they are what recognises a repeat. */
  beforeEach(() =>
    Promise.all([
      mongoose.models.Artifact.createIndexes(),
      mongoose.models.ArtifactVersion.createIndexes(),
    ]),
  );

  it('gives a reader the files of one version as an artifact of their own, and nothing else', async () => {
    const { owner, reader, url, artifact } = await shared();
    await call(owner, 'patch', `${url}/versions/1`, { label: 'Final' });
    await call(owner, 'post', `${url}/versions`, {
      baseVersion: 1,
      files: [text('index.html', 'second')],
    });
    const response = await call(reader, 'post', `${url}/copy`, { version: 1, title: 'Mine' });
    expect(response.status).toBe(201);
    const made: TArtifactDetail = response.body;
    const copy = `/${made.artifact.artifactId}`;
    expect(made.artifact).toMatchObject({
      title: 'Mine',
      kind: 'html',
      author: reader,
      permissions: 15,
      currentVersion: 1,
      description: 'Numbers',
    });
    expect(made.version).toMatchObject({ number: 1, entry: 'index.html', fileCount: 4 });
    expect(made.version).not.toHaveProperty('label');
    expect(JSON.stringify(made)).not.toContain(artifact.artifactId);
    expect(`${await read(reader, copy, 1, 'index.html')}`).toBe('first');
    expect(`${await read(reader, copy, 1, 'z/again.txt')}`).toBe('first');
    expect(`${await read(reader, copy, 1, 'large.txt')}`).toBe(LARGE);
    expect(await read(reader, copy, 1, 'logo.png')).toEqual(PNG);

    expect((await call(reader, 'get', `${copy}/versions`)).body.data).toHaveLength(1);
    expect((await call(owner, 'get', copy)).status).toBe(404);
    const grants = await db.findEntriesByResource(ResourceType.ARTIFACT, made.artifact._id);
    expect(grants.map(({ principalId }) => `${principalId}`)).toEqual([reader]);
    expect(await db.getArtifactLink(made.artifact.artifactId)).toBeNull();
    expect((await call(owner, 'get', url)).body.artifact).toMatchObject({ currentVersion: 2 });
  });

  it('outlives its source and has the title of the source when it is given none', async () => {
    const { owner, reader, url } = await shared();
    const { body } = await call(reader, 'post', `${url}/copy`, { version: 1 });
    expect(body.artifact.title).toBe('Report');
    expect((await call(owner, 'delete', url)).status).toBe(204);
    const copy = `/${body.artifact.artifactId}`;
    expect(`${await read(reader, copy, 1, 'large.txt')}`).toBe(LARGE);
    expect(await read(reader, copy, 1, 'logo.png')).toEqual(PNG);
  });

  it('refuses without saying whether there is an artifact, and names a version that is gone', async () => {
    const { reader, url } = await shared();
    const [stranger, manager] = [newUser(), newUser()];
    managers.add(manager);
    for (const user of [stranger, manager]) {
      const refused = await call(user, 'post', `${url}/copy`, { version: 1 });
      expect([refused.status, refused.body]).toEqual([404, notFound]);
    }
    const missing = await call(stranger, 'post', '/artifact_none/copy', { version: 1 });
    expect([missing.status, missing.body]).toEqual([404, notFound]);
    const pruned = await call(reader, 'post', `${url}/copy`, { version: 7 });
    expect([pruned.status, pruned.body]).toEqual([404, { error: { code: 'version_not_found' } }]);
    for (const body of [{}, { version: 0 }, { version: 'live' }, { version: 1, key: '' }]) {
      expect((await call(reader, 'post', `${url}/copy`, body)).status).toBe(400);
    }
    expect(await mongoose.models.Artifact.countDocuments()).toBe(1);
  });

  it('keeps tenants apart', async () => {
    const [owner, reader] = [newUser(), newUser()];
    const { url, artifact } = await create(owner, page(), 'one');
    await tenantStorage.run({ tenantId: 'one' }, () =>
      grant(reader, artifact._id, AccessRoleIds.ARTIFACT_VIEWER),
    );
    const body = { version: 1 };
    expect((await call(reader, 'post', `${url}/copy`, body, 'two')).status).toBe(404);
    expect((await call(reader, 'post', `${url}/copy`, body, 'one')).status).toBe(201);
  });

  it('makes one copy of a request that is sent twice, and one for each person', async () => {
    const { owner, reader, url } = await shared();
    settings = { maxPerUser: 1 };
    const body = { version: 1, key: 'click' };
    const sent = await Promise.all([1, 2].map(() => call(reader, 'post', `${url}/copy`, body)));
    const late = await call(reader, 'post', `${url}/copy`, body);
    const ids = [...sent, late].map((response) => response.body.artifact?.artifactId);
    expect(ids).toEqual([expect.any(String), ids[0], ids[0]]);
    expect(await db.countArtifacts(reader)).toBe(1);

    settings = {};
    const others = [
      await call(owner, 'post', `${url}/copy`, body),
      await call(reader, 'post', `${url}/copy`, { ...body, key: 'again' }),
    ];
    expect(new Set([ids[0], ...others.map((r) => r.body.artifact.artifactId)]).size).toBe(3);
  });

  it('gives the copy of a repeated request when its version is gone, but not without access', async () => {
    const { owner, reader, url, artifact } = await shared();
    const body = { version: 1, key: 'click' };
    const first = await call(reader, 'post', `${url}/copy`, body);
    settings = { maxVersions: 1 };
    const files = [text('index.html', 'second')];
    await call(owner, 'post', `${url}/versions`, { baseVersion: 1, files });
    disk.getDownloadStream.mockClear();
    const again = await call(reader, 'post', `${url}/copy`, body);
    expect(again.status).toBe(first.status);
    expect(again.body.artifact.artifactId).toBe(first.body.artifact.artifactId);
    expect(disk.getDownloadStream).not.toHaveBeenCalled();
    const other = await call(reader, 'post', `${url}/copy`, { ...body, key: 'other' });
    expect(other.body).toEqual({ error: { code: 'version_not_found' } });

    await db.revokePermission({
      principalType: PrincipalType.USER,
      principalId: reader,
      resourceType: ResourceType.ARTIFACT,
      resourceId: artifact._id,
    });
    expect((await call(reader, 'post', `${url}/copy`, body)).status).toBe(404);
  });

  it('says that the version is gone when it is pruned while it is copied', async () => {
    const { owner, reader, url } = await shared();
    settings = { maxVersions: 1 };
    disk.getDownloadStream.mockImplementationOnce(async () => {
      const files = [text('index.html', 'second')];
      await call(owner, 'post', `${url}/versions`, { baseVersion: 1, files });
      throw new Error('gone');
    });
    const gone = await call(reader, 'post', `${url}/copy`, { version: 1 });
    expect([gone.status, gone.body]).toEqual([404, { error: { code: 'version_not_found' } }]);
  });

  it('counts towards the limits of the person, before it loads anything', async () => {
    const { reader, url } = await shared();
    disk.getDownloadStream.mockClear();
    /** Rules have to look at every file, and a copy that cannot be made is not worth that. */
    filters = {
      files: { pii: { customPatterns: [{ id: 'key', label: 'test key', regex: 'zebra-[0-9]+' }] } },
    };
    settings = { maxPerUser: 0 };
    const full = await call(reader, 'post', `${url}/copy`, { version: 1 });
    expect([full.status, full.body]).toEqual([403, { error: { code: 'artifact_limit' } }]);
    settings = { fileSizeLimit: 1 / 64 };
    const large = await call(reader, 'post', `${url}/copy`, { version: 1 });
    expect([large.status, large.body.error.code]).toEqual([413, 'file_too_large']);
    settings = { maxFiles: 2 };
    const many = await call(reader, 'post', `${url}/copy`, { version: 1 });
    expect(many.body.error.code).toBe('too_many_files');
    expect(disk.getDownloadStream).not.toHaveBeenCalled();
    expect(await db.countArtifacts(reader)).toBe(0);
  });

  it('loads no more files at a time than it may store', async () => {
    const [owner, reader] = [newUser(), newUser()];
    const many = ['a', 'b', 'c', 'd'].map((name) => text(name, `${name}${LARGE}`));
    const { url, artifact } = await create(owner, page([text('index.html'), ...many]));
    await grant(reader, artifact._id, AccessRoleIds.ARTIFACT_VIEWER);
    settings = { uploadConcurrency: 2 };
    let [held, most] = [0, 0];
    disk.getDownloadStream.mockImplementation(async (_req, filepath) => {
      most = Math.max(most, ++held);
      return createReadStream(onDisk(filepath));
    });
    const save = disk.saveBuffer.getMockImplementation();
    disk.saveBuffer.mockImplementation(async (params) => {
      const saved = await save?.(params);
      held--;
      return saved ?? '';
    });
    try {
      expect((await call(reader, 'post', `${url}/copy`, { version: 1 })).status).toBe(201);
      expect([held, most]).toEqual([0, 2]);
    } finally {
      disk.getDownloadStream.mockImplementation(async (_req, filepath) =>
        createReadStream(onDisk(filepath)),
      );
      if (save) {
        disk.saveBuffer.mockImplementation(save);
      }
    }
  });

  it('applies the content rules of the person who copies, also to large files', async () => {
    const secret = 'zebra-4711';
    const pii = { customPatterns: [{ id: 'key', label: 'test key', regex: 'zebra-[0-9]+' }] };
    const [owner, reader] = [newUser(), newUser()];
    const bodies = [
      page([text('index.html', secret)]),
      page([text('index.html'), text('large.txt', `${LARGE}${secret}`)]),
      { ...page(), description: secret },
      { ...page(), title: secret },
    ];
    for (const body of bodies) {
      filters = undefined;
      const { url, artifact } = await create(owner, body);
      await grant(reader, artifact._id, AccessRoleIds.ARTIFACT_VIEWER);
      filters = { files: { pii } };
      const refused = await call(reader, 'post', `${url}/copy`, { version: 1 });
      expect([refused.status, refused.body.error]).toEqual([400, 'content_filter_block']);
      expect(JSON.stringify(refused.body)).not.toContain(secret);
    }
    expect(await db.countArtifacts(reader)).toBe(0);
  });

  it('is not found when the source is deleted while it is copied, and an outage stays an error', async () => {
    const { owner, reader, url } = await shared();
    disk.getDownloadStream.mockRejectedValueOnce(new Error('down'));
    expect((await call(reader, 'post', `${url}/copy`, { version: 1 })).status).toBe(500);

    disk.getDownloadStream.mockImplementationOnce(async () => {
      await call(owner, 'delete', url);
      throw new Error('gone');
    });
    const gone = await call(reader, 'post', `${url}/copy`, { version: 1 });
    expect([gone.status, gone.body]).toEqual([404, notFound]);
    expect(await db.countArtifacts(reader)).toBe(0);
  });

  it('names its source only to whoever made it, and only while they may see that', async () => {
    const { owner, reader, url, artifact } = await shared();
    const { body } = await call(reader, 'post', `${url}/copy`, { version: 1, title: 'Mine' });
    const copy = `/${body.artifact.artifactId}`;
    const friend = newUser();
    await grant(friend, body.artifact._id, AccessRoleIds.ARTIFACT_VIEWER);
    await grant(friend, artifact._id, AccessRoleIds.ARTIFACT_VIEWER);
    const seen = async (user: string) => (await call(user, 'get', copy)).body;
    expect((await seen(reader)).source).toEqual({
      artifactId: artifact.artifactId,
      title: 'Report',
    });
    expect(JSON.stringify(await seen(friend))).not.toContain(artifact.artifactId);
    expect((await call(reader, 'get', url)).body).not.toHaveProperty('source');

    const revoked = await db.revokePermission({
      principalType: PrincipalType.USER,
      principalId: reader,
      resourceType: ResourceType.ARTIFACT,
      resourceId: artifact._id,
    });
    expect(revoked).toBe(1);
    const after = await seen(reader);
    expect(after.artifact.title).toBe('Mine');
    expect(JSON.stringify(after)).not.toContain(artifact.artifactId);
    await call(owner, 'delete', url);
    expect((await seen(reader)).artifact.title).toBe('Mine');
  });
});

describe('calls of a model', () => {
  const input = { title: 'Report', kind: 'html' as const, files: [text('index.html', 'one')] };
  const origin = { by: 'model' as const, conversationId: 'chat', reason: 'Asked for' };
  const caller = (id = newUser()): ArtifactCaller => ({
    user: { id, role: SystemRoles.USER, idOnTheSource: null },
    config: { ...config, exhibits: exhibitsConfigSchema.parse(settings), filters },
  });
  async function value<T>(outcome: Promise<ArtifactOutcome<T>>): Promise<T> {
    const result = await outcome;
    if (!result.ok) {
      throw new Error(`Expected success, got ${result.error.code}`);
    }
    return result.value;
  }
  const refused = (code: string) => ({ ok: false, error: { code } });
  const stored = () => mongoose.models.Artifact.countDocuments();

  /** Dropping the database took the unique indexes along, and they are what recognises a repeat. */
  beforeEach(() =>
    Promise.all([
      mongoose.models.Artifact.createIndexes(),
      mongoose.models.ArtifactVersion.createIndexes(),
    ]),
  );

  it('records who made a version and keeps it out of what the API returns', async () => {
    const author = caller();
    const { artifact } = await value(service.create(author, input, { origin }));
    const files = [text('index.html', 'two')];
    const { version } = await value(
      service.publish(author, artifact.artifactId, { baseVersion: 1, files }),
    );
    expect(version).not.toHaveProperty('origin');
    const rows = await mongoose.models.ArtifactVersion.find().sort({ number: 1 }).lean();
    expect(rows.map((row) => row.origin)).toEqual([origin, { by: 'person' }]);
  });

  it('reads the reason as content, also where the rules leave out names', async () => {
    const author = caller();
    const { artifact } = await value(service.create(author, input));
    const customPatterns = [{ id: 'key', label: 'test key', regex: 'zebra-[0-9]+' }];
    const call = { origin: { ...origin, reason: 'For zebra-4711' } };
    for (const field of ['content', 'extracted_text'] as const) {
      filters = { files: { pii: { customPatterns, fields: [field] } } };
      const filtered = caller(author.user.id);
      await expect(service.create(filtered, input, call)).rejects.toThrow(ContentFilterError);
      await expect(
        service.publish(filtered, artifact.artifactId, { baseVersion: 1, files: [] }, call),
      ).rejects.toThrow(ContentFilterError);
    }
    expect(await mongoose.models.ArtifactVersion.countDocuments()).toBe(1);
  });

  it('keeps the artifact a repeat has finished when the first attempt fails after it', async () => {
    const author = caller();
    const call = { key: 'call', origin };
    let failFirst: (error: Error) => void = () => undefined;
    const waiting = new Promise<void>((started) => {
      grantPermission.mockImplementationOnce(() => {
        started();
        return new Promise((_resolve, reject) => {
          failFirst = reject;
        });
      });
    });
    const first = service.create(author, input, call);
    await waiting;
    const repeated = await value(service.create(author, input, call));
    failFirst(new Error('down'));
    await expect(first).rejects.toThrow('down');
    const opened = await value(service.open(author, repeated.artifact.artifactId, 'edit'));
    expect(`${(await opened.read(['index.html'])).get('index.html')}`).toBe('one');
  });

  it('frees the place of an artifact that nobody was given, unless a repeat finishes it', async () => {
    settings = { maxPerUser: 1 };
    const author = caller();
    const abandon = async (key: string) => {
      grantPermission.mockRejectedValueOnce(new Error('down'));
      await expect(service.create(author, input, { key, origin })).rejects.toThrow('down');
      await mongoose.models.Artifact.updateMany({}, { $set: { checkAt: new Date(0) } });
      return db.listUncheckedArtifacts(10);
    };
    const found = await abandon('first');
    expect(await service.create(author, input, { key: 'next', origin })).toEqual(
      refused('artifact_limit'),
    );
    await Promise.all(found.map(db.checkArtifact));

    const overlapped = await abandon('next');
    const repeated = await value(service.create(author, input, { key: 'next', origin }));
    await Promise.all(overlapped.map(db.checkArtifact));
    expect((await service.open(author, repeated.artifact.artifactId, 'edit')).ok).toBe(true);
  });

  it('returns what a repeated create made, even at the limit', async () => {
    settings = { maxPerUser: 1 };
    const author = caller();
    const call = { key: 'call', origin };
    const first = await value(service.create(author, input, call));
    expect(first).not.toHaveProperty('replayed');
    expect(await value(service.create(author, input, call))).toEqual({ ...first, replayed: true });
    expect(await service.create(author, input, { key: 'next', origin })).toEqual(
      refused('artifact_limit'),
    );
    expect(await stored()).toBe(1);
    expect(grantPermission).toHaveBeenCalledTimes(1);
  });

  it('records the owner on the second attempt and keeps the artifact if that fails', async () => {
    const author = caller();
    const call = { key: 'call', origin };
    const { artifact } = await value(service.create(author, input, call));
    await mongoose.models.AclEntry.deleteMany({});
    grantPermission.mockRejectedValueOnce(new Error('down'));
    await expect(service.create(author, input, call)).rejects.toThrow('down');
    expect(await db.getArtifact(artifact.artifactId)).not.toBeNull();
    const again = await value(service.create(author, input, call));
    expect(again).toMatchObject({ replayed: true, artifact: { permissions: 15 } });
    expect((await service.open(author, artifact.artifactId, 'edit')).ok).toBe(true);
  });

  it('does not give back access that was taken away since', async () => {
    const author = caller();
    const call = { key: 'call', origin };
    const { artifact } = await value(service.create(author, input, call));
    await mongoose.models.AclEntry.deleteMany({});
    await grant(newUser(), artifact._id, AccessRoleIds.ARTIFACT_OWNER);
    expect(await service.create(author, input, call)).toEqual(refused('not_found'));
    await grant(author.user.id, artifact._id, AccessRoleIds.ARTIFACT_VIEWER);
    const { replayed, artifact: seen } = await value(service.create(author, input, call));
    expect([replayed, seen.permissions]).toEqual([true, 1]);
    expect(grantPermission).toHaveBeenCalledTimes(1);
  });

  it('returns what a repeated publish made after later work', async () => {
    const author = caller();
    const { artifact } = await value(service.create(author, input));
    const id = artifact.artifactId;
    const change = { baseVersion: 1, files: [text('index.html', 'two')] };
    await value(service.publish(author, id, change, { key: 'call', origin }));
    await value(service.publish(author, id, { baseVersion: 2, files: [text('x.css')] }));
    const again = await value(service.publish(author, id, change, { key: 'call', origin }));
    expect(again).toMatchObject({ replayed: true, version: { number: 2 } });
    expect(await mongoose.models.ArtifactVersion.countDocuments()).toBe(3);
  });

  it('lists everything of a conversation the caller may see, whoever made it', async () => {
    const [author, reader] = [caller(), caller()];
    const call = { origin };
    const shared = await value(service.create(author, { ...input, title: 'Shared' }, call));
    await value(service.create(author, { ...input, title: 'Private' }, call));
    await value(service.create(reader, { ...input, title: 'Own' }, call));
    await value(service.create(reader, { ...input, title: 'Elsewhere' }));
    await grant(reader.user.id, shared.artifact._id, AccessRoleIds.ARTIFACT_VIEWER);
    const titles = async (query?: string) => {
      const page = { scope: 'all' as const, archived: false, conversationId: 'chat', query };
      return (await service.list(reader, page)).data.map(({ title }) => title);
    };
    expect(await titles()).toEqual(['Own', 'Shared']);
    expect(await titles('sha')).toEqual(['Shared']);
  });

  describe('opening', () => {
    const large = 'x'.repeat(100 * KB);

    it('gives a version, its audience and its files', async () => {
      const author = caller();
      const files = [text('index.html', 'one'), text('same.html', 'one'), text('big.txt', large)];
      const { artifact } = await value(service.create(author, { ...input, files }));
      const id = artifact.artifactId;
      await value(
        service.publish(author, id, { baseVersion: 1, files: [text('index.html', 'two')] }),
      );
      const live = await value(service.open(author, id, 'edit'));
      expect(live).toMatchObject({ audience: 'owner', version: { number: 2 } });
      const contents = await live.read(['index.html', 'same.html', 'big.txt', 'missing']);
      expect(Object.fromEntries(Array.from(contents, ([name, data]) => [name, `${data}`]))).toEqual(
        { 'index.html': 'two', 'same.html': 'one', 'big.txt': large },
      );
      const first = await value(service.open(author, id, 'content', 1));
      expect(`${(await first.read(['index.html'])).get('index.html')}`).toBe('one');
      expect((await value(service.open(author, id, 'content', 9))).version).toBeNull();
    });

    it('asks for the right that the operation needs', async () => {
      const [author, reader, manager] = [caller(), caller(), caller()];
      managers.add(manager.user.id);
      const { artifact } = await value(service.create(author, input));
      const id = artifact.artifactId;
      await grant(reader.user.id, artifact._id, AccessRoleIds.ARTIFACT_VIEWER);
      expect(await value(service.open(reader, id, 'content'))).toMatchObject({ audience: 'users' });
      expect(await service.open(reader, id, 'edit')).toEqual(refused('forbidden'));
      for (const operation of ['content', 'edit'] as const) {
        expect(await service.open(caller(), id, operation)).toEqual(refused('not_found'));
        expect(await service.open(manager, id, operation)).toEqual(refused('not_found'));
        expect(await service.open(author, 'artifact_none', operation)).toEqual(
          refused('not_found'),
        );
      }
    });

    it('does not pass off lost content as an empty or missing file', async () => {
      const author = caller();
      const { artifact } = await value(service.create(author, input));
      const opened = await value(service.open(author, artifact.artifactId, 'content'));
      await mongoose.models.ArtifactBlob.deleteMany({});
      await expect(opened.read(['index.html'])).rejects.toThrow('missing');
    });
  });
});

describe('artifacts that are built', () => {
  const sources = [text('App.tsx', '<h1/>'), text('data.json', '[1]')];
  const react = (files: TArtifactFileInput[] = sources) => ({
    title: 'Dashboard',
    kind: 'react',
    files,
  });
  const saved = () => mongoose.models.ArtifactVersion.countDocuments();
  /** The script that a browser gets. */
  const scriptOf = async (artifactId: string, version: number) => {
    const served = await db.getServedArtifact({ artifactId, version });
    const script = served?.files.find(({ path }) => path === 'index.js');
    const content = script && (await db.getServedContent(artifactId, script));
    return content && 'content' in content ? content.content : undefined;
  };

  beforeEach(() => {
    settings = { react: { enabled: true } };
  });

  it('shows people the sources and browsers what was built from them', async () => {
    const user = newUser();
    const { artifact, version, url } = await create(user, react());
    expect(version).toMatchObject({ entry: 'App.tsx', fileCount: 2 });
    expect(version.files.map(({ path }) => path)).toEqual(['App.tsx', 'data.json']);
    expect((await call(user, 'get', `${url}/versions/1/files/index.js`)).status).toBe(404);
    expect((await call(user, 'get', `${url}/versions/1/files/App.tsx`)).status).toBe(200);
    expect(await scriptOf(artifact.artifactId, 1)).toBe('App.tsx<h1/>|data.json[1]');
    const [caller] = build.mock.calls[0];
    expect(caller.user.id).toBe(user);
  });

  it('builds an edit from all sources, large and binary ones included', async () => {
    const user = newUser();
    const large = 'x'.repeat(70 * KB);
    const logo = { path: 'logo.png', content: PNG.toString('base64'), encoding: 'base64' as const };
    const { url } = await create(user, react([...sources, text('big.ts', large), logo]));
    const edited = await call(user, 'post', `${url}/versions`, {
      baseVersion: 1,
      files: [text('App.tsx', '<h2/>')],
    });
    expect(edited.status).toBe(201);
    const [, { files }] = build.mock.calls[1];
    const sent = new Map(files.map(({ path, content }) => [path, content.toString()]));
    expect(sent.get('App.tsx')).toBe('<h2/>');
    expect(sent.get('data.json')).toBe('[1]');
    expect(sent.get('big.ts')).toBe(large);
    expect(files.find(({ path }) => path === 'logo.png')?.content).toEqual(PNG);
  });

  it('takes what was built along when a version is restored or copied', async () => {
    const user = newUser();
    const { artifact, url } = await create(user, react());
    await call(user, 'post', `${url}/versions`, {
      baseVersion: 1,
      files: [text('App.tsx', '<h2/>')],
    });
    build.mockClear();
    const restored = await call(user, 'post', `${url}/versions`, { baseVersion: 2, from: 1 });
    expect(restored.status).toBe(201);
    expect(await scriptOf(artifact.artifactId, 3)).toBe('App.tsx<h1/>|data.json[1]');

    const copied = await call(user, 'post', `${url}/copy`, { version: 2 });
    expect(copied.body.version.files).toHaveLength(2);
    expect(await scriptOf(copied.body.artifact.artifactId, 1)).toBe('App.tsx<h2/>|data.json[1]');
    expect(build).not.toHaveBeenCalled();
  });

  it('saves nothing when the sources do not build, and says why', async () => {
    const errors = [{ code: 'syntax', message: 'Unexpected }', path: 'App.tsx', line: 1 }];
    build.mockResolvedValueOnce({ ok: false, error: { code: 'build_failed', errors } });
    const refused = await call(newUser(), 'post', '', react());
    expect(refused.status).toBe(422);
    expect(refused.body).toEqual({ error: { code: 'build_failed', errors } });
    expect(await saved()).toBe(0);
    expect(await mongoose.models.Artifact.countDocuments()).toBe(0);
  });

  it('answers that it cannot build while this is off, and keeps old versions on show', async () => {
    const user = newUser();
    const { artifact, url } = await create(user, react());
    settings = {};
    build.mockClear();
    const refused = await call(user, 'post', '', react());
    expect(refused.status).toBe(503);
    expect(refused.body).toEqual({ error: { code: 'build_unavailable' } });
    const renamed = await call(user, 'post', `${url}/versions`, { baseVersion: 1, title: 'New' });
    expect(renamed.status).toBe(201);
    expect(build).not.toHaveBeenCalled();
    expect(await scriptOf(artifact.artifactId, 2)).toBe('App.tsx<h1/>|data.json[1]');
  });

  it('builds nothing for a person without access, or one who has no room', async () => {
    const { url } = await create(newUser(), react());
    build.mockClear();
    const change = { baseVersion: 1, files: [text('App.tsx', '')] };
    expect((await call(newUser(), 'post', `${url}/versions`, change)).status).toBe(404);
    settings = { react: { enabled: true }, maxPerUser: 0 };
    expect((await call(newUser(), 'post', '', react())).status).toBe(403);
    expect(build).not.toHaveBeenCalled();
  });
});

describe('artifacts that a page shows', () => {
  const shop = text('index.html', '<a href="https://example.com/shop">Shop</a>');
  const publish = (user: string, url: string, body: object) =>
    call(user, 'post', `${url}/versions`, body);
  const served = async (url: string, version: number) =>
    db.getServedArtifact({ artifactId: url.slice(1), version });
  let user: string;
  let artifact: string;

  beforeEach(async () => {
    settings = { embeds: { enabled: true }, live: { enabled: true } };
    user = newUser();
    artifact = (await create(user)).artifact.artifactId;
  });

  it('stay with a version until they are changed, and go along into a copy', async () => {
    const embeds = { sales: { artifact, version: 1 }, news: { artifact, version: 'newest' } };
    const { version, url } = await create(user, { ...page(), embeds });
    expect(version.embeds).toEqual(embeds);
    expect(version.live).toBeUndefined();
    const second = await publish(user, url, { baseVersion: 1, files: [shop] });
    expect(second.body.version.embeds).toEqual(embeds);
    const fewer = { news: embeds.news };
    const third = await publish(user, url, { baseVersion: 2, embeds: fewer });
    expect(third.body.version.embeds).toEqual(fewer);
    const none = await publish(user, url, { baseVersion: 3, embeds: null });
    expect(none.body.version.embeds).toBeUndefined();
    const back = await publish(user, url, { baseVersion: 4, from: 1 });
    expect(back.body.version.embeds).toEqual(embeds);
    const { data } = (await call(user, 'get', `${url}/versions`)).body;
    expect(JSON.stringify(data)).not.toContain(artifact);
    const copied = await call(user, 'post', `${url}/copy`, { version: 1 });
    expect(copied.body.version.embeds).toEqual(embeds);
  });

  it('make the page a live one for as long as one of them may be live', async () => {
    const live = { sales: { artifact, version: 1, live: true } };
    const { version, url } = await create(user, { ...page([shop]), embeds: live });
    expect(version).toMatchObject({ embeds: live, live: { calls: {} } });
    expect((await served(url, 1))?.live?.links).toEqual(['https://example.com/shop']);
    const kept = await publish(user, url, { baseVersion: 1, live: null });
    expect(kept.body.version.live).toEqual({ calls: {} });
    const still = { sales: { artifact, version: 1 } };
    const changed = await publish(user, url, { baseVersion: 2, embeds: still });
    expect(changed.body.version.live).toBeUndefined();
    expect((await served(url, 3))?.live).toBeUndefined();

    settings = { embeds: { enabled: true } };
    const refused = { error: { code: 'live_disabled' } };
    expect((await call(user, 'post', '', { ...page(), embeds: live })).body).toEqual(refused);
    expect((await publish(user, url, { baseVersion: 3, embeds: live })).body).toEqual(refused);
    /** Also where the page has one already, which itself may stay. */
    const more = { ...live, second: live.sales };
    const from = { baseVersion: 3, from: 1 };
    expect((await publish(user, url, { ...from, embeds: more })).body).toEqual(refused);
    expect((await publish(user, url, { ...from, embeds: live })).status).toBe(201);
  });

  it('are ones that the author can open, but only those that change are looked at', async () => {
    const other = newUser();
    const { artifactId } = (await create(other)).artifact;
    const resource = String((await db.getArtifact(artifactId))?._id);
    const embeds = { sales: { artifact: artifactId, version: 1 } };
    const refusedFor = (name: string) => ({
      error: {
        code: 'invalid_embeds',
        errors: [
          {
            code: 'invalid_embed',
            message: `embeds.${name}: there is no such artifact or version, or you may not open it`,
          },
        ],
      },
    });
    const ways = [
      embeds.sales,
      { artifact, version: 9 },
      { artifact: `artifact_${'x'.repeat(21)}`, version: 'newest' },
    ];
    for (const sales of ways) {
      const refused = await call(user, 'post', '', { ...page(), embeds: { sales } });
      expect([refused.status, refused.body]).toEqual([400, refusedFor('sales')]);
    }
    await grant(user, resource, AccessRoleIds.ARTIFACT_VIEWER);
    const { url } = await create(user, { ...page(), embeds });
    await db.deleteAclEntries({ resourceType: ResourceType.ARTIFACT, resourceId: resource });
    const more = { ...embeds, own: { artifact, version: 1 } };
    expect((await publish(user, url, { baseVersion: 1, embeds: more })).status).toBe(201);
    const moved = { sales: { ...embeds.sales, version: 'newest' } };
    const refused = await publish(user, url, { baseVersion: 2, embeds: moved });
    expect(refused.body).toEqual(refusedFor('sales'));
  });

  it('are off unless they are switched on, and stay with versions that have some', async () => {
    const embeds = { sales: { artifact, version: 1 } };
    const { url } = await create(user, { ...page(), embeds });
    settings = {};
    const refused = await call(user, 'post', '', { ...page(), embeds });
    expect([refused.status, refused.body]).toEqual([403, { error: { code: 'embeds_disabled' } }]);
    const edited = await publish(user, url, { baseVersion: 1, files: [shop] });
    expect(edited.body.version.embeds).toEqual(embeds);
    expect((await publish(user, url, { baseVersion: 2, embeds: null })).status).toBe(201);
  });

  it('are refused with the place of each mistake', async () => {
    settings = { embeds: { enabled: true, maxPerPage: 2 } };
    const one = { artifact, version: 1 };
    const document = { title: 'Text', kind: 'document', files: [text('a.md')] };
    const wrong: [object, unknown, string][] = [
      [page(), { sales: { artifact: 'https://example.com', version: 1 } }, 'embeds.sales.artifact'],
      [page(), { sales: { artifact, version: 0 } }, 'embeds.sales.version'],
      [page(), { sales: { artifact } }, 'embeds.sales.version'],
      [page(), { sales: { ...one, url: 'x' } }, 'embeds.sales'],
      [page(), { '../view': one }, 'embeds.../view'],
      [page(), 'sales', 'embeds'],
      [page(), { a: one, b: one, c: one }, 'more than 2'],
      [document, { sales: one }, 'html or react'],
    ];
    for (const [body, embeds, message] of wrong) {
      const refused = await call(user, 'post', '', { ...body, embeds });
      expect(refused.status).toBe(400);
      expect(refused.body.error).toMatchObject({
        code: 'invalid_embeds',
        errors: [{ code: 'invalid_embed', message: expect.stringContaining(message) }],
      });
    }
  });
});

describe('live artifacts', () => {
  const live = {
    calls: {
      sales: {
        server: 'warehouse',
        tool: 'run_report',
        arguments: { 'report.name': 'sales' },
        params: { region: { type: 'enum', values: ['EU', 'US'] } },
      },
    },
  };
  const linked = (url: string) => `<a href="${url}">Shop</a>`;
  const shop = text('index.html', linked('https://example.com/shop'));
  const liveUrl = (url: string) => `${url}/versions`;
  /** What the server of the artifact pages gets. */
  const servedLive = async (url: string, version: number) => {
    const served = await db.getServedArtifact({ artifactId: url.slice(1), version });
    return served?.live && { links: served.live.links };
  };

  beforeEach(() => {
    settings = { live: { enabled: true }, react: { enabled: true } };
  });

  it('keeps the calls with a version, and finds the links in its files', async () => {
    const user = newUser();
    const { version, url } = await create(user, { ...page([shop]), live });
    expect(version.live).toEqual(live);
    expect((await call(user, 'get', url)).body.version.live).toEqual(live);
    expect(await servedLive(url, 1)).toEqual({ links: ['https://example.com/shop'] });
    await call(user, 'get', `${url}/versions/1/view`);
    expect(links.mock.lastCall?.[0]).toMatchObject({ version: 1, live: true });
  });

  it('hands them on to the next version, with the links of all its files', async () => {
    const user = newUser();
    const large = text('big.js', `// https://example.com/big\n${'x'.repeat(70 * KB)}`);
    const { url } = await create(user, { ...page([shop, large]), live });
    const second = await call(user, 'post', liveUrl(url), {
      baseVersion: 1,
      files: [text('index.html', linked('https://example.com/new'))],
    });
    expect(second.body.version.live).toEqual(live);
    expect(await servedLive(url, 2)).toEqual({
      links: ['https://example.com/big', 'https://example.com/new'],
    });
  });

  it('changes or drops them only with a new version, and brings them back with an old one', async () => {
    const user = newUser();
    const { url } = await create(user, { ...page([shop]), live });
    const [other] = Object.values(live.calls);
    const changed = { calls: { other } };
    const publish = (body: object) => call(user, 'post', liveUrl(url), body);
    expect((await publish({ baseVersion: 1, live: changed })).body.version.live).toEqual(changed);
    expect((await publish({ baseVersion: 2, live: null })).body.version.live).toBeUndefined();
    expect(await servedLive(url, 3)).toBeUndefined();
    await call(user, 'get', `${url}/versions/3/view`);
    expect(links.mock.lastCall?.[0]).not.toHaveProperty('live');
    expect((await publish({ baseVersion: 3, from: 1 })).body.version.live).toEqual(live);
    expect((await call(user, 'get', `${url}/versions/1`)).body.version.live).toEqual(live);
    const { data } = (await call(user, 'get', `${url}/versions`)).body;
    expect(data).toHaveLength(4);
    expect(JSON.stringify(data)).not.toContain('warehouse');
  });

  it('keeps a drawing on it without the words of the page', async () => {
    settings = { ...settings, markup: { enabled: true } };
    const user = newUser();
    const { url } = await create(user, { ...page([shop]), live });
    const saved = await call(user, 'post', `${url}/versions/1/markup`, drawing);
    const found = await db.getArtifactMarkup({ markupId: saved.body.markupId, user });
    expect(found?.marks).toEqual([{ ...drawing.marks[0], element: { name: 'h1' } }]);
  });

  it('takes them along into a copy', async () => {
    const user = newUser();
    const { url } = await create(user, { ...page([shop]), live });
    const copied = await call(user, 'post', `${url}/copy`, { version: 1 });
    expect(copied.body.version.live).toEqual(live);
    expect(await servedLive(`/${copied.body.artifact.artifactId}`, 1)).toEqual({
      links: ['https://example.com/shop'],
    });
  });

  it('looks for links in the sources of a page that is built, and builds it once', async () => {
    const user = newUser();
    const app = text('App.tsx', linked('https://example.com/shop'));
    const { url } = await create(user, { title: 'Sales', kind: 'react', files: [app], live });
    const links = ['https://example.com/shop'];
    expect(await servedLive(url, 1)).toEqual({ links });
    const files = [text('lib.ts', 'export {}')];
    expect((await call(user, 'post', liveUrl(url), { baseVersion: 1, files })).status).toBe(201);
    expect(await servedLive(url, 2)).toEqual({ links });
    expect(build).toHaveBeenCalledTimes(2);
  });

  it('is off unless it is switched on, and stays with versions that have calls', async () => {
    const user = newUser();
    const { url } = await create(user, { ...page([shop]), live });
    settings = {};
    const refused = { error: { code: 'live_disabled' } };
    const created = await call(user, 'post', '', { ...page(), live });
    expect([created.status, created.body]).toEqual([403, refused]);
    const changed = await call(user, 'post', liveUrl(url), { baseVersion: 1, live });
    expect([changed.status, changed.body]).toEqual([403, refused]);
    const edited = await call(user, 'post', liveUrl(url), { baseVersion: 1, files: [shop] });
    expect(edited.body.version.live).toEqual(live);
    expect(await servedLive(url, 2)).toBeDefined();
  });

  it('is for pages only, and says what is wrong with a call', async () => {
    const user = newUser();
    const document = { title: 'Text', kind: 'document', files: [text('a.md')], live };
    const wrong = { ...page(), live: { calls: { sales: { server: 'warehouse' } } } };
    for (const [body, message] of [
      [document, 'html or react'],
      [wrong, 'live.calls.sales.tool'],
    ] as const) {
      const refused = await call(user, 'post', '', body);
      expect(refused.status).toBe(400);
      expect(refused.body.error).toMatchObject({
        code: 'invalid_live',
        errors: [{ code: 'invalid_call', message: expect.stringContaining(message) }],
      });
    }
    expect(await mongoose.models.Artifact.countDocuments()).toBe(0);
  });

  it('keeps no words of the page in a report', async () => {
    const user = newUser();
    const { artifact, url } = await create(user, { ...page([shop]), live });
    const report = {
      renderId: 'one',
      status: 'errors',
      errors: [{ message: 'overdue-balance' }],
      failedRequests: [],
      violations: [],
    };
    expect((await call(user, 'post', `${url}/versions/1/report`, report)).status).toBe(204);
    const key = { artifactId: artifact.artifactId, number: 1, user, ask: 'one' };
    const { report: kept } = await db.getArtifactAnswer(key);
    expect(kept).toMatchObject({ status: 'errors', errors: [{ message: expect.any(String) }] });
    expect(JSON.stringify(kept)).not.toContain('overdue');
  });

  it('lets the content filters read the calls', async () => {
    const user = newUser();
    const { url } = await create(user);
    const calls = { sales: { ...live.calls.sales, arguments: { note: secret } } };
    filters = { files: rule };
    for (const [target, body] of [
      ['', page()],
      [liveUrl(url), { baseVersion: 1 }],
    ] as const) {
      const refused = await call(user, 'post', target, { ...body, live: { calls } });
      expect(refused.status).toBe(400);
      expect(refused.body.error).toBe('content_filter_block');
    }
  });
});

describe('a drawing', () => {
  const draw = (user: string, url: string, body: object = drawing, number = 1) =>
    call(user, 'post', `${url}/versions/${number}/markup`, body);

  it('is kept for whoever drew it, and only for this artifact', async () => {
    settings = { markup: { enabled: true } };
    const user = newUser();
    const { url, artifact } = await create(user);
    const { status, body } = await draw(user, url);
    expect(status).toBe(201);
    expect(body).toEqual({ markupId: expect.stringMatching(/^mk_[0-9a-f]{16}$/) });
    const as = (id: string) => ({
      user: { id, role: SystemRoles.USER, idOnTheSource: null },
      config: { ...config, exhibits: exhibitsConfigSchema.parse(settings) },
    });
    const { artifactId } = artifact;
    expect(await service.findMarkup(as(user), artifactId, body.markupId)).toMatchObject({
      number: 1,
      size: drawing.size,
      marks: drawing.marks,
    });
    expect(await service.findMarkup(as(user), 'another', body.markupId)).toBeNull();
    expect(await service.findMarkup(as(newUser()), artifactId, body.markupId)).toBeNull();
    settings = {};
    expect(await service.findMarkup(as(user), artifactId, body.markupId)).toBeNull();
  });

  it('is refused where drawing is off, and says nothing of what cannot be seen', async () => {
    const user = newUser();
    const { url } = await create(user);
    const refused = await draw(user, url);
    expect(refused.status).toBe(403);
    expect(refused.body).toEqual({ error: { code: 'markup_disabled' } });
    expect((await draw(newUser(), url)).body).toEqual(notFound);
    settings = { markup: { enabled: true } };
    expect((await draw(user, url, drawing, 9)).body).toEqual({
      error: { code: 'version_not_found' },
    });
    expect((await draw(user, url, { size: [1, 1], marks: [] })).status).toBe(400);
  });

  it('ends when the deployment says so', async () => {
    settings = { markup: { enabled: true, retentionDays: 2 } };
    const user = newUser();
    const { url } = await create(user);
    await draw(user, url);
    const row = await mongoose.models.ArtifactMarkup.findOne();
    const days = (row.endsAt.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(1.9);
    expect(days).toBeLessThanOrEqual(2);
  });
});

describe('kept notes', () => {
  beforeEach(() => {
    settings = { markup: { enabled: true, keep: true } };
  });

  const keep = (user: string, url: string, body: object = kept, number = 1) =>
    call(user, 'post', `${url}/versions/${number}/notes`, body);
  const list = async (user: string, url: string) =>
    (await call(user, 'get', `${url}/notes`)).body.notes;

  async function named(name: string): Promise<string> {
    const id = newUser();
    await mongoose.models.User.create({ _id: id, name, email: `${id}@example.com` });
    return id;
  }

  it('are read by everybody with a grant, with the name of who wrote them', async () => {
    const [owner, commenter, viewer] = [await named('Olga'), await named('Carl'), newUser()];
    const { url, artifact } = await create(owner);
    await grant(commenter, artifact._id, AccessRoleIds.ARTIFACT_COMMENTER);
    await grant(viewer, artifact._id, AccessRoleIds.ARTIFACT_VIEWER);
    expect(artifact).not.toHaveProperty('isNoted');
    const { status, body } = await keep(commenter, url);
    expect(status).toBe(201);
    const about = {
      size: kept.size,
      version: 1,
      author: 'Carl',
      noteId: expect.stringMatching(/^nt_[0-9a-f]{16}$/),
      createdAt: expect.any(String),
    };
    const notes = kept.marks.map((mark) => ({ ...mark, ...about, isOwn: true }));
    expect(body).toEqual({ notes });
    const others = notes.map((note) => ({ ...note, isOwn: false }));
    expect(await list(viewer, url)).toEqual(others);
    expect(JSON.stringify(await list(viewer, url))).not.toContain(commenter);
    expect((await call(viewer, 'get', url)).body.artifact.isNoted).toBe(true);
    /** Who only manages artifacts is told nothing about the content. */
    const manager = newUser();
    managers.add(manager);
    expect((await call(manager, 'get', url)).body.artifact).not.toHaveProperty('isNoted');
  });

  it('have no depth where they do not scroll with the page', async () => {
    const user = newUser();
    const { url } = await create(user);
    const pin = { ...kept.marks[0], isFixed: true };
    const marks = [pin, { ...pin, isInPart: true }];
    const { status, body } = await keep(user, url, { ...kept, marks });
    expect(status).toBe(201);
    expect(body.notes).toMatchObject([
      { isFixed: true, scroll: 0 },
      { isFixed: true, isInPart: true, scroll: 96 },
    ]);
  });

  it('can be deleted by their author and by editors, also after the right to comment ended', async () => {
    const [owner, author, other] = [newUser(), newUser(), newUser()];
    const { url, artifact } = await create(owner);
    await grant(author, artifact._id, AccessRoleIds.ARTIFACT_COMMENTER);
    await grant(other, artifact._id, AccessRoleIds.ARTIFACT_COMMENTER);
    const [{ noteId }, { noteId: second }] = (await keep(author, url)).body.notes;
    const remove = (user: string, id: string) => call(user, 'delete', `${url}/notes/${id}`);
    const refused = await remove(other, noteId);
    expect([refused.status, refused.body]).toEqual([404, { error: { code: 'note_not_found' } }]);
    expect((await remove(newUser(), noteId)).body).toEqual(notFound);
    await mongoose.models.AclEntry.updateOne(
      { principalId: new mongoose.Types.ObjectId(author) },
      { permBits: 1 },
    );
    expect((await keep(author, url)).body).toEqual(forbidden);
    expect((await remove(author, noteId)).status).toBe(204);
    expect((await remove(author, noteId)).status).toBe(404);
    expect((await remove(owner, second)).status).toBe(204);
    expect((await call(owner, 'get', url)).body.artifact).not.toHaveProperty('isNoted');
  });

  it('are neither kept, read nor deleted where that is off, and come back with it', async () => {
    const user = newUser();
    const { url } = await create(user);
    const [{ noteId }] = (await keep(user, url)).body.notes;
    for (const markup of [{ enabled: true }, { enabled: false, keep: true }]) {
      settings = { markup };
      const answers = await Promise.all([
        keep(user, url),
        call(user, 'get', `${url}/notes`),
        call(user, 'delete', `${url}/notes/${noteId}`),
      ]);
      for (const { status, body } of answers) {
        expect([status, body]).toEqual([403, { error: { code: 'markup_disabled' } }]);
      }
      expect((await call(newUser(), 'get', `${url}/notes`)).body).toEqual(notFound);
    }
    settings = { markup: { enabled: true, keep: true } };
    expect(await list(user, url)).toHaveLength(2);
  });

  describe('without names', () => {
    const name = (user: string, url: string, isNamed: boolean) =>
      call(user, 'put', `${url}/note-names`, { isNamed });
    const unnamed = { ...kept, isNamed: false };
    type Shown = { author?: string; reader?: number; isUnnamed?: true; createdAt: string };
    const who = async (user: string, url: string) =>
      (await list(user, url)).map(({ author, reader, isUnnamed }: Shown) =>
        isUnnamed ? (reader ?? 'somebody') : author,
      );

    async function shared() {
      const people = await Promise.all(['Olga', 'Edda', 'Carl', 'Vera'].map(named));
      const [owner, editor, commenter, viewer] = people;
      const { url, artifact } = await create(owner);
      await grant(editor, artifact._id, AccessRoleIds.ARTIFACT_EDITOR);
      await grant(commenter, artifact._id, AccessRoleIds.ARTIFACT_COMMENTER);
      await grant(viewer, artifact._id, AccessRoleIds.ARTIFACT_VIEWER);
      return { url, owner, editor, commenter, viewer, people };
    }

    it('tell nobody who wrote them, or at what time, the owner included', async () => {
      const { url, owner, editor, commenter, people } = await shared();
      expect((await name(owner, url, false)).body.hidesNames).toBe(true);
      const answers = [
        await keep(commenter, url, unnamed),
        await keep(editor, url, unnamed),
        ...(await Promise.all(people.map((person) => call(person, 'get', `${url}/notes`)))),
      ];
      for (const { status, body } of answers) {
        expect(status).toBeLessThan(300);
        const said = JSON.stringify(body);
        for (const secret of [...people, 'Olga', 'Edda', 'Carl', 'Vera']) {
          expect(said).not.toContain(secret);
        }
        for (const { createdAt } of body.notes) {
          expect(createdAt).toMatch(/^\d{4}-\d\d-\d\d$/);
        }
      }
      expect(await who(owner, url)).toEqual([1, 1, 2, 2]);
      const own = (await list(commenter, url)).map(({ isOwn }: { isOwn: boolean }) => isOwn);
      expect(own).toEqual([true, true, false, false]);
    });

    it('stay so when names are shown again, and hide the names of older ones without a number', async () => {
      const { url, owner, commenter, viewer } = await shared();
      await keep(commenter, url);
      expect(await who(viewer, url)).toEqual(['Carl', 'Carl']);
      await name(owner, url, false);
      await keep(commenter, url, unnamed);
      expect(await who(viewer, url)).toEqual(['somebody', 'somebody', 1, 1]);
      for (const isNamed of [true, false, true]) {
        expect((await name(owner, url, isNamed)).status).toBe(200);
      }
      expect(await who(viewer, url)).toEqual(['Carl', 'Carl', 1, 1]);
      expect((await call(viewer, 'get', url)).body.artifact).not.toHaveProperty('hidesNames');
    });

    it('are not kept in another way than their author was told', async () => {
      const { url, owner, commenter } = await shared();
      const changed = [409, { error: { code: 'names_changed' } }];
      const early = await keep(commenter, url, unnamed);
      expect([early.status, early.body]).toEqual(changed);
      await name(owner, url, false);
      const late = await keep(commenter, url);
      expect([late.status, late.body]).toEqual(changed);
      expect(await list(owner, url)).toEqual([]);
      const { isNamed: _isNamed, ...untold } = kept;
      expect((await keep(commenter, url, untold)).status).toBe(400);
    });

    it('are for whoever may share the artifact to decide, while notes are on', async () => {
      const { url, owner, editor, commenter } = await shared();
      for (const person of [editor, commenter]) {
        expect((await name(person, url, false)).body).toEqual(forbidden);
      }
      expect((await name(newUser(), url, false)).body).toEqual(notFound);
      expect((await call(owner, 'put', `${url}/note-names`, { isNamed: 'no' })).status).toBe(400);
      settings = { markup: { enabled: true } };
      expect((await name(owner, url, false)).status).toBe(403);
    });
  });

  it('take nothing that a page could have written', async () => {
    const user = newUser();
    const { url } = await create(user);
    const [pin] = kept.marks;
    const last = await keep(user, url, { ...kept, marks: [{ ...pin, scroll: 32_760 }] });
    expect(last.status).toBe(201);
    await call(user, 'delete', `${url}/notes/${last.body.notes[0].noteId}`);
    const wrong: object[] = [
      { ...pin, element: { name: 'h1', text: 'Hi' } },
      { ...pin, points: [['PRIVATE', 1]] },
      { ...pin, points: [[500.5, 250]] },
      { ...pin, points: [[500, 250, 1]] },
      {
        ...pin,
        points: [
          [500, 250],
          [1, 1],
        ],
      },
      { ...pin, scroll: 97 },
      { ...pin, scroll: -8 },
      { ...pin, scroll: 32_768 },
      { ...pin, scroll: 'PRIVATE' },
      { ...pin, isInPart: 'PRIVATE' },
      { ...pin, isFixed: 'PRIVATE' },
      { ...pin, type: 'pen' },
      { ...pin, note: 'x'.repeat(501) },
    ];
    for (const mark of wrong) {
      const { status, body } = await keep(user, url, { ...kept, marks: [mark] });
      expect([status, body]).toEqual([400, { error: { code: 'invalid_request' } }]);
    }
    expect((await keep(user, url, { ...kept, page: 'PRIVATE' })).status).toBe(400);
    expect((await keep(user, url, { ...kept, marks: [] })).status).toBe(400);
    expect(await list(user, url)).toEqual([]);
  });

  it('keep the words of a person without signs that hide or turn them', async () => {
    const user = newUser();
    const { url } = await create(user);
    const marks = ['a\u202eb\nc', ' \u0000 '].map((note) => ({ ...kept.marks[0], note }));
    const { notes } = (await keep(user, url, { ...kept, marks })).body;
    expect(notes.map(({ note }: { note?: string }) => note)).toEqual(['a b c', undefined]);
  });

  it('are refused by the content filters before they are stored', async () => {
    const user = newUser();
    const { url } = await create(user);
    filters = { files: rule };
    const refused = await keep(user, url, {
      ...kept,
      marks: [{ ...kept.marks[0], note: secret }],
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('content_filter_block');
    expect(await list(user, url)).toEqual([]);
  });

  it('stay with their version, and do not come along into a copy', async () => {
    const user = newUser();
    const { url } = await create(user);
    await keep(user, url);
    expect((await keep(user, url, kept, 9)).body).toEqual({ error: { code: 'version_not_found' } });
    await call(user, 'post', `${url}/versions`, { baseVersion: 1, files: [text('b.css')] });
    const { notes } = (await keep(user, url, kept, 2)).body;
    expect(notes.map(({ version }: { version: number }) => version)).toEqual([1, 1, 2, 2]);
    const { artifact } = (await call(user, 'post', `${url}/copy`, { version: 1 })).body;
    expect(artifact).not.toHaveProperty('isNoted');
    expect(await list(user, `/${artifact.artifactId}`)).toEqual([]);
  });

  it('say that the artifact is full', async () => {
    const user = newUser();
    const { url } = await create(user);
    settings = { markup: { enabled: true, keep: true, maxNotesPerPerson: 2 } };
    expect((await keep(user, url)).status).toBe(201);
    const refused = await keep(user, url);
    expect([refused.status, refused.body]).toEqual([409, { error: { code: 'notes_full' } }]);
  });
});
