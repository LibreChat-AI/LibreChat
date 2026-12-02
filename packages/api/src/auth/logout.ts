import { logger } from '@librechat/data-schemas';
import { SESSION_HINT_COOKIE } from 'librechat-data-provider';
import type { RequestHandler, Response } from 'express';
import type { CloudFrontCookieScope } from '~/cdn/cloudfront-cookies';
import { REFRESH_TOKEN_COOKIE, TOKEN_PROVIDER_COOKIE, OPENID_USER_ID_COOKIE } from '~/oauth/csrf';
import { CLOUDFRONT_SCOPE_COOKIE, parseCloudFrontCookieScope } from '~/cdn/cloudfront-cookies';
import { getRefreshGraceMs } from './localRefresh';

type UserIdentifier = string | { toString(): string };

interface LogoutRequest {
  user: { _id: UserIdentifier };
  session?: { destroy: () => unknown } | null;
}

export interface LogoutResult {
  status: number;
  message: string;
}

interface LogoutDependencies {
  findSession: (
    query: { userId: string; refreshToken?: string },
    options: { lean: true; graceMs: number },
  ) => Promise<{ _id: UserIdentifier } | null>;
  deleteSession: (query: { sessionId: string }) => Promise<unknown>;
}

/**
 * Ends the refresh session a logout presents. Tabs share one refresh cookie, so the logout can
 * carry a token another tab's refresh replaced a moment earlier; the lookup takes the same grace
 * window the refresh route does, or a logout racing a refresh would leave the session alive.
 */
export function createLogoutUser(
  deps: LogoutDependencies,
): (req: LogoutRequest, refreshToken?: string) => Promise<LogoutResult> {
  return async (req, refreshToken) => {
    try {
      const session = await deps.findSession(
        { userId: req.user._id.toString(), refreshToken },
        { lean: true, graceMs: getRefreshGraceMs() },
      );

      if (session) {
        try {
          await deps.deleteSession({ sessionId: session._id.toString() });
        } catch (error) {
          logger.error('[logoutUser] Failed to delete session.', error);
          return { status: 500, message: 'Failed to delete session.' };
        }
      }

      try {
        req.session?.destroy();
      } catch (error) {
        logger.debug('[logoutUser] Failed to destroy session.', error);
      }

      return { status: 200, message: 'Logout successful' };
    } catch (error) {
      logger.error('[logoutUser] Failed to log out.', error);
      return { status: 500, message: 'Logout failed' };
    }
  };
}

/** Every browser cookie that can bring a session back on reload, apart from the CDN cookies. */
const SESSION_COOKIES = [
  REFRESH_TOKEN_COOKIE,
  TOKEN_PROVIDER_COOKIE,
  'openid_access_token',
  'openid_id_token',
  OPENID_USER_ID_COOKIE,
  SESSION_HINT_COOKIE,
] as const;

interface LogoutCookieDependencies {
  clearCloudFrontCookies: (res: Response, scope?: CloudFrontCookieScope) => void;
}

/**
 * Clears the session cookies on a logout response before the request is authenticated. The
 * refresh cookie is httpOnly, so only the server can remove it: if authentication or teardown
 * fails afterwards, the browser still cannot sign the account back in on reload. The request
 * cookies are unchanged, so the controller still reads the presented refresh token for teardown.
 * Mount it behind the same-origin guard so that a cross-site POST cannot sign a user out.
 *
 * The user is not known yet, so the CDN cookie paths come from the readable scope cookie. It only
 * selects which paths to clear on the sender's own browser.
 */
export function createLogoutCookieClearing(deps: LogoutCookieDependencies): RequestHandler {
  return (req, res, next) => {
    for (const name of SESSION_COOKIES) {
      res.clearCookie(name);
    }
    const cookies = req.cookies as Record<string, string> | undefined;
    const scope = parseCloudFrontCookieScope(cookies?.[CLOUDFRONT_SCOPE_COOKIE]);
    deps.clearCloudFrontCookies(res, {
      userId: scope?.userId,
      tenantId: scope?.tenantId,
      storageRegion: scope?.storageRegion,
    });
    next();
  };
}
