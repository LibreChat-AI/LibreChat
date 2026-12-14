import express from 'express';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, tenantStorage } from '@librechat/data-schemas';
import { Permissions, PrincipalType, ResourceType, PermissionTypes } from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import type { MarketplaceInstaller } from './install';
import type { MarketplaceRequest } from './http';
import { createInstallerRegistry } from './install';
import { createMarketplaceRouter } from './router';
import { createKindRegistry } from './kinds';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

const VIEWER = new Types.ObjectId();
const AUTHOR = new Types.ObjectId();
const TENANT = 'tenant-a';

let server: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let enabled = true;
let role = 'MARKET';
let searchesPerMinute: number | undefined;
let operations: string[] = [];

function app(installers = createInstallerRegistry([])) {
  const api = express();
  api.use((req: Request, _res: Response, next: NextFunction) => {
    const marketplace = req as MarketplaceRequest;
    marketplace.user = { id: VIEWER.toString(), role, tenantId: TENANT };
    marketplace.config = {
      config: {
        marketplace: {
          enabled,
          ...(searchesPerMinute && { browse: { searchesPerMinute } }),
        },
      },
    };
    tenantStorage.run({ tenantId: TENANT }, next);
  });
  api.use(
    '/api/marketplace',
    createMarketplaceRouter({
      ...methods,
      getRoleByName: methods.getRoleByName,
      getUserPrincipals: async () => [{ principalType: PrincipalType.USER, principalId: VIEWER }],
      hasCapability: async () => false,
      db: methods,
      kinds: createKindRegistry([]),
      installers,
      checkPermission: async () => false,
      grantPermission: async () => undefined,
      limiter: { limiterCache: () => undefined, removePorts: () => undefined },
    }),
  );
  return api;
}

const seed = (slug: string, extra: Record<string, unknown> = {}) =>
  mongoose.models.Listing.create({
    kind: 'prompt',
    slug,
    ownerId: AUTHOR,
    state: 'published',
    visibility: 'tenant',
    card: { name: slug, summary: '', category: '', tags: [] },
    publishedAt: new Date(),
    tenantId: TENANT,
    ...extra,
  });

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
  await methods.seedDefaultRoles();
  await mongoose.models.Role.create({
    name: 'MARKET',
    tenantId: TENANT,
    permissions: { [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: true } },
  });
  /** The ACL read hints its compound index, which a deployment builds at startup. */
  await mongoose.models.AclEntry.createIndexes();
  /** Reads only: index builds on first use are not part of a request's budget. */
  mongoose.set('debug', (collection: string, method: string) => {
    if (/^(find|findOne|distinct|aggregate|countDocuments)$/.test(method)) {
      operations.push(`${collection}.${method}`);
    }
  });
}, 60_000);

afterAll(async () => {
  mongoose.set('debug', false);
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(() => {
  enabled = true;
  role = 'MARKET';
  operations = [];
});

afterEach(async () => {
  await mongoose.models.Listing.deleteMany({});
  await mongoose.models.ListingVersion.deleteMany({});
  await mongoose.models.Install.deleteMany({});
  await mongoose.models.AclEntry.deleteMany({});
});

describe('marketplace read router', () => {
  it('answers 404 on every route when the marketplace is off', async () => {
    enabled = false;
    for (const path of ['/listings', '/listings/any', '/promoted']) {
      const res = await request(app()).get(`/api/marketplace${path}`);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ code: 'LISTING_DISABLED' });
    }
  });

  it('limits searches per user but not plain browsing', async () => {
    searchesPerMinute = 1;
    try {
      const server = app();
      await request(server).get('/api/marketplace/listings?q=one').expect(200);
      const limited = await request(server).get('/api/marketplace/listings?q=two');
      expect(limited.status).toBe(429);
      await request(server).get('/api/marketplace/listings').expect(200);
    } finally {
      searchesPerMinute = undefined;
    }
  });

  it('refuses a role without MARKETPLACE.USE', async () => {
    role = 'NO_SUCH_ROLE';
    const res = await request(app()).get('/api/marketplace/listings');
    expect(res.status).toBe(403);
  });

  it('lists tenant and shared listings within the query budget', async () => {
    await seed('open-one');
    const shared = await seed('shared-one', { visibility: 'shared' });
    await seed('hidden-one', { visibility: 'shared' });
    await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.grantPermission(PrincipalType.USER, VIEWER, ResourceType.LISTING, shared._id, 1),
    );
    await mongoose.models.User.create({
      _id: AUTHOR,
      name: 'Ada',
      email: 'ada@example.com',
      tenantId: TENANT,
    });
    operations = [];

    const res = await request(app()).get('/api/marketplace/listings?limit=10');

    expect(res.status).toBe(200);
    expect(res.body.items.map((item: { slug: string }) => item.slug).sort()).toEqual([
      'open-one',
      'shared-one',
    ]);
    expect(res.body.items[0].author).toEqual(expect.objectContaining({ name: 'Ada' }));
    const count = (collection: string) =>
      operations.filter((op) => op.startsWith(`${collection}.`)).length;
    /** Tenant branch, then the shared branch as a covered key sort plus one fetch of the page's rows. */
    expect(count('listings')).toBeLessThanOrEqual(3);
    expect(count('aclentries')).toBeLessThanOrEqual(1);
    expect(count('users')).toBeLessThanOrEqual(1);
    expect(count('installs')).toBeLessThanOrEqual(1);
  });

  it('marks a listing installed only while its copy exists', async () => {
    const kept = await seed('kept-one');
    const gone = await seed('gone-one');
    const installer = {
      kind: 'prompt',
      resourceType: ResourceType.PROMPTGROUP,
      exists: async ({ targetId }: { targetId: string }) => targetId === kept._id.toString(),
    } as unknown as MarketplaceInstaller;
    for (const [listing, targetId] of [
      [kept, kept._id],
      [gone, new Types.ObjectId()],
    ] as const) {
      await mongoose.models.Install.create({
        userId: VIEWER,
        listingId: listing._id,
        versionId: new Types.ObjectId(),
        targetType: ResourceType.PROMPTGROUP,
        targetId,
        idempotencyKey: listing.slug,
        state: 'active',
        tenantId: TENANT,
      });
    }

    const res = await request(app(createInstallerRegistry([installer]))).get(
      '/api/marketplace/listings?limit=10',
    );

    const installed = Object.fromEntries(
      res.body.items.map((item: { slug: string; installed: boolean }) => [
        item.slug,
        item.installed,
      ]),
    );
    expect(installed).toEqual({ 'kept-one': true, 'gone-one': false });
  });

  it('serves a visible slug within three queries and hides the rest as not found', async () => {
    const open = await seed('open-one', { source: { type: ResourceType.PROMPTGROUP, id: AUTHOR } });
    await seed('draft-one', { state: 'draft', visibility: 'private' });
    const version = await mongoose.models.ListingVersion.create({
      listingId: open._id,
      version: 1,
      kind: 'prompt',
      card: { name: 'open-one', summary: '', category: '', tags: [] },
      payload: { text: 'hello' },
      payloadHash: 'h',
      review: { state: 'approved', selfApproved: false },
      scan: { blocked: false, warnings: [], scannerVersion: 1 },
      tenantId: TENANT,
    });
    await mongoose.models.Listing.updateOne(
      { _id: open._id },
      { latestVersion: 1, latestVersionId: version._id },
    );
    operations = [];

    const found = await request(app()).get('/api/marketplace/listings/open-one');
    const queries = operations.filter((op) => /^(listings|listingversions|aclentries)\./.test(op));

    expect(found.status).toBe(200);
    expect(found.body.version.payload).toEqual({ text: 'hello' });
    expect(found.body.listing.source).toBeUndefined();
    expect(queries.length).toBeLessThanOrEqual(3);

    const hidden = await request(app()).get('/api/marketplace/listings/draft-one');
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual({ code: 'LISTING_NOT_FOUND' });
  });
});
