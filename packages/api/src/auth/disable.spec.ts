import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import { disableTwoFactorByEmail, listExternalTwoFactorAccounts } from './disable';
import { isTokenRetired } from './twoFactor';

let server: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  methods = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

const add = (email: string, provider: string, twoFactorEnabled: boolean) =>
  mongoose.models.User.create({
    email,
    provider,
    twoFactorEnabled,
    totpSecret: 'secret',
    backupCodes: [{ codeHash: 'hash', used: false }],
  });

const disable = (
  email: string,
  deleteSessions = jest.fn().mockResolvedValue({}),
  awaitAuthUserDocEviction = jest.fn().mockResolvedValue(undefined),
) =>
  disableTwoFactorByEmail({
    email,
    findAccounts: methods.findUsers,
    updateUser: (id, update, expected) =>
      mongoose.models.User.findOneAndUpdate(
        { _id: id, ...expected },
        { $set: update },
        { new: true },
      ),
    deleteSessions,
    awaitAuthUserDocEviction,
  });

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await add('local@example.com', 'local', true);
  await add('openid@example.com', 'openid', true);
  await add('google@example.com', 'google', false);
});

it('lists the outside accounts that have two-factor on', async () => {
  const accounts = await listExternalTwoFactorAccounts(methods.findUsers);
  expect(accounts.map(({ email }) => email)).toEqual(['openid@example.com']);
});

it('turns two-factor off and ends the sessions of that account only', async () => {
  const deleteSessions = jest.fn().mockResolvedValue({});
  const result = await disable('OpenID@example.com', deleteSessions);
  const user = await mongoose.models.User.findOne({ email: 'openid@example.com' }).select(
    '+totpSecret +backupCodes',
  );
  expect(result).toEqual({
    ok: true,
    accounts: [{ id: String(user._id), tenantId: undefined, disabled: true, signedOut: true }],
  });
  expect(user).toMatchObject({ twoFactorEnabled: false, totpSecret: null });
  expect(user.backupCodes).toHaveLength(0);
  expect(deleteSessions).toHaveBeenCalledTimes(1);
  const other = await mongoose.models.User.findOne({ email: 'local@example.com' });
  expect(other.twoFactorEnabled).toBe(true);
});

it.each([
  ['nobody@example.com', 'unknown_email'],
  ['google@example.com', 'not_enabled'],
])('changes nothing for %s', async (email, code) => {
  expect(await disable(email)).toEqual({ ok: false, error: { code } });
});

it('retires the access tokens given out before it was finished, and none after', async () => {
  let during = 0;
  const later = () => new Promise((resolve) => setTimeout(resolve, 5));
  const before = Date.now();
  const deleteSessions = jest.fn(async () => {
    await later();
    during = Date.now();
    await later();
  });
  await disable('local@example.com', deleteSessions);
  await later();
  const user = await mongoose.models.User.findOne({ email: 'local@example.com' });
  expect(isTokenRetired({ issuedAtMs: before }, user)).toBe(true);
  expect(isTokenRetired({ issuedAtMs: during }, user)).toBe(true);
  expect(isTokenRetired({ issuedAtMs: Date.now() }, user)).toBe(false);
});

it('says when the account may stay signed in, and still finishes the other steps', async () => {
  const evict = jest.fn().mockResolvedValue(undefined);
  const result = await disable(
    'local@example.com',
    jest.fn().mockRejectedValue(new Error('down')),
    evict,
  );
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'incomplete' },
    accounts: [{ disabled: true, signedOut: false }],
  });
  expect(evict).toHaveBeenCalledTimes(1);
});
