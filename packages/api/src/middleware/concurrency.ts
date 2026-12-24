import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { CacheKeys, Time, ViolationTypes } from 'librechat-data-provider';
import type { RunSlotResult, RunSlots } from '~/agents/limits/slots';
import type { RunTrigger } from '~/agents/authority/trigger';
import { cacheConfig, instrumentIORedisClient, ioredisClient } from '~/cache';
import { MANUAL_SUBSCRIPTION_EVENT } from '~/agents/authority/context';
import { getSafeErrorMetadata, isEnabled, math } from '~/utils';
import { readChatTurnOrigin } from '~/agents/chat/origin';
import { createRunSlots } from '~/agents/limits/slots';
import { fromOutside } from '~/agents/triggers/wait';
import { keepLease } from '~/agents/limits/lease';

const { USE_REDIS } = cacheConfig;

const LIMIT_CONCURRENT_MESSAGES = process.env.LIMIT_CONCURRENT_MESSAGES;
const CONCURRENT_MESSAGE_MAX = math(process.env.CONCURRENT_MESSAGE_MAX, 2);
const CONCURRENT_VIOLATION_SCORE = math(process.env.CONCURRENT_VIOLATION_SCORE, 1);

/** The most runs outside events may have going at once, for one person and for the deployment. */
const EVENT_RUNS_PER_USER_DEFAULT = 2;
const EVENT_RUNS_DEFAULT = 20;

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
  config?: {
    endpoints?: {
      agents?: { events?: { runs?: { concurrentPerUser?: number; concurrent?: number } } };
    };
  };
}

/** A set of slots a run takes one of. */
interface Pool {
  owner: string;
  limit: number;
}

interface Hold {
  owner: string;
  id: string;
  holder: string;
  stop: () => Promise<boolean>;
}

let slots: RunSlots | undefined;
const holds = new WeakMap<PendingRequest, Hold[]>();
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
 * Whether an outside event started the run: the one the trigger host sends now or, for a paused
 * run a person resumes, the one its job recorded. A turn that reports background work is not.
 */
function startedByEvent(req: PendingRequest, resumed?: RunTrigger): boolean {
  if (resumed) {
    const { subject, delivery, origin } = resumed;
    return (
      origin == null &&
      (subject?.kind === 'key' || subject?.kind === 'subscription') &&
      delivery?.event.type !== MANUAL_SUBSCRIPTION_EVENT
    );
  }
  const turn = readChatTurnOrigin(req);
  if (turn?.kind !== 'event') return false;
  const { agentTrigger, agentEventDelivery, agentEvent } = turn.delivery ?? {};
  const named = (agentTrigger ?? agentEventDelivery) as { event?: unknown } | undefined;
  return fromOutside(named ? named.event : agentEvent);
}

/** @param admitted the run had a place before, so it gets one whatever the limit says */
async function take(
  req: PendingRequest,
  { owner, limit }: Pool,
  admitted = false,
): Promise<PendingRequestResult> {
  const id = randomUUID();
  const holder = randomUUID();
  let result: RunSlotResult = { ok: true, held: limit };
  if (admitted) await getSlots().adopt(owner, id, holder, LEASE_MS);
  else result = await getSlots().acquire(owner, id, holder, limit, LEASE_MS);
  if (!result.ok) {
    /** With Redis the reported count includes the refused request. */
    const pendingRequests = USE_REDIS && ioredisClient ? result.held + 1 : result.held;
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
  holds.set(req, [...(holds.get(req) ?? []), { owner, id, holder, stop }]);
  return { allowed: true, pendingRequests: result.held, limit };
}

/** Gives back every place the request's run holds, and says whether it held one. */
async function giveBack(req: PendingRequest): Promise<boolean> {
  const freed = await Promise.all(
    (holds.get(req) ?? []).map(async ({ owner, id, holder, stop }) => {
      if (!(await stop())) return false;
      await getSlots().release(owner, id, holder).catch(onError);
      return true;
    }),
  );
  return freed.includes(true);
}

/**
 * Takes a place for an event's run, of its owner's and of the deployment's, or neither. A run its
 * owner lets go on after a pause is never refused: the events that wait took its place meanwhile,
 * and the owner would have to wait until none is left. Its place counts, so the next event waits.
 */
async function takeEventPlace(
  req: PendingRequest,
  userId: string,
  resumed: boolean,
): Promise<PendingRequestResult> {
  const {
    concurrentPerUser: perUser = EVENT_RUNS_PER_USER_DEFAULT,
    concurrent = EVENT_RUNS_DEFAULT,
  } = req.config?.endpoints?.agents?.events?.runs ?? {};
  const pools: Pool[] = [
    { owner: `event_runs:user:${userId}`, limit: perUser },
    { owner: 'event_runs:all', limit: concurrent },
  ];
  let result: PendingRequestResult = { allowed: true, pendingRequests: 0, limit: perUser };
  for (const pool of pools) {
    if (pool.limit <= 0) continue;
    try {
      result = await take(req, pool, resumed);
    } catch (error) {
      // The event's run waits and is tried again, so an outage never lets them all run at once.
      onError(error);
      result = { allowed: resumed, pendingRequests: 0, limit: pool.limit };
    }
    if (!result.allowed) {
      // No place freed for anyone: telling so would wake this same run again at once.
      await giveBack(req);
      logger.debug(`[concurrency] No free place for an event run of user ${userId}`);
      return result;
    }
  }
  return result;
}

/**
 * Takes one of the user's concurrent-run slots for this request's run. The run outlives the HTTP
 * response, so the slot is renewed until `decrementPendingRequest` frees it for the same request.
 * A failing store lets the request proceed.
 *
 * A run an outside event started takes a place of its own kind instead, so it never keeps its
 * owner from chatting. That limit holds whether or not the one on messages is on.
 *
 * @param resumed the trigger the job of a paused run recorded, when a person resumes it
 */
export async function checkAndIncrementPendingRequest(
  req: PendingRequest,
  resumed?: RunTrigger,
): Promise<PendingRequestResult> {
  const limit = Math.max(CONCURRENT_MESSAGE_MAX, 1);
  const unlimited = { allowed: true, pendingRequests: 0, limit };
  const userId = req.user?.id;
  if (userId && startedByEvent(req, resumed)) {
    return takeEventPlace(req, userId, resumed != null);
  }

  if (!isEnabled(LIMIT_CONCURRENT_MESSAGES)) {
    return unlimited;
  }

  if (!userId) {
    logger.warn('[concurrency] checkAndIncrementPendingRequest called without a user');
    return unlimited;
  }

  try {
    /** Apart from the slots of API runs, which have their own limit. */
    const result = await take(req, { owner: `${CacheKeys.PENDING_REQ}:${userId}`, limit });
    if (!result.allowed) {
      logger.debug(
        `[concurrency] User ${userId} exceeded concurrent limit: ${result.pendingRequests}/${limit}`,
      );
    }
    return result;
  } catch (error) {
    onError(error);
    return unlimited;
  }
}

/**
 * Frees the slots this request's run holds, when the run completes, fails, is stopped or pauses.
 * A request that holds none, or freed them before, changes nothing. Never throws.
 */
export async function decrementPendingRequest(req?: PendingRequest): Promise<void> {
  if (!req || !(await giveBack(req))) return;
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
