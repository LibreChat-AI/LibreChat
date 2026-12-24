import { Keyv } from 'keyv';
import { logger } from '@librechat/data-schemas';
import { ErrorTypes } from 'librechat-data-provider';
import type { Response } from 'express';
import type { UserGenerationControl } from '../user/generations';
import type { UserDocumentId } from './verification';
import { stopUserGenerations } from '../user/generations';
import { redirectToAuthFailure } from '../oauth/callback';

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

export interface BanLookup {
  get: (id: string) => Promise<unknown>;
}

export async function checkStoredAccountBan(
  id: UserDocumentId,
  getStore: () => BanLookup,
  enabled: boolean,
): Promise<boolean> {
  return enabled && isActiveBan(await getStore().get(id.toString()));
}

/**
 * Reads the user that a token refresh would sign in, and that user's account ban at the same
 * time. A banned account reads as missing, which every refresh path already refuses. The ban read
 * runs in parallel with the user read, so a refresh waits for no extra round trip.
 */
export function createRefreshUserLookup<User>(deps: {
  getUserById: (id: string, projection: string) => Promise<User | null>;
  isBanned: (id: string) => Promise<boolean>;
}): (id: string, projection: string) => Promise<User | null> {
  return async (id, projection) => {
    const [user, banned] = await Promise.all([deps.getUserById(id, projection), deps.isBanned(id)]);
    return banned ? null : user;
  };
}

export function accountLoginFailureStatus(info: unknown): 403 | 404 {
  return info != null &&
    typeof info === 'object' &&
    'message' in info &&
    info.message === ErrorTypes.AUTH_BANNED
    ? 403
    : 404;
}

type BanCache = BanLookup & {
  set: (key: string, record: unknown, ttl: number) => Promise<unknown>;
};

type BanLog = BanLookup & {
  delete: (key: string) => Promise<unknown>;
};

type BanSubject = {
  key: string;
  id: string;
  record: unknown;
};

export async function checkRequestBans({
  ip,
  userId,
  cache,
  getLog,
}: {
  ip?: string;
  userId?: UserDocumentId;
  cache: BanCache;
  getLog: () => BanLog;
}): Promise<boolean> {
  const subjects = [];
  if (ip) subjects.push({ key: `ip:${ip}`, id: ip });
  if (userId) subjects.push({ key: `user:${userId}`, id: userId.toString() });
  if (!subjects.length) return false;

  const cached = await Promise.all(subjects.map(({ key }) => cache.get(key)));
  if (cached.some(Boolean)) return true;

  const log = getLog();
  const bans = await Promise.all(
    subjects.map(async (subject) => ({ ...subject, record: await log.get(subject.id) })),
  );
  return reconcileBans(bans, {
    expire: (key) => log.delete(key),
    cache: (key, record, ttl) => cache.set(key, record, ttl),
    onCacheError: (error) => logger.warn('[checkBan] Failed to write ban cache:', error),
  });
}

/** Persist only subject-local cache entries. Await cleanup and writes before returning. */
async function reconcileBans(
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

interface ViolationBan {
  type: string;
  user_id: string;
  violation_count: number;
  ban?: boolean;
  ban_duration?: number;
}

export async function persistViolationBan(
  violation: ViolationBan,
  store: BanCache,
  duration: number,
  ip?: string,
  activeRuns?: { tenantId?: string; generations: UserGenerationControl },
): Promise<void> {
  const { type, user_id, violation_count } = violation;
  const record = { type, violation_count, duration, expiresAt: Date.now() + duration };
  try {
    await store.set(user_id, record, duration);
  } catch {
    logger.error('[BAN] Failed to persist the account ban');
    return;
  }
  if (ip) {
    try {
      await store.set(ip, { ...record, user_id }, duration);
    } catch {
      logger.error('[BAN] Failed to persist the IP ban');
    }
  }
  violation.ban = true;
  violation.ban_duration = duration;
  if (activeRuns) {
    // The violating request can belong to a run that needs to finish unwinding before it drains.
    void stopUserGenerations(user_id, activeRuns.tenantId, activeRuns.generations).catch(() => {
      logger.warn('[BAN] Could not stop all generations for the banned account');
    });
  }
}

/**
 * Runs the ban middleware outside a middleware chain and throws the error it hands to `next`.
 * The middleware defaults `next` to a no-op, so a bare call would read a check that could not
 * complete as a user without a ban. Callers still read `req.banned` and `res.headersSent`.
 */
export async function runBanCheck<Req, Res>(
  check: (req: Req, res: Res, next: (error?: unknown) => void) => Promise<unknown>,
  req: Req,
  res: Res,
): Promise<void> {
  let failure: unknown;
  await check(req, res, (error) => {
    failure = error;
  });
  if (failure) {
    throw failure;
  }
}

/**
 * Ban gate for a sign-in callback. Returns whether the sign-in may continue: `check` has already
 * answered a banned user, and a check that cannot complete goes to the login error page.
 */
export async function passSignInBanCheck<Req extends { banned?: boolean }, Res extends Response>(
  check: (req: Req, res: Res, next: (error?: unknown) => void) => Promise<unknown>,
  req: Req,
  res: Res,
  clientDomain?: string,
): Promise<boolean> {
  try {
    await runBanCheck(check, req, res);
  } catch (error) {
    logger.error('[passSignInBanCheck] Ban check failed to complete', error);
    if (!res.headersSent) {
      redirectToAuthFailure(res, { clientDomain, authFailedError: ErrorTypes.AUTH_FAILED });
    }
    return false;
  }
  return !req.banned;
}
