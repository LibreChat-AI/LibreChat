import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import type { IUser } from '@librechat/data-schemas';
import type { Keyv } from 'keyv';
import type { AuthIdentityContext } from '~/utils/identity';
import type { ExchangeTarget } from './request';
import type { OboTokenResolver } from './obo';
import {
  normalizeExpiresIn,
  getTokenExpiresAtMs,
  hasUsableTokenExpiry,
  getSkewedTokenCacheTtlMs,
  DEFAULT_OAUTH_TOKEN_TTL_SECONDS,
} from '~/oauth/expiry';
import {
  getUserLogId,
  serializeAuthIdentityTuple,
  createOpenIDOboIdentityTuple,
} from '~/utils/identity';
import { getProviderRefusal, isRetryableOboExchangeError } from './obo';
import { createExchangeRequest, describeTarget } from './request';
import { getSafeErrorMetadata } from '~/utils/errors';

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/**
 * A key for scopes ends with the digest and one for an audience never does. People can write the
 * scopes of a server they add, so no text of theirs may lead to a token made for an audience.
 */
export function buildOboCacheKey({
  user,
  scopes: target,
  accessToken,
  identityContext,
}: {
  user: IUser;
  accessToken: string;
  scopes: ExchangeTarget;
  identityContext?: AuthIdentityContext;
}): string | null {
  const tuple = createOpenIDOboIdentityTuple({ user, identityContext });
  if (!tuple) return null;
  const identity = serializeAuthIdentityTuple(tuple);
  const digest = sha256(accessToken);
  if (typeof target === 'string') return [identity, target, digest].join('\x1f');
  const { audience, resource, scopes } = target;
  return [identity, JSON.stringify([audience, resource, scopes]), digest, 'audience'].join('\x1f');
}

export interface TokenExchangeDependencies<TConfig> {
  /** The login client of this deployment. */
  getConfig: () => TConfig | null | undefined;
  request: (
    config: TConfig,
    grant: string,
    parameters: Record<string, string>,
  ) => Promise<{ access_token?: string; expires_in?: number; scope?: string }>;
  getCache: () => Pick<Keyv, 'get' | 'set'>;
}

const RETRY_DELAY_MS = 300;

/**
 * How the standard says that it does not take the sign-in token (RFC 8693, 2.2.2), and what some
 * providers say instead. It can mean other mistakes too, so whoever renews does so once.
 */
const REFUSED_SUBJECT = new Set(['invalid_request', 'invalid_token']);

/** Adds what the callers tell failures apart by. */
function tag(error: unknown, target: ExchangeTarget): unknown {
  if (!error || typeof error !== 'object') return error;
  const refusal = getProviderRefusal(error).error ?? '';
  return Object.assign(error, {
    retryable: isRetryableOboExchangeError(error),
    oboFailureReason: 'exchange_failed',
    ...(typeof target !== 'string' && REFUSED_SUBJECT.has(refusal) && { isSignInRefused: true }),
  });
}

/**
 * Makes a token for something else out of the person's sign-in token. Tokens are kept as long as
 * they last. Calls at the same time for the same one share a request: Entra answers a burst of them
 * with refusals that look final.
 */
export function createTokenExchange<TConfig>({
  getConfig,
  request,
  getCache,
}: TokenExchangeDependencies<TConfig>): OboTokenResolver {
  const inFlight = new Map<string, ReturnType<OboTokenResolver>>();

  async function ask(config: TConfig, target: ExchangeTarget, accessToken: string, who?: string) {
    const [grant, parameters] = createExchangeRequest(target, accessToken);
    try {
      return await request(config, grant, parameters);
    } catch (error) {
      if (!isRetryableOboExchangeError(error)) throw tag(error, target);
      logger.warn(
        `[OboTokenService] Transient OBO exchange failure for user: ${who}, retrying once`,
        getSafeErrorMetadata(error),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    return request(config, grant, parameters).catch((error) => {
      throw tag(error, target);
    });
  }

  return async (user, accessToken, target, fromCache = true, identityContext) => {
    if (!accessToken) throw new Error('Access token is required for OBO exchange');
    if (!target) throw new Error('Scopes are required for OBO exchange');
    const config = getConfig();
    if (!config) throw new Error('OpenID configuration not available');
    const key = buildOboCacheKey({ user, accessToken, scopes: target, identityContext });
    if (!key) {
      throw new Error('User must be authenticated via OpenID to perform OBO token exchange');
    }
    const cache = getCache();
    const who = getUserLogId(user);

    if (fromCache) {
      const cached = await cache.get(key);
      if (cached && hasUsableTokenExpiry(cached.expires_at)) return cached;
      const pending = inFlight.get(key);
      if (pending) return pending;
    }

    logger.debug(
      `[OboTokenService] Requesting new OBO token for user: ${who}, ${describeTarget(target)}`,
    );
    const work = (async () => {
      const granted = await ask(config, target, accessToken, who);
      if (!granted?.access_token) {
        throw Object.assign(
          new Error('The identity provider returned no access token for the OBO exchange'),
          { retryable: false, oboFailureReason: 'empty_exchange_response' },
        );
      }
      const now = Date.now();
      const expiresIn = normalizeExpiresIn(granted.expires_in) ?? DEFAULT_OAUTH_TOKEN_TTL_SECONDS;
      const expiresAt = getTokenExpiresAtMs({ expiresIn, now });
      const token = {
        access_token: granted.access_token,
        token_type: 'Bearer',
        expires_in: expiresIn,
        expires_at: expiresAt,
        scope: typeof target === 'string' ? target : (granted.scope ?? target.scopes ?? ''),
      };
      await cache.set(key, token, getSkewedTokenCacheTtlMs(expiresAt, now));
      return token;
    })();
    if (!fromCache) return work;

    inFlight.set(key, work);
    const settle = () => {
      if (inFlight.get(key) === work) inFlight.delete(key);
    };
    work.then(settle, settle);
    return work;
  };
}
