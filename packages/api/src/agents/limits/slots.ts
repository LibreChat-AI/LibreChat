import type { RedisScriptClient } from '~/cache/redisScript';
import { evalScript } from '~/cache/redisScript';

export type RunSlotResult = { ok: true; held: number } | { ok: false; held: number };

/**
 * Leased slots per owner, one per run id. A lease that is not renewed expires on its own, so a
 * replica that dies while holding a slot frees it after one lease. Holding an id twice never
 * counts it twice.
 */
export interface RunSlots {
  /** Takes a slot for `id` unless `owner` already holds `max` other live ones. Renews an id already held. */
  acquire(owner: string, id: string, max: number, leaseMs: number): Promise<RunSlotResult>;
  /** Holds or renews `id` without the limit, for work that was admitted before. */
  adopt(owner: string, id: string, leaseMs: number): Promise<void>;
  /** Moves a held slot to another id, for a run that takes its durable id after admission. */
  transfer(owner: string, from: string, to: string, leaseMs: number): Promise<void>;
  release(owner: string, id: string): Promise<void>;
}

export interface CreateRunSlotsOptions {
  /** Shared across replicas when present; otherwise slots live in this process. */
  redisClient?: RedisScriptClient | null;
  /** Clock for the in-process store (tests). Redis uses its own clock so replicas agree. */
  now?: () => number;
}

const KEY_PREFIX = 'agent_run_slots:';

/** Server time in milliseconds, then drops expired leases. */
const PREAMBLE = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
`;

/** Keeps the set alive exactly as long as its longest lease. */
const EXPIRE = `
local last = redis.call('ZRANGE', KEYS[1], -1, -1, 'WITHSCORES')
if last[2] then
  redis.call('PEXPIRE', KEYS[1], math.max(1, tonumber(last[2]) - now))
end
`;

/** ARGV: id, max (-1 adopts without a limit), leaseMs. Returns {allowed, held}. */
const ACQUIRE_SCRIPT = `${PREAMBLE}
local held = redis.call('ZCARD', KEYS[1])
local max = tonumber(ARGV[2])
if max >= 0 and not redis.call('ZSCORE', KEYS[1], ARGV[1]) and held >= max then
  return {0, held}
end
local added = redis.call('ZADD', KEYS[1], now + tonumber(ARGV[3]), ARGV[1])
${EXPIRE}
return {1, held + added}
`;

/** ARGV: from, to, leaseMs. */
const TRANSFER_SCRIPT = `${PREAMBLE}
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[3]), ARGV[2])
${EXPIRE}
return 1
`;

const RELEASE_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
if redis.call('ZCARD', KEYS[1]) == 0 then
  redis.call('DEL', KEYS[1])
end
return 1
`;

function assertLease(leaseMs: number): void {
  if (!Number.isInteger(leaseMs) || leaseMs <= 0) {
    throw new RangeError(`leaseMs must be a positive integer, got ${leaseMs}`);
  }
}

function createRedisRunSlots(redisClient: RedisScriptClient): RunSlots {
  const key = (owner: string) => `${KEY_PREFIX}${owner}`;
  const acquire = async (owner: string, id: string, max: number, leaseMs: number) => {
    assertLease(leaseMs);
    const result = await evalScript(redisClient, ACQUIRE_SCRIPT, 1, key(owner), id, max, leaseMs);
    if (!Array.isArray(result)) {
      throw new Error('Run slot script returned an unexpected result');
    }
    const held = Number(result[1]);
    return Number(result[0]) === 1 ? { ok: true as const, held } : { ok: false as const, held };
  };
  return {
    acquire,
    async adopt(owner, id, leaseMs) {
      await acquire(owner, id, -1, leaseMs);
    },
    async transfer(owner, from, to, leaseMs) {
      assertLease(leaseMs);
      await evalScript(redisClient, TRANSFER_SCRIPT, 1, key(owner), from, to, leaseMs);
    },
    async release(owner, id) {
      await evalScript(redisClient, RELEASE_SCRIPT, 1, key(owner), id);
    },
  };
}

function createMemoryRunSlots(now: () => number): RunSlots {
  const owners = new Map<string, Map<string, number>>();
  const live = (owner: string): Map<string, number> => {
    const leases = owners.get(owner) ?? new Map<string, number>();
    const time = now();
    for (const [id, expiresAt] of leases) {
      if (expiresAt <= time) leases.delete(id);
    }
    return leases;
  };
  const store = (owner: string, leases: Map<string, number>) => {
    if (leases.size === 0) owners.delete(owner);
    else owners.set(owner, leases);
  };
  const acquire = async (owner: string, id: string, max: number, leaseMs: number) => {
    assertLease(leaseMs);
    const leases = live(owner);
    if (max >= 0 && !leases.has(id) && leases.size >= max) {
      store(owner, leases);
      return { ok: false as const, held: leases.size };
    }
    leases.set(id, now() + leaseMs);
    store(owner, leases);
    return { ok: true as const, held: leases.size };
  };
  return {
    acquire,
    async adopt(owner, id, leaseMs) {
      await acquire(owner, id, -1, leaseMs);
    },
    async transfer(owner, from, to, leaseMs) {
      assertLease(leaseMs);
      const leases = live(owner);
      leases.delete(from);
      leases.set(to, now() + leaseMs);
      store(owner, leases);
    },
    async release(owner, id) {
      const leases = live(owner);
      leases.delete(id);
      store(owner, leases);
    },
  };
}

export function createRunSlots({
  redisClient,
  now = Date.now,
}: CreateRunSlotsOptions = {}): RunSlots {
  return redisClient ? createRedisRunSlots(redisClient) : createMemoryRunSlots(now);
}
