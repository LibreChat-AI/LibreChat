import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { Types } from 'mongoose';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import type { RequestHandler } from 'express';
import type { ImageAuthorizationDeps } from '~/images/authorization';
import type { AzureImageDeps } from './azure-images';
import { createAzureImageHandler, createAzureImageResolver } from './azure-images';
import { createImageAuthorizationMiddleware } from '~/images/authorization';
import staticCache from '~/api/server/utils/staticCache';
import { canReadFile } from '~/files/access';

const OWNER_ID = '65cfb246f7ecadb8b1e8036c';
const VIEWER_ID = '65cfb246f7ecadb8b1e8036b';
const AGENT_DB_ID = '65cfb246f7ecadb8b1e8036d';
const BASE = 'https://account.blob.core.windows.net/files';
const IMAGE = 'file-1__photo one.webp';
const AGENT_AVATAR = 'agent-agent_abc123-avatar-12345.png';
const BYTES = Buffer.from('PRIVATE_IMAGE_BYTES');
const SAS = 'BlobEndpoint=https://account.blob.core.windows.net/;SharedAccessSignature=sv=1&sig=x';
const KEY = 'AccountName=account;AccountKey=a2V5;EndpointSuffix=core.windows.net';

const UNRECORDED = 'unrecorded.png';
const TOOL_IMAGE = 'file-2__chart.png';
const USER_AVATAR = 'avatar-12345.png';
const blobs = new Set([
  `images/${OWNER_ID}/${IMAGE}`,
  `images/${OWNER_ID}/${UNRECORDED}`,
  `images/${OWNER_ID}/${USER_AVATAR}`,
  `images/${OWNER_ID}/${AGENT_AVATAR}`,
  `uploads/${OWNER_ID}/${TOOL_IMAGE}`,
]);
const LOCAL = 'avatar-local.png';
const LOCAL_BYTES = Buffer.from('LOCAL_IMAGE_BYTES');
const root = mkdtempSync(join(tmpdir(), 'azure-images-'));
mkdirSync(join(root, OWNER_ID));
writeFileSync(join(root, OWNER_ID, LOCAL), LOCAL_BYTES);

function requireBlob(name: string) {
  if (name.endsWith('outage.png') || name.endsWith(LOCAL)) {
    throw Object.assign(new Error('ServiceUnavailable'), { statusCode: 503 });
  }
  if (!blobs.has(name)) {
    throw Object.assign(new Error('BlobNotFound'), { statusCode: 404 });
  }
}
const download = jest.fn(async (name: string) => {
  requireBlob(name);
  return { readableStreamBody: Readable.from([BYTES]) };
});
const getProperties = jest.fn(async (name: string) => {
  requireBlob(name);
  return { contentLength: BYTES.length };
});
const getBlobClient = (name: string) => ({
  /** The SDK URL of a client built from a SAS connection string carries the account SAS. */
  url: `${BASE}/${name.split('/').map(encodeURIComponent).join('/')}?sv=1&sig=x`,
  download: () => download(name),
  getProperties: () => getProperties(name),
});

function signUser(id: string): string {
  return jwt.sign({ id }, process.env.JWT_REFRESH_SECRET ?? '', { expiresIn: '1h' });
}

const toURL = (blob: string) => `${BASE}/${blob.split('/').map(encodeURIComponent).join('/')}`;

type Options = {
  env?: NodeJS.ProcessEnv;
  /** Stored URLs of the owner's file records. */
  files?: string[];
  fileTenant?: string;
  viewerTenant?: string;
  avatar?: string;
  agentAvatar?: string;
  trashedURL?: string;
  /** Attaches the owner's files to an agent the viewer has VIEW on. */
  sharedAgent?: boolean;
  secureImageLinks?: boolean;
};

const matches = (condition: unknown, value: string): boolean =>
  condition != null &&
  typeof condition === 'object' &&
  '$in' in condition &&
  Array.isArray(condition.$in) &&
  condition.$in.some((entry) => (entry instanceof RegExp ? entry.test(value) : entry === value));

const accountKey = { AZURE_STORAGE_CONNECTION_STRING: KEY, AZURE_STORAGE_PUBLIC_ACCESS: 'false' };

function createApp({
  env = accountKey,
  files = [toURL(`images/${OWNER_ID}/${IMAGE}`), toURL(`uploads/${OWNER_ID}/${TOOL_IMAGE}`)],
  fileTenant = 'tenant-a',
  viewerTenant = 'tenant-a',
  avatar,
  agentAvatar,
  trashedURL,
  sharedAgent = false,
  secureImageLinks = true,
}: Options = {}) {
  const azure: AzureImageDeps = { env, getContainer: async () => ({ getBlobClient }) };
  const deps: ImageAuthorizationDeps = {
    getAzureImages: createAzureImageResolver(azure),
    getAzureFiles: async (user, urls) =>
      files
        .filter((stored) => user === OWNER_ID && urls.includes(stored.split('?')[0]))
        .map((filepath) => ({ file_id: 'file-1', user, tenantId: fileTenant, filepath })),
    canReadFile: (viewer, file) =>
      canReadFile(viewer, file, {
        getAgents: async () =>
          sharedAgent ? [{ _id: AGENT_DB_ID, id: 'agent_abc123', author: OWNER_ID }] : [],
        getResourcePermissionsMap: async () => new Map([[AGENT_DB_ID, 1]]),
      }),
    isTrashedImagePath: async (_owner, paths) => trashedURL != null && paths.includes(trashedURL),
    parseCookies: (header) =>
      Object.fromEntries(header.split(';').map((part) => part.trim().split('=', 2))),
    isOpenIdReuseEnabled: () => false,
    isBanned: async () => false,
    getBasePath: () => '',
    findSession: async () => ({ _id: 'session' }),
    getUserById: async (id) =>
      id === OWNER_ID ? { tenantId: 'tenant-a', avatar } : { tenantId: viewerTenant },
    getAgent: async (query) =>
      agentAvatar && matches(query['avatar.filepath'], agentAvatar)
        ? {
            _id: new Types.ObjectId(AGENT_DB_ID),
            avatar: { filepath: agentAvatar, source: 'azure_blob' },
          }
        : null,
    getImageConfig: async () => ({ secureImageLinks }),
    getUserPrincipals: async () => [],
    hasCapabilityForPrincipals: async () => false,
    hasPermission: async () => true,
  };
  const app = express();
  app.use(
    '/images',
    createImageAuthorizationMiddleware({ secureImageLinks }, deps),
    staticCache(root, { skipGzipScan: true }) as RequestHandler,
    createAzureImageHandler(azure),
  );
  return app;
}

describe('Azure private image reads', () => {
  const { JWT_REFRESH_SECRET, ENFORCE_TWO_FACTOR_AUTHENTICATION } = process.env;
  beforeAll(() => {
    process.env.JWT_REFRESH_SECRET = 'azure-image-secret';
    process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION = 'false';
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    process.env.JWT_REFRESH_SECRET = JWT_REFRESH_SECRET;
    process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION = ENFORCE_TWO_FACTOR_AUTHENTICATION;
  });

  beforeEach(() => {
    download.mockClear();
  });

  const path = `/images/${OWNER_ID}/${encodeURIComponent(IMAGE)}`;

  const asUser = (id: string) => `refreshToken=${signUser(id)}`;

  it.each<[string, NodeJS.ProcessEnv]>([
    ['an account key', accountKey],
    [
      'a SAS connection string',
      { AZURE_STORAGE_CONNECTION_STRING: SAS, AZURE_STORAGE_PUBLIC_ACCESS: 'false' },
    ],
    [
      'a managed identity',
      { AZURE_STORAGE_ACCOUNT_NAME: 'account', AZURE_STORAGE_PUBLIC_ACCESS: 'false' },
    ],
  ])('streams a private image to its signed-in owner with %s', async (_name, env) => {
    const response = await request(createApp({ env }))
      .get(path)
      .set('Cookie', asUser(OWNER_ID))
      .expect(200);

    expect(Buffer.from(response.body)).toEqual(BYTES);
    expect(response.headers['content-type']).toBe('image/webp');
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(download).toHaveBeenCalledWith(`images/${OWNER_ID}/${IMAGE}`);
  });

  it('reads the blob the record names, including one saved with a signed query', async () => {
    const files = [`${toURL(`uploads/${OWNER_ID}/${TOOL_IMAGE}`)}?sv=1&sig=old`];
    await request(createApp({ files }))
      .get(`/images/${OWNER_ID}/${TOOL_IMAGE}`)
      .set('Cookie', asUser(OWNER_ID))
      .expect(200);
    expect(download).toHaveBeenCalledWith(`uploads/${OWNER_ID}/${TOOL_IMAGE}`);
  });

  it.each([true, false])(
    'never streams a blob no record names (secureImageLinks: %s)',
    async (secureImageLinks) => {
      const app = createApp({ secureImageLinks });
      const get = (file: string) =>
        request(app).get(`/images/${OWNER_ID}/${file}`).set('Cookie', asUser(OWNER_ID));
      await get(UNRECORDED).expect(404);
      await get('unknown.png').expect(404);
      await get(AGENT_AVATAR).expect(404);
      await get(USER_AVATAR).expect(404);
      expect(download).not.toHaveBeenCalled();
    },
  );

  it('keeps private blobs behind the file rule when image links are open', async () => {
    const app = createApp({ secureImageLinks: false });
    await request(app).get(path).set('Cookie', asUser(VIEWER_ID)).expect(403);
    await request(app).get(path).expect(401);
    expect(download).not.toHaveBeenCalled();
    await request(app).get(`/images/${OWNER_ID}/${LOCAL}`).expect(200);
    await request(app).get(path).set('Cookie', asUser(OWNER_ID)).expect(200);
  });

  it('shows a file to a viewer of an agent it is attached to, within the tenant only', async () => {
    const get = (options: Options) =>
      request(createApp({ sharedAgent: true, ...options }))
        .get(path)
        .set('Cookie', asUser(VIEWER_ID));
    await get({ viewerTenant: 'tenant-b' }).expect(403);
    expect(download).not.toHaveBeenCalled();
    await get({}).expect(200);
  });

  it('shows the current user avatar within the tenant', async () => {
    const avatar = `${toURL(`images/${OWNER_ID}/${USER_AVATAR}`)}?manual=true`;
    const get = (options: Options) =>
      request(createApp({ avatar, ...options }))
        .get(`/images/${OWNER_ID}/${USER_AVATAR}`)
        .set('Cookie', asUser(VIEWER_ID));
    await get({ viewerTenant: 'tenant-b' }).expect(403);
    expect(download).not.toHaveBeenCalled();
    await get({}).expect(200);
  });

  it('refuses an image in Trash, even to its owner, and reads nothing', async () => {
    const app = createApp({ trashedURL: toURL(`images/${OWNER_ID}/${IMAGE}`) });
    const cookie = asUser(OWNER_ID);

    await request(app).get(path).set('Cookie', cookie).expect(404);
    await request(app).head(path).set('Cookie', cookie).expect(404);
    expect(download).not.toHaveBeenCalled();
    await request(app).get(`/images/${OWNER_ID}/${LOCAL}`).set('Cookie', cookie).expect(200);
  });

  it('answers HEAD with the headers of the image and without downloading it', async () => {
    const app = createApp({
      files: [`images/${OWNER_ID}/${IMAGE}`, `images/${OWNER_ID}/outage.png`].map(toURL),
    });
    const cookie = asUser(OWNER_ID);
    const response = await request(app).head(path).set('Cookie', cookie).expect(200);

    expect(response.headers['content-type']).toBe('image/webp');
    expect(response.headers['content-length']).toBe(String(BYTES.length));
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.headers['vary']).toContain('Cookie');
    expect(getProperties).toHaveBeenCalledWith(`images/${OWNER_ID}/${IMAGE}`);

    await request(app).head(`/images/${OWNER_ID}/missing.png`).set('Cookie', cookie).expect(404);
    await request(app).head(`/images/${OWNER_ID}/outage.png`).set('Cookie', cookie).expect(502);
    expect(download).not.toHaveBeenCalled();
  });

  it('refuses another user and an anonymous request without reading the blob', async () => {
    const app = createApp();
    await request(app)
      .get(path)
      .set('Cookie', `refreshToken=${signUser(VIEWER_ID)}`)
      .expect(403);
    await request(app).get(path).expect(401);
    expect(download).not.toHaveBeenCalled();
  });

  it('serves an agent avatar whose stored filepath is the blob URL to a permitted viewer', async () => {
    const stored = `${BASE}/images/${OWNER_ID}/${AGENT_AVATAR}?manual=false`;
    const response = await request(createApp({ agentAvatar: stored }))
      .get(`/images/${OWNER_ID}/${AGENT_AVATAR}`)
      .set('Cookie', `refreshToken=${signUser(VIEWER_ID)}`)
      .expect(200);

    expect(Buffer.from(response.body)).toEqual(BYTES);
    expect(response.headers['content-type']).toBe('image/png');
  });

  it('serves local images without waiting on Azure and reports an Azure failure', async () => {
    const app = createApp({ files: [toURL(`images/${OWNER_ID}/outage.png`)] });
    const cookie = asUser(OWNER_ID);
    const local = await request(app)
      .get(`/images/${OWNER_ID}/${LOCAL}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(Buffer.from(local.body)).toEqual(LOCAL_BYTES);
    await request(app).get(`/images/${OWNER_ID}/outage.png`).set('Cookie', cookie).expect(502);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('answers 404 for a recorded blob that is gone', async () => {
    const app = createApp({ files: [toURL(`images/${OWNER_ID}/missing.png`)] });
    const response = await request(app)
      .get(`/images/${OWNER_ID}/missing.png`)
      .set('Cookie', asUser(OWNER_ID));
    expect(response.status).toBe(404);
  });

  it.each([
    `/images/${OWNER_ID}/..%2F${VIEWER_ID}%2Fsecret.png`,
    `/images/${OWNER_ID}/..%5C${VIEWER_ID}%5Csecret.png`,
    `/images/${OWNER_ID}/%2E%2E%2F%2E%2E%2Fsecret.png`,
    `/images/${OWNER_ID}/${VIEWER_ID}/secret.png`,
    `/images/uploads/${OWNER_ID}/${TOOL_IMAGE}`,
    `/images/${OWNER_ID}/photo.png%00.webp`,
    `/images/${OWNER_ID}/notes.txt`,
    `/images/${OWNER_ID}/page.svg`,
  ])('streams nothing for %s', async (target) => {
    for (const secureImageLinks of [true, false]) {
      const response = await request(createApp({ secureImageLinks }))
        .get(target)
        .set('Cookie', asUser(OWNER_ID));
      expect(response.status).toBeGreaterThanOrEqual(400);
    }
    expect(download).not.toHaveBeenCalled();
  });

  it.each<[string, NodeJS.ProcessEnv]>([
    ['a public container', { AZURE_STORAGE_CONNECTION_STRING: SAS }],
    ['a deployment without Azure', { AZURE_STORAGE_PUBLIC_ACCESS: 'false' }],
  ])('leaves %s to the local image route', async (_name, env) => {
    await request(createApp({ env })).get(path).set('Cookie', asUser(OWNER_ID)).expect(404);
    expect(download).not.toHaveBeenCalled();
  });
});
