import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { tenantStorage } from '~/config/tenantContext';
import { createMethods } from '~/methods';
import { createModels } from '~/models';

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

it('keeps one record however many first messages arrive at once', async () => {
  const methods = createMethods(mongoose);
  expect(await methods.getUserTextKey('ada', 'one')).toBeNull();
  const stored = await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      methods.addUserTextKey({ userId: 'ada', sealedWith: 'one', sealedKey: `key-${index}` }),
    ),
  );
  expect(new Set(stored).size).toBe(1);
  expect(await rows().countDocuments({ userId: 'ada' })).toBe(1);
  expect(await methods.getUserTextKey('ada', 'one')).toBe(stored[0]);
});

it('never replaces a record, and keeps one per deployment key', async () => {
  const methods = createMethods(mongoose);
  const add = (sealedWith: string, sealedKey: string) =>
    methods.addUserTextKey({ userId: 'ben', sealedWith, sealedKey });
  expect(await add('one', 'first')).toBe('first');
  expect(await add('one', 'later')).toBe('first');
  expect(await add('two', 'other')).toBe('other');
  expect(await methods.getUserTextKey('ben', 'one')).toBe('first');
  expect(await methods.getUserTextKey('ada', 'two')).toBeNull();
});

it('finds the key of a user who was moved to a tenant', async () => {
  const methods = createMethods(mongoose);
  await methods.addUserTextKey({ userId: 'cy', sealedWith: 'one', sealedKey: 'mine' });
  await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
    expect(await methods.getUserTextKey('cy', 'one')).toBe('mine');
  });
});

it("deletes a user's keys with the account and no one else's", async () => {
  const methods = createMethods(mongoose);
  const { insertedId } = await mongoose.connection
    .collection('users')
    .insertOne({ email: 'dee@example.com', provider: 'local' });
  const userId = insertedId.toString();
  await methods.addUserTextKey({ userId, sealedWith: 'one', sealedKey: 'a' });
  await methods.addUserTextKey({ userId, sealedWith: 'two', sealedKey: 'b' });
  await methods.addUserTextKey({ userId: 'eve', sealedWith: 'one', sealedKey: 'c' });
  expect(await methods.deleteUserById(userId)).toMatchObject({ deletedCount: 1 });
  expect(await rows().countDocuments({ userId })).toBe(0);
  expect(await methods.getUserTextKey('eve', 'one')).toBe('c');
});
