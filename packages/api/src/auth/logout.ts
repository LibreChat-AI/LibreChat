import { logger } from '@librechat/data-schemas';
import { SESSION_HINT_COOKIE } from 'librechat-data-provider';
import type { RequestHandler, Response } from 'express';
import type {
  CloudFrontCookieScope,
  CloudFrontAuthCookieRefreshRequest,
} from '~/cdn/cloudfront-cookies';
import {
  clearOAuthFlowCookies,
  OPENID_USER_ID_COOKIE,
  TOKEN_PROVIDER_COOKIE,
  OAUTH_SESSION_COOKIE,
  OAUTH_SIGNED_IN_COOKIE,
  REFRESH_TOKEN_COOKIE,
} from '~/oauth/csrf';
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
      /** A lookup without a token matches on the user alone, so it could end any of their sessions. */
      const session = refreshToken
        ? await deps.findSession(
            { userId: req.user._id.toString(), refreshToken },
            { lean: true, graceMs: getRefreshGraceMs() },
          )
        : null;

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

/** The express-session cookie name the OpenID and SAML sessions use. */
const EXPRESS_SESSION_COOKIE = 'connect.sid';

/** Every browser cookie that can bring a session back on reload, apart from the CDN cookies. */
const SESSION_COOKIES = [
  REFRESH_TOKEN_COOKIE,
  TOKEN_PROVIDER_COOKIE,
  'openid_access_token',
  'openid_id_token',
  OPENID_USER_ID_COOKIE,
  SESSION_HINT_COOKIE,
  EXPRESS_SESSION_COOKIE,
] as const;

type SessionCookie = (typeof SESSION_COOKIES)[number];

/**
 * True for a `Set-Cookie` value the logout response may send. A value for a withdrawn cookie
 * passes only when it clears a cookie the browser sent: a value that sets it again would restore
 * the session, and a clear of a cookie the browser does not hold only adds header bytes.
 *
 * The session cookies are host-only on path `/`, and the clears match only that cookie. The
 * browser sends such a cookie with every same-origin request, so the logout request shows
 * whether there is one to clear.
 */
const isSendable = (cookie: string, held: ReadonlySet<SessionCookie>): boolean => {
  const name = SESSION_COOKIES.find((withdrawn) => cookie.startsWith(`${withdrawn}=`));
  return name == null || (held.has(name) && cookie.startsWith(`${name}=;`));
};

/**
 * Keeps only the last copy of each identical `Set-Cookie` value. The browser applies the values
 * in order and the last one for a cookie wins; a dropped value always has an identical copy
 * after it, so the cookies the browser keeps do not change.
 */
const keepLastCopies = (cookies: readonly string[]): string[] =>
  cookies.filter((cookie, index) => cookies.lastIndexOf(cookie) === index);

/**
 * Drops any later `Set-Cookie` value on this response that sets a withdrawn cookie again. The
 * express-session middleware writes its cookie while the headers are sent, after every route
 * handler, whenever the controller changed `req.session`; without this filter that write would
 * restore the session cookie the logout cleared.
 *
 * The early clears and the controller's clears overlap, so this also sends each identical value
 * once, and drops the controller's clears of session cookies the browser did not send. Without
 * it, a signed CDN cookie logout grows its headers past common proxy buffers.
 */
const keepWithdrawn = (res: Response, held: ReadonlySet<SessionCookie>): void => {
  const setHeader = res.setHeader.bind(res);
  res.setHeader = ((name: string, value: number | string | readonly string[]) => {
    if (name.toLowerCase() !== 'set-cookie') {
      return setHeader(name, value);
    }
    const values: readonly string[] = Array.isArray(value) ? value : [String(value)];
    return setHeader(name, keepLastCopies(values.filter((cookie) => isSendable(cookie, held))));
  }) as Response['setHeader'];
};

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
 * selects which paths to clear on the sender's own browser. The request is marked so that the CDN
 * cookie refresh at the end of authentication does not set them again on this response.
 *
 * It clears only the session cookies the request carries, and later `Set-Cookie` writes on this
 * response cannot set a session cookie again or clear one the browser did not send. Clearing the
 * express-session cookie only changes the response: the session middleware already loaded
 * `req.session` from the request, so the controller can still tear it down.
 */
export function createLogoutCookieClearing(deps: LogoutCookieDependencies): RequestHandler {
  return (req, res, next) => {
    const cookies = req.cookies as Record<string, string> | undefined;
    const held = new Set(SESSION_COOKIES.filter((name) => cookies?.[name] != null));
    for (const name of held) {
      res.clearCookie(name);
    }
    /**
     * Every start renews `oauth_session`, which outlives any sign-in, and a provider sign-in leaves
     * a name beside it: without either there is nothing to end.
     */
    if (cookies?.[OAUTH_SESSION_COOKIE] != null || cookies?.[OAUTH_SIGNED_IN_COOKIE] != null) {
      clearOAuthFlowCookies(res);
    }
    keepWithdrawn(res, held);
    const scope = parseCloudFrontCookieScope(cookies?.[CLOUDFRONT_SCOPE_COOKIE]);
    (req as CloudFrontAuthCookieRefreshRequest).cloudFrontCookiesWithdrawn = true;
    deps.clearCloudFrontCookies(res, {
      userId: scope?.userId,
      tenantId: scope?.tenantId,
      storageRegion: scope?.storageRegion,
    });
    next();
  };
}
