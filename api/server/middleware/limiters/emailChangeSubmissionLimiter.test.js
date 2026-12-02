const express = require('express');
const request = require('supertest');

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  limiterCache: jest.fn(() => undefined),
}));
jest.mock('~/cache', () => ({ logViolation: jest.fn() }));

const { limiterCache } = require('@librechat/api');
const { logViolation } = require('~/cache');

describe('emailChangeSubmissionLimiter', () => {
  it('isolates accounts and addresses and inherits the verification budget @scenario:submission', async () => {
    const env = process.env;
    process.env = { ...env, VERIFY_EMAIL_MAX: '1', VERIFY_EMAIL_WINDOW: '3' };
    let limiter;
    try {
      limiter = require('./emailChangeSubmissionLimiter');
    } finally {
      process.env = env;
    }
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json(), limiter);
    app.post('/', (_req, res) => res.sendStatus(204));

    const post = (ip, userId) => request(app).post('/').set('X-Forwarded-For', ip).send({ userId });
    const first = '507f1f77bcf86cd799439011';
    const second = '507f1f77bcf86cd799439012';
    await post('192.0.2.1', first).expect(204);
    await post('192.0.2.1', second).expect(204);
    await post('192.0.2.2', first).expect(204);
    await post('192.0.2.1', first).expect(429, {
      message: 'Too many attempts, please try again after 3 minute(s)',
    });
    expect(limiterCache).toHaveBeenCalledWith('email_change_submission_limiter');
    expect(logViolation).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ max: '1', limiter: 'submission', windowInMinutes: 3 }),
      undefined,
    );
  });
});
