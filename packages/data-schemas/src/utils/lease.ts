import { Types } from 'mongoose';

export interface LeaseDeps {
  acquireResourceLock: (data: {
    key: string;
    ownerId: string;
    ttlMs: number;
    readyWaitMs?: number;
    indexBuildWaitMs?: number;
  }) => Promise<boolean>;
  renewResourceLock: (data: { key: string; ownerId: string; ttlMs: number }) => Promise<boolean>;
  releaseResourceLock: (data: { key: string; ownerId: string }) => Promise<boolean>;
}

export type LeaseOptions = {
  ttlMs?: number;
  waitMs?: number;
  pollMs?: number;
  indexBuildWaitMs?: number;
};

const LEASE_TTL_MS = 30_000;
const LEASE_WAIT_MS = 3_000;
const LEASE_POLL_MS = 50;

export function historyLeaseKey(user: string, conversationId: string, tenantId?: string): string {
  return 'message-delete:' + JSON.stringify([tenantId ?? null, user, conversationId]);
}

export async function withStoredLease<T>(
  deps: LeaseDeps,
  key: string,
  fn: (fence: () => Promise<void>) => Promise<T>,
  handlers: {
    busy: () => Error;
    unavailable: () => never;
    releaseFailure: (error: unknown) => void;
  },
  {
    ttlMs = LEASE_TTL_MS,
    waitMs = LEASE_WAIT_MS,
    pollMs = LEASE_POLL_MS,
    indexBuildWaitMs,
  }: LeaseOptions = {},
): Promise<T> {
  const lock = { key, ownerId: new Types.ObjectId().toString() };
  const deadline = Date.now() + waitMs;
  while (
    !(await deps
      .acquireResourceLock({
        ...lock,
        ttlMs,
        indexBuildWaitMs,
        readyWaitMs: Math.max(0, deadline - Date.now()),
      })
      .catch(handlers.unavailable))
  ) {
    if (Date.now() >= deadline) {
      throw handlers.busy();
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))),
    );
  }
  let lost = false;
  const renew = async () => {
    /** Only a definitive "not the holder" answer loses the lease; a transient error may be retried. */
    if (lost || !(await deps.renewResourceLock({ ...lock, ttlMs }).catch(handlers.unavailable))) {
      lost = true;
      throw handlers.busy();
    }
  };
  /** Keeps the lease alive through slow audit writes between fences. */
  const heartbeat = setInterval(() => void renew().catch(() => undefined), ttlMs / 3);
  try {
    return await fn(renew);
  } finally {
    clearInterval(heartbeat);
    await deps.releaseResourceLock(lock).catch(handlers.releaseFailure);
  }
}
