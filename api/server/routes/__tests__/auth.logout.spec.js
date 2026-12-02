const path = require('path');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');

const SESSION_COOKIES = [
  'refreshToken',
  'token_provider',
  'openid_access_token',
  'openid_id_token',
  'openid_user_id',
  'session_hint',
  'connect.sid',
];
const savedEnv = { ...process.env };

let app;
let mongo;
let models;
let request;
let mongoose;
let schemas;
let recovery;
let bridges;
let getUserById;
let localUser;
let openidUser;

const bearer = (user) => `Bearer ${jwt.sign({ id: user._id.toString() }, process.env.JWT_SECRET)}`;

/** Names of the cookies a response expires. */
const clearedCookies = (response) =>
  (response.headers['set-cookie'] ?? [])
    .filter((cookie) => /Expires=Thu, 01 Jan 1970/.test(cookie))
    .map((cookie) => cookie.split('=')[0]);

const expectSessionCookiesCleared = (response) => {
  const cleared = clearedCookies(response);
  for (const name of SESSION_COOKIES) {
    expect(cleared).toContain(name);
  }
};

/** The browser applies `Set-Cookie` headers in order, so the last one for a name wins. */
const finalCookie = (response, name) =>
  (response.headers['set-cookie'] ?? []).filter((cookie) => cookie.startsWith(`${name}=`)).pop();

const logout = () =>
  request(app)
    .post('/api/auth/logout')
    .set('Cookie', 'refreshToken=stale-refresh; token_provider=librechat');

describe('POST /api/auth/logout', () => {
  beforeAll(async () => {
    process.env.DOMAIN_CLIENT = 'http://localhost:3080';
    process.env.DOMAIN_SERVER = 'http://localhost:3080';
    process.env.CONFIG_PATH = path.join(__dirname, 'missing-librechat.yaml');
    jest.resetModules();
    const express = require('express');
    const passport = require('passport');
    const cookieParser = require('cookie-parser');
    const session = require('express-session');
    request = require('supertest');
    mongoose = require('mongoose');
    schemas = require('@librechat/data-schemas');
    const api = require('@librechat/api');
    mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    await mongoose.connect(mongo.getUri());
    schemas.createModels(mongoose);
    models = require('~/models');
    getUserById = jest.spyOn(models, 'getUserById');
    recovery = require('~/server/services/OpenIDRefreshRecovery');
    bridges = require('~/server/services/RefreshTokenBridge');
    jest.spyOn(recovery, 'revokeOpenIDRefreshTokenChain').mockResolvedValue([]);
    jest.spyOn(bridges, 'deleteAllRefreshTokenBridges').mockResolvedValue(undefined);
    passport.use('jwt', require('~/strategies/jwtStrategy')());

    [localUser, openidUser] = await schemas.runAsSystem(() =>
      Promise.all([
        mongoose.models.User.create({
          email: 'local@example.com',
          username: 'local',
          provider: 'local',
          emailVerified: true,
          role: 'USER',
        }),
        mongoose.models.User.create({
          email: 'openid@example.com',
          username: 'openid',
          provider: 'openid',
          openidId: 'oid-1',
          emailVerified: true,
          role: 'USER',
        }),
      ]),
    );

    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use(
      session({
        secret: 'test-session-secret',
        resave: false,
        saveUninitialized: false,
        cookie: { maxAge: 60_000 },
      }),
    );
    app.use(passport.initialize());
    app.post('/test/openid-session', (req, res) => {
      req.session.openidTokens = { refreshToken: 'session-refresh' };
      res.sendStatus(204);
    });
    app.use('/api/auth', require('../auth'));
    app.use(api.ErrorController);
  }, 180000);

  afterAll(async () => {
    jest.restoreAllMocks();
    await mongoose.disconnect();
    await mongo?.stop();
    process.env = savedEnv;
  }, 180000);

  beforeEach(() => {
    getUserById.mockClear();
    recovery.revokeOpenIDRefreshTokenChain.mockClear().mockResolvedValue([]);
    bridges.deleteAllRefreshTokenBridges.mockClear().mockResolvedValue(undefined);
  });

  it('clears the session cookies when the request carries no bearer', async () => {
    const response = await logout();

    expect(response.status).toBe(401);
    expectSessionCookiesCleared(response);
  });

  it('clears the session cookies when the bearer is invalid', async () => {
    const response = await logout().set('Authorization', 'Bearer not-a-jwt');

    expect(response.status).toBe(401);
    expectSessionCookiesCleared(response);
  });

  it('clears the session cookies when the user lookup throws', async () => {
    getUserById.mockRejectedValueOnce(new Error('connection refused at db-host:27017'));

    const response = await logout().set('Authorization', bearer(localUser));

    expect(getUserById).toHaveBeenCalled();
    expect(response.status).toBe(500);
    expect(response.text).not.toContain('db-host');
    expectSessionCookiesCleared(response);
  });

  it('rejects a cross-site POST without clearing any cookie', async () => {
    const response = await logout()
      .set('Origin', 'https://attacker.example')
      .set('Sec-Fetch-Site', 'cross-site')
      .set('Authorization', bearer(localUser));

    expect(response.status).toBe(403);
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(getUserById).not.toHaveBeenCalled();
  });

  it('accepts a same-origin browser POST', async () => {
    const response = await logout()
      .set('Origin', 'http://localhost:3080')
      .set('Sec-Fetch-Site', 'same-origin');

    expect(response.status).toBe(401);
    expectSessionCookiesCleared(response);
  });

  it.each([
    ['the refresh-chain revoke', () => recovery.revokeOpenIDRefreshTokenChain],
    ['the bridge delete', () => bridges.deleteAllRefreshTokenBridges],
  ])(
    'clears the cookies and hides the error when %s throws for an OpenID user',
    async (_label, step) => {
      const seeded = await request(app).post('/test/openid-session');
      const sessionCookie = finalCookie(seeded, 'connect.sid').split(';')[0];
      /** A teardown step that touches the session before it fails would make the session
       * middleware write its cookie again, after the early clear. */
      step().mockImplementationOnce(async (args) => {
        if (args?.req?.session) {
          args.req.session.openidTokens.touched = true;
        }
        throw new Error('redis://secret-host:6379 unavailable');
      });

      const response = await request(app)
        .post('/api/auth/logout')
        .set('Cookie', `refreshToken=stale-refresh; token_provider=openid; ${sessionCookie}`)
        .set('Authorization', bearer(openidUser));

      expect(step()).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(500);
      expect(response.body).toEqual({ message: 'Logout failed' });
      expectSessionCookiesCleared(response);
      expect(finalCookie(response, 'connect.sid')).toMatch(/Expires=Thu, 01 Jan 1970/);
    },
  );

  it('ends the local session and clears the cookies', async () => {
    const { refreshToken } = await schemas.runAsSystem(() =>
      models.createSession(localUser._id.toString()),
    );

    const response = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', `refreshToken=${refreshToken}`)
      .set('Authorization', bearer(localUser));

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ message: 'Logout successful' });
    expectSessionCookiesCleared(response);
    const remaining = await schemas.runAsSystem(() =>
      models.findSession({ refreshToken }, { lean: true }),
    );
    expect(remaining).toBeNull();
  });
});
