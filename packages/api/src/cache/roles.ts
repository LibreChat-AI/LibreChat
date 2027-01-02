import { randomUUID } from 'crypto';
import { logger } from '@librechat/data-schemas';
import { CacheKeys, roleCacheConfigSchema } from 'librechat-data-provider';
import type {
  CacheStore,
  RoleChangeCursor,
  RoleChangeSource,
  RoleChangeToken,
} from '@librechat/data-schemas';
import type { TCustomConfig } from 'librechat-data-provider';
import type { Keyv } from 'keyv';
import type { cacheConfig } from './cacheConfig';
import { getSafeErrorMetadata, getSafeErrorText } from '~/utils/errors';

const TRANSIENT_MAX_RETRY_MS = 10_000;
const PERSISTENT_RETRY_MS = 60_000;
/** Server rejections that will not clear on their own (standalone, unauthorized, unsupported). */
const PERSISTENT_CHANGE_STREAM_CODES = new Set([13, 20, 59, 115, 303, 40324, 40573]);
const ERROR_CODE_TEXT = /^[A-Za-z0-9_.-]{1,64}$/;

function errorCodeOf(error: unknown): number | string | undefined {
  if (error == null || typeof error !== 'object') {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = (error as { code?: unknown }).code;
    if (raw != null && typeof raw === 'object' && typeof raw.valueOf === 'function') {
      raw = raw.valueOf();
    }
  } catch {
    return undefined;
  }
  if (typeof raw === 'number' && Number.isInteger(raw)) {
    return raw;
  }
  return typeof raw === 'string' && ERROR_CODE_TEXT.test(raw) ? raw : undefined;
}

export function reportRoleCacheError(error: unknown): void {
  const code = errorCodeOf(error);
  const reason = getSafeErrorText(error).split(/\r?\n/, 1)[0].trim();
  logger.warn('[roleCache] Invalidation or caching failed; bounded expiry remains active:', {
    ...getSafeErrorMetadata(error),
    ...(code !== undefined && { code }),
    ...(reason && reason !== 'UnknownError' && { reason }),
  });
}

export function reportRoleCacheInvalidation(reason: 'connected' | 'change'): void {
  logger.info('[roleCache] Regional generation invalidated', { reason });
}

/** Redis deployments may still keep the role namespace in a local Map. */
export function shouldSweepMemoryCaches(
  config: Pick<typeof cacheConfig, 'CI' | 'USE_REDIS' | 'FORCED_IN_MEMORY_CACHE_NAMESPACES'>,
): boolean {
  return (
    !config.CI &&
    (!config.USE_REDIS || config.FORCED_IN_MEMORY_CACHE_NAMESPACES?.includes(CacheKeys.ROLES))
  );
}

const DEFAULT_ROLE_TTL = roleCacheConfigSchema.parse({}).ttlMs;

export interface RegionalRoleCache extends CacheStore {
  configure(ttlMs: number): void;
  invalidate(): Promise<void>;
}

/**
 * Namespace generations avoid delete/fill races without a key scan. Mutations rotate the
 * generation instead of publishing role values; only a read's captured snapshot can fill it.
 * Old entries expire, and a pre-invalidation read can only fill its now-unreachable generation.
 */
export function createRegionalRoleCache({
  cache,
  onError,
  now = Date.now,
}: {
  cache: Keyv;
  onError: (error: unknown) => void;
  now?: () => number;
}): RegionalRoleCache {
  let ttlMs = DEFAULT_ROLE_TTL;
  let strictMutationErrors = false;
  const generationKey = '__regional_role_generation';
  const bypass: CacheStore = {
    primaryReads: true,
    get: async () => undefined,
    set: async () => true,
  };

  async function invalidate(): Promise<void> {
    const written = await cache.set(generationKey, randomUUID(), 0);
    if (written === false) {
      throw new Error('Role cache generation update failed');
    }
  }

  async function snapshot(): Promise<CacheStore> {
    const lifetime = ttlMs;
    const startedAt = now();
    try {
      let generation = await cache.get(generationKey);
      if (typeof generation !== 'string') {
        generation = randomUUID();
        if ((await cache.set(generationKey, generation, 0)) === false) {
          throw new Error('Role cache generation initialization failed');
        }
      }
      const prefix = `regional:${generation}:`;
      return {
        primaryReads: true,
        get: async (key) => {
          try {
            return await cache.get(prefix + key);
          } catch (error) {
            onError(error);
            return undefined;
          }
        },
        set: async (key, value) => {
          // Count TTL from before the DB read, not from completion of a slow/stalled fill.
          const remaining = lifetime - (now() - startedAt);
          if (remaining <= 0) {
            return true;
          }
          try {
            return await cache.set(prefix + key, value, remaining);
          } catch (error) {
            onError(error);
            return false;
          }
        },
      };
    } catch (error) {
      onError(error);
      return bypass;
    }
  }

  function configure(value: number): void {
    if (!Number.isInteger(value) || value <= 0) {
      throw new RangeError('Role cache TTL must be a positive integer');
    }
    ttlMs = value;
    strictMutationErrors = true;
    // Enroll the underlying memory store in the expired-entry sweep.
    cache.opts.ttl = value;
  }

  // A mutation must never certify a no-op from Keyv or its Redis adapter.
  cache.throwOnErrors = true;
  const adapter = cache.opts.store;
  if (adapter && 'throwOnErrors' in adapter) {
    adapter.throwOnErrors = true;
  }
  cache.opts.ttl = DEFAULT_ROLE_TTL;

  async function mutate(key: string): Promise<boolean> {
    // Older replicas read unversioned keys from the same cache namespace.
    try {
      const results = await Promise.allSettled([cache.delete(key), invalidate()]);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
      return true;
    } catch (error) {
      if (strictMutationErrors) throw error;
      // The database mutation already committed. Preserve legacy callers'
      // error contract while the cached generation reaches its bounded TTL.
      onError(error);
      return false;
    }
  }

  return {
    configure,
    snapshot,
    invalidate,
    get: async (key) => (await snapshot()).get(key),
    set: mutate,
    delete: mutate,
    clear: async () => {
      await cache.clear();
      await invalidate();
    },
  };
}

/**
 * Each instance observes the durable DB change log and rotates its regional Redis namespace.
 * On every (re)connection, clear after establishing the cursor as well: missed/expired tokens
 * cannot leave persistent cached state behind. No durable checkpoint is needed across process
 * restarts because the entire reconstructable cache generation is discarded at startup.
 */
export async function startRoleCacheInvalidation({
  config,
  cache,
  open,
  onError,
  onInvalidate,
}: {
  config?: TCustomConfig['roleCache'];
  cache: RegionalRoleCache;
  open: RoleChangeSource;
  onError: (error: unknown) => void;
  onInvalidate?: (reason: 'connected' | 'change') => void;
}): Promise<() => Promise<void>> {
  if (!config?.enabled) {
    return async () => undefined;
  }
  const settings = roleCacheConfigSchema.parse(config);
  cache.configure(settings.ttlMs);
  // Do not serve pre-rollout keys, even when change streams are not enabled yet.
  try {
    await cache.invalidate();
  } catch (error) {
    onError(error);
  }
  if (!settings.changeStreamsEnabled) {
    return async () => undefined;
  }
  const transientCapMs = Math.max(settings.retryDelayMs, TRANSIENT_MAX_RETRY_MS);
  const persistentDelayMs = Math.max(settings.retryDelayMs, PERSISTENT_RETRY_MS);
  let closed = false;
  let retryAttempt = 0;
  let loggedPersistentCode: number | undefined;
  let cursor: RoleChangeCursor | undefined;
  let resumeAfter: RoleChangeToken | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;

  const run = async (): Promise<void> => {
    while (!closed) {
      let delay = settings.retryDelayMs;
      let inCacheWrite = false;
      try {
        cursor = open({ resumeAfter, maxAwaitTimeMs: settings.maxAwaitTimeMs });
        let established = false;
        while (!closed) {
          const event = await cursor.tryNext();
          if (closed) {
            break;
          }
          if (!established || event) {
            inCacheWrite = true;
            try {
              await cache.invalidate();
            } finally {
              inCacheWrite = false;
            }
            onInvalidate?.(event ? 'change' : 'connected');
            established = true;
            retryAttempt = 0;
            loggedPersistentCode = undefined;
          }
          if (event) {
            resumeAfter = event.token;
          }
        }
      } catch (error) {
        if (!closed) {
          const code = inCacheWrite ? undefined : errorCodeOf(error);
          if (typeof code === 'number' && PERSISTENT_CHANGE_STREAM_CODES.has(code)) {
            if (loggedPersistentCode !== code) {
              loggedPersistentCode = code;
              onError(error);
            }
            delay = persistentDelayMs;
            retryAttempt = 0;
          } else {
            onError(error);
            delay = Math.min(transientCapMs, settings.retryDelayMs * 2 ** retryAttempt);
            retryAttempt = Math.min(retryAttempt + 1, 30);
          }
          // Expired resume tokens recover by opening at the present and rotating the cache.
          resumeAfter = undefined;
        }
      } finally {
        try {
          await cursor?.close();
        } catch (error) {
          if (!closed) {
            onError(error);
          }
        }
        cursor = undefined;
      }
      if (!closed) {
        await new Promise<void>((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, delay);
          timer.unref?.();
        });
      }
    }
  };
  const running = run();
  return async () => {
    closed = true;
    clearTimeout(timer);
    wake?.();
    try {
      await cursor?.close();
    } finally {
      await running;
    }
  };
}
