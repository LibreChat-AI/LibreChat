import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { _resetStrictCache } from '~/models/plugins/tenantIsolation';
import { tenantStorage } from '~/config/tenantContext';
import { createMethods } from '~/methods';
import { createModels } from '~/models';
import logger from '~/config/winston';

let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  /** As a deployment with `MONGO_AUTO_INDEX=false`: only what a write asks for is built. */
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const rows = () => mongoose.connection.collection('usertextkeys');

async function person(fields: { tenantId?: string } = {}): Promise<string> {
  const { insertedId } = await mongoose.connection.collection('users').insertOne({
    email: `${new mongoose.Types.ObjectId()}@example.com`,
    provider: 'local',
    ...fields,
  });
  return insertedId.toString();
}

it('keeps one record however many first messages arrive at once', async () => {
  const methods = createMethods(mongoose);
  const userId = await person();
  expect(await methods.getUserTextKey(userId, 'one')).toBeNull();
  const stored = await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      methods.addUserTextKey({ userId, sealedWith: 'one', sealedKey: `key-${index}` }),
    ),
  );
  expect(new Set(stored).size).toBe(1);
  expect(await rows().countDocuments({ userId })).toBe(1);
  expect(await methods.getUserTextKey(userId, 'one')).toBe(stored[0]);
});

it('never replaces a record, and keeps one per deployment key', async () => {
  const methods = createMethods(mongoose);
  const userId = await person();
  const add = (sealedWith: string, sealedKey: string) =>
    methods.addUserTextKey({ userId, sealedWith, sealedKey });
  expect(await add('one', 'first')).toBe('first');
  expect(await add('one', 'later')).toBe('first');
  expect(await add('two', 'other')).toBe('other');
  expect(await methods.getUserTextKey(userId, 'one')).toBe('first');
  expect(await methods.getUserTextKey(await person(), 'two')).toBeNull();
});

it('finds the key of a user who was moved to a tenant', async () => {
  const methods = createMethods(mongoose);
  const userId = await person();
  await methods.addUserTextKey({ userId, sealedWith: 'one', sealedKey: 'mine' });
  await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
    expect(await methods.getUserTextKey(userId, 'one')).toBe('mine');
  });
});

it("deletes a user's keys with the account and no one else's", async () => {
  const methods = createMethods(mongoose);
  const [userId, other] = [await person(), await person()];
  await methods.addUserTextKey({ userId, sealedWith: 'one', sealedKey: 'a' });
  await methods.addUserTextKey({ userId, sealedWith: 'two', sealedKey: 'b' });
  await methods.addUserTextKey({ userId: other, sealedWith: 'one', sealedKey: 'c' });
  expect(await methods.deleteUserById(userId)).toMatchObject({ deletedCount: 1 });
  expect(await rows().countDocuments({ userId })).toBe(0);
  expect(await methods.getUserTextKey(other, 'one')).toBe('c');
});

it('leaves no key of a user who is deleted while a message of theirs waits for one', async () => {
  const methods = createMethods(mongoose);
  const record = { sealedWith: 'one', sealedKey: 'a' };
  const gone = await person();
  await methods.deleteUserById(gone);
  await expect(methods.addUserTextKey({ userId: gone, ...record })).rejects.toThrow(
    'does not exist',
  );
  expect(await rows().countDocuments({ userId: gone })).toBe(0);

  const people = await Promise.all(Array.from({ length: 20 }, () => person()));
  await Promise.all(
    people.flatMap((userId) => [
      methods.addUserTextKey({ userId, ...record }).catch(() => undefined),
      methods.deleteUserById(userId),
    ]),
  );
  expect(await rows().countDocuments({ userId: { $in: people } })).toBe(0);
});

it('finds the user in their tenant, also under strict isolation', async () => {
  process.env.TENANT_ISOLATION_STRICT = 'true';
  _resetStrictCache();
  try {
    const methods = createMethods(mongoose);
    const record = { sealedWith: 'one', sealedKey: 'a' };
    const userId = await person({ tenantId: 'tenant-a' });
    const inTenant = () => methods.addUserTextKey({ userId, ...record });
    await expect(tenantStorage.run({ tenantId: 'tenant-a' }, inTenant)).resolves.toBe('a');
    const alone = await person();
    await expect(methods.addUserTextKey({ userId: alone, ...record })).resolves.toBe('a');
  } finally {
    delete process.env.TENANT_ISOLATION_STRICT;
    _resetStrictCache();
  }
});

it('refuses while the user cannot be looked up, and the next message uses the same key', async () => {
  const methods = createMethods(mongoose);
  const userId = await person();
  const add = (sealedKey: string) =>
    methods.addUserTextKey({ userId, sealedWith: 'one', sealedKey });
  const look = jest.spyOn(mongoose.models.User, 'exists').mockImplementationOnce(() => {
    throw new Error('no connection');
  });
  await expect(add('first')).rejects.toThrow('no connection');
  look.mockRestore();
  await expect(add('second')).resolves.toBe('first');
});

it('deletes a user although their keys cannot be deleted, and logs whose are left', async () => {
  const methods = createMethods(mongoose);
  const userId = await person();
  await methods.addUserTextKey({ userId, sealedWith: 'one', sealedKey: 'secret' });
  const logged = jest.spyOn(logger, 'error').mockImplementation(() => logger);
  const failing = jest.spyOn(mongoose.models.UserTextKey, 'deleteMany').mockImplementation(() => {
    throw new Error('no connection to secret');
  });
  try {
    expect(await methods.deleteUserById(userId)).toMatchObject({ deletedCount: 1 });
    expect(await methods.getUserById(userId)).toBeNull();
    expect(logged.mock.calls).toEqual([[expect.stringContaining('usertextkeys'), { userId }]]);
  } finally {
    failing.mockRestore();
    logged.mockRestore();
  }
});

it('keeps the keys of a user whose deletion is refused', async () => {
  const methods = createMethods(mongoose);
  const userId = await person();
  await methods.addUserTextKey({ userId, sealedWith: 'one', sealedKey: 'a' });
  const stale = { startedAt: new Date(), attemptId: '00000000-0000-4000-8000-000000000000' };
  expect(await methods.deleteUserById(userId, stale)).toMatchObject({ deletedCount: 0 });
  expect(await methods.getUserTextKey(userId, 'one')).toBe('a');
});
