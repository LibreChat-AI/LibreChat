import { Types } from 'mongoose';
import { PrincipalType, ResourceType } from 'librechat-data-provider';
import type { ListingVisibility } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { IListing, IAclEntry } from '~/types';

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

export function createListingMethods(mongoose: typeof import('mongoose')): {
  getListingById: (id: string | Types.ObjectId) => Promise<ListingShareView | null>;
  syncListingVisibility: (id: string | Types.ObjectId) => Promise<ListingVisibility | null>;
} {
  /** The listing fields the share policy reads, or `null` for an unknown or malformed id. */
  async function getListingById(id: string | Types.ObjectId): Promise<ListingShareView | null> {
    if (!Types.ObjectId.isValid(id)) {
      return null;
    }
    const Listing = mongoose.models.Listing as Model<IListing>;
    return Listing.findById(id, { kind: 1, state: 1, ownerId: 1 }).lean<ListingShareView>();
  }

  /**
   * Recomputes `visibility` from the listing's ACL rows and stores it. The permission routes call
   * this after every listing grant change; rows changed elsewhere (a TTL expiry) are caught by
   * the reconcile pass. Returns `null` when the listing does not exist.
   */
  async function syncListingVisibility(
    id: string | Types.ObjectId,
  ): Promise<ListingVisibility | null> {
    if (!Types.ObjectId.isValid(id)) {
      return null;
    }
    const listingId = new Types.ObjectId(id.toString());
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const Listing = mongoose.models.Listing as Model<IListing>;
    const rows = await AclEntry.find(
      {
        resourceType: ResourceType.LISTING,
        resourceId: listingId,
        $nor: [{ expiredAt: { $lte: new Date() } }],
      },
      { principalType: 1, expiredAt: 1 },
    ).lean<Array<Pick<IAclEntry, 'principalType' | 'expiredAt'>>>();
    const visibility = deriveListingVisibility(rows);
    const result = await Listing.updateOne({ _id: listingId }, { $set: { visibility } });
    return result.matchedCount > 0 ? visibility : null;
  }

  return { getListingById, syncListingVisibility };
}

export type ListingMethods = ReturnType<typeof createListingMethods>;
