// eslint-disable-next-line @typescript-eslint/no-require-imports
const KeyvRedis = require('@keyv/redis').default as typeof import('@keyv/redis').default;
import type { Keyv } from 'keyv';
import type { TitleMarker, TitleMarkers } from './task';
import { handleKeyvRedisError, runKeyvRedisScript } from '~/cache/redisClients';
import { observeRedisOperation } from '~/cache/redisTelemetry';

/** Atomically claims a Keyv-serialized title marker when absent or already expired. */
export const CLAIM_TITLE_MARKER_LUA = `local raw = redis.call('GET', KEYS[1])
if raw then
  local ok, d = pcall(cjson.decode, raw)
  if not ok or type(d) ~= 'table' then return 0 end
  local aliveKey = d.expires == nil or type(d.expires) ~= 'number' or d.expires > tonumber(ARGV[3])
  local aliveMarker = type(d.value) == 'table' and type(d.value.expiresAt) == 'number' and d.value.expiresAt > tonumber(ARGV[3])
  if aliveKey and aliveMarker then return 0 end
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', tonumber(ARGV[2]))
return 1`;

function isLiveKeyvMarker(raw: unknown, now: number): boolean {
  let entry = raw;
  if (typeof raw === 'string') {
    try {
      entry = JSON.parse(raw);
    } catch {
      return true;
    }
  }
  if (entry == null || typeof entry !== 'object') return true;
  const { expires, value } = entry as { expires?: unknown; value?: { expiresAt?: unknown } };
  return (
    (typeof expires !== 'number' || expires > now) &&
    typeof value?.expiresAt === 'number' &&
    value.expiresAt > now
  );
}

/** Wraps a Keyv namespace (`Map` or `KeyvRedis`) with an atomic compare-and-claim for title markers. */
export function createKeyvTitleMarkers(getCache: () => Keyv): TitleMarkers {
  return {
    get: (key) => getCache().get(key),
    set: (key, marker, ttl) => getCache().set(key, marker, ttl),
    delete: (key) => getCache().delete(key),
    claim: async (key, marker, ttl) => {
      const cache = getCache();
      const prefixed =
        cache.useKeyPrefix && cache.namespace && !key.startsWith(`${cache.namespace}:`)
          ? `${cache.namespace}:${key}`
          : key;
      const now = Date.now();
      const serialized = await cache.serializeData({ value: marker, expires: now + ttl });
      const { store } = cache;
      if (store instanceof Map) {
        if (store.has(prefixed) && isLiveKeyvMarker(store.get(prefixed), now)) return false;
        store.set(prefixed, serialized);
        return true;
      }
      if (store instanceof KeyvRedis) {
        const client = await store.getClient();
        const redisKey = store.createKeyPrefix(prefixed, store.namespace);
        const payload = typeof serialized === 'string' ? serialized : JSON.stringify(serialized);
        try {
          const claimed = await observeRedisOperation('keyv', cache.namespace ?? '', 'claim', () =>
            runKeyvRedisScript(
              client as Parameters<typeof runKeyvRedisScript>[0],
              CLAIM_TITLE_MARKER_LUA,
              {
                keys: [redisKey],
                arguments: [payload, String(ttl), String(now)],
              },
            ),
          );
          return Number(claimed) === 1;
        } catch (error) {
          cache.emit('error', error);
          handleKeyvRedisError(error);
          throw error;
        }
      }
      const existing = await cache.get<TitleMarker>(key);
      return (
        (existing == null || existing.expiresAt <= now) &&
        (await cache.set(key, marker, ttl)) !== false
      );
    },
  };
}
