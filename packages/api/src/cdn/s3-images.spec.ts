import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Types } from 'mongoose';
import { Readable } from 'node:stream';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import type { StoredBlobFile } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';
import type { ImageAuthorizationDeps } from '~/images/authorization';
import type { S3ImageDeps } from './s3-images';
import { createAzureImageHandler, createAzureImageResolver } from './azure-images';
import { createImageAuthorizationMiddleware } from '~/images/authorization';
import { createS3ImageHandler, createS3ImageResolver } from './s3-images';
import staticCache from '~/api/server/utils/staticCache';
import { canReadFile } from '~/files/access';

const OWNER_ID = '65cfb246f7ecadb8b1e8036c';
const VIEWER_ID = '65cfb246f7ecadb8b1e8036b';
const AGENT_DB_ID = '65cfb246f7ecadb8b1e8036d';
const BUCKET = 'test-bucket';
const REGION = 'us-east-1';
const BASE = `https://${BUCKET}.s3.${REGION}.amazonaws.com`;
const IMAGE = 'file-1__photo (1).webp';
const LEGACY_IMAGE = 'file-legacy__café.png';
const TOOL_IMAGE = 'file-2__chart.png';
const UNRECORDED = 'unrecorded.png';
const USER_AVATAR = 'avatar-12345.png';
const AGENT_AVATAR = 'agent-agent_abc123-avatar-12345.png';
const LOCAL = 'avatar-local.png';
const S3_BYTES = Buffer.from('S3_IMAGE_BYTES');
const AZURE_BYTES = Buffer.from('AZURE_IMAGE_BYTES');
const LOCAL_BYTES = Buffer.from('LOCAL_IMAGE_BYTES');
const SIG =
  '?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=20250101T000000Z&X-Amz-Expires=120&X-Amz-Signature=expired';

const objects = new Map<string, Buffer>([
  [`t/tenant-a/images/${OWNER_ID}/${IMAGE}`, S3_BYTES],
  [`images/${OWNER_ID}/${IMAGE}`, S3_BYTES],
  [`images/${OWNER_ID}/${LEGACY_IMAGE}`, S3_BYTES],
  [`t/tenant-a/uploads/${OWNER_ID}/${TOOL_IMAGE}`, S3_BYTES],
  [`images/${OWNER_ID}/${UNRECORDED}`, S3_BYTES],
  [`t/tenant-a/avatars/${OWNER_ID}/${USER_AVATAR}`, S3_BYTES],
  [`t/tenant-a/avatars/${OWNER_ID}/${AGENT_AVATAR}`, S3_BYTES],
]);

const root = mkdtempSync(join(tmpdir(), 's3-images-'));
mkdirSync(join(root, OWNER_ID));
writeFileSync(join(root, OWNER_ID, LOCAL), LOCAL_BYTES);

const ETAG = '"s3-etag-v1"';
const send = jest.fn(async (command: unknown) => {
  const input = (
    command as { input?: { Bucket?: string; Key?: string; Range?: string; IfNoneMatch?: string } }
  ).input;
  const key = input?.Key ?? '';
  if (key.endsWith('outage.png') || key.endsWith(LOCAL)) {
    throw Object.assign(new Error('ServiceUnavailable'), { $metadata: { httpStatusCode: 503 } });
  }
  if (key.endsWith('badbucket.png')) {
    throw Object.assign(new Error('NoSuchBucket'), {
      name: 'NoSuchBucket',
      $metadata: { httpStatusCode: 404 },
    });
  }
  const bytes = objects.get(key);
  if (!bytes) {
    throw Object.assign(new Error('NoSuchKey'), {
      name: 'NoSuchKey',
      $metadata: { httpStatusCode: 404 },
    });
  }
  if (input?.IfNoneMatch === ETAG) {
    throw Object.assign(new Error('NotModified'), {
      name: 'NotModified',
      $metadata: { httpStatusCode: 304 },
    });
  }
  if (command instanceof HeadObjectCommand) {
    return { ContentLength: bytes.length, ETag: ETAG };
  }
  if (command instanceof GetObjectCommand) {
    if (input?.Range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(input.Range);
      const start = m ? Number(m[1]) : NaN;
      const end = m && m[2] !== '' ? Math.min(Number(m[2]), bytes.length - 1) : bytes.length - 1;
      if (!Number.isInteger(start) || start >= bytes.length || start > end) {
        throw Object.assign(new Error('InvalidRange'), {
          name: 'InvalidRange',
          $metadata: { httpStatusCode: 416 },
        });
      }
      const slice = bytes.subarray(start, end + 1);
      return {
        Body: Readable.from([slice]),
        ContentLength: slice.length,
        ContentRange: `bytes ${start}-${end}/${bytes.length}`,
        ETag: ETAG,
        $metadata: { httpStatusCode: 206 },
      };
    }
    return { Body: Readable.from([bytes]), ContentLength: bytes.length, ETag: ETAG };
  }
  throw new Error('Unexpected S3 command');
});

const encodeS3 = (key: string) =>
  key
    .split('/')
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join('/');

const toS3URL = (key: string) => `${BASE}/${encodeS3(key)}${SIG}`;

function signUser(id: string): string {
  return jwt.sign({ id }, process.env.JWT_REFRESH_SECRET ?? '', { expiresIn: '1h' });
}

const matches = (condition: unknown, value: string): boolean =>
  condition != null &&
  typeof condition === 'object' &&
  '$in' in condition &&
  Array.isArray(condition.$in) &&
  condition.$in.some((entry) => (entry instanceof RegExp ? entry.test(value) : entry === value));

const defaultEnv: NodeJS.ProcessEnv = {
  AWS_BUCKET_NAME: BUCKET,
  AWS_REGION: REGION,
};

type Options = {
  env?: NodeJS.ProcessEnv;
  files?: StoredBlobFile[];
  ownerTenant?: string;
  viewerTenant?: string;
  avatar?: string;
  agentAvatar?: string;
  trashedKeys?: string[];
  sharedAgent?: boolean;
  secureImageLinks?: boolean;
  withAzure?: boolean;
};

function createApp({
  env = defaultEnv,
  files = [
    {
      file_id: 'file-1',
      user: OWNER_ID,
      tenantId: 'tenant-a',
      filepath: toS3URL(`t/tenant-a/images/${OWNER_ID}/${IMAGE}`),
      storageKey: `t/tenant-a/images/${OWNER_ID}/${IMAGE}`,
    },
    {
      file_id: 'file-2',
      user: OWNER_ID,
      tenantId: 'tenant-a',
      filepath: toS3URL(`t/tenant-a/uploads/${OWNER_ID}/${TOOL_IMAGE}`),
      storageKey: `t/tenant-a/uploads/${OWNER_ID}/${TOOL_IMAGE}`,
    },
    {
      file_id: 'file-legacy',
      user: OWNER_ID,
      filepath: toS3URL(`images/${OWNER_ID}/${LEGACY_IMAGE}`),
    },
  ],
  ownerTenant = 'tenant-a',
  viewerTenant = 'tenant-a',
  avatar,
  agentAvatar,
  trashedKeys = [],
  sharedAgent = false,
  secureImageLinks = true,
  withAzure = false,
}: Options = {}) {
  const s3Deps: S3ImageDeps = { env, getClient: () => ({ send }) };
  const azureEnv: NodeJS.ProcessEnv = withAzure
    ? { AZURE_STORAGE_ACCOUNT_NAME: 'account', AZURE_STORAGE_PUBLIC_ACCESS: 'false' }
    : {};
  const azureBase = 'https://account.blob.core.windows.net/files';
  const azureImage = 'azure-only.png';
  const azureContainer = {
    getBlobClient: (name: string) => ({
      url: `${azureBase}/${name}`,
      getProperties: async () => ({ contentLength: AZURE_BYTES.length }),
      download: async () => ({ readableStreamBody: Readable.from([AZURE_BYTES]) }),
    }),
  };

  const deps: ImageAuthorizationDeps = {
    ...(withAzure
      ? {
          getAzureImages: createAzureImageResolver({
            env: azureEnv,
            getContainer: async () => azureContainer,
          }),
          getAzureFiles: async (user, urls) =>
            user === OWNER_ID && urls.includes(`${azureBase}/images/${OWNER_ID}/${azureImage}`)
              ? [
                  {
                    file_id: 'azure-file',
                    user,
                    tenantId: ownerTenant,
                    filepath: `${azureBase}/images/${OWNER_ID}/${azureImage}`,
                  },
                ]
              : [],
        }
      : {}),
    getS3Images: createS3ImageResolver({ env }),
    getS3Files: async (user, keys, urls) =>
      files.filter(
        (file) =>
          file.user === user &&
          ((file.storageKey != null && keys.includes(file.storageKey)) ||
            (file.storageKey == null &&
              urls.some((url) => file.filepath.split(/[?#]/, 1)[0] === url))),
      ),
    canReadFile: (viewer, file) =>
      canReadFile(viewer, file, {
        getAgents: async () =>
          sharedAgent ? [{ _id: AGENT_DB_ID, id: 'agent_abc123', author: OWNER_ID }] : [],
        getResourcePermissionsMap: async () => new Map([[AGENT_DB_ID, 1]]),
      }),
    isTrashedImagePath: async (_owner, _paths, keys) =>
      Boolean(keys?.some((key) => trashedKeys.includes(key))),
    parseCookies: (header) =>
      Object.fromEntries(header.split(';').map((part) => part.trim().split('=', 2))),
    isOpenIdReuseEnabled: () => false,
    isBanned: async () => false,
    getBasePath: () => '',
    findSession: async () => ({ _id: 'session' }),
    getUserById: async (id) =>
      id === OWNER_ID ? { tenantId: ownerTenant, avatar } : { tenantId: viewerTenant },
    getAgent: async (query) =>
      agentAvatar && matches(query['avatar.filepath'], agentAvatar)
        ? {
            _id: new Types.ObjectId(AGENT_DB_ID),
            avatar: { filepath: agentAvatar, source: 's3' },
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
    (req, _res, next) => {
      const header = req.headers.authorization ?? '';
      if (header.startsWith('Bearer ')) {
        const userId = header.slice('Bearer '.length);
        Object.assign(req, {
          authStrategy: 'jwt',
          user: { id: userId, tenantId: userId === OWNER_ID ? ownerTenant : viewerTenant },
        });
      }
      next();
    },
    createImageAuthorizationMiddleware({ secureImageLinks }, deps),
    staticCache(root, { skipGzipScan: true }) as RequestHandler,
    ...(withAzure ? [createAzureImageHandler({ getContainer: async () => azureContainer })] : []),
    createS3ImageHandler(s3Deps),
  );
  return app;
}

describe('S3 authorized image reads', () => {
  const { JWT_REFRESH_SECRET, ENFORCE_TWO_FACTOR_AUTHENTICATION } = process.env;

  beforeAll(() => {
    process.env.JWT_REFRESH_SECRET = 's3-image-secret';
    process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION = 'false';
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    process.env.JWT_REFRESH_SECRET = JWT_REFRESH_SECRET;
    process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION = ENFORCE_TWO_FACTOR_AUTHENTICATION;
  });

  beforeEach(() => {
    send.mockClear();
  });

  const path = `/images/${OWNER_ID}/${encodeURIComponent(IMAGE)}`;
  const asUser = (id: string) => `refreshToken=${signUser(id)}`;

  it('streams a recorded S3 image to its owner via cookie or Bearer after URL expiry', async () => {
    const app = createApp();
    const cookieRes = await request(app).get(path).set('Cookie', asUser(OWNER_ID)).expect(200);
    expect(Buffer.from(cookieRes.body)).toEqual(S3_BYTES);
    expect(cookieRes.headers['content-type']).toBe('image/webp');
    expect(cookieRes.headers['content-security-policy']).toBe('sandbox');
    expect(cookieRes.headers['cache-control']).toBe('private, no-store');
    expect(cookieRes.headers['x-content-type-options']).toBe('nosniff');

    const bearerRes = await request(app)
      .get(`/images/${OWNER_ID}/${TOOL_IMAGE}`)
      .set('Authorization', `Bearer ${OWNER_ID}`)
      .expect(200);
    expect(Buffer.from(bearerRes.body)).toEqual(S3_BYTES);
    expect(bearerRes.headers['content-type']).toBe('image/png');
  });

  it('streams a legacy S3 image record without storageKey by stored URL', async () => {
    const response = await request(createApp())
      .get(`/images/${OWNER_ID}/${encodeURIComponent(LEGACY_IMAGE)}`)
      .set('Cookie', asUser(OWNER_ID))
      .expect(200);
    expect(Buffer.from(response.body)).toEqual(S3_BYTES);
    expect(response.headers['content-type']).toBe('image/png');
  });

  it('answers HEAD with metadata headers without downloading object bytes', async () => {
    const app = createApp({
      files: [
        {
          file_id: 'f1',
          user: OWNER_ID,
          tenantId: 'tenant-a',
          filepath: toS3URL(`t/tenant-a/images/${OWNER_ID}/${IMAGE}`),
          storageKey: `t/tenant-a/images/${OWNER_ID}/${IMAGE}`,
        },
        {
          file_id: 'f2',
          user: OWNER_ID,
          tenantId: 'tenant-a',
          filepath: toS3URL(`t/tenant-a/images/${OWNER_ID}/outage.png`),
          storageKey: `t/tenant-a/images/${OWNER_ID}/outage.png`,
        },
      ],
    });
    const cookie = asUser(OWNER_ID);
    const response = await request(app).head(path).set('Cookie', cookie).expect(200);
    expect(response.headers['content-type']).toBe('image/webp');
    expect(response.headers['content-length']).toBe(String(S3_BYTES.length));
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.headers['vary']).toBe('Cookie, Authorization');

    await request(app).head(`/images/${OWNER_ID}/missing.png`).set('Cookie', cookie).expect(404);
    await request(app).head(`/images/${OWNER_ID}/outage.png`).set('Cookie', cookie).expect(502);
    expect(send.mock.calls.every(([cmd]) => cmd instanceof HeadObjectCommand)).toBe(true);
  });

  it.each([true, false])(
    'never streams an unrecorded S3 object (secureImageLinks: %s)',
    async (secureImageLinks) => {
      const app = createApp({ secureImageLinks });
      const cookie = asUser(OWNER_ID);
      await request(app).get(`/images/${OWNER_ID}/${UNRECORDED}`).set('Cookie', cookie).expect(404);
      await request(app)
        .get(`/images/${OWNER_ID}/${USER_AVATAR}`)
        .set('Cookie', cookie)
        .expect(404);
      await request(app)
        .get(`/images/${OWNER_ID}/${AGENT_AVATAR}`)
        .set('Cookie', cookie)
        .expect(404);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('enforces file access rules for shared agents, cross-tenant, non-owner, and anonymous viewers', async () => {
    const privateApp = createApp();
    await request(privateApp).get(path).set('Cookie', asUser(VIEWER_ID)).expect(403);
    await request(privateApp).get(path).expect(401);

    const crossTenantApp = createApp({ sharedAgent: true, viewerTenant: 'tenant-b' });
    await request(crossTenantApp).get(path).set('Cookie', asUser(VIEWER_ID)).expect(403);
    expect(send).not.toHaveBeenCalled();

    const sharedApp = createApp({ sharedAgent: true, viewerTenant: 'tenant-a' });
    await request(sharedApp).get(path).set('Cookie', asUser(VIEWER_ID)).expect(200);
  });

  it('keeps S3 objects behind file authorization even when secureImageLinks is false, while serving local files', async () => {
    const app = createApp({ secureImageLinks: false });
    await request(app).get(path).set('Cookie', asUser(VIEWER_ID)).expect(403);
    await request(app).get(path).expect(401);
    expect(send).not.toHaveBeenCalled();

    const local = await request(app).get(`/images/${OWNER_ID}/${LOCAL}`).expect(200);
    expect(Buffer.from(local.body)).toEqual(LOCAL_BYTES);
    await request(app).get(path).set('Cookie', asUser(OWNER_ID)).expect(200);
  });

  it('refuses a trashed S3 image even to its owner without calling S3', async () => {
    const app = createApp({ trashedKeys: [`images/${OWNER_ID}/${IMAGE}`] });
    const cookie = asUser(OWNER_ID);
    await request(app).get(path).set('Cookie', cookie).expect(404);
    await request(app).head(path).set('Cookie', cookie).expect(404);
    expect(send).not.toHaveBeenCalled();
  });

  it('serves tenant-scoped user and agent avatars from avatars/', async () => {
    const userAvatarURL = toS3URL(`t/tenant-a/avatars/${OWNER_ID}/${USER_AVATAR}`);
    const agentAvatarURL = toS3URL(`t/tenant-a/avatars/${OWNER_ID}/${AGENT_AVATAR}`);

    const sameTenant = createApp({ avatar: userAvatarURL, agentAvatar: agentAvatarURL });
    const userAvatarRes = await request(sameTenant)
      .get(`/images/${OWNER_ID}/${USER_AVATAR}`)
      .set('Cookie', asUser(VIEWER_ID));
    expect(userAvatarRes.status).toBe(200);
    const agentAvatarRes = await request(sameTenant)
      .get(`/images/${OWNER_ID}/${AGENT_AVATAR}`)
      .set('Cookie', asUser(VIEWER_ID));
    expect(agentAvatarRes.status).toBe(200);

    const otherTenant = createApp({
      avatar: userAvatarURL,
      viewerTenant: 'tenant-b',
    });
    const crossTenantRes = await request(otherTenant)
      .get(`/images/${OWNER_ID}/${USER_AVATAR}`)
      .set('Cookie', asUser(VIEWER_ID));
    expect(crossTenantRes.status).toBe(403);
  });

  it('maps deleted objects to 404 and S3 outages or missing buckets to 502', async () => {
    const app = createApp({
      files: [
        {
          file_id: 'f-missing',
          user: OWNER_ID,
          tenantId: 'tenant-a',
          filepath: toS3URL(`t/tenant-a/images/${OWNER_ID}/missing.png`),
          storageKey: `t/tenant-a/images/${OWNER_ID}/missing.png`,
        },
        {
          file_id: 'f-outage',
          user: OWNER_ID,
          tenantId: 'tenant-a',
          filepath: toS3URL(`t/tenant-a/images/${OWNER_ID}/outage.png`),
          storageKey: `t/tenant-a/images/${OWNER_ID}/outage.png`,
        },
        {
          file_id: 'f-bucket',
          user: OWNER_ID,
          tenantId: 'tenant-a',
          filepath: toS3URL(`t/tenant-a/images/${OWNER_ID}/badbucket.png`),
          storageKey: `t/tenant-a/images/${OWNER_ID}/badbucket.png`,
        },
      ],
    });
    const cookie = asUser(OWNER_ID);
    const missingRes = await request(app)
      .get(`/images/${OWNER_ID}/missing.png`)
      .set('Cookie', cookie);
    const outageRes = await request(app)
      .get(`/images/${OWNER_ID}/outage.png`)
      .set('Cookie', cookie);
    const bucketRes = await request(app)
      .get(`/images/${OWNER_ID}/badbucket.png`)
      .set('Cookie', cookie);
    expect([missingRes.status, outageRes.status, bucketRes.status]).toEqual([404, 502, 502]);
  });

  it('serves a tenant-scoped record with a pre-tenant key, and refuses an untenant record pointing at a tenant key', async () => {
    const migratedApp = createApp({
      ownerTenant: 'tenant-a',
      viewerTenant: 'tenant-b',
      files: [
        {
          file_id: 'migrated-with-key',
          user: OWNER_ID,
          tenantId: 'tenant-a',
          filepath: toS3URL(`images/${OWNER_ID}/${IMAGE}`),
          storageKey: `images/${OWNER_ID}/${IMAGE}`,
        },
        {
          file_id: 'migrated-legacy-url',
          user: OWNER_ID,
          tenantId: 'tenant-a',
          filepath: toS3URL(`images/${OWNER_ID}/${LEGACY_IMAGE}`),
        },
      ],
    });
    const migratedKeyRes = await request(migratedApp).get(path).set('Cookie', asUser(OWNER_ID));
    expect(migratedKeyRes.status).toBe(200);
    const migratedUrlRes = await request(migratedApp)
      .get(`/images/${OWNER_ID}/${encodeURIComponent(LEGACY_IMAGE)}`)
      .set('Cookie', asUser(OWNER_ID));
    expect(migratedUrlRes.status).toBe(200);
    const crossTenantRes = await request(migratedApp).get(path).set('Cookie', asUser(VIEWER_ID));
    expect(crossTenantRes.status).toBe(403);

    for (const ownerTenant of [undefined, 'tenant-a']) {
      const reverseApp = createApp({
        ownerTenant,
        files: [
          {
            file_id: 'untenant-pointing-at-tenant-key',
            user: OWNER_ID,
            filepath: toS3URL(`t/tenant-a/images/${OWNER_ID}/${IMAGE}`),
            storageKey: `t/tenant-a/images/${OWNER_ID}/${IMAGE}`,
          },
        ],
      });
      send.mockClear();
      const reverseRes = await request(reverseApp).get(path).set('Cookie', asUser(OWNER_ID));
      expect(reverseRes.status).toBe(404);
      expect(send).not.toHaveBeenCalled();
    }
  });

  it('forwards single byte Range and If-None-Match requests after authorization', async () => {
    const app = createApp();
    const cookie = asUser(OWNER_ID);

    const rangeRes = await request(app).get(path).set('Cookie', cookie).set('Range', 'bytes=0-3');
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers['accept-ranges']).toBe('bytes');
    expect(rangeRes.headers['content-range']).toBe(`bytes 0-3/${S3_BYTES.length}`);
    expect(rangeRes.headers['etag']).toBe(ETAG);
    expect(Buffer.from(rangeRes.body)).toEqual(S3_BYTES.subarray(0, 4));

    const badRangeRes = await request(app)
      .get(path)
      .set('Cookie', cookie)
      .set('Range', 'bytes=9999-10000');
    expect(badRangeRes.status).toBe(416);

    const notModifiedGet = await request(app)
      .get(path)
      .set('Cookie', cookie)
      .set('If-None-Match', ETAG);
    expect(notModifiedGet.status).toBe(304);
    expect(notModifiedGet.headers['cache-control']).toBe('private, no-store');

    const notModifiedHead = await request(app)
      .head(path)
      .set('Cookie', cookie)
      .set('If-None-Match', ETAG);
    expect(notModifiedHead.status).toBe(304);

    send.mockClear();
    const unauthIfNoneMatch = await request(app)
      .get(path)
      .set('Cookie', asUser(VIEWER_ID))
      .set('If-None-Match', ETAG);
    expect(unauthIfNoneMatch.status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });

  it('coexists with private Azure and local storage on the same app', async () => {
    const app = createApp({ withAzure: true });
    const cookie = asUser(OWNER_ID);
    const s3Res = await request(app).get(path).set('Cookie', cookie).expect(200);
    expect(Buffer.from(s3Res.body)).toEqual(S3_BYTES);

    const azureRes = await request(app)
      .get(`/images/${OWNER_ID}/azure-only.png`)
      .set('Cookie', cookie)
      .expect(200);
    expect(Buffer.from(azureRes.body)).toEqual(AZURE_BYTES);

    const localRes = await request(app)
      .get(`/images/${OWNER_ID}/${LOCAL}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(Buffer.from(localRes.body)).toEqual(LOCAL_BYTES);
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
    `/images/${OWNER_ID}/doc.pdf`,
  ])('reads nothing for %s', async (target) => {
    for (const secureImageLinks of [true, false]) {
      const response = await request(createApp({ secureImageLinks }))
        .get(target)
        .set('Cookie', asUser(OWNER_ID));
      expect(response.status).toBeGreaterThanOrEqual(400);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('stays inactive when S3 env vars are absent', async () => {
    await request(createApp({ env: {} }))
      .get(path)
      .set('Cookie', asUser(OWNER_ID))
      .expect(404);
    expect(send).not.toHaveBeenCalled();
  });
});
