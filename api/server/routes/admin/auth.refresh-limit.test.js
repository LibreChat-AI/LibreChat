const path = require('path');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');

/**
 * `POST /api/admin/oauth/refresh` renews the session of an admin panel user. The panel's own server
 * sends it for everybody, on every page load, so all of them reach LibreChat from one address. The
 * router, its middleware, the limiters, the capability check and the database are the real ones.
 * Only the OpenID provider is replaced: it knows the refresh tokens of the people below.
 */
const mockPeople = ['ada', 'ben', 'cleo'];
const mockIssuer = 'https://issuer.example.test';

jest.mock('openid-client', () => ({
  refreshTokenGrant: jest.fn(async (_config, token) => {
    const name = mockPeople.find((person) => token === `token-of-${person}`);
    if (!name) {
      throw Object.assign(new Error('invalid_grant'), { code: 'OAUTH_RESPONSE_BODY_ERROR' });
    }
    return {
      access_token: `access-${name}`,
      id_token: `id-${name}`,
      refresh_token: token,
      expires_in: 3600,
      claims: () => ({ sub: `sub-${name}`, iss: mockIssuer, email: `${name}@corp.example` }),
    };
  }),
}));

jest.mock('~/strategies', () => ({
  getOpenIdConfig: () => ({ serverMetadata: () => ({ issuer: mockIssuer }) }),
}));

const PASSWORD = 'local-secret-123';
const env = {
  BAN_VIOLATIONS: 'true',
  OPENID_REUSE_TOKENS: 'true',
  LOGIN_MAX: undefined,
  LOGIN_WINDOW: undefined,
  DOMAIN_CLIENT: 'http://localhost:3080',
  DOMAIN_SERVER: 'http://localhost:3080',
  CONFIG_PATH: path.join(__dirname, 'missing-librechat.yaml'),
  TENANT_ISOLATION_STRICT: 'false',
};
const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));

function setEnv(values) {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

describe('admin panel session renewals', () => {
  let app;
  let mongo;
  let mongoose;
  /** Each test has a panel at an address of its own. */
  let panel = 0;

  beforeAll(async () => {
    setEnv(env);
    mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    mongoose = require('mongoose');
    const express = require('express');
    const passport = require('passport');
    const bcrypt = require('bcryptjs');
    const schemas = require('@librechat/data-schemas');
    await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
    schemas.createModels(mongoose);
    const models = require('~/models');
    await schemas.runAsSystem(async () => {
      await models.initializeRoles();
      await models.seedSystemGrants();
      await mongoose.models.User.create([
        ...mockPeople.map((name) => ({
          email: `${name}@corp.example`,
          name,
          username: name,
          emailVerified: true,
          provider: 'openid',
          openidId: `sub-${name}`,
          openidIssuer: mockIssuer,
          role: 'ADMIN',
        })),
        {
          email: 'root@local.example',
          name: 'Root',
          username: 'root',
          password: await bcrypt.hash(PASSWORD, 4),
          emailVerified: true,
          provider: 'local',
          role: 'ADMIN',
        },
      ]);
    });
    passport.use('local', require('~/strategies/localStrategy')());
    app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    app.use(passport.initialize());
    app.use('/api/admin', require('./auth'));
  }, 180000);

  beforeEach(() => {
    panel++;
  });

  afterAll(async () => {
    await mongoose?.disconnect();
    await mongo?.stop();
    setEnv(saved);
  }, 180000);

  const post = (route, body) =>
    request(app)
      .post(`/api/admin${route}`)
      .set('X-Forwarded-For', `198.51.100.${panel}`)
      .send(body);
  const renew = (token) => post('/oauth/refresh', { refresh_token: token });
  const signIn = () => post('/login/local', { email: 'root@local.example', password: PASSWORD });

  async function refuse(times) {
    for (let n = 0; n < times; n++) {
      const refused = await renew(`made-up-${n}`);
      expect([refused.status, refused.body.error_code]).toEqual([401, 'REFRESH_FAILED']);
    }
  }

  it('renews for three people on many page loads and leaves all sign-in tries', async () => {
    for (let load = 0; load < 10; load++) {
      for (const name of mockPeople) {
        const renewed = await renew(`token-of-${name}`);
        expect([renewed.status, renewed.body.user?.email]).toEqual([200, `${name}@corp.example`]);
      }
    }
    for (let n = 0; n < 7; n++) {
      expect((await signIn()).status).toBe(200);
    }
    expect((await signIn()).status).toBe(429);
    expect((await renew('token-of-ada')).status).toBe(200);
  });

  it('refuses an address after 7 refused renewals and lets it sign in', async () => {
    const { refreshTokenGrant } = require('openid-client');
    await refuse(7);
    refreshTokenGrant.mockClear();
    expect((await renew('made-up')).status).toBe(429);
    expect((await renew('token-of-ada')).status).toBe(429);
    expect(refreshTokenGrant).not.toHaveBeenCalled();
    expect((await signIn()).status).toBe(200);
  });

  it('counts a provider that does not answer as a refused renewal', async () => {
    const { refreshTokenGrant } = require('openid-client');
    for (let n = 0; n < 7; n++) {
      refreshTokenGrant.mockRejectedValueOnce(new TypeError('fetch failed'));
      expect((await renew('token-of-ada')).status).toBe(401);
    }
    expect((await renew('token-of-ada')).status).toBe(429);
  });

  it('counts code exchanges as sign-ins', async () => {
    for (let n = 0; n < 7; n++) {
      expect((await post('/oauth/exchange', { code: 'a'.repeat(64) })).status).toBe(401);
    }
    expect((await post('/oauth/exchange', { code: 'a'.repeat(64) })).status).toBe(429);
    expect((await signIn()).status).toBe(429);
    expect((await renew('token-of-ada')).status).toBe(200);
  });

  it('refuses a banned address and a banned person', async () => {
    const { ViolationTypes } = require('librechat-data-provider');
    const { refreshTokenGrant } = require('openid-client');
    const bans = require('~/cache').getLogStores(ViolationTypes.BAN);
    const ban = { type: 'ban', expiresAt: Date.now() + 60_000 };

    const { _id } = await mongoose.models.User.findOne({ email: 'ben@corp.example' }).lean();
    await bans.set(_id.toString(), ban);
    const person = await renew('token-of-ben');
    expect([person.status, person.body.token]).toEqual([403, undefined]);
    expect((await renew('token-of-ada')).status).toBe(200);

    await bans.set(`198.51.100.${panel}`, ban);
    refreshTokenGrant.mockClear();
    expect((await renew('token-of-ada')).status).toBe(403);
    expect(refreshTokenGrant).not.toHaveBeenCalled();
  });
});
