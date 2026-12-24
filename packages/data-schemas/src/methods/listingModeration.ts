import { Types } from 'mongoose';
import type {
  ListingKind,
  TListingCard,
  ListingAudience,
  ListingCapability,
} from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type {
  IInstall,
  IListingDocument,
  IListingJobDocument,
  IListingReportDocument,
  IListingVersionDocument,
} from '~/types/marketplace';
import { LANDING_GRACE_MS, SETTLE_ATTEMPTS, syncReportCount } from './listing';
import { createResourceLockMethods } from './resourceLock';
import { withStoredLease } from '~/utils/lease';
import logger from '~/config/winston';

export type Id = string | Types.ObjectId;

/** What a Marketplace copy carries that a restore touches. */
type CopyDocument = { marketplace?: { disabled?: boolean } };

type Choice = Pick<IListingVersionDocument, 'audience' | 'audienceRev'>;

/**
 * Whether the listing's author still wants all users, as `version` asked: their latest choice says
 * so, and nobody changed who the listing is shared with since they made it. Every grant change
 * moves the visibility's revision; publishing does not.
 */
const stillAsks = (
  version: Choice,
  latest: Choice | null,
  listing: Pick<IListingDocument, 'visibilityRev'>,
): boolean =>
  version.audience === 'tenant' &&
  latest?.audience === 'tenant' &&
  latest.audienceRev === (listing.visibilityRev ?? 0);

/**
 * The widest audience approving a version can open its listing to, which is what a moderator has to
 * know. A later choice of `private` may still narrow it, never the other way around. Absent when
 * the version leaves the listing's sharing as it is.
 */
function requestedAudience(
  version: { audience?: ListingAudience },
  listing: Pick<IListingDocument, 'latestVersionId' | 'visibility' | 'source'>,
): ListingAudience | undefined {
  if (version.audience === 'tenant' && listing.visibility !== 'tenant' && listing.source) {
    return 'tenant';
  }
  return listing.latestVersionId ? undefined : 'private';
}

const toId = (id: Id): Types.ObjectId | null =>
  Types.ObjectId.isValid(id) ? new Types.ObjectId(id.toString()) : null;

/** One pending version in the moderation queue, with what a reviewer compares it against. */
export interface ReviewQueueItem {
  versionId: string;
  version: number;
  createdAt?: Date;
  changelog?: string;
  card: TListingCard;
  capabilities: ListingCapability[];
  scanWarnings: Array<{ path: string; rule: string }>;
  listing: {
    id: string;
    kind: ListingKind;
    slug: string;
    state: string;
    ownerId: string;
    reports: number;
    visibility?: IListingDocument['visibility'];
    promoted?: boolean;
  };
  /** Who cut the version; absent on versions stored without it. */
  submittedBy?: string;
  /** The widest audience approving opens the listing to; absent when it leaves its sharing as it is. */
  audience?: ListingAudience;
  /** Capabilities of the latest approved version; empty for a first version. */
  approvedCapabilities: ListingCapability[];
}

/** The `createdAt` and id of the last item; `stalled` while the interrupted approvals continue. */
export type QueueCursor = { at: string; id: string; stalled?: boolean };

export interface ReviewQueuePage {
  items: ReviewQueueItem[];
  /** Pass it back for the next page. */
  next: QueueCursor | null;
}

/** The pending version a moderator acts on, with the fields the decision needs. */
export interface PendingVersion {
  versionId: string;
  listingId: string;
  ownerId: string;
  /** Who cut the version; absent on versions stored without it. */
  submittedBy?: string;
  name: string;
  kind: ListingKind;
  audience?: ListingAudience;
}

/** What applying an approved version's audience depends on, as stored now. */
export interface AudienceRequest {
  /** Who submitted the version. */
  submittedBy?: string;
  /** Who made the choice that counts, which may have come with a later version of someone else. */
  chosenBy?: string;
  /** Its author asked for all users and nothing since says otherwise. */
  asks: boolean;
  /** The listing is published and the resource it was published from still exists. */
  live: boolean;
  /** The revision of the listing's sharing this was read at. */
  rev: number;
  listing: { id: string; kind: ListingKind; tenantId?: string };
}

/** Everything a reviewer reads about one version; file contents are fetched one at a time. */
export interface VersionForReview {
  versionId: string;
  version: number;
  state: string;
  createdAt?: Date;
  changelog?: string;
  card: TListingCard;
  payload: Record<string, unknown>;
  files: Array<{ path: string; size: number; sha256: string }>;
  capabilities: ListingCapability[];
  /** See `ReviewQueueItem.audience`. */
  audience?: ListingAudience;
  scanWarnings: Array<{ path: string; rule: string }>;
  listing: { id: string; kind: ListingKind; slug: string; state: string; ownerId: string };
}

/** A listing with open reports, for the moderators' reported list. */
export interface ReportedListing {
  id: string;
  kind: ListingKind;
  slug: string;
  state: string;
  ownerId: string;
  card: TListingCard;
  reports: number;
  visibility?: IListingDocument['visibility'];
  promoted?: boolean;
}

export interface ListingReportRow {
  id: string;
  reason: string;
  note?: string;
  versionId?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

/** One version's review as its author reads it. */
export interface ListingReviewRow {
  versionId: string;
  version: number;
  state: string;
  notes?: string;
  /**
   * Approved, but the `tenant` audience its author still wants was not applied: gone once they
   * ask for `private` or anyone changes who the listing is shared with.
   */
  unshared?: boolean;
  reviewedAt?: Date;
  createdAt?: Date;
}

/** A listing's job as moderators see it. */
export interface ListingJobView {
  type: 'takedown';
  state: 'pending' | 'running' | 'done' | 'failed';
  disableCopies: boolean;
  steps: string[];
  attempts: number;
  lastError?: string;
  updatedAt?: Date;
}

/** A takedown job that has not finished, with the listing it belongs to. */
export interface IncompleteJob extends ListingJobView {
  id: string;
  listing: { id: string; kind: ListingKind; slug: string; card: TListingCard } | null;
}

/** A claimed job, with plain ids, as the runner works on it. */
export interface ListingJobRecord {
  id: string;
  tenantId?: string;
  listingId: string;
  type: 'takedown' | 'materialize';
  disableCopies: boolean;
  reason?: string;
  cursors: Record<string, string>;
  steps: string[];
  attempts: number;
}

export type ModerationResult<T = undefined> =
  | { ok: true; value: T }
  | { ok: false; code: 'not_found' | 'not_pending' | 'invalid_state' | 'forbidden' };

/** Default retry delays of a failed job; `marketplace.takedown.retryDelaysMs` overrides them. */
export const LISTING_JOB_RETRY_DELAYS_MS: readonly number[] = [
  30_000, 120_000, 600_000, 1_800_000, 3_600_000,
];
/** After this many failed attempts a job stays `failed` until a moderator retries it. */
export const MAX_LISTING_JOB_ATTEMPTS: number = LISTING_JOB_RETRY_DELAYS_MS.length;

export interface ListingModerationMethods {
  listReviewQueue(params: {
    limit: number;
    after?: QueueCursor | null;
    /** How old an approval must be before it is offered as interrupted (`moderation.landingGraceMs`). */
    graceMs?: number;
  }): Promise<ReviewQueuePage>;
  getPendingVersion(versionId: Id): Promise<ModerationResult<PendingVersion>>;
  getVersionForReview(versionId: Id): Promise<VersionForReview | null>;
  /** Reads from the primary: a grant follows from it. */
  getAudienceRequest(versionId: Id): Promise<AudienceRequest | null>;
  /**
   * Keeps a choice made at `rev` standing after a failed grant recomputed the visibility `moves`
   * times. A revision that moved further was changed by someone else, and that decision wins.
   */
  keepListingAudience(listingId: Id, rev: number, moves: number): Promise<void>;
  listReportedListings(params: {
    limit: number;
    after?: { reports: number; id: string } | null;
  }): Promise<{ items: ReportedListing[]; next: { reports: number; id: string } | null }>;
  listListingReports(params: {
    listingId: Id;
    limit: number;
    after?: { at: string; id: string } | null;
  }): Promise<{ items: ListingReportRow[]; next: { at: string; id: string } | null }>;
  listListingReviews(listingId: Id, limit: number): Promise<ListingReviewRow[]>;
  rejectListingVersion(params: {
    versionId: Id;
    reviewerId: Id;
    notes: string;
    graceMs?: number;
    settleAttempts?: number;
  }): Promise<ModerationResult>;
  /** `actor` is recorded on an unlist; a relist by a non-moderator is refused after a moderator's unlist. */
  setListingListed(
    id: Id,
    listed: boolean,
    actor?: { userId: Id; moderator: boolean },
  ): Promise<ModerationResult>;
  /** Marks a listing's open reports resolved and resets its count. */
  dismissListingReports(id: Id, attempts?: number): Promise<ModerationResult>;
  /** Brings a taken-down listing back as `unlisted` and re-enables its copies and installs. */
  restoreListing(id: Id): Promise<ModerationResult>;
  setListingPromotion(
    id: Id,
    promotion: { promoted: true; rank: number; versionId?: Id } | { promoted: false },
  ): Promise<ModerationResult>;
  reportListing(params: {
    listingId: Id;
    reporterId: Id;
    recountAttempts?: number;
    reason: string;
    note?: string;
    versionId?: Id;
  }): Promise<ModerationResult<{ created: boolean }>>;
  hideListing(id: Id, reason?: string): Promise<boolean>;
  takedownListing(params: {
    listingId: Id;
    reason: string;
    disableCopies: boolean;
    writeAttempts?: number;
  }): Promise<ModerationResult<{ jobId: string }>>;
  getListingJobs(id: Id): Promise<ListingJobView[]>;
  listIncompleteJobs(params: {
    limit: number;
    after?: string | null;
  }): Promise<{ items: IncompleteJob[]; next: string | null }>;
  /** Queues the activation of an MCP listing's latest approved config; one job per listing. */
  enqueueListingMaterialize(id: Id, attempts?: number): Promise<void>;
  claimListingJob(owner: string, leaseMs: number): Promise<ListingJobRecord | null>;
  saveListingJobCursor(params: {
    jobId: Id;
    owner: string;
    step: string;
    cursor?: string;
    done?: boolean;
    leaseMs: number;
  }): Promise<boolean>;
  finishListingJob(params: {
    jobId: Id;
    owner: string;
    error?: string;
    /** Delay before each retry; their count is the number of attempts. */
    retryDelaysMs?: readonly number[];
    lockedRetryMinMs?: number;
    /** The attempt never ran (the listing was locked elsewhere): give it back. */
    refund?: boolean;
  }): Promise<void>;
  retryListingJob(id: Id): Promise<ModerationResult>;
}

/** Shortest wait before a job that found its listing locked is tried again. */
const LOCKED_RETRY_MIN_MS = 5_000;
/** Rounds of rerun-or-requeue a takedown tries while workers keep claiming and finishing its job. */
const TAKEDOWN_WRITE_ATTEMPTS = 5;

export function createListingModerationMethods(
  mongoose: typeof import('mongoose'),
): ListingModerationMethods {
  const Listing = () => mongoose.models.Listing as Model<IListingDocument>;
  const Version = () => mongoose.models.ListingVersion as Model<IListingVersionDocument>;
  const Report = () => mongoose.models.ListingReport as Model<IListingReportDocument>;
  const Job = () => mongoose.models.ListingJob as Model<IListingJobDocument>;
  const Install = () => mongoose.models.Install as Model<IInstall>;

  const locks = createResourceLockMethods(mongoose);

  /** A worker can only claim a queued job. Keep submission out from the last job check through restore. */
  function transition<T>(
    id: Types.ObjectId,
    work: (fence: () => Promise<void>) => Promise<ModerationResult<T>>,
  ): Promise<ModerationResult<T>> {
    return withStoredLease(locks, `listing-transition:${id}`, work, {
      busy: () => new Error('Listing transition in progress'),
      unavailable: () => {
        throw new Error('Listing transition lock unavailable');
      },
      releaseFailure: () => logger.warn('Could not release the listing transition lock'),
    });
  }

  /**
   * Pending versions, oldest first, on the `{tenantId, review.state, createdAt}` index. Listing
   * rows and the approved versions to diff against are read in two batched queries.
   */
  async function listReviewQueue(params: {
    limit: number;
    after?: QueueCursor | null;
    graceMs?: number;
  }): Promise<ReviewQueuePage> {
    const after = params.after;
    const afterId = after ? toId(after.id) : null;
    const past =
      after && afterId
        ? {
            $or: [
              { createdAt: { $gt: new Date(after.at) } },
              { createdAt: new Date(after.at), _id: { $gt: afterId } },
            ],
          }
        : {};
    const fields = {
      listingId: 1,
      version: 1,
      createdAt: 1,
      changelog: 1,
      card: 1,
      capabilities: 1,
      submittedBy: 1,
      audience: 1,
      'scan.warnings': 1,
    };
    /**
     * Approvals that stopped before moving their listing come first, so they can be finished,
     * then pending versions. The cursor says which of the two it continues.
     */
    const finishing = !after || after.stalled === true;
    const stalledRows = finishing
      ? await Version()
          .find(
            {
              'review.landing': true,
              'review.at': { $lt: new Date(Date.now() - (params.graceMs ?? LANDING_GRACE_MS)) },
              ...past,
            },
            fields,
          )
          .sort({ createdAt: 1, _id: 1 })
          .limit(params.limit + 1)
          .lean<IListingVersionDocument[]>()
      : [];
    const stalled = stalledRows.slice(0, params.limit);
    /** The page size covers both: pending versions fill what the stalled ones leave. */
    const room = params.limit - stalled.length;
    const pending = { 'review.state': 'pending' as const, ...(finishing ? {} : past) };
    const versions =
      room > 0
        ? await Version()
            .find(pending, fields)
            .sort({ createdAt: 1, _id: 1 })
            .limit(room + 1)
            .lean<IListingVersionDocument[]>()
        : [];
    const page = versions.slice(0, room);
    const rows = [...stalled, ...page];
    const listingIds = [...new Set(rows.map((row) => row.listingId.toString()))].map(
      (id) => new Types.ObjectId(id),
    );
    const listings = await Listing()
      .find(
        { _id: { $in: listingIds } },
        {
          kind: 1,
          slug: 1,
          state: 1,
          ownerId: 1,
          latestVersionId: 1,
          latestVersion: 1,
          'stats.reports': 1,
          visibility: 1,
          source: 1,
          promoted: 1,
        },
      )
      .lean<IListingDocument[]>();
    const byId = new Map(listings.map((row) => [row._id.toString(), row]));
    const approvedIds = listings
      .map((row) => row.latestVersionId)
      .filter((id): id is Types.ObjectId => id != null);
    const approved =
      approvedIds.length === 0
        ? []
        : await Version()
            .find({ _id: { $in: approvedIds } }, { capabilities: 1 })
            .lean<IListingVersionDocument[]>();
    const approvedById = new Map(approved.map((row) => [row._id.toString(), row.capabilities]));

    /** A stalled approval whose listing already reached it only lost its marker: clear it. */
    const landed = stalled
      .filter((row) => (byId.get(row.listingId.toString())?.latestVersion ?? 0) >= row.version)
      .map((row) => row._id);
    if (landed.length > 0) {
      /** An approval that stopped after moving its listing may not have stamped its publication. */
      await Listing().updateMany(
        {
          _id: { $in: [...new Set(stalled.map((row) => row.listingId.toString()))] },
          state: 'published',
          publishedAt: { $exists: false },
        },
        { $set: { publishedAt: new Date() } },
      );
      await Version().updateMany(
        { _id: { $in: landed }, 'review.landing': true },
        { $unset: { 'review.landing': 1 } },
      );
    }
    const cleared = new Set(landed.map((id) => id.toString()));
    const items: ReviewQueueItem[] = [];
    for (const row of rows) {
      const listing = byId.get(row.listingId.toString());
      /** Decisions refuse removed listings, so their versions are not offered. */
      if (!listing || listing.state === 'removed' || cleared.has(row._id.toString())) {
        continue;
      }
      items.push({
        versionId: row._id.toString(),
        version: row.version,
        createdAt: row.createdAt,
        changelog: row.changelog,
        card: (row as unknown as { card: TListingCard }).card,
        capabilities: row.capabilities ?? [],
        scanWarnings: row.scan?.warnings ?? [],
        submittedBy: row.submittedBy?.toString(),
        audience: requestedAudience(row, listing),
        listing: {
          id: listing._id.toString(),
          kind: listing.kind,
          slug: listing.slug,
          state: listing.state,
          ownerId: listing.ownerId.toString(),
          reports: listing.stats?.reports ?? 0,
          visibility: listing.visibility,
          promoted: listing.promoted === true,
        },
        approvedCapabilities: listing.latestVersionId
          ? (approvedById.get(listing.latestVersionId.toString()) ?? [])
          : [],
      });
    }
    const last = page[page.length - 1];
    /** A first page filled by stalled approvals continues from the start of the pending ones. */
    const cursor = (row?: IListingVersionDocument): QueueCursor | null =>
      row?.createdAt ? { at: row.createdAt.toISOString(), id: row._id.toString() } : null;
    let next: QueueCursor | null = null;
    if (stalledRows.length > params.limit) {
      const mark = cursor(stalled[stalled.length - 1]);
      next = mark && { ...mark, stalled: true };
    } else if (versions.length > room) {
      next = cursor(last);
    } else if (room === 0 && (await Version().exists(pending))) {
      /** Stalled approvals filled the page exactly: pending versions follow from the start. */
      next = { at: new Date(0).toISOString(), id: '0'.repeat(24) };
    }
    return { items, next };
  }

  /** Any version of a listing, in full, for a moderator deciding on it; null when unknown. */
  async function getVersionForReview(versionId: Id): Promise<VersionForReview | null> {
    const id = toId(versionId);
    if (!id) {
      return null;
    }
    const version = await Version().findById(id).lean<IListingVersionDocument>();
    if (!version) {
      return null;
    }
    const listing = await Listing()
      .findById(version.listingId, {
        kind: 1,
        slug: 1,
        state: 1,
        ownerId: 1,
        latestVersionId: 1,
        visibility: 1,
        source: 1,
      })
      .lean<IListingDocument>();
    if (!listing) {
      return null;
    }
    return {
      versionId: id.toString(),
      version: version.version,
      state: version.review?.state ?? 'pending',
      createdAt: version.createdAt,
      changelog: version.changelog,
      card: (version as unknown as { card: TListingCard }).card,
      payload: (version.payload ?? {}) as Record<string, unknown>,
      files: (version.files ?? []).map((file) => ({
        path: file.path,
        size: file.size,
        sha256: file.sha256,
      })),
      capabilities: version.capabilities ?? [],
      audience: requestedAudience(version, listing),
      scanWarnings: version.scan?.warnings ?? [],
      listing: {
        id: listing._id.toString(),
        kind: listing.kind,
        slug: listing.slug,
        state: listing.state,
        ownerId: listing.ownerId.toString(),
      },
    };
  }

  /** The latest audience chosen on a listing, whichever version it came with. */
  const latestChoice = (listingId: Id) =>
    Version()
      .findOne(
        { listingId, audience: { $exists: true } },
        { audience: 1, audienceRev: 1, submittedBy: 1 },
      )
      .sort({ audienceSeq: -1 })
      .read('primary')
      .lean<Choice & Pick<IListingVersionDocument, 'submittedBy'>>();

  async function getAudienceRequest(versionId: Id): Promise<AudienceRequest | null> {
    const id = toId(versionId);
    const version = id
      ? await Version()
          .findById(id, { listingId: 1, audience: 1, submittedBy: 1, 'review.state': 1 })
          .read('primary')
          .lean<IListingVersionDocument>()
      : null;
    if (!version) {
      return null;
    }
    const [listing, latest] = await Promise.all([
      Listing()
        .findById(version.listingId, {
          kind: 1,
          state: 1,
          source: 1,
          tenantId: 1,
          visibilityRev: 1,
        })
        .read('primary')
        .lean<IListingDocument>(),
      latestChoice(version.listingId),
    ]);
    if (!listing) {
      return null;
    }
    return {
      submittedBy: version.submittedBy?.toString(),
      chosenBy: latest?.submittedBy?.toString(),
      asks: version.review?.state === 'approved' && stillAsks(version, latest, listing),
      live: listing.state === 'published' && listing.source != null,
      rev: listing.visibilityRev ?? 0,
      listing: { id: listing._id.toString(), kind: listing.kind, tenantId: listing.tenantId },
    };
  }

  async function keepListingAudience(listingId: Id, rev: number, moves: number): Promise<void> {
    const listing = await Listing()
      .findById(listingId, { visibilityRev: 1 })
      .read('primary')
      .lean<IListingDocument>();
    if (listing?.visibilityRev === rev + moves) {
      await Version().updateMany(
        { listingId, audienceRev: rev },
        { $set: { audienceRev: rev + moves } },
      );
    }
  }

  /**
   * Live listings with at least one report, most reported first, on the
   * `{tenantId, stats.reports, _id}` index; a takedown leaves this list.
   */
  async function listReportedListings(params: {
    limit: number;
    after?: { reports: number; id: string } | null;
  }): Promise<{ items: ReportedListing[]; next: { reports: number; id: string } | null }> {
    const filter: Record<string, unknown> = {
      'stats.reports': { $gt: 0 },
      state: { $in: ['published', 'unlisted'] },
    };
    const afterId = params.after ? toId(params.after.id) : null;
    if (params.after && afterId) {
      filter.$or = [
        { 'stats.reports': { $lt: params.after.reports } },
        { 'stats.reports': params.after.reports, _id: { $gt: afterId } },
      ];
    }
    const rows = await Listing()
      .find(filter, {
        kind: 1,
        slug: 1,
        state: 1,
        ownerId: 1,
        card: 1,
        'stats.reports': 1,
        visibility: 1,
        promoted: 1,
      })
      .sort({ 'stats.reports': -1, _id: 1 })
      .limit(params.limit + 1)
      .lean<IListingDocument[]>();
    const page = rows.slice(0, params.limit);
    const items = page.map((row) => ({
      id: row._id.toString(),
      kind: row.kind,
      slug: row.slug,
      state: row.state,
      ownerId: row.ownerId.toString(),
      card: row.card as TListingCard,
      reports: row.stats?.reports ?? 0,
      visibility: row.visibility,
      promoted: row.promoted === true,
    }));
    const last = items[items.length - 1];
    const next = rows.length > params.limit && last ? { reports: last.reports, id: last.id } : null;
    return { items, next };
  }

  /** A listing's open reports, newest first, with what the reporter wrote; `next` pages on. */
  async function listListingReports(params: {
    listingId: Id;
    limit: number;
    after?: { at: string; id: string } | null;
  }): Promise<{ items: ListingReportRow[]; next: { at: string; id: string } | null }> {
    const id = toId(params.listingId);
    if (!id) {
      return { items: [], next: null };
    }
    const afterId = params.after ? toId(params.after.id) : null;
    const filter: Record<string, unknown> = { listingId: id, state: 'open' };
    if (params.after && afterId) {
      const at = new Date(params.after.at);
      filter.$or = [{ updatedAt: { $lt: at } }, { updatedAt: at, _id: { $lt: afterId } }];
    }
    const rows = await Report()
      .find(filter, { reason: 1, note: 1, versionId: 1, createdAt: 1, updatedAt: 1 })
      .sort({ updatedAt: -1, _id: -1 })
      .limit(params.limit + 1)
      .lean<IListingReportDocument[]>();
    const page = rows.slice(0, params.limit);
    const last = page[page.length - 1];
    const stamp = last?.updatedAt ?? last?.createdAt;
    return {
      items: page.map((row) => ({
        id: row._id.toString(),
        reason: row.reason,
        note: row.note || undefined,
        versionId: row.versionId?.toString(),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      })),
      next:
        rows.length > params.limit && last && stamp
          ? { at: stamp.toISOString(), id: last._id.toString() }
          : null,
    };
  }

  /** A listing's versions newest first, with each review's state and the reviewer's notes. */
  async function listListingReviews(listingId: Id, limit: number): Promise<ListingReviewRow[]> {
    const id = toId(listingId);
    if (!id) {
      return [];
    }
    const [listing, latest, rows] = await Promise.all([
      Listing().findById(id, { visibility: 1, visibilityRev: 1 }).lean<IListingDocument>(),
      latestChoice(id),
      Version()
        .find({ listingId: id }, { version: 1, review: 1, audience: 1, createdAt: 1 })
        .sort({ version: -1 })
        .limit(limit)
        .lean<IListingVersionDocument[]>(),
    ]);
    return rows.map((row) => ({
      versionId: row._id.toString(),
      version: row.version,
      state: row.review?.state ?? 'pending',
      notes: row.review?.notes || undefined,
      ...(row.review?.state === 'approved' &&
        listing != null &&
        listing.visibility !== 'tenant' &&
        stillAsks(row, latest, listing) && { unshared: true }),
      reviewedAt: row.review?.at,
      createdAt: row.createdAt,
    }));
  }

  /** A version awaiting review, or why it cannot be acted on. */
  async function getPendingVersion(versionId: Id): Promise<ModerationResult<PendingVersion>> {
    const id = toId(versionId);
    if (!id) {
      return { ok: false, code: 'not_found' };
    }
    const version = await Version()
      .findById(id, { listingId: 1, review: 1, version: 1, submittedBy: 1, audience: 1 })
      /** Decisions follow from it: a lagging secondary could show a state already changed. */
      .read('primary')
      .lean<IListingVersionDocument>();
    if (!version) {
      return { ok: false, code: 'not_found' };
    }
    const listing = await Listing()
      .findById(version.listingId, { ownerId: 1, kind: 1, card: 1, state: 1, latestVersion: 1 })
      .read('primary')
      .lean<IListingDocument>();
    if (!listing) {
      return { ok: false, code: 'not_found' };
    }
    /** Approved but never reached by its listing: an interrupted approval the moderator can finish. */
    const unfinished =
      version.review?.state === 'approved' && (listing.latestVersion ?? 0) < version.version;
    if (version.review?.state !== 'pending' && !unfinished) {
      return { ok: false, code: 'not_pending' };
    }
    if (listing.state === 'removed') {
      return { ok: false, code: 'invalid_state' };
    }
    return {
      ok: true,
      value: {
        versionId: id.toString(),
        listingId: listing._id.toString(),
        ownerId: listing.ownerId.toString(),
        submittedBy: version.submittedBy?.toString(),
        name: listing.card?.name ?? '',
        kind: listing.kind,
        audience: version.audience,
      },
    };
  }

  /**
   * Rejects a pending version with the reviewer's notes. The version is kept for the record; a
   * listing that was never published shows as `rejected`, a published one keeps its approved
   * version and stays listed.
   */
  async function rejectListingVersion(params: {
    versionId: Id;
    reviewerId: Id;
    notes: string;
    graceMs?: number;
    /** Write-and-check rounds that settle the listing against concurrent decisions. */
    settleAttempts?: number;
  }): Promise<ModerationResult> {
    const id = toId(params.versionId);
    if (!id) {
      return { ok: false, code: 'not_found' };
    }
    /** A pending version, or an approval the queue offers again because it stopped before its listing moved. */
    const open = (): Record<string, unknown> => ({
      _id: id,
      $or: [
        { 'review.state': 'pending' },
        {
          'review.state': 'approved',
          'review.landing': true,
          'review.at': { $lt: new Date(Date.now() - (params.graceMs ?? LANDING_GRACE_MS)) },
        },
      ],
    });
    const pending = await Version()
      .findOne(open(), { listingId: 1, version: 1, review: 1 })
      /** The state read here picks the write below: a lagging secondary could show a stale one. */
      .read('primary')
      .lean<IListingVersionDocument>();
    if (!pending) {
      return { ok: false, code: 'not_pending' };
    }
    if (pending.review?.state === 'approved') {
      /**
       * An interrupted approval is fenced on the listing in one write, only while the listing has
       * not reached the version: an approval worker that resumes can no longer land it, and one
       * that already did makes this rejection fail. Once published, only a takedown removes it.
       */
      const fenced = await Listing().updateOne(
        {
          _id: pending.listingId,
          $or: [{ latestVersion: { $exists: false } }, { latestVersion: { $lt: pending.version } }],
        },
        /** A set: several interrupted approvals of one listing can each be fenced. */
        { $addToSet: { landingFence: id } },
      );
      if (fenced.matchedCount === 0) {
        return { ok: false, code: 'not_pending' };
      }
    }
    /**
     * The listing moves first: if the request dies before the version write, the version is
     * still pending and a retried rejection finishes it. Another version still waiting keeps a
     * never-published listing in review.
     */
    /** Reconciliation reads come from the primary: a lagging secondary would miss a fresh version. */
    const waiting = await Version()
      .exists({
        listingId: pending.listingId,
        _id: { $ne: id },
        'review.state': 'pending',
      })
      .read('primary');
    if (!waiting) {
      await Listing().updateOne(
        { _id: pending.listingId, state: { $in: ['draft', 'pending'] } },
        { $set: { state: 'rejected' } },
      );
    }
    /**
     * The version is taken only in the state read above: a pending one must still be pending (an
     * approval that claimed it since wins), a stalled approval only once the fence above is set.
     */
    const seen =
      pending.review?.state === 'approved' ? open() : { _id: id, 'review.state': 'pending' };
    /**
     * Reconciled after the write: two rejections of the last two pending versions each saw the
     * other still pending before, and a resubmission can land between the first check and the
     * listing write. A version stored before the rejected write is seen by the check after it.
     * A lost write reconciles too: the listing may already be rejected above.
     */
    const waits = async () =>
      (await Version()
        .exists({ listingId: pending.listingId, 'review.state': 'pending' })
        .read('primary')) != null;
    /**
     * Moves the listing to what its versions say, then checks again: a concurrent decision may
     * have written in between, so each write is followed by a check that corrects it. The last
     * writer's check runs after every earlier write and settles the state. `reject` is false
     * when this call did not reject a version itself, so it never rejects a listing on its own.
     */
    const settle = async (reject: boolean) => {
      for (
        let attempt = 0;
        attempt < Math.max(1, params.settleAttempts ?? SETTLE_ATTEMPTS);
        attempt++
      ) {
        const waiting = await waits();
        if (waiting) {
          await Listing().updateOne(
            { _id: pending.listingId, state: 'rejected' },
            { $set: { state: 'pending' } },
          );
        } else if (reject) {
          await Listing().updateOne(
            { _id: pending.listingId, state: { $in: ['draft', 'pending'] } },
            { $set: { state: 'rejected' } },
          );
        }
        if ((await waits()) === waiting) {
          return;
        }
      }
      /** Out of rounds while decisions kept landing: the next decision on the listing settles it. */
      logger.warn('[rejectListingVersion] listing state did not settle', {
        listingId: String(pending.listingId),
      });
    };
    const version = await Version().findOneAndUpdate(
      seen,
      {
        $set: {
          'review.state': 'rejected',
          'review.at': new Date(),
          'review.reviewerId': new Types.ObjectId(params.reviewerId.toString()),
          'review.notes': params.notes,
        },
        $unset: { 'review.landing': 1 },
      },
      { returnDocument: 'after', projection: { listingId: 1 } },
    );
    if (!version) {
      await settle(false);
      return { ok: false, code: 'not_pending' };
    }
    await settle(true);
    return { ok: true, value: undefined };
  }

  /**
   * Moves a listing between `published` and `unlisted`. Unlisted listings leave browse and search;
   * copies already installed keep working. An unlist records who did it; once a moderator unlisted
   * a listing, only a moderator can relist it.
   */
  async function setListingListed(
    id: Id,
    listed: boolean,
    actor?: { userId: Id; moderator: boolean },
  ): Promise<ModerationResult> {
    const listingId = toId(id);
    if (!listingId) {
      return { ok: false, code: 'not_found' };
    }
    const from = listed ? 'unlisted' : 'published';
    const to = listed ? 'published' : 'unlisted';
    const by = actor ? toId(actor.userId) : null;
    /** Relisting publishes, so it needs an approved version; erased listings and unlisted drafts stay off browse. */
    const result = await Listing().updateOne(
      {
        _id: listingId,
        state: from,
        ...(listed && { latestVersionId: { $exists: true }, erased: { $ne: true } }),
        ...(listed && actor?.moderator === false && { unlistedByModerator: { $ne: true } }),
      },
      listed
        ? { $set: { state: to }, $unset: { unlistedBy: '', unlistedByModerator: '' } }
        : {
            $set: {
              state: to,
              ...(by ? { unlistedBy: by, unlistedByModerator: actor?.moderator === true } : {}),
            },
          },
    );
    if (result.matchedCount > 0) {
      return { ok: true, value: undefined };
    }
    const current = await Listing()
      .findById(listingId, { state: 1, unlistedByModerator: 1, erased: 1 })
      .lean<IListingDocument>();
    if (!current) {
      return { ok: false, code: 'not_found' };
    }
    const locked =
      listed &&
      current.state === 'unlisted' &&
      current.erased !== true &&
      current.unlistedByModerator === true;
    return {
      ok: false,
      code: locked && actor?.moderator === false ? 'forbidden' : 'invalid_state',
    };
  }

  /**
   * Resolves open reports last updated before the request started and reconciles the count, so a
   * report arriving mid-dismissal stays open and visible in the queue.
   */
  async function dismissListingReports(id: Id, attempts?: number): Promise<ModerationResult> {
    const started = new Date();
    const listingId = toId(id);
    if (!listingId || !(await Listing().exists({ _id: listingId }))) {
      return { ok: false, code: 'not_found' };
    }
    await Report().updateMany(
      { listingId, state: 'open', updatedAt: { $lte: started } },
      { $set: { state: 'resolved' } },
    );
    await syncReportCount(mongoose, listingId, attempts);
    return { ok: true, value: undefined };
  }

  /**
   * Undoes a takedown: claims the finished takedown jobs first, then re-enables disabled copies
   * and installs and returns the listing as `unlisted`. Refuses erased listings, MCP listings, and
   * any listing whose takedown job is still active or changed since it was read.
   */
  async function restoreListing(id: Id): Promise<ModerationResult> {
    const listingId = toId(id);
    if (!listingId) {
      return { ok: false, code: 'not_found' };
    }
    const listing = await Listing()
      .findById(listingId, { state: 1, kind: 1, erased: 1 })
      .read('primary')
      .lean<IListingDocument>();
    if (!listing) {
      return { ok: false, code: 'not_found' };
    }
    if (listing.state !== 'removed' || listing.kind === 'mcpServer' || listing.erased === true) {
      return { ok: false, code: 'invalid_state' };
    }
    const jobs = await Job()
      .find({ listingId, type: 'takedown' }, { _id: 1, state: 1, updatedAt: 1 })
      .read('primary')
      .lean<Array<{ _id: Types.ObjectId; state: string; updatedAt?: Date }>>();
    if (jobs.some((job) => job.state !== 'done')) {
      return { ok: false, code: 'invalid_state' };
    }
    /**
     * Claim the exact finished jobs before touching copies or installs: matching `updatedAt`
     * ensures a requeued takedown that finished again under the same job id is never mistaken for
     * the old one. A crash after this claim leaves a removed listing with no jobs, which a retried
     * restore finishes.
     */
    if (jobs.length > 0) {
      const cleared = await Job().deleteMany({
        listingId,
        type: 'takedown',
        $or: jobs.map((job) => ({
          _id: job._id,
          state: 'done',
          ...(job.updatedAt !== undefined
            ? { updatedAt: job.updatedAt }
            : { updatedAt: { $exists: false } }),
        })),
      });
      if (cleared.deletedCount < jobs.length) {
        return { ok: false, code: 'invalid_state' };
      }
    }
    return transition<undefined>(listingId, async (fence) => {
      if (await Job().exists({ listingId, type: 'takedown' }).read('primary')) {
        return { ok: false, code: 'invalid_state' };
      }
      if (
        !(await Listing()
          .exists({ _id: listingId, state: 'removed', erased: { $ne: true } })
          .read('primary'))
      ) {
        return { ok: false, code: 'invalid_state' };
      }
      for (const name of ['PromptGroup', 'Skill', 'Agent']) {
        await fence();
        await (mongoose.models[name] as Model<CopyDocument> | undefined)?.updateMany(
          { 'marketplace.listingId': listingId, 'marketplace.disabled': true },
          { $unset: { 'marketplace.disabled': '' } },
          { timestamps: false },
        );
      }
      await fence();
      await Install().updateMany({ listingId, state: 'disabled' }, { $set: { state: 'active' } });
      await fence();
      const result = await Listing().updateOne(
        { _id: listingId, state: 'removed', erased: { $ne: true } },
        {
          $set: { state: 'unlisted', unlistedByModerator: true },
          $unset: { removedAt: '', removedReason: '', unlistedBy: '' },
        },
      );
      return result.matchedCount > 0
        ? { ok: true, value: undefined }
        : { ok: false, code: 'invalid_state' };
    });
  }

  /** Promotes a published tenant-visible listing (the only kind the rail shows) to the rail at `rank` (lower first), or takes it off. */
  async function setListingPromotion(
    id: Id,
    promotion: { promoted: true; rank: number; versionId?: Id } | { promoted: false },
  ): Promise<ModerationResult> {
    const listingId = toId(id);
    if (!listingId) {
      return { ok: false, code: 'not_found' };
    }
    let versionId: Types.ObjectId | undefined;
    if (promotion.promoted && promotion.versionId !== undefined) {
      const parsed = toId(promotion.versionId);
      if (!parsed) {
        const exists = await Listing().exists({ _id: listingId });
        return { ok: false, code: exists ? 'invalid_state' : 'not_found' };
      }
      versionId = parsed;
    }
    const result = promotion.promoted
      ? await Listing().updateOne(
          {
            _id: listingId,
            state: 'published',
            visibility: 'tenant',
            ...(versionId ? { latestVersionId: versionId } : {}),
          },
          { $set: { promoted: true, promotedRank: promotion.rank } },
        )
      : await Listing().updateOne(
          { _id: listingId },
          { $set: { promoted: false }, $unset: { promotedRank: '' } },
        );
    if (result.matchedCount > 0) {
      return { ok: true, value: undefined };
    }
    const exists = await Listing().exists({ _id: listingId });
    return { ok: false, code: exists ? 'invalid_state' : 'not_found' };
  }

  /**
   * Records one user's report. A repeat report updates the reason and note without counting
   * again, so the listing's report count is the number of distinct reporters.
   */
  async function reportListing(params: {
    listingId: Id;
    reporterId: Id;
    recountAttempts?: number;
    reason: string;
    note?: string;
    versionId?: Id;
  }): Promise<ModerationResult<{ created: boolean }>> {
    const listingId = toId(params.listingId);
    const reporterId = toId(params.reporterId);
    if (!listingId || !reporterId) {
      return { ok: false, code: 'not_found' };
    }
    const listing = await Listing()
      .findOne(
        { _id: listingId, state: { $in: ['published', 'unlisted'] } },
        { latestVersionId: 1 },
      )
      .lean<IListingDocument>();
    if (!listing) {
      return { ok: false, code: 'not_found' };
    }
    let versionId = listing.latestVersionId;
    if (params.versionId !== undefined) {
      const requested = toId(params.versionId);
      if (!requested) {
        return { ok: false, code: 'invalid_state' };
      }
      const valid = await Version()
        .exists({ _id: requested, listingId, 'review.state': 'approved' })
        .read('primary');
      if (!valid) {
        return { ok: false, code: 'invalid_state' };
      }
      versionId = requested;
    }
    const result = await Report().updateOne(
      { listingId, reporterId },
      {
        /** Binds the report to the viewed version when provided, or the listing's current head. */
        $set: {
          reason: params.reason,
          note: params.note ?? '',
          state: 'open',
          ...(versionId ? { versionId } : {}),
        },
        $setOnInsert: { listingId, reporterId },
      },
      { upsert: true },
    );
    const created = result.upsertedCount > 0;
    await syncReportCount(mongoose, listingId, params.recountAttempts);
    return { ok: true, value: { created } };
  }

  /**
   * Takes a listing down: browse stops showing it at once, its promotion ends, and a takedown job
   * is queued (or re-queued) for the work that touches other resources. Pending versions are
   * rejected so nothing of it can be approved afterwards. Idempotent on a removed listing.
   */
  /**
   * Removes a listing from browse at once: state `removed`, promotion ended, pending versions
   * rejected. Idempotent; the takedown request and the job runner both call it.
   */
  async function hideListing(id: Id, reason?: string): Promise<boolean> {
    const listingId = toId(id);
    if (!listingId) {
      return false;
    }
    const now = new Date();
    /** First hide only: a later call keeps the original time and reason. */
    await Listing().updateOne(
      { _id: listingId, state: { $ne: 'removed' } },
      {
        $set: { state: 'removed', removedAt: now, removedReason: reason ?? '', promoted: false },
        $unset: { promotedRank: '' },
      },
    );
    const listing = await Listing().exists({ _id: listingId });
    if (!listing) {
      return false;
    }
    await Version().updateMany(
      { listingId, 'review.state': 'pending' },
      { $set: { 'review.state': 'rejected', 'review.at': now, 'review.notes': reason ?? '' } },
    );
    return true;
  }

  async function takedownListing(params: {
    listingId: Id;
    reason: string;
    disableCopies: boolean;
    writeAttempts?: number;
  }): Promise<ModerationResult<{ jobId: string }>> {
    const listingId = toId(params.listingId);
    if (!listingId) {
      return { ok: false, code: 'not_found' };
    }
    return transition<{ jobId: string }>(listingId, async (fence) => {
      const now = new Date();
      if (!(await Listing().exists({ _id: listingId }))) {
        return { ok: false, code: 'not_found' };
      }
      /**
       * The job is written first: if the process stops before the listing is hidden, a retried
       * takedown finds the job already queued, and the runner hides the listing itself before its
       * first step, so no step ever runs while the listing is still live. Every write is idempotent.
       */
      /**
       * A job a worker is running keeps its claim: the takedown is noted as a rerun, which the
       * worker picks up when it finishes, instead of racing it with a reset copy.
       */
      const markRerun = () =>
        Job().findOneAndUpdate(
          { listingId, type: 'takedown', state: 'running' },
          {
            $max: { disableCopies: params.disableCopies },
            $set: { reason: params.reason, rerun: true },
          },
          { returnDocument: 'after', projection: { _id: 1 } },
        );
      const requeue = () =>
        Job().findOneAndUpdate(
          /** Never a running job: its worker keeps the claim and reruns when it finishes. */
          { listingId, type: 'takedown', state: { $ne: 'running' } },
          {
            /**
             * `$max` keeps "disable copies" once any takedown asked for it, in the same atomic write:
             * a later takedown without it never downgrades a security takedown.
             */
            $max: { disableCopies: params.disableCopies },
            $set: {
              state: 'pending',
              reason: params.reason,
              cursors: {},
              steps: [],
              attempts: 0,
              nextAttemptAt: now,
            },
            $unset: { leaseUntil: '', leaseOwner: '', lastError: '' },
            $setOnInsert: { listingId, type: 'takedown' },
          },
          { upsert: true, returnDocument: 'after', projection: { _id: 1 } },
        );
      /**
       * A worker can claim the job between the two writes (the upsert then hits the unique index)
       * and finish it before the rerun mark lands; each round tries both again.
       */
      let job: { _id: Types.ObjectId } | null = null;
      for (
        let attempt = 0;
        !job && attempt < (params.writeAttempts ?? TAKEDOWN_WRITE_ATTEMPTS);
        attempt++
      ) {
        await fence();
        job = await markRerun();
        if (job) {
          break;
        }
        try {
          job = await requeue();
        } catch (error) {
          if ((error as { code?: number })?.code !== 11000) {
            throw error;
          }
        }
      }
      await fence();
      if (!job || !(await hideListing(listingId, params.reason))) {
        return { ok: false, code: 'not_found' };
      }
      return { ok: true, value: { jobId: job._id.toString() } };
    });
  }

  /** A listing's jobs, for the moderator's view of a takedown in progress. */
  async function getListingJobs(id: Id): Promise<ListingJobView[]> {
    const listingId = toId(id);
    if (!listingId) {
      return [];
    }
    const rows = await Job()
      .find({ listingId, type: 'takedown' }, { leaseOwner: 0 })
      .sort({ createdAt: -1 })
      .lean<IListingJobDocument[]>();
    return rows.map((row) => ({
      type: 'takedown',
      state: row.state,
      disableCopies: row.disableCopies === true,
      steps: row.steps ?? [],
      attempts: row.attempts ?? 0,
      ...(row.lastError ? { lastError: row.lastError } : {}),
      ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
    }));
  }

  /**
   * Jobs not yet done (queued or waiting to retry, running, failed), most recent first, on the
   * `{tenantId, state, _id}` index, so a moderator can find a takedown that has not finished
   * without knowing its listing, including one between retry attempts.
   */
  async function listIncompleteJobs(params: {
    limit: number;
    after?: string | null;
  }): Promise<{ items: IncompleteJob[]; next: string | null }> {
    const afterId = params.after ? toId(params.after) : null;
    const rows = await Job()
      .find(
        {
          state: { $in: ['pending', 'running', 'failed'] },
          type: 'takedown',
          ...(afterId ? { _id: { $lt: afterId } } : {}),
        },
        { leaseOwner: 0 },
      )
      .sort({ _id: -1 })
      .limit(params.limit + 1)
      .lean<IListingJobDocument[]>();
    const page = rows.slice(0, params.limit);
    const listings = await Listing()
      .find({ _id: { $in: page.map((row) => row.listingId) } }, { kind: 1, slug: 1, card: 1 })
      .lean<IListingDocument[]>();
    const byId = new Map(listings.map((row) => [row._id.toString(), row]));
    const items = page.map((row) => {
      const listing = byId.get(row.listingId.toString());
      return {
        id: row._id.toString(),
        type: 'takedown' as const,
        state: row.state,
        disableCopies: row.disableCopies === true,
        steps: row.steps ?? [],
        attempts: row.attempts ?? 0,
        ...(row.lastError ? { lastError: row.lastError } : {}),
        ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
        listing: listing
          ? {
              id: listing._id.toString(),
              kind: listing.kind,
              slug: listing.slug,
              card: listing.card as TListingCard,
            }
          : null,
      };
    });
    const last = page[page.length - 1];
    return { items, next: rows.length > params.limit && last ? last._id.toString() : null };
  }

  /**
   * A job already running is marked to run again when it finishes, so an approval landing during
   * its attempt is still applied; otherwise the job is (re)queued with fresh attempts.
   */
  async function enqueueListingMaterialize(
    id: Id,
    attempts = TAKEDOWN_WRITE_ATTEMPTS,
  ): Promise<void> {
    const listingId = toId(id);
    if (!listingId) {
      return;
    }
    for (let attempt = 0; attempt < attempts; attempt++) {
      const running = await Job().updateOne(
        { listingId, type: 'materialize', state: 'running' },
        { $set: { rerun: true } },
      );
      if (running.matchedCount > 0) {
        return;
      }
      try {
        await Job().updateOne(
          { listingId, type: 'materialize', state: { $ne: 'running' } },
          {
            $set: { state: 'pending', attempts: 0, nextAttemptAt: new Date() },
            $unset: { leaseUntil: '', leaseOwner: '', lastError: '', rerun: '' },
            $setOnInsert: { listingId, type: 'materialize' },
          },
          { upsert: true },
        );
        return;
      } catch (error) {
        /** A worker claimed the job between the two writes: mark that run instead. */
        if ((error as { code?: number })?.code !== 11000) {
          throw error;
        }
      }
    }
    throw new Error('Could not queue listing activation');
  }

  /**
   * Claims one due job for `leaseMs`. Run as system work: the sweep covers every tenant, and the
   * caller processes the job inside its own tenant. A running job whose lease lapsed (its worker
   * died) is claimable again.
   */
  async function claimListingJob(owner: string, leaseMs: number): Promise<ListingJobRecord | null> {
    const now = new Date();
    const job = await Job()
      .findOneAndUpdate(
        {
          $or: [
            { state: 'pending', nextAttemptAt: { $lte: now } },
            { state: 'running', leaseUntil: { $lte: now } },
          ],
        },
        {
          $set: {
            state: 'running',
            leaseOwner: owner,
            leaseUntil: new Date(now.getTime() + leaseMs),
          },
          $inc: { attempts: 1 },
        },
        { returnDocument: 'after', sort: { nextAttemptAt: 1 } },
      )
      .lean<IListingJobDocument>();
    return job
      ? {
          id: job._id.toString(),
          tenantId: job.tenantId,
          listingId: job.listingId.toString(),
          type: job.type,
          disableCopies: job.disableCopies === true,
          reason: job.reason,
          cursors: job.cursors ?? {},
          steps: job.steps ?? [],
          attempts: job.attempts,
        }
      : null;
  }

  /** Saves a step's progress while the lease is held; false when the lease was lost. */
  async function saveListingJobCursor(params: {
    jobId: Id;
    owner: string;
    step: string;
    cursor?: string;
    done?: boolean;
    leaseMs: number;
  }): Promise<boolean> {
    const set: Record<string, unknown> = {
      leaseUntil: new Date(Date.now() + params.leaseMs),
      ...(params.cursor !== undefined ? { [`cursors.${params.step}`]: params.cursor } : {}),
    };
    const result = await Job().updateOne(
      { _id: params.jobId, state: 'running', leaseOwner: params.owner },
      { $set: set, ...(params.done ? { $addToSet: { steps: params.step } } : {}) },
    );
    return result.matchedCount > 0;
  }

  /**
   * Ends a claim: `done`, or back to `pending` with backoff after a failure, or `failed` once the
   * attempts are spent. Only the lease owner can end it.
   */
  async function finishListingJob(params: {
    jobId: Id;
    owner: string;
    error?: string;
    retryDelaysMs?: readonly number[];
    lockedRetryMinMs?: number;
    refund?: boolean;
  }): Promise<void> {
    const job = await Job()
      .findOne({ _id: params.jobId, leaseOwner: params.owner }, { attempts: 1 })
      /** The lease was just written: a lagging secondary would miss it. */
      .read('primary')
      .lean<IListingJobDocument>();
    if (!job) {
      return;
    }
    /** A takedown that landed during this attempt starts a fresh run, whatever the attempt did. */
    const restart = () =>
      Job().updateOne(
        { _id: params.jobId, leaseOwner: params.owner, rerun: true },
        {
          $set: {
            state: 'pending',
            steps: [],
            cursors: {},
            attempts: 0,
            nextAttemptAt: new Date(),
          },
          $unset: { leaseUntil: '', leaseOwner: '', lastError: '', rerun: '' },
        },
      );
    if (!params.error) {
      /** Done only while no rerun was asked for: a takedown landing mid-write is not lost. */
      const finished = await Job().updateOne(
        { _id: params.jobId, leaseOwner: params.owner, rerun: { $ne: true } },
        { $set: { state: 'done' }, $unset: { leaseUntil: '', leaseOwner: '', lastError: '' } },
      );
      if (finished.matchedCount === 0) {
        await restart();
      }
      return;
    }
    const delays = params.retryDelaysMs?.length
      ? params.retryDelaysMs
      : LISTING_JOB_RETRY_DELAYS_MS;
    if (params.refund) {
      await Job().updateOne(
        { _id: params.jobId, leaseOwner: params.owner },
        {
          /** Never due at once: a zero first delay would let the sweep reclaim it in a tight loop. */
          $set: {
            state: 'pending',
            nextAttemptAt: new Date(
              Date.now() + Math.max(delays[0] ?? 0, params.lockedRetryMinMs ?? LOCKED_RETRY_MIN_MS),
            ),
          },
          $inc: { attempts: -1 },
          $unset: { leaseUntil: '', leaseOwner: '' },
        },
      );
      return;
    }
    if ((await restart()).matchedCount > 0) {
      return;
    }
    const spent = job.attempts >= delays.length;
    const delay = delays[Math.min(job.attempts, delays.length) - 1] ?? 0;
    const failed = await Job().updateOne(
      { _id: params.jobId, leaseOwner: params.owner, rerun: { $ne: true } },
      {
        $set: {
          state: spent ? 'failed' : 'pending',
          lastError: params.error,
          nextAttemptAt: new Date(Date.now() + delay),
        },
        $unset: { leaseUntil: '', leaseOwner: '' },
      },
    );
    /** A takedown that landed between the two writes is still honored. */
    if (failed.matchedCount === 0) {
      await restart();
    }
  }

  /** A moderator's retry of a failed job: a fresh set of attempts, cursors kept. */
  async function retryListingJob(id: Id): Promise<ModerationResult> {
    const listingId = toId(id);
    if (!listingId) {
      return { ok: false, code: 'not_found' };
    }
    const result = await Job().updateOne(
      { listingId, state: 'failed' },
      { $set: { state: 'pending', attempts: 0, nextAttemptAt: new Date() } },
    );
    return result.matchedCount > 0
      ? { ok: true, value: undefined }
      : { ok: false, code: 'invalid_state' };
  }

  return {
    listReviewQueue,
    getPendingVersion,
    getVersionForReview,
    getAudienceRequest,
    keepListingAudience,
    listReportedListings,
    listListingReports,
    listListingReviews,
    rejectListingVersion,
    setListingListed,
    dismissListingReports,
    restoreListing,
    setListingPromotion,
    reportListing,
    hideListing,
    takedownListing,
    enqueueListingMaterialize,
    getListingJobs,
    listIncompleteJobs,
    claimListingJob,
    saveListingJobCursor,
    finishListingJob,
    retryListingJob,
  };
}
