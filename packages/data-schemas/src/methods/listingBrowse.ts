import { Types } from 'mongoose';
import {
  ResourceType,
  PrincipalType,
  PermissionBits,
  ListingErrorCodes,
  ListingCursorErrorCodes,
} from 'librechat-data-provider';
import type { ListingSort, ListingKind, ListingCursorErrorCode } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { IAgent, IListing, IUser, IListingVersion } from '~/types';
import type { InstalledRef } from './installs';
import {
  buildSearchTokenFilter,
  buildSearchExactFilter,
  LISTING_SEARCH_TOKEN_FIELDS,
  scoreSearchMatch,
} from '~/utils/search';

/** Listings the caller's ACL grants are read for one walk; beyond this the newest are shown. */
export const LISTING_SHARED_ID_CAP = 1000;
/** Candidates a `q` search scores in memory. */
export const LISTING_SEARCH_CANDIDATES = 500;
/** Approved versions the detail view lists. */
export const LISTING_VERSION_LIST_CAP = 50;
/** Most promoted listings the rail shows. */
export const LISTING_PROMOTED_CAP = 24;
/**
 * How far before a popular cursor's read the walk looks for listings whose install count rose.
 * It covers clock disagreement and write latency; a listing inside it is at worst served twice,
 * which the client drops.
 */
export const LISTING_RISE_MARGIN_MS = 5_000;
/** Most listings one popular page serves again because they climbed past its cursor. */
export const LISTING_CATCH_UP_LIMIT = 200;
/**
 * Cursor version. It is part of the ordering identity: bump it whenever an ordering's meaning
 * changes, and cursors of the old version fail as `cursor_ordering_mismatch`.
 */
const CURSOR_VERSION = 1;

/** The listing fields browse reads; never the source, the materialized server or search tokens. */
const BROWSE_PROJECTION = {
  kind: 1,
  slug: 1,
  ownerId: 1,
  state: 1,
  visibility: 1,
  latestVersion: 1,
  card: 1,
  'stats.installs': 1,
  promoted: 1,
  promotedRank: 1,
  publishedAt: 1,
  createdAt: 1,
  updatedAt: 1,
} as const;

/** A listing row as callers get it: ids as strings, so no database type leaves this module. */
export type ListingRow = Pick<
  IListing,
  | 'kind'
  | 'slug'
  | 'state'
  | 'visibility'
  | 'latestVersion'
  | 'card'
  | 'promoted'
  | 'promotedRank'
  | 'publishedAt'
  | 'createdAt'
  | 'updatedAt'
> & { _id: string; ownerId: string; stats: { installs: number } };

type RawRow = Omit<ListingRow, '_id' | 'ownerId'> & {
  _id: Types.ObjectId;
  ownerId: Types.ObjectId;
};

const plain = <T extends { _id: Types.ObjectId; ownerId: Types.ObjectId }>(
  row: T,
): Omit<T, '_id' | 'ownerId'> & { _id: string; ownerId: string } => ({
  ...row,
  _id: row._id.toString(),
  ownerId: row.ownerId.toString(),
});

export type ListingPrincipal = { principalType: string; principalId?: string };
type Principal = ListingPrincipal;
export type AclPrincipal = { principalType: PrincipalType; principalId?: string | Types.ObjectId };

const PRINCIPAL_TYPES = new Set<string>(Object.values(PrincipalType));
const isPrincipalType = (type: string): type is PrincipalType => PRINCIPAL_TYPES.has(type);

/**
 * String principal ids as the ACL stores them: ObjectIds for users and groups, names for roles.
 * A principal of an unknown type matches no ACL row, so it is left out.
 */
export const toAcl = (principals: Principal[]): AclPrincipal[] =>
  principals.flatMap(({ principalType, principalId }) =>
    isPrincipalType(principalType)
      ? [
          {
            principalType,
            principalId:
              principalId != null &&
              principalType !== PrincipalType.ROLE &&
              Types.ObjectId.isValid(principalId)
                ? new Types.ObjectId(principalId)
                : principalId,
          },
        ]
      : [],
  );
type Fail = { ok: false; error: { code: ListingCursorErrorCode } };

export interface BrowseListingsParams {
  viewerId: string;
  principals: Principal[];
  sort: ListingSort;
  limit: number;
  kind?: ListingKind;
  category?: string;
  q?: string;
  cursor?: string;
  shared?: boolean;
  mine?: boolean;
  /** `marketplace.browse.maxSharedIds`; defaults to `LISTING_SHARED_ID_CAP`. */
  maxSharedIds?: number;
  /** `marketplace.browse.maxSearchCandidates`; defaults to `LISTING_SEARCH_CANDIDATES`. */
  maxSearchCandidates?: number;
  /** `marketplace.browse.riseMarginMs`; defaults to `LISTING_RISE_MARGIN_MS`. */
  riseMarginMs?: number;
  /** `marketplace.browse.catchUpLimit`; defaults to `LISTING_CATCH_UP_LIMIT`. */
  catchUpLimit?: number;
}

export type BrowseListingsResult =
  | { ok: true; value: { items: ListingRow[]; nextCursor: string | null; truncated: boolean } }
  | Fail;

export interface ListingViewer {
  userId: string;
  principals: () => Promise<Principal[]>;
  /** Evaluated only when owner, tenant visibility and ACL do not already decide. */
  canManage: () => Promise<boolean>;
}

export type ListingDetailRecord = {
  listing: ListingRow;
  version:
    | (Pick<
        IListingVersion,
        | 'version'
        | 'createdAt'
        | 'changelog'
        | 'payload'
        | 'capabilities'
        | 'requires'
        | 'approvedTools'
      > & { _id: Types.ObjectId })
    | null;
  versions: Array<Pick<IListingVersion, 'version' | 'createdAt' | 'changelog'>>;
  /** When and why a removed listing was taken down; the caller decides who may be told. */
  removal?: { at?: Date; reason?: string };
  /** An unlisted listing a moderator unlisted: only a moderator can relist it. */
  unlistedByModerator?: boolean;
};

export type ListingDetailResult =
  | { ok: true; value: ListingDetailRecord }
  | { ok: false; error: { code: typeof ListingErrorCodes.NOT_FOUND } };

export interface ListingBrowseDeps {
  findAccessibleResources: (
    principals: AclPrincipal[],
    resourceType: ResourceType,
    requiredPermBit: number,
    resourceIds?: Types.ObjectId[],
    readPrimary?: boolean,
    limit?: number,
  ) => Promise<Types.ObjectId[]>;
}

/** Where a branch's walk stopped: the sort key and `_id` of the last row it served. */
interface Position {
  k: number;
  id: string;
}

interface Cursor {
  v: number;
  /** The ordering that served the page: `newest`, `popular`, `relevance` or `mine`, plus `:shared`. */
  o: string;
  a?: Position | null;
  b?: Position | null;
  /** `relevance` only: rows already served. */
  off?: number;
  /** `popular` only: when the issuing page started reading, in epoch milliseconds. */
  at?: number;
}

const SORT_FIELD = {
  newest: 'publishedAt',
  popular: 'stats.installs',
  mine: 'updatedAt',
} as const;
type WalkOrder = keyof typeof SORT_FIELD;

interface SortableRow {
  _id: string | Types.ObjectId;
  publishedAt?: Date;
  updatedAt?: Date;
  stats?: { installs?: number };
}

interface SearchCandidate extends SortableRow {
  _id: Types.ObjectId;
  card?: { name?: string; tags?: string[] };
}

function keyOf(order: WalkOrder, row: SortableRow): number {
  if (order === 'popular') {
    return row.stats?.installs ?? 0;
  }
  const date = order === 'newest' ? row.publishedAt : row.updatedAt;
  return date ? new Date(date).getTime() : 0;
}

/** Descending by key, then by `_id`: ObjectId hex strings of equal length compare bytewise. */
function compareRows(order: WalkOrder, a: SortableRow, b: SortableRow): number {
  const diff = keyOf(order, b) - keyOf(order, a);
  if (diff !== 0) {
    return diff;
  }
  const left = a._id.toString();
  const right = b._id.toString();
  if (left === right) {
    return 0;
  }
  return left < right ? 1 : -1;
}

function afterPosition(order: WalkOrder, pos: Position): Record<string, unknown> {
  const field = SORT_FIELD[order];
  const value = order === 'popular' ? pos.k : new Date(pos.k);
  const id = new Types.ObjectId(pos.id);
  /**
   * The `$lte` bounds the index scan at the cursor's key, so a deep page does not read the offset;
   * the `$or` keeps the tie break an index bound too, which a popular walk needs on its plateau of
   * equal install counts.
   */
  return {
    [field]: { $lte: value },
    $or: [{ [field]: { $lt: value } }, { [field]: value, _id: { $lt: id } }],
  };
}

/** Everything a popular cursor has already walked past, for rows that rose since. */
function atOrBeforePosition(pos: Position): Record<string, unknown> {
  return {
    $or: [
      { 'stats.installs': { $gt: pos.k } },
      /** The walk is id-descending within a count, so the larger ids are behind the cursor. */
      { 'stats.installs': pos.k, _id: { $gte: new Types.ObjectId(pos.id) } },
    ],
  };
}

/** Latest instant a Date holds, less the widest rise margin a read subtracts from `at`. */
const MAX_TIME = 8.64e15 - 600_000;
const inRange = (value: number): boolean => Number.isFinite(value) && Math.abs(value) <= MAX_TIME;

function isPosition(value: unknown): value is Position | null | undefined {
  if (value == null) {
    return true;
  }
  const pos = value as Position;
  return (
    typeof pos.k === 'number' &&
    inRange(pos.k) &&
    typeof pos.id === 'string' &&
    /^[0-9a-f]{24}$/i.test(pos.id)
  );
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

type Decoded = { ok: true; cursor: Cursor | null } | Fail;

/** A cursor naming another ordering or version is a mismatch; an unreadable one is invalid. */
function decodeCursor(raw: string | undefined, ordering: string): Decoded {
  if (!raw) {
    return { ok: true, cursor: null };
  }
  let parsed: Cursor;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, error: { code: ListingCursorErrorCodes.INVALID } };
  }
  if (
    parsed == null ||
    typeof parsed !== 'object' ||
    typeof parsed.o !== 'string' ||
    typeof parsed.v !== 'number'
  ) {
    return { ok: false, error: { code: ListingCursorErrorCodes.INVALID } };
  }
  if (parsed.v !== CURSOR_VERSION || parsed.o !== ordering) {
    return { ok: false, error: { code: ListingCursorErrorCodes.ORDERING_MISMATCH } };
  }
  const offsetOk = parsed.off === undefined || (Number.isInteger(parsed.off) && parsed.off >= 0);
  const atOk = parsed.at === undefined || (typeof parsed.at === 'number' && inRange(parsed.at));
  if (!isPosition(parsed.a) || !isPosition(parsed.b) || !offsetOk || !atOk) {
    return { ok: false, error: { code: ListingCursorErrorCodes.INVALID } };
  }
  return { ok: true, cursor: parsed };
}

export interface ListingBrowseMethods {
  getRepresentedAgents: (
    principals: Principal[],
    viewerId: string,
    mine: boolean,
    cap: number,
    copies: (userId: string, ids: string[]) => Promise<InstalledRef[]>,
  ) => Promise<string[]>;
  browseListings: (params: BrowseListingsParams) => Promise<BrowseListingsResult>;
  getPromotedListings: (options?: { max?: number }) => Promise<ListingRow[]>;
  getListingDetail: (
    slug: string,
    viewer: ListingViewer,
    options?: { maxVersions?: number },
  ) => Promise<ListingDetailResult>;
  getListingAuthors: (ownerIds: ReadonlyArray<string>) => Promise<Map<string, { name?: string }>>;
  /** One projected read of marketplace-owned MCP server ids, keyed by listing id. */
  findMCPServerIdsByListingIds: (listingIds: ReadonlyArray<string>) => Promise<Map<string, string>>;
  /** The MCP server ids among `serverIds` that `principals` hold VIEW access on. */
  filterAccessibleMCPServerIds: (
    principals: ReadonlyArray<ListingPrincipal>,
    serverIds: ReadonlyArray<string>,
  ) => Promise<Set<string>>;
  /**
   * Existing source agents and installed copies the caller can view. A manager (null
   * principals) can view every agent in their tenant partition. Maps each listing's
   * database ids to public ids. Detail can show non-public listings but skips disabled agents.
   */
  getListedAgentIds: (
    listingIds: ReadonlyArray<string>,
    copies: Promise<InstalledRef[]>,
    principals: Principal[] | null,
    tenantId?: string,
    detail?: boolean,
  ) => Promise<Map<string, Map<string, string>>>;
}

type VersionRow = NonNullable<ListingDetailRecord['version']>;

export function createListingBrowseMethods(
  mongoose: typeof import('mongoose'),
  deps: ListingBrowseDeps,
): ListingBrowseMethods {
  const Listing = () => mongoose.models.Listing as Model<IListing>;

  const run = (filter: Record<string, unknown>, order: WalkOrder, size: number) =>
    Listing()
      .find(filter, BROWSE_PROJECTION)
      .sort({ [SORT_FIELD[order]]: -1, _id: -1 })
      .limit(size)
      .lean<RawRow[]>()
      .then((rows) => rows.map(plain));

  /**
   * Like `run` for an id set: the sort, limit and cursor run on `_id` and the sort key alone, then
   * only the page's listings are read, in that order. A filter beyond the id set and state may make
   * the first read fetch documents; it stays correct either way.
   */
  const runIds = async (filter: Record<string, unknown>, order: WalkOrder, size: number) => {
    const field = SORT_FIELD[order];
    const keys = await Listing()
      .find(filter, { _id: 1, [field]: 1 })
      .sort({ [field]: -1, _id: -1 })
      .limit(size)
      .lean<Array<{ _id: Types.ObjectId }>>();
    if (keys.length === 0) {
      return [] as ListingRow[];
    }
    const docs = await Listing()
      .find({ _id: { $in: keys.map((key) => key._id) }, state: 'published' }, BROWSE_PROJECTION)
      .lean<RawRow[]>();
    const byId = new Map(docs.map((doc) => [doc._id.toString(), doc]));
    return keys.flatMap((key) => {
      const doc = byId.get(key._id.toString());
      return doc ? [plain(doc)] : [];
    });
  };

  /** The caller's viewable listing ids, newest created first, capped in the ACL read itself. */
  async function viewableIds(principals: Principal[], cap: number) {
    /** Tenant-wide listings are Branch A's; their PUBLIC rows would only crowd out direct shares. */
    const found = await deps.findAccessibleResources(
      toAcl(principals).filter(({ principalType }) => principalType !== PrincipalType.PUBLIC),
      ResourceType.LISTING,
      PermissionBits.VIEW,
      undefined,
      false,
      cap + 1,
    );
    const truncated = found.length > cap;
    return { ids: truncated ? found.slice(0, cap) : found, truncated };
  }

  /**
   * One page of browse. Branch A walks the tenant-visible published listings on the browse
   * indexes; Branch B walks the published listings the caller's ACL grants VIEW on. Each fetches
   * `limit + 1` after its own cursor position, and the two merge by sort key and `_id`. Because
   * both are cut by the same order, a row in the merged top `limit` that belongs to both
   * branches is always inside both fetched prefixes, so deduping the page never repeats a row
   * on the next one.
   */
  async function browseListings(params: BrowseListingsParams): Promise<BrowseListingsResult> {
    const { viewerId, principals, limit, sort } = params;
    const search = params.q?.trim() ? params.q.trim() : undefined;
    const tokenFilter = search
      ? buildSearchTokenFilter(LISTING_SEARCH_TOKEN_FIELDS, search)
      : undefined;
    if (search && !tokenFilter) {
      return { ok: true, value: { items: [], nextCursor: null, truncated: false } };
    }
    const base: Record<string, unknown> = {
      ...(params.kind && { kind: params.kind }),
      ...(params.category && { 'card.category': params.category }),
    };
    const filters: Record<string, unknown> = { ...base, ...tokenFilter };
    const suffix = params.shared ? ':shared' : '';
    /** A search cursor names the sort that breaks its score ties, so it never replays under another. */
    const ordering = params.mine
      ? `mine:${sort}`
      : `${search ? `relevance:${sort}` : sort}${suffix}`;
    const decoded = decodeCursor(params.cursor, ordering);
    if (!decoded.ok) {
      return decoded;
    }
    const cursor = decoded.cursor;
    const owner = new Types.ObjectId(viewerId);

    if (params.mine) {
      // Unpublished listings have no publication date. Keep the owner's newest edits first.
      const order = sort === 'popular' ? 'popular' : 'mine';
      const rows = await run(
        {
          ownerId: owner,
          /** `$and` keeps a search's `$or` and the cursor's `$or` both in force. */
          $and: [filters, cursor?.a ? afterPosition(order, cursor.a) : {}],
        },
        order,
        limit + 1,
      );
      const items = rows.slice(0, limit);
      const last = items[items.length - 1];
      const nextCursor =
        rows.length > limit && last
          ? encodeCursor({
              v: CURSOR_VERSION,
              o: ordering,
              a: { k: keyOf(order, last), id: last._id.toString() },
            })
          : null;
      return { ok: true, value: { items, nextCursor, truncated: false } };
    }

    const published = { state: 'published' as const, ...filters };
    const order: WalkOrder = sort === 'popular' ? 'popular' : 'newest';

    if (search) {
      const size = params.maxSearchCandidates ?? LISTING_SEARCH_CANDIDATES;
      const sortField = SORT_FIELD[order];
      const rankProjection = {
        _id: 1,
        'card.name': 1,
        'card.tags': 1,
        [sortField]: 1,
      };
      const rank = (filter: Record<string, unknown>) =>
        Listing()
          .find(filter, rankProjection)
          .sort({ [sortField]: -1, _id: -1 })
          .limit(size)
          .lean<SearchCandidate[]>();
      /** A search's newest-first window can cut an older exact match, so those are read beside it. */
      const exact = buildSearchExactFilter(LISTING_SEARCH_TOKEN_FIELDS, search);
      const exactFilters = exact ? { ...base, ...exact } : null;

      const [rowsA, exactA, shared] = await Promise.all([
        params.shared
          ? Promise.resolve([] as SearchCandidate[])
          : rank({ ...published, visibility: 'tenant' }),
        !params.shared && exactFilters
          ? rank({ state: 'published', ...exactFilters, visibility: 'tenant' })
          : Promise.resolve([] as SearchCandidate[]),
        viewableIds(principals, params.maxSharedIds ?? LISTING_SHARED_ID_CAP),
      ]);
      const rankB = (filter: Record<string, unknown>) =>
        rank({
          state: 'published',
          ...filter,
          _id: { $in: shared.ids },
          ...(params.shared && { ownerId: { $ne: owner } }),
        });
      const [rowsB, exactB] =
        shared.ids.length === 0
          ? [[], []]
          : await Promise.all([
              rankB(filters),
              exactFilters ? rankB(exactFilters) : Promise.resolve([] as SearchCandidate[]),
            ]);

      const pool = new Map<string, SearchCandidate>();
      const fromB = new Set<string>();
      for (const [rows, sharedBranch] of [
        [rowsA, false],
        [rowsB, true],
        [exactA, false],
        [exactB, true],
      ] as const) {
        for (const row of rows) {
          const id = row._id.toString();
          if (sharedBranch) {
            fromB.add(id);
          }
          pool.set(id, row);
        }
      }

      const scored = [...pool.values()]
        .map((row) => ({
          row,
          score: scoreSearchMatch([row.card?.name, ...(row.card?.tags ?? [])], search),
        }))
        .sort((x, y) => y.score - x.score || compareRows(order, x.row, y.row));
      const offset = cursor?.off ?? 0;
      const page = scored.slice(offset, offset + limit);
      const more = scored.length > offset + limit;
      let items: ListingRow[] = [];
      if (page.length > 0) {
        const pageIds = page.map((entry) => entry.row._id);
        const docs = await Listing()
          .find({ _id: { $in: pageIds }, state: 'published' }, BROWSE_PROJECTION)
          .lean<RawRow[]>();
        const byId = new Map(docs.map((doc) => [doc._id.toString(), doc]));
        items = pageIds.flatMap((id) => {
          const key = id.toString();
          const doc = byId.get(key);
          if (!doc) {
            return [];
          }
          /** Recheck live visibility on hydration so a listing demoted mid-search cannot leak. */
          const visible = params.shared
            ? doc.ownerId.toString() !== viewerId && fromB.has(key)
            : doc.visibility === 'tenant' || fromB.has(key);
          return visible ? [plain(doc)] : [];
        });
      }
      return {
        ok: true,
        value: {
          items,
          nextCursor: more
            ? encodeCursor({ v: CURSOR_VERSION, o: ordering, off: offset + limit })
            : null,
          /** A capped candidate walk may have left matches unscored, so the page says it is partial. */
          truncated: shared.truncated || rowsA.length >= size || rowsB.length >= size,
        },
      };
    }

    const size = limit + 1;
    const branchA = (pos?: Position | null) =>
      params.shared
        ? Promise.resolve([] as ListingRow[])
        : run(
            { ...published, visibility: 'tenant', ...(pos && afterPosition(order, pos)) },
            order,
            size,
          );

    /** Taken before any read, so a count that rises while this page is read is caught next page. */
    const readAt = Date.now();
    const [rowsA, shared] = await Promise.all([
      branchA(cursor?.a),
      viewableIds(principals, params.maxSharedIds ?? LISTING_SHARED_ID_CAP),
    ]);
    const rowsB =
      shared.ids.length === 0
        ? ([] as ListingRow[])
        : await runIds(
            {
              state: 'published' as const,
              ...filters,
              _id: { $in: shared.ids },
              ...(params.shared && { ownerId: { $ne: owner } }),
              ...(cursor?.b && afterPosition(order, cursor.b)),
            },
            order,
            size,
          );

    const pool = new Map<string, ListingRow>();
    const fromA = new Set<string>();
    const fromB = new Set<string>();
    for (const [rows, mark] of [
      [rowsA, fromA],
      [rowsB, fromB],
    ] as const) {
      for (const row of rows) {
        const id = row._id.toString();
        mark.add(id);
        pool.set(id, row);
      }
    }

    const caughtUp = new Set<string>();
    const riseMargin = params.riseMarginMs ?? LISTING_RISE_MARGIN_MS;
    const catchUpLimit = params.catchUpLimit ?? LISTING_CATCH_UP_LIMIT;
    const furthest = [cursor?.a, cursor?.b]
      .filter((pos): pos is Position => pos != null)
      .sort((x, y) => x.k - y.k || (x.id < y.id ? -1 : 1))[0];
    if (order === 'popular' && cursor?.at != null && furthest) {
      const rose = await Listing()
        .find(
          {
            ...published,
            /** "Shared with me" never lists the caller's own listings, here as in Branch B. */
            ...(params.shared && { ownerId: { $ne: owner } }),
            installsRaisedAt: { $gte: new Date(cursor.at - riseMargin) },
            $and: [
              atOrBeforePosition(furthest),
              {
                $or: [
                  ...(params.shared ? [] : [{ visibility: 'tenant' }]),
                  { _id: { $in: shared.ids } },
                ],
              },
            ],
          },
          BROWSE_PROJECTION,
        )
        .sort({ 'stats.installs': -1, _id: -1 })
        .limit(catchUpLimit + 1)
        .lean<RawRow[]>()
        .then((rows) => rows.map(plain));
      /** More climbers than one page can carry: the walk restarts from the top, as agents do. */
      if (rose.length > catchUpLimit) {
        return { ok: false, error: { code: ListingCursorErrorCodes.ORDERING_MISMATCH } };
      }
      for (const row of rose) {
        const id = row._id.toString();
        if (!pool.has(id)) {
          pool.set(id, row);
          caughtUp.add(id);
        }
      }
    }

    /* Rows served again for climbing past the cursor ride on top of the page: they never take a
       slot from the walk, so every page still advances. */
    const merged = [...pool.values()]
      .filter((row) => !caughtUp.has(row._id.toString()))
      .sort((x, y) => compareRows(order, x, y));
    const walked = merged.slice(0, limit);
    const more = merged.length > limit;
    const items = [...walked, ...[...caughtUp].map((id) => pool.get(id) as ListingRow)].sort(
      (x, y) => compareRows(order, x, y),
    );
    const advance = (set: Set<string>, previous?: Position | null) => {
      const last = [...walked].reverse().find((row) => set.has(row._id.toString()));
      return last ? { k: keyOf(order, last), id: last._id.toString() } : (previous ?? null);
    };
    const nextCursor = more
      ? encodeCursor({
          v: CURSOR_VERSION,
          o: ordering,
          a: advance(fromA, cursor?.a),
          b: advance(fromB, cursor?.b),
          ...(order === 'popular' && { at: readAt }),
        })
      : null;
    return { ok: true, value: { items, nextCursor, truncated: shared.truncated } };
  }

  /** Published promoted listings visible to the whole tenant, in rank order. */
  async function getPromotedListings(options: { max?: number } = {}): Promise<ListingRow[]> {
    return Listing()
      .find({ state: 'published', promoted: true, visibility: 'tenant' }, BROWSE_PROJECTION)
      .sort({ promotedRank: 1, _id: 1 })
      .limit(options.max ?? LISTING_PROMOTED_CAP)
      .lean<RawRow[]>()
      .then((rows) => rows.map(plain));
  }

  /**
   * A listing by slug with its latest approved version and the approved version list. A listing
   * a caller may not see is `LISTING_NOT_FOUND`, the same as one that does not exist: its owner,
   * a published tenant-visible listing, an ACL VIEW holder or a moderator may see it. At most
   * three queries: the listing, then the version list and the access check in parallel.
   */
  async function getListingDetail(
    slug: string,
    viewer: ListingViewer,
    options: { maxVersions?: number } = {},
  ): Promise<ListingDetailResult> {
    const notFound = { ok: false, error: { code: ListingErrorCodes.NOT_FOUND } } as const;
    const listing = await Listing()
      .findOne(
        { slug },
        {
          ...BROWSE_PROJECTION,
          latestVersionId: 1,
          removedAt: 1,
          removedReason: 1,
          unlistedByModerator: 1,
        },
      )
      .lean<
        RawRow & {
          latestVersionId?: Types.ObjectId;
          removedAt?: Date;
          removedReason?: string;
          unlistedByModerator?: boolean;
        }
      >()
      .then((row) => (row ? plain(row) : null));
    if (!listing) {
      return notFound;
    }
    const owned = listing.ownerId.toString() === viewer.userId;
    const open = owned || (listing.state === 'published' && listing.visibility === 'tenant');
    /** A taken-down listing keeps its ACL rows, so only its owner and moderators may still read it. */
    const hidden = listing.state === 'removed' && !owned;
    const Version = mongoose.models.ListingVersion as Model<IListingVersion>;
    /** Only the shown version carries its payload; the history lists numbers and changelogs. */
    const [versions, shown, allowed] = await Promise.all([
      Version.find(
        { listingId: listing._id, 'review.state': 'approved' },
        { version: 1, createdAt: 1, changelog: 1 },
      )
        .sort({ version: -1 })
        .limit(options.maxVersions ?? LISTING_VERSION_LIST_CAP)
        .lean<VersionRow[]>(),
      listing.latestVersionId
        ? Version.findOne(
            { _id: listing.latestVersionId, 'review.state': 'approved' },
            {
              version: 1,
              createdAt: 1,
              changelog: 1,
              payload: 1,
              capabilities: 1,
              requires: 1,
              approvedTools: 1,
            },
          ).lean<VersionRow>()
        : null,
      open
        ? true
        : (async () => {
            if (hidden) {
              return viewer.canManage();
            }
            const [granted, manage] = await Promise.all([
              viewer
                .principals()
                .then((principals) =>
                  deps.findAccessibleResources(
                    toAcl(principals),
                    ResourceType.LISTING,
                    PermissionBits.VIEW,
                    [new Types.ObjectId(listing._id)],
                  ),
                ),
              viewer.canManage(),
            ]);
            return granted.length > 0 || manage;
          })(),
    ]);
    if (!allowed) {
      return notFound;
    }
    const {
      latestVersionId: _latest,
      removedAt,
      removedReason,
      unlistedByModerator,
      ...row
    } = listing;
    const latest = shown ?? null;
    return {
      ok: true,
      value: {
        listing: row,
        ...(row.state === 'removed' && { removal: { at: removedAt, reason: removedReason } }),
        ...(row.state === 'unlisted' && unlistedByModerator === true && { unlistedByModerator }),
        version: latest,
        versions: versions.map(({ version, createdAt, changelog }) => ({
          version,
          createdAt,
          changelog,
        })),
      },
    };
  }

  /** One batched read of author names for a page. */
  async function getListingAuthors(
    ownerIds: ReadonlyArray<string>,
  ): Promise<Map<string, { name?: string }>> {
    const unique = [...new Set(ownerIds.map(String))];
    if (unique.length === 0) {
      return new Map();
    }
    const User = mongoose.models.User as Model<IUser>;
    const users = await User.find(
      { _id: { $in: unique.map((id) => new Types.ObjectId(id)) } },
      { name: 1 },
    ).lean<Array<{ _id: Types.ObjectId; name?: string }>>();
    return new Map(users.map((user) => [user._id.toString(), { name: user.name }]));
  }

  /** One projected read of marketplace-owned MCP server ids, keyed by listing id. */
  async function findMCPServerIdsByListingIds(
    listingIds: ReadonlyArray<string>,
  ): Promise<Map<string, string>> {
    const unique = [...new Set(listingIds)].filter((id) => Types.ObjectId.isValid(id));
    if (unique.length === 0) {
      return new Map();
    }
    const MCPServer = mongoose.models.MCPServer as
      | Model<{ _id: Types.ObjectId; listingId?: Types.ObjectId }>
      | undefined;
    if (!MCPServer) {
      return new Map();
    }
    const rows = await MCPServer.find(
      { listingId: { $in: unique.map((id) => new Types.ObjectId(id)) } },
      { _id: 1, listingId: 1 },
    ).lean<Array<{ _id: Types.ObjectId; listingId?: Types.ObjectId }>>();
    const byListing = new Map<string, string>();
    for (const row of rows) {
      if (row.listingId) {
        byListing.set(row.listingId.toString(), row._id.toString());
      }
    }
    return byListing;
  }

  /** Restricts MCP server VIEW resolution to the candidate ids on the current page. */
  async function filterAccessibleMCPServerIds(
    principals: ReadonlyArray<ListingPrincipal>,
    serverIds: ReadonlyArray<string>,
  ): Promise<Set<string>> {
    const aclPrincipals = toAcl([...principals]);
    const unique = [...new Set(serverIds)].filter((id) => Types.ObjectId.isValid(id));
    if (aclPrincipals.length === 0 || unique.length === 0) {
      return new Set();
    }
    const found = await deps.findAccessibleResources(
      aclPrincipals,
      ResourceType.MCPSERVER,
      PermissionBits.VIEW,
      unique.map((id) => new Types.ObjectId(id)),
    );
    return new Set(found.map((id) => id.toString()));
  }

  /** The same source and viewer-owned copies count on both sides of the list. */
  function represented(rows: Pick<IListing, '_id' | 'source'>[], refs: InstalledRef[]) {
    const agents = new Map(
      rows.map(({ _id, source }) => [
        String(_id),
        source?.type === ResourceType.AGENT ? [source.id] : [],
      ]),
    );
    for (const ref of refs) {
      if (ref.targetType === ResourceType.AGENT) {
        agents.get(ref.listingId)?.push(new Types.ObjectId(ref.targetId));
      }
    }
    return agents;
  }

  const getRepresentedAgents: ListingBrowseMethods['getRepresentedAgents'] = async (
    principals,
    viewerId,
    mine,
    cap,
    copies,
  ) => {
    const scope: Record<string, unknown> = mine
      ? { ownerId: viewerId }
      : {
          state: 'published',
          $or: [
            { visibility: 'tenant' },
            { _id: { $in: (await viewableIds(principals, cap)).ids } },
          ],
        };
    const rows = await Listing()
      .find({ kind: 'agent', ...scope }, { source: 1 })
      .read('primary')
      .lean<Pick<IListing, '_id' | 'source'>[]>();
    const refs = await copies(
      viewerId,
      rows.map((row) => String(row._id)),
    );
    // getListAgentsByAccess intersects these exclusions with the current agent grants.
    return [...represented(rows, refs).values()].flat().map(String);
  };

  const getListedAgentIds: ListingBrowseMethods['getListedAgentIds'] = async (
    listingIds,
    copies,
    principals,
    tenantId,
    detail = false,
  ) => {
    const acl = principals && toAcl(principals);
    if (acl?.length === 0) {
      return new Map();
    }
    const [rows, refs] = await Promise.all([
      Listing()
        .find(
          { _id: { $in: listingIds }, kind: 'agent', ...(!detail && { state: 'published' }) },
          { source: 1 },
        )
        .read('primary')
        .lean<Array<Pick<IListing, '_id' | 'source'>>>(),
      copies,
    ]);
    const agents = represented(rows, refs);
    const ids = [...agents.values()].flat();
    if (ids.length === 0) {
      return new Map();
    }
    const open = acl
      ? await deps.findAccessibleResources(acl, ResourceType.AGENT, PermissionBits.VIEW, ids, true)
      : ids;
    if (open.length === 0) {
      return new Map();
    }
    // A grant can outlive its agent. Managers use the same partition as getListAgentsByAccess.
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const existing = await Agent.find(
      {
        _id: { $in: open },
        ...(acl === null && { tenantId: tenantId ?? null }),
        ...(detail && { 'marketplace.disabled': { $ne: true } }),
      },
      { id: 1 },
    )
      .read('primary')
      .lean();
    const listed = new Map(existing.map(({ _id, id }) => [String(_id), id]));
    const result = new Map<string, Map<string, string>>();
    for (const [listing, candidates] of agents) {
      const visible = new Map<string, string>();
      for (const key of candidates.map(String)) {
        const id = listed.get(key);
        if (id) {
          visible.set(key, id);
        }
      }
      if (visible.size) {
        result.set(listing, visible);
      }
    }
    return result;
  };

  return {
    browseListings,
    getPromotedListings,
    getListingDetail,
    getListingAuthors,
    findMCPServerIdsByListingIds,
    filterAccessibleMCPServerIds,
    getListedAgentIds,
    getRepresentedAgents,
  };
}
