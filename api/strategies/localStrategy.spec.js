const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { hashSecret } = require('@librechat/api');
const { createModels } = require('@librechat/data-schemas');

createModels(mongoose);
const localLogin = require('./localStrategy');

const email = 'user@example.com';
const password = 'correct-password';
const banViolations = process.env.BAN_VIOLATIONS;

function signIn() {
  return new Promise((resolve, reject) => {
    const strategy = localLogin();
    strategy.success = (user) => resolve({ email: user.email });
    strategy.fail = (info) => resolve({ message: info.message });
    strategy.error = reject;
    strategy.authenticate({ body: { email, password }, ip: '127.0.0.1' });
  });
}

/** Writes the record as given, so it can lack fields that the schema would fill in. */
async function store(fields) {
  const users = mongoose.models.User.collection;
  await users.deleteMany({});
  await users.insertOne({ email, emailVerified: true, ...fields });
}

describe('localStrategy', () => {
  let mongo;
  let hash;

  beforeAll(async () => {
    process.env.BAN_VIOLATIONS = 'false';
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    hash = await hashSecret(password, 4);
  });

  afterAll(async () => {
    process.env.BAN_VIOLATIONS = banViolations;
    await mongoose.disconnect();
    await mongo?.stop();
  });

  it.each(['openid', 'saml', 'google', 'ldap'])(
    'answers a %s account with a stored password like one without a password',
    async (provider) => {
      await store({ provider });
      const missing = await signIn();
      await store({ provider, password: hash });

      expect(await signIn()).toEqual(missing);
      expect(missing).toEqual({ message: 'Incorrect email or password.' });
    },
  );

  it('gives one answer to a wrong password and an unknown address', async () => {
    await store({ provider: 'local', password: await hashSecret('another-password', 4) });
    const wrong = await signIn();
    await store({ email: 'someone@example.com', provider: 'local', password: hash });

    expect(await signIn()).toEqual(wrong);
    expect(wrong).toEqual({ message: 'Incorrect email or password.' });
  });

  it.each([
    ['local', { provider: 'local' }],
    ['null', { provider: null }],
    ['missing', {}],
  ])('signs in an account whose provider is %s', async (_name, fields) => {
    await store({ ...fields, password: hash });

    expect(await signIn()).toEqual({ email });
  });
});
