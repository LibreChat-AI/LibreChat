const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');

const SESSION_COOKIES = [
  'refreshToken',
  'token_provider',
  'openid_access_token',
  'openid_id_token',
  'openid_user_id',
  'session_hint',
];
const password = 'Logout-test-password-123!';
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

const expectSessionCookiesCleared = (response, names = SESSION_COOKIES) => {
  const cleared = clearedCookies(response);
  for (const name of names) {
    expect(cleared).toContain(name);
  }
};

/** The browser keys a cookie by name, domain and path. */
const cookieKey = (cookie) => {
  const [pair, ...attributes] = cookie.split('; ');
  const scope = attributes.filter((attribute) => /^(Domain|Path)=/i.test(attribute)).sort();
  return [pair.split('=')[0], ...scope].join('; ');
};

const isExpired = (cookie) => /Expires=Thu, 01 Jan 1970/.test(cookie);

/** The browser applies `Set-Cookie` headers in order, so the last one for a name wins. */
const finalCookie = (response, name) =>
  (response.headers['set-cookie'] ?? []).filter((cookie) => cookie.startsWith(`${name}=`)).pop();

/** A browser that holds every session cookie sends each one with the logout request. */
const heldCookies = SESSION_COOKIES.map((name) =>
  name === 'refreshToken' ? 'refreshToken=stale-refresh' : `${name}=stale`,
).join('; ');

const logout = () => request(app).post('/api/auth/logout').set('Cookie', heldCookies);

/** Bytes of the status line and headers as they cross the wire, as a proxy buffers them. */
const headerBytes = (response) => {
  const { httpVersion, statusCode, statusMessage, rawHeaders } = response.res;
  let wire = `HTTP/${httpVersion} ${statusCode} ${statusMessage}\r\n`;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    wire += `${rawHeaders[i]}: ${rawHeaders[i + 1]}\r\n`;
  }
  return Buffer.byteLength(`${wire}\r\n`);
};

describe('POST /api/auth/logout', () => {
  beforeAll(async () => {
    process.env.DOMAIN_CLIENT = 'http://localhost:3080';
    process.env.DOMAIN_SERVER = 'http://localhost:3080';
    process.env.CONFIG_PATH = path.join(__dirname, 'missing-librechat.yaml');
    process.env.BAN_VIOLATIONS = 'false';
    process.env.LOGIN_MAX = '1000';
    process.env.AWS_REGION = 'us-east-1';
    process.env.AWS_BUCKET_NAME = 'logout-test-bucket';
    process.env.CLOUDFRONT_KEY_PAIR_ID = 'K2LOGOUTTEST';
    process.env.CLOUDFRONT_PRIVATE_KEY = crypto
      .generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs1', format: 'pem' });
    jest.resetModules();
    const express = require('express');
    const passport = require('passport');
    const cookieParser = require('cookie-parser');
    const session = require('express-session');
    const bcrypt = require('bcryptjs');
    request = require('supertest');
    mongoose = require('mongoose');
    schemas = require('@librechat/data-schemas');
    const api = require('@librechat/api');
    mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
    schemas.createModels(mongoose);
    models = require('~/models');
    getUserById = jest.spyOn(models, 'getUserById');
    recovery = require('~/server/services/OpenIDRefreshRecovery');
    bridges = require('~/server/services/RefreshTokenBridge');
    jest.spyOn(recovery, 'revokeOpenIDRefreshTokenChain').mockResolvedValue([]);
    jest.spyOn(bridges, 'deleteAllRefreshTokenBridges').mockResolvedValue(undefined);
    passport.use('jwt', require('~/strategies/jwtStrategy')());
    passport.use('local', require('~/strategies/localStrategy')());
    const cloudFront = {
      domain: 'https://cdn.example.com',
      imageSigning: 'cookies',
      cookieDomain: '.example.com',
      cookieExpiry: 1800,
    };
    if (!api.initializeCloudFront(cloudFront)) {
      throw new Error('CloudFront signed cookies did not initialize');
    }
    const passwordHash = await bcrypt.hash(password, 4);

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
        mongoose.models.User.create({
          email: 'signin@example.com',
          username: 'signin',
          provider: 'local',
          password: passwordHash,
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
        .set('Cookie', `${heldCookies}; ${sessionCookie}`)
        .set('Authorization', bearer(openidUser));

      expect(step()).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(500);
      expect(response.body).toEqual({ message: 'Logout failed' });
      expectSessionCookiesCleared(response);
      expect(finalCookie(response, 'connect.sid')).toMatch(/Expires=Thu, 01 Jan 1970/);
    },
  );

  it('ends the local session and clears only the cookies the browser sent', async () => {
    const { refreshToken } = await schemas.runAsSystem(() =>
      models.createSession(localUser._id.toString()),
    );

    const response = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', `refreshToken=${refreshToken}; token_provider=librechat`)
      .set('Authorization', bearer(localUser));

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ message: 'Logout successful' });
    expect(clearedCookies(response).filter((name) => SESSION_COOKIES.includes(name))).toEqual([
      'refreshToken',
      'token_provider',
    ]);
    const remaining = await schemas.runAsSystem(() =>
      models.findSession({ refreshToken }, { lean: true }),
    );
    expect(remaining).toBeNull();
  });

  it('keeps an OpenID logout with signed CDN cookies within a 4 KiB proxy buffer', async () => {
    const seeded = await request(app).post('/test/openid-session');
    const sessionCookie = finalCookie(seeded, 'connect.sid').split(';')[0];
    const userId = openidUser._id.toString();
    const scope = Buffer.from(JSON.stringify({ userId }), 'utf8').toString('base64url');
    /** The cookies an OpenID sign-in with token reuse leaves in the browser: the tokens stay
     * in the server session, so there are no `openid_access_token` or `openid_id_token`. */
    const held = ['refreshToken', 'token_provider', 'openid_user_id', 'session_hint'];

    const response = await request(app)
      .post('/api/auth/logout')
      .set(
        'Cookie',
        [
          ...held.map((name) => `${name}=held`),
          sessionCookie,
          `LibreChat-CloudFront-Scope=${scope}`,
        ].join('; '),
      )
      .set('Authorization', bearer(openidUser));

    expect(response.status).toBe(200);
    const sent = response.headers['set-cookie'] ?? [];
    expect(sent.every(isExpired)).toBe(true);
    expectSessionCookiesCleared(response, [...held, 'connect.sid']);
    expect(clearedCookies(response)).not.toContain('openid_access_token');
    expect(clearedCookies(response)).not.toContain('openid_id_token');
    expect(sent.some((cookie) => cookie.includes(`Path=/images/${userId}`))).toBe(true);
    expect(headerBytes(response)).toBeLessThan(4096);
  });

  describe('after a password sign-in with signed CDN cookies', () => {
    const signIn = async () => {
      const response = await request(app)
        .post('/api/auth/login')
        .send({ email: 'signin@example.com', password });
      expect(response.status).toBe(200);
      const issued = (response.headers['set-cookie'] ?? []).filter((cookie) => !isExpired(cookie));
      return { token: response.body.token, issued };
    };

    it.each([
      ['the scope cookie', () => true],
      ['no scope cookie', (cookie) => !cookie.startsWith('LibreChat-CloudFront-Scope=')],
    ])('clears every cookie the sign-in set, once each, with %s', async (_label, sendCookie) => {
      const { token, issued } = await signIn();
      expect(issued.some((cookie) => cookie.startsWith('CloudFront-Policy='))).toBe(true);
      expect(issued.some((cookie) => cookie.startsWith('refreshToken='))).toBe(true);

      const requestCookies = issued
        .filter(sendCookie)
        .map((cookie) => cookie.split(';')[0])
        .join('; ');
      const response = await request(app)
        .post('/api/auth/logout')
        .set('Cookie', requestCookies)
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      const sent = response.headers['set-cookie'] ?? [];
      expect(issued.some((cookie) => cookie.startsWith('connect.sid='))).toBe(false);
      expect(sent.some((cookie) => cookie.startsWith('connect.sid='))).toBe(false);
      const final = new Map(sent.map((cookie) => [cookieKey(cookie), cookie]));
      for (const cookie of issued) {
        expect(final.get(cookieKey(cookie))).toMatch(/Expires=Thu, 01 Jan 1970/);
      }
      /** One line for each cookie keeps the response near the size of a single set of clears. */
      expect(sent).toHaveLength(final.size);
      expect(sent.every(isExpired)).toBe(true);
    });
  });
});
