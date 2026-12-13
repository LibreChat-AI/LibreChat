import { Types } from 'mongoose';
import type { ListingCapability, ListingKind, TListingCard } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type {
  IListingDocument,
  IListingReportDocument,
  IListingVersionDocument,
} from '~/types/marketplace';
import { LANDING_GRACE_MS, SETTLE_ATTEMPTS } from './listing';
import logger from '~/config/winston';

export type Id = string | Types.ObjectId;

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
  reviewedAt?: Date;
  createdAt?: Date;
}

export type ModerationResult<T = undefined> =
  | { ok: true; value: T }
  | { ok: false; code: 'not_found' | 'not_pending' | 'invalid_state' };

export interface ListingModerationMethods {
  listReviewQueue(params: {
    limit: number;
    after?: QueueCursor | null;
    /** How old an approval must be before it is offered as interrupted (`moderation.landingGraceMs`). */
    graceMs?: number;
  }): Promise<ReviewQueuePage>;
  getPendingVersion(versionId: Id): Promise<ModerationResult<PendingVersion>>;
  getVersionForReview(versionId: Id): Promise<VersionForReview | null>;
  listReportedListings(params: {
    limit: number;
    after?: { reports: number; id: string } | null;
  }): Promise<{ items: ReportedListing[]; next: { reports: number; id: string } | null }>;
  listListingReports(listingId: Id, limit: number): Promise<ListingReportRow[]>;
  listListingReviews(listingId: Id, limit: number): Promise<ListingReviewRow[]>;
  rejectListingVersion(params: {
    versionId: Id;
    reviewerId: Id;
    notes: string;
    graceMs?: number;
    settleAttempts?: number;
  }): Promise<ModerationResult>;
  setListingListed(id: Id, listed: boolean): Promise<ModerationResult>;
  setListingPromotion(
    id: Id,
    promotion: { promoted: true; rank: number } | { promoted: false },
  ): Promise<ModerationResult>;
  reportListing(params: {
    listingId: Id;
    reporterId: Id;
    reason: string;
    note?: string;
  }): Promise<ModerationResult<{ created: boolean }>>;
}

export function createListingModerationMethods(
  mongoose: typeof import('mongoose'),
): ListingModerationMethods {
  const Listing = () => mongoose.models.Listing as Model<IListingDocument>;
  const Version = () => mongoose.models.ListingVersion as Model<IListingVersionDocument>;
  const Report = () => mongoose.models.ListingReport as Model<IListingReportDocument>;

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
      .findById(version.listingId, { kind: 1, slug: 1, state: 1, ownerId: 1 })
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

  /** A listing's open reports, newest first, with what the reporter wrote. */
  async function listListingReports(listingId: Id, limit: number): Promise<ListingReportRow[]> {
    const id = toId(listingId);
    if (!id) {
      return [];
    }
    const rows = await Report()
      .find(
        { listingId: id, state: 'open' },
        { reason: 1, note: 1, versionId: 1, createdAt: 1, updatedAt: 1 },
      )
      .sort({ updatedAt: -1, _id: -1 })
      .limit(limit)
      .lean<IListingReportDocument[]>();
    return rows.map((row) => ({
      reason: row.reason,
      note: row.note || undefined,
      versionId: row.versionId?.toString(),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }

  /** A listing's versions newest first, with each review's state and the reviewer's notes. */
  async function listListingReviews(listingId: Id, limit: number): Promise<ListingReviewRow[]> {
    const id = toId(listingId);
    if (!id) {
      return [];
    }
    const rows = await Version()
      .find({ listingId: id }, { version: 1, review: 1, createdAt: 1 })
      .sort({ version: -1 })
      .limit(limit)
      .lean<IListingVersionDocument[]>();
    return rows.map((row) => ({
      versionId: row._id.toString(),
      version: row.version,
      state: row.review?.state ?? 'pending',
      notes: row.review?.notes || undefined,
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
      .findById(id, { listingId: 1, review: 1, version: 1, submittedBy: 1 })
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
      { new: true, projection: { listingId: 1 } },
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
   * copies already installed keep working.
   */
  async function setListingListed(id: Id, listed: boolean): Promise<ModerationResult> {
    const listingId = toId(id);
    if (!listingId) {
      return { ok: false, code: 'not_found' };
    }
    const from = listed ? 'unlisted' : 'published';
    const to = listed ? 'published' : 'unlisted';
    /** Relisting publishes, so it needs an approved version; an unlisted draft stays unlisted. */
    const result = await Listing().updateOne(
      { _id: listingId, state: from, ...(listed && { latestVersionId: { $exists: true } }) },
      { $set: { state: to } },
    );
    if (result.matchedCount > 0) {
      return { ok: true, value: undefined };
    }
    const exists = await Listing().exists({ _id: listingId });
    return { ok: false, code: exists ? 'invalid_state' : 'not_found' };
  }

  /** Promotes a published tenant-visible listing (the only kind the rail shows) to the rail at `rank` (lower first), or takes it off. */
  async function setListingPromotion(
    id: Id,
    promotion: { promoted: true; rank: number } | { promoted: false },
  ): Promise<ModerationResult> {
    const listingId = toId(id);
    if (!listingId) {
      return { ok: false, code: 'not_found' };
    }
    const result = promotion.promoted
      ? await Listing().updateOne(
          { _id: listingId, state: 'published', visibility: 'tenant' },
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
    reason: string;
    note?: string;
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
    const result = await Report().updateOne(
      { listingId, reporterId },
      {
        /** A repeat report is about the version the user sees now. */
        $set: {
          reason: params.reason,
          note: params.note ?? '',
          state: 'open',
          ...(listing.latestVersionId ? { versionId: listing.latestVersionId } : {}),
        },
        $setOnInsert: { listingId, reporterId },
      },
      { upsert: true },
    );
    const created = result.upsertedCount > 0;
    /**
     * Recounted from the reports rather than incremented, on every report including repeats: a
     * count lost between the two writes is repaired by the next report, and the count is the
     * number of distinct reporters.
     */
    /** From the primary: a lagging secondary could miss the report just written. */
    const reports = await Report().countDocuments({ listingId }).read('primary');
    /** `$max`: a slower recount from a concurrent report never lowers a newer, higher one. */
    await Listing().updateOne({ _id: listingId }, { $max: { 'stats.reports': reports } });
    return { ok: true, value: { created } };
  }

  return {
    listReviewQueue,
    getPendingVersion,
    getVersionForReview,
    listReportedListings,
    listListingReports,
    listListingReviews,
    rejectListingVersion,
    setListingListed,
    setListingPromotion,
    reportListing,
  };
}
