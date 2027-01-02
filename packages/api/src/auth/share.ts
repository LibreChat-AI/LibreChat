import jwt from 'jsonwebtoken';
import { SystemRoles } from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import type { IUser } from '@librechat/data-schemas';
import type { StoredTwoFactorAccount, TokenIssuance } from './twoFactor';
import type { CloudFrontCookieScope } from '~/cdn/cloudfront-cookies';
import type { OpenIDSessionBinding } from './openid/reuseCredential';
import type { ServerRequest } from '~/types/http';
import { matchesOpenIDSessionOwner, verifyOpenIDReuseMarker } from './openid/reuseCredential';
import { isTokenRetired, isTwoFactorEnrollmentRequired } from './twoFactor';
import { clearEnrollmentViewer, isAnonymousViewer } from './gates';
import { tenantContextMiddleware } from '~/middleware/tenant';
import { isAuthUserDeletionFenced } from './userDocCache';
import { JWT_USER_PROJECTION } from './jwt';
import { isEnabled } from '~/utils';

type ShareUser = Pick<
  StoredTwoFactorAccount,
  | '_id'
  | 'id'
  | 'provider'
  | 'role'
  | 'tenantId'
  | 'orgId'
  | 'storageRegion'
  | 'twoFactorEnabled'
  | 'twoFactorEnrolledAt'
  | 'credentialsChangedAt'
> &
  Pick<IUser, 'agentTriggerDeletionStartedAt'>;
type ShareRequest = Request & {
  user?: ShareUser;
  authStrategy?: string;
  session?: { openidTokens?: OpenIDSessionBinding };
};
type VerifiedUser = TokenIssuance & { userId: string };

export interface ShareFileAuthDependencies {
  isBanned: (id: string) => Promise<boolean>;
  parseCookie: (header: string) => Record<string, string>;
  getUserById: (userId: string, projection: string) => Promise<ShareUser | null>;
  findSession: (filter: { userId: string; refreshToken: string }) => Promise<object | null>;
  runAsSystem: <T>(fn: () => Promise<T>) => Promise<T>;
  clearCloudFrontCookies: (res: Response, scope: CloudFrontCookieScope) => void;
  warn: (message: string, detail?: string) => void;
  enrollmentRequired?: typeof isTwoFactorEnrollmentRequired;
  tokenRetired?: typeof isTokenRetired;
  enabled?: typeof isEnabled;
}

/**
 * For a file an `<img>` asks for, after the two optional sign-ins: somebody must be signed in, and
 * the request enters their tenant, which signing in by cookie leaves to the route.
 */
export function requireFileViewer(req: ServerRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ message: 'Unauthorized' });
    return;
  }
  tenantContextMiddleware(req, res, next);
}

export function createOptionalShareFileAuth(deps: ShareFileAuthDependencies) {
  const verifySignedUser = (token: string | undefined): VerifiedUser | null => {
    try {
      const payload = jwt.verify(token ?? '', process.env.JWT_REFRESH_SECRET ?? '');
      if (typeof payload !== 'object' || typeof payload.id !== 'string') {
        return null;
      }
      return {
        userId: payload.id,
        issuedAt: typeof payload.iat === 'number' ? payload.iat : undefined,
        issuedAtMs: typeof payload.issuedAtMs === 'number' ? payload.issuedAtMs : undefined,
      };
    } catch {
      return null;
    }
  };

  const getRefreshTokenUser = async (token: string): Promise<VerifiedUser | null> => {
    const verified = verifySignedUser(token);
    if (!verified) {
      return null;
    }
    const session = await deps.runAsSystem(() =>
      deps.findSession({ userId: verified.userId, refreshToken: token }),
    );
    return session ? verified : null;
  };

  const getOpenIdUser = async (
    parsed: Record<string, string>,
    req: ShareRequest,
  ): Promise<VerifiedUser | null> => {
    const refreshToken = parsed.refreshToken;
    if (!refreshToken) {
      return null;
    }
    const marker = verifyOpenIDReuseMarker(
      parsed.openid_user_id,
      process.env.JWT_REFRESH_SECRET,
      refreshToken,
    );
    if (marker.status === 'invalid') {
      return null;
    }
    const credential: VerifiedUser = {
      userId: marker.userId,
      issuedAt: marker.issuedAt,
      issuedAtMs: marker.issuedAtMs,
    };
    const sessionTokens = req.session?.openidTokens;
    if (sessionTokens) {
      if (!matchesOpenIDSessionOwner(sessionTokens, refreshToken, marker.userId)) {
        return null;
      }
      if (marker.status === 'legacy') {
        return credential;
      }
    } else if (marker.status === 'legacy') {
      return null;
    }

    const session = await deps.runAsSystem(() =>
      deps.findSession({ userId: marker.userId, refreshToken }),
    );
    return session ? credential : null;
  };

  const clearCookies = (res: Response, user: ShareUser): void => {
    deps.clearCloudFrontCookies(res, {
      userId: user.id?.toString() ?? user._id?.toString(),
      tenantId: user.tenantId ?? user.orgId,
      storageRegion: user.storageRegion,
    });
  };

  return async (req: ShareRequest, res: Response, next: NextFunction): Promise<void> => {
    if (isAnonymousViewer(req)) {
      next();
      return;
    }
    if (req.user) {
      clearEnrollmentViewer(req, res, req.user, deps);
      next();
      return;
    }

    try {
      const cookieHeader = req.headers.cookie;
      if (!cookieHeader) {
        next();
        return;
      }
      const parsed = deps.parseCookie(cookieHeader);
      const isOpenIdReuse =
        parsed.token_provider === 'openid' &&
        (deps.enabled ?? isEnabled)(process.env.OPENID_REUSE_TOKENS);
      let verified: VerifiedUser | null = null;
      if (isOpenIdReuse) {
        verified = await getOpenIdUser(parsed, req);
      } else if (parsed.refreshToken) {
        verified = await getRefreshTokenUser(parsed.refreshToken);
      }
      if (!verified) {
        next();
        return;
      }

      // This read precedes the share tenant, so it must use system context.
      const [user, blocked] = await Promise.all([
        deps.runAsSystem(() => deps.getUserById(verified.userId, JWT_USER_PROJECTION)),
        deps.isBanned(verified.userId),
      ]);
      if (!user) {
        next();
        return;
      }
      if (
        (deps.enrollmentRequired ?? isTwoFactorEnrollmentRequired)(user) ||
        (deps.tokenRetired ?? isTokenRetired)(verified, user) ||
        isAuthUserDeletionFenced(user) ||
        blocked
      ) {
        clearCookies(res, user);
        next();
        return;
      }
      user.id = user._id.toString();
      if (!user.role) {
        user.role = SystemRoles.USER;
      }
      req.user = user;
    } catch {
      deps.warn('[optionalShareFileAuth] cookie auth failed');
    }
    next();
  };
}
