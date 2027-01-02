import { z } from 'zod';
import type {
  ListingKind,
  ListingState,
  TListingCard,
  ListingAudience,
  ListingCapability,
  ListingVisibility,
} from './marketplace';

/** Stable codes of the moderation routes, beside `ListingErrorCodes`. */
export const ModerationErrorCodes = {
  NOT_PENDING: 'LISTING_VERSION_NOT_PENDING',
  INVALID_STATE: 'LISTING_INVALID_STATE',
  SELF_APPROVAL_DISABLED: 'LISTING_SELF_APPROVAL_DISABLED',
  AUDIT_FAILED: 'LISTING_AUDIT_FAILED',
  /** Inspection revealed capabilities the version did not list; they are recorded for a new review. */
  CAPABILITIES_CHANGED: 'LISTING_CAPABILITIES_CHANGED',
} as const;
export type ModerationErrorCode = (typeof ModerationErrorCodes)[keyof typeof ModerationErrorCodes];

/** The steps a takedown job runs, in order; the links that own each piece of work handle it. */
export const TAKEDOWN_STEPS = ['mcpServer', 'copies', 'installs'] as const;
export type TakedownStep = (typeof TAKEDOWN_STEPS)[number];

/** Why a user reports a listing. */
export const LISTING_REPORT_REASONS = [
  'malicious',
  'secrets',
  'impersonation',
  'broken',
  'inappropriate',
  'other',
] as const;
export type ListingReportReason = (typeof LISTING_REPORT_REASONS)[number];

const notes = z.string().trim().max(4000);

const versionId = z.string().trim().min(1).max(64);

export const approveVersionRequestSchema = z.object({ notes: notes.optional() }).strict();
/** A rejection always says why, so the author can act on it. */
export const rejectVersionRequestSchema = z.object({ notes: notes.min(1) }).strict();
export const promoteListingRequestSchema = z
  .object({
    rank: z.number().int().min(0).max(1000).optional(),
    versionId: versionId.optional(),
  })
  .strict();
export const reportListingRequestSchema = z
  .object({
    reason: z.enum(LISTING_REPORT_REASONS),
    note: z.string().trim().max(2000).optional(),
    versionId: versionId.optional(),
  })
  .strict();
export const takedownListingRequestSchema = z
  .object({
    reason: z.string().trim().min(1).max(1024),
    /** Security takedown: disable every installed copy instead of leaving it with a banner. */
    disableCopies: z.boolean().default(false),
  })
  .strict();

export type TApproveVersionRequest = z.infer<typeof approveVersionRequestSchema>;

/**
 * `activation: 'pending'`: approved, but the live server still runs the previous config until a queued job applies it.
 * `shared: false`: approved, but the all-users audience its author asked for could not be applied.
 */
export type TApproveVersionResponse = { ok: true; activation?: 'pending'; shared?: boolean };
export type TRejectVersionRequest = z.infer<typeof rejectVersionRequestSchema>;
export type TPromoteListingRequest = z.infer<typeof promoteListingRequestSchema>;
export type TReportListingRequest = z.infer<typeof reportListingRequestSchema>;
export type TTakedownListingRequest = z.input<typeof takedownListingRequestSchema>;

/** One pending version in the moderation queue. */
export interface TReviewQueueItem {
  versionId: string;
  version: number;
  createdAt?: string;
  changelog?: string;
  card: TListingCard;
  capabilities: ListingCapability[];
  /** Capabilities the latest approved version did not have. */
  added: ListingCapability[];
  /** Who approving shares the listing with; absent when the version leaves its sharing as it is. */
  audience?: ListingAudience;
  scanWarnings: Array<{ path: string; rule: string }>;
  listing: {
    id: string;
    kind: ListingKind;
    slug: string;
    state: ListingState;
    reports: number;
    visibility?: ListingVisibility;
    promoted?: boolean;
  };
  author: { id: string; name?: string } | null;
  /** The reviewer is the listing's author. */
  selfReview: boolean;
  selfApprovalDisabled?: boolean;
}

export interface TReviewQueuePage {
  items: TReviewQueueItem[];
  nextCursor: string | null;
}

/** One version as a reviewer reads it; bundled files are listed and fetched one at a time. */
export interface TReviewVersion {
  versionId: string;
  version: number;
  state: 'pending' | 'approved' | 'rejected';
  createdAt?: string;
  changelog?: string;
  card: TListingCard;
  payload: Record<string, unknown>;
  files: Array<{ path: string; size: number }>;
  capabilities: ListingCapability[];
  /** See `TReviewQueueItem.audience`. */
  audience?: ListingAudience;
  scanWarnings: Array<{ path: string; rule: string }>;
  listing: { id: string; kind: ListingKind; slug: string; state: ListingState };
}

export interface TReviewFile {
  path: string;
  content: string;
}

/** A live listing with reports, for the moderators' reported list. */
export interface TReportedListing {
  id: string;
  kind: ListingKind;
  slug: string;
  state: ListingState;
  card: TListingCard;
  reports: number;
  visibility?: ListingVisibility;
  promoted?: boolean;
}

export interface TReportedPage {
  items: TReportedListing[];
  nextCursor: string | null;
}

export interface TListingReport {
  reason: ListingReportReason;
  note?: string;
  versionId?: string;
  reportedAt?: string;
}

export interface TListingReportPage {
  items: TListingReport[];
  nextCursor: string | null;
}

/** One version's review as its author sees it: rejected versions carry the reviewer's notes. */
export interface TListingReview {
  versionId: string;
  version: number;
  state: 'pending' | 'approved' | 'rejected';
  notes?: string;
  /** Approved, but the all-users audience the author asked for was not applied. */
  unshared?: boolean;
  reviewedAt?: string;
  createdAt?: string;
}

export interface TListingJob {
  type: 'takedown';
  state: 'pending' | 'running' | 'done' | 'failed';
  disableCopies: boolean;
  steps: string[];
  attempts: number;
  lastError?: string;
  updatedAt?: string;
}

/** An unfinished takedown with the listing it belongs to, for the moderators' jobs list. */
export interface TIncompleteJob extends TListingJob {
  id: string;
  listing: { id: string; kind: ListingKind; slug: string; card: TListingCard } | null;
}

export interface TListingJobPage {
  items: TIncompleteJob[];
  nextCursor: string | null;
}
