/** The lease uses Redis time; its final deadline includes the self-abort grace. */
export const PROVIDER_LEASE_CLOCK_LUA: string = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
`;

/** No lease can be reacquired for the same execution after expiration. */
export const RENEW_PROVIDER_LEASE_LUA: string =
  PROVIDER_LEASE_CLOCK_LUA +
  `
if redis.call('HGET', KEYS[1], 'createdAt') ~= ARGV[1] or
   redis.call('HGET', KEYS[1], 'providerExecutionId') ~= ARGV[2] or
   redis.call('HGET', KEYS[1], 'providerLeaseToken') ~= ARGV[3] or
   redis.call('HGET', KEYS[1], 'providerDrained') ~= '0' then return 0 end
if redis.call('HGET', KEYS[1], 'providerLeaseRevoked') == ARGV[2] then return 0 end
local expires = tonumber(redis.call('HGET', KEYS[1], 'providerLeaseExpiresAt'))
if not expires or expires <= now then return 0 end
local next = math.max(expires, now + tonumber(ARGV[4]))
redis.call('HSET', KEYS[1], 'providerLeaseExpiresAt', tostring(next))
return 1
`;

export type ProviderLease = { token: string; ttlMs: number; graceMs: number };

/** Bound local execution even if a disconnected client never resolves its renewal. */
export function monitorProviderLease({
  ttlMs,
  startedAt,
  renew,
  lost,
}: {
  ttlMs: number;
  startedAt: number;
  renew: () => Promise<boolean>;
  lost: () => void;
}): () => void {
  let stopped = false;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    stopped = true;
    clearTimeout(heartbeat);
    clearTimeout(expiry);
  };
  const fail = () => {
    if (stopped) return;
    stop();
    lost();
  };
  const arm = (sentAt: number) => {
    const remaining = sentAt + ttlMs - performance.now();
    if (remaining <= 0) return fail();
    clearTimeout(expiry);
    expiry = setTimeout(fail, remaining);
    expiry.unref();
    heartbeat = setTimeout(
      () => {
        const sent = performance.now();
        void renew().then((ok) => {
          if (stopped) return;
          if (!ok || performance.now() >= sentAt + ttlMs) return fail();
          arm(sent);
        }, fail);
      },
      Math.min(Math.max(1, Math.floor(ttlMs / 3)), remaining),
    );
    heartbeat.unref();
  };
  arm(startedAt);
  return stop;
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
