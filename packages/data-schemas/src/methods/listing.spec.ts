import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalType, ResourceType } from 'librechat-data-provider';
import {
  createListingModel,
  createListingBlobModel,
  createListingVersionModel,
} from '~/models/listing';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { createResourceLockModel } from '~/models/resourceLock';
import { createAclEntryModel } from '~/models/aclEntry';
import { createAclEntryMethods } from './aclEntry';
import { createListingMethods } from './listing';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const OWNER = new Types.ObjectId();
const GROUP = new Types.ObjectId();

let server: MongoMemoryServer;
let Listing: ReturnType<typeof createListingModel>;
let acl: ReturnType<typeof createAclEntryMethods>;
let listings: ReturnType<typeof createListingMethods>;

const inTenant = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
  tenantStorage.run({ tenantId }, fn);

async function createListing(slug: string): Promise<Types.ObjectId> {
  const doc = await Listing.create({
    kind: 'prompt',
    slug,
    ownerId: OWNER,
    state: 'published',
    card: { name: 'Release notes writer', summary: '', category: '', tags: [] },
  });
  return doc._id;
}

const principalIds: Partial<Record<PrincipalType, Types.ObjectId>> = {
  [PrincipalType.USER]: OWNER,
  [PrincipalType.GROUP]: GROUP,
};

const grant = (id: Types.ObjectId, type: PrincipalType, expiredAt?: Date) =>
  acl.grantPermission(
    type,
    principalIds[type] ?? null,
    ResourceType.LISTING,
    id,
    1,
    OWNER,
    undefined,
    undefined,
    expiredAt,
  );

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createAclEntryModel(mongoose);
  Listing = createListingModel(mongoose);
  createListingVersionModel(mongoose);
  createListingBlobModel(mongoose);
  acl = createAclEntryMethods(mongoose);
  listings = createListingMethods(mongoose);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

describe('syncListingVisibility', () => {
  it('derives private, shared and tenant visibility from the listing ACL rows', async () => {
    await inTenant('t1', async () => {
      const id = await createListing('release-notes');
      await grant(id, PrincipalType.USER);
      expect(await listings.syncListingVisibility(id)).toBe('private');

      await grant(id, PrincipalType.GROUP);
      expect(await listings.syncListingVisibility(id)).toBe('shared');

      await grant(id, PrincipalType.PUBLIC);
      expect(await listings.syncListingVisibility(id)).toBe('tenant');
      expect((await Listing.findById(id).lean())?.visibility).toBe('tenant');

      await acl.deleteAclEntries({
        resourceType: ResourceType.LISTING,
        resourceId: id,
        principalType: PrincipalType.PUBLIC,
      });
      expect(await listings.syncListingVisibility(id)).toBe('shared');
    });
  });

  it('a recompute that read rows from before a concurrent revoke never overwrites it', async () => {
    await inTenant('t1', async () => {
      const id = await createListing('race');
      await grant(id, PrincipalType.PUBLIC);
      const AclEntry = mongoose.models.AclEntry;
      const find = AclEntry.find.bind(AclEntry);
      const spy = jest.spyOn(AclEntry, 'find').mockImplementationOnce(((...args: unknown[]) => ({
        read() {
          return this;
        },
        lean: async () => {
          const stale = await (
            find as (...a: unknown[]) => { read: (p: string) => { lean: () => Promise<unknown> } }
          )(...args)
            .read('primary')
            .lean();
          spy.mockRestore();
          await acl.deleteAclEntries({
            resourceType: ResourceType.LISTING,
            resourceId: id,
            principalType: PrincipalType.PUBLIC,
          });
          await listings.syncListingVisibility(id);
          return stale;
        },
      })) as unknown as typeof AclEntry.find);

      expect(await listings.syncListingVisibility(id)).toBe('private');
      expect((await Listing.findById(id).lean())?.visibility).toBe('private');
    });
  });

  it('restores a surviving public grant only when its own revocation settles', async () => {
    await inTenant('t1', async () => {
      const id = await createListing('rollback');
      await grant(id, PrincipalType.PUBLIC);
      await listings.syncListingVisibility(id);
      const older = await listings.lowerListingVisibility(id);
      const current = await listings.lowerListingVisibility(id);
      expect(await listings.syncListingVisibility(id, undefined, older)).toBe('shared');
      expect(await listings.syncListingVisibility(id, undefined, current)).toBe('tenant');
      expect(await listings.syncListingVisibility(id)).toBe('tenant');
    });
  });

  it('holds a slow public revocation through a lease renewal and recovers after expiry', async () => {
    await inTenant('t1', async () => {
      const id = await createListing('renewed');
      await grant(id, PrincipalType.PUBLIC);
      const ownerId = new Types.ObjectId().toString();
      await listings.lowerListingVisibility(id, { ownerId, durationMs: 120_000 });
      expect((await Listing.findById(id).lean())?.visibility).toBe('private');
      const now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 70_000);
      try {
        expect(await listings.syncListingVisibility(id)).toBe('shared');
        const locks = createResourceLockModel(mongoose);
        const lock = await locks.create({
          key: 'acl:listing:' + id.toString(),
          ownerId,
          expiresAt: new Date(now + 240_000),
        });
        clock.mockReturnValue(now + 150_000);
        expect(await listings.syncListingVisibility(id)).toBe('shared');
        await lock.deleteOne();
        await runAsSystem(() => listings.repairListingVisibility(10));
        expect((await Listing.findById(id).lean())?.visibility).toBe('tenant');
      } finally {
        clock.mockRestore();
      }
    });
  });

  it('keeps a listing below tenant while a revocation is under way, even if it stops part way', async () => {
    await inTenant('t1', async () => {
      const id = await createListing('fenced');
      await grant(id, PrincipalType.PUBLIC);
      expect(await listings.syncListingVisibility(id)).toBe('tenant');

      /** The revocation narrows first; a recompute that still reads the PUBLIC row runs meanwhile. */
      await listings.lowerListingVisibility(id);
      expect((await Listing.findById(id).lean())?.visibility).toBe('shared');
      expect(await listings.syncListingVisibility(id)).toBe('shared');
      /** The grant goes, and the revocation stops before its own recompute. */
      await acl.deleteAclEntries({
        resourceType: ResourceType.LISTING,
        resourceId: id,
        principalType: PrincipalType.PUBLIC,
      });
      expect((await Listing.findById(id).lean())?.visibility).toBe('shared');

      /** The next recompute finds no PUBLIC row and lifts the fence. */
      expect(await listings.syncListingVisibility(id)).toBe('private');
      expect((await Listing.findById(id).lean())?.visibilityFencedAt).toBeUndefined();
    });
  });

  it('never counts an expiring PUBLIC row as visible to the whole tenant', async () => {
    await inTenant('t1', async () => {
      const id = await createListing('expiring');
      await grant(id, PrincipalType.PUBLIC, new Date(Date.now() + 60_000));
      expect(await listings.syncListingVisibility(id)).toBe('shared');
    });
  });

  it("cannot read or update another tenant's listing", async () => {
    const id = await inTenant('t1', () => createListing('tenant-a'));
    await inTenant('t2', async () => {
      expect(await listings.getListingById(id)).toBeNull();
      expect(await listings.syncListingVisibility(id)).toBeNull();
    });
    expect((await inTenant('t1', () => listings.getListingById(id)))?.state).toBe('published');
  });
});

describe('listing blobs', () => {
  it('stores a text once per tenant and never serves it across tenants', async () => {
    const sha256 = 'a'.repeat(64);
    await inTenant('t1', async () => {
      await listings.saveListingBlobs([{ sha256, content: 'first' }]);
      await listings.saveListingBlobs([{ sha256, content: 'second' }]);
      expect(await listings.getListingBlob(sha256)).toBe('first');
    });
    await inTenant('t2', async () => {
      expect(await listings.getListingBlob(sha256)).toBeNull();
    });
    await inTenant('t1', async () => {
      await listings.saveListingBlobs([{ sha256: 'b'.repeat(64), content: '' }]);
      expect(await listings.getListingBlob('b'.repeat(64))).toBe('');
    });
  });

  it('stores the new texts of a batch that repeats and overlaps existing ones', async () => {
    const [x, y, z] = ['c', 'd', 'e'].map((char) => char.repeat(64));
    await inTenant('t1', async () => {
      await listings.saveListingBlobs([{ sha256: x, content: 'x' }]);
      await listings.saveListingBlobs([
        { sha256: y, content: 'y' },
        { sha256: x, content: 'other' },
        { sha256: y, content: 'again' },
        { sha256: z, content: 'z' },
      ]);
      expect(await listings.getListingBlob(x)).toBe('x');
      expect(await listings.getListingBlob(y)).toBe('y');
      expect(await listings.getListingBlob(z)).toBe('z');
    });
  });
});

describe('discardListingVersion', () => {
  it('deletes the pending version and leaves its blobs to the sweep', async () => {
    const [shared, own] = ['f', '9'].map((char) => char.repeat(64));
    await inTenant('t1', async () => {
      const card = { name: 'Writer', summary: '', category: '', tags: [] };
      const created = await listings.createListing({
        kind: 'skill',
        slug: 'writer',
        ownerId: OWNER,
        source: { type: ResourceType.SKILL, id: new Types.ObjectId() },
        card,
      });
      if (!created.ok) {
        throw new Error('listing not created');
      }
      const cut = (name: string, hashes: string[]) =>
        listings.createListingVersion({
          listingId: created.listing._id,
          kind: 'skill',
          payload: { name },
          payloadHash: name,
          files: hashes.map((sha256) => ({ path: sha256, size: 1, sha256, storageKey: sha256 })),
          requires: [],
          capabilities: [],
          card,
          scan: { blocked: false, warnings: [], scannerVersion: 1 },
        });
      await listings.saveListingBlobs([
        { sha256: shared, content: 'shared' },
        { sha256: own, content: 'own' },
      ]);
      await cut('kept', [shared]);
      const discarded = await cut('discarded', [shared, own]);
      await listings.discardListingVersion(discarded._id);
      expect(await listings.getListingBlob(shared)).toBe('shared');
      expect(await listings.getListingBlob(own)).toBe('own');
      expect(await mongoose.models.ListingVersion.exists({ _id: discarded._id })).toBeNull();
    });
  });
});

describe('sweepUnreferencedListingBlobs', () => {
  it('deletes old blobs no version uses and keeps referenced and recent ones', async () => {
    const [used, stale, fresh] = ['1', '2', '3'].map((char) => char.repeat(64));
    await inTenant('t1', async () => {
      const card = { name: 'Writer', summary: '', category: '', tags: [] };
      const created = await listings.createListing({
        kind: 'skill',
        slug: 'sweeper',
        ownerId: OWNER,
        source: { type: ResourceType.SKILL, id: new Types.ObjectId() },
        card,
      });
      if (!created.ok) {
        throw new Error('listing not created');
      }
      await listings.saveListingBlobs([
        { sha256: used, content: 'used' },
        { sha256: stale, content: 'stale' },
      ]);
      await listings.createListingVersion({
        listingId: created.listing._id,
        kind: 'skill',
        payload: { name: 'v' },
        payloadHash: 'v',
        files: [{ path: used, size: 1, sha256: used, storageKey: used }],
        requires: [],
        capabilities: [],
        card,
        scan: { blocked: false, warnings: [], scannerVersion: 1 },
      });
      const old = new Date(Date.now() - 2 * 3_600_000);
      await mongoose.models.ListingBlob.collection.updateMany(
        {},
        { $set: { createdAt: old, updatedAt: old } },
      );
      await listings.saveListingBlobs([{ sha256: fresh, content: 'fresh' }]);
      const olderThan = new Date(Date.now() - 3_600_000);
      expect(await listings.sweepUnreferencedListingBlobs({ olderThan, limit: 10 })).toEqual({
        deleted: 1,
      });
      expect(await listings.getListingBlob(used)).toBe('used');
      expect(await listings.getListingBlob(stale)).toBeNull();
      expect(await listings.getListingBlob(fresh)).toBe('fresh');
    });
  });
});

describe('sweepUnreferencedListingBlobs with a concurrent publication', () => {
  it('keeps a blob that was refreshed after the sweep selected it', async () => {
    const sha = 'a'.repeat(64);
    await inTenant('t1', async () => {
      await listings.saveListingBlobs([{ sha256: sha, content: 'reused' }]);
      const old = new Date(Date.now() - 2 * 3_600_000);
      await mongoose.models.ListingBlob.collection.updateMany(
        {},
        { $set: { createdAt: old, updatedAt: old } },
      );
      const model = mongoose.models.ListingBlob;
      const find = model.find.bind(model);
      const spy = jest.spyOn(model, 'find').mockImplementationOnce(((...args: unknown[]) => {
        const query = (
          find as (...a: unknown[]) => { lean: (...a: unknown[]) => Promise<unknown> }
        )(...args);
        const lean = query.lean.bind(query);
        query.lean = async (...a: unknown[]) => {
          const rows = await lean(...a);
          await listings.saveListingBlobs([{ sha256: sha, content: 'reused' }]);
          return rows;
        };
        return query;
      }) as never);
      const olderThan = new Date(Date.now() - 3_600_000);
      const swept = await listings.sweepUnreferencedListingBlobs({ olderThan, limit: 10 });
      spy.mockRestore();
      expect(swept.deleted).toBe(0);
      expect(await listings.getListingBlob(sha)).toBe('reused');
    });
  });
});

describe('approveListingVersion', () => {
  it('never moves the latest version backwards when an older version is approved last', async () => {
    await inTenant('t1', async () => {
      const card = { name: 'Release notes writer', summary: '', category: '', tags: [] };
      const created = await listings.createListing({
        kind: 'prompt',
        slug: 'release-notes',
        ownerId: OWNER,
        source: { type: ResourceType.PROMPTGROUP, id: new Types.ObjectId() },
        card,
      });
      if (!created.ok) {
        throw new Error('listing not created');
      }
      const listingId = created.listing._id;
      const cut = (changelog: string) =>
        listings.createListingVersion({
          listingId,
          kind: 'prompt',
          payload: { changelog },
          payloadHash: changelog,
          requires: [],
          capabilities: [],
          changelog,
          card: { ...card, summary: changelog },
          scan: { blocked: false, warnings: [], scannerVersion: 1 },
        });
      const first = await cut('v1');
      const second = await cut('v2');

      expect((await listings.approveListingVersion({ listingId, versionId: second._id })).ok).toBe(
        true,
      );
      await listings.approveListingVersion({ listingId, versionId: first._id });

      const stored = await Listing.findById(listingId).lean();
      expect(stored?.latestVersion).toBe(second.version);
      expect(stored?.card.summary).toBe('v2');
    });
  });

  it('does not report an older approval as landed when a takedown removes the listing meanwhile', async () => {
    await inTenant('t1', async () => {
      const card = { name: 'Weekly digest', summary: '', category: '', tags: [] };
      const created = await listings.createListing({
        kind: 'prompt',
        slug: 'weekly-digest',
        ownerId: OWNER,
        source: { type: ResourceType.PROMPTGROUP, id: new Types.ObjectId() },
        card,
      });
      if (!created.ok) {
        throw new Error('listing not created');
      }
      const listingId = created.listing._id;
      const cut = (changelog: string) =>
        listings.createListingVersion({
          listingId,
          kind: 'prompt',
          payload: { changelog },
          payloadHash: changelog,
          requires: [],
          capabilities: [],
          changelog,
          card,
          scan: { blocked: false, warnings: [], scannerVersion: 1 },
        });
      const first = await cut('v1');
      const second = await cut('v2');
      await listings.approveListingVersion({ listingId, versionId: second._id });
      /** The takedown lands right after the approval renews its claim, before the listing write. */
      const Version = mongoose.models.ListingVersion;
      const renew = Version.updateOne.bind(Version);
      const spy = jest.spyOn(Version, 'updateOne').mockImplementationOnce(((
        ...args: Parameters<typeof renew>
      ) => {
        const query = renew(...args);
        const run = query.exec.bind(query);
        query.exec = async () => {
          const result = await run();
          await Listing.updateOne({ _id: listingId }, { $set: { state: 'removed' } });
          return result;
        };
        return query;
      }) as never);

      const result = await listings.approveListingVersion({ listingId, versionId: first._id });
      spy.mockRestore();

      expect(result).toEqual({ ok: false, code: 'listing_unavailable' });
    });
  });

  it('finishes an approval whose listing never moved to the approved version', async () => {
    await inTenant('t1', async () => {
      const card = { name: 'Standup notes', summary: '', category: '', tags: [] };
      const created = await listings.createListing({
        kind: 'prompt',
        slug: 'standup-notes',
        ownerId: OWNER,
        source: { type: ResourceType.PROMPTGROUP, id: new Types.ObjectId() },
        card,
      });
      if (!created.ok) {
        throw new Error('listing not created');
      }
      const listingId = created.listing._id;
      const version = await listings.createListingVersion({
        listingId,
        kind: 'prompt',
        payload: { name: 'standup' },
        payloadHash: 'h',
        requires: [],
        capabilities: [],
        card,
        scan: { blocked: false, warnings: [], scannerVersion: 1 },
      });
      /** The request died after the version write. */
      await mongoose.models.ListingVersion.updateOne(
        { _id: version._id },
        {
          $set: {
            'review.state': 'approved',
            'review.at': new Date(Date.now() - 5 * 60_000),
            'review.landing': true,
          },
        },
      );

      const retried = await listings.approveListingVersion({ listingId, versionId: version._id });
      expect(retried.ok && retried.listing.latestVersion).toBe(version.version);
      expect(retried.ok && retried.listing.state).toBe('published');
    });
  });

  it('refuses baseline-bound approval on a promoted listing and leaves the version pending', async () => {
    await inTenant('t-auto-promoted', async () => {
      const card = { name: 'Promoted helper', summary: '', category: '', tags: [] };
      const created = await listings.createListing({
        kind: 'prompt',
        slug: 'promoted-helper',
        ownerId: OWNER,
        source: { type: ResourceType.PROMPTGROUP, id: new Types.ObjectId() },
        card,
      });
      if (!created.ok) {
        throw new Error('listing not created');
      }
      const listingId = created.listing._id;
      const cut = (label: string) =>
        listings.createListingVersion({
          listingId,
          kind: 'prompt',
          payload: { name: label },
          payloadHash: label,
          requires: [],
          capabilities: [],
          card,
          scan: { blocked: false, warnings: [], scannerVersion: 1 },
        });
      const v1 = await cut('v1');
      expect((await listings.approveListingVersion({ listingId, versionId: v1._id })).ok).toBe(
        true,
      );

      const v2 = await cut('v2');
      /** Simulate promotion landing after the initial check, right before the listing write. */
      const originalUpdate = Listing.updateOne.bind(Listing);
      const spy = jest
        .spyOn(Listing, 'updateOne')
        .mockImplementationOnce(((...args: unknown[]) =>
          originalUpdate({ _id: listingId }, { $set: { promoted: true } }).then(() =>
            (originalUpdate as (...params: unknown[]) => Promise<unknown>)(...args),
          )) as never);
      try {
        expect(
          await listings.approveListingVersion({
            listingId,
            versionId: v2._id,
            baseline: v1._id,
          }),
        ).toEqual({ ok: false, code: 'baseline_changed' });
      } finally {
        spy.mockRestore();
      }
      const storedVersion = await mongoose.models.ListingVersion.findById(v2._id).lean<{
        review: { state: string };
      }>();
      const storedListing = await Listing.findById(listingId).lean();
      expect(storedVersion?.review.state).toBe('pending');
      expect(storedListing?.latestVersionId?.toString()).toBe(v1._id.toString());

      /** Retrying baseline-bound approval while already promoted also refuses cleanly. */
      expect(
        await listings.approveListingVersion({
          listingId,
          versionId: v2._id,
          baseline: v1._id,
        }),
      ).toEqual({ ok: false, code: 'baseline_changed' });

      /** Manual moderator approval (without a baseline) still lands on a promoted listing. */
      expect((await listings.approveListingVersion({ listingId, versionId: v2._id })).ok).toBe(
        true,
      );
    });
  });
});

describe('setListingVersionTools', () => {
  it('stores the tools of an MCP version only once it is approved', async () => {
    await inTenant('t1', async () => {
      const card = { name: 'Tracker', summary: '', category: '', tags: [] };
      const created = await listings.createListing({
        kind: 'mcpServer',
        slug: 'tracker',
        ownerId: OWNER,
        source: { type: ResourceType.MCPSERVER, id: new Types.ObjectId() },
        card,
      });
      if (!created.ok) {
        throw new Error('listing not created');
      }
      const listingId = created.listing._id;
      const version = await listings.createListingVersion({
        listingId,
        kind: 'mcpServer',
        payload: { type: 'streamable-http', url: 'https://mcp.example.com/mcp', title: 'Tracker' },
        payloadHash: 'h',
        requires: [],
        capabilities: [],
        card,
        scan: { blocked: false, warnings: [], scannerVersion: 1 },
      });
      const ListingVersion = mongoose.models.ListingVersion;
      const tools = async () =>
        (await ListingVersion.findById(version._id).lean<{ approvedTools?: string[] }>())
          ?.approvedTools;

      await listings.setListingVersionTools(version._id, ['search']);
      expect(await tools()).toBeUndefined();
      await listings.approveListingVersion({ listingId, versionId: version._id });
      await listings.setListingVersionTools(version._id, ['search', 'create_issue']);
      expect(await tools()).toEqual(['search', 'create_issue']);
    });
  });
});

describe('account erasure', () => {
  it('removes the erased owner listings for good, and unlisted or draft ones stay off the cap', async () => {
    await inTenant('t-erase', async () => {
      const owner = new Types.ObjectId();
      const make = (state: 'published' | 'draft' | 'unlisted') =>
        Listing.create({
          kind: 'prompt',
          slug: `erase-${new Types.ObjectId().toString()}`,
          ownerId: owner,
          state,
          card: { name: 'Release notes writer', summary: '', category: '', tags: [] },
        });
      const published = await make('published');
      await make('draft');
      await make('unlisted');
      const takenDown = await Listing.create({
        kind: 'prompt',
        slug: `erase-removed-${new Types.ObjectId().toString()}`,
        ownerId: owner,
        state: 'removed',
        removedReason: 'policy',
        card: { name: 'Already removed', summary: '', category: '', tags: [] },
      });
      expect(await listings.countOwnerListings(owner)).toBe(1);

      expect(await listings.eraseOwnerListings(owner)).toBe(4);
      expect(await listings.countOwnerListings(owner)).toBe(0);
      expect(await Listing.findById(published._id).lean()).toMatchObject({
        state: 'removed',
        removedReason: 'account_erased',
        erased: true,
      });
      expect(await Listing.findById(takenDown._id).lean()).toMatchObject({
        state: 'removed',
        removedReason: 'policy',
        erased: true,
      });
    });
  });

  it('clears version payloads and files on erasure while keeping hashes and letting orphaned blobs sweep', async () => {
    const sha256 = '7'.repeat(64);
    await inTenant('t-erase-content', async () => {
      const owner = new Types.ObjectId();
      const card = { name: 'Private helper', summary: '', category: '', tags: [] };
      const created = await listings.createListing({
        kind: 'skill',
        slug: 'private-helper',
        ownerId: owner,
        source: { type: ResourceType.SKILL, id: new Types.ObjectId() },
        card,
      });
      if (!created.ok) {
        throw new Error('listing not created');
      }
      await listings.saveListingBlobs([{ sha256, content: 'authored script' }]);
      const version = await listings.createListingVersion({
        listingId: created.listing._id,
        kind: 'skill',
        payload: { body: 'authored instructions' },
        payloadHash: 'erased-payload-hash',
        files: [{ path: 'run.sh', size: 15, sha256, storageKey: sha256 }],
        requires: [],
        capabilities: ['executableFiles'],
        card,
        scan: { blocked: false, warnings: [], scannerVersion: 1 },
      });

      await listings.eraseOwnerListings(owner);

      const stored = await mongoose.models.ListingVersion.findById(version._id).lean<{
        payload?: unknown;
        files?: unknown;
        payloadHash?: string;
        capabilities?: string[];
        review?: { state: string };
      }>();
      expect(stored?.payload).toBeUndefined();
      expect(stored?.files).toBeUndefined();
      expect(stored?.payloadHash).toBe('erased-payload-hash');
      expect(stored?.capabilities).toEqual(['executableFiles']);
      expect(stored?.review?.state).toBe('pending');
      expect(await listings.hasRemovedVersionHash('erased-payload-hash')).toBe(true);

      const old = new Date(Date.now() - 2 * 3_600_000);
      await mongoose.models.ListingBlob.collection.updateMany(
        {},
        { $set: { createdAt: old, updatedAt: old } },
      );
      expect(
        await listings.sweepUnreferencedListingBlobs({
          olderThan: new Date(Date.now() - 3_600_000),
          limit: 10,
        }),
      ).toEqual({ deleted: 1 });
      expect(await listings.getListingBlob(sha256)).toBeNull();
    });
  });
});

describe('hasRemovedVersionHash', () => {
  it('finds a removed listing however many other versions carry the same content', async () => {
    const live = new Types.ObjectId();
    const removed = new Types.ObjectId();
    await mongoose.models.Listing.collection.insertMany([
      { _id: live, kind: 'prompt', state: 'published' },
      { _id: removed, kind: 'prompt', state: 'removed' },
    ]);
    await mongoose.models.ListingVersion.collection.insertMany([
      ...Array.from({ length: 60 }, (_, version) => ({
        listingId: live,
        version: version + 1,
        payloadHash: 'shared-content',
      })),
      { listingId: removed, version: 1, payloadHash: 'shared-content' },
    ]);

    expect(await listings.hasRemovedVersionHash('shared-content')).toBe(true);
  });
});
