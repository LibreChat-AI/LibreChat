import type { RedisScriptClient } from '~/cache/redisScript';
import { evalScript } from '~/cache/redisScript';

export type RunSlotResult = { ok: true; held: number } | { ok: false; held: number };

/** Holder of a slot whose run waits in a queue for a worker; the worker takes it over. */
export const QUEUED_HOLDER = 'queued';

/**
 * Leased run slots per owner. A slot is one run id, counted once however many holders lease it: a
 * request, the queue a background run waits in, the worker executing it, a duplicate of that
 * worker. Each holder frees only its own lease, and a slot frees once its last holder does. A
 * lease that is not renewed expires on its own, so a replica that dies while holding one frees it
 * after one lease.
 */
export interface RunSlots {
  /**
   * Leases `id` for `holder` unless `owner` already holds `max` other live slots, and takes over
   * the queue's lease of it. Renews a lease already held.
   */
  acquire(
    owner: string,
    id: string,
    holder: string,
    max: number,
    leaseMs: number,
  ): Promise<RunSlotResult>;
  /** Leases or renews `id` without the limit, for work that was admitted before. */
  adopt(owner: string, id: string, holder: string, leaseMs: number): Promise<void>;
  /**
   * Hands `holder`'s lease of `from` to the queue as a lease of `to`, for a run that takes its
   * durable id after admission. When `to` is already held, or was released less than one lease
   * ago because its run finished first, `from` is only freed.
   */
  transfer(owner: string, from: string, holder: string, to: string, leaseMs: number): Promise<void>;
  /**
   * Frees `holder`'s lease of `id`. With `markMs`, a slot freed by its last holder stays marked
   * released that long, so a late `transfer` to it does not hold it again.
   */
  release(owner: string, id: string, holder: string, markMs?: number): Promise<void>;
  /** How many live slots `owner` holds now. */
  count(owner: string): Promise<number>;
}

export interface CreateRunSlotsOptions {
  /** Shared across replicas when present; otherwise slots live in this process. */
  redisClient?: RedisScriptClient | null;
  /** Clock for the in-process store (tests). Redis uses its own clock so replicas agree. */
  now?: () => number;
}

const KEY_PREFIX = 'agent_run_slots:';
/** Holder name of a release mark; never a holder token, which callers draw at random. */
const RELEASED = '~released';
const SEPARATOR = '\n';
/** The separator as a Lua string escape, since scripts are compiled from source text. */
const LUA_SEPARATOR = '\\n';

/**
 * Server time in milliseconds, then drops expired leases and indexes the live ones:
 * `holders[id]` counts an id's leases, `marked[id]` flags a release mark, `held` counts slots.
 */
const PREAMBLE = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
local holders, marked, held = {}, {}, 0
for _, member in ipairs(redis.call('ZRANGE', KEYS[1], 0, -1)) do
  local at = string.find(member, '${LUA_SEPARATOR}', 1, true)
  local id, holder = member, ''
  if at then id, holder = string.sub(member, 1, at - 1), string.sub(member, at + 1) end
  if holder == '${RELEASED}' then
    marked[id] = true
  else
    if not holders[id] then held = held + 1 end
    holders[id] = (holders[id] or 0) + 1
  end
end
local function member(id, holder) return id .. '${LUA_SEPARATOR}' .. holder end
`;

/** Keeps the set alive exactly as long as its longest lease, and drops it once empty. */
const EXPIRE = `
local last = redis.call('ZRANGE', KEYS[1], -1, -1, 'WITHSCORES')
if last[2] then
  redis.call('PEXPIRE', KEYS[1], math.max(1, tonumber(last[2]) - now))
end
`;

/** ARGV: id, holder, max (-1 adopts without a limit), leaseMs. Returns {allowed, held}. */
const ACQUIRE_SCRIPT = `${PREAMBLE}
local id, holder, max = ARGV[1], ARGV[2], tonumber(ARGV[3])
if max >= 0 and not holders[id] and held >= max then
  return {0, held}
end
if holder ~= '${QUEUED_HOLDER}' then
  redis.call('ZREM', KEYS[1], member(id, '${QUEUED_HOLDER}'))
end
redis.call('ZREM', KEYS[1], member(id, '${RELEASED}'))
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[4]), member(id, holder))
${EXPIRE}
if holders[id] then return {1, held} end
return {1, held + 1}
`;

/** ARGV: from, holder, to, leaseMs. */
const TRANSFER_SCRIPT = `${PREAMBLE}
local to = ARGV[3]
redis.call('ZREM', KEYS[1], member(ARGV[1], ARGV[2]))
if not holders[to] and not marked[to] then
  redis.call('ZADD', KEYS[1], now + tonumber(ARGV[4]), member(to, '${QUEUED_HOLDER}'))
end
${EXPIRE}
if redis.call('ZCARD', KEYS[1]) == 0 then redis.call('DEL', KEYS[1]) end
return 1
`;

/** ARGV: id, holder, markMs (0 leaves no mark). */
const RELEASE_SCRIPT = `${PREAMBLE}
local id = ARGV[1]
local removed = redis.call('ZREM', KEYS[1], member(id, ARGV[2]))
local mark = tonumber(ARGV[3])
if mark > 0 and (holders[id] or 0) - removed <= 0 then
  redis.call('ZADD', KEYS[1], now + mark, member(id, '${RELEASED}'))
end
${EXPIRE}
if redis.call('ZCARD', KEYS[1]) == 0 then redis.call('DEL', KEYS[1]) end
return 1
`;

/** Returns the live slots. */
const COUNT_SCRIPT = `${PREAMBLE}
return held
`;

function assertLease(leaseMs: number): void {
  if (!Number.isInteger(leaseMs) || leaseMs <= 0) {
    throw new RangeError(`leaseMs must be a positive integer, got ${leaseMs}`);
  }
}

function assertHolder(holder: string): void {
  if (holder === '' || holder === RELEASED || holder.includes(SEPARATOR)) {
    throw new RangeError('A slot holder must be a non-empty token without line breaks');
  }
}

function assertId(id: string): void {
  if (id.includes(SEPARATOR)) throw new RangeError('A slot id must not contain line breaks');
}

function createRedisRunSlots(redisClient: RedisScriptClient): RunSlots {
  const key = (owner: string) => `${KEY_PREFIX}${owner}`;
  const acquire = async (
    owner: string,
    id: string,
    holder: string,
    max: number,
    leaseMs: number,
  ) => {
    assertLease(leaseMs);
    assertId(id);
    assertHolder(holder);
    const result = await evalScript(
      redisClient,
      ACQUIRE_SCRIPT,
      1,
      key(owner),
      id,
      holder,
      max,
      leaseMs,
    );
    if (!Array.isArray(result)) {
      throw new Error('Run slot script returned an unexpected result');
    }
    const held = Number(result[1]);
    return Number(result[0]) === 1 ? { ok: true as const, held } : { ok: false as const, held };
  };
  return {
    acquire,
    async adopt(owner, id, holder, leaseMs) {
      await acquire(owner, id, holder, -1, leaseMs);
    },
    async transfer(owner, from, holder, to, leaseMs) {
      assertLease(leaseMs);
      assertId(to);
      await evalScript(redisClient, TRANSFER_SCRIPT, 1, key(owner), from, holder, to, leaseMs);
    },
    async release(owner, id, holder, markMs = 0) {
      await evalScript(redisClient, RELEASE_SCRIPT, 1, key(owner), id, holder, markMs);
    },
    async count(owner) {
      return Number(await evalScript(redisClient, COUNT_SCRIPT, 1, key(owner)));
    },
  };
}

interface Slot {
  /** Lease expiry per holder. */
  holders: Map<string, number>;
  /** When the release mark lapses, if the slot carries one. */
  released?: number;
}

function createMemoryRunSlots(now: () => number): RunSlots {
  const owners = new Map<string, Map<string, Slot>>();
  /** The owner's slots with expired leases and marks dropped. */
  const live = (owner: string): Map<string, Slot> => {
    const slots = owners.get(owner) ?? new Map<string, Slot>();
    const time = now();
    for (const [id, slot] of slots) {
      for (const [holder, expiresAt] of slot.holders) {
        if (expiresAt <= time) slot.holders.delete(holder);
      }
      if (slot.released != null && slot.released <= time) slot.released = undefined;
      if (slot.holders.size === 0 && slot.released == null) slots.delete(id);
    }
    return slots;
  };
  const held = (slots: Map<string, Slot>) =>
    [...slots.values()].filter((slot) => slot.holders.size > 0).length;
  const store = (owner: string, slots: Map<string, Slot>) => {
    for (const [id, slot] of slots) {
      if (slot.holders.size === 0 && slot.released == null) slots.delete(id);
    }
    if (slots.size === 0) owners.delete(owner);
    else owners.set(owner, slots);
  };
  const slotOf = (slots: Map<string, Slot>, id: string): Slot => {
    const slot = slots.get(id) ?? { holders: new Map<string, number>() };
    slots.set(id, slot);
    return slot;
  };
  const acquire = async (
    owner: string,
    id: string,
    holder: string,
    max: number,
    leaseMs: number,
  ) => {
    assertLease(leaseMs);
    assertId(id);
    assertHolder(holder);
    const slots = live(owner);
    const count = held(slots);
    const holding = (slots.get(id)?.holders.size ?? 0) > 0;
    if (max >= 0 && !holding && count >= max) {
      store(owner, slots);
      return { ok: false as const, held: count };
    }
    const slot = slotOf(slots, id);
    if (holder !== QUEUED_HOLDER) slot.holders.delete(QUEUED_HOLDER);
    slot.released = undefined;
    slot.holders.set(holder, now() + leaseMs);
    store(owner, slots);
    return { ok: true as const, held: holding ? count : count + 1 };
  };
  return {
    acquire,
    async adopt(owner, id, holder, leaseMs) {
      await acquire(owner, id, holder, -1, leaseMs);
    },
    async transfer(owner, from, holder, to, leaseMs) {
      assertLease(leaseMs);
      assertId(to);
      const slots = live(owner);
      slots.get(from)?.holders.delete(holder);
      const target = slots.get(to);
      if ((target?.holders.size ?? 0) === 0 && target?.released == null) {
        slotOf(slots, to).holders.set(QUEUED_HOLDER, now() + leaseMs);
      }
      store(owner, slots);
    },
    async release(owner, id, holder, markMs = 0) {
      const slots = live(owner);
      const slot = slots.get(id);
      slot?.holders.delete(holder);
      if (markMs > 0 && (slot?.holders.size ?? 0) === 0) {
        slotOf(slots, id).released = now() + markMs;
      }
      store(owner, slots);
    },
    async count(owner) {
      return held(live(owner));
    },
  };
}

export function createRunSlots({
  redisClient,
  now = Date.now,
}: CreateRunSlotsOptions = {}): RunSlots {
  return redisClient ? createRedisRunSlots(redisClient) : createMemoryRunSlots(now);
}
