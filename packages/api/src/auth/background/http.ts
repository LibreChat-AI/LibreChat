import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import type { BackgroundSignInRun } from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import type { IUser } from '@librechat/data-schemas';
import type {
  BackgroundSignIn,
  BackgroundSignInPrincipal,
  BackgroundSignInSource,
  BackgroundSignInTokens,
} from './service';
import type { OpenIDLogin } from './provider';
import {
  BACKGROUND_SIGN_IN_UNAVAILABLE_CODE,
  BackgroundSignInError,
  BackgroundSignInRequiredError,
  BackgroundSignInUnavailableError,
  BACKGROUND_SIGN_IN_UNAVAILABLE_MESSAGE,
} from './errors';
import { isChannelMessage, isContinuation, isTriggered } from '~/agents/chat/origin';
import { bindUpstreamTokens, readUpstreamTokens } from '~/auth/openid/upstream';
import { getBackgroundResponseWorkerRecord } from '~/agents/responses/worker';
import { shouldUseSecureCookie } from '~/oauth/csrf';
import { getSafeErrorMetadata } from '~/utils';
import { refuseTokens } from '~/utils/oidc';

export const BACKGROUND_SIGN_IN_COOKIE = 'background_sign_in';
/** Appended to the page a user returns to, as `connected` or `failed`. */
export const BACKGROUND_SIGN_IN_RESULT_PARAM = 'background_sign_in';

type RunRequest = Request & {
  user?: IUser;
  apiKeyId?: string;
  apiKeyBound?: boolean;
};

/** A run that may carry its user's stored sign-in. */
export interface EligibleRun {
  run: BackgroundSignInRun;
  /** Asked again whenever the run needs a token later on. Absent where nothing can change it. */
  isEligible?(): Promise<boolean>;
}

export interface BackgroundSignInHttpDependencies {
  signIn: BackgroundSignIn;
  getLogin(): Pick<OpenIDLogin, 'redirectUri'>;
  clientUrl: string;
  /** Which kind of run a key starts; null where it must not carry its owner's stored sign-in. */
  runOfKey(keyId: string, userId: string): Promise<EligibleRun | null>;
  /** The same for a message the trigger host brings from a channel. */
  runOfChannelMessage(): Promise<EligibleRun | null>;
  /** Set in a process that only executes runs: the one that signs people in answers instead. */
  remote?(): RemoteSignIn | undefined;
}

export type RemoteTokenSource = (
  options?: Parameters<BackgroundSignInSource>[0],
) => Promise<BackgroundSignInTokens | null>;

/** Gives a run its user's tokens, or null when it carries none. It knows the run by itself. */
export interface RemoteSignIn {
  source(): RemoteTokenSource;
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
  getLogin,
  runOfKey,
  runOfChannelMessage,
  remote,
}: BackgroundSignInHttpDependencies): BackgroundSignInHttp {
  /** Read per request: a deployment without OpenID need not have a usable address here. */
  const cookieOptions = () => ({ path: new URL(getLogin().redirectUri).pathname });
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
  async function runOf(req: RunRequest, user: IUser): Promise<EligibleRun | null> {
    if (user.federatedTokens?.access_token || readUpstreamTokens(req, user)) return null;
    if (req.apiKeyId && !req.apiKeyBound) return { run: 'apiKeys' };
    const record = getBackgroundResponseWorkerRecord(req);
    const keyId = req.apiKeyId ?? record?.sourceKeyId;
    if (keyId) {
      /** Reading the key costs a query, so not while this is turned off. */
      if (!(await signIn.isEnabled())) return null;
      return runOfKey(keyId, record?.userId ?? toBackgroundSignInPrincipal(user).id);
    }
    if (isChannelMessage(req)) return runOfChannelMessage();
    return isTriggered(req) ? { run: 'automations' } : null;
  }

  /** The source of a run's tokens, or null when it carries none. */
  async function sourceOf(req: RunRequest, user: IUser): Promise<RemoteTokenSource | null> {
    const web = remote?.();
    if (web) {
      if (user.federatedTokens?.access_token || readUpstreamTokens(req, user)) return null;
      const isUnattended =
        req.apiKeyId != null || getBackgroundResponseWorkerRecord(req) != null || isTriggered(req);
      if (!isUnattended || user.provider !== 'openid') return null;
      return (await signIn.isEnabled()) ? web.source() : null;
    }
    const eligible = await runOf(req, user);
    if (!eligible) return null;
    const { run, isEligible } = eligible;
    /** A queued run is logged when a worker takes it up, not when it is accepted. */
    const queued = getBackgroundResponseWorkerRecord(req) == null && req.body?.background === true;
    const source = await signIn.source(
      run,
      toBackgroundSignInPrincipal(user),
      queued ? null : 'used',
    );
    if (!source || !isEligible) return source;
    let started = false;
    return async (options) => {
      if (started && !(await isEligible())) throw new BackgroundSignInRequiredError('not_eligible');
      const tokens = await source(options);
      started = true;
      return tokens;
    };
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
      const answer = new URL(getLogin().redirectUri);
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
      /** Lets whatever needs the token ask for it. Set once the run is known to have a source. */
      let bind: (() => void) | undefined;
      try {
        const { user } = req;
        const source = user ? await sourceOf(req, user) : null;
        if (!user || !source) return next();
        bind = () =>
          bindUpstreamTokens(req, toBackgroundSignInPrincipal(user).id, async (options) => {
            try {
              const renewed = await source(options);
              if (!renewed) throw new BackgroundSignInRequiredError('not_eligible');
              user.federatedTokens = renewed;
              return renewed;
            } catch (error) {
              const { reason } = error instanceof BackgroundSignInRequiredError ? error : {};
              if (reason === 'not_eligible') user.federatedTokens = undefined;
              throw error;
            }
          });
        const tokens = await source();
        if (!tokens) return next();
        /** Also kept on the user, where the headers of a model endpoint read it. */
        user.federatedTokens = tokens;
        bind();
      } catch (error) {
        const missing = error instanceof BackgroundSignInRequiredError;
        /** Work its user already started goes on as it did before, without their token. */
        if (missing && isContinuation(req)) return next();
        if (req.user && bind && !(await signIn.isRequired().catch(() => true))) {
          if (!missing)
            logger.warn('[backgroundSignIn] Not usable for now', getSafeErrorMetadata(error));
          /** Whatever asks for the token is told, at the moment it asks. */
          req.user.federatedTokens = refuseTokens(
            missing ? error : new BackgroundSignInUnavailableError(),
          );
          bind();
          return next();
        }
        if (missing) {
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
            message: BACKGROUND_SIGN_IN_UNAVAILABLE_MESSAGE,
          },
        });
        return;
      }
      next();
    },
  };
}
