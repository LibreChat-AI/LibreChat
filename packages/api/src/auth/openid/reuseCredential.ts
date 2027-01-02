import jwt from 'jsonwebtoken';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Response } from 'express';
import type { TokenIssuance, TokenRetirementSignals } from '../twoFactor';
import type { SessionOpenIDTokens } from './types';
import { sanitizeUserForAuthResponse } from '../localRefresh';
import { endOtherOAuthSignIns } from '~/oauth/csrf';
import { isTokenRetired } from '../twoFactor';

export interface OpenIDReuseCredential extends TokenIssuance {
  userId: string;
}

export type OpenIDReuseMarkerResult =
  | { status: 'invalid' }
  | ({ status: 'legacy' } & OpenIDReuseCredential)
  | ({ status: 'authenticated' } & OpenIDReuseCredential);

export type OpenIDSessionBinding = Pick<
  SessionOpenIDTokens,
  | 'refreshToken'
  | 'browserRefreshToken'
  | 'appUserId'
  | 'openidSubject'
  | 'openidIssuer'
  | 'tenantId'
>;

/**
 * Verifies the signed `openid_user_id` marker against `refreshToken`. Markers issued with a
 * `refreshTokenHash` claim authenticate only when the hash matches `refreshToken`; markers issued
 * before hash binding return `'legacy'` so open sessions keep working until expiry.
 */
export function verifyOpenIDReuseMarker(
  token: string | undefined,
  jwtRefreshSecret: string | undefined,
  refreshToken: string | undefined,
  onVerifyError?: (error: unknown) => void,
): OpenIDReuseMarkerResult {
  if (!token || !jwtRefreshSecret || !refreshToken) {
    return { status: 'invalid' };
  }

  try {
    const payload = jwt.verify(token, jwtRefreshSecret);
    if (
      typeof payload !== 'object' ||
      payload == null ||
      typeof payload.id !== 'string' ||
      !payload.id
    ) {
      return { status: 'invalid' };
    }
    const credential: OpenIDReuseCredential = {
      userId: payload.id,
      issuedAt: typeof payload.iat === 'number' ? payload.iat : undefined,
      issuedAtMs: typeof payload.issuedAtMs === 'number' ? payload.issuedAtMs : undefined,
    };
    if (payload.refreshTokenHash === undefined) {
      return { status: 'legacy', ...credential };
    }
    if (typeof payload.refreshTokenHash !== 'string') {
      return { status: 'invalid' };
    }
    const expected = Buffer.from(createHash('sha256').update(refreshToken).digest('base64url'));
    const actual = Buffer.from(payload.refreshTokenHash);
    return actual.length === expected.length && timingSafeEqual(actual, expected)
      ? { status: 'authenticated', ...credential }
      : { status: 'invalid' };
  } catch (error) {
    onVerifyError?.(error);
    return { status: 'invalid' };
  }
}

/**
 * Whether an active Express OpenID session matches the presented refresh token and belongs to
 * `userId`. Sessions minted before identity stamping carry no identity fields at all and still
 * match on token equality; partial identity metadata fails closed.
 */
export function matchesOpenIDSessionOwner(
  sessionTokens: OpenIDSessionBinding | undefined,
  refreshToken: string,
  userId: string,
): boolean {
  if (!sessionTokens) {
    return false;
  }
  const matchesToken =
    refreshToken === sessionTokens.refreshToken ||
    (sessionTokens.browserRefreshToken != null &&
      refreshToken === sessionTokens.browserRefreshToken);
  if (!matchesToken) {
    return false;
  }
  if (sessionTokens.appUserId != null) {
    return sessionTokens.appUserId === userId;
  }
  return (
    sessionTokens.openidSubject == null &&
    sessionTokens.openidIssuer == null &&
    sessionTokens.tenantId == null
  );
}

/** Verify the identity cookie and, when supplied, bind it to the source refresh token. */
export function getValidOpenIDReuseCredential(
  parsedCookies: { openid_user_id?: string },
  jwtRefreshSecret: string | undefined,
  refreshToken?: string,
): OpenIDReuseCredential | null {
  if (refreshToken != null) {
    const result = verifyOpenIDReuseMarker(
      parsedCookies.openid_user_id,
      jwtRefreshSecret,
      refreshToken,
    );
    if (result.status !== 'authenticated') {
      return null;
    }
    return {
      userId: result.userId,
      issuedAt: result.issuedAt,
      issuedAtMs: result.issuedAtMs,
    };
  }

  if (!parsedCookies.openid_user_id || !jwtRefreshSecret) {
    return null;
  }

  try {
    const payload = jwt.verify(parsedCookies.openid_user_id, jwtRefreshSecret);
    if (typeof payload === 'string' || typeof payload.id !== 'string') {
      return null;
    }
    return {
      userId: payload.id,
      issuedAt: payload.iat,
      issuedAtMs: typeof payload.issuedAtMs === 'number' ? payload.issuedAtMs : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Answers a refresh with the session token this server already holds. No session cookie is set on
 * this path, so the check that a sign-in runs on pending OAuth sign-ins happens here.
 */
export function sendReusedOpenIDSession<T extends object>(
  res: Response,
  session: { userId: string; token: string; user: T; azureEndpoint?: string },
): Response {
  endOtherOAuthSignIns(res, session.userId);
  const user = sanitizeUserForAuthResponse(session.user, session.azureEndpoint);
  return res.status(200).send({ token: session.token, user });
}

export interface OpenIDSessionRetirementInput {
  parsedCookies: { openid_user_id?: string };
  sessionTokens?: Pick<SessionOpenIDTokens, 'appUserId' | 'lastRefreshedAt'>;
  user: TokenRetirementSignals & { _id: { toString(): string } };
  jwtRefreshSecret: string | undefined;
  /** Binds the identity cookie to the refresh token a recovery path is about to spend. */
  refreshToken?: string;
}

/**
 * Whether the OpenID session a refresh would extend was established before an account event
 * that retires it.
 *
 * `openIdJwtStrategy` refuses OpenID bearers issued before a password reset or an enrollment, but
 * a refresh-token grant mints a fresh one, so honouring the grant would hand back what the
 * strategy just refused. The session is dated by the signed identity cookie, which is reissued
 * with every response that publishes the session, and otherwise by the server-side session's last
 * rotation. A session that carries neither for this user cannot be dated and, as with bearers, is
 * retired once any cutoff is set.
 */
export function isOpenIDSessionRetired({
  parsedCookies,
  sessionTokens,
  user,
  jwtRefreshSecret,
  refreshToken,
}: OpenIDSessionRetirementInput): boolean {
  const userId = user._id.toString();
  const credential = getValidOpenIDReuseCredential(parsedCookies, jwtRefreshSecret, refreshToken);
  if (credential?.userId === userId) {
    return isTokenRetired(credential, user);
  }
  const lastRefreshedAt = sessionTokens?.lastRefreshedAt;
  if (sessionTokens?.appUserId === userId && typeof lastRefreshedAt === 'number') {
    return isTokenRetired({ issuedAtMs: lastRefreshedAt }, user);
  }
  return isTokenRetired({}, user);
}
