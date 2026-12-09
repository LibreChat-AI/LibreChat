import { Types } from 'mongoose';
import { PrincipalType, ResourceType } from 'librechat-data-provider';
import type { ListingVisibility } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { IListing, IAclEntry, IListingBlob, IListingBlobDocument } from '~/types';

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

export function createListingMethods(mongoose: typeof import('mongoose')): {
  getListingById: (id: string | Types.ObjectId) => Promise<ListingShareView | null>;
  syncListingVisibility: (
    id: string | Types.ObjectId,
    attempts?: number,
  ) => Promise<ListingVisibility | null>;
  lowerListingVisibility: (id: string | Types.ObjectId) => Promise<void>;
  saveListingBlobs: (
    blobs: ReadonlyArray<Pick<IListingBlob, 'sha256' | 'content'>>,
  ) => Promise<void>;
  getListingBlob: (sha256: string) => Promise<string | null>;
} {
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
   */
  async function syncListingVisibility(
    id: string | Types.ObjectId,
    attempts: number = VISIBILITY_SYNC_ATTEMPTS,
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
      const current = await Listing.findById(listingId, { visibilityRev: 1 })
        .read('primary')
        .lean<{ visibilityRev?: number }>();
      if (!current) {
        return null;
      }
      const rev = current.visibilityRev ?? 0;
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
      const visibility = deriveListingVisibility(rows);
      const revFilter = rev === 0 ? { $in: [0, null] } : rev;
      const result = await Listing.updateOne(
        { _id: listingId, visibilityRev: revFilter },
        { $set: { visibility, visibilityRev: rev + 1 } },
      );
      if (result.matchedCount > 0) {
        return visibility;
      }
    }
    throw new Error('Listing visibility kept changing while it was recomputed');
  }

  /**
   * Narrows a tenant-wide listing to `shared` ahead of a write that may revoke its PUBLIC grant,
   * so an interruption before the recompute can only leave it too narrow, never too open. The
   * revision moves too, so a recompute that read the old rows retries on fresh ones.
   */
  async function lowerListingVisibility(id: string | Types.ObjectId): Promise<void> {
    if (!Types.ObjectId.isValid(id)) {
      return;
    }
    const Listing = mongoose.models.Listing as Model<IListing>;
    await Listing.updateOne(
      { _id: new Types.ObjectId(id.toString()), visibility: 'tenant' },
      { $set: { visibility: 'shared' }, $inc: { visibilityRev: 1 } },
    );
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
    try {
      /** `insertMany` runs the tenant plugin's stamp; `bulkWrite` would bypass it. */
      await ListingBlob.insertMany(
        unique.map((blob) => ({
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
    }
  }

  async function getListingBlob(sha256: string): Promise<string | null> {
    const ListingBlob = mongoose.models.ListingBlob as Model<IListingBlobDocument>;
    const blob = await ListingBlob.findOne({ sha256 }).lean<Pick<IListingBlob, 'content'>>();
    return blob?.content ?? null;
  }

  return {
    getListingById,
    syncListingVisibility,
    lowerListingVisibility,
    saveListingBlobs,
    getListingBlob,
  };
}

export type ListingMethods = ReturnType<typeof createListingMethods>;
