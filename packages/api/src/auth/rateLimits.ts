import { rateLimit } from 'express-rate-limit';
import { ErrorTypes, ViolationTypes } from 'librechat-data-provider';
import type { RateLimitRequestHandler, Store } from 'express-rate-limit';
import type { Request, Response } from 'express';
import { emailChangeSubmissionKey } from './email';

interface Dependencies {
  env: NodeJS.ProcessEnv;
  limiterCache: (namespace: string) => Store | undefined;
  removePorts: (req: Request) => string | undefined;
  logViolation: (
    req: Request,
    res: Response,
    type: ViolationTypes,
    details: {
      type: ViolationTypes;
      max: string | number;
      windowInMinutes: number;
      limiter?: string;
    },
    score?: string,
  ) => Promise<void>;
}

interface Policy {
  namespace: string;
  window: string | number;
  max: string | number;
  message?: (minutes: number) => string;
  type?: ViolationTypes;
  score?: string;
  limiter?: string;
  key?: (req: Request) => string | undefined;
  redirect?: (req: Request, res: Response) => boolean;
}

function createLimiter(
  deps: Pick<Dependencies, 'limiterCache' | 'removePorts'> &
    Partial<Pick<Dependencies, 'logViolation'>>,
  policy: Policy,
) {
  const windowMs = Number(policy.window) * 60 * 1000;
  const windowInMinutes = windowMs / 60000;
  const message =
    policy.message?.(windowInMinutes) ??
    `Too many attempts, please try again after ${windowInMinutes} minute(s)`;
  return rateLimit({
    windowMs,
    max: Number(policy.max),
    keyGenerator: (policy.key ?? deps.removePorts) as (req: Request) => string,
    store: deps.limiterCache(policy.namespace),
    handler: async (req: Request, res: Response) => {
      if (policy.type && deps.logViolation) {
        const details = {
          type: policy.type,
          max: policy.max,
          windowInMinutes,
          ...(policy.limiter && { limiter: policy.limiter }),
        };
        await deps.logViolation(req, res, policy.type, details, policy.score);
      }
      if (policy.redirect?.(req, res)) {
        return;
      }
      res.status(429).json({ message });
    },
  });
}

export function createLoginLimiter(
  deps: Dependencies & {
    isOAuthNavigation: (req: Request) => boolean;
    redirectOAuthFailure: (res: Response, error: ErrorTypes) => void;
  },
): RateLimitRequestHandler {
  const { env } = deps;
  return createLimiter(deps, {
    namespace: 'login_limiter',
    window: env.LOGIN_WINDOW ?? 5,
    max: env.LOGIN_MAX ?? 7,
    type: ViolationTypes.LOGINS,
    score: env.LOGIN_VIOLATION_SCORE,
    message: (minutes) => `Too many login attempts, please try again after ${minutes} minutes.`,
    redirect: (req, res) => {
      if (!deps.isOAuthNavigation(req)) {
        return false;
      }
      deps.redirectOAuthFailure(res, ErrorTypes.AUTH_RATE_LIMITED);
      return true;
    },
  });
}

export function createRegisterLimiter(deps: Dependencies): RateLimitRequestHandler {
  const { env } = deps;
  return createLimiter(deps, {
    namespace: 'register_limiter',
    window: env.REGISTER_WINDOW ?? 60,
    max: env.REGISTER_MAX ?? 5,
    type: ViolationTypes.REGISTRATIONS,
    score: env.REGISTRATION_VIOLATION_SCORE,
    message: (minutes) => `Too many accounts created, please try again after ${minutes} minutes`,
  });
}

export function createResetPasswordLimiter(deps: Dependencies): RateLimitRequestHandler {
  const { env } = deps;
  return createLimiter(deps, {
    namespace: 'reset_password_limiter',
    window: env.RESET_PASSWORD_WINDOW ?? 2,
    max: env.RESET_PASSWORD_MAX ?? 2,
    type: ViolationTypes.RESET_PASSWORD_LIMIT,
    score: env.RESET_PASSWORD_VIOLATION_SCORE,
  });
}

export function createResetPasswordSubmissionLimiter(deps: Dependencies): RateLimitRequestHandler {
  const { env } = deps;
  return createLimiter(deps, {
    namespace: 'reset_password_submission_limiter',
    window: env.RESET_PASSWORD_SUBMISSION_WINDOW ?? env.RESET_PASSWORD_WINDOW ?? 2,
    max: env.RESET_PASSWORD_SUBMISSION_MAX ?? env.RESET_PASSWORD_MAX ?? 2,
    type: ViolationTypes.RESET_PASSWORD_LIMIT,
    score: env.RESET_PASSWORD_SUBMISSION_VIOLATION_SCORE,
    limiter: 'submission',
  });
}

export function createVerifyEmailLimiter(deps: Dependencies): RateLimitRequestHandler {
  const { env } = deps;
  return createLimiter(deps, {
    namespace: 'verify_email_limiter',
    window: env.VERIFY_EMAIL_WINDOW ?? 2,
    max: env.VERIFY_EMAIL_MAX ?? 2,
    type: ViolationTypes.VERIFY_EMAIL_LIMIT,
    score: env.VERIFY_EMAIL_VIOLATION_SCORE,
  });
}

export function createVerifyEmailSubmissionLimiter(deps: Dependencies): RateLimitRequestHandler {
  const { env } = deps;
  return createLimiter(deps, {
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

export function createEmailChangeSubmissionIpLimiter(deps: Dependencies): RateLimitRequestHandler {
  const { env } = deps;
  return createLimiter(deps, {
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
