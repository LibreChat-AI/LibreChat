import express from 'express';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, runAsSystem, tenantStorage } from '@librechat/data-schemas';
import {
  Permissions,
  ResourceType,
  PrincipalType,
  PermissionBits,
  PermissionTypes,
  TAKEDOWN_STEPS,
} from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import type { ListingMCPDeps, ListingMCPRegistry } from '../mcp';
import type { MarketplaceRequest } from '../http';
import type { BeforeApprove } from '../approval';
import { createDistributedLock } from '~/cache/lock';
import { createInstallerRegistry } from '../install';
import { createMarketplaceRouter } from '../router';
import { createListingJobRunner } from './jobs';
import { createKindRegistry } from '../kinds';
import { createListingMCP } from '../mcp';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

const MODERATOR = new Types.ObjectId();
const AUTHOR = new Types.ObjectId();
const TENANT = 'tenant-a';

let server: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let caller = MODERATOR;
let moderator = true;
let allowSelfApproval = true;
let auditDown = false;
let beforeApprove: BeforeApprove | undefined;
const audit: string[] = [];

function app() {
  const api = express();
  api.use(express.json());
  api.use((req: Request, _res: Response, next: NextFunction) => {
    const marketplace = req as MarketplaceRequest;
    marketplace.user = { id: caller.toString(), role: 'MARKET', tenantId: TENANT };
    marketplace.config = {
      config: { marketplace: { enabled: true, moderation: { allowSelfApproval } } },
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
      getUserPrincipals: async () => [],
      hasCapability: async () => moderator,
      db: methods,
      kinds: createKindRegistry([]),
      installers: createInstallerRegistry([]),
      /** The author holds EDIT on their listing; nobody else does. */
      checkPermission: async ({ userId }) => userId === AUTHOR.toString(),
      grantPermission: async () => undefined,
      limiter: { limiterCache: () => undefined, removePorts: () => undefined },
      beforeApprove,
      recordAuditEntry: async (entry) => {
        if (auditDown) {
          throw new Error('audit store down');
        }
        audit.push(`${entry.action}:${entry.outcome}`);
        return null;
      },
    }),
  );
  return api;
}

const card = { name: 'Release notes', summary: '', category: '', tags: [] };

/** A listing awaiting review of its first version, owned by `owner`. */
async function pendingListing(
  owner: Types.ObjectId,
  submittedBy?: Types.ObjectId,
  kind: 'prompt' | 'mcpServer' = 'prompt',
) {
  return tenantStorage.run({ tenantId: TENANT }, async () => {
    const listing = await mongoose.models.Listing.create({
      kind,
      slug: `notes-${new Types.ObjectId().toString()}`,
      ownerId: owner,
      state: 'pending',
      card,
    });
    const version = await mongoose.models.ListingVersion.create({
      listingId: listing._id,
      version: 1,
      kind,
      payload:
        kind === 'mcpServer'
          ? { type: 'streamable-http', url: 'https://mcp.tracker.example.com/mcp' }
          : { name: 'notes' },
      payloadHash: 'h',
      card,
      ...(submittedBy ? { submittedBy } : {}),
      review: { state: 'pending', selfApproved: false },
      scan: { blocked: false, warnings: [], scannerVersion: 1 },
    });
    return { listingId: listing._id.toString(), versionId: version._id.toString() };
  });
}

const stateOf = (id: string) =>
  tenantStorage.run({ tenantId: TENANT }, () =>
    mongoose.models.Listing.findById(id).lean<{ state: string }>(),
  );

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  methods = createMethods(mongoose);
  await mongoose.models.Role.create({
    name: 'MARKET',
    tenantId: TENANT,
    permissions: { [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: true } },
  });
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(() => {
  caller = MODERATOR;
  moderator = true;
  allowSelfApproval = true;
  auditDown = false;
  beforeApprove = undefined;
  audit.length = 0;
});

describe('moderation', () => {
  it('only moderators read the queue or decide on a version', async () => {
    moderator = false;
    const { versionId } = await pendingListing(AUTHOR);
    const queue = await request(app()).get('/api/marketplace/review');
    const approve = await request(app()).post(`/api/marketplace/versions/${versionId}/approve`);
    const detail = await request(app()).get(`/api/marketplace/versions/${versionId}`);
    expect([queue.status, approve.status, detail.status]).toEqual([403, 403, 403]);
  });

  it('shows a reviewer the full payload of the version they decide on', async () => {
    const { listingId, versionId } = await pendingListing(AUTHOR);
    const res = await request(app()).get(`/api/marketplace/versions/${versionId}`).expect(200);
    expect(res.body).toMatchObject({
      versionId,
      state: 'pending',
      payload: { name: 'notes' },
      listing: { id: listingId, state: 'pending' },
    });
  });

  it('records a moderator approving their own listing as self-approval, or refuses it', async () => {
    caller = AUTHOR;
    allowSelfApproval = false;
    const own = await pendingListing(AUTHOR);
    const refused = await request(app())
      .post(`/api/marketplace/versions/${own.versionId}/approve`)
      .expect(403);
    expect(refused.body.code).toBe('LISTING_SELF_APPROVAL_DISABLED');
    expect((await stateOf(own.listingId))?.state).toBe('pending');

    allowSelfApproval = true;
    await request(app()).post(`/api/marketplace/versions/${own.versionId}/approve`).expect(200);
    expect((await stateOf(own.listingId))?.state).toBe('published');
    expect(audit).toEqual(['marketplace.self_approve:pending', 'marketplace.self_approve:success']);
  });

  it('treats a moderator approving a version they submitted to another owner as self-approval', async () => {
    caller = MODERATOR;
    allowSelfApproval = false;
    const shared = await pendingListing(AUTHOR, MODERATOR);
    const queue = await request(app()).get('/api/marketplace/review').expect(200);
    expect(
      queue.body.items.find((i: { versionId: string }) => i.versionId === shared.versionId),
    ).toMatchObject({ selfReview: true, selfApprovalDisabled: true });
    const refused = await request(app())
      .post(`/api/marketplace/versions/${shared.versionId}/approve`)
      .expect(403);
    expect(refused.body.code).toBe('LISTING_SELF_APPROVAL_DISABLED');

    allowSelfApproval = true;
    await request(app()).post(`/api/marketplace/versions/${shared.versionId}/approve`).expect(200);
    expect(audit).toEqual(['marketplace.self_approve:pending', 'marketplace.self_approve:success']);
  });

  it('changes nothing when the approval cannot be audited', async () => {
    auditDown = true;
    const { listingId, versionId } = await pendingListing(AUTHOR);
    await request(app()).post(`/api/marketplace/versions/${versionId}/approve`).expect(500);
    expect((await stateOf(listingId))?.state).toBe('pending');
  });

  it('a rejection needs notes and leaves a never-published listing rejected', async () => {
    const { listingId, versionId } = await pendingListing(AUTHOR);
    await request(app()).post(`/api/marketplace/versions/${versionId}/reject`).send({}).expect(400);
    await request(app())
      .post(`/api/marketplace/versions/${versionId}/reject`)
      .send({ notes: 'Prompt asks for credentials' })
      .expect(200);
    expect((await stateOf(listingId))?.state).toBe('rejected');

    /** The author reads why; someone else cannot. */
    caller = AUTHOR;
    moderator = false;
    const reviews = await request(app()).get(`/api/marketplace/listings/${listingId}/reviews`);
    expect(reviews.status).toBe(200);
    expect(reviews.body[0]).toMatchObject({
      state: 'rejected',
      notes: 'Prompt asks for credentials',
    });
    caller = new Types.ObjectId();
    await request(app()).get(`/api/marketplace/listings/${listingId}/reviews`).expect(404);

    /** A new version resubmits it for review: the version is stored first, then the listing moves. */
    await tenantStorage.run({ tenantId: TENANT }, async () => {
      await mongoose.models.ListingVersion.create({
        listingId: new Types.ObjectId(listingId),
        version: 2,
        kind: 'prompt',
        payload: { name: 'notes' },
        payloadHash: 'h2',
        card,
        review: { state: 'pending', selfApproved: false },
        scan: { blocked: false, warnings: [], scannerVersion: 1 },
      });
      await methods.markListingPending(listingId);
    });
    expect((await stateOf(listingId))?.state).toBe('pending');
  });

  it('hides a listing before any takedown step runs when the request stopped short', async () => {
    const { listingId, versionId } = await pendingListing(AUTHOR);
    await request(app()).post(`/api/marketplace/versions/${versionId}/approve`).expect(200);
    /** The job was queued but the request died before hiding the listing. */
    await tenantStorage.run({ tenantId: TENANT }, () =>
      mongoose.models.ListingJob.create({
        listingId,
        type: 'takedown',
        reason: 'Exfiltrates chat history',
        nextAttemptAt: new Date(0),
      }),
    );
    expect((await stateOf(listingId))?.state).toBe('published');

    const during: Array<string | undefined> = [];
    await createListingJobRunner({
      db: methods,
      lock: createDistributedLock(),
      steps: {
        copies: async () => {
          during.push((await stateOf(listingId))?.state);
        },
      },
    }).runOnce();
    expect(during).toEqual(['removed']);
  });

  it('a takedown hides the listing at once and runs its job to completion, resuming a failed step', async () => {
    const { listingId, versionId } = await pendingListing(AUTHOR);
    await request(app()).post(`/api/marketplace/versions/${versionId}/approve`).expect(200);
    await request(app())
      .post(`/api/marketplace/listings/${listingId}/takedown`)
      .send({ reason: 'Exfiltrates chat history', disableCopies: true })
      .expect(200);
    expect((await stateOf(listingId))?.state).toBe('removed');

    const seen: Array<string | undefined> = [];
    let failOnce = true;
    const runner = createListingJobRunner({
      db: methods,
      lock: createDistributedLock(),
      steps: {
        copies: async ({ cursor, save, disableCopies }) => {
          expect(disableCopies).toBe(true);
          seen.push(cursor);
          await save('copy-1');
          if (failOnce) {
            failOnce = false;
            throw Object.assign(new Error('storage outage'), { code: 'copy_update_failed' });
          }
        },
      },
    });
    await runner.runOnce();
    const jobs = () =>
      tenantStorage.run({ tenantId: TENANT }, () => methods.getListingJobs(listingId));
    expect((await jobs())[0]).toMatchObject({ state: 'pending', lastError: 'copy_update_failed' });

    await runAsSystem(() =>
      mongoose.models.ListingJob.updateMany({}, { $set: { nextAttemptAt: new Date(0) } }),
    );
    await runner.runOnce();
    expect(seen).toEqual([undefined, 'copy-1']);
    const [job] = await jobs();
    expect(job.state).toBe('done');
    expect([...job.steps].sort()).toEqual([...TAKEDOWN_STEPS].sort());
  });
});

describe('unlist and relist', () => {
  it('lets an author relist only with publish rights, and never undo a moderator unlist', async () => {
    const { listingId } = await pendingListing(AUTHOR);
    await tenantStorage.run({ tenantId: TENANT }, () =>
      mongoose.models.Listing.updateOne(
        { _id: listingId },
        { $set: { state: 'published', latestVersionId: new Types.ObjectId() } },
      ),
    );
    const setPublish = (value: boolean) =>
      mongoose.models.Role.updateOne(
        { name: 'MARKET', tenantId: TENANT },
        { $set: { [`permissions.${PermissionTypes.MARKETPLACE}.${Permissions.PUBLISH}`]: value } },
      );
    const post = (action: string) =>
      request(app()).post(`/api/marketplace/listings/${listingId}/${action}`);

    caller = AUTHOR;
    moderator = false;
    expect((await post('unlist')).status).toBe(200);
    expect((await post('relist')).status).toBe(403);
    await setPublish(true);
    expect((await post('relist')).status).toBe(200);

    moderator = true;
    expect((await post('unlist')).status).toBe(200);
    moderator = false;
    expect((await post('relist')).status).toBe(403);
    moderator = true;
    expect((await post('relist')).status).toBe(200);
    expect(audit).toContain('marketplace.relist:success');
    await setPublish(false);
  });
});

describe('version-bound promote and report', () => {
  it('forwards versionId on promote and report and rejects mismatched versions', async () => {
    const { listingId, versionId: v1 } = await pendingListing(AUTHOR);
    await request(app()).post(`/api/marketplace/versions/${v1}/approve`).expect(200);
    await tenantStorage.run({ tenantId: TENANT }, () =>
      mongoose.models.Listing.updateOne({ _id: listingId }, { $set: { visibility: 'tenant' } }),
    );
    const v2 = await tenantStorage.run({ tenantId: TENANT }, async () => {
      const created = await mongoose.models.ListingVersion.create({
        listingId: new Types.ObjectId(listingId),
        version: 2,
        kind: 'prompt',
        payload: { name: 'notes v2' },
        payloadHash: 'h2',
        card,
        review: { state: 'pending', selfApproved: false },
        scan: { blocked: false, warnings: [], scannerVersion: 1 },
      });
      return created._id.toString();
    });
    await request(app()).post(`/api/marketplace/versions/${v2}/approve`).expect(200);

    await request(app())
      .post(`/api/marketplace/listings/${listingId}/promote`)
      .send({ versionId: v1 })
      .expect(409);
    await request(app())
      .post(`/api/marketplace/listings/${listingId}/promote`)
      .send({ versionId: v2 })
      .expect(200);

    caller = new Types.ObjectId();
    moderator = false;
    await request(app())
      .post(`/api/marketplace/listings/${listingId}/report`)
      .send({ reason: 'broken', versionId: v1 })
      .expect(200);
    caller = MODERATOR;
    moderator = true;
    const reports = await request(app())
      .get(`/api/marketplace/listings/${listingId}/reports`)
      .expect(200);
    expect(reports.body.items[0]?.versionId).toBe(v1);
  });
});

describe('MCP approval', () => {
  /** The real MCP flow over the real database; only the server inspection is simulated. */
  function listingMCP(inspected: Record<string, unknown> = {}) {
    const server = new Types.ObjectId().toString();
    let failCommit = false;
    const registry = {
      addListingServer: async (config: Record<string, unknown>) => ({
        serverName: 'tracker',
        config: { ...config, ...inspected, dbId: server, tools: 'search' },
      }),
      inspectServerUpdate: async (_name: string, config: Record<string, unknown>) => ({
        ...config,
        ...inspected,
        tools: 'search',
      }),
      commitDBServerUpdate: async () => {
        if (failCommit) {
          failCommit = false;
          throw new Error('registry write failed');
        }
      },
      invalidateServerAccess: async () => undefined,
      resolveAllowlists: async () => ({}),
    } as unknown as ListingMCPRegistry;
    const mcp = createListingMCP({
      db: methods as unknown as ListingMCPDeps['db'],
      getRegistry: () => registry,
      invalidateCachedTools: async () => undefined,
      getMCPManager: () => null,
      grantPermission: async () => undefined,
      deleteAclEntries: async () => undefined,
      revokePermission: async () => 0,
    });
    return { mcp, failNextCommit: () => (failCommit = true) };
  }

  const listingOf = (id: string) =>
    tenantStorage.run({ tenantId: TENANT }, () =>
      mongoose.models.Listing.findById(id).lean<{
        latestVersion?: number;
        materializedVersion?: number;
      }>(),
    );

  it('refuses an approval when inspection reveals OAuth the version does not list', async () => {
    const { mcp } = listingMCP({
      requiresOAuth: true,
      oauthMetadata: { authorization_endpoint: 'https://auth.elsewhere.example.net/authorize' },
    });
    beforeApprove = mcp.materialize;
    const { listingId, versionId } = await pendingListing(AUTHOR, undefined, 'mcpServer');
    const refused = await request(app())
      .post(`/api/marketplace/versions/${versionId}/approve`)
      .expect(409);
    expect(refused.body.code).toBe('LISTING_CAPABILITIES_CHANGED');
    expect((await stateOf(listingId))?.state).toBe('pending');

    const reread = await request(app()).get(`/api/marketplace/versions/${versionId}`).expect(200);
    expect(reread.body.capabilities).toEqual(
      expect.arrayContaining(['oauth:https://auth.elsewhere.example.net/authorize']),
    );
    /** Reviewed with what inspection found, the same version is approved. */
    await request(app()).post(`/api/marketplace/versions/${versionId}/approve`).expect(200);
  });

  it('keeps the inspected tools when activation stops before it can acquire the lock', async () => {
    const { mcp } = listingMCP();
    beforeApprove = async (version) => {
      const prepared = await mcp.materialize(version);
      return Object.assign(async () => {
        throw new Error('interrupted');
      }, prepared);
    };
    const { listingId, versionId } = await pendingListing(AUTHOR, undefined, 'mcpServer');
    const res = await request(app())
      .post(`/api/marketplace/versions/${versionId}/approve`)
      .expect(200);
    expect(res.body.activation).toBe('pending');
    const version = await tenantStorage.run({ tenantId: TENANT }, () =>
      mongoose.models.ListingVersion.findOne({ _id: versionId, listingId }),
    );
    expect(version?.approvedTools).toEqual(['search']);
  });

  it('approves when the server update fails and activates it from the queued job', async () => {
    const { mcp, failNextCommit } = listingMCP();
    beforeApprove = mcp.materialize;
    const { listingId, versionId } = await pendingListing(AUTHOR, undefined, 'mcpServer');
    failNextCommit();
    const res = await request(app())
      .post(`/api/marketplace/versions/${versionId}/approve`)
      .expect(200);
    expect(res.body).toEqual({ ok: true, activation: 'pending' });
    expect((await stateOf(listingId))?.state).toBe('published');
    expect(audit).toEqual(['marketplace.approve:pending', 'marketplace.approve:success']);
    expect((await listingOf(listingId))?.materializedVersion ?? 0).toBeLessThan(1);

    const runner = createListingJobRunner({
      db: methods,
      lock: createDistributedLock(),
      steps: {},
      materialize: mcp.activate,
    });
    await runner.runOnce();
    const listing = await listingOf(listingId);
    expect(listing?.materializedVersion).toBe(listing?.latestVersion);
    expect((await stateOf(listingId))?.state).toBe('published');
  });
});

describe('MCP takedown', () => {
  it('fences every viewer and clears every token holder after an interrupted takedown is requeued', async () => {
    const within = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId: TENANT }, work);
    const serverName = `tracker-${new Types.ObjectId().toString()}`;
    const { listingId } = await pendingListing(AUTHOR, undefined, 'mcpServer');
    const user = (name: string) =>
      within(() =>
        mongoose.models.User.create({ name, email: `${name}-${serverName}@example.com` }),
      ).then((doc) => doc._id.toString());
    const direct = await Promise.all(['ana', 'ben', 'cy', 'dee', 'eve'].map(user));
    const members = await Promise.all(['fay', 'gus'].map(user));
    /** Holds a token but no grant of its own: reached through the public entry. */
    const outsider = await user('hal');
    const server = await within(() =>
      mongoose.models.MCPServer.create({
        serverName,
        normalizedServerName: serverName,
        config: { type: 'streamable-http', url: 'https://mcp.tracker.example.com/mcp' },
        author: AUTHOR,
        listingId,
      }),
    );
    const group = await within(() =>
      mongoose.models.Group.create({ name: 'readers', source: 'local', memberIds: members }),
    );
    const grant = (principalType: string, principalId?: Types.ObjectId) => ({
      principalType,
      ...(principalId && {
        principalId,
        principalModel: principalType === PrincipalType.USER ? 'User' : 'Group',
      }),
      resourceType: ResourceType.MCPSERVER,
      resourceId: server._id,
      permBits: PermissionBits.VIEW,
      grantedBy: MODERATOR,
    });
    await within(async () => {
      await mongoose.models.AclEntry.create([
        ...direct.map((id) => grant(PrincipalType.USER, new Types.ObjectId(id))),
        grant(PrincipalType.GROUP, group._id),
        grant(PrincipalType.PUBLIC),
      ]);
      await mongoose.models.Token.create(
        [direct[1], members[0], outsider].map((id) => ({
          userId: id,
          type: 'mcp_oauth',
          identifier: `mcp:${serverName}`,
          token: 'secret',
          expiresAt: new Date(Date.now() + 3_600_000),
        })),
      );
      await mongoose.models.Listing.updateOne(
        { _id: listingId },
        { $set: { state: 'published', materializedId: server._id } },
      );
    });

    const fenced = new Set<string>();
    const cleaned = new Set<string>();
    /** The shared tool cache is down for the first run, right after the server is removed. */
    let down = true;
    const registry = {
      removeServer: async () => {
        await mongoose.models.MCPServer.deleteOne({ _id: server._id });
        await mongoose.models.AclEntry.deleteMany({ resourceId: server._id });
        return true;
      },
      invalidateServerAccess: async () => undefined,
      resolveAllowlists: async () => ({}),
    } as unknown as ListingMCPRegistry;
    const mcp = createListingMCP({
      db: {
        ...methods,
        getUserPrincipals: async ({ userId }: { userId: string }) =>
          userId === outsider ? [{ principalType: PrincipalType.PUBLIC }] : [],
      } as unknown as ListingMCPDeps['db'],
      getRegistry: () => registry,
      invalidateCachedTools: async ({ userId }) => {
        if (down) {
          throw new Error('cache unavailable');
        }
        fenced.add(userId);
      },
      getMCPManager: () => null,
      grantPermission: async () => undefined,
      deleteAclEntries: async () => undefined,
      revokePermission: async () => 0,
      uninstallOAuthMCP: async (userId) => {
        cleaned.add(userId);
        await mongoose.models.Token.deleteMany({ userId, identifier: `mcp:${serverName}` });
      },
      audiencePageSize: 2,
    });
    const runner = createListingJobRunner({
      db: methods,
      lock: createDistributedLock(),
      steps: { mcpServer: mcp.takedown },
      retryDelaysMs: [60_000, 60_000, 60_000],
    });
    const takedown = () =>
      request(app())
        .post(`/api/marketplace/listings/${listingId}/takedown`)
        .send({ reason: 'Exfiltrates chat history', disableCopies: false })
        .expect(200);

    await takedown();
    await runner.runOnce();
    /** Stopped right after the removal: the grants are gone and nothing was fenced yet. */
    expect(await within(() => mongoose.models.MCPServer.exists({ _id: server._id }))).toBeNull();
    expect(fenced.size).toBe(0);
    down = false;

    /** A second takedown resets the job's cursors; the pages it kept still name everyone. */
    await takedown();
    await runner.runOnce();

    const [job] = await within(() => methods.getListingJobs(listingId));
    expect(job.state).toBe('done');
    expect([...fenced].sort()).toEqual([...direct, ...members, outsider].sort());
    expect([...cleaned]).toEqual(expect.arrayContaining([...direct, ...members, outsider]));
    const left = await within(() =>
      Promise.all([
        mongoose.models.Token.countDocuments({ identifier: `mcp:${serverName}` }),
        mongoose.models.MCPAudiencePage.countDocuments({}),
      ]),
    );
    expect(left).toEqual([0, 0]);
  });
});
