import { AsyncLocalStorage } from 'node:async_hooks';
import { getGenerationWrites } from '@librechat/data-schemas';

export type WorkspaceDispatchLease = {
  canDispatch: () => boolean;
  canDispatchDetached: () => boolean;
};

const workspaceDispatchLeases = new WeakMap<object, WorkspaceDispatchLease>();
const detachedDispatch = new AsyncLocalStorage<WorkspaceDispatchLease>();

/** Associate the dispatch guard with this exact async generation scope. */
export function bindWorkspaceDispatchLease(lease: WorkspaceDispatchLease): void {
  const scope = getGenerationWrites();
  if (scope == null) throw new Error('Generation write context is unavailable');
  workspaceDispatchLeases.set(scope, lease);
}

export function getWorkspaceDispatchLease(): WorkspaceDispatchLease | undefined {
  const detached = detachedDispatch.getStore();
  if (detached != null) return detached;
  const scope = getGenerationWrites();
  return scope == null ? undefined : workspaceDispatchLeases.get(scope);
}

export function canDispatchWorkspaceRequest(): boolean {
  return getWorkspaceDispatchLease()?.canDispatch() !== false;
}

/** Override only workspace dispatch; the child keeps its existing Mongo write context. */
export function withDetachedWorkspaceDispatch<T>(lease: WorkspaceDispatchLease, run: () => T): T {
  return detachedDispatch.run(lease, run);
}

/** The lease uses Redis time; its final deadline includes the self-abort grace. */
export const PROVIDER_LEASE_CLOCK_LUA: string = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
`;

/**
 * Expiration alone does not end a lease: only a successor that replaced the job (a new
 * `createdAt`) or a revoked paused segment does, and both are checked here atomically.
 * An owner that could not reach Redis for longer than its TTL therefore renews the same
 * lease when nothing acted on the expiry, and loses it when something did.
 */
export const RENEW_PROVIDER_LEASE_LUA: string =
  PROVIDER_LEASE_CLOCK_LUA +
  `
if redis.call('HGET', KEYS[1], 'createdAt') ~= ARGV[1] or
   redis.call('HGET', KEYS[1], 'providerExecutionId') ~= ARGV[2] or
   (redis.call('HGET', KEYS[1], 'providerLeaseToken') or '') ~= ARGV[3] or
   redis.call('HGET', KEYS[1], 'providerDrained') ~= '0' then return 0 end
if redis.call('HGET', KEYS[1], 'providerLeaseRevoked') == ARGV[2] then return 0 end
local expires = tonumber(redis.call('HGET', KEYS[1], 'providerLeaseExpiresAt'))
if not expires then return 0 end
local next = math.max(expires, now + tonumber(ARGV[4]))
redis.call('HSET', KEYS[1], 'providerLeaseExpiresAt', tostring(next))
return 1
`;

/**
 * With a token, the owner's Mongo writes are fenced, so a successor may replace the run once
 * the lease expired. An empty token is only a sign of life: the run may share its
 * conversation with others, whose writes the conversation's fence would reject, so nothing
 * may take its place because of an expired deadline.
 */
export type ProviderLease = { token: string; ttlMs: number; graceMs: number };
export type ProviderLeasePolicy = Pick<ProviderLease, 'ttlMs' | 'graceMs'>;

/**
 * Renews every third of the TTL until stopped. Only a renewal Redis answers with 0 means
 * the lease was lost, to a successor or a revoked pause, and stops local execution.
 *
 * A renewal that fails or stalls proves nothing about a successor, so a Redis outage does
 * not abort live generations: the owner keeps going and renews again, one renewal at a
 * time. A successor can only start once Redis is reachable and this lease has expired, and
 * it advances the Mongo write epoch before its provider starts, so the write fence rejects
 * every later save from this owner; the owner's next renewal then answers 0.
 */
export function monitorProviderLease({
  ttlMs,
  startedAt,
  renew,
  lost,
  unreachable,
  signal,
  completed,
}: {
  ttlMs: number;
  startedAt: number;
  renew: () => Promise<boolean>;
  lost: () => void;
  /** Called once per outage, when a renewal first fails after a success. */
  unreachable?: (error: unknown) => void;
  signal: AbortSignal;
  completed?: () => boolean;
}): WorkspaceDispatchLease & { stop: () => void; beginDrain: () => (marked: boolean) => void } {
  const interval = Math.max(1, Math.floor(ttlMs / 3));
  let stopped = false;
  let drain: { confirmed: boolean } | undefined;
  let reachable = true;
  // Start the local proof at send time, before Redis can establish its deadline.
  // A stalled heartbeat never extends the proof, even when its timer is late.
  let confirmedUntil = startedAt + ttlMs;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  const canDrain = () => !signal.aborted || completed?.() === true;
  const ownsLease = () => canDrain() && performance.now() < confirmedUntil;
  const canDispatch = () => !stopped && !signal.aborted && ownsLease();
  const stop = () => {
    stopped = true;
    clearTimeout(heartbeat);
    if (drain?.confirmed === false) drain = undefined;
  };
  const beginDrain = () => {
    if (stopped) return () => undefined;
    stop();
    if (!canDrain()) return () => undefined;
    // Stop parent submissions immediately. Children can detach only after a durable drain.
    const pending = { confirmed: false };
    drain = pending;
    return (marked: boolean) => {
      if (drain !== pending) return;
      // The exact Redis drain re-establishes ownership even after the local proof expires.
      if (marked && canDrain()) pending.confirmed = true;
      else drain = undefined;
    };
  };
  const schedule = (delay: number) => {
    heartbeat = setTimeout(beat, Math.max(0, delay));
    heartbeat.unref();
  };
  const beat = () => {
    const sentAt = performance.now();
    void renew().then(
      (ok) => {
        if (stopped) return;
        if (!ok) {
          stop();
          return lost();
        }
        reachable = true;
        confirmedUntil = sentAt + ttlMs;
        schedule(interval);
      },
      (error: unknown) => {
        if (stopped) return;
        if (reachable) unreachable?.(error);
        reachable = false;
        schedule(interval);
      },
    );
  };
  schedule(Math.min(interval, startedAt + ttlMs - performance.now()));
  return {
    stop,
    beginDrain,
    canDispatch,
    canDispatchDetached: () =>
      drain == null ? !stopped && ownsLease() : drain.confirmed || ownsLease(),
  };
}

/** Reserve space for resumed segments without changing the public generation id. */
export function generationWriteEpoch(createdAt: number): number {
  return createdAt * 1024;
}

export const EXPIRED_PAUSED_LEASE_LUA: string =
  PROVIDER_LEASE_CLOCK_LUA +
  `
if redis.call('HGET', KEYS[1], 'createdAt') ~= ARGV[1] or
   redis.call('HGET', KEYS[1], 'status') ~= 'requires_action' or
   redis.call('HGET', KEYS[1], 'providerExecutionId') ~= ARGV[2] or
   redis.call('HGET', KEYS[1], 'providerExecutionStartedId') ~= ARGV[2] or
   not redis.call('HGET', KEYS[1], 'providerLeaseToken') then return 0 end
local expires = tonumber(redis.call('HGET', KEYS[1], 'providerLeaseExpiresAt'))
local grace = tonumber(redis.call('HGET', KEYS[1], 'providerLeaseGraceMs'))
if not expires or not grace or now < expires + grace then return 0 end
redis.call('HSET', KEYS[1], 'providerLeaseRevoked', ARGV[2])
return 1
`;
