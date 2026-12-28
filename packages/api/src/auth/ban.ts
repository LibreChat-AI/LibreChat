import { Keyv } from 'keyv';
import { logger, runAsSystem } from '@librechat/data-schemas';
import { ErrorTypes, ViolationTypes } from 'librechat-data-provider';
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

/** The error's class and driver code only: its message can quote keys and connection strings. */
function banFailureReason(error: unknown): string {
  if (!(error instanceof Error)) return 'UnknownError';
  const { code } = error as Error & { code?: unknown };
  return typeof code === 'number' || typeof code === 'string'
    ? `${error.name} ${code}`
    : error.name;
}

/** Returns when the stored account ban expires, or `undefined` when it could not be stored. */
export async function persistViolationBan(
  violation: ViolationBan,
  store: BanCache,
  duration: number,
  ip?: string,
  activeRuns?: { tenantId?: string; generations: UserGenerationControl },
): Promise<number | undefined> {
  const { type, user_id, violation_count } = violation;
  const record = { type, violation_count, duration, expiresAt: Date.now() + duration };
  try {
    await store.set(user_id, record, duration);
  } catch (error) {
    logger.error(`[BAN] Failed to persist the account ban (${banFailureReason(error)})`);
    return;
  }
  if (ip) {
    try {
      await store.set(ip, { ...record, user_id }, duration);
    } catch (error) {
      logger.error(`[BAN] Failed to persist the IP ban (${banFailureReason(error)})`);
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
  return record.expiresAt;
}

/** Far inside what a `Date` can hold: MongoDB would store an invalid expiry as already expired. */
const LATEST_EXPIRY = Date.UTC(9999, 11, 31);

/**
 * Reads a ban length typed by an operator: a whole number above zero, in units of `unit`
 * milliseconds. Returns `undefined` for anything else, so that `2h` is not read as 2.
 */
export function parseBanDuration(value: string, unit = 1): number | undefined {
  const digits = value.trim();
  if (!/^\d+$/.test(digits)) return undefined;
  const duration = Number(digits) * unit;
  return duration > 0 && Date.now() + duration <= LATEST_EXPIRY ? duration : undefined;
}

export interface AccountBan {
  id: string;
  tenantId?: string;
  /** Absent when the ban could not be stored; the account's sessions are then left alone. */
  expiresAt?: number;
  signedOut: boolean;
}

export type UserBanResult =
  | { ok: true; accounts: AccountBan[] }
  | { ok: false; error: { code: 'disabled' | 'unknown_email' } }
  | { ok: false; error: { code: 'incomplete' }; accounts: AccountBan[] };

/**
 * Bans every account that signs in with `email`, one in each tenant that has it, on an
 * operator's request. Violation scores and `BAN_INTERVAL` do not apply. The server ignores
 * stored bans while banning is off, so nothing is changed then.
 */
export async function banUserByEmail({
  email,
  duration,
  enabled,
  store,
  findAccounts,
  deleteSessions,
}: {
  email: string;
  duration: number;
  enabled: boolean;
  store: BanCache;
  findAccounts: (email: string) => Promise<{ _id: UserDocumentId; tenantId?: string }[]>;
  deleteSessions: (userId: string) => Promise<unknown>;
}): Promise<UserBanResult> {
  if (!enabled) return { ok: false, error: { code: 'disabled' } };

  const users = await runAsSystem(() => findAccounts(email));
  if (!users.length) return { ok: false, error: { code: 'unknown_email' } };

  const accounts: AccountBan[] = [];
  for (const { _id, tenantId } of users) {
    const id = _id.toString();
    const expiresAt = await persistViolationBan(
      { type: ViolationTypes.CONCURRENT, user_id: id, violation_count: 20 },
      store,
      duration,
    );
    let signedOut = false;
    if (expiresAt != null) {
      try {
        await runAsSystem(() => deleteSessions(id));
        signedOut = true;
      } catch (error) {
        logger.error(`[BAN] Failed to remove the account sessions (${banFailureReason(error)})`);
      }
    }
    accounts.push({ id, tenantId, expiresAt, signedOut });
  }

  return accounts.every((account) => account.signedOut)
    ? { ok: true, accounts }
    : { ok: false, error: { code: 'incomplete' }, accounts };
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
