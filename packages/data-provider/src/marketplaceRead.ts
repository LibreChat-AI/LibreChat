import type {
  ListingKind,
  TListingCard,
  ListingState,
  ListingCapability,
  ListingVisibility,
} from './marketplace';

/** The orderings browse offers; `q` switches the page to relevance on its own. */
export const LISTING_SORTS = ['newest', 'popular'] as const;
export type ListingSort = (typeof LISTING_SORTS)[number];

/** Failure codes of the browse walk itself; the HTTP boundary maps them to 409 and 400. */
export const ListingCursorErrorCodes = {
  ORDERING_MISMATCH: 'cursor_ordering_mismatch',
  INVALID: 'cursor_invalid',
} as const;
export type ListingCursorErrorCode =
  (typeof ListingCursorErrorCodes)[keyof typeof ListingCursorErrorCodes];

export interface TListingAuthor {
  name?: string;
}

/** One listing as browse shows it. Never carries the source resource. */
export interface TListingSummary {
  id: string;
  kind: ListingKind;
  slug: string;
  state: ListingState;
  visibility: ListingVisibility;
  card: TListingCard;
  author: TListingAuthor | null;
  installs: number;
  version?: number;
  promoted: boolean;
  /** Whether the caller owns this listing. */
  mine: boolean;
  /** Whether the caller has this listing installed. */
  installed?: boolean;
  /** Agents (`_id`) this listing stands for, among those in the caller's agent list. Browse only. */
  agentIds?: string[];
  publishedAt?: string;
  updatedAt?: string;
}

export interface TListingPage {
  items: TListingSummary[];
  nextCursor: string | null;
  /** Set when the caller can view more shared listings than one walk reads. */
  truncated: boolean;
}

export interface TListingVersionSummary {
  version: number;
  createdAt?: string;
  changelog?: string;
}

/** The latest approved version: what an install is built from. */
export interface TListingVersionDetail extends TListingVersionSummary {
  /** The version id an install or update sends back as the one the user reviewed. */
  id: string;
  payload: Record<string, unknown>;
  capabilities: ListingCapability[];
  requires: Array<{ listingId: string; minVersion: number }>;
  approvedTools?: string[];
}

export interface TListingDetail {
  /** Public id of the agent the caller can chat with, preferring their installed copy. */
  agentId?: string;
  listing: TListingSummary;
  /** `null` while the listing has no approved version. */
  version: TListingVersionDetail | null;
  versions: TListingVersionSummary[];
  /** Why and when a removed listing was taken down; only its owner and moderators receive it. */
  removal?: { at?: string; reason?: string };
  /** Set on an unlisted listing a moderator unlisted: only a moderator can relist it. */
  unlistedByModerator?: boolean;
}

export interface TPromotedListings {
  items: TListingSummary[];
}

export interface TListingListParams {
  kind?: ListingKind;
  category?: string;
  q?: string;
  sort?: ListingSort;
  cursor?: string;
  limit?: number;
  /** "Shared with me": listings the caller was granted access to. */
  shared?: boolean;
  /** The caller's own listings in any state. */
  mine?: boolean;
}
