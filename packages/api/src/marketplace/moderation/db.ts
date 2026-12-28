import type {
  ListingKind,
  TListingCard,
  TListingJob,
  ListingAudience,
  ListingCapability,
  ListingVisibility,
} from 'librechat-data-provider';
import type { ModerationResult } from '@librechat/data-schemas';

/** Anything that prints as an id, so a driver id type fits without being named here. */
interface Ref {
  toString(): string;
}

/** The listing fields the moderation routes read. */
export interface ModerationListing {
  _id: Ref;
  visibility: string;
  card?: { name?: string };
}

export interface QueueItem {
  versionId: string;
  version: number;
  createdAt?: Date;
  changelog?: string;
  card: TListingCard;
  capabilities: ListingCapability[];
  scanWarnings: Array<{ path: string; rule: string }>;
  /** Who submitted this version; absent on versions stored before it was recorded. */
  submittedBy?: string;
  listing: {
    id: string;
    kind: ListingKind;
    slug: string;
    state: string;
    ownerId: string;
    reports: number;
    visibility?: ListingVisibility;
    promoted?: boolean;
  };
  /** Who approving shares the listing with; absent when the version leaves its sharing as it is. */
  audience?: ListingAudience;
  approvedCapabilities: ListingCapability[];
}

export interface PendingItem {
  versionId: string;
  listingId: string;
  ownerId: string;
  /** Who submitted the pending version; absent on versions stored before it was recorded. */
  submittedBy?: string;
  name: string;
  kind: ListingKind;
  audience?: ListingAudience;
}

export interface ReviewedVersion {
  versionId: string;
  version: number;
  state: string;
  createdAt?: Date;
  changelog?: string;
  card: TListingCard;
  payload: Record<string, unknown>;
  files: Array<{ path: string; size: number; sha256: string }>;
  capabilities: ListingCapability[];
  audience?: ListingAudience;
  scanWarnings: Array<{ path: string; rule: string }>;
  listing: { id: string; kind: ListingKind; slug: string; state: string };
}

export interface ReportedItem {
  id: string;
  kind: ListingKind;
  slug: string;
  state: string;
  card: TListingCard;
  reports: number;
  visibility?: ListingVisibility;
  promoted?: boolean;
}

export interface ReportItem {
  id: string;
  reason: string;
  note?: string;
  versionId?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface ReviewItem {
  versionId: string;
  version: number;
  state: string;
  notes?: string;
  unshared?: boolean;
  reviewedAt?: Date;
  createdAt?: Date;
}

/** A takedown job as the jobs route reads it. */
export interface JobItem extends Omit<TListingJob, 'updatedAt'> {
  updatedAt?: Date;
}

/** An unfinished takedown job with its listing, as the jobs list reads it. */
export interface IncompleteJobItem extends JobItem {
  id: string;
  listing: { id: string; kind: ListingKind; slug: string; card: TListingCard } | null;
}

/** The database methods the moderation routes call, in plain values. */
export interface ModerationDb {
  getListing: (id: string) => Promise<ModerationListing | null>;
  listReviewQueue: (params: {
    limit: number;
    after?: { at: string; id: string; stalled?: boolean } | null;
    graceMs?: number;
  }) => Promise<{ items: QueueItem[]; next: { at: string; id: string; stalled?: boolean } | null }>;
  getPendingVersion: (versionId: string) => Promise<ModerationResult<PendingItem>>;
  /** Adds capability strings to a version, keeping the ones it has. */
  addListingVersionCapabilities: (versionId: string, capabilities: string[]) => Promise<void>;
  approveListingVersion: (params: {
    approvedTools?: string[];
    listingId: string;
    versionId: string;
    reviewerId: string;
    selfApproved: boolean;
    notes?: string;
    graceMs?: number;
  }) => Promise<{ ok: true } | { ok: false; code: string }>;
  rejectListingVersion: (params: {
    versionId: string;
    reviewerId: string;
    notes: string;
    graceMs?: number;
    settleAttempts?: number;
  }) => Promise<ModerationResult>;
  setListingListed: (
    id: string,
    listed: boolean,
    actor?: { userId: string; moderator: boolean },
  ) => Promise<ModerationResult>;
  dismissListingReports: (id: string, attempts?: number) => Promise<ModerationResult>;
  restoreListing: (id: string) => Promise<ModerationResult>;
  setListingPromotion: (
    id: string,
    promotion: { promoted: true; rank: number; versionId?: string } | { promoted: false },
  ) => Promise<ModerationResult>;
  reportListing: (params: {
    listingId: string;
    reporterId: string;
    recountAttempts?: number;
    reason: string;
    note?: string;
    versionId?: string;
  }) => Promise<ModerationResult<{ created: boolean }>>;
  takedownListing: (params: {
    listingId: string;
    reason: string;
    disableCopies: boolean;
    writeAttempts?: number;
  }) => Promise<ModerationResult<{ jobId: string }>>;
  getListingJobs: (id: string) => Promise<JobItem[]>;
  listIncompleteJobs: (params: {
    limit: number;
    after?: string | null;
  }) => Promise<{ items: IncompleteJobItem[]; next: string | null }>;
  retryListingJob: (id: string) => Promise<ModerationResult>;
  getListingAuthors: (ownerIds: string[]) => Promise<Map<string, { name?: string }>>;
  getVersionForReview: (versionId: string) => Promise<ReviewedVersion | null>;
  getListingBlob: (sha256: string) => Promise<string | null>;
  listReportedListings: (params: {
    limit: number;
    after?: { reports: number; id: string } | null;
  }) => Promise<{ items: ReportedItem[]; next: { reports: number; id: string } | null }>;
  listListingReports: (params: {
    listingId: string;
    limit: number;
    after?: { at: string; id: string } | null;
  }) => Promise<{ items: ReportItem[]; next: { at: string; id: string } | null }>;
  listListingReviews: (listingId: string, limit: number) => Promise<ReviewItem[]>;
}
