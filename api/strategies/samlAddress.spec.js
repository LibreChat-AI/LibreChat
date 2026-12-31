const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');
const { Strategy: SamlStrategy } = require('@node-saml/passport-saml');

jest.mock('@node-saml/passport-saml');
jest.mock('~/cache/getLogStores', () => jest.fn());
jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/services/Files/strategies', () => ({ getStrategyFunctions: jest.fn() }));
jest.mock('~/server/services/Files/images/avatar', () => ({ resizeAvatar: jest.fn() }));
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createSamlRequestStore: () => ({ cacheProvider: {}, accept: async () => true }),
}));

createModels(mongoose);
const { getAppConfig } = require('~/server/services/Config');
const { setupSaml } = require('./samlStrategy');

const DOMAIN = { user: false, details: { message: 'Email domain not allowed' } };
const quoted = '"Alex Smith"@example.com';
const saved = { email: 'alex@example.com', username: 'alex', name: 'Alex', samlId: 'subject' };
const env = { ...process.env };
const verify = {};

/** Registration lists of the deployment and of the account's role. */
function lists(base, role = base) {
  getAppConfig.mockImplementation(async (options) => ({
    registration: { allowedDomains: options?.role ? role : base },
  }));
}

function signIn(profile, strategy = 'saml') {
  return new Promise((resolve, reject) => {
    verify[strategy]({ nameID: 'subject', ...profile }, (error, user, details) =>
      error ? reject(error) : resolve({ user, details }),
    );
  });
}

describe('SAML sign-in with an unusable email claim', () => {
  let mongo;
  let User;
  const stored = (query = { samlId: 'subject' }) => User.findOne(query).lean();
  const add = (fields) =>
    User.create({ provider: 'saml', role: 'USER', emailVerified: true, ...fields });

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    User = mongoose.models.User;
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('SAML_')) delete process.env[name];
    }
    process.env.SAML_CERT = 'Y2VydA==';
    process.env.SAML_CALLBACK_URL = '/oauth/saml/callback';
    SamlStrategy.mockImplementation((options, callback) => {
      const name = options.callbackUrl.includes('/api/admin/') ? 'samlAdmin' : 'saml';
      verify[name] = callback;
      return { name };
    });
    await setupSaml();
  });

  afterAll(async () => {
    process.env = env;
    await mongoose.disconnect();
    await mongo?.stop();
  });

  beforeEach(async () => {
    await User.deleteMany({});
    lists(undefined);
  });

  describe.each(['saml', 'samlAdmin'])('for an account bound by NameID (%s)', (strategy) => {
    beforeEach(() => add(saved));

    it.each([
      ['a quoted address', quoted, ['example.com']],
      ['an address with whitespace and no list to pass', 'alex smith@example.com', undefined],
      ['text without a domain', 'alex', ['example.com']],
      ['a value that is not text', { address: quoted }, ['example.com']],
      ['several addresses', ['a@example.com', 'b@example.com'], ['example.com']],
    ])('continues on the saved address with %s', async (_name, email, domains) => {
      lists(domains);
      const { user } = await signIn({ email, username: 'login' }, strategy);
      expect(user).toMatchObject({ email: saved.email, username: 'login' });
      expect(await stored()).toMatchObject({ email: saved.email, username: 'login' });
    });

    it.each([
      ['base', ['other.example'], null],
      ['role', null, ['other.example']],
    ])('refuses a saved address outside the %s list', async (_name, base, role) => {
      lists(base, role);
      for (const email of [quoted, 'alex', '"Alex Smith"@other.example']) {
        expect(await signIn({ email, username: 'login' }, strategy)).toEqual(DOMAIN);
      }
      expect(await stored()).toMatchObject(saved);
    });

    it.each([
      ['base', ['example.com'], null],
      ['role', null, ['example.com']],
    ])('refuses a claimed domain outside the %s list', async (_name, base, role) => {
      lists(base, role);
      for (const email of ['"Alex Smith"@other.example', ['a@example.com', 'b@other.example']]) {
        expect(await signIn({ email, username: 'login' }, strategy)).toEqual(DOMAIN);
      }
      expect(await stored()).toMatchObject(saved);
    });

    it.each([
      ['an unusable', quoted],
      ['no', undefined],
    ])('keeps the saved username with %s address and no name claims', async (_name, email) => {
      const { user } = await signIn({ email }, strategy);
      expect(user).toMatchObject(saved);
      expect(await stored()).toMatchObject(saved);
    });

    it.each([undefined, null, '', '  ', [], ['']])(
      'refuses a missing address when a list is set: %p',
      async (email) => {
        lists(['example.com']);
        expect(await signIn({ email, username: 'login' }, strategy)).toEqual(DOMAIN);
        lists(undefined, ['example.com']);
        expect(await signIn({ email, username: 'login' }, strategy)).toEqual(DOMAIN);
        expect(await stored()).toMatchObject(saved);
      },
    );
  });

  it.each([undefined, ['example.com']])(
    'creates no account and finds none by address, with list %p',
    async (domains) => {
      lists(domains);
      await add({ email: quoted.toLowerCase(), username: 'unbound' });
      for (const email of [
        quoted,
        quoted.toLowerCase(),
        'alex',
        ['a@example.com', 'b@c.example'],
      ]) {
        expect((await signIn({ email, username: 'login' })).user).toBe(false);
      }
      const accounts = await User.find().lean();
      expect(accounts).toHaveLength(1);
      expect(accounts[0].username).toBe('unbound');
      expect(accounts[0].samlId).toBeUndefined();
    },
  );

  it.each([
    ['another NameID', { samlId: 'other' }],
    ['another provider', { provider: 'openid', samlId: undefined }],
    ['another provider with this NameID', { provider: 'openid' }],
  ])('refuses to continue an account of %s', async (_name, fields) => {
    lists(['example.com']);
    await add({ ...saved, email: quoted.toLowerCase(), ...fields });
    const { user } = await signIn({ email: quoted.toLowerCase(), username: 'login' });
    expect(user).toBe(false);
    expect(await stored({})).toMatchObject({ username: 'alex' });
  });

  it('keeps the rules for a usable address', async () => {
    lists(['example.com']);
    const claims = { email: 'new@example.com', given_name: 'new' };
    expect((await signIn(claims)).user).toMatchObject({ email: claims.email, username: 'new' });
    expect((await signIn({ email: claims.email })).user).toMatchObject({ username: claims.email });
    expect(await signIn({ email: 'new@other.example' })).toEqual(DOMAIN);
    lists(undefined, ['other.example']);
    expect(await signIn(claims)).toEqual(DOMAIN);
    // The current claim decides, and it does not replace the saved address.
    expect((await signIn({ email: 'moved@other.example' })).user.email).toBe(claims.email);
  });

  it('binds an unbound SAML account by a usable address', async () => {
    lists(['example.com']);
    await add({ ...saved, samlId: undefined });
    expect((await signIn({ email: saved.email })).user).toMatchObject({ samlId: 'subject' });
  });
});
