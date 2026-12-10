import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { createLegacyMethods } from './legacy';

const { deleteLegacyAssistants } = createLegacyMethods(mongoose);
let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

it('erases only the target owner with the same tenant scoping as the retired model', async () => {
  const collection = mongoose.connection.db!.collection('assistants');
  const user = new mongoose.Types.ObjectId();
  const other = new mongoose.Types.ObjectId();
  await collection.insertMany([
    { user, tenantId: 'east' },
    { user, tenantId: 'west' },
    { user },
    { user: other, tenantId: 'east' },
  ]);

  await expect(deleteLegacyAssistants('')).rejects.toThrow('Expected a valid user id');
  await expect(
    tenantStorage.run({ tenantId: 'east' }, () => deleteLegacyAssistants(user.toHexString())),
  ).resolves.toBe(1);
  await expect(runAsSystem(() => deleteLegacyAssistants(user.toHexString()))).resolves.toBe(2);
  expect(await collection.findOne()).toMatchObject({ user: other, tenantId: 'east' });
  expect(mongoose.models.Assistant).toBeUndefined();
});
