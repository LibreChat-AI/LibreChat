import { Keyv } from 'keyv';
import { logger } from '@librechat/data-schemas';

export class BanLogStore extends Keyv {
  override async delete(key: string | string[]): Promise<boolean> {
    try {
      return await super.delete(key);
    } catch {
      // Keyv also deletes expired values from get(). Cleanup is best effort.
      logger.warn('[BAN] Failed to remove an expired ban record');
      return false;
    }
  }
}

/** Missing records have no ban. Malformed stored expirations fail closed. */
export function getBanDeadline(record: unknown): number | undefined {
  if (record == null) return undefined;
  const value = typeof record === 'object' && 'expiresAt' in record ? record.expiresAt : undefined;
  const expiresAt = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : Infinity;
}

export function isActiveBan(record: unknown, now: number = Date.now()): boolean {
  return (getBanDeadline(record) ?? 0) > now;
}

export async function checkStoredAccountBan(
  id: string,
  store: { get: (id: string) => Promise<unknown> },
  enabled: boolean,
): Promise<boolean> {
  return enabled && isActiveBan(await store.get(id));
}

export type BanSubject = {
  key: string | null;
  id: string | null;
  record: unknown;
};

/** Persist only subject-local cache entries. Await cleanup and writes before returning. */
export async function reconcileBans(
  subjects: readonly BanSubject[],
  {
    expire,
    cache,
    onCacheError,
  }: {
    expire: (id: string) => Promise<unknown>;
    cache: (key: string, record: unknown, ttl: number) => Promise<unknown>;
    onCacheError: (error: unknown) => void;
  },
): Promise<boolean> {
  const now = Date.now();
  const writes: Promise<unknown>[] = [];
  let banned = false;
  for (const { key, id, record } of subjects) {
    if (key == null || id == null) continue;
    const expiresAt = getBanDeadline(record);
    if (expiresAt == null) continue;
    if (expiresAt <= now) {
      writes.push(expire(id));
      continue;
    }
    banned = true;
    if (expiresAt !== Infinity) {
      writes.push(cache(key, record, expiresAt - now).catch(onCacheError));
    }
  }
  await Promise.all(writes);
  return banned;
}
