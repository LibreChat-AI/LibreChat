import { randomUUID } from 'node:crypto';
import {
  bindGenerationClaim,
  FixedScheduleConflict,
  LEASE_TTL_MS,
  logger,
} from '@librechat/data-schemas';
import type { AppConfig, FixedScheduleClaim, LeaseDeps } from '@librechat/data-schemas';
import { getSafeErrorMetadata } from '../utils/errors';

type Scope = { user: string; conversationId: string; tenantId?: string; fixed: boolean };
type Storage = LeaseDeps & { claimFixedScheduleWrite: FixedScheduleClaim };

export function conversationClaimsEnabled(config: AppConfig): boolean {
  const schedules = config.interfaceConfig?.schedules;
  // An emergency scheduler stop must not disarm fencing for an already-started occurrence.
  return typeof schedules === 'object' && schedules?.fixedDispatch === true;
}

export interface ConversationClaim {
  assert: () => void;
  attach: (controller: AbortController) => void;
  release: () => Promise<void>;
}

const leaseLost = new Error('Conversation generation lease expired');

export function isConversationClaimLost(signal: AbortSignal): boolean {
  return signal.reason === leaseLost;
}

export function conversationClaimUnavailable(): Error & { status: 503; code: string } {
  return Object.assign(new Error('Conversation is busy. Please retry shortly.'), {
    status: 503 as const,
    code: 'SERVER_NOT_READY',
  });
}

/** The same token owns renewal and release, independently of job and occurrence ownership. */
export function createConversationClaims(
  storage: Storage,
): (scope: Scope) => Promise<ConversationClaim> {
  return async ({ user, conversationId, tenantId, fixed }) => {
    const lock = {
      key: `chat-generation:${JSON.stringify([tenantId ?? null, user, conversationId])}`,
      ownerId: randomUUID(),
      ttlMs: LEASE_TTL_MS,
    };
    const started = performance.now();
    let acquired: boolean;
    try {
      acquired = await storage.acquireResourceLock(lock);
    } catch (error) {
      logger.warn('[conversationClaim] Acquisition failed', getSafeErrorMetadata(error));
      throw conversationClaimUnavailable();
    }
    if (!acquired) throw conversationClaimUnavailable();

    let until = started + lock.ttlMs;
    let closed = false;
    let lost = false;
    let controller: AbortController | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setTimeout> | undefined;
    const lose = () => {
      lost = true;
      clearTimeout(heartbeat);
      clearTimeout(deadline);
      controller?.abort(leaseLost);
    };
    const valid = () => !closed && !lost && performance.now() < until;
    const assert = () => {
      if (valid()) return;
      if (!closed) lose();
      throw conversationClaimUnavailable();
    };
    const arm = () => {
      clearTimeout(deadline);
      deadline = setTimeout(lose, Math.max(0, until - performance.now())).unref();
      heartbeat = setTimeout(renew, lock.ttlMs / 3).unref();
    };
    const renew = async () => {
      if (!valid()) return;
      const sent = performance.now();
      try {
        const renewed = await storage.renewResourceLock(lock);
        if (!valid()) return;
        if (!renewed) return lose();
        until = sent + lock.ttlMs;
        arm();
      } catch (error) {
        // The deadline stays armed even if a Mongo operation hangs or its reply is lost.
        logger.warn('[conversationClaim] Renewal failed', getSafeErrorMetadata(error));
        if (valid()) heartbeat = setTimeout(renew, lock.ttlMs / 6).unref();
      }
    };
    const release = async () => {
      if (closed) return;
      closed = true;
      clearTimeout(heartbeat);
      clearTimeout(deadline);
      await storage
        .releaseResourceLock({ key: lock.key, ownerId: lock.ownerId })
        .catch((error: unknown) => {
          logger.warn('[conversationClaim] Release failed', getSafeErrorMetadata(error));
        });
    };
    arm();
    try {
      // A paused fixed occurrence retains its original hold, not its provider lease.
      if (!fixed) await storage.claimFixedScheduleWrite({ user, conversationId });
      assert();
      bindGenerationClaim({ user, conversationId, tenantId }, assert);
    } catch (error) {
      await release();
      if (!(error instanceof FixedScheduleConflict)) {
        logger.warn('[conversationClaim] History check failed', getSafeErrorMetadata(error));
      }
      throw conversationClaimUnavailable();
    }
    return {
      assert,
      attach(next) {
        controller = next;
        if (!valid()) lose();
      },
      release,
    };
  };
}

/** Override submissions can write under their destination as well as the public stream's id. */
export async function claimConversationGeneration(
  acquire: ReturnType<typeof createConversationClaims>,
  scope: Scope,
  destination?: string,
): Promise<ConversationClaim> {
  if (destination == null || destination === scope.conversationId) return acquire(scope);
  const ids = [scope.conversationId, destination].sort();
  const claims: ConversationClaim[] = [];
  const release = async () => {
    await Promise.all(claims.map((claim) => claim.release()));
  };
  try {
    for (const id of ids) claims.push(await acquire({ ...scope, conversationId: id }));
  } catch (error) {
    await release();
    throw error;
  }
  return {
    assert: () => claims.forEach((claim) => claim.assert()),
    attach: (controller) => claims.forEach((claim) => claim.attach(controller)),
    release,
  };
}
