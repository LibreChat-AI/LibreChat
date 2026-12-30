import crypto from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { defaultTwoFactorConfig } from 'librechat-data-provider';
import type { IUser, AuthMethod } from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';
import type { Session } from 'express-session';
import type { Keyv } from 'keyv';
import type { TwoFactorConfigReader, TwoFactorTokenCredential } from './twoFactor';
import type { OpenIDRefreshRecoveryService } from './openid/recovery';
import type { SignInListener } from './renewal';
import type { OnceCache } from '~/cache/sealed';
import type { Sealer } from '~/crypto/sealer';
import {
  generateTwoFactorLoginChallengeToken,
  isTokenRetired,
  readTwoFactorConfig,
  tokenLifetime,
} from './twoFactor';
import { generateAdminExchangeCode, isAdminPanelRedirect } from './exchange';
import { isAuthUserDeletionFenced } from './userDocCache';
import { resolveAuthMethod } from './authMethod';
import { onceCache } from '~/cache/sealed';
import { passSignInBanCheck } from './ban';

/** Holds the secret half of a waiting sign-in, so only the browser that began it can finish it. */
export const EXTERNAL_SIGN_IN_COOKIE = 'twoFactorSignIn';

const ID_PATTERN = /^[a-f0-9]{64}$/;

type SendOpenIDAuthResponse = OpenIDRefreshRecoveryService['sendOpenIDAuthResponse'];
type OpenIDTokenset = Parameters<SendOpenIDAuthResponse>[0]['tokenset'];

/** The account a provider's strategy signed in, with the tokens the provider sent along. */
type ExternalUser = IUser & { tokenset?: OpenIDTokenset };

type ExternalRequest = Request & {
  user?: IUser;
  authInfo?: { refreshToken?: string };
  pkceChallenge?: string;
  banned?: boolean;
};

type SessionRequest = Request & { session?: Session & { openidLogoutIdToken?: string } };

/** What finishing a sign-in needs from the provider's answer. It can wait in a store. */
export interface ExternalSignIn {
  userId: string;
  redirectUri: string;
  pkceChallenge?: string;
  /** Google's, for the admin panel to renew its session with. */
  refreshToken?: string;
  tokenset?: OpenIDTokenset;
  /** When the provider answered (ms epoch): `expires_in` counts from here. */
  answeredAt: number;
}

export interface ExternalSignInSettings {
  clientDomain?: string;
  adminPanelUrl: string;
  /** Signs the challenge that the code page sends back. */
  jwtSecret?: string;
  /** How long a session token of the admin panel lasts (ms). */
  sessionExpiry: number;
  /** Whether an OpenID session runs on the provider's own tokens. */
  reuseOpenIDTokens: boolean;
  /** Whether signing out also ends the session at the OpenID provider. */
  useEndSessionEndpoint: boolean;
  secureCookies: boolean;
}

export interface ExternalSignInDependencies {
  /** Read for each sign-in. */
  getSettings: () => ExternalSignInSettings;
  getStore: () => Keyv;
  getExchangeStore: () => Keyv;
  getSealer: () => Sealer | undefined;
  getAppConfig: TwoFactorConfigReader;
  getUserById: (userId: string, projection: string) => Promise<IUser | null>;
  checkBan: (
    req: ExternalRequest,
    res: Response,
    next: (error?: unknown) => void,
  ) => Promise<unknown>;
  generateToken: (user: IUser, expiresIn: number) => Promise<string>;
  setAuthTokens: (
    userId: IUser['_id'],
    res: Response,
    session: null,
    req: Request,
    options: { authMethod?: AuthMethod },
  ) => Promise<string>;
  syncUserEntraGroupMemberships: (
    user: IUser,
    accessToken: string | undefined,
    session: null,
    allowed: unknown,
  ) => Promise<unknown>;
  sendOpenIDAuthResponse: SendOpenIDAuthResponse;
  clearOpenIDAuthTokens: (req: Request, res: Response, userId: string, tenantId?: string) => void;
  onSignIn: SignInListener;
}

export interface FinishedSignIn {
  redirectTo: string;
  user: IUser;
  /** The admin panel makes its session itself, from the exchange code in `redirectTo`. */
  admin: boolean;
}

export interface ExternalSignInService {
  /** Answers a provider's callback: with a session, or with the page that asks for the code. */
  createHandler(
    redirectUri: string,
  ): (req: ExternalRequest, res: Response, next: NextFunction) => Promise<void>;
  /** Whether the sign-in still waits, and began in this browser. */
  isWaiting(req: Request, credential: TwoFactorTokenCredential): Promise<boolean>;
  /** Finishes the sign-in once its code was right. `null`: it is over, or the account changed. */
  finish(
    req: SessionRequest,
    res: Response,
    credential: TwoFactorTokenCredential,
  ): Promise<FinishedSignIn | null>;
  /** Takes back the session `finish` made, on the same response. */
  withdraw(req: SessionRequest, res: Response, user: Pick<IUser, '_id' | 'tenantId'>): void;
}

const hash = (id: string): string => crypto.createHash('sha256').update(id).digest('hex');

/** The provider's object without its methods, with its lifetime counted from now. */
function readTokenset(signIn: ExternalSignIn): OpenIDTokenset | undefined {
  const { tokenset, answeredAt } = signIn;
  if (typeof tokenset?.expires_in !== 'number') return tokenset;
  const waited = Math.floor((Date.now() - answeredAt) / 1000);
  return waited > 0
    ? { ...tokenset, expires_in: Math.max(0, tokenset.expires_in - waited) }
    : tokenset;
}

/**
 * Sign-ins through Google, OpenID, SAML and the other providers. An account with two-factor on
 * gets a session only after its code, whatever way it signs in. Until then the provider's answer
 * waits on the server: sealed, for as long as the challenge, and it is given out once.
 */
export function createExternalSignIn(deps: ExternalSignInDependencies): ExternalSignInService {
  const waiting = (): OnceCache<ExternalSignIn> =>
    onceCache<ExternalSignIn>(deps.getStore(), deps.getSealer());

  const cookieOptions = () => ({
    httpOnly: true,
    secure: deps.getSettings().secureCookies,
    sameSite: 'strict' as const,
  });

  function describe(req: ExternalRequest, user: ExternalUser, redirectUri: string): ExternalSignIn {
    return {
      userId: String(user._id),
      redirectUri,
      pkceChallenge: req.pkceChallenge,
      refreshToken: user.provider === 'google' ? req.authInfo?.refreshToken : undefined,
      tokenset: user.provider === 'openid' ? user.tokenset : undefined,
      answeredAt: Date.now(),
    };
  }

  /** Everything that follows a sign-in, whether or not it had to wait for a code. */
  async function complete(
    req: SessionRequest,
    res: Response,
    user: IUser,
    signIn: ExternalSignIn,
  ): Promise<FinishedSignIn> {
    const { redirectUri } = signIn;
    const settings = deps.getSettings();
    const tokenset = readTokenset(signIn);
    const reuse = user.provider === 'openid' && settings.reuseOpenIDTokens;

    if (isAdminPanelRedirect(redirectUri, settings.adminPanelUrl, settings.clientDomain ?? '')) {
      const token = await deps.generateToken(user, settings.sessionExpiry);
      const url = new URL(redirectUri);
      const code = await generateAdminExchangeCode(
        deps.getExchangeStore(),
        user,
        token,
        reuse ? tokenset?.refresh_token : signIn.refreshToken,
        url.origin,
        signIn.pkceChallenge,
        Date.now() + settings.sessionExpiry,
        deps.getSealer(),
      );
      url.searchParams.set('code', code);
      logger.info(`[OAuth] Admin panel redirect with exchange code for user: ${user._id}`);
      return { redirectTo: url.toString(), user, admin: true };
    }

    if (reuse) {
      if (!tokenset) throw new Error('The OpenID sign-in has no tokens');
      await deps.syncUserEntraGroupMemberships(
        user,
        tokenset.access_token,
        null,
        req.app?.locals.entraGroupFilter,
      );
      await deps.sendOpenIDAuthResponse({
        tokenset,
        user,
        openidSubject: user.openidId,
        openidIssuer: user.openidIssuer,
        discardSessionTokens: true,
        req,
        res,
      });
    } else {
      await deps.setAuthTokens(user._id, res, null, req, {
        authMethod: resolveAuthMethod(user.provider),
      });
      if (user.provider === 'openid' && settings.useEndSessionEndpoint && req.session) {
        req.session.openidLogoutIdToken = tokenset?.id_token;
      }
    }
    return { redirectTo: redirectUri, user, admin: false };
  }

  /** Keeps the provider's answer and sends the browser to the page that asks for the code. */
  async function ask(
    res: Response,
    user: IUser,
    signIn: ExternalSignIn,
    config: Awaited<ReturnType<typeof readTwoFactorConfig>>,
  ): Promise<void> {
    const { clientDomain, jwtSecret } = deps.getSettings();
    if (!jwtSecret) throw new Error('JWT_SECRET is not set');
    const id = crypto.randomBytes(32).toString('hex');
    const name = hash(id);
    const ttl = tokenLifetime('loginChallengeTtlSeconds', config) * 1000;
    if (!(await waiting().set(name, signIn, ttl))) {
      throw new Error('The sign-in could not be kept for its two-factor code');
    }
    const token = generateTwoFactorLoginChallengeToken(
      signIn.userId,
      jwtSecret,
      config,
      resolveAuthMethod(user.provider),
      name,
    );
    res.cookie(EXTERNAL_SIGN_IN_COOKIE, id, { ...cookieOptions(), maxAge: ttl });
    res.set('Cache-Control', 'no-store');
    res.redirect(
      `${(clientDomain ?? '').replace(/\/+$/, '')}/login/2fa?${new URLSearchParams({ tempToken: token })}`,
    );
  }

  return {
    createHandler: (redirectUri) => async (req, res, next) => {
      try {
        if (res.headersSent) return;
        if (!(await passSignInBanCheck(deps.checkBan, req, res, deps.getSettings().clientDomain)))
          return;

        const user: ExternalUser | undefined = req.user;
        if (!user) throw new Error('The sign-in has no account');
        const signIn = describe(req, user, redirectUri);

        if (user.twoFactorEnabled) {
          const config = await readTwoFactorConfig(deps.getAppConfig);
          if (config?.externalSignIn ?? defaultTwoFactorConfig.externalSignIn) {
            return await ask(res, user, signIn, config);
          }
        }

        const { redirectTo, admin } = await complete(req, res, user, signIn);
        res.redirect(redirectTo);
        if (!admin) deps.onSignIn(user);
      } catch (error) {
        logger.error('Error in setting authentication tokens:', error);
        next(error);
      }
    },

    async isWaiting(req, { signIn, userId }) {
      const id: unknown = req.cookies?.[EXTERNAL_SIGN_IN_COOKIE];
      if (!signIn || typeof id !== 'string' || !ID_PATTERN.test(id) || hash(id) !== signIn) {
        return false;
      }
      return (await waiting().get(signIn))?.userId === userId;
    },

    async finish(req, res, credential) {
      const { userId } = credential;
      if (!credential.signIn) return null;
      const user = await deps.getUserById(userId, '+agentTriggerDeletionStartedAt');
      if (
        !user?.twoFactorEnabled ||
        isAuthUserDeletionFenced(user) ||
        isTokenRetired(credential, user)
      ) {
        return null;
      }
      const signIn = await waiting().take(credential.signIn);
      if (signIn?.userId !== userId) return null;
      req.user = user;
      const finished = await complete(req, res, user, signIn);
      res.clearCookie(EXTERNAL_SIGN_IN_COOKIE, cookieOptions());
      return finished;
    },

    withdraw(req, res, user) {
      deps.clearOpenIDAuthTokens(req, res, String(user._id), user.tenantId);
      delete req.session?.openidLogoutIdToken;
    },
  };
}
