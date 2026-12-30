import { Keyv } from 'keyv';
import { logger } from '@librechat/data-schemas';
import type { Sealer } from '~/crypto/sealer';
import { getSafeErrorMetadata } from '~/utils/errors';

/** What users of a cache of credentials call. */
export type SealedCache = Pick<Keyv, 'get' | 'set' | 'delete' | 'clear'>;

/** Every value is sealed on its way in. One that cannot be opened is as good as none. */
export function sealCache(cache: SealedCache, sealer: Sealer): SealedCache {
  return {
    get: async (key: string) => {
      const sealed: unknown = await cache.get(key);
      if (typeof sealed !== 'string') return undefined;
      try {
        return JSON.parse(await sealer.open(sealed));
      } catch (error) {
        logger.warn('[Cache] A sealed value cannot be opened', getSafeErrorMetadata(error));
        return undefined;
      }
    },
    set: async (key: string, value: unknown, ttl?: number) =>
      cache.set(key, await sealer.seal(JSON.stringify(value)), ttl),
    delete: (key: string) => cache.delete(key),
    clear: () => cache.clear(),
  } as SealedCache;
}

export interface CredentialCacheDependencies {
  create: (namespace: string, ttl: number) => SealedCache;
  /** Whether other processes can read what a cache with this name holds. */
  isShared: (namespace: string) => boolean;
  sealer?: Sealer;
}

/**
 * A cache of credentials. Where it is shared its values are sealed, under a name of their own: a
 * server that does not seal goes on with the old name and never reads a value it cannot use. A
 * process without the key, as the one that executes runs, keeps them in its own memory.
 */
export function credentialCache(
  namespace: string,
  ttl: number,
  { create, isShared, sealer }: CredentialCacheDependencies,
): SealedCache {
  if (!isShared(namespace)) return create(namespace, ttl);
  if (!sealer) return new Keyv({ namespace, ttl });
  return sealCache(create(`${namespace}_SEALED`, ttl), sealer);
}
