import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import { disableTwoFactorByEmail, listExternalTwoFactorAccounts } from './disable';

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

const disable = (email: string, deleteSessions = jest.fn().mockResolvedValue({})) =>
  disableTwoFactorByEmail({
    email,
    findAccounts: methods.findUsers,
    updateUser: (id, update) =>
      mongoose.models.User.findByIdAndUpdate(id, { $set: update }, { new: true }),
    deleteSessions,
    awaitAuthUserDocEviction: jest.fn().mockResolvedValue(undefined),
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

it('says when the sessions remain', async () => {
  const result = await disable('local@example.com', jest.fn().mockRejectedValue(new Error('down')));
  expect(result).toMatchObject({
    ok: false,
    error: { code: 'incomplete' },
    accounts: [{ disabled: true, signedOut: false }],
  });
});
