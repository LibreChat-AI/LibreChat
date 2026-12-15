import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { promises as fs, createReadStream } from 'node:fs';
import { FileSources, configSchema } from 'librechat-data-provider';
import {
  logger,
  AppService,
  createModels,
  createMethods,
  tenantStorage,
} from '@librechat/data-schemas';
import type { AllMethods, AppConfig, ArtifactSnapshot } from '@librechat/data-schemas';
import type { Express } from 'express';
import type { ArtifactStorageStrategy } from '../store';
import type { OriginMountDeps } from './mount';
import { createArtifactStore } from '../store';
import { createArtifactMount } from './mount';
import { createViewTokens } from './token';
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
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  db = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
  await fs.rm(root, { recursive: true, force: true });
});

beforeEach(() => errors.mockClear());

async function configure(origin?: object, dist = root): Promise<AppConfig> {
  const config = configSchema.parse({ version: '1.3.19', exhibits: { origin } });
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

function create(tenantId: string): Promise<ArtifactSnapshot> {
  return tenantStorage.run({ tenantId }, async () => {
    const config = await configure();
    const author = new mongoose.Types.ObjectId();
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
    return result.value;
  });
}

const get = (
  app: Express,
  { artifact }: ArtifactSnapshot,
  file: string,
  grant: { tenantId?: string; version?: number } = {},
): request.Test => {
  const signed = tokens?.sign({
    artifactId: artifact.artifactId,
    version: 1,
    tenantId: artifact.tenantId,
    ...grant,
  });
  return request(app).get(`/exhibit/${signed?.token}/${file}`).set('Host', HOST);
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
    await tenantStorage.run({ tenantId: 'acme' }, async () =>
      db.tombstoneArtifact(made.artifact.artifactId),
    );
    expect((await get(app, made, 'files/index.html')).status).toBe(404);
  });

  it('serves the address that a person is given, and gives none where it serves nothing', async () => {
    const url = 'https://{artifact}.example.com';
    const [app, config, made] = await Promise.all([
      start({ url }),
      configure({ url }),
      create('acme'),
    ]);
    const { artifactId, tenantId } = made.artifact;
    const grant = { artifactId, tenantId, version: 1 };
    const links = createViewLinks(env);
    const link = new URL(links(grant, config)?.url ?? '');
    const page = await request(app).get(link.pathname).set('Host', link.host);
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
