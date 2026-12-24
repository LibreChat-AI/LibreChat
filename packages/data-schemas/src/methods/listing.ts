import { Types } from 'mongoose';
import { randomBytes } from 'crypto';
import { PrincipalType, ResourceType, MCP_TOOLS_CEILING } from 'librechat-data-provider';
import type { ListingAudience, ListingVisibility, TListingCard } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type {
  IListing,
  IAclEntry,
  IListingBlob,
  IListingVersion,
  IListingBlobDocument,
  IListingReportDocument,
  IListingVersionDocument,
  IListingDocument,
} from '~/types';
import { tenantStorage } from '~/config/tenantContext';
import { listingSearchTokens } from '~/utils/search';
import logger from '~/config/winston';

/** What the share policy needs to decide on a listing grant. */
export type ListingShareView = Pick<IListing, '_id' | 'kind' | 'state' | 'ownerId'>;

/**
 * Visibility from a listing's ACL rows: a PUBLIC row that never expires makes it visible to the
 * whole tenant, a group or role row makes it shared, anything else keeps it private. An
 * expiring PUBLIC row counts as shared, not tenant-wide, so browse never lists a listing whose
 * tenant-wide grant can lapse under it.
 */
export function deriveListingVisibility(
  rows: ReadonlyArray<Pick<IAclEntry, 'principalType' | 'expiredAt'>>,
): ListingVisibility {
  let shared = false;
  for (const row of rows) {
    if (row.principalType === PrincipalType.PUBLIC && row.expiredAt == null) {
      return 'tenant';
    }
    if (
      row.principalType === PrincipalType.PUBLIC ||
      row.principalType === PrincipalType.GROUP ||
      row.principalType === PrincipalType.ROLE
    ) {
      shared = true;
    }
  }
  return shared ? 'shared' : 'private';
}

/** Default for `marketplace.visibilitySyncAttempts`: recomputes racing one listing before giving up. */
export const VISIBILITY_SYNC_ATTEMPTS = 5;
/** Default for marketplace.visibilityFenceMs and fences written before it was configurable. */
const VISIBILITY_FENCE_MS = 60_000;

/** Default for `marketplace.publish.versionAttempts`: number allocations racing one listing before giving up. */
export const VERSION_ATTEMPTS = 5;

export type ListingId = string | Types.ObjectId;
type Id = ListingId;
type VisibilityFence = { ownerId?: string; durationMs: number };
type ListingRow = IListing & { _id: Types.ObjectId };
type VersionRow = IListingVersion & { _id: Types.ObjectId };

export interface CreateListingInput {
  kind: IListing['kind'];
  /** Base slug; a numeric suffix is appended until it is free in the tenant. */
  slug: string;
  slugAttempts?: number;
  randomSlugAttempts?: number;
  ownerId: Id;
  source: { type: ResourceType; id: Id };
  card: TListingCard;
}

export type CreateListingResult =
  | { ok: true; listing: ListingRow }
  | { ok: false; code: 'source_taken'; existing: ListingRow | null };

export type CreateListingVersionInput = Omit<
  IListingVersion,
  | '_id'
  | 'version'
  | 'tenantId'
  | 'listingId'
  | 'createdAt'
  | 'updatedAt'
  | 'review'
  | 'requires'
  | 'submittedBy'
  | 'audienceSeq'
  | 'audienceRev'
> & {
  listingId: Id;
  submittedBy?: Id;
  /** Ids may be strings; the schema casts them. */
  requires: Array<{ listingId: Id; minVersion: number }>;
};

/** The revision of who a listing is shared with, without the ones an unapplied choice left. */
export const sharingRev = (
  listing?: Pick<IListing, 'visibilityRev' | 'audienceMoves'> | null,
): number => (listing?.visibilityRev ?? 0) - (listing?.audienceMoves ?? 0);

type AudienceChoice = Required<Pick<IListingVersion, 'audience' | 'audienceSeq' | 'audienceRev'>>;

export type ApproveListingVersionResult =
  | { ok: true; listing: ListingRow }
  | { ok: false; code: 'version_not_pending' | 'listing_unavailable' | 'baseline_changed' };

/** The unique-index error a duplicate insert raises, with the index it names when known. */
function duplicateKey(error: unknown): { keys: string[] } | null {
  const err = error as { code?: number; keyPattern?: Record<string, unknown> } | null;
  if (err?.code !== 11000) {
    return null;
  }
  return { keys: Object.keys(err.keyPattern ?? {}) };
}

/** States an approved version moves to `published`; an unlisted listing stays unlisted. */
/** The default of `moderation.landingGraceMs`: an approval still moving its listing after this long is interrupted. */
export const LANDING_GRACE_MS = 60_000;

/** Default for `marketplace.moderation.settleAttempts`: write-and-check rounds settling a listing's state. */
export const SETTLE_ATTEMPTS = 5;
/** Default compare-and-set budget for a report recount. */
const REPORT_RECOUNT_ATTEMPTS = 5;
const PUBLISHABLE_STATES: IListing['state'][] = ['draft', 'pending', 'rejected', 'published'];
/** Why an erased account's listings are removed; the detail read and relist treat it as any removal. */
const ERASED_REASON = 'account_erased';
const SLUG_ATTEMPTS = 50;
/** Tries with a random suffix once the numbered slugs are exhausted. */
const SLUG_RANDOM_ATTEMPTS = 5;

/**
 * Reconciles `stats.reports` on one listing to its open reports on the primary using a
 * compare-and-set loop, so overlapping report, dismissal and erasure recounts cannot overwrite a
 * newer total with a stale one.
 */
export async function syncReportCount(
  mongoose: typeof import('mongoose'),
  listingId: Id,
  attempts: number = REPORT_RECOUNT_ATTEMPTS,
): Promise<number> {
  const Report = mongoose.models.ListingReport as Model<IListingReportDocument> | undefined;
  const Listing = mongoose.models.Listing as Model<IListingDocument> | undefined;
  const id = Types.ObjectId.isValid(listingId) ? new Types.ObjectId(listingId.toString()) : null;
  if (!id || !Report || !Listing) {
    return 0;
  }
  for (let attempt = 0; attempt <= attempts; attempt++) {
    /** Read stored total before counting so the count is never older than the CAS predicate. */
    const listing = await Listing.findOne({ _id: id }, { stats: 1 })
      .read('primary')
      .lean<Pick<IListing, 'stats'>>();
    const count = await Report.countDocuments({ listingId: id, state: 'open' }).read('primary');
    const known = listing?.stats?.reports ?? 0;
    if (!listing || count === known) {
      return count;
    }
    /** Even the last write needs a confirming read before the caller clears its marker. */
    if (attempt === attempts) {
      break;
    }
    await Listing.updateOne(
      { _id: id, 'stats.reports': known === 0 ? { $in: [0, null] } : known },
      { $set: { 'stats.reports': count } },
      /** A recount is not an edit by the owner, so it must not move their "mine" order. */
      { timestamps: false },
    );
  }
  /** Keep any pending marker when the stored count is still stale. */
  throw new Error('Listing report recount did not settle');
}

/** `primary` reads from the primary, for a read that gates a write and must not see a lagging secondary. */
export interface ReadOptions {
  primary?: boolean;
}

export interface ListingMethods {
  getListingById: (id: Id) => Promise<ListingShareView | null>;
  syncListingVisibility: (
    id: Id,
    attempts?: number,
    fence?: string,
    choice?: boolean,
  ) => Promise<ListingVisibility | null>;
  repairListingVisibility: (limit: number, attempts?: number) => Promise<void>;
  lowerListingVisibility: (id: Id, options?: VisibilityFence) => Promise<string | undefined>;
  getListing: (id: Id, options?: ReadOptions) => Promise<ListingRow | null>;
  getListingBySource: (source: { type: ResourceType; id: Id }) => Promise<ListingRow | null>;
  createListing: (input: CreateListingInput) => Promise<CreateListingResult>;
  getListingVersion: (
    listingId: Id,
    versionId: Id,
    options?: ReadOptions,
  ) => Promise<VersionRow | null>;
  /**
   * Stores a new pending version, or returns the pending one the same submitter already made with
   * the same `contentDigest` (`reused`), so a retried submission queues nothing new.
   */
  createListingVersion: (
    input: CreateListingVersionInput,
    attempts?: number,
  ) => Promise<VersionRow & { reused?: boolean }>;
  /** Whether the submitter already has a pending version of this listing with this content. */
  hasPendingVersion: (params: {
    listingId: Id;
    submittedBy: Id;
    contentDigest: string;
  }) => Promise<boolean>;
  approveListingVersion: (params: {
    approvedTools?: string[];
    listingId: Id;
    versionId: Id;
    reviewerId?: Id | null;
    selfApproved?: boolean;
    notes?: string;
    /** The approved version the caller compared against; approval fails if the listing moved off it. */
    baseline?: Id | null;
    /** How old an approval must be before it is resumed as interrupted (`moderation.landingGraceMs`). */
    graceMs?: number;
  }) => Promise<ApproveListingVersionResult>;
  markListingPending: (id: Id, attempts?: number) => Promise<void>;
  /** Deletes a version nobody decided on yet, for a publish that lost a race with a takedown. */
  discardListingVersion: (versionId: Id) => Promise<void>;
  countOwnerListings: (ownerId: Id) => Promise<number>;
  /** Whether a version with this payload hash belongs to a removed listing. */
  hasRemovedVersionHash: (payloadHash: string) => Promise<boolean>;
  countUserVersionsSince: (userId: Id, since: Date) => Promise<number>;
  detachListingSource: (source: { type: ResourceType; id: Id }) => Promise<number>;
  /** Records the marketplace-owned MCP server a listing materialized. */
  setListingMaterialized: (listingId: Id, serverId: Id) => Promise<void>;
  /** Records the version the marketplace server now runs; only moves forward. */
  setListingMaterializedVersion: (listingId: Id, version: number) => Promise<void>;
  /** Marks (or clears) a credential reset an MCP binding change still owes its installers. */
  setListingCredentialReset: (listingId: Id, pending: boolean) => Promise<void>;
  /** Records the tool names inspection saw on an approved MCP version. */
  setListingVersionTools: (versionId: Id, tools: string[]) => Promise<void>;
  /** Adds capability strings an inspection found to a version; existing ones are kept. */
  addListingVersionCapabilities: (versionId: Id, capabilities: string[]) => Promise<void>;
  detachListingSources: (type: ResourceType, ids: Id[]) => Promise<number>;
  eraseOwnerListings: (userId: Id, attempts?: number) => Promise<number>;
  saveListingBlobs: (
    blobs: ReadonlyArray<Pick<IListingBlob, 'sha256' | 'content'>>,
  ) => Promise<void>;
  getListingBlob: (sha256: string) => Promise<string | null>;
  /** Several blobs in one query; a hash with no blob is absent from the map. */
  getListingBlobs: (sha256s: string[]) => Promise<Map<string, string>>;
  /**
   * Deletes blobs no version references that were last written before `olderThan`. Scans at most
   * `limit` blobs after `after` (an id from the previous call) and returns where to resume;
   * `next` is undefined once the end is reached.
   */
  sweepUnreferencedListingBlobs: (params: {
    olderThan: Date;
    limit: number;
    after?: string;
  }) => Promise<{ deleted: number; next?: string }>;
}

export function createListingMethods(mongoose: typeof import('mongoose')): ListingMethods {
  /** The listing fields the share policy reads, or `null` for an unknown or malformed id. */
  async function getListingById(id: string | Types.ObjectId): Promise<ListingShareView | null> {
    if (!Types.ObjectId.isValid(id)) {
      return null;
    }
    const Listing = mongoose.models.Listing as Model<IListing>;
    /** From the primary: a listing just unlisted or taken down must not read as still published. */
    return Listing.findById(id, { kind: 1, state: 1, ownerId: 1 })
      .read('primary')
      .lean<ListingShareView>();
  }

  /**
   * Recomputes `visibility` from the listing's ACL rows and stores it. The permission routes call
   * this after every listing grant change; rows changed elsewhere (a TTL expiry) are caught by
   * the reconcile pass. Returns `null` when the listing does not exist.
   *
   * Optimistic: the revision is read before the ACL rows and the write lands only on that same
   * revision. A recompute that read rows from before a concurrent grant change therefore loses
   * to the recompute that change runs, and retries on fresh rows, whatever ordering the caller's
   * lease or transaction gives.
   *
   * `choice` marks the recompute of a grant that applies an audience choice. When that grant did
   * not open the listing, the same write counts the revision as no decision about its sharing, so
   * the choice stands, whatever else moves the revision meanwhile.
   */
  async function syncListingVisibility(
    id: string | Types.ObjectId,
    attempts: number = VISIBILITY_SYNC_ATTEMPTS,
    fence?: string,
    choice?: boolean,
  ): Promise<ListingVisibility | null> {
    if (!Types.ObjectId.isValid(id)) {
      return null;
    }
    const listingId = new Types.ObjectId(id.toString());
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const Listing = mongoose.models.Listing as Model<IListing>;
    for (let attempt = 0; attempt < Math.max(1, attempts); attempt++) {
      /** Both reads come from the primary: a lagging secondary would hand back the rows a just
       *  committed grant change replaced, under a revision that has not moved yet. */
      const current = await Listing.findById(listingId, {
        visibilityRev: 1,
        visibilityFencedAt: 1,
        visibilityFenceId: 1,
        visibilityFenceUntil: 1,
      })
        .read('primary')
        .lean<
          Pick<
            IListing,
            'visibilityRev' | 'visibilityFencedAt' | 'visibilityFenceId' | 'visibilityFenceUntil'
          >
        >();
      if (!current) {
        return null;
      }
      const rev = current.visibilityRev ?? 0;
      // Only the writer settling this revocation can immediately restore a surviving grant.
      // After the minimum hold, check for a renewed lease before reading the ACL.
      let fenced = false;
      if (
        current.visibilityFencedAt != null &&
        (fence == null || fence !== current.visibilityFenceId)
      ) {
        fenced =
          Date.now() <
            (current.visibilityFenceUntil?.getTime() ??
              current.visibilityFencedAt.getTime() + VISIBILITY_FENCE_MS) ||
          (current.visibilityFenceId != null &&
            (await mongoose.models.ResourceLock.exists({
              key: `acl:${ResourceType.LISTING}:${listingId.toString()}`,
              ownerId: current.visibilityFenceId,
              expiresAt: { $gt: new Date() },
            }).read('primary')) != null);
      }
      const rows = await AclEntry.find(
        {
          resourceType: ResourceType.LISTING,
          resourceId: listingId,
          $nor: [{ expiredAt: { $lte: new Date() } }],
        },
        { principalType: 1, expiredAt: 1 },
      )
        .read('primary')
        .lean<Array<Pick<IAclEntry, 'principalType' | 'expiredAt'>>>();
      const derived = deriveListingVisibility(rows);
      const visibility = derived === 'tenant' && fenced ? 'shared' : derived;
      const revFilter = rev === 0 ? { $in: [0, null] } : rev;
      const result = await Listing.updateOne(
        { _id: listingId, visibilityRev: revFilter },
        {
          $set: { visibility, visibilityRev: rev + 1 },
          ...(choice && derived !== 'tenant' && { $inc: { audienceMoves: 1 } }),
          ...((!fenced || derived !== 'tenant') && {
            $unset: { visibilityFencedAt: 1, visibilityFenceId: 1, visibilityFenceUntil: 1 },
          }),
        },
      );
      if (result.matchedCount > 0) {
        return visibility;
      }
    }
    throw new Error('Listing visibility kept changing while it was recomputed');
  }

  /** System sweep for revocations interrupted before settlement. Recheck the lease and ACL inside each tenant. */
  async function repairListingVisibility(limit: number, attempts?: number): Promise<void> {
    const now = Date.now();
    const Listing = mongoose.models.Listing as Model<IListing>;
    const expired = await Listing.find(
      {
        visibilityFencedAt: { $exists: true },
        $or: [
          { visibilityFenceUntil: { $lte: new Date(now) } },
          {
            visibilityFenceUntil: null,
            visibilityFencedAt: { $lte: new Date(now - VISIBILITY_FENCE_MS) },
          },
        ],
      },
      { tenantId: 1 },
    )
      .sort({ visibilityFencedAt: 1 })
      .limit(limit)
      .read('primary')
      .lean<Array<Pick<IListing, 'tenantId'> & { _id: Types.ObjectId }>>();
    let failure: unknown;
    for (const { _id, tenantId } of expired) {
      try {
        await tenantStorage.run({ tenantId }, () => syncListingVisibility(_id, attempts));
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) {
      throw failure;
    }
  }

  /**
   * Narrows a tenant-wide listing to `shared` ahead of a write that may revoke its PUBLIC grant,
   * so an interruption before the recompute can only leave it too narrow, never too open. The
   * revision moves too, so a recompute that read the old rows retries on fresh ones.
   */
  async function lowerListingVisibility(
    id: string | Types.ObjectId,
    options?: VisibilityFence,
  ): Promise<string | undefined> {
    if (!Types.ObjectId.isValid(id)) {
      return;
    }
    const Listing = mongoose.models.Listing as Model<IListing>;
    const fence = options?.ownerId ?? new Types.ObjectId().toString();
    /** The fence is set whatever the visibility now, so a recompute already in flight cannot widen it. */
    await Listing.updateOne(
      { _id: new Types.ObjectId(id.toString()) },
      {
        // The visibility strings sort private < shared < tenant, so $min never widens a private listing.
        $min: { visibility: 'shared' },
        $inc: { visibilityRev: 1 },
        $set: {
          visibilityFencedAt: new Date(),
          visibilityFenceId: fence,
          visibilityFenceUntil: new Date(Date.now() + (options?.durationMs ?? VISIBILITY_FENCE_MS)),
        },
      },
    );
    return fence;
  }

  async function getListing(id: Id, options?: ReadOptions): Promise<ListingRow | null> {
    if (!Types.ObjectId.isValid(id)) {
      return null;
    }
    const Listing = mongoose.models.Listing as Model<IListingDocument>;
    const query = Listing.findById(id);
    return (options?.primary ? query.read('primary') : query).lean<ListingRow>();
  }

  async function getListingBySource(source: {
    type: ResourceType;
    id: Id;
  }): Promise<ListingRow | null> {
    if (!Types.ObjectId.isValid(source.id)) {
      return null;
    }
    const Listing = mongoose.models.Listing as Model<IListingDocument>;
    return Listing.findOne({
      'source.type': source.type,
      'source.id': new Types.ObjectId(source.id.toString()),
    }).lean<ListingRow>();
  }

  /**
   * Creates the draft listing for a source. The slug gets a numeric suffix until it is free in the
   * tenant. A source holds one listing, so a lost race on the source index answers
   * `source_taken` with the listing that won.
   */
  async function createListing(input: CreateListingInput): Promise<CreateListingResult> {
    const Listing = mongoose.models.Listing as Model<IListingDocument>;
    const source = { type: input.source.type, id: new Types.ObjectId(input.source.id.toString()) };
    const { slugAttempts = SLUG_ATTEMPTS, randomSlugAttempts = SLUG_RANDOM_ATTEMPTS } = input;
    for (let attempt = 1; attempt <= slugAttempts + randomSlugAttempts; attempt++) {
      let slug = input.slug;
      if (attempt > slugAttempts) {
        slug = `${input.slug}-${randomBytes(3).toString('hex')}`;
      } else if (attempt > 1) {
        slug = `${input.slug}-${attempt}`;
      }
      try {
        const doc = await Listing.create({
          kind: input.kind,
          slug,
          ownerId: new Types.ObjectId(input.ownerId.toString()),
          source,
          state: 'draft',
          card: input.card,
          ...listingSearchTokens(input.card),
        });
        return { ok: true, listing: doc.toObject() as unknown as ListingRow };
      } catch (error) {
        const dup = duplicateKey(error);
        if (!dup) {
          throw error;
        }
        if (dup.keys.includes('slug')) {
          continue;
        }
        return { ok: false, code: 'source_taken', existing: await getListingBySource(source) };
      }
    }
    throw new Error('No free listing slug');
  }

  async function getListingVersion(
    listingId: Id,
    versionId: Id,
    options?: ReadOptions,
  ): Promise<VersionRow | null> {
    if (!Types.ObjectId.isValid(listingId) || !Types.ObjectId.isValid(versionId)) {
      return null;
    }
    const ListingVersion = mongoose.models.ListingVersion as Model<IListingVersionDocument>;
    const query = ListingVersion.findOne({ _id: versionId, listingId });
    return (options?.primary ? query.read('primary') : query).lean<VersionRow>();
  }

  async function setListingMaterialized(listingId: Id, serverId: Id): Promise<void> {
    const Listing = mongoose.models.Listing as Model<IListingDocument>;
    await Listing.updateOne(
      { _id: listingId, kind: 'mcpServer' },
      { $set: { materializedId: new Types.ObjectId(serverId.toString()) } },
    );
  }

  async function setListingMaterializedVersion(listingId: Id, version: number): Promise<void> {
    const Listing = mongoose.models.Listing as Model<IListingDocument>;
    await Listing.updateOne(
      { _id: listingId, kind: 'mcpServer' },
      { $max: { materializedVersion: version } },
    );
  }

  async function setListingCredentialReset(listingId: Id, pending: boolean): Promise<void> {
    const Listing = mongoose.models.Listing as Model<IListingDocument>;
    await Listing.updateOne(
      { _id: listingId, kind: 'mcpServer' },
      pending
        ? { $set: { credentialResetPending: true } }
        : { $unset: { credentialResetPending: 1 } },
      { timestamps: false },
    );
  }

  async function setListingVersionTools(versionId: Id, tools: string[]): Promise<void> {
    const ListingVersion = mongoose.models.ListingVersion as Model<IListingVersionDocument>;
    await ListingVersion.updateOne(
      { _id: versionId, kind: 'mcpServer', 'review.state': 'approved', approvedTools: null },
      { $set: { approvedTools: tools.slice(0, MCP_TOOLS_CEILING) } },
    );
  }

  async function addListingVersionCapabilities(
    versionId: Id,
    capabilities: string[],
  ): Promise<void> {
    if (capabilities.length === 0) {
      return;
    }
    const ListingVersion = mongoose.models.ListingVersion as Model<IListingVersionDocument>;
    await ListingVersion.updateOne(
      { _id: versionId },
      { $addToSet: { capabilities: { $each: capabilities } } },
    );
  }

  /** The submitter's pending version with this content; `choice` replaces the audience they chose. */
  async function findPendingVersion(
    listingId: Types.ObjectId,
    submittedBy: Id,
    contentDigest: string,
    choice?: AudienceChoice,
  ): Promise<VersionRow | null> {
    const ListingVersion = mongoose.models.ListingVersion as Model<IListingVersionDocument>;
    const pending = {
      listingId,
      submittedBy,
      contentDigest,
      'review.state': 'pending' as const,
    };
    if (choice) {
      const { audience, ...order } = choice;
      /** Both only grow, so a slower request cannot put its older choice over a newer one. */
      return ListingVersion.findOneAndUpdate(
        pending,
        { $set: { audience }, $max: order },
        { returnDocument: 'after' },
      ).lean<VersionRow>();
    }
    return ListingVersion.findOne(pending).read('primary').lean<VersionRow>();
  }

  /** An audience chosen now, tied to the listing's sharing as it stands. */
  async function chooseAudience(
    listingId: Types.ObjectId,
    audience: ListingAudience,
  ): Promise<AudienceChoice> {
    const Listing = mongoose.models.Listing as Model<IListingDocument>;
    const listing = await Listing.findByIdAndUpdate(
      listingId,
      { $inc: { audienceCount: 1 } },
      {
        returnDocument: 'after',
        timestamps: false,
        projection: { audienceCount: 1, audienceMoves: 1, visibilityRev: 1 },
      },
    ).lean<Pick<IListing, 'audienceCount' | 'audienceMoves' | 'visibilityRev'>>();
    return {
      audience,
      audienceSeq: listing?.audienceCount ?? 0,
      audienceRev: sharingRev(listing),
    };
  }

  async function hasPendingVersion(params: {
    listingId: Id;
    submittedBy: Id;
    contentDigest: string;
  }): Promise<boolean> {
    if (!Types.ObjectId.isValid(params.listingId)) {
      return false;
    }
    const listingId = new Types.ObjectId(params.listingId.toString());
    return (await findPendingVersion(listingId, params.submittedBy, params.contentDigest)) != null;
  }

  /**
   * Cuts the next pending version of a listing; the number is monotonic per listing. The audience
   * is part of that one write, so no version is ever queued without the choice it came with.
   */
  async function createListingVersion(
    input: CreateListingVersionInput,
    attempts: number = VERSION_ATTEMPTS,
  ): Promise<VersionRow & { reused?: boolean }> {
    const ListingVersion = mongoose.models.ListingVersion as Model<IListingVersionDocument>;
    const listingId = new Types.ObjectId(input.listingId.toString());
    const { submittedBy, contentDigest } = input;
    const choice = input.audience ? await chooseAudience(listingId, input.audience) : undefined;
    const reuse = async () =>
      contentDigest && submittedBy
        ? findPendingVersion(listingId, submittedBy, contentDigest, choice)
        : null;
    const existing = await reuse();
    if (existing) {
      return { ...existing, reused: true };
    }
    for (let attempt = 0; attempt < Math.max(1, attempts); attempt++) {
      const last = await ListingVersion.findOne({ listingId })
        .read('primary')
        .sort({ version: -1 })
        .select('version')
        .lean<{ version: number }>();
      try {
        const doc = await ListingVersion.create({
          ...input,
          ...choice,
          listingId,
          version: (last?.version ?? 0) + 1,
          review: { state: 'pending', selfApproved: false },
        });
        return doc.toObject() as unknown as VersionRow;
      } catch (error) {
        if (!duplicateKey(error)) {
          throw error;
        }
        /** A concurrent retry stored the same content first: the unique pending index lets one in. */
        const raced = await reuse();
        if (raced) {
          return { ...raced, reused: true };
        }
      }
    }
    throw new Error('Could not allocate a listing version number');
  }

  /**
   * Approves a pending version and moves the listing onto it: `latestVersionId`,
   * `latestVersion`, the card and its search tokens, and `published` (stamping `publishedAt` the
   * first time). An unlisted listing takes the new version but stays unlisted. The version is
   * claimed first with a `pending` filter, so two approvals cannot both win. Moderation and the
   * auto-approve path share this write.
   */
  /** Whether the listing has not reached `version` yet. */
  async function behind(listingId: Types.ObjectId, version: number): Promise<boolean> {
    const Listing = mongoose.models.Listing as Model<IListingDocument>;
    const row = await Listing.findOne({ _id: listingId }, { latestVersion: 1 })
      /** Recovery decides on it: a lagging secondary could hide the move it is checking for. */
      .read('primary')
      .lean<{
        latestVersion?: number;
      }>();
    return row != null && (row.latestVersion ?? 0) < version;
  }

  async function approveListingVersion(params: {
    approvedTools?: string[];
    listingId: Id;
    versionId: Id;
    reviewerId?: Id | null;
    selfApproved?: boolean;
    notes?: string;
    baseline?: Id | null;
    graceMs?: number;
  }): Promise<ApproveListingVersionResult> {
    const ListingVersion = mongoose.models.ListingVersion as Model<IListingVersionDocument>;
    const Listing = mongoose.models.Listing as Model<IListingDocument>;
    if (!Types.ObjectId.isValid(params.listingId) || !Types.ObjectId.isValid(params.versionId)) {
      return { ok: false, code: 'version_not_pending' };
    }
    const listingId = new Types.ObjectId(params.listingId.toString());
    const listing = await Listing.findOne({
      _id: listingId,
      state: { $ne: 'removed' },
      erased: { $ne: true },
    })
      .read('primary')
      .select('_id promoted')
      .lean<{ _id: Types.ObjectId; promoted?: boolean }>();
    if (!listing) {
      return { ok: false, code: 'listing_unavailable' };
    }
    if (params.baseline !== undefined && listing.promoted === true) {
      return { ok: false, code: 'baseline_changed' };
    }
    const now = new Date();
    const approved = await ListingVersion.findOneAndUpdate(
      { _id: params.versionId, listingId, 'review.state': 'pending' },
      {
        $set: {
          'review.state': 'approved',
          'review.at': now,
          'review.selfApproved': params.selfApproved === true,
          'review.landing': true,
          ...(params.approvedTools && {
            approvedTools: params.approvedTools.slice(0, MCP_TOOLS_CEILING),
          }),
          ...(params.reviewerId ? { 'review.reviewerId': params.reviewerId } : {}),
          ...(params.notes ? { 'review.notes': params.notes } : {}),
        },
      },
      { returnDocument: 'after' },
    ).lean<VersionRow>();
    /**
     * A version already approved whose listing never moved to it (the request died between the
     * two writes) is finished here, so retrying the approval completes it instead of failing.
     * It is claimed again in one write, which restarts its grace: an approval still in flight is
     * never taken, and a concurrent recovery or rejection finds it claimed.
     */
    const version =
      approved ??
      (await ListingVersion.findOneAndUpdate(
        {
          _id: params.versionId,
          listingId,
          'review.state': 'approved',
          'review.landing': true,
          'review.at': { $lt: new Date(now.getTime() - (params.graceMs ?? LANDING_GRACE_MS)) },
        },
        {
          $set: {
            'review.at': now,
            'review.selfApproved': params.selfApproved === true,
            ...(params.reviewerId ? { 'review.reviewerId': params.reviewerId } : {}),
            ...(params.notes ? { 'review.notes': params.notes } : {}),
          },
        },
        { returnDocument: 'after' },
      ).lean<VersionRow>());
    if (!version) {
      return { ok: false, code: 'version_not_pending' };
    }
    /**
     * A fresh claim took the version from pending, so no rejection of an interrupted approval of it
     * can still complete: a fence such a rejection left when it stopped part way is lifted.
     */
    if (approved) {
      await Listing.updateOne(
        { _id: listingId, landingFence: approved._id },
        { $pull: { landingFence: approved._id } },
      );
    }
    if (!approved && !(await behind(listingId, version.version))) {
      /** The listing already moved: only its first-publication stamp and the marker may be left. */
      await Listing.updateOne(
        { _id: listingId, state: 'published', publishedAt: { $exists: false } },
        { $set: { publishedAt: version.review?.at ?? now } },
      );
      await ListingVersion.updateOne(
        { _id: version._id, 'review.landing': true },
        { $unset: { 'review.landing': 1 } },
      );
      return { ok: false, code: 'version_not_pending' };
    }
    /**
     * The claim is renewed right before the listing write. A worker that paused past the grace
     * may have lost it to a recovery or a rejection; then the version is not its to land. What
     * remains is one round trip between this renewal and the write below.
     */
    /** The renewed claim's timestamp is this worker's token: cleanup only touches its own claim. */
    const token = new Date();
    const held = await ListingVersion.updateOne(
      {
        _id: version._id,
        'review.state': 'approved',
        'review.landing': true,
        'review.at': version.review?.at,
      },
      { $set: { 'review.at': token } },
    );
    if (held.matchedCount === 0) {
      return { ok: false, code: 'version_not_pending' };
    }
    const move = {
      latestVersionId: version._id,
      latestVersion: version.version,
      card: version.card,
      ...listingSearchTokens(version.card),
    };
    /** Latest only moves forward: approving an older version after a newer one keeps the newer. */
    const older = {
      $or: [{ latestVersion: { $exists: false } }, { latestVersion: { $lt: version.version } }],
    };
    const bound =
      params.baseline === undefined
        ? {}
        : { latestVersionId: params.baseline ?? null, promoted: { $ne: true } };
    /** A rejection of this stalled approval fences the listing first, so this write cannot land it. */
    const unfenced = { landingFence: { $ne: version._id }, erased: { $ne: true } };
    const publishable = { state: { $in: PUBLISHABLE_STATES }, ...older, ...bound, ...unfenced };
    /** The first publication takes its stamp in the same write that publishes, so no reader sees a published listing without one. */
    const first = await Listing.updateOne(
      { _id: listingId, ...publishable, publishedAt: { $exists: false } },
      { $set: { ...move, state: 'published', publishedAt: now } },
    );
    const published =
      first.matchedCount > 0
        ? first
        : await Listing.updateOne(
            { _id: listingId, ...publishable },
            { $set: { ...move, state: 'published' } },
          );
    const moved =
      published.matchedCount > 0 ||
      (
        await Listing.updateOne(
          { _id: listingId, state: 'unlisted', ...older, ...bound, ...unfenced },
          { $set: move },
        )
      ).matchedCount > 0;
    /** Gives this claim, fresh or resumed, back to the queue as pending. */
    const release = () =>
      ListingVersion.updateOne(
        {
          _id: version._id,
          'review.state': 'approved',
          'review.landing': true,
          'review.at': token,
        },
        {
          $set: { 'review.state': 'pending' },
          $unset: { 'review.at': 1, 'review.selfApproved': 1, 'review.landing': 1 },
        },
      );
    if (!moved) {
      const row = await Listing.findById(listingId)
        .read('primary')
        .select('state latestVersionId latestVersion promoted erased')
        .lean<{
          state?: string;
          latestVersionId?: Types.ObjectId;
          latestVersion?: number;
          promoted?: boolean;
          erased?: boolean;
        }>();
      /**
       * Another approval moved the listing, or a moderator promoted it, after the caller compared
       * against its baseline: the caller compares again or leaves the version for review.
       */
      if (
        params.baseline !== undefined &&
        row != null &&
        row.state !== 'removed' &&
        row.erased !== true &&
        (String(row.latestVersionId ?? '') !== String(params.baseline ?? '') ||
          row.promoted === true)
      ) {
        await release();
        return { ok: false, code: 'baseline_changed' };
      }
      /**
       * Not moved and not already past this version: the listing left every state an approval
       * lands in (a takedown removed it) between the check above and the write.
       */
      if (
        !row ||
        row.erased === true ||
        row.state === 'removed' ||
        (row.latestVersion ?? 0) < version.version
      ) {
        await release();
        return { ok: false, code: 'listing_unavailable' };
      }
    }
    if (first.matchedCount === 0) {
      await Listing.updateOne(
        { _id: listingId, state: 'published', publishedAt: { $exists: false } },
        { $set: { publishedAt: now } },
      );
    }
    await ListingVersion.updateOne(
      { _id: version._id, 'review.landing': true, 'review.at': token },
      { $unset: { 'review.landing': 1 } },
    );
    const updated = await Listing.findById(listingId).read('primary').lean<ListingRow>();
    return updated ? { ok: true, listing: updated } : { ok: false, code: 'listing_unavailable' };
  }

  async function discardListingVersion(versionId: Id): Promise<void> {
    const ListingVersion = mongoose.models.ListingVersion as Model<IListingVersionDocument>;
    /** Blobs are shared by hash and may be reused by a concurrent publication, so the age-guarded sweep collects them. */
    await ListingVersion.deleteOne({ _id: versionId, 'review.state': 'pending' });
  }

  /** A listing whose first version, or resubmission after a rejection, awaits review shows as `pending`. */
  async function markListingPending(id: Id, attempts: number = SETTLE_ATTEMPTS): Promise<void> {
    const Listing = mongoose.models.Listing as Model<IListingDocument>;
    /** A rejected listing is resubmitted by publishing a new version. */
    await Listing.updateOne(
      { _id: id, state: { $in: ['draft', 'rejected'] } },
      { $set: { state: 'pending' } },
    );
    /**
     * A moderator may reject the version between its store and the flip above, leaving a pending
     * listing nobody can review. The listing is moved to what its versions say on the primary,
     * then checked again, so a rejection or resubmission landing between a write and its check
     * is corrected by the next round, as a rejection reconciles it.
     */
    const ListingVersion = mongoose.models.ListingVersion as Model<IListingVersionDocument>;
    const waits = async () =>
      (await ListingVersion.exists({ listingId: id, 'review.state': 'pending' }).read('primary')) !=
      null;
    for (let attempt = 0; attempt < Math.max(1, attempts); attempt++) {
      const waiting = await waits();
      await Listing.updateOne(
        waiting ? { _id: id, state: 'rejected' } : { _id: id, state: 'pending' },
        { $set: { state: waiting ? 'pending' : 'rejected' } },
      );
      if ((await waits()) === waiting) {
        return;
      }
    }
    /** Out of rounds while decisions kept landing: the next decision on the listing settles it. */
    logger.warn('[markListingPending] listing state did not settle', { listingId: String(id) });
  }

  /** Listings a user owns that count against the publish cap (not `draft`, `unlisted` or `removed`). */
  async function countOwnerListings(ownerId: Id): Promise<number> {
    const Listing = mongoose.models.Listing as Model<IListingDocument>;
    return Listing.countDocuments({
      ownerId,
      state: { $nin: ['draft', 'unlisted', 'removed'] },
    });
  }

  async function hasRemovedVersionHash(payloadHash: string): Promise<boolean> {
    const ListingVersion = mongoose.models.ListingVersion as Model<IListingVersionDocument>;
    const Listing = mongoose.models.Listing as Model<IListingDocument>;
    /** Every listing that carried the content, however many versions share it: one removed is enough. */
    const listings = await ListingVersion.distinct('listingId', { payloadHash }).read('primary');
    if (listings.length === 0) {
      return false;
    }
    const removed = await Listing.exists({ _id: { $in: listings }, state: 'removed' }).read(
      'primary',
    );
    return removed != null;
  }

  /** Versions the user's listings received since `since`, for the daily cap. */
  async function countUserVersionsSince(userId: Id, since: Date): Promise<number> {
    const ListingVersion = mongoose.models.ListingVersion as Model<IListingVersionDocument>;
    return ListingVersion.countDocuments({ submittedBy: userId, createdAt: { $gte: since } });
  }

  /**
   * Called when a source resource is deleted: the listing keeps its versions and installs but can
   * no longer cut new ones.
   */
  async function detachListingSource(source: { type: ResourceType; id: Id }): Promise<number> {
    if (!Types.ObjectId.isValid(source.id) || !mongoose.models.Listing) {
      return 0;
    }
    const Listing = mongoose.models.Listing as Model<IListingDocument>;
    const result = await Listing.updateMany(
      { 'source.type': source.type, 'source.id': new Types.ObjectId(source.id.toString()) },
      { $unset: { source: '' } },
    );
    return result.modifiedCount;
  }

  /** Detaches many sources of one type at once, for bulk deletes. */
  async function detachListingSources(type: ResourceType, ids: Id[]): Promise<number> {
    const valid = ids.filter((id) => Types.ObjectId.isValid(id));
    if (valid.length === 0 || !mongoose.models.Listing) {
      return 0;
    }
    const Listing = mongoose.models.Listing as Model<IListingDocument>;
    const result = await Listing.updateMany(
      {
        'source.type': type,
        'source.id': { $in: valid.map((id) => new Types.ObjectId(id.toString())) },
      },
      { $unset: { source: '' } },
    );
    return result.modifiedCount;
  }

  /**
   * Account erasure: every owned listing is marked permanently erased (never restorable or
   * relistable), non-removed ones are moved to `removed`, and reports the user filed are deleted
   * with the affected listings recounted. Installed copies keep working.
   */
  async function eraseOwnerListings(userId: Id, attempts?: number): Promise<number> {
    if (!Types.ObjectId.isValid(userId) || !mongoose.models.Listing) {
      return 0;
    }
    const Listing = mongoose.models.Listing as Model<IListingDocument>;
    const user = new Types.ObjectId(userId.toString());
    /** Mark every owned listing erased first, including ones already removed by a takedown. */
    const marked = await Listing.updateMany(
      { ownerId: user, erased: { $ne: true } },
      { $set: { erased: true } },
    );
    const removed = await Listing.updateMany(
      { ownerId: user, state: { $ne: 'removed' } },
      {
        $set: {
          state: 'removed',
          removedAt: new Date(),
          removedReason: ERASED_REASON,
          promoted: false,
          erased: true,
        },
        $unset: { promotedRank: '' },
      },
    );
    /**
     * Drop authored payloads and file manifests on the erased listings' versions while retaining
     * `payloadHash`, capabilities and review metadata so removed-hash checks still match and
     * unreferenced blobs are collected by the sweep.
     */
    const Version = mongoose.models.ListingVersion as Model<IListingVersionDocument> | undefined;
    if (Version) {
      const owned = await Listing.find({ ownerId: user }, { _id: 1 })
        .read('primary')
        .lean<Array<{ _id: Types.ObjectId }>>();
      if (owned.length > 0) {
        await Version.updateMany(
          { listingId: { $in: owned.map((row) => row._id) } },
          { $unset: { payload: '', files: '' } },
        );
      }
    }
    const Report = mongoose.models.ListingReport as Model<IListingReportDocument> | undefined;
    if (Report) {
      /** Scrub the content immediately. The resolved rows keep the listing IDs for a retry
       * if erasure stops before all the open-report totals have been reconciled. */
      const scrubbed = await Report.updateMany(
        { reporterId: user },
        { $set: { state: 'resolved', reason: ERASED_REASON }, $unset: { note: '' } },
      );
      if (scrubbed.matchedCount > 0) {
        const markers = { reporterId: user, state: 'resolved' as const, reason: ERASED_REASON };
        const reported = await Report.distinct('listingId', markers).read('primary');
        for (const listingId of reported) {
          await syncReportCount(mongoose, listingId, attempts);
        }
        await Report.deleteMany({ ...markers, listingId: { $in: reported } });
        if (await Report.exists({ reporterId: user }).read('primary')) {
          throw new Error('Reports changed during account erasure');
        }
      }
    }
    return Math.max(marked.modifiedCount, removed.modifiedCount);
  }

  /** Stores each text once per tenant by its hash; an existing blob is left as it is. */
  async function saveListingBlobs(
    blobs: ReadonlyArray<Pick<IListingBlob, 'sha256' | 'content'>>,
  ): Promise<void> {
    const ListingBlob = mongoose.models.ListingBlob as Model<IListingBlobDocument>;
    const unique = [...new Map([...blobs].reverse().map((blob) => [blob.sha256, blob])).values()];
    if (unique.length === 0) {
      return;
    }
    const hashes = unique.map((blob) => blob.sha256);
    /**
     * Existing texts are refreshed first: the sweep deletes only blobs older than its grace, so a
     * refreshed one cannot go between this write and the version that points at it. Only the
     * hashes still missing afterwards are inserted, and those start fresh.
     */
    await ListingBlob.updateMany({ sha256: { $in: hashes } }, { $set: { updatedAt: new Date() } });
    const present = new Set(
      (
        await ListingBlob.find({ sha256: { $in: hashes } }, { sha256: 1 })
          .read('primary')
          .lean<Array<{ sha256: string }>>()
      ).map((row) => row.sha256),
    );
    const missing = unique.filter((blob) => !present.has(blob.sha256));
    if (missing.length === 0) {
      return;
    }
    try {
      /** `insertMany` runs the tenant plugin's stamp; `bulkWrite` would bypass it. */
      await ListingBlob.insertMany(
        missing.map((blob) => ({
          sha256: blob.sha256,
          content: blob.content,
          bytes: Buffer.byteLength(blob.content, 'utf8'),
        })),
        { ordered: false },
      );
    } catch (error) {
      const { code, writeErrors } = error as {
        code?: number;
        writeErrors?: Array<{ code?: number; err?: { code?: number } }> | { code?: number };
      };
      const errors = [writeErrors ?? []].flat();
      const duplicate = (err: { code?: number; err?: { code?: number } }) =>
        (err.code ?? err.err?.code) === 11000;
      if (!(errors.length > 0 ? errors.every(duplicate) : code === 11000)) {
        throw error;
      }
      /** A concurrent writer inserted the same text first: it counts as just written too. */
      await ListingBlob.updateMany(
        { sha256: { $in: missing.map((blob) => blob.sha256) } },
        { $set: { updatedAt: new Date() } },
      );
    }
  }

  async function sweepUnreferencedListingBlobs({
    olderThan,
    limit,
    after,
  }: {
    olderThan: Date;
    limit: number;
    after?: string;
  }): Promise<{ deleted: number; next?: string }> {
    const ListingBlob = mongoose.models.ListingBlob as Model<IListingBlobDocument>;
    const ListingVersion = mongoose.models.ListingVersion as Model<IListingVersionDocument>;
    const size = Math.max(1, limit);
    const candidates = await ListingBlob.find(
      {
        ...(after && Types.ObjectId.isValid(after)
          ? { _id: { $gt: new Types.ObjectId(after) } }
          : {}),
        createdAt: { $lt: olderThan },
        $or: [{ updatedAt: { $exists: false } }, { updatedAt: { $lt: olderThan } }],
      },
      { sha256: 1 },
    )
      .sort({ _id: 1 })
      .limit(size)
      .lean<Array<{ _id: Types.ObjectId; sha256: string }>>();
    if (candidates.length === 0) {
      return { deleted: 0 };
    }
    const hashes = [...new Set(candidates.map((blob) => blob.sha256))];
    /**
     * Which candidate hashes any version still names, grouped in the database so the answer is
     * bounded by the batch however many versions share a text. From the primary: a version
     * created a moment ago must already count as a reference.
     */
    const used = await ListingVersion.aggregate<{ _id: string }>([
      { $match: { 'files.sha256': { $in: hashes } } },
      { $unwind: '$files' },
      { $match: { 'files.sha256': { $in: hashes } } },
      { $group: { _id: '$files.sha256' } },
    ]).read('primary');
    const kept = new Set(used.map((row) => row._id));
    const ids = candidates.filter((blob) => !kept.has(blob.sha256)).map((blob) => blob._id);
    /** Still-eligible is part of the delete: a text refreshed since the read above belongs to a publication under way. */
    const result =
      ids.length > 0
        ? await ListingBlob.deleteMany({
            _id: { $in: ids },
            createdAt: { $lt: olderThan },
            $or: [{ updatedAt: { $exists: false } }, { updatedAt: { $lt: olderThan } }],
          })
        : { deletedCount: 0 };
    return {
      deleted: result.deletedCount ?? 0,
      next:
        candidates.length === size ? candidates[candidates.length - 1]._id.toString() : undefined,
    };
  }

  async function getListingBlob(sha256: string): Promise<string | null> {
    const ListingBlob = mongoose.models.ListingBlob as Model<IListingBlobDocument>;
    const blob = await ListingBlob.findOne({ sha256 }).lean<Pick<IListingBlob, 'content'>>();
    return blob?.content ?? null;
  }

  async function getListingBlobs(sha256s: string[]): Promise<Map<string, string>> {
    if (sha256s.length === 0) {
      return new Map();
    }
    const ListingBlob = mongoose.models.ListingBlob as Model<IListingBlobDocument>;
    const blobs = await ListingBlob.find({ sha256: { $in: sha256s } }).lean<
      Array<Pick<IListingBlob, 'sha256' | 'content'>>
    >();
    return new Map(blobs.map((blob) => [blob.sha256, blob.content]));
  }

  return {
    getListingById,
    syncListingVisibility,
    repairListingVisibility,
    lowerListingVisibility,
    getListing,
    getListingBySource,
    createListing,
    getListingVersion,
    createListingVersion,
    hasPendingVersion,
    approveListingVersion,
    markListingPending,
    discardListingVersion,
    countOwnerListings,
    hasRemovedVersionHash,
    countUserVersionsSince,
    detachListingSource,
    setListingMaterialized,
    setListingMaterializedVersion,
    setListingCredentialReset,
    setListingVersionTools,
    addListingVersionCapabilities,
    detachListingSources,
    eraseOwnerListings,
    saveListingBlobs,
    getListingBlob,
    getListingBlobs,
    sweepUnreferencedListingBlobs,
  };
}
