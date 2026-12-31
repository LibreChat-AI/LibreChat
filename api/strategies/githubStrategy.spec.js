const express = require('express');
const request = require('supertest');
const passport = require('passport');
const { promisify } = require('node:util');
const { ErrorController } = require('@librechat/api');
const githubStrategy = require('./githubStrategy');

jest.mock('~/models', () => ({ findUser: async () => null }));
jest.mock('~/server/services/Config', () => ({ getAppConfig: async () => ({}) }));
jest.mock('./process', () => ({ createSocialUser: async (user) => user }));

afterEach(() => {
  passport.unuse('github');
  jest.restoreAllMocks();
});

it('uses the GitHub primary email and its verification even when listed second', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    GITHUB_CLIENT_ID: 'test',
    GITHUB_CLIENT_SECRET: 'test',
    GITHUB_ENTERPRISE_BASE_URL: '',
    ALLOW_SOCIAL_REGISTRATION: 'true',
  });

  async function register(verified) {
    const strategy = githubStrategy({ secret: 'test' });
    const responses = {
      'https://api.github.com/user': { id: 42, login: 'alex', avatar_url: 'https://example.com/a' },
      'https://api.github.com/user/emails': [
        { email: 'other@example.com', primary: false, verified: !verified },
        { email: 'alex@example.com', primary: true, verified },
      ],
    };
    strategy._oauth2.get = (url, token, done) => done(null, JSON.stringify(responses[url]));
    const profile = await promisify(strategy.userProfile).call(strategy, 'token');
    return new Promise((resolve, reject) => {
      strategy._verify('token', null, {}, profile, (error, user) =>
        error ? reject(error) : resolve(user),
      );
    });
  }

  await expect(register(true)).resolves.toMatchObject({
    email: 'alex@example.com',
    emailVerified: true,
  });
  await expect(register(false)).rejects.toMatchObject({ code: 'auth_failed' });
});

it.each([
  ['HTML error page', '<html>502 Bad Gateway</html>'],
  ['non-list JSON string', '"not-a-list"'],
  ['non-list JSON object', '{"length":1}'],
  ['list with null entries', '[null]'],
])(
  'ends in a normal failed sign-in when GitHub returns %s for emails',
  async (_label, emailBody) => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      DOMAIN_CLIENT: 'https://chat.example.com',
      DOMAIN_SERVER: 'https://chat.example.com',
      GITHUB_CLIENT_ID: 'test',
      GITHUB_CLIENT_SECRET: 'test',
      GITHUB_ENTERPRISE_BASE_URL: '',
      ALLOW_SOCIAL_REGISTRATION: 'true',
    });

    const strategy = githubStrategy({ secret: 'test' });
    strategy._stateStore = { verify: (_req, _state, done) => done(null, true) };
    strategy._oauth2.getOAuthAccessToken = (_code, _params, done) => done(null, 'token', null, {});
    strategy._oauth2.get = (url, _token, done) => {
      const payload = url.endsWith('/user') ? JSON.stringify({ id: 42, login: 'alex' }) : emailBody;
      setImmediate(() => done(null, payload));
    };

    passport.use(strategy);
    const app = express();
    app.use(passport.initialize());
    app.get(
      '/oauth/github/callback',
      passport.authenticate('github', { session: false, failureRedirect: '/oauth/error' }),
      (_req, res) => res.sendStatus(200),
    );
    app.use(ErrorController);

    const res = await request(app).get('/oauth/github/callback?code=c&state=s').expect(302);
    expect(res.headers.location).toBe(
      'https://chat.example.com/login?redirect=false&error=auth_failed',
    );
  },
);

it('refuses a GitHub profile missing an id instead of storing "undefined"', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    GITHUB_CLIENT_ID: 'test',
    GITHUB_CLIENT_SECRET: 'test',
    GITHUB_ENTERPRISE_BASE_URL: '',
    ALLOW_SOCIAL_REGISTRATION: 'true',
  });

  const strategy = githubStrategy({ secret: 'test' });
  strategy._oauth2.get = (url, _token, done) => {
    const payload = url.endsWith('/user')
      ? { login: 'alex' }
      : [{ email: 'alex@example.com', primary: true, verified: true }];
    setImmediate(() => done(null, JSON.stringify(payload)));
  };

  const profile = await promisify(strategy.userProfile).call(strategy, 'token');
  expect(profile.id).toBeUndefined();
  await expect(
    new Promise((resolve, reject) => {
      strategy._verify('token', null, {}, profile, (error, user) =>
        error ? reject(error) : resolve(user),
      );
    }),
  ).rejects.toMatchObject({ code: 'auth_failed' });
});
