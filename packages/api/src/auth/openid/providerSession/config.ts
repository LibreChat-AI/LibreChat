import { DEFAULT_OAUTH_STATE_TTL_MS, openidBackchannelLogoutSchema } from 'librechat-data-provider';
import type { TOpenIdBackchannelLogoutConfig } from 'librechat-data-provider';

export interface BackchannelLogoutRegistration {
  openidBackchannelLogout?: Partial<TOpenIdBackchannelLogoutConfig>;
  oauthStateTtlMs?: number;
}

/** `TOpenIdBackchannelLogoutConfig` with `callbackGraceMs` resolved, never optional. */
export type ResolvedBackchannelLogoutConfig = Omit<
  TOpenIdBackchannelLogoutConfig,
  'callbackGraceMs'
> & {
  callbackGraceMs: number;
};

/** Resolves `registration.openidBackchannelLogout`. `callbackGraceMs` is at least the OAuth state
 *  lifetime and the OpenID login session lifetime (`loginSessionMaxAgeMs`): an OpenID callback can
 *  arrive at any time while its login session lives, so a shorter window refuses valid logins. */
export function resolveBackchannelLogoutConfig(
  registration: BackchannelLogoutRegistration | null | undefined,
  loginSessionMaxAgeMs = 0,
): ResolvedBackchannelLogoutConfig {
  const parsed = openidBackchannelLogoutSchema.parse(registration?.openidBackchannelLogout ?? {});
  const oauthStateTtlMs = registration?.oauthStateTtlMs ?? DEFAULT_OAUTH_STATE_TTL_MS;
  return {
    ...parsed,
    callbackGraceMs: Math.max(parsed.callbackGraceMs ?? 0, oauthStateTtlMs, loginSessionMaxAgeMs),
  };
}

/** Memoizes a successful load for the process lifetime. A rejected load is never cached, so the
 *  next call retries instead of reusing the failure or falling back to a default. */
export function createMemoizedConfigLoader<T>(load: () => Promise<T>): () => Promise<T> {
  let cached: Promise<T> | null = null;
  return function getConfig(): Promise<T> {
    if (!cached) {
      cached = load().catch((error: unknown) => {
        cached = null;
        throw error;
      });
    }
    return cached;
  };
}
