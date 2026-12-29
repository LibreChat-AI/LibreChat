import { ErrorTypes, ViolationTypes } from 'librechat-data-provider';
import type { RateLimitRequestHandler } from 'express-rate-limit';
import type { Request, Response, RequestHandler } from 'express';
import type { LimiterDependencies as Dependencies } from '../middleware/limiter';
import type { RangePolicy } from '../middleware/range';
import { createLimiter, createAddressLimiter } from '../middleware/limiter';
import { createRangeLimiter } from '../middleware/range';
import { emailChangeSubmissionKey } from './email';

const loginBudget = (env: NodeJS.ProcessEnv): RangePolicy => ({
  namespace: 'login_limiter',
  window: env.LOGIN_WINDOW ?? 5,
  max: env.LOGIN_MAX ?? 7,
  message: (minutes) => `Too many login attempts, please try again after ${minutes} minutes.`,
});

/**
 * Failed password sign-ins per IPv6 range. Mounted after `loginLimiter` on the routes that check a
 * password (local and LDAP) only: that limiter also serves OAuth navigations, which guess nothing.
 */
export function createLoginRangeLimiter(deps: Omit<Dependencies, 'logViolation'>): RequestHandler {
  return createRangeLimiter(deps, { ...loginBudget(deps.env), onlyFailed: true });
}

export function createLoginLimiter(
  deps: Dependencies & {
    isOAuthNavigation: (req: Request) => boolean;
    redirectOAuthFailure: (res: Response, error: ErrorTypes) => void;
  },
): RateLimitRequestHandler {
  const { env } = deps;
  return createLimiter(deps, {
    ...loginBudget(env),
    type: ViolationTypes.LOGINS,
    score: env.LOGIN_VIOLATION_SCORE,
    redirect: (req, res) => {
      if (!deps.isOAuthNavigation(req)) {
        return false;
      }
      deps.redirectOAuthFailure(res, ErrorTypes.AUTH_RATE_LIMITED);
      return true;
    },
  });
}

/**
 * Renewals of admin panel sessions. The panel's server sends them for everybody who uses it, on
 * every page load, so only refused ones count, apart from the sign-ins. A provider that fails to
 * answer counts too: the route answers 401 then, as for a refused token.
 */
export function createAdminRefreshLimiter(
  deps: Omit<Dependencies, 'logViolation'>,
): RateLimitRequestHandler {
  const { env } = deps;
  return createLimiter(deps, {
    namespace: 'admin_refresh_limiter',
    window: env.LOGIN_WINDOW ?? 5,
    max: env.LOGIN_MAX ?? 7,
    onlyRefused: true,
    message: (minutes) =>
      `Too many failed session renewals, please try again after ${minutes} minutes.`,
  });
}

export function createRegisterLimiter(deps: Dependencies): RequestHandler {
  const { env } = deps;
  return createAddressLimiter(deps, {
    namespace: 'register_limiter',
    window: env.REGISTER_WINDOW ?? 60,
    max: env.REGISTER_MAX ?? 5,
    type: ViolationTypes.REGISTRATIONS,
    score: env.REGISTRATION_VIOLATION_SCORE,
    message: (minutes) => `Too many accounts created, please try again after ${minutes} minutes`,
  });
}

export function createResetPasswordLimiter(deps: Dependencies): RequestHandler {
  const { env } = deps;
  return createAddressLimiter(deps, {
    namespace: 'reset_password_limiter',
    window: env.RESET_PASSWORD_WINDOW ?? 2,
    max: env.RESET_PASSWORD_MAX ?? 2,
    type: ViolationTypes.RESET_PASSWORD_LIMIT,
    score: env.RESET_PASSWORD_VIOLATION_SCORE,
  });
}

export function createResetPasswordSubmissionLimiter(deps: Dependencies): RequestHandler {
  const { env } = deps;
  return createAddressLimiter(deps, {
    namespace: 'reset_password_submission_limiter',
    window: env.RESET_PASSWORD_SUBMISSION_WINDOW ?? env.RESET_PASSWORD_WINDOW ?? 2,
    max: env.RESET_PASSWORD_SUBMISSION_MAX ?? env.RESET_PASSWORD_MAX ?? 2,
    type: ViolationTypes.RESET_PASSWORD_LIMIT,
    score: env.RESET_PASSWORD_SUBMISSION_VIOLATION_SCORE,
    limiter: 'submission',
  });
}

export function createVerifyEmailLimiter(deps: Dependencies): RequestHandler {
  const { env } = deps;
  return createAddressLimiter(deps, {
    namespace: 'verify_email_limiter',
    window: env.VERIFY_EMAIL_WINDOW ?? 2,
    max: env.VERIFY_EMAIL_MAX ?? 2,
    type: ViolationTypes.VERIFY_EMAIL_LIMIT,
    score: env.VERIFY_EMAIL_VIOLATION_SCORE,
  });
}

export function createVerifyEmailSubmissionLimiter(deps: Dependencies): RequestHandler {
  const { env } = deps;
  return createAddressLimiter(deps, {
    namespace: 'verify_email_submission_limiter',
    window: env.VERIFY_EMAIL_SUBMISSION_WINDOW ?? env.VERIFY_EMAIL_WINDOW ?? 2,
    max: env.VERIFY_EMAIL_SUBMISSION_MAX ?? env.VERIFY_EMAIL_MAX ?? 2,
    type: ViolationTypes.VERIFY_EMAIL_LIMIT,
    score: env.VERIFY_EMAIL_SUBMISSION_VIOLATION_SCORE,
    limiter: 'submission',
  });
}

export function createEmailChangeLimiter(deps: Dependencies): RateLimitRequestHandler {
  const { env } = deps;
  return createLimiter(deps, {
    namespace: 'email_change_limiter',
    window: env.EMAIL_CHANGE_USER_WINDOW ?? 2,
    max: env.EMAIL_CHANGE_USER_MAX ?? 3,
    type: ViolationTypes.VERIFY_EMAIL_LIMIT,
    score: env.EMAIL_CHANGE_VIOLATION_SCORE,
    key: (req) => (req as Request & { user?: { id?: string } }).user?.id ?? deps.removePorts(req),
  });
}

export function createEmailChangeSubmissionLimiter(deps: Dependencies): RateLimitRequestHandler {
  const { env } = deps;
  return createLimiter(deps, {
    namespace: 'email_change_submission_limiter',
    window: env.EMAIL_CHANGE_CONFIRM_USER_WINDOW ?? env.VERIFY_EMAIL_WINDOW ?? 2,
    max: env.EMAIL_CHANGE_CONFIRM_USER_MAX ?? env.VERIFY_EMAIL_MAX ?? 2,
    type: ViolationTypes.VERIFY_EMAIL_LIMIT,
    score: env.VERIFY_EMAIL_SUBMISSION_VIOLATION_SCORE,
    limiter: 'submission',
    key: (req) => emailChangeSubmissionKey(deps.removePorts(req) ?? 'unknown', req.body?.userId),
  });
}

export function createEmailChangeSubmissionIpLimiter(deps: Dependencies): RequestHandler {
  const { env } = deps;
  return createAddressLimiter(deps, {
    namespace: 'email_change_submission_ip_limiter',
    window: env.EMAIL_CHANGE_CONFIRM_IP_WINDOW ?? 2,
    max: env.EMAIL_CHANGE_CONFIRM_IP_MAX ?? 20,
    type: ViolationTypes.VERIFY_EMAIL_LIMIT,
    score: env.EMAIL_CHANGE_SUBMISSION_IP_VIOLATION_SCORE,
    limiter: 'submission_ip',
  });
}

export function createPasskeyLimiter(deps: Dependencies): RateLimitRequestHandler {
  const { env } = deps;
  return createLimiter(deps, {
    namespace: 'passkey_limiter',
    window: env.PASSKEY_WINDOW ?? 5,
    max: env.PASSKEY_MAX ?? 20,
    type: ViolationTypes.LOGINS,
    score: env.LOGIN_VIOLATION_SCORE,
    message: (minutes) => `Too many passkey attempts, please try again after ${minutes} minutes.`,
  });
}

export function createPasskeyStepUpLimiter(
  deps: Omit<Dependencies, 'logViolation'>,
): RateLimitRequestHandler {
  const { env } = deps;
  return createLimiter(deps, {
    namespace: 'passkey_stepup_limiter',
    window: env.PASSKEY_STEPUP_WINDOW ?? 15,
    max: env.PASSKEY_STEPUP_MAX ?? 20,
    message: (minutes) =>
      `Too many passkey confirmation attempts, please try again after ${minutes} minutes.`,
    key: (req) => (req as Request & { user?: { id?: string } }).user?.id,
  });
}
