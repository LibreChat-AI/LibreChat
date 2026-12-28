import type {
  ListingKind,
  InstallState,
  ListingState,
  ResourceType,
  TListingCard,
  ListingAudience,
  ListingCapability,
  ListingVisibility,
  ListingReviewState,
} from 'librechat-data-provider';
import type { Document, Types } from 'mongoose';

/** The resource a listing's versions are cut from; absent once that resource is deleted. */
export interface ListingSource {
  type: ResourceType;
  id: Types.ObjectId;
}

/**
 * One marketplace listing. Its card and latest version move only when a version is approved, so
 * nobody installs an unreviewed version. The author's name is read per page, never stored.
 */
export interface IListing {
  _id: Types.ObjectId;
  tenantId?: string;
  kind: ListingKind;
  /** Unique per tenant; the listing's address. */
  slug: string;
  ownerId: Types.ObjectId;
  source?: ListingSource;
  state: ListingState;
  /** Derived from the listing's ACL rows by `syncListingVisibility`; never written directly. */
  visibility: ListingVisibility;
  visibilityRev?: number;
  /** While a write that may revoke the PUBLIC grant is under way, a recompute does not widen to `tenant`. */
  visibilityFencedAt?: Date;
  visibilityFenceId?: string;
  visibilityFenceUntil?: Date;
  /** How many audiences were chosen when submitting its versions; numbers the next one. */
  audienceCount?: number;
  /** How often applying a choice moved `visibilityRev` without opening the listing: no decision. */
  audienceMoves?: number;
  latestVersionId?: Types.ObjectId;
  latestVersion?: number;
  /** Versions whose interrupted approvals were rejected: no approval write may land them. */
  landingFence?: Types.ObjectId[];
  card: TListingCard;
  stats: { installs: number; reports: number };
  installsRaisedAt?: Date;
  installsDirtyAt?: Date;
  promoted: boolean;
  promotedRank?: number;
  /** mcpServer only: the marketplace-owned server installs are granted on. */
  materializedId?: Types.ObjectId;
  materializedVersion?: number;
  /** mcpServer only: a binding change whose credential reset has not finished. */
  credentialResetPending?: boolean;
  publishedAt?: Date;
  removedAt?: Date;
  removedReason?: string;
  /** Permanently withdrawn when the owning account was erased; never restorable or relistable. */
  erased?: boolean;
  /** Who unlisted the listing, and whether they did it as a moderator (only a moderator can relist it then). */
  unlistedBy?: Types.ObjectId;
  unlistedByModerator?: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

export type IListingDocument = IListing & Document<Types.ObjectId>;

/** A text file snapshotted into a skill version. */
export interface ListingVersionFile {
  path: string;
  size: number;
  sha256: string;
  storageKey: string;
}

export interface ListingVersionReview {
  state: ListingReviewState;
  reviewerId?: Types.ObjectId;
  at?: Date;
  notes?: string;
  selfApproved: boolean;
  /** Set while an approval moves the listing; one left behind marks an interrupted approval. */
  landing?: boolean;
}

export interface ListingVersionScan {
  /** A hard block stores no version; a stored version always has `false`. */
  blocked: boolean;
  /** Field path and rule of each warning, never the matched value. */
  warnings: Array<{ path: string; rule: string }>;
  acknowledgedAt?: Date;
  scannerVersion: number;
}

/** One cut of a listing. Immutable once it leaves `pending`. */
export interface IListingVersion {
  _id: Types.ObjectId;
  tenantId?: string;
  listingId: Types.ObjectId;
  /** Monotonic per listing, from 1. */
  version: number;
  kind: ListingKind;
  /** The user who submitted this version; the daily version cap counts by it. */
  submittedBy?: Types.ObjectId;
  /** The card this version proposes; it becomes the listing's card on approval. */
  card: TListingCard;
  /** The kind's allowlisted payload; never the source document. */
  payload: Record<string, unknown>;
  files?: ListingVersionFile[];
  /** sha256 of the canonical payload JSON plus file hashes. */
  payloadHash: string;
  /** What was submitted (payload hash, card, changelog, audience), so a repeat of a pending submission reuses it. */
  contentDigest?: string;
  requires: Array<{ listingId: Types.ObjectId; minVersion: number }>;
  capabilities: ListingCapability[];
  /** mcpServer: tool names seen at review. */
  approvedTools?: string[];
  changelog?: string;
  /**
   * Who its author asked to share the listing with on approval; absent on versions stored without
   * a choice. The latest one made on a listing counts, also for its other versions.
   */
  audience?: ListingAudience;
  /** Orders the choices made on a listing; submitting a pending version again chooses again. */
  audienceSeq?: number;
  /** The listing's `sharingRev` at that time: a later one means its sharing was changed since. */
  audienceRev?: number;
  review: ListingVersionReview;
  scan: ListingVersionScan;
  createdAt?: Date;
  updatedAt?: Date;
}

export type IListingVersionDocument = IListingVersion & Document<Types.ObjectId>;

/** Text of one skill version file, stored once per tenant by its content hash. */
export interface IListingBlob {
  _id: Types.ObjectId;
  tenantId?: string;
  sha256: string;
  bytes: number;
  content: string;
  createdAt?: Date;
  /** Moved each time a version saves this text, so a sweep never takes a blob in use. */
  updatedAt?: Date;
}

export type IListingBlobDocument = IListingBlob & Document<Types.ObjectId>;

/** One user's report of a listing. Reports raise queue priority and never hide anything. */
export interface IListingReport {
  _id: Types.ObjectId;
  tenantId?: string;
  listingId: Types.ObjectId;
  versionId?: Types.ObjectId;
  reporterId: Types.ObjectId;
  reason: string;
  note?: string;
  state: 'open' | 'resolved';
  createdAt?: Date;
  updatedAt?: Date;
}

export type IListingReportDocument = IListingReport & Document<Types.ObjectId>;

/** The durable work a takedown leaves behind, one row per listing, resumable by its cursor. */
export interface IListingJob {
  _id: Types.ObjectId;
  tenantId?: string;
  listingId: Types.ObjectId;
  /** `materialize` applies an MCP listing's latest approved config after its commit failed. */
  type: 'takedown' | 'materialize';
  state: 'pending' | 'running' | 'done' | 'failed';
  /** Security takedown: mark every copy disabled rather than leaving it with a banner. */
  disableCopies: boolean;
  reason?: string;
  rerun?: boolean;
  /** Each step's progress; a step resumes after the last id it finished. */
  cursors: Record<string, string>;
  steps: string[];
  attempts: number;
  nextAttemptAt: Date;
  leaseUntil?: Date;
  leaseOwner?: string;
  /** Stable code of the last failure; never an error message. */
  lastError?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export type IListingJobDocument = IListingJob & Document<Types.ObjectId>;

/** One user's install of one listing: the copy it made, and how far making it got. */
export interface IInstall {
  _id: Types.ObjectId;
  tenantId?: string;
  userId: Types.ObjectId;
  listingId: Types.ObjectId;
  /** The version the copy was built from. */
  versionId: Types.ObjectId;
  targetType: ResourceType;
  /** Allocated before the target exists, so a retry or the repair sweep finds it by id. */
  targetId: Types.ObjectId;
  state: InstallState;
  /** Stable code of the failure behind `failed`. */
  error?: { code: string; kind?: ListingKind };
  idempotencyKey: string;
  attempts: number;
  /**
   * On a skill dependency's row: the ids of the marketplace agent copies that need the skill
   * switched on. Each is added before the skill is switched on and removed when its copy is deleted.
   */
  activatedBy?: string[];
  /** The version an update is writing onto the copy; present until the row moves to it. */
  updating?: { versionId: string };
  /** A prompt group deletion may have stopped before its install was removed. */
  promptCleanupAt?: Date;
  /** The version granted on this target, or 'changed' if a permission edit landed first. */
  grantVersion?: string;
  /** On a parent row: the version id each dependency was shown to the user at, so a repair installs that one. */
  dependencies?: Array<{ listingId: string; versionId: string }>;
  createdAt?: Date;
  updatedAt?: Date;
}

export type IInstallDocument = IInstall & Document<Types.ObjectId>;
