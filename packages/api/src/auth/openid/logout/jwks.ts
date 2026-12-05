import jwksRsa from 'jwks-rsa';
import type { Agent } from 'http';
import type { LogoutTokenKeyResolver } from './token';
import { createMemoizedConfigLoader } from '../providerSession/config';
import { LogoutKeyDeferredError } from './token';

export interface LogoutJwksClientDeps {
  /** The already-discovered `jwks_uri` (from the OpenID client's own metadata); this factory
   *  only builds the key-set cache around it. */
  getJwksUri: () => string;
  /** How long a fetched key set answers every `kid` before the next fetch, evaluated at
   *  client-build time; the caller owns `OPENID_JWKS_URL_CACHE_TIME` and its default. */
  getCacheMaxAgeMs: () => number;
  /** Shortest time between two fetches (`jwksRefetchIntervalMs`), evaluated at client-build
   *  time. An unknown `kid` fetches the set again once this much time has passed since the last
   *  fetch, and the cache age is never shorter than this. */
  getRefetchIntervalMs: () => Promise<number>;
  /** Resolves the proxy agent for the JWKS request, if any; the caller owns the process-wide
   *  proxy configuration this depends on. */
  getRequestAgent?: (uri: string) => Agent | undefined;
  now?: () => number;
}

interface LogoutJwksClient {
  client: jwksRsa.JwksClient;
  cacheMaxAgeMs: number;
  refetchIntervalMs: number;
}

/** The client fetches on every call; `createLogoutJwksKeyResolver` owns the cache. */
async function buildLogoutJwksClient(deps: LogoutJwksClientDeps): Promise<LogoutJwksClient> {
  const jwksUri = deps.getJwksUri();
  const refetchIntervalMs = await deps.getRefetchIntervalMs();
  const options: jwksRsa.Options = { jwksUri, cache: false };
  const requestAgent = deps.getRequestAgent?.(jwksUri);
  if (requestAgent) {
    options.requestAgent = requestAgent;
  }
  return {
    client: jwksRsa(options),
    cacheMaxAgeMs: Math.max(deps.getCacheMaxAgeMs(), refetchIntervalMs),
    refetchIntervalMs,
  };
}

/** Same selection as `JwksClient.getSigningKey`: without a `kid`, only a single-key set matches. */
function findSigningKey(
  keys: jwksRsa.SigningKey[],
  kid: string | undefined,
): jwksRsa.SigningKey | undefined {
  if (kid === undefined) {
    return keys.length === 1 ? keys[0] : undefined;
  }
  return keys.find((key) => key.kid === kid);
}

/** Builds a `LogoutTokenKeyResolver` that caches the whole key set. While the set is newer than
 *  the cache age, it answers every known `kid` with no fetch. An unknown `kid` fetches the set
 *  again only when the last fetch is older than the refetch interval; otherwise it rejects with
 *  `LogoutKeyDeferredError`, because a key rotated after that fetch is not in the set. Only a
 *  `kid` that is missing from a set fetched for this lookup rejects with
 *  `SigningKeyNotFoundError`. So a key rotation is found by the first token signed with the new
 *  key after the interval, and tokens with random `kid` values cause at most one fetch per
 *  refetch interval. A failed fetch or client build is not cached, so the next call retries. */
export function createLogoutJwksKeyResolver(deps: LogoutJwksClientDeps): LogoutTokenKeyResolver {
  const now = deps.now ?? Date.now;
  const getClient = createMemoizedConfigLoader(() => buildLogoutJwksClient(deps));
  let keySet: { keys: jwksRsa.SigningKey[]; fetchedAt: number } | null = null;
  let pendingFetch: Promise<jwksRsa.SigningKey[]> | null = null;

  /** Joins a fetch already in progress, so concurrent callers share one request. */
  function fetchKeySet(client: jwksRsa.JwksClient): Promise<jwksRsa.SigningKey[]> {
    if (!pendingFetch) {
      pendingFetch = client
        .getSigningKeys()
        .then((keys) => {
          keySet = { keys, fetchedAt: now() };
          return keys;
        })
        .finally(() => {
          pendingFetch = null;
        });
    }
    return pendingFetch;
  }

  return async (kid) => {
    const { client, cacheMaxAgeMs, refetchIntervalMs } = await getClient();
    const cached = keySet && now() - keySet.fetchedAt < cacheMaxAgeMs ? keySet : null;
    const known = cached ? findSigningKey(cached.keys, kid) : undefined;
    if (known) {
      return known.getPublicKey();
    }
    if (cached && now() - cached.fetchedAt < refetchIntervalMs) {
      throw new LogoutKeyDeferredError(kid);
    }
    const key = findSigningKey(await fetchKeySet(client), kid);
    if (!key) {
      throw new jwksRsa.SigningKeyNotFoundError(
        `Unable to find a signing key that matches '${kid}'`,
      );
    }
    return key.getPublicKey();
  };
}
