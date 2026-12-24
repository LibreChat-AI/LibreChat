import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { CacheKeys, Time, ViolationTypes } from 'librechat-data-provider';
import type { RunSlots } from '~/agents/limits/slots';
import { cacheConfig, instrumentIORedisClient, ioredisClient } from '~/cache';
import { getSafeErrorMetadata, isEnabled, math } from '~/utils';
import { createRunSlots } from '~/agents/limits/slots';
import { keepLease } from '~/agents/limits/lease';

const { USE_REDIS } = cacheConfig;

const LIMIT_CONCURRENT_MESSAGES = process.env.LIMIT_CONCURRENT_MESSAGES;
const CONCURRENT_MESSAGE_MAX = math(process.env.CONCURRENT_MESSAGE_MAX, 2);
const CONCURRENT_VIOLATION_SCORE = math(process.env.CONCURRENT_VIOLATION_SCORE, 1);

/**
 * How long a slot outlives its last renewal, which bounds how long a server that died keeps its
 * users waiting. A live run renews its slot, so the limit holds however long the run lasts.
 */
const LEASE_MS = Time.ONE_MINUTE;

const onError = (error: unknown) =>
  logger.error('[concurrency] Slot store failed', getSafeErrorMetadata(error));

/** The request whose run holds the slot. */
export interface PendingRequest {
  user?: { id?: string };
}

interface Hold {
  owner: string;
  id: string;
  holder: string;
  stop: () => Promise<boolean>;
}

let slots: RunSlots | undefined;
const holds = new WeakMap<PendingRequest, Hold>();
const freedListeners = new Set<(userId: string) => void>();

/** Tells `listener` whose run gave its slot back, once the slot is free, until unsubscribed. */
export function onPlaceFreed(listener: (userId: string) => void): () => void {
  freedListeners.add(listener);
  return () => void freedListeners.delete(listener);
}

/** Shared across replicas with Redis, otherwise kept in this process. */
function getSlots(): RunSlots {
  slots ??= createRunSlots({
    redisClient:
      USE_REDIS && ioredisClient
        ? instrumentIORedisClient(ioredisClient, CacheKeys.PENDING_REQ)
        : null,
  });
  return slots;
}

export interface PendingRequestResult {
  allowed: boolean;
  pendingRequests: number;
  limit: number;
}

export interface ViolationInfo {
  type: string;
  limit: number;
  pendingRequests: number;
  score: number;
}

/**
 * Takes one of the user's concurrent-run slots for this request's run. The run outlives the HTTP
 * response, so the slot is renewed until `decrementPendingRequest` frees it for the same request.
 * A failing store lets the request proceed.
 */
export async function checkAndIncrementPendingRequest(
  req: PendingRequest,
): Promise<PendingRequestResult> {
  const limit = Math.max(CONCURRENT_MESSAGE_MAX, 1);
  const unlimited = { allowed: true, pendingRequests: 0, limit };

  if (!isEnabled(LIMIT_CONCURRENT_MESSAGES)) {
    return unlimited;
  }

  const userId = req.user?.id;
  if (!userId) {
    logger.warn('[concurrency] checkAndIncrementPendingRequest called without a user');
    return unlimited;
  }

  /** Apart from the slots of API runs, which have their own limit. */
  const owner = `${CacheKeys.PENDING_REQ}:${userId}`;
  const id = randomUUID();
  const holder = randomUUID();
  try {
    const result = await getSlots().acquire(owner, id, holder, limit, LEASE_MS);
    if (!result.ok) {
      /** With Redis the reported count includes the refused request. */
      const pendingRequests = USE_REDIS && ioredisClient ? result.held + 1 : result.held;
      logger.debug(
        `[concurrency] User ${userId} exceeded concurrent limit: ${pendingRequests}/${limit}`,
      );
      return { allowed: false, pendingRequests, limit };
    }
    /** Weak, so a run that ended without freeing its slot stops renewing it. */
    const run = new WeakRef(req);
    const stop = keepLease({
      slots: getSlots(),
      owner,
      id,
      holder,
      leaseMs: LEASE_MS,
      onError,
      alive: () => run.deref() !== undefined,
    });
    holds.set(req, { owner, id, holder, stop });
    return { allowed: true, pendingRequests: result.held, limit };
  } catch (error) {
    onError(error);
    return unlimited;
  }
}

/**
 * Frees the slot this request's run holds, when the run completes, fails, is stopped or pauses.
 * A request that holds none, or freed it before, changes nothing. Never throws.
 */
export async function decrementPendingRequest(req?: PendingRequest): Promise<void> {
  const held = req && holds.get(req);
  if (!held || !(await held.stop())) {
    return;
  }
  await getSlots().release(held.owner, held.id, held.holder).catch(onError);
  const userId = req.user?.id;
  if (userId) freedListeners.forEach((listener) => listener(userId));
}

/**
 * Get violation info for logging purposes when a user exceeds the concurrent request limit.
 */
export function getViolationInfo(pendingRequests: number, limit: number): ViolationInfo {
  return {
    type: ViolationTypes.CONCURRENT,
    limit,
    pendingRequests,
    score: CONCURRENT_VIOLATION_SCORE,
  };
}
