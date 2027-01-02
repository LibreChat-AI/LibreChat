import { logger } from '@librechat/data-schemas';
import {
  CREDENTIAL_RETIREMENT_INCOMPLETE_CODE,
  TWO_FACTOR_SIGN_IN_EXPIRED_CODE,
  TWO_FACTOR_FEDERATED_LOGIN_BLOCKED_CODE,
} from 'librechat-data-provider';
import type { AuthMethod, TwoFactorEnrollmentUpdate } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type {
  ConsumeTOTPStep,
  TwoFactorConfigReader,
  TwoFactorEnrollmentRequest,
  TwoFactorEnrollmentDependencies,
  StoredTwoFactorAccount,
  TwoFactorTokenCredential,
} from './twoFactor';
import type { UserDocumentId } from '~/auth/verification';
import type { ExternalSignInService } from './external';
import type { SignInListener } from './renewal';
import {
  TOKEN_RETIREMENT_FIELDS,
  hasPasswordResetSince,
  restampRetirementCutoff,
  acknowledgeTwoFactorSetup,
  confirmTwoFactorSetup,
  finalizeTwoFactorSetup,
  generateTwoFactorSetupAcknowledgementToken,
  generateTwoFactorSetupFinalizationToken,
  isCredentialLoginBlockedByTwoFactorPolicy,
  isEnrollmentSupersededByRecovery,
  isTwoFactorSetupEligible,
  isTokenRetired,
  recheckMintedCredential,
  clearSessionCookies,
  withdrawMintedSession,
  verifyTwoFactorLoginChallengeToken,
  readTwoFactorConfig,
} from './twoFactor';
import { sanitizeAzureUser } from '~/cdn/response';
import { getAuthorizingCredential } from './gates';
import { getRefreshGraceMs } from './localRefresh';
import { markProviderSignIn } from '~/oauth/csrf';
import { sanitizeUserForResponse } from './user';
import { clearCloudFrontCookies } from '~/cdn';
import { acceptTOTP } from './totp';

type LoginChallengeBody = { tempToken?: string; token?: string; backupCode?: string };
type SetupBody = { token?: string };
type ChallengeRequest = Request<Record<string, string>, object, LoginChallengeBody>;
type SetupRequest = Request<Record<string, string>, object, SetupBody> & {
  user?: { id: string };
  twoFactorEnrollmentNonce?: string;
  twoFactorSetupCancelledAt?: Date | null;
  /** The login method carried by the setup/acknowledgement/finalization token this request
   *  presented, stamped by the matching `require...` middleware in `./twoFactor`. */
  twoFactorEnrollmentAuthMethod?: AuthMethod;
};
type CancelRequest = TwoFactorEnrollmentRequest & {
  cookies?: { refreshToken?: string };
};

/** Read the cutoff for the conditional cancel write and the metadata used to clear cookies. */
const CANCEL_ENROLLMENT_PROJECTION = '+twoFactorSetupCancelledAt _id tenantId orgId storageRegion';

type ClearedEnrollmentNonces = {
  twoFactorAcknowledgementNonceHash: null;
  twoFactorFinalizationNonceHash: null;
};

export function clearEnrollmentNonces<T extends TwoFactorEnrollmentUpdate>(
  update: T,
): Omit<T, keyof ClearedEnrollmentNonces> & ClearedEnrollmentNonces {
  return {
    ...update,
    twoFactorAcknowledgementNonceHash: null,
    twoFactorFinalizationNonceHash: null,
  };
}

export type TwoFactorDisableUpdate = {
  totpSecret: null;
  backupCodes: never[];
  twoFactorEnabled: false;
  pendingTotpSecret: null;
  pendingBackupCodes: never[];
} & ClearedEnrollmentNonces;

/** Turns two-factor off: the secret, the backup codes and whatever a setup had staged. */
export const createTwoFactorDisableUpdate = (): TwoFactorDisableUpdate =>
  clearEnrollmentNonces({
    totpSecret: null,
    backupCodes: [],
    twoFactorEnabled: false,
    pendingTotpSecret: null,
    pendingBackupCodes: [],
  });

type SetupWrite = {
  pendingTotpSecret: string;
  pendingBackupCodes: NonNullable<TwoFactorEnrollmentUpdate['pendingBackupCodes']>;
} & ClearedEnrollmentNonces;

/** Writes setup state only if the required setup token survived the cancellation fence. */
export function createFinishTwoFactorSetup(deps: {
  updateUser: (userId: string, update: SetupWrite) => Promise<{ email?: string } | null>;
  updateTwoFactorEnrollment: TwoFactorEnrollmentDependencies['updateTwoFactorEnrollment'];
}) {
  return async (
    req: TwoFactorEnrollmentRequest,
    res: Response,
    input: {
      userId: string;
      encryptedSecret: string;
      backupCodes: NonNullable<TwoFactorEnrollmentUpdate['pendingBackupCodes']>;
      plainCodes: string[];
      otpauthUrl: (email: string) => string;
      email?: string;
    },
  ): Promise<Response> => {
    const update = clearEnrollmentNonces({
      pendingTotpSecret: input.encryptedSecret,
      pendingBackupCodes: input.backupCodes,
    });
    const cutoff = req.twoFactorSetupCancelledAt;
    const user =
      cutoff === undefined
        ? await deps.updateUser(input.userId, update)
        : await deps.updateTwoFactorEnrollment(
            input.userId,
            { twoFactorSetupCancelledAt: cutoff },
            update,
          );
    if (!user)
      return res.status(401).json({ message: 'Invalid or expired two-factor setup token' });
    return res.status(200).json({
      otpauthUrl: input.otpauthUrl(
        ('email' in user && typeof user.email === 'string' && user.email) || input.email || '',
      ),
      backupCodes: input.plainCodes,
    });
  };
}

/** The stored state an opt-in promotion or a cutoff re-stamp is conditioned on. */
export interface EnrollmentWriteGuard {
  pendingTotpSecret?: string;
  totpSecret?: string;
  twoFactorEnrolledAt?: Date;
}

export type EnrollmentUserWrite = (
  userId: string,
  update: TwoFactorEnrollmentUpdate,
  expectedState: EnrollmentWriteGuard,
) => Promise<StoredTwoFactorAccount | null>;

export interface EnrollmentControllerDependencies
  extends Omit<TwoFactorEnrollmentDependencies, 'getUserById' | 'getTOTPSecret'> {
  endpoint?: string;
  onSignIn?: SignInListener;
  /** Finishes sign-ins through an outside provider that wait for this code. */
  externalSignIn?: Pick<ExternalSignInService, 'isWaiting' | 'finish' | 'withdraw'>;
  getAppConfig?: TwoFactorConfigReader;
  updateUser: EnrollmentUserWrite;
  /** Resolves once no cached auth document from before the enrollment can be served. */
  awaitAuthUserDocEviction: (userId: string) => Promise<void>;
  getUserById: (userId: string, projection: string) => Promise<StoredTwoFactorAccount | null>;
  getTOTPSecret: (storedSecret: string | null | undefined) => Promise<string | null>;
  consumeTOTPStep: ConsumeTOTPStep;
  verifyBackupCode: (input: {
    user: StoredTwoFactorAccount;
    backupCode: string;
  }) => Promise<boolean>;
  findSession: (
    query: { userId: string; refreshToken: string },
    options: { lean: false; graceMs?: number },
  ) => Promise<RotatableSession | null>;
  deleteSession: (query: { sessionId: string }) => Promise<unknown>;
  deleteAllUserSessions: (input: { userId: string }) => Promise<object>;
  clearCloudFrontCookies: typeof clearCloudFrontCookies;
  setAuthTokens: (
    userId: UserDocumentId,
    res: Response,
    unused: null,
    req: Request,
    options?: { authMethod?: AuthMethod },
  ) => Promise<string>;
}

const sanitizeUser = (user: StoredTwoFactorAccount, endpoint?: string) => ({
  ...sanitizeAzureUser(sanitizeUserForResponse(user), endpoint),
  id: user._id.toString(),
});

interface EnrollmentControllers {
  verify2FAWithTempToken: (req: ChallengeRequest, res: Response) => Promise<Response>;
  confirm2FASetupWithTempToken: (req: SetupRequest, res: Response) => Promise<Response>;
  acknowledge2FASetup: (req: SetupRequest, res: Response) => Promise<Response>;
  finalize2FASetup: (req: SetupRequest, res: Response) => Promise<Response>;
  cancel2FASetup: (req: CancelRequest, res: Response) => Promise<Response>;
}

/**
 * Retires every credential an enrollment supersedes: the stored sessions, the in-flight window of
 * the cutoff, and any cached auth document still missing it. Every step runs even when an earlier
 * one fails, and the caller mints nothing unless all of them succeeded.
 */
async function retireForEnrollment(
  userId: string,
  enrolledAt: Date | undefined,
  deleteSessions: () => Promise<unknown>,
  deps: Pick<EnrollmentControllerDependencies, 'updateUser' | 'awaitAuthUserDocEviction'>,
): Promise<boolean> {
  const restamp = async () => {
    if (!enrolledAt) {
      return;
    }
    await restampRetirementCutoff('twoFactorEnrolledAt', userId, enrolledAt, (cutoff, expected) =>
      deps.updateUser(userId, cutoff, expected),
    );
  };
  let complete = true;
  for (const [label, step] of [
    ['revoke sessions', deleteSessions],
    ['re-date the enrollment cutoff', restamp],
    ['settle the auth cache', () => deps.awaitAuthUserDocEviction(userId)],
  ] as const) {
    try {
      await step();
    } catch (error) {
      complete = false;
      logger.error(`[enrollment] Failed to ${label} for user ${userId}`, error);
    }
  }
  return complete;
}

const RETIREMENT_INCOMPLETE_BODY = {
  code: CREDENTIAL_RETIREMENT_INCOMPLETE_CODE,
  message: 'Two-factor authentication is on, but other sessions may stay signed in. Sign in again.',
};

const CHALLENGE_EXPIRED_BODY = {
  code: TWO_FACTOR_SIGN_IN_EXPIRED_CODE,
  message: 'Invalid or expired temporary token',
};

const SIGN_IN_EXPIRED_BODY = {
  code: TWO_FACTOR_SIGN_IN_EXPIRED_CODE,
  message: 'This sign-in is over. Sign in again.',
};

export function createEnrollmentControllers(
  deps: EnrollmentControllerDependencies,
): EnrollmentControllers {
  const revokeMintedSession = (
    res: Response,
    user: StoredTwoFactorAccount,
    userId: string,
  ): Promise<void> => withdrawMintedSession(res, user, userId, deps);

  /** Goes on where the provider's callback stopped; the browser loads the page it would have got. */
  const finishExternal = async (
    req: ChallengeRequest,
    res: Response,
    credential: TwoFactorTokenCredential,
    user: StoredTwoFactorAccount,
  ): Promise<Response> => {
    const finished = await deps.externalSignIn?.finish(req, res, credential);
    if (!finished) {
      return res.status(401).json(SIGN_IN_EXPIRED_BODY);
    }
    const withdraw = async () => {
      deps.externalSignIn?.withdraw(req, res, finished.user);
      await revokeMintedSession(res, user, credential.userId);
    };
    const retirement = await recheckMintedCredential(
      () => deps.getUserById(credential.userId, TOKEN_RETIREMENT_FIELDS),
      withdraw,
    );
    if (!retirement || isTokenRetired(credential, retirement)) {
      logger.warn(
        `[verify2FAWithTempToken] The account changed while a sign-in finished: userId=${credential.userId}`,
      );
      await withdraw();
      return res.status(401).json(SIGN_IN_EXPIRED_BODY);
    }
    /** This request finishes under /api, outside the provider callback that normally marks it. */
    if (!finished.admin) {
      markProviderSignIn(res);
    }
    res.status(200).json({ redirectTo: finished.redirectTo });
    if (!finished.admin) {
      deps.onSignIn?.(finished.user);
    }
    return res;
  };

  const verify2FAWithTempToken = async (
    req: ChallengeRequest,
    res: Response,
  ): Promise<Response> => {
    try {
      const { tempToken, token, backupCode } = req.body;
      if (!tempToken) {
        return res.status(400).json({ message: 'Missing temporary token' });
      }

      const credential = verifyTwoFactorLoginChallengeToken(tempToken, process.env.JWT_SECRET);
      if (!credential) {
        return res.status(401).json(CHALLENGE_EXPIRED_BODY);
      }

      /** Asked before the code, so a sign-in that is over spends no backup code. */
      const external = credential.signIn != null;
      if (external && !(await deps.externalSignIn?.isWaiting(req, credential))) {
        return res.status(401).json(SIGN_IN_EXPIRED_BODY);
      }

      const user = await deps.getUserById(credential.userId, '+totpSecret +backupCodes');
      if (!user || !user.twoFactorEnabled) {
        return res.status(400).json({ message: '2FA is not enabled for this user' });
      }

      if (!external && isCredentialLoginBlockedByTwoFactorPolicy(user)) {
        logger.warn(
          `[verify2FAWithTempToken] Refused a password challenge for a federated record under required 2FA [provider: ${user.provider}]`,
        );
        return res.status(403).json({
          code: TWO_FACTOR_FEDERATED_LOGIN_BLOCKED_CODE,
          message: 'Sign in with your identity provider to continue.',
        });
      }

      if (isTokenRetired(credential, user)) {
        logger.warn(
          `[verify2FAWithTempToken] Challenge predates enrollment or password reset: userId=${credential.userId}`,
        );
        return res.status(401).json(CHALLENGE_EXPIRED_BODY);
      }

      const secret = await deps.getTOTPSecret(user.totpSecret);
      let isVerified = false;
      if (token) {
        isVerified = await acceptTOTP(deps, {
          userId: credential.userId,
          storedSecret: user.totpSecret,
          secret,
          token,
        });
      } else if (backupCode) {
        isVerified = await deps.verifyBackupCode({ user, backupCode });
      }

      if (!isVerified) {
        return res.status(401).json({ message: 'Invalid 2FA code or backup code' });
      }

      if (external) {
        return await finishExternal(req, res, credential, user);
      }

      const userData = sanitizeUser(user, deps.endpoint);
      const authToken = await deps.setAuthTokens(user._id, res, null, req, {
        authMethod: credential.authMethod,
      });
      const retirement = await recheckMintedCredential(
        () => deps.getUserById(credential.userId, TOKEN_RETIREMENT_FIELDS),
        () => revokeMintedSession(res, user, credential.userId),
      );
      if (isTokenRetired(credential, retirement)) {
        logger.warn(
          `[verify2FAWithTempToken] Password was reset while the challenge was being verified: userId=${credential.userId}`,
        );
        await revokeMintedSession(res, user, credential.userId);
        return res.status(401).json(CHALLENGE_EXPIRED_BODY);
      }

      res.status(200).json({ token: authToken, user: userData });
      deps.onSignIn?.(user);
      return res;
    } catch (err) {
      logger.error('[verify2FAWithTempToken]', err);
      return res.status(500).json({ message: 'Something went wrong' });
    }
  };

  const confirm2FASetupWithTempToken = async (
    req: SetupRequest,
    res: Response,
  ): Promise<Response> => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ message: 'Invalid or expired two-factor setup token' });
      }

      const config = await readTwoFactorConfig(deps.getAppConfig);
      const result = await confirmTwoFactorSetup(
        userId,
        req.body?.token,
        deps,
        req.twoFactorSetupCancelledAt,
      );
      if (!result.ok) {
        return res.status(result.status).json({ message: result.message });
      }

      const acknowledgementToken = generateTwoFactorSetupAcknowledgementToken(
        userId,
        result.acknowledgementNonce,
        process.env.JWT_SECRET!,
        config,
        req.twoFactorEnrollmentAuthMethod,
      );
      return res.status(200).json({ backupCodes: result.plainCodes, acknowledgementToken });
    } catch (err) {
      logger.error('[confirm2FASetupWithTempToken]', err);
      return res.status(500).json({ message: 'Something went wrong' });
    }
  };

  const acknowledge2FASetup = async (req: SetupRequest, res: Response): Promise<Response> => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res
          .status(401)
          .json({ message: 'Invalid or expired two-factor acknowledgement token' });
      }

      const config = await readTwoFactorConfig(deps.getAppConfig);
      const result = await acknowledgeTwoFactorSetup(userId, req.twoFactorEnrollmentNonce, deps);
      if (!result.ok) {
        return res.status(result.status).json({ message: result.message });
      }

      const finalizationToken = generateTwoFactorSetupFinalizationToken(
        userId,
        result.finalizationNonce,
        process.env.JWT_SECRET!,
        config,
        req.twoFactorEnrollmentAuthMethod,
      );
      return res.status(200).json({ finalizationToken });
    } catch (err) {
      logger.error('[acknowledge2FASetup]', err);
      return res.status(500).json({ message: 'Something went wrong' });
    }
  };

  const finalize2FASetup = async (req: SetupRequest, res: Response): Promise<Response> => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res
          .status(401)
          .json({ message: 'Invalid or expired two-factor finalization token' });
      }

      const result = await finalizeTwoFactorSetup(userId, req.twoFactorEnrollmentNonce, deps);
      if (!result.ok) {
        return res.status(result.status).json({ message: result.message });
      }

      const userData = sanitizeUser(result.user, deps.endpoint);
      const retired = await retireForEnrollment(
        userId,
        result.user.twoFactorEnrolledAt ? new Date(result.user.twoFactorEnrolledAt) : undefined,
        () => deps.deleteAllUserSessions({ userId: result.user._id.toString() }),
        deps,
      );
      if (!retired) {
        return res.status(500).json(RETIREMENT_INCOMPLETE_BODY);
      }
      const authToken = await deps.setAuthTokens(result.user._id, res, null, req, {
        authMethod: req.twoFactorEnrollmentAuthMethod,
      });
      const retirement = await recheckMintedCredential(
        () => deps.getUserById(userId, TOKEN_RETIREMENT_FIELDS),
        () => revokeMintedSession(res, result.user, userId),
      );
      if (
        isEnrollmentSupersededByRecovery(
          result.user.twoFactorEnrolledAt,
          retirement?.credentialsChangedAt,
        )
      ) {
        await revokeMintedSession(res, result.user, userId);
        return res
          .status(401)
          .json({ message: 'Password was reset during setup, please sign in again' });
      }

      res.status(200).json({ token: authToken, user: userData });
      deps.onSignIn?.(result.user);
      return res;
    } catch (err) {
      logger.error('[finalize2FASetup]', err);
      return res.status(500).json({ message: 'Something went wrong' });
    }
  };

  /** Ends the session this browser presented, which the lookup found only if it belongs to the setup user. */
  const endBrowserSession = async (session: RotatableSession | null): Promise<void> => {
    if (session) {
      await deps.deleteSession({ sessionId: session._id.toString() });
    }
  };

  /**
   * Lets a user holding only a setup token leave required enrollment. The access-token logout needs
   * a bearer they do not have, and a refresh session left alive would hand them straight back to
   * setup on the next visit to the login page. Every outstanding enrollment credential dies with
   * the staged state, since each is redeemed against it.
   */
  const cancel2FASetup = async (req: CancelRequest, res: Response): Promise<Response> => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ message: 'Invalid or expired two-factor setup token' });
      }

      const refreshToken = req.cookies?.refreshToken;
      /**
       * Neither lookup needs the other's result, so they start together. The cookie may carry a
       * token another tab's refresh just replaced, which still names the session to end.
       */
      const [user, session] = await Promise.all([
        deps.getUserById(userId, CANCEL_ENROLLMENT_PROJECTION),
        refreshToken
          ? deps.findSession(
              { userId, refreshToken },
              { lean: false, graceMs: getRefreshGraceMs() },
            )
          : null,
      ]);
      /** Cleared before any fallible write, so a failure cannot leave the credential in the browser. */
      clearSessionCookies(res, user ?? {}, userId, deps);

      const work: Promise<unknown>[] = [endBrowserSession(session)];
      /** An expired token proves who is leaving, not that the staged enrollment is theirs to discard. */
      if (!req.twoFactorSetupExpired && user) {
        const previous = req.twoFactorSetupCancelledAt;
        const expected =
          previous === undefined ? (user.twoFactorSetupCancelledAt ?? null) : previous;
        const issued = req.twoFactorSetupIssuedAtMs ?? (req.twoFactorSetupIssuedAt ?? 0) * 1000;
        const cutoff = new Date(Math.max(Date.now(), issued, expected?.getTime() ?? 0));
        work.push(
          deps.updateTwoFactorEnrollment(
            userId,
            { twoFactorSetupCancelledAt: expected },
            clearEnrollmentNonces({
              twoFactorSetupCancelledAt: cutoff,
              pendingTotpSecret: null,
              pendingBackupCodes: [],
            }),
          ),
        );
      }
      const outcomes = await Promise.allSettled(work);
      const failures = outcomes.filter(
        (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected',
      );
      if (failures.length > 0) {
        failures.forEach(({ reason }) => logger.error('[cancel2FASetup]', reason));
        return res.status(500).json({ message: 'Something went wrong' });
      }

      return res.status(200).json({ message: 'Two-factor setup cancelled' });
    } catch (err) {
      logger.error('[cancel2FASetup]', err);
      return res.status(500).json({ message: 'Something went wrong' });
    }
  };

  return {
    verify2FAWithTempToken,
    confirm2FASetupWithTempToken,
    acknowledge2FASetup,
    finalize2FASetup,
    cancel2FASetup,
  };
}

/** The refresh session the confirming tab holds, rotated rather than replaced. */
export interface RotatableSession {
  _id: { toString(): string };
  expiration: Date;
}

export interface OptInConfirmationDependencies
  extends Pick<
    EnrollmentControllerDependencies,
    | 'getUserById'
    | 'getTOTPSecret'
    | 'matchTOTPStep'
    | 'consumeTOTPStep'
    | 'updateUser'
    | 'findSession'
    | 'clearCloudFrontCookies'
    | 'awaitAuthUserDocEviction'
    | 'endpoint'
  > {
  deleteAllUserSessions: (
    query: { userId: string },
    options?: { excludeCurrentSession: boolean; currentSessionId: string },
  ) => Promise<object>;
  setAuthTokens: (
    userId: UserDocumentId,
    res: Response,
    session: RotatableSession,
    req: Request,
  ) => Promise<string>;
}

type OptInRequest = Request<Record<string, string>, object, SetupBody> & {
  user?: { id: string };
  cookies?: { refreshToken?: string };
};

const OPT_IN_CONFIRMATION_PROJECTION = `+totpSecret +pendingTotpSecret +pendingBackupCodes _id provider tenantId orgId storageRegion ${TOKEN_RETIREMENT_FIELDS}`;

/**
 * Confirms an opt-in enrollment from account settings and rotates the session around it.
 *
 * A session minted before enrollment was only ever accepted because the account had no second
 * factor, so promotion retires it as the required finalize step does: the write stamps
 * `twoFactorEnrolledAt`, every other stored session is revoked, and the refresh session the request
 * came from is rotated so its credentials postdate both. The promotion is conditioned on the secret
 * it verified, so a password reset that cleared the staged secret first leaves nothing to promote,
 * and a reset that lands after the bearer was accepted withdraws the session rotated here.
 */
export function createOptInTwoFactorConfirmation(deps: OptInConfirmationDependencies) {
  const isCallerRetiredByReset = (
    req: Request,
    seenAt: StoredTwoFactorAccount['credentialsChangedAt'],
    currentAt: StoredTwoFactorAccount['credentialsChangedAt'],
  ): boolean => {
    const bearer = getAuthorizingCredential(req);
    if (bearer.issuedAt == null && bearer.issuedAtMs == null) {
      return hasPasswordResetSince(seenAt, currentAt);
    }
    return isTokenRetired(bearer, { credentialsChangedAt: currentAt });
  };

  return async (req: OptInRequest, res: Response): Promise<Response> => {
    /** Set once 2FA is on: a later failure has to say so, and withdraw what it may have minted. */
    let withdrawAfterCommit: (() => Promise<void>) | undefined;
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ message: 'Unauthorized' });
      }

      /**
       * Only the refresh session the request belongs to survives, rotated in place. An access token
       * on its own proves no such session, so it cannot trade enrollment for a long-lived one. Both
       * reads depend on request data alone, so they start together; every check still runs before a write.
       */
      const refreshToken = req.cookies?.refreshToken;
      const [user, session] = await Promise.all([
        deps.getUserById(userId, OPT_IN_CONFIRMATION_PROJECTION),
        refreshToken ? deps.findSession({ userId, refreshToken }, { lean: false }) : null,
      ]);
      const secretSource = user?.pendingTotpSecret ?? user?.totpSecret;
      if (!user || !secretSource) {
        return res.status(400).json({ message: '2FA not initiated' });
      }
      /** The rotated session is a LibreChat one, which a federated sign-in must not be swapped for. */
      if (!isTwoFactorSetupEligible(user)) {
        return res.status(400).json({ message: '2FA setup is not available for this user' });
      }

      if (!session || !(session.expiration > new Date())) {
        return res.status(401).json({ message: 'Sign in again to enable 2FA' });
      }

      const secret = await deps.getTOTPSecret(secretSource);
      const step = await deps.matchTOTPStep(secret, req.body?.token ?? '');
      /** A staged secret starts its own step below; only the live one has a step to move past. */
      if (
        step === null ||
        (!user.pendingTotpSecret && !(await deps.consumeTOTPStep(userId, secretSource, step)))
      ) {
        return res.status(400).json({ message: 'Invalid token.' });
      }

      const enrolledAt = new Date();
      const promoted = await deps.updateUser(
        userId,
        clearEnrollmentNonces({
          totpSecret: secretSource,
          twoFactorEnabled: true,
          twoFactorEnrolledAt: enrolledAt,
          pendingTotpSecret: null,
          pendingBackupCodes: [],
          ...(user.pendingTotpSecret ? { totpLastStep: step } : {}),
          ...(user.pendingBackupCodes?.length ? { backupCodes: user.pendingBackupCodes } : {}),
        }),
        user.pendingTotpSecret
          ? { pendingTotpSecret: user.pendingTotpSecret }
          : { totpSecret: secretSource },
      );
      if (!promoted) {
        return res.status(400).json({ message: '2FA not initiated' });
      }
      const withdraw = () => withdrawMintedSession(res, user, userId, deps);
      withdrawAfterCommit = withdraw;

      const retired = await retireForEnrollment(
        userId,
        enrolledAt,
        () =>
          deps.deleteAllUserSessions(
            { userId },
            { excludeCurrentSession: true, currentSessionId: session._id.toString() },
          ),
        deps,
      );
      if (!retired) {
        /** The caller's session predates the cutoff too, so it is not rotated into a survivor. */
        return res.status(500).json(RETIREMENT_INCOMPLETE_BODY);
      }
      const authToken = await deps.setAuthTokens(user._id, res, session, req);
      const current = await recheckMintedCredential(
        () => deps.getUserById(userId, TOKEN_RETIREMENT_FIELDS),
        withdraw,
      );
      if (isCallerRetiredByReset(req, user.credentialsChangedAt, current?.credentialsChangedAt)) {
        logger.warn(
          `[confirm2FA] Password was reset while 2FA was being confirmed: userId=${userId}`,
        );
        await withdraw();
        return res.status(401).json({ message: 'Unauthorized' });
      }

      return res
        .status(200)
        .json({ token: authToken, user: sanitizeUser(promoted, deps.endpoint) });
    } catch (err) {
      logger.error('[confirm2FA]', err);
      if (!withdrawAfterCommit) {
        return res.status(500).json({ message: 'Something went wrong' });
      }
      await withdrawAfterCommit().catch((cause: unknown) =>
        logger.error('[confirm2FA] Failed to withdraw the session after enrollment', cause),
      );
      return res.status(500).json(RETIREMENT_INCOMPLETE_BODY);
    }
  };
}
