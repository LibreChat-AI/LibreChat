const express = require('express');
const request = require('supertest');
const { ViolationTypes } = require('librechat-data-provider');

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  limiterCache: jest.fn(() => undefined),
}));
jest.mock('~/cache', () => ({ logViolation: jest.fn() }));

const { limiterCache } = require('@librechat/api');
const { logViolation } = require('~/cache');

const attempts = 'Too many attempts, please try again after 2 minute(s)';
const verify = ViolationTypes.VERIFY_EMAIL_LIMIT;
const reset = ViolationTypes.RESET_PASSWORD_LIMIT;

describe('auth middleware defaults @scenario:defaults', () => {
  it.each([
    [
      'registerLimiter',
      'register_limiter',
      5,
      60,
      ViolationTypes.REGISTRATIONS,
      'Too many accounts created, please try again after 60 minutes',
    ],
    [
      'passkeyLimiter',
      'passkey_limiter',
      20,
      5,
      ViolationTypes.LOGINS,
      'Too many passkey attempts, please try again after 5 minutes.',
    ],
    ['resetPasswordLimiter', 'reset_password_limiter', 2, 2, reset, attempts],
    [
      'resetPasswordSubmissionLimiter',
      'reset_password_submission_limiter',
      2,
      2,
      reset,
      attempts,
      'submission',
    ],
    ['verifyEmailLimiter', 'verify_email_limiter', 2, 2, verify, attempts],
    [
      'verifyEmailSubmissionLimiter',
      'verify_email_submission_limiter',
      2,
      2,
      verify,
      attempts,
      'submission',
    ],
    ['emailChangeLimiter', 'email_change_limiter', 3, 2, verify, attempts],
    [
      'emailChangeSubmissionIpLimiter',
      'email_change_submission_ip_limiter',
      20,
      2,
      verify,
      attempts,
      'submission_ip',
    ],
  ])(
    '%s enforces its budget and logs the matching violation',
    async (name, namespace, max, windowInMinutes, type, message, limiter = undefined) => {
      const app = express();
      app.use(require('./' + name));
      app.get('/', (_req, res) => res.sendStatus(204));
      for (let attempt = 0; attempt < max; attempt++) {
        await request(app).get('/').expect(204);
      }
      await request(app).get('/').expect(429, { message });
      expect(limiterCache).toHaveBeenCalledWith(namespace);
      const details = { type, max, windowInMinutes };
      if (limiter) {
        details.limiter = limiter;
      }
      expect(logViolation).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        type,
        details,
        undefined,
      );
    },
  );
});
