const express = require('express');
const request = require('supertest');
const passport = require('passport');
const { promisify } = require('node:util');
const cookieParser = require('cookie-parser');
const { ErrorController } = require('@librechat/api');
const { findUser } = require('~/models');
const { createSocialUser, handleExistingUser } = require('./process');
const facebookStrategy = require('./facebookStrategy');
const googleStrategy = require('./googleStrategy');
const githubStrategy = require('./githubStrategy');
const discordStrategy = require('./discordStrategy');
const appleStrategy = require('./appleStrategy');

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('~/models', () => ({
  findUser: jest.fn(),
  updateUser: jest.fn(),
  findBalanceByUser: jest.fn(),
  upsertBalanceFields: jest.fn(),
}));
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn().mockResolvedValue({}),
}));
jest.mock('./process', () => ({
  createSocialUser: jest.fn(async (user) => ({ _id: 'new-user', ...user })),
  handleExistingUser: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('~/server/middleware', () => ({
  logHeaders: (_req, _res, next) => next(),
  loginLimiter: (_req, _res, next) => next(),
  markOAuthNavigation: (_req, _res, next) => next(),
  checkDomainAllowed: (_req, _res, next) => next(),
}));
jest.mock('~/server/controllers/auth/oauth', () => ({
  createOAuthHandler: () => (req, res) => res.status(200).json({ userId: req.user._id }),
}));
jest.mock('~/strategies/samlStrategy', () => ({
  samlRelay: {
    start: (_req, _res, next) => next(),
    verify: () => (_req, _res, next) => next(),
  },
}));

const ORIGINAL_ENV = process.env;

async function runStrategyVerify(strategy, rawProfileJson) {
  strategy._oauth2.get = (_url, _token, done) => done(null, JSON.stringify(rawProfileJson));
  const profile = await promisify(strategy.userProfile).call(strategy, 'access-token');
  return new Promise((resolve, reject) => {
    strategy._verify('access-token', null, {}, profile, (err, user) =>
      err ? reject(err) : resolve(user),
    );
  });
}

describe('social OAuth strategies', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...ORIGINAL_ENV,
      DOMAIN_CLIENT: 'https://chat.example.com',
      DOMAIN_SERVER: 'https://chat.example.com/',
      ALLOW_SOCIAL_REGISTRATION: 'true',
      FACEBOOK_CLIENT_ID: 'fb-id',
      FACEBOOK_CLIENT_SECRET: 'fb-secret',
      GOOGLE_CLIENT_ID: 'g-id',
      GOOGLE_CLIENT_SECRET: 'g-secret',
      GITHUB_CLIENT_ID: 'gh-id',
      GITHUB_CLIENT_SECRET: 'gh-secret',
      DISCORD_CLIENT_ID: 'd-id',
      DISCORD_CLIENT_SECRET: 'd-secret',
      APPLE_CLIENT_ID: 'a-id',
      APPLE_TEAM_ID: 'a-team',
      APPLE_KEY_ID: 'a-key',
      APPLE_PRIVATE_KEY_PATH: '/fake/apple.p8',
    };
    delete process.env.FACEBOOK_CALLBACK_URL;
    delete process.env.GOOGLE_CALLBACK_URL;
    delete process.env.GITHUB_CALLBACK_URL;
    delete process.env.DISCORD_CALLBACK_URL;
    delete process.env.APPLE_CALLBACK_URL;
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it('requests Facebook email scope, refuses new sign-up when omitted, and admits existing bound accounts', async () => {
    const fb = facebookStrategy({ secret: 'test-secret', secureCookie: true });
    passport.use(fb);
    try {
      const app = express();
      app.use(cookieParser());
      app.use(passport.initialize());
      app.use('/oauth', require('~/server/routes/oauth'));
      app.use(ErrorController);

      const authRes = await request(app).get('/oauth/facebook').expect(302);
      const authUrl = new URL(authRes.headers.location);
      expect(authUrl.searchParams.get('scope')?.split(',')).toEqual(
        expect.arrayContaining(['public_profile', 'email']),
      );
      expect(authUrl.searchParams.get('redirect_uri')).toBe(
        'https://chat.example.com/oauth/facebook/callback',
      );
    } finally {
      passport.unuse('facebook');
    }

    // New user refuses email permission -> normal AUTH_FAILED refusal
    findUser.mockResolvedValue(null);
    await expect(
      runStrategyVerify(fb, { id: 'fb-new', name: 'Ada Lovelace' }),
    ).rejects.toMatchObject({ code: 'auth_failed' });
    expect(createSocialUser).not.toHaveBeenCalled();

    // Existing bound user refuses email permission -> still admitted
    const bound = {
      _id: 'fb-user-1',
      provider: 'facebook',
      facebookId: 'fb-bound',
      email: 'stored@example.com',
    };
    findUser.mockResolvedValue(bound);
    await expect(runStrategyVerify(fb, { id: 'fb-bound', name: 'Ada' })).resolves.toBe(bound);
    expect(handleExistingUser).toHaveBeenCalledWith(
      bound,
      undefined,
      expect.any(Object),
      undefined,
    );

    // New user grants email permission -> created with emailVerified: false
    findUser.mockResolvedValue(null);
    await expect(
      runStrategyVerify(fb, {
        id: 'fb-with-email',
        email: 'ada@example.com',
        first_name: 'Ada',
      }),
    ).resolves.toMatchObject({
      email: 'ada@example.com',
      emailVerified: false,
      name: 'Ada',
    });
  });

  it('joins only present name parts and falls back to displayName for Facebook and Google', async () => {
    findUser.mockResolvedValue(null);

    const fb = facebookStrategy({ secret: 'test-secret' });
    let requestedGraphUrl = '';
    fb._oauth2.get = (url, _token, done) => {
      requestedGraphUrl = url;
      done(null, JSON.stringify({ id: 'fb-1', email: 'ada@example.com', name: 'Ada Lovelace' }));
    };
    const fbProfile = await promisify(fb.userProfile).call(fb, 'access-token');
    expect(new URL(requestedGraphUrl).searchParams.get('fields')?.split(',')).toEqual(
      expect.arrayContaining(['id', 'email', 'first_name', 'last_name', 'name']),
    );
    await expect(
      new Promise((resolve, reject) =>
        fb._verify('access-token', null, {}, fbProfile, (err, user) =>
          err ? reject(err) : resolve(user),
        ),
      ),
    ).resolves.toMatchObject({ name: 'Ada Lovelace' });
    await expect(
      runStrategyVerify(fb, { id: 'fb-2', email: 'ada@example.com', last_name: 'Lovelace' }),
    ).resolves.toMatchObject({ name: 'Lovelace' });

    const google = googleStrategy({ secret: 'test-secret' });
    await expect(
      runStrategyVerify(google, {
        sub: 'g-1',
        email: 'alex@example.com',
        email_verified: true,
        name: 'Alex Morgan',
      }),
    ).resolves.toMatchObject({ name: 'Alex Morgan', username: 'Alex Morgan' });
    await expect(
      runStrategyVerify(google, {
        sub: 'g-2',
        email: 'lee@example.com',
        email_verified: true,
        family_name: 'Lee',
      }),
    ).resolves.toMatchObject({ name: 'Lee' });
  });

  it('uses documented /oauth/<provider>/callback defaults when callback env vars are unset or blank', () => {
    const cases = [
      ['google', googleStrategy, googleStrategy.googleAdminLogin, 'GOOGLE_CALLBACK_URL'],
      ['github', githubStrategy, githubStrategy.githubAdminLogin, 'GITHUB_CALLBACK_URL'],
      ['discord', discordStrategy, discordStrategy.discordAdminLogin, 'DISCORD_CALLBACK_URL'],
      ['facebook', facebookStrategy, facebookStrategy.facebookAdminLogin, 'FACEBOOK_CALLBACK_URL'],
      ['apple', appleStrategy, appleStrategy.appleAdminLogin, 'APPLE_CALLBACK_URL'],
    ];

    for (const [provider, factory, adminFactory, envKey] of cases) {
      delete process.env[envKey];
      expect(factory({ secret: 'test-secret' })._callbackURL).toBe(
        `https://chat.example.com/oauth/${provider}/callback`,
      );
      expect(adminFactory()._callbackURL).toBe(
        `https://chat.example.com/api/admin/oauth/${provider}/callback`,
      );

      process.env[envKey] = '   ';
      expect(factory({ secret: 'test-secret' })._callbackURL).toBe(
        `https://chat.example.com/oauth/${provider}/callback`,
      );

      process.env[envKey] = `https://sso.example.com/custom/${provider}`;
      expect(factory({ secret: 'test-secret' })._callbackURL).toBe(
        `https://sso.example.com/custom/${provider}`,
      );
    }
  });
});
