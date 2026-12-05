import type { AppConfig } from '@librechat/data-schemas';
import { getSafeErrorMetadata } from '~/utils/errors';

const MINUTE_MS = 60_000;

/** The stored user fields that say whose memberships are being synced. */
export interface GroupResyncUser {
  _id?: { toString(): string } | string;
  id?: string;
  tenantId?: string | null;
}

export interface GroupResyncDeps<TUser extends GroupResyncUser> {
  /** Reads `permissions.groupSyncIntervalMinutes` from the YAML config, without a database read. */
  getAppConfig: (options: { baseOnly: true }) => Promise<AppConfig>;
  /** Shared across replicas, so one interval holds for a user wherever their session refreshes. */
  cache: {
    get: (key: string) => Promise<unknown>;
    set: (key: string, value: number, ttl: number) => Promise<unknown>;
  };
  /** Brings the user's stored group memberships in line with the directory. */
  syncMemberships: (user: TUser, accessToken: string) => Promise<void>;
  logger: { warn: (message: string, meta?: unknown) => void };
}

export interface GroupResync<TUser extends GroupResyncUser> {
  /** Notes the sync that just ran at sign-in, so the session's next refresh does not repeat it. */
  recordSync: (user: TUser) => Promise<void>;
  /**
   * Syncs the user's group memberships when the configured interval has passed since their last
   * sync, and resolves whether it did. A refresh that issued no tokens passes neither argument.
   * Never rejects: a session refresh does not depend on the directory being reachable.
   */
  resyncOnRefresh: (user: TUser | undefined, accessToken: string | undefined) => Promise<boolean>;
}

/**
 * Group memberships are otherwise synced only at sign-in, while an OpenID session can outlive
 * that sign-in for as long as its tokens keep refreshing. This keeps a refreshing session's
 * memberships current, at most once per user per configured interval.
 */
export function createGroupResync<TUser extends GroupResyncUser>({
  getAppConfig,
  cache,
  syncMemberships,
  logger,
}: GroupResyncDeps<TUser>): GroupResync<TUser> {
  /** Users whose sync is running in this process; their other refreshes do not start a second. */
  const syncing = new Set<string>();

  const keyFor = (user: TUser): string | undefined => {
    const userId = user._id?.toString() ?? user.id;
    return userId ? `${user.tenantId ?? ''}:${userId}` : undefined;
  };

  const getIntervalMs = async (): Promise<number | undefined> => {
    const { config } = await getAppConfig({ baseOnly: true });
    const minutes = config?.permissions?.groupSyncIntervalMinutes;
    return minutes != null && minutes > 0 ? minutes * MINUTE_MS : undefined;
  };

  const recordSync = async (user: TUser): Promise<void> => {
    try {
      const key = keyFor(user);
      const intervalMs = key ? await getIntervalMs() : undefined;
      if (!key || intervalMs == null) {
        return;
      }
      await cache.set(key, Date.now(), intervalMs);
    } catch (error) {
      logger.warn('[GroupResync] Could not record a group sync', getSafeErrorMetadata(error));
    }
  };

  const resyncOnRefresh = async (
    user: TUser | undefined,
    accessToken: string | undefined,
  ): Promise<boolean> => {
    const key = user && accessToken ? keyFor(user) : undefined;
    if (!user || !accessToken || !key || syncing.has(key)) {
      return false;
    }
    syncing.add(key);
    try {
      const intervalMs = await getIntervalMs();
      if (intervalMs == null || (await cache.get(key)) != null) {
        return false;
      }
      /** Claimed before the sync starts, so the user's sessions on other replicas wait too. */
      await cache.set(key, Date.now(), intervalMs);
      await syncMemberships(user, accessToken);
      return true;
    } catch (error) {
      logger.warn('[GroupResync] Group membership re-sync failed', getSafeErrorMetadata(error));
      return false;
    } finally {
      syncing.delete(key);
    }
  };

  return { recordSync, resyncOnRefresh };
}
