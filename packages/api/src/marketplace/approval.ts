import { logger } from '@librechat/data-schemas';
import { ListingErrorCodes } from 'librechat-data-provider';
import { getSafeErrorMetadata } from '~/utils/errors';

/** A version about to be approved, for kinds that must act first (an MCP server). */
export interface ApprovedListing {
  listingId: string;
  versionId: string;
  kind: string;
}

/** Applies what a kind prepared, once the approval itself has landed. */
/** `held` reports whether the caller still holds the listing's lock; a lost one writes nothing. */
export type ApprovalCommit = ((held?: () => boolean) => Promise<void>) & {
  /** Capabilities the pre-approval inspection revealed; they take part in the review decision. */
  capabilities?: readonly string[];
  /** Save the inspected tool set with approval, even if activation never starts. */
  approvedTools?: string[];
  /** The revealed capabilities the version does not list yet, so no reviewer has seen them. */
  unreviewed?: readonly string[];
};

/**
 * Whether the approved version is serving. `pending`: the approval landed but its commit step
 * failed; the previous config keeps serving and a queued job applies the approved one.
 */
export type Activation = 'live' | 'pending';

/**
 * What may run before a version is approved; see `MarketplaceModerationDeps.beforeApprove`. It
 * must not change anything users already reach: it validates and stages, and returns the step
 * that applies the staged change after the approval succeeds.
 */
export type BeforeApprove = (approved: ApprovedListing) => Promise<ApprovalCommit | void>;

/** Only a stable code reaches the client, never an error message. */
function failureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith('LISTING_')
    ? code
    : ListingErrorCodes.SERVER_UNAVAILABLE;
}

/** Runs a kind's pre-approval step: the code that refuses the approval, or its commit step. */
export async function runBeforeApprove(
  hook: BeforeApprove | undefined,
  approved: ApprovedListing,
): Promise<{ refused: string } | { commit?: ApprovalCommit }> {
  if (!hook) {
    return {};
  }
  try {
    return { commit: (await hook(approved)) || undefined };
  } catch (error) {
    logger.warn('[marketplace] pre-approval step refused', getSafeErrorMetadata(error));
    return { refused: failureCode(error) };
  }
}

/**
 * Runs the commit step after the approval landed. A failure leaves the approval in place with
 * the previous server config still live, and reads as `pending`: the kind's commit step queues
 * the work that applies the approved config.
 */
export async function runApprovalCommit(commit: ApprovalCommit | undefined): Promise<Activation> {
  if (!commit) {
    return 'live';
  }
  try {
    await commit();
    return 'live';
  } catch (error) {
    logger.error('[marketplace] post-approval step failed', getSafeErrorMetadata(error));
    return 'pending';
  }
}
