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

const MAX_RETRY_DELAY_MS = 60_000;

const TRANSIENT_ERROR_LABELS = new Set([
  'ResumableChangeStreamError',
  'RetryableError',
  'RetryableWriteError',
  'ResetPool',
]);

const PERMANENT_CHANGE_STREAM_CODES = new Map<number, string>([
  [40573, 'change streams require a replica set'],
  [13, 'database user is not authorized for change streams'],
  [59, 'change streams command is not supported by the database'],
  [115, 'change streams are not supported by the database'],
  [303, 'change streams are not supported by the database'],
  [40324, 'change streams stage is not supported by the database'],
  [20, 'change streams are not allowed on this database topology'],
]);

const PERMANENT_CHANGE_STREAM_CODE_NAMES = new Map<string, string>([
  ['Location40573', 'change streams require a replica set'],
  ['Unauthorized', 'database user is not authorized for change streams'],
  ['CommandNotFound', 'change streams command is not supported by the database'],
  ['CommandNotSupported', 'change streams are not supported by the database'],
  ['IllegalOperation', 'change streams are not allowed on this database topology'],
]);

const PERMANENT_CHANGE_STREAM_MESSAGES: ReadonlyArray<[RegExp, string]> = [
  [
    /\$changeStream stage is only supported on replica sets/i,
    'change streams require a replica set',
  ],
  [/change streams? (?:are|is) not enabled/i, 'change streams are not enabled on the database'],
  [
    /change streams? (?:are|is) (?:not supported|unsupported)/i,
    'change streams are not supported by the database',
  ],
  [
    /unrecognized pipeline stage name.*\$changeStream/i,
    'change streams stage is not supported by the database',
  ],
  [
    /not authorized on .* to execute command.*changeStream/i,
    'database user is not authorized for change streams',
  ],
];

export interface RoleCacheErrorContext {
  permanent?: boolean;
  reason?: string;
  ttlMs?: number;
}

function readNumericCode(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? value : undefined;
  }
  if (value != null && typeof value === 'object' && 'valueOf' in value) {
    const primitive = Number(value.valueOf());
    return Number.isInteger(primitive) ? primitive : undefined;
  }
  return undefined;
}

function describeRoleCacheError(error: unknown): Record<string, unknown> {
  const details: Record<string, unknown> = { ...getSafeErrorMetadata(error) };
  if (error == null || typeof error !== 'object') {
    return details;
  }
  const { name, code, codeName, message } = error as {
    name?: unknown;
    code?: unknown;
    codeName?: unknown;
    message?: unknown;
  };
  if (typeof name === 'string' && name.length > 0 && name !== 'Error') {
    details.name = name;
  }
  const numericCode = readNumericCode(code);
  if (numericCode !== undefined) {
    details.code = numericCode;
  } else if (typeof code === 'string' && code.length > 0) {
    details.code = code;
  }
  if (typeof codeName === 'string' && codeName.length > 0) {
    details.codeName = codeName;
  }
  if (typeof message === 'string' && message.length > 0) {
    const firstLine = message.split(/\r?\n/, 1)[0].trim();
    if (firstLine.length > 0) {
      details.reason = getSafeErrorText(firstLine);
    }
  }
  return details;
}

function permanentChangeStreamReason(error: unknown): string | undefined {
  if (error == null || typeof error !== 'object') {
    return undefined;
  }
  const candidate = error as {
    code?: unknown;
    codeName?: unknown;
    message?: unknown;
    errorLabels?: unknown;
    hasErrorLabel?: (label: string) => boolean;
  };
  if (typeof candidate.hasErrorLabel === 'function') {
    for (const label of TRANSIENT_ERROR_LABELS) {
      if (candidate.hasErrorLabel(label)) {
        return undefined;
      }
    }
  } else if (Array.isArray(candidate.errorLabels)) {
    for (const label of candidate.errorLabels) {
      if (typeof label === 'string' && TRANSIENT_ERROR_LABELS.has(label)) {
        return undefined;
      }
    }
  }
  const numericCode = readNumericCode(candidate.code);
  if (numericCode !== undefined) {
    const byCode = PERMANENT_CHANGE_STREAM_CODES.get(numericCode);
    if (byCode) {
      return byCode;
    }
  }
  if (typeof candidate.codeName === 'string') {
    const byName = PERMANENT_CHANGE_STREAM_CODE_NAMES.get(candidate.codeName);
    if (byName) {
      return byName;
    }
  }
  if (typeof candidate.message === 'string') {
    for (const [pattern, reason] of PERMANENT_CHANGE_STREAM_MESSAGES) {
      if (pattern.test(candidate.message)) {
        return reason;
      }
    }
  }
  return undefined;
}

export function reportRoleCacheError(error: unknown, context?: RoleCacheErrorContext): void {
  const details = describeRoleCacheError(error);
  if (context?.permanent) {
    logger.warn(
      `[roleCache] Change stream watcher stopped (${context.reason ?? details.reason ?? 'unsupported'}); bounded TTL expiry (${context.ttlMs ?? DEFAULT_ROLE_TTL}ms) remains active.`,
      details,
    );
    return;
  }
  logger.warn(
    '[roleCache] Invalidation or caching failed; bounded expiry remains active:',
    details,
  );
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
  onError: (error: unknown, context?: RoleCacheErrorContext) => void;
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
  const maxRetryDelayMs = Math.max(settings.retryDelayMs, MAX_RETRY_DELAY_MS);
  let closed = false;
  let retryAttempt = 0;
  let cursor: RoleChangeCursor | undefined;
  let resumeAfter: RoleChangeToken | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;

  const run = async (): Promise<void> => {
    while (!closed) {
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
          }
          if (event) {
            resumeAfter = event.token;
          }
        }
      } catch (error) {
        if (!closed) {
          const permanent = inCacheWrite ? undefined : permanentChangeStreamReason(error);
          if (permanent) {
            closed = true;
            onError(error, { permanent: true, reason: permanent, ttlMs: settings.ttlMs });
          } else {
            onError(error);
            // Expired resume tokens recover by opening at the present and rotating the cache.
            resumeAfter = undefined;
          }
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
        const delay = Math.min(maxRetryDelayMs, settings.retryDelayMs * 2 ** retryAttempt);
        retryAttempt = Math.min(retryAttempt + 1, 30);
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
