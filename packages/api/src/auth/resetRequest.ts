import { logger } from '@librechat/data-schemas';
import { ErrorTypes } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { UserDocumentId } from './verification';
import type { ServerRequest } from '~/types/http';
import type { MailWork } from './mail';
import { getSafeErrorMetadata } from '../utils/errors';
import { isLocalAccount } from './password';

export const PASSWORD_RESET_REQUEST_MESSAGE: string =
  'If an account with that email exists, a password reset link has been sent to it.';

export function createPasswordResetRequestController(
  requestReset: (req: ServerRequest) => Promise<{ message: string } | Error>,
): (req: ServerRequest, res: Response) => Promise<Response> {
  return async (req: ServerRequest, res: Response) => {
    try {
      const result = await requestReset(req);
      return res.status(result instanceof Error ? 400 : 200).json(result);
    } catch (error) {
      logger.error('[resetPasswordRequestController]', getSafeErrorMetadata(error));
      return res.status(400).json({ message: 'Something went wrong' });
    }
  };
}

interface PasswordResetRecipient {
  _id: UserDocumentId;
  email: string;
  name?: string;
  username?: string;
  provider?: string | null;
}

interface ResetTokenQuery {
  userId: UserDocumentId;
  type: 'password_reset' | null;
  token?: string;
  email?: null;
  identifier?: null;
}

export interface PasswordResetRequestDeps {
  accountIsBanned: (id: UserDocumentId) => Promise<boolean>;
  deleteTokens: (query: ResetTokenQuery) => Promise<{ deletedCount?: number }>;
  createToken: (data: {
    userId: UserDocumentId;
    email: string;
    type: 'password_reset';
    token: string;
    createdAt: number;
    expiresIn: number;
  }) => Promise<object>;
  createTokenHash: () => Promise<[string, string]>;
  sendEmail: (data: {
    email: string;
    subject: string;
    payload: { appName: string; name: string; link: string; year: number };
    template: string;
  }) => Promise<object | void>;
}

export interface PasswordResetRequestInput {
  user: PasswordResetRecipient | null;
  emailEnabled: boolean;
  clientUrl: string;
  appName: string;
}

/** The public response never carries recovery credentials, even if delivery fails. */
export async function issuePasswordReset(
  deps: PasswordResetRequestDeps,
  { user, emailEnabled, clientUrl, appName }: PasswordResetRequestInput,
): Promise<{ message: string }> {
  if (!emailEnabled || !user || !isLocalAccount(user)) {
    return { message: PASSWORD_RESET_REQUEST_MESSAGE };
  }

  if (await deps.accountIsBanned(user._id)) {
    return { message: PASSWORD_RESET_REQUEST_MESSAGE };
  }

  await Promise.all([
    deps.deleteTokens({ userId: user._id, type: 'password_reset' }),
    deps.deleteTokens({ userId: user._id, email: null, identifier: null, type: null }),
  ]);

  const [resetToken, hash] = await deps.createTokenHash();
  await deps.createToken({
    userId: user._id,
    email: user.email.toLowerCase(),
    type: 'password_reset',
    token: hash,
    createdAt: Date.now(),
    expiresIn: 900,
  });

  try {
    await deps.sendEmail({
      email: user.email,
      subject: 'Password Reset Request',
      payload: {
        appName,
        name: user.name || user.username || user.email,
        link: `${clientUrl}/reset-password?token=${resetToken}&userId=${user._id}`,
        year: new Date().getFullYear(),
      },
      template: 'requestPasswordReset.handlebars',
    });
  } catch (error) {
    logger.error('[requestPasswordReset] Email delivery failed', getSafeErrorMetadata(error));
    try {
      // Do not revoke a concurrent request's token when this delivery fails.
      await deps.deleteTokens({ userId: user._id, type: 'password_reset', token: hash });
    } catch (cleanupError) {
      logger.error(
        '[requestPasswordReset] Undelivered token cleanup failed',
        getSafeErrorMetadata(cleanupError),
      );
    }
    return { message: PASSWORD_RESET_REQUEST_MESSAGE };
  }

  logger.info(`[requestPasswordReset] Link emailed. [User ID: ${user._id}]`);
  return { message: PASSWORD_RESET_REQUEST_MESSAGE };
}

interface PasswordResetDeps extends PasswordResetRequestDeps {
  mails: Pick<MailWork, 'answer'>;
  getPreAuthConfig: () => Promise<AppConfig>;
  getAccountConfig: (user: PasswordResetRecipient) => Promise<AppConfig>;
  isAllowedDomain: (email: string, domains?: string[] | null) => boolean;
  find: (email: string) => Promise<PasswordResetRecipient | null>;
  emailEnabled: () => boolean;
  clientUrl: string;
  appName: () => string;
}

/**
 * Two-phase domain check: the pre-auth config (`librechat.yaml` plus the `__base__` override,
 * cached) blocks globally denied domains before the user lookup, then the account's config (its
 * role's overrides, in its tenant if any) is checked after it.
 *
 * The first check returns an Error (HTTP 400): it says that the domain is blocked for everyone.
 * After it, every address gets the same answer. No link is issued when the account's config
 * cannot be read, so a broader policy never decides the reset.
 */
export function createPasswordReset(
  deps: PasswordResetDeps,
): (req: { body: { email: string } }) => Promise<{ message: string } | Error> {
  const reset = async (email: string, base: AppConfig): Promise<void> => {
    const user = await deps.find(email);
    let config = base;
    if (user) {
      try {
        config = await deps.getAccountConfig(user);
      } catch (error) {
        logger.error(
          "[requestPasswordReset] Failed to resolve the account's config; no link issued:",
          getSafeErrorMetadata(error),
        );
        return;
      }
    }
    if (!deps.isAllowedDomain(email, config?.registration?.allowedDomains)) {
      logger.warn("[requestPasswordReset] The account's config blocked the domain");
      return;
    }
    await issuePasswordReset(deps, {
      user,
      emailEnabled: deps.emailEnabled(),
      clientUrl: deps.clientUrl,
      appName: deps.appName(),
    });
  };

  return async ({ body: { email } }) => {
    const base = await deps.getPreAuthConfig();
    if (!deps.isAllowedDomain(email, base?.registration?.allowedDomains)) {
      logger.warn('[requestPasswordReset] Blocked - email domain not allowed');
      return Object.assign(new Error('Email domain not allowed'), { code: ErrorTypes.AUTH_FAILED });
    }
    return deps.mails.answer(
      { message: PASSWORD_RESET_REQUEST_MESSAGE },
      () => reset(email, base),
      '[requestPasswordReset] Request failed',
    );
  };
}
