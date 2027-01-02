import express from 'express';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, tenantStorage } from '@librechat/data-schemas';
import { Permissions, PrincipalType, ResourceType, PermissionTypes } from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import type { MarketplaceInstaller } from './install';
import type { MarketplaceRequest } from './http';
import { createInstallerRegistry, createMCPServerInstaller } from './install';
import { createMarketplaceRouter } from './router';
import { createKindRegistry } from './kinds';
import { createListingMCP } from './mcp';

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
let manages = false;
let operations: string[] = [];

function app(installers = createInstallerRegistry([]), viewer = VIEWER) {
  const api = express();
  api.use((req: Request, _res: Response, next: NextFunction) => {
    const marketplace = req as MarketplaceRequest;
    marketplace.user = { id: viewer.toString(), role, tenantId: TENANT };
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
      updatePermissions: async () => ({ errors: [] }),
      getAppConfig: async () => undefined,
      isBanned: async () => false,
      ...methods,
      getRoleByName: methods.getRoleByName,
      getUserPrincipals: async () => [{ principalType: PrincipalType.USER, principalId: viewer }],
      hasCapability: async () => manages,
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
  await mongoose.models.Role.create({
    name: 'AGENTS',
    tenantId: TENANT,
    permissions: {
      [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: true },
      [PermissionTypes.AGENTS]: { [Permissions.USE]: true },
    },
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
  manages = false;
  operations = [];
});

afterEach(async () => {
  await mongoose.models.Listing.deleteMany({});
  await mongoose.models.ListingVersion.deleteMany({});
  await mongoose.models.Install.deleteMany({});
  await mongoose.models.MCPServer.deleteMany({});
  await mongoose.models.AclEntry.deleteMany({});
  await mongoose.models.Agent.deleteMany({});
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

  it('names the agents a published listing stands for, and only those in the viewer agent list', async () => {
    const agentOf = new Map<string, Types.ObjectId>();
    const createAgent = async (slug: string, opens: boolean) => {
      const _id = new Types.ObjectId();
      agentOf.set(slug, _id);
      await mongoose.models.Agent.create({
        _id,
        id: `agent_${slug}`,
        provider: 'openAI',
        model: 'gpt-4o',
        author: opens ? VIEWER : AUTHOR,
        tenantId: TENANT,
      });
      if (opens) {
        await tenantStorage.run({ tenantId: TENANT }, () =>
          methods.grantPermission(PrincipalType.USER, VIEWER, ResourceType.AGENT, _id, 1),
        );
      }
      return _id;
    };
    const publish = async (slug: string, opens: boolean, extra: Record<string, unknown> = {}) => {
      const source = { type: ResourceType.AGENT, id: await createAgent(slug, opens) };
      return seed(slug, { kind: 'agent', source, ...extra });
    };
    const own = await publish('own', true, { ownerId: VIEWER });
    await publish('shared-with-me', true);
    const installed = await publish('installed', false);
    const lost = await publish('copy-lost', false);
    await publish('hidden', false);
    await publish('taken-down', true, { ownerId: VIEWER, state: 'removed' });
    await publish('waiting', true, { ownerId: VIEWER, state: 'pending' });
    const gone = await publish('source-gone', true);
    await mongoose.models.Agent.deleteOne({ _id: agentOf.get('source-gone') });
    const copy = await createAgent('copy', true);
    for (const [listing, targetId] of [
      [installed, copy],
      [lost, new Types.ObjectId()],
    ] as const) {
      await mongoose.models.Install.create({
        userId: VIEWER,
        listingId: listing._id,
        versionId: new Types.ObjectId(),
        targetType: ResourceType.AGENT,
        targetId,
        idempotencyKey: listing.slug,
        state: 'active',
        tenantId: TENANT,
      });
    }
    const named = async (query = '') => {
      const res = await request(app()).get(`/api/marketplace/listings?kind=agent&limit=10${query}`);
      expect(res.status).toBe(200);
      return Object.fromEntries(
        res.body.items.flatMap((item: { slug: string; agentIds?: string[] }) =>
          item.agentIds ? [[item.slug, item.agentIds]] : [],
        ),
      );
    };
    const ids = (...slugs: string[]) => slugs.map((slug) => agentOf.get(slug)!.toString());

    role = 'AGENTS';
    expect(await named()).toEqual({
      own: ids('own'),
      'shared-with-me': ids('shared-with-me'),
      installed: ids('copy'),
    });
    expect(await named('&mine=true')).toEqual({ own: ids('own') });

    const listings = [own._id.toString(), gone._id.toString()];
    const copies = Promise.resolve([]);
    expect(await methods.getListedAgentIds(listings, copies, [])).toEqual(new Map());
    /* An unscoped manager cannot list this tenant's agents. */
    const base = await methods.getListedAgentIds(listings, copies, null);
    expect([...base.values()].flat()).toEqual([]);

    /** A manager lists every agent in this tenant, and still no deleted one. */
    manages = true;
    expect(await named()).toEqual({
      own: ids('own'),
      'shared-with-me': ids('shared-with-me'),
      installed: [...ids('installed'), ...ids('copy')],
      'copy-lost': ids('copy-lost'),
      hidden: ids('hidden'),
    });

    /** A role without agents has no agent list to compare with. */
    role = 'MARKET';
    expect(await named()).toEqual({});
  });

  it('opens the viewer’s usable copy first, then a source they can still view', async () => {
    const shared = new Types.ObjectId();
    const buyer = new Types.ObjectId();
    const create = (id: string, author: Types.ObjectId) =>
      mongoose.models.Agent.create({
        id,
        author,
        provider: 'openAI',
        model: 'gpt-4o',
        tenantId: TENANT,
      });
    const source = await create('agent_source', AUTHOR);
    const copy = await create('agent_copy', buyer);
    const listing = await seed('guide', {
      kind: 'agent',
      source: { type: ResourceType.AGENT, id: source._id },
    });
    const grant = (user: Types.ObjectId, agent: Types.ObjectId) =>
      tenantStorage.run({ tenantId: TENANT }, () =>
        methods.grantPermission(PrincipalType.USER, user, ResourceType.AGENT, agent, 1),
      );
    await grant(AUTHOR, source._id);
    await grant(shared, source._id);
    await grant(buyer, copy._id);
    const install = await mongoose.models.Install.create({
      userId: buyer,
      listingId: listing._id,
      versionId: new Types.ObjectId(),
      targetType: ResourceType.AGENT,
      targetId: copy._id,
      state: 'active',
      idempotencyKey: 'guide',
      tenantId: TENANT,
    });
    const chat = async (viewer: Types.ObjectId) => {
      const res = await request(app(undefined, viewer))
        .get('/api/marketplace/listings/guide')
        .expect(200);
      return res.body.agentId;
    };

    expect(await chat(AUTHOR)).toBeUndefined();
    role = 'AGENTS';
    expect(await chat(AUTHOR)).toBe(source.id);
    expect(await chat(shared)).toBe(source.id);
    expect(await chat(buyer)).toBe(copy.id);
    expect(await chat(VIEWER)).toBeUndefined();
    await mongoose.models.AclEntry.deleteOne({ principalId: shared, resourceId: source._id });
    expect(await chat(shared)).toBeUndefined();

    for (const state of ['pending', 'failed', 'orphaned', 'disabled', 'needs_auth']) {
      await install.updateOne({ state });
      expect(await chat(buyer)).toBeUndefined();
    }
    await install.updateOne({ state: 'active' });
    await copy.updateOne({ 'marketplace.disabled': true });
    expect(await chat(buyer)).toBeUndefined();
    await copy.updateOne({ 'marketplace.disabled': false });
    await grant(buyer, source._id);
    expect(await chat(buyer)).toBe(copy.id);
    await copy.deleteOne();
    expect(await chat(buyer)).toBe(source.id);
    await source.deleteOne();
    expect(await chat(AUTHOR)).toBeUndefined();
    expect(await chat(buyer)).toBeUndefined();
  });

  it('checks installed MCP cards in constant queries for 1 vs 24 cards without writing pointers', async () => {
    const listingMCP = createListingMCP({
      db: {
        ...methods,
        getUserPrincipals: async () => [{ principalType: PrincipalType.USER, principalId: VIEWER }],
      } as unknown as Parameters<typeof createListingMCP>[0]['db'],
      getRegistry: () => ({}) as never,
      invalidateCachedTools: async () => undefined,
      getMCPManager: () => null,
      grantPermission: async () => undefined,
      deleteAclEntries: async () => undefined,
      revokePermission: async () => 0,
    });
    const mcpInstaller = createMCPServerInstaller({
      listingMCP,
      checkPermission: async () => false,
    });
    const server = app(createInstallerRegistry([mcpInstaller]));

    const seedInstalledMCP = async (count: number) => {
      const createdIds: Types.ObjectId[] = [];
      for (let i = 0; i < count; i++) {
        const listing = await seed(`mcp-card-${count}-${i}`, { kind: 'mcpServer' });
        createdIds.push(listing._id);
        const srv = await mongoose.models.MCPServer.create({
          serverName: `srv-${count}-${i}`,
          normalizedServerName: `srv-${count}-${i}`,
          config: { url: `https://mcp-${i}.example.com/mcp` },
          author: AUTHOR,
          listingId: listing._id,
          tenantId: TENANT,
        });
        await mongoose.models.Install.create({
          userId: VIEWER,
          listingId: listing._id,
          versionId: new Types.ObjectId(),
          targetType: ResourceType.MCPSERVER,
          targetId: new Types.ObjectId(),
          idempotencyKey: `mcp-card-${count}-${i}`,
          state: 'active',
          tenantId: TENANT,
        });
        if (i % 2 === 0) {
          await tenantStorage.run({ tenantId: TENANT }, () =>
            methods.grantPermission(PrincipalType.USER, VIEWER, ResourceType.MCPSERVER, srv._id, 1),
          );
        }
      }
      return createdIds;
    };

    const oneIds = await seedInstalledMCP(1);
    operations = [];
    const oneRes = await request(server).get('/api/marketplace/listings?limit=24');
    expect(oneRes.status).toBe(200);
    expect(oneRes.body.items[0].installed).toBe(true);
    const oneMcpOps = operations.filter((op) => op.startsWith('mcpservers.')).length;
    const oneAclOps = operations.filter((op) => op.startsWith('aclentries.')).length;
    const oneListingOps = operations.filter((op) => op.startsWith('listings.')).length;

    await mongoose.models.Listing.deleteMany({});
    await mongoose.models.Install.deleteMany({});
    await mongoose.models.MCPServer.deleteMany({});
    await mongoose.models.AclEntry.deleteMany({});

    const manyIds = await seedInstalledMCP(24);
    operations = [];
    const manyRes = await request(server).get('/api/marketplace/listings?limit=24');
    expect(manyRes.status).toBe(200);
    expect(
      manyRes.body.items.filter((item: { installed: boolean }) => item.installed),
    ).toHaveLength(12);
    const manyMcpOps = operations.filter((op) => op.startsWith('mcpservers.')).length;
    const manyAclOps = operations.filter((op) => op.startsWith('aclentries.')).length;
    const manyListingOps = operations.filter((op) => op.startsWith('listings.')).length;

    expect(oneMcpOps).toBe(1);
    expect(manyMcpOps).toBe(1);
    expect(manyAclOps).toBe(oneAclOps);
    expect(manyListingOps).toBe(oneListingOps);
    /** Read path must never backfill `materializedId` on listings. */
    const backfilled = await mongoose.models.Listing.countDocuments({
      _id: { $in: [...oneIds, ...manyIds] },
      materializedId: { $exists: true },
    });
    expect(backfilled).toBe(0);
  });

  it('excludes only visible sources and installed copies from direct agent results', async () => {
    const source = (id: Types.ObjectId) => ({ type: ResourceType.AGENT, id });
    const visible = await seed('guide', { kind: 'agent', source: source(AUTHOR) });
    await seed('hidden', { kind: 'agent', visibility: 'private', source: source(VIEWER) });
    await seed('elsewhere', { kind: 'agent', tenantId: 'elsewhere', source: source(VIEWER) });
    const installed = new Types.ObjectId().toString();
    const represented = await tenantStorage.run({ tenantId: TENANT }, () =>
      methods.getRepresentedAgents(
        [{ principalType: PrincipalType.USER, principalId: VIEWER.toString() }],
        VIEWER.toString(),
        false,
        10,
        async () => [
          {
            listingId: visible._id.toString(),
            targetId: installed,
            targetType: ResourceType.AGENT,
            state: 'active',
          },
        ],
      ),
    );
    expect(represented.sort()).toEqual([AUTHOR.toString(), installed].sort());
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
