import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { promises as fs, createReadStream } from 'node:fs';
import {
  logger,
  AppService,
  createModels,
  createMethods,
  tenantStorage,
} from '@librechat/data-schemas';
import {
  FileSources,
  SystemRoles,
  configSchema,
  ResourceType,
  PrincipalType,
  PermissionBits,
} from 'librechat-data-provider';
import type { AllMethods, AppConfig, ArtifactSnapshot } from '@librechat/data-schemas';
import type { Express } from 'express';
import type { ArtifactStorageStrategy } from '../store';
import type { OriginMountDeps } from './mount';
import type { PersonGrant } from './token';
import { checkStoredAccountBan } from '~/auth/ban';
import { createArtifactAccess } from '../access';
import { createArtifactStore } from '../store';
import { createArtifactMount } from './mount';
import { createViewTokens } from './token';
import { credentialsOf } from './viewer';
import { createViewLinks } from './link';

const HOST = 'artifacts.example.com';
const LARGE = 'é'.repeat(64 * 1024);
/** Not valid UTF-8, so it would change if it were read as text. */
const IMAGE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0xc3]);
const env = { DOMAIN_CLIENT: 'https://chat.example.com', CREDS_KEY: 'c3'.repeat(32) };
const tokens = createViewTokens({ current: env.CREDS_KEY });
const limits = {
  fileSize: 1 << 21,
  versionSize: 1 << 21,
  files: 9,
  versions: 9,
  labelled: 9,
  uploads: 1,
};

let root: string;
let server: MongoMemoryServer;
let db: AllMethods;
const errors = jest.fn();
/** What the ban log holds, by account. */
const bans = new Map<string, unknown>();

/** The local file strategy, reduced to what a store needs, on a real directory. */
const disk = {
  saveBuffer: async ({ userId, fileName, buffer }) => {
    await fs.writeFile(path.join(root, fileName), buffer);
    return `/uploads/${userId}/${fileName}`;
  },
  deleteFile: async () => undefined,
  getDownloadStream: async (_req, filepath) =>
    createReadStream(path.join(root, path.basename(filepath))),
} satisfies ArtifactStorageStrategy;
const store = createArtifactStore({
  getFileStrategy: () => FileSources.local,
  getStrategyFunctions: () => disk,
});

beforeAll(async () => {
  logger.silent = true;
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'exhibit-mount-'));
  await fs.mkdir(path.join(root, 'exhibit'));
  await fs.writeFile(
    path.join(root, 'exhibit/manifest.json'),
    JSON.stringify({ 'src/exhibit/reader/main.tsx': { file: 'main-1.js' } }),
  );
  server = await MongoMemoryServer.create();
  /** The indexes of every other model would keep the first test waiting. */
  await mongoose.connect(server.getUri(), { autoIndex: false });
  createModels(mongoose);
  db = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
  await fs.rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  errors.mockClear();
  bans.clear();
});

async function configure(origin?: object, dist = root, enabled = true): Promise<AppConfig> {
  const config = configSchema.parse({ version: '1.3.19', exhibits: { enabled, origin } });
  const publicPath = path.resolve(__dirname, '../../../../../client/public');
  const paths = { dist, publicPath, uploads: root, imageOutput: root };
  return { ...(await AppService({ config })), paths };
}

async function start(
  origin: object | undefined = { url: `https://${HOST}` },
  extra: Partial<OriginMountDeps> = {},
  dist = root,
): Promise<Express> {
  const app = express();
  const config = await configure(origin, dist);
  const mount = createArtifactMount({
    db,
    check: createArtifactAccess({ db, hasCapability: async () => true }),
    getAppConfig: async () => config,
    isBanned: (id) =>
      checkStoredAccountBan(id, () => ({ get: async (key) => bans.get(key) }), true),
    openPublicLink: async () => null,
    openChatArtifact: async () => null,
    env,
    store,
    logger: { error: errors },
    loadConfig: async () => config,
    ...extra,
  });
  await mount(app, config);
  app.use((_req, res) => {
    res.send('librechat');
  });
  return app;
}

const inTenant = <T>(run: () => Promise<T>, tenantId = 'acme'): Promise<T> =>
  tenantStorage.run({ tenantId }, run);

const setGrant = (id: string, userId: string, bits: PermissionBits): Promise<unknown> =>
  db.grantPermission(PrincipalType.USER, userId, ResourceType.ARTIFACT, id, bits, userId);

const addUser = async (tenantId = 'acme'): Promise<string> => {
  const name = new mongoose.Types.ObjectId().toString();
  const email = `${name}@example.com`;
  const user = await inTenant(
    async () => mongoose.models.User.create({ name, email, provider: 'local', tenantId }),
    tenantId,
  );
  return user._id.toString();
};

const setRole = (USE: boolean, tenantId = 'acme'): Promise<unknown> =>
  inTenant(
    async () =>
      mongoose.models.Role.updateOne(
        { name: SystemRoles.USER },
        { $set: { 'permissions.ARTIFACTS.USE': USE } },
        { upsert: true },
      ),
    tenantId,
  );

/** An artifact whose author owns it. */
function create(tenantId: string): Promise<ArtifactSnapshot> {
  return inTenant(async () => {
    const config = await configure();
    await setRole(true, tenantId);
    const author = new mongoose.Types.ObjectId(await addUser(tenantId));
    const files = [
      { path: 'index.html', content: '<!doctype html><h1>Hi</h1>' },
      { path: 'large.txt', content: LARGE },
      { path: 'image.png', content: IMAGE },
    ];
    const result = await db.createArtifact(
      { author, title: 'Report', kind: 'html', files, entry: 'index.html' },
      limits,
      store.createReserver({ config, userId: author.toString(), tenantId }),
    );
    if (!result.ok) {
      throw new Error(result.error.code);
    }
    await setGrant(result.value.artifact._id.toString(), author.toString(), PermissionBits.VIEW);
    return result.value;
  }, tenantId);
}

const get = (
  app: Express,
  { artifact }: ArtifactSnapshot,
  file: string,
  grant: Partial<PersonGrant> = {},
): request.Test => {
  const signed = tokens?.sign({
    userId: artifact.author.toString(),
    credentials: 0,
    artifactId: artifact.artifactId,
    version: 1,
    tenantId: artifact.tenantId,
    ...grant,
  });
  return request(app)
    .get(`/exhibit/${signed?.token}/${file}`)
    .set({ Host: HOST, 'Sec-Fetch-Dest': 'iframe' });
};

describe('createArtifactMount', () => {
  it('serves small files from the database and large ones from file storage', async () => {
    const [app, made] = await Promise.all([start(), create('acme')]);
    const view = await get(app, made, 'view');
    expect(view.headers['content-security-policy']).toContain(
      'frame-ancestors https://chat.example.com',
    );
    expect((await get(app, made, 'files/index.html')).text).toContain('<h1>Hi</h1>');
    expect((await get(app, made, 'files/large.txt')).text).toBe(LARGE);
    expect((await get(app, made, 'files/image.png')).body).toEqual(IMAGE);
    expect(errors).not.toHaveBeenCalled();
  });

  it('finds nothing in another tenant, for another version or once deletion has started', async () => {
    const [app, made] = await Promise.all([start(), create('acme')]);
    expect((await get(app, made, 'files/index.html', { tenantId: 'other' })).status).toBe(404);
    expect((await get(app, made, 'files/index.html', { tenantId: undefined })).status).toBe(404);
    expect((await get(app, made, 'files/index.html', { version: 2 })).status).toBe(404);
    await inTenant(async () => db.tombstoneArtifact(made.artifact.artifactId));
    expect((await get(app, made, 'files/index.html')).status).toBe(404);
  });

  it('serves an artifact of a shared chat only in the tenant its address was made for', async () => {
    const made = await create('acme');
    const { artifactId } = made.artifact;
    const asked = { shareId: 'share_0123456789', artifactId, version: 1 };
    const signed = tokens?.sign({ ...asked, tenantId: 'acme' });
    const statusIn = async (tenantId?: string) => {
      const openChatArtifact = async () => ({
        tenantId,
        version: 1,
        title: 'Report',
        kind: 'html' as const,
        hasEmbeds: false,
      });
      const app = await start(undefined, { openChatArtifact });
      const answer = await request(app)
        .get(`/exhibit/${signed?.token}/files/index.html`)
        .set({ Host: HOST, 'Sec-Fetch-Dest': 'iframe' });
      return answer.status;
    };
    expect(await statusIn('acme')).toBe(200);
    expect(await statusIn('other')).toBe(404);
    expect(await statusIn()).toBe(404);
  });

  describe('for the person an address was made for', () => {
    const statusFor = async (app: Express, made: ArtifactSnapshot, userId?: string) =>
      (await get(app, made, 'files/index.html', userId ? { userId } : {})).status;
    /** Later than an answer is used again. */
    const passTime = (): void => {
      const now = Date.now() + 31_000;
      jest.spyOn(Date, 'now').mockReturnValue(now);
    };
    let app: Express;
    let made: ArtifactSnapshot;
    beforeEach(async () => {
      [app, made] = await Promise.all([start(), create('acme')]);
    });
    afterEach(() => {
      jest.restoreAllMocks();
      delete process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION;
    });

    it('opens with an address from after the change of a password', async () => {
      const userId = made.artifact.author.toString();
      const changed = new Date();
      await inTenant(async () =>
        mongoose.models.User.updateOne({ _id: userId }, { credentialsChangedAt: changed }),
      );
      expect(await statusFor(app, made)).toBe(404);
      /** The account of a request can come from a cache, with its dates as text. */
      const credentials = credentialsOf({ credentialsChangedAt: changed.toISOString() });
      expect((await get(app, made, 'view', { credentials })).status).toBe(200);
    });

    it('opens for a reader, from the moment of the grant', async () => {
      const reader = await addUser();
      expect(await statusFor(app, made, reader)).toBe(404);
      await inTenant(() => setGrant(made.artifact._id.toString(), reader, PermissionBits.VIEW));
      expect(await statusFor(app, made, reader)).toBe(200);
    });

    it('is closed to an account of another tenant and to one that never was', async () => {
      const id = made.artifact._id.toString();
      const strangers = [await addUser('other'), new mongoose.Types.ObjectId().toString()];
      for (const stranger of strangers) {
        await inTenant(() => setGrant(id, stranger, PermissionBits.VIEW));
        expect(await statusFor(app, made, stranger)).toBe(404);
      }
    });

    it.each<[string, (userId: string) => Promise<unknown>]>([
      [
        'the grant is taken away',
        () => db.deleteAclEntries({ resourceId: made.artifact._id, resourceType: 'artifact' }),
      ],
      ['the role may no longer use artifacts', () => setRole(false)],
      [
        'the account is being deleted',
        async (userId) =>
          mongoose.models.User.updateOne(
            { _id: userId },
            { agentTriggerDeletionStartedAt: new Date() },
          ),
      ],
      [
        'the password has changed',
        async (_id) =>
          mongoose.models.User.updateOne({ _id }, { credentialsChangedAt: new Date(5_000) }),
      ],
      [
        'a second factor was added',
        async (_id) =>
          mongoose.models.User.updateOne({ _id }, { twoFactorEnrolledAt: new Date(5_000) }),
      ],
      [
        'a second factor is required',
        async () => {
          process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION = 'true';
        },
      ],
      [
        'the account is banned',
        async (userId) => bans.set(userId, { expiresAt: Date.now() + 3_600_000 }),
      ],
      ['the account is gone', async (_id) => mongoose.models.User.deleteOne({ _id })],
      ['the artifact is deleted', () => db.tombstoneArtifact(made.artifact.artifactId)],
    ])('closes within half a minute once %s', async (_name, change) => {
      const { headers } = await get(app, made, 'files/index.html');
      expect(headers['cache-control']).toBe('private, no-cache, no-transform');
      await inTenant(() => change(made.artifact.author.toString()));
      passTime();
      /** Also for a browser that has the file. */
      const again = await get(app, made, 'files/index.html').set('If-None-Match', headers.etag);
      expect(again.status).toBe(404);
      expect((await get(app, made, 'view')).status).toBe(404);
    });

    it('closes where an admin has switched artifacts off for that person', async () => {
      const off = await configure({ url: `https://${HOST}` }, root, false);
      const closed = await start(undefined, { getAppConfig: async () => off });
      expect(await statusFor(closed, made)).toBe(404);
    });

    it('opens again after a ban, and stays closed while the ban log cannot be read', async () => {
      bans.set(made.artifact.author.toString(), { expiresAt: Date.now() - 1 });
      expect(await statusFor(app, made)).toBe(200);
      const isBanned = jest.fn().mockRejectedValue(new Error('PRIVATE'));
      expect(await statusFor(await start(undefined, { isBanned }), made)).toBe(500);
      expect(JSON.stringify(errors.mock.calls)).not.toContain('PRIVATE');
    });

    it('does not take a failed lookup for an answer', async () => {
      const getAppConfig = jest.fn().mockRejectedValueOnce(new Error('PRIVATE'));
      const broken = await start(undefined, { getAppConfig });
      getAppConfig.mockResolvedValue(await configure({ url: `https://${HOST}` }));
      expect(await statusFor(broken, made)).toBe(500);
      expect(await statusFor(broken, made)).toBe(200);
    });

    it('asks once for all files of a page, and once more when it is opened again later', async () => {
      const queries: string[] = [];
      mongoose.set('debug', (collection: string) => queries.push(collection));
      const count = (): string[] => queries.splice(0).sort();
      try {
        const files = ['view', 'files/index.html', 'files/large.txt', 'files/image.png'];
        const [, page] = await Promise.all(files.map((file) => get(app, made, file)));
        const asked = ['aclentries', 'artifacts', 'artifactversions', 'groups', 'roles', 'users'];
        const content = ['artifactblobs', 'artifactblobs', 'artifactblobs'];
        expect(count()).toEqual([...asked, ...content].sort());
        await get(app, made, 'files/index.html').set('If-None-Match', page.headers.etag);
        expect(count()).toEqual([]);
        passTime();
        await get(app, made, 'files/index.html').set('If-None-Match', page.headers.etag);
        expect(count()).toEqual(asked);
      } finally {
        mongoose.set('debug', false);
      }
    });
  });

  it('serves the address that a person is given, and gives none where it serves nothing', async () => {
    const url = 'https://{artifact}.example.com';
    const [app, config, made] = await Promise.all([
      start({ url }),
      configure({ url }),
      create('acme'),
    ]);
    const { artifactId, tenantId } = made.artifact;
    const userId = made.artifact.author.toString();
    const grant = { userId, credentials: 0, artifactId, tenantId, version: 1 };
    const links = createViewLinks(env);
    const link = new URL(links(grant, config)?.url ?? '');
    const headers = { Host: link.host, 'Sec-Fetch-Dest': 'iframe' };
    const page = await request(app).get(link.pathname).set(headers);
    expect(page.status).toBe(200);
    expect(page.headers['content-security-policy']).toContain(link.origin);

    for (const origin of [undefined, { url: env.DOMAIN_CLIENT }]) {
      expect(links(grant, await configure(origin))).toBeNull();
    }
    expect(createViewLinks({ DOMAIN_CLIENT: env.DOMAIN_CLIENT })(grant, config)).toBeNull();
  });

  it('answers 500 without details when storage fails', async () => {
    const read = async (): Promise<Buffer> => {
      throw new Error('PRIVATE-STORAGE-DETAIL');
    };
    const [app, made] = await Promise.all([start(undefined, { store: { read } }), create('acme')]);
    const response = await get(app, made, 'files/large.txt');
    expect(response.status).toBe(500);
    expect(response.text).not.toContain('PRIVATE');
    expect(JSON.stringify(errors.mock.calls)).not.toContain('/exhibit/');
  });

  it.each([
    ['no address', { url: '' }, 0],
    ['the address of LibreChat', { url: 'https://chat.example.com' }, 1],
    ['an address with a path', { url: 'https://example.com/a' }, 1],
  ])('serves nothing with %s', async (_name, origin, reported) => {
    const [app, made] = await Promise.all([start(origin), create('acme')]);
    expect((await get(app, made, 'files/index.html')).text).toBe('librechat');
    expect(errors).toHaveBeenCalledTimes(reported);
  });

  it.each([
    ['the client was not built', {}, 'none'],
    ['there is no key to sign with', { env: { DOMAIN_CLIENT: env.DOMAIN_CLIENT } }, ''],
  ])('keeps the address closed when %s', async (_name, extra, dist) => {
    const app = await start(undefined, extra, path.join(root, dist));
    expect(errors).toHaveBeenCalledTimes(1);
    for (const address of ['/', '/api/config']) {
      expect((await request(app).get(address).set('Host', HOST)).status).toBe(404);
      expect((await request(app).get(address)).text).toBe('librechat');
    }
  });
});
