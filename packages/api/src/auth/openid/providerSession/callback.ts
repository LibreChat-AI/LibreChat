import {
  OPENID_LOGIN_EXPIRED,
  OPENID_SESSION_ENDED,
  OPENID_SESSION_ID_MISSING,
  AUTH_SESSION_CHECK_UNAVAILABLE,
} from 'librechat-data-provider';
import type { ProviderSessionRef } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ProviderSessionAuthorizer } from './authorize';
import type { ProviderSessionClaims } from './ref';
import type { OpenIDLogger } from '../types';
import { extractProviderSessionRef, providerSessionCredentialExpiry } from './ref';
import { isProviderSessionUnavailableError } from './errors';
import { redirectToAuthFailure } from '~/oauth/callback';
import { getSafeErrorMetadata } from '~/utils/errors';
import { toOpenIDLogArgument } from '../errors';
import { CALLBACK_EXPIRED } from './authorize';

export interface OpenIDCallbackProviderSessionDeps {
  authorizer: ProviderSessionAuthorizer;
  getProviderSessionClient: () => { issuer: string; clientId: string } | null;
  logger: OpenIDLogger;
  refreshTokenExpiryMs: number;
}

export interface OpenIDCallbackProviderSessionInput {
  /** Lazy: only invoked once the mode is confirmed not `'off'`, so a disabled deployment never
   *  decodes claims or extracts a reference. */
  getClaims: () => ProviderSessionClaims & { sub?: string };
  /** When the login callback started; checked against `callbackGraceMs`. Missing is treated as
   *  indeterminately old, so absence cannot bypass a stale-callback check. */
  callbackIssuedAt?: Date;
  res: Response;
  clientDomain?: string;
  /** The admin panel's OAuth callback URL, for an admin-panel login. When set, a denial or an
   *  unavailable check redirects there, as the admin routes' other login failures do. */
  adminCallbackUrl?: string;
}

export type OpenIDCallbackProviderSessionResult =
  | { ok: true; ref: ProviderSessionRef | null }
  | { ok: false };

type ProviderSessionFailureCode =
  | typeof OPENID_LOGIN_EXPIRED
  | typeof OPENID_SESSION_ENDED
  | typeof OPENID_SESSION_ID_MISSING
  | typeof AUTH_SESSION_CHECK_UNAVAILABLE;

const ADMIN_FAILURE_DESCRIPTIONS: Record<ProviderSessionFailureCode, string> = {
  [OPENID_LOGIN_EXPIRED]: 'Sign-in took too long',
  [OPENID_SESSION_ENDED]: 'Provider session ended',
  [OPENID_SESSION_ID_MISSING]: 'Provider session ID missing',
  [AUTH_SESSION_CHECK_UNAVAILABLE]: 'Session check unavailable',
};

function providerSessionFailureCode(code: string): ProviderSessionFailureCode {
  if (code === CALLBACK_EXPIRED) {
    return OPENID_LOGIN_EXPIRED;
  }
  if (code === OPENID_SESSION_ID_MISSING) {
    return OPENID_SESSION_ID_MISSING;
  }
  return OPENID_SESSION_ENDED;
}

function redirectProviderSessionFailure(
  input: Pick<OpenIDCallbackProviderSessionInput, 'res' | 'clientDomain' | 'adminCallbackUrl'>,
  code: ProviderSessionFailureCode,
): void {
  if (!input.adminCallbackUrl) {
    redirectToAuthFailure(input.res, { clientDomain: input.clientDomain, authFailedError: code });
    return;
  }
  const url = new URL(input.adminCallbackUrl);
  url.searchParams.set('error', code);
  url.searchParams.set('error_description', ADMIN_FAILURE_DESCRIPTIONS[code]);
  input.res.redirect(url.toString());
}

/** Mode `'off'` returns before claims are decoded, so no reference is extracted or persisted. */
export async function establishOpenIDCallbackProviderSession(
  deps: OpenIDCallbackProviderSessionDeps,
  input: OpenIDCallbackProviderSessionInput,
): Promise<OpenIDCallbackProviderSessionResult> {
  try {
    const mode = await deps.authorizer.getMode();
    if (mode === 'off') {
      return { ok: true, ref: null };
    }

    const claims = input.getClaims();
    const client = deps.getProviderSessionClient();
    if (!client) {
      /** A LibreChat configuration fault, not a missing `sid`: the client ID or issuer that
       *  scopes the provider session could not be resolved. */
      deps.logger.error(
        '[OAuth] OpenID provider-session client unresolved (client ID or issuer); check the OpenID configuration',
        { mode },
      );
      if (mode === 'enforce') {
        redirectToAuthFailure(input.res, {
          clientDomain: input.clientDomain,
          authFailedError: AUTH_SESSION_CHECK_UNAVAILABLE,
        });
        return { ok: false };
      }
    }
    const ref = client
      ? extractProviderSessionRef(claims, { issuer: client.issuer, clientId: client.clientId })
      : null;
    const expiresAt = providerSessionCredentialExpiry(new Date(), deps.refreshTokenExpiryMs);
    const callbackIssuedAt = input.callbackIssuedAt ?? new Date(0);

    const outcome = await deps.authorizer.establish({
      ref,
      subject: claims.sub,
      expiresAt,
      callbackIssuedAt,
    });

    if (outcome.ok) {
      return { ok: true, ref };
    }
    if (outcome.code === OPENID_SESSION_ID_MISSING) {
      deps.logger.warn(
        '[OAuth] OpenID callback carried no provider session id (sid); denied by backchannel-logout enforcement',
      );
    }
    redirectProviderSessionFailure(input, providerSessionFailureCode(outcome.code));
    return { ok: false };
  } catch (error) {
    if (!isProviderSessionUnavailableError(error)) {
      throw error;
    }
    deps.logger.error(
      '[OAuth] Provider session check unavailable during OpenID callback',
      getSafeErrorMetadata(error),
    );
    redirectProviderSessionFailure(input, AUTH_SESSION_CHECK_UNAVAILABLE);
    return { ok: false };
  }
}

export interface OpenIDLoginSession {
  openidLoginIssuedAt?: number;
}

/** Stamps the pending login so the callback can recheck it against a mid-flight logout. */
export function markOpenIDLoginIssued(
  session: OpenIDLoginSession | null | undefined,
  now: number = Date.now(),
): void {
  if (!session) {
    return;
  }
  session.openidLoginIssuedAt = now;
}

export interface OAuthProviderSessionUser {
  provider?: string;
  tokenset?: { claims: () => ProviderSessionClaims & { sub?: string } };
}

export interface OAuthProviderSessionRequest {
  user?: OAuthProviderSessionUser;
  session?: OpenIDLoginSession;
}

export interface EstablishOAuthProviderSessionInput {
  req: OAuthProviderSessionRequest;
  res: Response;
  clientDomain?: string;
  adminCallbackUrl?: string;
}

export interface PersistOpenIDAdminProviderSessionBindingDeps {
  authorizer: ProviderSessionAuthorizer;
  /** Persists the admin-exchange credential's provider-session binding for a later admin refresh. */
  storeOpenIDSession: (
    userId: unknown,
    refreshToken: string,
    tenantId: unknown,
    previousRefreshToken: undefined,
    options: { providerSession: ProviderSessionRef | null },
  ) => Promise<unknown>;
  logger: OpenIDLogger;
}

export interface PersistOpenIDAdminProviderSessionBindingInput {
  provider?: string;
  refreshToken?: string;
  userId: unknown;
  tenantId: unknown;
  providerSession: ProviderSessionRef | null;
}

/** Skipped for a non-OpenID login, a login with no stored refresh token, or mode `'off'`. */
export async function persistOpenIDAdminProviderSessionBinding(
  deps: PersistOpenIDAdminProviderSessionBindingDeps,
  input: PersistOpenIDAdminProviderSessionBindingInput,
): Promise<void> {
  if (!input.refreshToken || input.provider !== 'openid') {
    return;
  }
  const mode = await deps.authorizer.getMode();
  if (mode === 'off') {
    return;
  }
  try {
    await deps.storeOpenIDSession(input.userId, input.refreshToken, input.tenantId, undefined, {
      providerSession: input.providerSession,
    });
  } catch (error) {
    if (mode === 'enforce') {
      throw error;
    }
    /** Mode `record` is best-effort: a store failure must not abort the admin OAuth login. */
    deps.logger.warn(
      '[OAuth] Failed to persist admin provider-session binding',
      toOpenIDLogArgument(error),
    );
  }
}
