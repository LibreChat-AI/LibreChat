import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import type { BackgroundSignInRun } from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import type { IUser } from '@librechat/data-schemas';
import type { BackgroundSignIn, BackgroundSignInPrincipal } from './service';
import {
  BACKGROUND_SIGN_IN_UNAVAILABLE_CODE,
  BackgroundSignInError,
  BackgroundSignInRequiredError,
} from './errors';
import { isChannelMessage, isContinuation, isTriggered } from '~/agents/chat/origin';
import { getBackgroundResponseWorkerRecord } from '~/agents/responses/worker';
import { bindUpstreamTokens } from '~/auth/openid/upstream';
import { shouldUseSecureCookie } from '~/oauth/csrf';
import { getSafeErrorMetadata } from '~/utils';

export const BACKGROUND_SIGN_IN_COOKIE = 'background_sign_in';
/** Appended to the page a user returns to, as `connected` or `failed`. */
export const BACKGROUND_SIGN_IN_RESULT_PARAM = 'background_sign_in';

type RunRequest = Request & {
  user?: IUser;
  apiKeyId?: string;
  apiKeyBound?: boolean;
};

export interface BackgroundSignInHttpDependencies {
  signIn: BackgroundSignIn;
  /** Where the identity provider returns to: the ordinary OpenID callback. */
  redirectUri: string;
  clientUrl: string;
  /** Whether a key belongs to an integration, such as a channel, rather than to its owner. */
  isBoundKey(keyId: string, userId: string): Promise<boolean>;
  /** Whether a bound key runs for a channel in which every member acts as themselves. */
  isPerUserKey(keyId: string, userId: string): Promise<boolean>;
}

/** Express handlers. Each sits behind the authentication that fills the fields it reads. */
export interface BackgroundSignInHttp {
  status(req: RunRequest, res: Response): Promise<void>;
  start(req: RunRequest, res: Response): Promise<void>;
  remove(req: RunRequest, res: Response): Promise<void>;
  /** Placed ahead of the ordinary OpenID callback; passes on every sign-in that is not its own. */
  callback(req: Request, res: Response, next: NextFunction): Promise<void>;
  /** Placed ahead of a run, after authentication. Gives it the user's tokens or refuses it. */
  attach(req: RunRequest, res: Response, next: NextFunction): Promise<void>;
}

const NO_ORIGIN = 'http://return.invalid';

/** A path inside this application, so a finished sign-in can never be sent to another site. */
export function isReturnPath(value: string): boolean {
  if (!value.startsWith('/') || /[\\\p{Cc}]/u.test(value)) return false;
  try {
    return new URL(value, NO_ORIGIN).origin === NO_ORIGIN;
  } catch {
    return false;
  }
}

const startSchema = z.object({ returnTo: z.string().max(512).refine(isReturnPath) }).strict();

export function toBackgroundSignInPrincipal(user: IUser): BackgroundSignInPrincipal {
  return {
    id: String(user._id ?? user.id),
    provider: user.provider,
    tenantId: user.tenantId,
    openidId: user.openidId,
    openidIssuer: user.openidIssuer,
    role: user.role,
  };
}

export function createBackgroundSignInHttp({
  signIn,
  clientUrl,
  redirectUri,
  isBoundKey,
  isPerUserKey,
}: BackgroundSignInHttpDependencies): BackgroundSignInHttp {
  /** Read per request: a deployment without OpenID need not have a usable address here. */
  const cookieOptions = () => ({ path: new URL(redirectUri).pathname });
  /** Joined, not resolved, so an application served under a path keeps that path. */
  const clientBase = clientUrl.replace(/\/+$/, '');

  const fail = (res: Response, error: unknown): void => {
    if (error instanceof BackgroundSignInError) {
      res.status(error.statusCode).json({ error: error.code });
      return;
    }
    logger.error('[backgroundSignIn] Request failed', getSafeErrorMetadata(error));
    res.status(503).json({ error: 'unavailable' });
  };

  const authenticated =
    (handler: (user: BackgroundSignInPrincipal, req: Request, res: Response) => Promise<void>) =>
    async (req: RunRequest, res: Response): Promise<void> => {
      res.set('Cache-Control', 'no-store');
      if (!req.user) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
      try {
        await handler(toBackgroundSignInPrincipal(req.user), req, res);
      } catch (error) {
        fail(res, error);
      }
    };

  /** Which kind of unattended run a request is; null when its user sent it, or sent a token. */
  async function runOf(req: RunRequest): Promise<BackgroundSignInRun | null> {
    if (req.user?.federatedTokens?.access_token) return null;
    /** In a shared channel another person's message can run as the owner, so none gets a sign-in. */
    const channelRun = async (keyId: string, userId: string) =>
      (await isPerUserKey(keyId, userId)) ? 'channels' : null;
    if (req.apiKeyId && !req.apiKeyBound) return 'apiKeys';
    if (req.apiKeyId) {
      if (!req.user || !(await signIn.isEnabled())) return null;
      return channelRun(req.apiKeyId, toBackgroundSignInPrincipal(req.user).id);
    }
    const record = getBackgroundResponseWorkerRecord(req);
    if (record?.sourceKeyId) {
      /** Reading the key costs a query, so not while this is turned off. */
      if (!(await signIn.isEnabled())) return null;
      const { sourceKeyId, userId } = record;
      return (await isBoundKey(sourceKeyId, userId)) ? channelRun(sourceKeyId, userId) : 'apiKeys';
    }
    if (isChannelMessage(req)) return 'channels';
    return isTriggered(req) ? 'automations' : null;
  }

  return {
    status: authenticated(async (user, _req, res) => {
      res.json(await signIn.status(user));
    }),
    start: authenticated(async (user, req, res) => {
      const body = startSchema.safeParse(req.body);
      if (!body.success) {
        res.status(400).json({ error: 'invalid_return_path' });
        return;
      }
      const { url, flow, maxAgeMs } = await signIn.begin(user, body.data.returnTo);
      res.cookie(BACKGROUND_SIGN_IN_COOKIE, flow, {
        ...cookieOptions(),
        maxAge: maxAgeMs,
        httpOnly: true,
        sameSite: 'lax',
        secure: shouldUseSecureCookie(),
      });
      res.json({ url });
    }),
    remove: authenticated(async (user, _req, res) => {
      await signIn.revoke(user, 'user_request');
      res.status(204).end();
    }),
    async callback(req, res, next) {
      const flow: unknown = req.cookies?.[BACKGROUND_SIGN_IN_COOKIE];
      const { state } = req.query;
      if (typeof flow !== 'string' || typeof state !== 'string') return next();
      const returnTo = await signIn.recognize(flow, state);
      if (returnTo == null) return next();

      res.clearCookie(BACKGROUND_SIGN_IN_COOKIE, cookieOptions());
      res.set('Cache-Control', 'no-store');
      const target = new URL(`${clientBase}${isReturnPath(returnTo) ? returnTo : '/'}`);
      /** The registered address with the provider's answer, whatever path a proxy removed. */
      const answer = new URL(redirectUri);
      answer.search = new URL(req.originalUrl, NO_ORIGIN).search;
      try {
        await signIn.complete(flow, answer);
        target.searchParams.set(BACKGROUND_SIGN_IN_RESULT_PARAM, 'connected');
      } catch (error) {
        logger.warn('[backgroundSignIn] Sign-in not stored', getSafeErrorMetadata(error));
        target.searchParams.set(BACKGROUND_SIGN_IN_RESULT_PARAM, 'failed');
      }
      res.redirect(target.href);
    },
    async attach(req, res, next) {
      try {
        const { user } = req;
        const worker = getBackgroundResponseWorkerRecord(req);
        const run = user ? await runOf(req) : null;
        if (!user || !run) return next();
        const principal = toBackgroundSignInPrincipal(user);
        /** A queued run is logged when a worker takes it up, not when it is accepted. */
        const queued = worker == null && req.body?.background === true;
        const source = await signIn.source(run, principal, queued ? null : 'used');
        if (!source) return next();
        /** Also kept on the user, where the headers of a model endpoint read it. */
        const provide = async (options?: Parameters<typeof source>[0]) =>
          (user.federatedTokens = await source(options));
        await provide();
        bindUpstreamTokens(req, principal.id, provide);
      } catch (error) {
        if (error instanceof BackgroundSignInRequiredError) {
          /** Work its user already started goes on as it did before, without their token. */
          if (isContinuation(req)) return next();
          /** To the server's own dispatchers a 401 is about their credential, not the user's. */
          const dispatched = isTriggered(req) || getBackgroundResponseWorkerRecord(req) != null;
          res.status(dispatched ? 403 : error.statusCode).json({
            /** Where the trigger host reads the reason a delivery was refused. */
            ...(dispatched ? { code: error.code } : {}),
            error: {
              type: 'authentication_error',
              code: error.code,
              reason: error.reason,
              message: error.message,
            },
          });
          return;
        }
        logger.error('[backgroundSignIn] Run not started', getSafeErrorMetadata(error));
        res.status(503).json({
          error: {
            type: 'server_error',
            code: BACKGROUND_SIGN_IN_UNAVAILABLE_CODE,
            message: 'The stored sign-in is temporarily unavailable',
          },
        });
        return;
      }
      next();
    },
  };
}
