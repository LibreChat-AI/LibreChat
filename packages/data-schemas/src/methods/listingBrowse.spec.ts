import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalType, ResourceType, ListingCursorErrorCodes } from 'librechat-data-provider';
import type { ListingKind } from 'librechat-data-provider';
import type { BrowseListingsParams, ListingViewer } from './listingBrowse';
import type { IListing } from '~/types';
import { createListingModel, createListingVersionModel } from '~/models/listing';
import { createListingBrowseMethods } from './listingBrowse';
import { createMCPServerModel } from '~/models/mcpServer';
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
  state?: IListing['state'];
  installs?: number;
  kind?: ListingKind;
  category?: string;
  name?: string;
  tags?: string[];
  promoted?: boolean;
}

async function seed(entry: Seed): Promise<Types.ObjectId> {
  const card = {
    name: entry.name ?? entry.slug,
    summary: '',
    category: entry.category ?? 'writing',
    tags: entry.tags ?? [],
  };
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

const principals = [{ principalType: PrincipalType.USER, principalId: VIEWER.toString() }];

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
  createMCPServerModel(mongoose);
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
  it('pages only my listings by installs and rejects the cursor after switching sort', async () => {
    await inTenant('t1', async () => {
      await seed({ slug: 'popular', day: 1, installs: 9 });
      await seed({ slug: 'recent', day: 2, installs: 1 });
      const options = {
        mine: true,
        viewerId: AUTHOR.toString(),
        limit: 1,
        sort: 'popular' as const,
      };
      expect(await walk(options)).toEqual(['popular', 'recent']);
      expect(await walk({ ...options, viewerId: VIEWER.toString() })).toEqual([]);
      const page = await browse.browseListings(params(options));
      if (!page.ok || !page.value.nextCursor) throw new Error('missing cursor');
      const changed = await browse.browseListings(
        params({ ...options, sort: 'newest', cursor: page.value.nextCursor }),
      );
      expect(changed.ok).toBe(false);
    });
  });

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

  it('pages through listings that share a publish time, each once and newest id first', async () => {
    await inTenant('t1', async () => {
      const slugs: string[] = [];
      for (let i = 0; i < 10; i++) {
        const slug = `tie-${i}`;
        slugs.push(slug);
        const shared = i % 2 === 0;
        const id = await seed({ slug, day: 5, visibility: shared ? 'shared' : 'tenant' });
        if (shared) {
          await share(id);
        }
      }

      expect(await walk()).toEqual([...slugs].reverse());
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
      const forged = Buffer.from(
        JSON.stringify({ v: 1, o: 'newest', a: { k: 9e15, id: 'a'.repeat(24) } }),
      ).toString('base64url');
      expect(await browse.browseListings(params({ cursor: forged }))).toEqual({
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
      await Listing.updateOne(
        { _id: late },
        { $set: { 'stats.installs': 5, installsRaisedAt: new Date() } },
      );

      const next = await browse.browseListings(params({ sort: 'popular', limit: 2, cursor }));
      const slugs = next.ok ? next.value.items.map((row) => row.slug) : [];
      expect(slugs).toContain('late');
    });
  });

  it('restarts the popular walk when more listings rose than one catch-up can carry', async () => {
    await inTenant('t1', async () => {
      await seed({ slug: 'top', day: 1, installs: 9 });
      for (let i = 0; i < 201; i++) {
        await seed({ slug: `low-${i}`, day: 2, installs: 0 });
      }
      const first = await browse.browseListings(params({ sort: 'popular', limit: 1 }));
      const cursor = first.ok ? (first.value.nextCursor ?? undefined) : undefined;
      /** Edits alone are not a rise: the walk goes on. */
      await Listing.updateMany({ slug: /^low-/ }, { $set: { 'card.summary': 'edited' } });
      const edited = await browse.browseListings(params({ sort: 'popular', limit: 1, cursor }));
      expect(edited.ok).toBe(true);

      await Listing.updateMany(
        { slug: /^low-/ },
        { $set: { 'stats.installs': 9, installsRaisedAt: new Date() } },
      );

      expect(await browse.browseListings(params({ sort: 'popular', limit: 1, cursor }))).toEqual({
        ok: false,
        error: { code: ListingCursorErrorCodes.ORDERING_MISMATCH },
      });
      /** The limit is configurable: a larger one carries the same climbers. */
      const roomy = await browse.browseListings(
        params({ sort: 'popular', limit: 1, cursor, catchUpLimit: 300 }),
      );
      expect(roomy.ok).toBe(true);
    });
  });

  it('reads at most the capped number of shared listings, newest first', async () => {
    await inTenant('t1', async () => {
      const older = await seed({ slug: 'older-shared', day: 1, visibility: 'shared' });
      const newer = await seed({ slug: 'newer-shared', day: 2, visibility: 'shared' });
      await share(older);
      await share(newer);
      const result = await browse.browseListings(params({ shared: true, maxSharedIds: 1 }));
      expect(result.ok && result.value.items.map((item) => item.slug)).toEqual(['newer-shared']);
      expect(result.ok && result.value.truncated).toBe(true);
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

  it('keeps PUBLIC grants from crowding direct shares out of the shared id window', async () => {
    await inTenant('t1', async () => {
      const direct = await seed({ slug: 'direct', day: 1, visibility: 'shared' });
      await share(direct);
      for (const day of [2, 3, 4, 5]) {
        const id = await seed({ slug: `tenant-${day}`, day });
        await acl.grantPermission(PrincipalType.PUBLIC, null, ResourceType.LISTING, id, 1, AUTHOR);
      }
      const everyone = [...principals, { principalType: PrincipalType.PUBLIC }];
      const result = await browse.browseListings(
        params({ principals: everyone, shared: true, maxSharedIds: 3 }),
      );
      expect(result.ok && result.value.items.map((item) => item.slug)).toEqual(['direct']);
    });
  });

  it('finds an older exact title that newer prefix matches would push out of the window', async () => {
    await inTenant('t1', async () => {
      await seed({ slug: 'plan', day: 1, name: 'Plan' });
      for (const day of [2, 3, 4]) {
        await seed({ slug: `plan-x-${day}`, day, name: `Plan X${day}` });
      }
      const result = await browse.browseListings(
        params({ q: 'Plan', limit: 5, maxSearchCandidates: 2 }),
      );
      expect(result.ok && result.value.items[0]?.slug).toBe('plan');
    });
  });

  it('finds an older listing by one whole tag that newer partial tag matches would push out', async () => {
    await inTenant('t1', async () => {
      await seed({ slug: 'tagged', day: 1, name: 'Helper', tags: ['Plan', 'Writing'] });
      for (const day of [2, 3, 4]) {
        await seed({ slug: `plan-x-${day}`, day, name: `Note ${day}`, tags: [`Plan X${day}`] });
      }
      const result = await browse.browseListings(
        params({ q: 'Plan', limit: 5, maxSearchCandidates: 2 }),
      );
      expect(result.ok && result.value.items.map((item) => item.slug)).toContain('tagged');
    });
  });

  it('filters by category with and without kind on newest and popular sorts', async () => {
    await inTenant('t1', async () => {
      await seed({ slug: 'common', day: 5, category: 'writing', installs: 100 });
      await seed({ slug: 'rare-prompt', day: 2, category: 'rare', kind: 'prompt', installs: 10 });
      await seed({ slug: 'rare-skill', day: 4, category: 'rare', kind: 'skill', installs: 50 });

      expect(await walk({ category: 'rare', sort: 'newest' })).toEqual([
        'rare-skill',
        'rare-prompt',
      ]);
      expect(await walk({ category: 'rare', sort: 'popular' })).toEqual([
        'rare-skill',
        'rare-prompt',
      ]);
      expect(await walk({ category: 'rare', kind: 'prompt', sort: 'newest' })).toEqual([
        'rare-prompt',
      ]);
      expect(await walk({ category: 'empty', sort: 'newest' })).toEqual([]);
    });
  });

  it('resolves marketplace MCP server ids in bulk and bounds ACL checks to those servers', async () => {
    await inTenant('t1', async () => {
      const listingA = await seed({ slug: 'mcp-a', day: 1, kind: 'mcpServer' });
      const listingB = await seed({ slug: 'mcp-b', day: 2, kind: 'mcpServer' });
      const listingMissing = await seed({ slug: 'mcp-missing', day: 3, kind: 'mcpServer' });
      const MCPServer = mongoose.models.MCPServer;
      const serverA = await MCPServer.create({
        serverName: 'srv-a',
        normalizedServerName: 'srv-a',
        config: { url: 'https://a.example.com/mcp' },
        author: AUTHOR,
        listingId: listingA,
      });
      const serverB = await MCPServer.create({
        serverName: 'srv-b',
        normalizedServerName: 'srv-b',
        config: { url: 'https://b.example.com/mcp' },
        author: AUTHOR,
        listingId: listingB,
      });
      const unrelated = await MCPServer.create({
        serverName: 'srv-other',
        normalizedServerName: 'srv-other',
        config: { url: 'https://other.example.com/mcp' },
        author: AUTHOR,
      });
      await acl.grantPermission(
        PrincipalType.USER,
        VIEWER,
        ResourceType.MCPSERVER,
        serverA._id,
        1,
        AUTHOR,
      );
      await acl.grantPermission(
        PrincipalType.USER,
        VIEWER,
        ResourceType.MCPSERVER,
        unrelated._id,
        1,
        AUTHOR,
      );

      const map = await browse.findMCPServerIdsByListingIds([
        listingA.toString(),
        listingB.toString(),
        listingMissing.toString(),
      ]);
      expect(map.get(listingA.toString())).toBe(serverA._id.toString());
      expect(map.get(listingB.toString())).toBe(serverB._id.toString());
      expect(map.has(listingMissing.toString())).toBe(false);

      const accessible = await browse.filterAccessibleMCPServerIds(principals, [
        serverA._id.toString(),
        serverB._id.toString(),
      ]);
      expect([...accessible]).toEqual([serverA._id.toString()]);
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
          card: { name: 'Listing', summary: '', category: '', tags: [] },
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

      await share(await seed({ slug: 'taken', day: 3, state: 'removed', visibility: 'shared' }));
      const removed = await browse.getListingDetail('taken', viewer(VIEWER.toString()));
      expect(removed).toEqual({ ok: false, error: { code: 'LISTING_NOT_FOUND' } });
      expect((await browse.getListingDetail('taken', viewer(AUTHOR.toString()))).ok).toBe(true);
      expect((await browse.getListingDetail('taken', viewer(VIEWER.toString(), true))).ok).toBe(
        true,
      );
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
