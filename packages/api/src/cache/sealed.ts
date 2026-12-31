import { Keyv } from 'keyv';
import { logger } from '@librechat/data-schemas';
import type { Sealer } from '~/crypto/sealer';
import { getSafeErrorMetadata } from '~/utils/errors';
import { consumeCacheEntry } from './consume';

/** What users of a cache of credentials call. */
export type SealedCache = Pick<Keyv, 'get' | 'set' | 'delete' | 'clear'>;

/** A value that cannot be opened is as good as none. */
async function openValue(sealed: unknown, sealer: Sealer): Promise<unknown> {
  if (typeof sealed !== 'string') return undefined;
  try {
    return JSON.parse(await sealer.open(sealed));
  } catch (error) {
    logger.warn('[Cache] A sealed value cannot be opened', getSafeErrorMetadata(error));
    return undefined;
  }
}

/** Every value is sealed on its way in. */
export function sealCache(cache: SealedCache, sealer: Sealer): SealedCache {
  return {
    get: async (key: string) => {
      const sealed: unknown = await cache.get(key);
      return openValue(sealed, sealer);
    },
    set: async (key: string, value: unknown, ttl?: number) =>
      cache.set(key, await sealer.seal(JSON.stringify(value)), ttl),
    delete: (key: string) => cache.delete(key),
    clear: () => cache.clear(),
  } as SealedCache;
}

export interface CredentialCacheDependencies {
  create: (namespace: string, ttl: number) => Keyv;
  /** Whether other processes can read what a cache with this name holds. */
  isShared: (namespace: string) => boolean;
  sealer?: Sealer;
}

/** The store below a cache of credentials, before anything seals what goes into it. */
export function credentialStore(
  namespace: string,
  ttl: number,
  { create, isShared, sealer }: CredentialCacheDependencies,
): Keyv {
  if (!isShared(namespace)) return create(namespace, ttl);
  if (!sealer) return new Keyv({ namespace, ttl });
  return create(`${namespace}_SEALED`, ttl);
}

/**
 * A cache of credentials. Where it is shared its values are sealed, under a name of their own: a
 * server that does not seal goes on with the old name and never reads a value it cannot use. A
 * process without the key, as the one that executes runs, keeps them in its own memory.
 */
export function credentialCache(
  namespace: string,
  ttl: number,
  deps: CredentialCacheDependencies,
): SealedCache {
  const store = credentialStore(namespace, ttl, deps);
  return deps.sealer && deps.isShared(namespace) ? sealCache(store, deps.sealer) : store;
}

/** Credentials that are given out once. */
export interface OnceCache<T> {
  set(key: string, value: T, ttl: number): Promise<boolean>;
  /** Looks without using it up. */
  get(key: string): Promise<T | undefined>;
  /** Reads and removes in one step, so only one of several callers gets the value. */
  take(key: string): Promise<T | undefined>;
}

export function onceCache<T>(store: Keyv, sealer?: Sealer): OnceCache<T> {
  const cache = sealer ? sealCache(store, sealer) : store;
  return {
    set: (key, value, ttl) => cache.set(key, value, ttl),
    get: (key) => cache.get<T>(key),
    take: async (key) => {
      const entry = await consumeCacheEntry<unknown>(store, key);
      if (!entry) return undefined;
      const taken = sealer ? await openValue(entry.value, sealer) : entry.value;
      return taken as T | undefined;
    },
  };
}
