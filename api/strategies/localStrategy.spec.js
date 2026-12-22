jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));
jest.mock('~/models', () => ({ findUser: jest.fn(), updateUser: jest.fn() }));
jest.mock('~/cache/accountBan', () => jest.fn().mockResolvedValue(false));

const { hashSecret } = require('@librechat/api');
const { findUser } = require('~/models');
const localLogin = require('./localStrategy');

const email = 'user@example.com';
const password = 'correct-password';

function signIn() {
  return new Promise((resolve, reject) => {
    const strategy = localLogin();
    strategy.success = (user) => resolve({ user });
    strategy.fail = (info) => resolve({ message: info.message });
    strategy.error = reject;
    strategy.authenticate({ body: { email, password }, ip: '127.0.0.1' });
  });
}

describe('localStrategy', () => {
  let hash;

  beforeAll(async () => {
    hash = await hashSecret(password, 4);
  });

  it.each(['openid', 'saml', 'google', 'ldap'])(
    'answers a %s account with a stored password like one without a password',
    async (provider) => {
      findUser.mockResolvedValueOnce({ _id: 'user', email, provider, emailVerified: true });
      const missing = await signIn();
      findUser.mockResolvedValueOnce({
        _id: 'user',
        email,
        provider,
        password: hash,
        emailVerified: true,
      });

      expect(await signIn()).toEqual(missing);
      expect(missing).toEqual({ message: 'Email does not exist.' });
    },
  );

  it.each(['local', null, undefined])(
    'signs in an account whose provider is %p',
    async (provider) => {
      const user = { _id: 'user', email, provider, password: hash, emailVerified: true };
      findUser.mockResolvedValueOnce(user);

      expect(await signIn()).toEqual({ user });
    },
  );
});
