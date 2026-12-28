import type { ListingKind, ResourceType, TListingInstall } from 'librechat-data-provider';
import type { ServerRequest } from '~/types';

/** The approved version an install builds a copy from. */
export interface InstallVersion {
  id: string;
  version: number;
  payload: Record<string, unknown>;
  /** Snapshotted text files, by content hash; the text itself is read from the blob store. */
  files: Array<{ path: string; sha256: string }>;
}

/**
 * What installing a dependency came to: `ready` (installed at or above the version asked for),
 * `needs_auth` (installed, waiting on the user's credentials), `pending` (another request is
 * still installing it: the copy waits and retries) or `unavailable` (removed, hidden from the
 * user, not installable, or failed; the copy leaves what needs it off).
 */
export interface DependencyResult {
  /** `changed`: the version the user reviewed is no longer the one that would install. */
  state: 'ready' | 'needs_auth' | 'pending' | 'unavailable' | 'changed' | 'forbidden';
  kind?: ListingKind;
  /** The installed copy, for kinds whose install makes one. */
  targetId?: string;
  /** Set when this call created the install, so a dependency the user already had keeps its own state. */
  fresh?: boolean;
}

/**
 * Thrown by an installer that cannot finish yet for a reason that will pass (a dependency still
 * installing, or a lost install lease). The row stays `pending` and the repair sweep retries, rather than failing it.
 */
export class InstallPendingError extends Error {}

export interface InstallContext {
  req: ServerRequest;
  user: { id: string; name?: string; tenantId?: string };
  /** The id the copy is created under; a retry lands on the same copy. */
  targetId: string;
  listingId: string;
  version: InstallVersion;
  /** Whether the caller still holds the install lock; an installer stops writing once it is lost. */
  held?: () => boolean;
  /**
   * Called once by a `resumable` installer just before its first write to an existing copy, so the
   * update is on record before the copy can mix versions. Absent where nothing is recorded.
   */
  begin?: () => Promise<void>;
  /** A retry preserves an owner grant that was applied or changed since creation. */
  granted?: boolean;
  recordGrant?: () => Promise<void>;
  withGrant?: (write: () => Promise<void>) => Promise<void>;
  /**
   * Runs another listing's install for the same user through the install service, idempotently,
   * and returns where it ended. Offered to installers whose listing `requires` others.
   */
  installDependency: (listingId: string, minVersion: number) => Promise<DependencyResult>;
}

/** Keep the permission writes and their completion marker inside one grant lease. */
export async function grantOwnership(
  context: InstallContext,
  grant: () => Promise<void>,
): Promise<void> {
  if (context.granted) {
    return;
  }
  const write = async () => {
    assertHeld(context);
    await grant();
    await context.recordGrant?.();
  };
  return context.withGrant ? context.withGrant(write) : write();
}

/** Stops an installer before a write when the install lock's lease is lost; a no-op without `held`. */
export function assertHeld(context: Pick<InstallContext, 'held'>): void {
  if (context.held?.() === false) {
    throw new InstallPendingError('install lease lost');
  }
}

/**
 * Which install a check or removal is about. A copy kind finds its copy by `targetId`; a kind
 * whose target is shared (one MCP server per listing) finds the user's grant by user and listing.
 */
export interface InstallTarget {
  targetId: string;
  userId: string;
  listingId: string;
}

/** `needsAuth` is for kinds whose copy still needs the user's credentials; prompts and skills never do. */
export type InstallOutcome =
  | { ok: true; needsAuth?: boolean }
  | { ok: false; code: string; kind?: ListingKind };

/**
 * One installable kind. A kind joins the install flow by adding a module that implements this
 * and listing it in the registry; the service knows nothing else about a kind.
 */
export interface MarketplaceInstaller {
  kind: ListingKind;
  /** The resource type the copy is, and the type recorded on the install row. */
  resourceType: ResourceType;
  /**
   * The target is shared by every installer (the listing's MCP server), not a copy: the install
   * row's `targetId` is only its key, and uninstalling always revokes the user's grant.
   */
  sharedTarget?: boolean;
  /** Cleanup still owed after the target is no longer visible. */
  removeWhenMissing?: boolean;
  /** Whether the copy (or the user's grant) exists, whole or in part. */
  exists(target: InstallTarget): Promise<boolean>;
  /** The ids among `targetIds` whose copy exists, in one query; browse prefers it to `exists` per row. */
  existing?(targetIds: string[], userId: string, listingIds?: string[]): Promise<Set<string>>;
  /** Makes the copy under `targetId`. Idempotent: it completes whatever a failed attempt left. */
  create(context: InstallContext): Promise<InstallOutcome>;
  /** Writes the context's version onto the copy. */
  update(context: InstallContext): Promise<InstallOutcome>;
  /** An update is recorded before it writes and repeated by the repair sweep if it stops part way; `update` must be idempotent. */
  resumable?: boolean;
  /** Deletes the copy through the normal delete path, or revokes the user's grant. */
  remove(target: InstallTarget): Promise<void>;
  /**
   * Gives up what the install `installId` holds beyond its copy (the skills it switched on), on
   * uninstall, whether or not the copy was there to remove. `removed` says whether the copy is gone.
   * Idempotent: an uninstall that stops part way runs it again.
   */
  release?(target: InstallTarget & { installId: string }, removed: boolean): Promise<void>;
  /**
   * Whether the user still has to supply credentials for the copy, read at view time so a user
   * who connected after installing reads `active`. Without it the recorded state stands.
   */
  auth?(
    target: InstallTarget,
  ): Promise<{ pending: boolean | undefined; agentSetup?: TListingInstall['agentSetup'] }>;
  /** Extra fields the install view carries for this kind (an MCP server's name). */
  describe?(target: InstallTarget): Promise<Partial<TListingInstall>>;
}

export interface InstallerRegistry {
  get(kind: string): MarketplaceInstaller | undefined;
  /** The installer whose copies are of this resource type. */
  forResource(type: string): MarketplaceInstaller | undefined;
}

export function createInstallerRegistry(
  installers: readonly MarketplaceInstaller[],
): InstallerRegistry {
  const byKind = new Map(installers.map((entry) => [entry.kind as string, entry]));
  const byResource = new Map(installers.map((entry) => [entry.resourceType as string, entry]));
  return { get: (kind) => byKind.get(kind), forResource: (type) => byResource.get(type) };
}
