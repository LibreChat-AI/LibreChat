import jwksRsa from 'jwks-rsa';
import type { Agent } from 'http';
import type { LogoutTokenKeyResolver } from './token';
import { createMemoizedConfigLoader } from '../providerSession/config';

export interface LogoutJwksClientDeps {
  /** The already-discovered `jwks_uri` (from the OpenID client's own metadata); this factory
   *  only builds the key-set cache around it. */
  getJwksUri: () => string;
  /** How long a fetched key set answers every `kid` before the next fetch, evaluated at
   *  client-build time; the caller owns `OPENID_JWKS_URL_CACHE_TIME` and its default. */
  getCacheMaxAgeMs: () => number;
  /** Shortest time between two fetches (`jwksRefetchIntervalMs`), evaluated at client-build
   *  time. An unknown `kid` within this time of the last fetch waits for the rest of it, then
   *  fetches the set again; the cache age is never shorter than this. */
  getRefetchIntervalMs: () => Promise<number>;
  /** Resolves the proxy agent for the JWKS request, if any; the caller owns the process-wide
   *  proxy configuration this depends on. */
  getRequestAgent?: (uri: string) => Agent | undefined;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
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
 *  again; within the refetch interval of the last fetch, it first waits for the rest of the
 *  interval, and all lookups that wait share the one fetch that follows. So a key rotated just
 *  after a fetch is found with a delay shorter than the interval, and tokens with random `kid`
 *  values cause at most one fetch per interval. Only a `kid` that is missing from a set fetched
 *  for this lookup rejects with `SigningKeyNotFoundError`. A failed fetch or client build is not
 *  cached, so the next call retries. */
export function createLogoutJwksKeyResolver(deps: LogoutJwksClientDeps): LogoutTokenKeyResolver {
  const now = deps.now ?? Date.now;
  const wait =
    deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const getClient = createMemoizedConfigLoader(() => buildLogoutJwksClient(deps));
  let keySet: { keys: jwksRsa.SigningKey[]; fetchedAt: number } | null = null;
  let pendingFetch: Promise<jwksRsa.SigningKey[]> | null = null;
  let deferredFetch: Promise<jwksRsa.SigningKey[]> | null = null;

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

  /** Joins the fetch scheduled for the end of the refetch interval, so it starts after every
   *  lookup that waits for it arrived. */
  function fetchKeySetAfter(
    delayMs: number,
    client: jwksRsa.JwksClient,
  ): Promise<jwksRsa.SigningKey[]> {
    if (!deferredFetch) {
      deferredFetch = wait(delayMs)
        .then(() => fetchKeySet(client))
        .finally(() => {
          deferredFetch = null;
        });
    }
    return deferredFetch;
  }

  return async (kid) => {
    const { client, cacheMaxAgeMs, refetchIntervalMs } = await getClient();
    const cached = keySet && now() - keySet.fetchedAt < cacheMaxAgeMs ? keySet : null;
    const known = cached ? findSigningKey(cached.keys, kid) : undefined;
    if (known) {
      return known.getPublicKey();
    }
    const remainingMs = cached ? cached.fetchedAt + refetchIntervalMs - now() : 0;
    const keys =
      remainingMs > 0 ? await fetchKeySetAfter(remainingMs, client) : await fetchKeySet(client);
    const key = findSigningKey(keys, kid);
    if (!key) {
      throw new jwksRsa.SigningKeyNotFoundError(
        `Unable to find a signing key that matches '${kid}'`,
      );
    }
    return key.getPublicKey();
  };
}
