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
import { createAzureImageHandler, createAzureImageURL } from './azure-images';
import { createImageAuthorizationMiddleware } from '~/images/authorization';
import staticCache from '~/api/server/utils/staticCache';

const OWNER_ID = '65cfb246f7ecadb8b1e8036c';
const VIEWER_ID = '65cfb246f7ecadb8b1e8036b';
const AGENT_DB_ID = '65cfb246f7ecadb8b1e8036d';
const BASE = 'https://account.blob.core.windows.net/files';
const IMAGE = 'file-1__photo one.webp';
const AGENT_AVATAR = 'agent-agent_abc123-avatar-12345.png';
const BYTES = Buffer.from('PRIVATE_IMAGE_BYTES');
const SAS = 'BlobEndpoint=https://account.blob.core.windows.net/;SharedAccessSignature=sv=1&sig=x';
const KEY = 'AccountName=account;AccountKey=a2V5;EndpointSuffix=core.windows.net';

const blobs = new Set([`images/${OWNER_ID}/${IMAGE}`, `images/${OWNER_ID}/${AGENT_AVATAR}`]);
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

function createApp(env: NodeJS.ProcessEnv, agentAvatar?: string, trashedURL?: string) {
  const azure: AzureImageDeps = { env, getContainer: async () => ({ getBlobClient }) };
  const deps: ImageAuthorizationDeps = {
    getStoredImageURL: createAzureImageURL(azure),
    isTrashedImagePath: async (_owner, paths) => trashedURL != null && paths.includes(trashedURL),
    parseCookies: (header) =>
      Object.fromEntries(header.split(';').map((part) => part.trim().split('=', 2))),
    isOpenIdReuseEnabled: () => false,
    getBasePath: () => '',
    findSession: async () => ({ _id: 'session' }),
    getUserById: async () => ({ tenantId: 'tenant-a' }),
    getAgent: async (query) => {
      const paths = query['avatar.filepath'];
      return agentAvatar &&
        paths != null &&
        typeof paths === 'object' &&
        '$in' in paths &&
        paths.$in?.includes(agentAvatar)
        ? { _id: new Types.ObjectId(AGENT_DB_ID) }
        : null;
    },
    getUserPrincipals: async () => [],
    hasCapabilityForPrincipals: async () => false,
    hasPermission: async () => true,
  };
  const app = express();
  app.use(
    '/images',
    createImageAuthorizationMiddleware({}, deps),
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

  const privateSas = { AZURE_STORAGE_CONNECTION_STRING: SAS, AZURE_STORAGE_PUBLIC_ACCESS: 'false' };
  const path = `/images/${OWNER_ID}/${encodeURIComponent(IMAGE)}`;

  it('streams a private-container image to its signed-in owner', async () => {
    const response = await request(createApp(privateSas))
      .get(path)
      .set('Cookie', `refreshToken=${signUser(OWNER_ID)}`)
      .expect(200);

    expect(Buffer.from(response.body)).toEqual(BYTES);
    expect(response.headers['content-type']).toBe('image/webp');
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(download).toHaveBeenCalledWith(`images/${OWNER_ID}/${IMAGE}`);
  });

  it('refuses an image in Trash, even to its owner, and reads nothing', async () => {
    const url = createAzureImageURL({
      env: privateSas,
      getContainer: async () => ({ getBlobClient }),
    });
    const app = createApp(privateSas, undefined, await url(OWNER_ID, IMAGE));
    const cookie = `refreshToken=${signUser(OWNER_ID)}`;

    await request(app).get(path).set('Cookie', cookie).expect(404);
    await request(app).head(path).set('Cookie', cookie).expect(404);
    expect(download).not.toHaveBeenCalled();
    await request(app).get(`/images/${OWNER_ID}/${LOCAL}`).set('Cookie', cookie).expect(200);
  });

  it('answers HEAD with the headers of the image and without downloading it', async () => {
    const app = createApp(privateSas);
    const cookie = `refreshToken=${signUser(OWNER_ID)}`;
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
    const app = createApp(privateSas);
    await request(app)
      .get(path)
      .set('Cookie', `refreshToken=${signUser(VIEWER_ID)}`)
      .expect(403);
    await request(app).get(path).expect(401);
    expect(download).not.toHaveBeenCalled();
  });

  it('serves an agent avatar whose stored filepath is the blob URL to a permitted viewer', async () => {
    const stored = `${BASE}/images/${OWNER_ID}/${AGENT_AVATAR}?manual=false`;
    const response = await request(createApp(privateSas, stored))
      .get(`/images/${OWNER_ID}/${AGENT_AVATAR}`)
      .set('Cookie', `refreshToken=${signUser(VIEWER_ID)}`)
      .expect(200);

    expect(Buffer.from(response.body)).toEqual(BYTES);
    expect(response.headers['content-type']).toBe('image/png');
  });

  it('serves local images without waiting on Azure and reports an Azure failure', async () => {
    const app = createApp(privateSas);
    const cookie = `refreshToken=${signUser(OWNER_ID)}`;
    const local = await request(app)
      .get(`/images/${OWNER_ID}/${LOCAL}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(Buffer.from(local.body)).toEqual(LOCAL_BYTES);
    await request(app).get(`/images/${OWNER_ID}/outage.png`).set('Cookie', cookie).expect(502);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('falls through for a missing blob or a path outside the image layout', async () => {
    const app = createApp(privateSas);
    const cookie = `refreshToken=${signUser(OWNER_ID)}`;
    await request(app).get(`/images/${OWNER_ID}/missing.png`).set('Cookie', cookie).expect(404);
    await request(app).get(`/images/${OWNER_ID}/notes.txt`).set('Cookie', cookie).expect(404);
    await request(app)
      .get(`/images/${OWNER_ID}/..%2F..%2Fother%2Fsecret.png`)
      .set('Cookie', cookie)
      .expect(403);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it.each<[string, NodeJS.ProcessEnv]>([
    [
      'a private AccountKey container',
      { AZURE_STORAGE_CONNECTION_STRING: KEY, AZURE_STORAGE_PUBLIC_ACCESS: 'false' },
    ],
    ['a public SAS container', { AZURE_STORAGE_CONNECTION_STRING: SAS }],
    ['a managed-identity container', { AZURE_STORAGE_PUBLIC_ACCESS: 'false' }],
  ])('leaves %s to the local image route', async (_name, env) => {
    await request(createApp(env))
      .get(path)
      .set('Cookie', `refreshToken=${signUser(OWNER_ID)}`)
      .expect(404);
    expect(download).not.toHaveBeenCalled();
    await expect(
      createAzureImageURL({ env, getContainer: async () => ({ getBlobClient }) })(OWNER_ID, IMAGE),
    ).resolves.toBeUndefined();
  });
});
