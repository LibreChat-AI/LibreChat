import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { createHash } from 'node:crypto';
import { tenantIdSchema } from 'librechat-data-provider';
import { getTenantId, tenantStorage } from '@librechat/data-schemas';
import type { DiscordBrowserSession, DiscordBrowserSessionStorage } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import {
  setOAuthCsrfCookie,
  validateOAuthCsrf,
  validateOAuthSession,
  shouldUseSecureCookie,
  REFRESH_TOKEN_COOKIE,
  TOKEN_PROVIDER_COOKIE,
  OAUTH_CSRF_COOKIE,
} from './csrf';
import { reloadOpenIDSessionIfPersisted } from '~/auth/openid/errors';
import { getRefreshGraceMs } from '~/auth/localRefresh';

const openidSession = z.object({
  session: z.object({
    openidTokens: z.object({
      appUserId: z.string().min(1),
      tenantId: tenantIdSchema.nullish(),
      openidSubject: z.string().min(1),
      openidIssuer: z.string().min(1),
      expiresAt: z.number().optional(),
    }),
  }),
});

/** The sign-in the server-side session holds: none, one that has run out, or the person's. */
function openIDIdentity(req: Request) {
  const identity = openidSession.safeParse(req).data?.session.openidTokens;
  if (!identity) return null;
  return (identity.expiresAt ?? Infinity) <= Date.now() ? 'expired' : identity;
}

/** Names the person, not the server-side session, which is renewed and can live on another server. */
function openIDSessionId(...person: string[]): string {
  return 'openid:' + createHash('sha256').update(JSON.stringify(person)).digest('hex');
}

/**
 * The browser session of a request signed in with OpenID tokens, which have no session record.
 * A session that this server does not hold is no sign-out, as long as the OpenID strategy is what
 * authenticated the request. One that it holds and that has run out is no session.
 */
export function readOpenID(
  req: Request & { authStrategy?: string },
  user: { id: string; tenantId?: string },
): DiscordBrowserSession | null {
  const identity = openIDIdentity(req);
  if (identity === 'expired') return null;
  if (!identity && req.authStrategy !== 'openidJwt') return null;
  return {
    userId: identity?.appUserId ?? user.id,
    tenantId: identity ? identity.tenantId || undefined : user.tenantId,
    sessionId: identity
      ? openIDSessionId(identity.appUserId, identity.openidIssuer, identity.openidSubject)
      : openIDSessionId(user.id),
    expiresAtMs: Number.MAX_SAFE_INTEGER,
  };
}

/** False only when the stored session shows that the sign-in ended or the person changed. */
async function isOpenIDSessionLive(req: Request, claims: OAuthBrowserSessionClaims) {
  const before = openIDIdentity(req);
  const expired = (req.session?.cookie?.expires?.getTime() ?? Infinity) <= Date.now();
  const stored = await reloadOpenIDSessionIfPersisted(req.session);
  const now = stored ? openIDIdentity(req) : null;
  /* It was there when this request arrived and has been taken away since. */
  if (before && !now && (stored || !expired)) return false;
  const identity = now ?? before;
  if (!identity) return true;
  if (identity === 'expired') return false;
  return (
    identity.appUserId === claims.userId &&
    (identity.tenantId || undefined) === claims.tenantId &&
    [
      openIDSessionId(claims.userId),
      openIDSessionId(claims.userId, identity.openidIssuer, identity.openidSubject),
    ].includes(claims.sessionId)
  );
}

type OAuthBrowserSessionClaims = { userId: string; sessionId: string; tenantId?: string };

/** Reads the session that started a flow again, right when the answer is needed. */
export async function isBrowserSessionLive(
  browserSessions: DiscordBrowserSessionStorage,
  req: Request,
  claims: OAuthBrowserSessionClaims,
): Promise<boolean> {
  return tenantStorage.run({ tenantId: claims.tenantId }, async () => {
    if (claims.sessionId.startsWith('openid:')) return isOpenIDSessionLive(req, claims);
    const found = await browserSessions.read({
      userId: claims.userId,
      sessionId: claims.sessionId,
    });
    return (
      found != null &&
      found.userId === claims.userId &&
      found.tenantId === claims.tenantId &&
      found.sessionId === claims.sessionId
    );
  });
}

export const oauthBrowserClaimsSchema: z.ZodObject<{
  userId: z.ZodString;
  sessionId: z.ZodString;
  tenantId: z.ZodOptional<typeof tenantIdSchema>;
  flowId: z.ZodString;
}> = z.object({
  userId: z.string().regex(/^[a-f\d]{24}$/i),
  sessionId: z.string().regex(/^(?:[a-f\d]{24}|openid:[a-f\d]{64})$/i),
  tenantId: tenantIdSchema.optional(),
  flowId: z.string().regex(/^[a-f\d]{64}$/),
});
export type OAuthBrowserClaims = z.infer<typeof oauthBrowserClaimsSchema>;

const userSchema = z.object({ id: z.string().min(1), tenantId: tenantIdSchema.nullish() });

/**
 * Lets an OAuth return finish only in the browser that started it, while that person is signed
 * in. Cookies are named per flow, so two tabs do not disturb each other.
 */
export function createOAuthBrowserBinding<C extends OAuthBrowserClaims>(deps: {
  cookie: string;
  issuer: string;
  audience: string;
  schema: z.ZodType<C>;
  /** Public path the flow cookie is sent to. */
  cookiePath: string;
  callbackPath: string;
  sessionSecret: string;
  browserSessions: DiscordBrowserSessionStorage;
}): {
  session: (req: Request, userId: string) => Promise<DiscordBrowserSession | null>;
  issue: (res: Response, claims: C, lifetimeMs: number) => void;
  read: (req: Request, flowId: string) => C | null;
  owns: (req: Request, res: Response, claims: C) => boolean;
  live: (req: Request, claims: C) => Promise<boolean>;
  clear: (res: Response, flowId: string) => void;
} {
  if (!deps.sessionSecret) throw new TypeError('OAuth flows require a session signing secret');
  const { issuer, audience, cookiePath, callbackPath } = deps;

  async function session(req: Request, userId: string): Promise<DiscordBrowserSession | null> {
    if (req.cookies?.[TOKEN_PROVIDER_COOKIE] === 'openid') {
      const user = userSchema.safeParse(req.user);
      return readOpenID(req, {
        id: userId,
        tenantId: (user.success && user.data.tenantId) || undefined,
      });
    }
    const refreshToken = req.cookies?.[REFRESH_TOKEN_COOKIE];
    return deps.browserSessions.read({
      userId,
      refreshToken: typeof refreshToken === 'string' ? refreshToken : undefined,
      graceMs: getRefreshGraceMs(),
    });
  }

  return {
    session,
    issue(res, claims, lifetimeMs) {
      const signed = jwt.sign({ ...claims }, deps.sessionSecret, {
        algorithm: 'HS256',
        issuer,
        audience,
        expiresIn: Math.ceil(lifetimeMs / 1000),
      });
      res.cookie(deps.cookie + claims.flowId, signed, {
        httpOnly: true,
        secure: shouldUseSecureCookie(),
        sameSite: 'lax',
        maxAge: lifetimeMs,
        path: cookiePath,
      });
      setOAuthCsrfCookie(
        res,
        claims.flowId,
        callbackPath,
        lifetimeMs,
        OAUTH_CSRF_COOKIE + claims.flowId,
      );
    },
    read(req, flowId) {
      const token = req.cookies?.[deps.cookie + flowId];
      if (typeof token !== 'string') return null;
      try {
        const decoded = jwt.verify(token, deps.sessionSecret, {
          algorithms: ['HS256'],
          issuer,
          audience,
        });
        const parsed = deps.schema.safeParse(decoded);
        return parsed.success && parsed.data.flowId === flowId ? parsed.data : null;
      } catch {
        return null;
      }
    },
    /** Every check the request alone can answer. Passing them spends the flow's CSRF cookie. */
    owns(req, res, claims) {
      const tenantId = getTenantId() || undefined;
      const user = userSchema.safeParse(req.user);
      return (
        (!tenantId || tenantId === claims.tenantId) &&
        (!user.success ||
          (user.data.id === claims.userId &&
            (user.data.tenantId || undefined) === claims.tenantId)) &&
        validateOAuthSession(req, claims.userId) &&
        validateOAuthCsrf(req, res, claims.flowId, callbackPath, OAUTH_CSRF_COOKIE + claims.flowId)
      );
    },
    live: (req, claims) => isBrowserSessionLive(deps.browserSessions, req, claims),
    clear(res, flowId) {
      res.clearCookie(deps.cookie + flowId, { path: cookiePath });
    },
  };
}
