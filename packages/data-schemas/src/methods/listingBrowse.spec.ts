import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalType, ResourceType, ListingCursorErrorCodes } from 'librechat-data-provider';
import type { ListingKind } from 'librechat-data-provider';
import type { BrowseListingsParams, ListingViewer } from './listingBrowse';
import { createListingModel, createListingVersionModel } from '~/models/listing';
import { createListingBrowseMethods } from './listingBrowse';
import { createAclEntryModel } from '~/models/aclEntry';
import { tenantStorage } from '~/config/tenantContext';
import { listingSearchTokens } from '~/utils/search';
import { createAclEntryMethods } from './aclEntry';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const AUTHOR = new Types.ObjectId();
const VIEWER = new Types.ObjectId();
const BASE = Date.UTC(2026, 0, 1);

let server: MongoMemoryServer;
let Listing: ReturnType<typeof createListingModel>;
let Version: ReturnType<typeof createListingVersionModel>;
let acl: ReturnType<typeof createAclEntryMethods>;
let browse: ReturnType<typeof createListingBrowseMethods>;

const inTenant = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
  tenantStorage.run({ tenantId }, fn);

interface Seed {
  slug: string;
  day: number;
  visibility?: 'tenant' | 'shared' | 'private';
  state?: string;
  installs?: number;
  kind?: ListingKind;
  name?: string;
  promoted?: boolean;
}

async function seed(entry: Seed): Promise<Types.ObjectId> {
  const card = { name: entry.name ?? entry.slug, summary: '', category: 'writing', tags: [] };
  const doc = await Listing.create({
    kind: entry.kind ?? 'prompt',
    slug: entry.slug,
    ownerId: AUTHOR,
    state: entry.state ?? 'published',
    visibility: entry.visibility ?? 'tenant',
    card,
    ...listingSearchTokens(card),
    stats: { installs: entry.installs ?? 0, reports: 0 },
    promoted: entry.promoted ?? false,
    promotedRank: entry.promoted ? 1 : undefined,
    publishedAt: new Date(BASE + entry.day * 86_400_000),
  });
  return doc._id;
}

const share = (id: Types.ObjectId) =>
  acl.grantPermission(PrincipalType.USER, VIEWER, ResourceType.LISTING, id, 1, AUTHOR);

const principals = [{ principalType: PrincipalType.USER, principalId: VIEWER }];

const params = (extra: Partial<BrowseListingsParams> = {}): BrowseListingsParams => ({
  viewerId: VIEWER.toString(),
  principals,
  sort: 'newest',
  limit: 3,
  ...extra,
});

async function walk(extra: Partial<BrowseListingsParams> = {}): Promise<string[]> {
  const slugs: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const result = await browse.browseListings(params({ ...extra, cursor }));
    if (!result.ok) {
      throw new Error(result.error.code);
    }
    slugs.push(...result.value.items.map((item) => item.slug));
    if (!result.value.nextCursor) {
      return slugs;
    }
    cursor = result.value.nextCursor;
  }
  throw new Error('walk did not end');
}

const viewer = (userId: string, manage = false): ListingViewer => ({
  userId,
  principals: async () => (userId === VIEWER.toString() ? principals : []),
  canManage: async () => manage,
});

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createAclEntryModel(mongoose);
  Listing = createListingModel(mongoose);
  Version = createListingVersionModel(mongoose);
  acl = createAclEntryMethods(mongoose);
  browse = createListingBrowseMethods(mongoose, {
    findAccessibleResources: acl.findAccessibleResources,
  });
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

describe('browseListings', () => {
  it('merges tenant-visible and shared listings in order and continues across pages', async () => {
    await inTenant('t1', async () => {
      await seed({ slug: 'a', day: 9 });
      await seed({ slug: 'b-shared', day: 8, visibility: 'shared' }).then(share);
      await seed({ slug: 'c', day: 7 });
      await seed({ slug: 'd-shared', day: 6, visibility: 'private' }).then(share);
      await seed({ slug: 'e-both', day: 5 }).then(share);
      await seed({ slug: 'f-shared', day: 4, visibility: 'shared' }).then(share);
      await seed({ slug: 'g', day: 3 });
      await seed({ slug: 'h-hidden', day: 2, visibility: 'shared' });
      await seed({ slug: 'i-draft', day: 1, state: 'draft' });

      expect(await walk()).toEqual(['a', 'b-shared', 'c', 'd-shared', 'e-both', 'f-shared', 'g']);
      expect(await walk({ shared: true })).toEqual(['b-shared', 'd-shared', 'e-both', 'f-shared']);
    });
  });

  it('walks popular by install count and rejects a cursor from another ordering', async () => {
    await inTenant('t1', async () => {
      await seed({ slug: 'low', day: 3, installs: 1 });
      await seed({ slug: 'top', day: 1, installs: 9 });
      await seed({ slug: 'mid', day: 2, installs: 5 });
      await seed({ slug: 'mid-shared', day: 4, installs: 5, visibility: 'shared' }).then(share);
      /* Rows updated since the previous page may be served again; the client drops repeats. */
      const served = await walk({ sort: 'popular', limit: 2 });
      expect([...new Set(served)]).toEqual(['top', 'mid-shared', 'mid', 'low']);

      const first = await browse.browseListings(params({ limit: 1 }));
      const cursor = first.ok ? (first.value.nextCursor ?? undefined) : undefined;
      expect(await browse.browseListings(params({ sort: 'popular', cursor }))).toEqual({
        ok: false,
        error: { code: ListingCursorErrorCodes.ORDERING_MISMATCH },
      });
      expect(await browse.browseListings(params({ cursor: 'not-a-cursor' }))).toEqual({
        ok: false,
        error: { code: ListingCursorErrorCodes.INVALID },
      });
    });
  });

  it('still serves a listing that rose mid-walk to the cursor count with a larger id', async () => {
    await inTenant('t1', async () => {
      await seed({ slug: 'a', day: 1, installs: 9 });
      await seed({ slug: 'b', day: 2, installs: 5 });
      await seed({ slug: 'c', day: 3, installs: 1 });
      const late = await seed({ slug: 'late', day: 4, installs: 0 });
      const first = await browse.browseListings(params({ sort: 'popular', limit: 2 }));
      const cursor = first.ok ? (first.value.nextCursor ?? undefined) : undefined;
      /* Created last, so its id is the largest: at the cursor's count it sorts before 'b'. */
      await Listing.updateOne({ _id: late }, { $set: { 'stats.installs': 5 } });

      const next = await browse.browseListings(params({ sort: 'popular', limit: 2, cursor }));
      const slugs = next.ok ? next.value.items.map((row) => row.slug) : [];
      expect(slugs).toContain('late');
    });
  });

  it('ranks a search by relevance and filters by kind', async () => {
    await inTenant('t1', async () => {
      await seed({ slug: 'one', day: 3, name: 'Weekly release notes helper' });
      await seed({ slug: 'two', day: 2, name: 'Release notes' });
      await seed({ slug: 'three', day: 1, name: 'Release', kind: 'skill' });
      expect(await walk({ q: 'release notes', limit: 5 })).toEqual(['two', 'one']);
      expect(await walk({ q: 'release', kind: 'skill' })).toEqual(['three']);
    });
  });

  it('lists the owner listings in any state and hides other tenants', async () => {
    await inTenant('t1', async () => {
      await seed({ slug: 'draft', day: 1, state: 'draft', visibility: 'private' });
      await seed({ slug: 'live', day: 2, promoted: true });
    });
    await inTenant('t2', async () => {
      await seed({ slug: 'other', day: 1 });
    });
    const mine = await inTenant('t1', () => browse.browseListings(params({ mine: true })));
    const owner = AUTHOR.toString();
    const own = await inTenant('t1', () =>
      browse.browseListings(params({ mine: true, viewerId: owner })),
    );
    expect(mine.ok && mine.value.items).toEqual([]);
    expect(own.ok && own.value.items.map((item) => item.slug).sort()).toEqual(['draft', 'live']);

    expect(await inTenant('t2', () => walk())).toEqual(['other']);
    const promotedT2 = await inTenant('t2', () => browse.getPromotedListings());
    expect(promotedT2).toEqual([]);
    const promotedT1 = await inTenant('t1', () => browse.getPromotedListings());
    expect(promotedT1.map((row) => row.slug)).toEqual(['live']);
  });
});

describe('getListingDetail', () => {
  it('serves the latest approved version and hides what the caller may not see', async () => {
    const id = await inTenant('t1', async () => {
      const listing = await seed({ slug: 'open', day: 1 });
      await seed({ slug: 'draft', day: 2, state: 'draft', visibility: 'private' });
      for (const [version, state] of [
        [1, 'approved'],
        [2, 'approved'],
        [3, 'pending'],
      ] as const) {
        const created = await Version.create({
          listingId: listing,
          version,
          kind: 'prompt',
          payload: { text: `v${version}` },
          payloadHash: `h${version}`,
          capabilities: [],
          requires: [],
          changelog: `c${version}`,
          review: { state, selfApproved: false },
          scan: { blocked: false, warnings: [], scannerVersion: 1 },
        });
        if (version === 2) {
          await Listing.updateOne(
            { _id: listing },
            { latestVersion: 2, latestVersionId: created._id },
          );
        }
      }
      return listing;
    });

    await inTenant('t1', async () => {
      const found = await browse.getListingDetail('open', viewer(VIEWER.toString()));
      expect(found.ok && found.value.version?.payload).toEqual({ text: 'v2' });
      expect(found.ok && found.value.versions.map((entry) => entry.version)).toEqual([2, 1]);
      expect(found.ok && JSON.stringify(found.value)).not.toContain('source');

      const hidden = await browse.getListingDetail('draft', viewer(VIEWER.toString()));
      expect(hidden).toEqual({ ok: false, error: { code: 'LISTING_NOT_FOUND' } });
      const owned = await browse.getListingDetail('draft', viewer(AUTHOR.toString()));
      expect(owned.ok).toBe(true);
      const moderated = await browse.getListingDetail('draft', viewer(VIEWER.toString(), true));
      expect(moderated.ok).toBe(true);
    });

    expect(id).toBeDefined();
    await inTenant('t2', async () => {
      expect(await browse.getListingDetail('open', viewer(AUTHOR.toString(), true))).toEqual({
        ok: false,
        error: { code: 'LISTING_NOT_FOUND' },
      });
    });
  });
});
