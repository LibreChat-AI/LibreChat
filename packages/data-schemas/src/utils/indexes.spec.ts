import { Mongoose } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { watchIndexBuilds } from './indexes';
import logger from '~/config/winston';

let server: MongoMemoryServer;
let mongoose: Mongoose;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
});
beforeEach(async () => {
  mongoose = new Mongoose();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  jest.spyOn(logger, 'error').mockImplementation(() => logger);
  jest.spyOn(logger, 'warn').mockImplementation(() => logger);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});
afterAll(async () => {
  await server.stop();
});

async function pets() {
  const schema = new mongoose.Schema({ name: { type: String, unique: true }, age: Number });
  schema.index({ age: 1 });
  const Pet = mongoose.model('Pet', schema);
  await Pet.createCollection();
  return Pet;
}

/** What Amazon DocumentDB answers when another server builds on the same collection. */
const REFUSALS = [
  [40333, 'Existing index build in progress on the same collection.'],
  [40333, 'Concurrent operations on the same resource, please try again'],
  [11000, 'Non-unique'],
  [
    86,
    'The internal namespace name generated from requested index is same as of existing index. Please create index with a different name.',
  ],
] as const;

const names = async (model: Awaited<ReturnType<typeof pets>>) =>
  Object.keys(await model.collection.indexInformation()).sort();

async function until(met: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 200 && !(await met()); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

it.each(REFUSALS)('builds an index later that was refused with %i %s', async (code, message) => {
  const Pet = await pets();
  watchIndexBuilds(Pet, { peerBuildPollMs: 5, baseDelayMs: 5 });
  const refusal = new mongoose.mongo.MongoServerError({ code, message });
  const create = jest
    .spyOn(Pet.collection, 'createIndex')
    .mockRejectedValueOnce(refusal)
    .mockRejectedValueOnce(refusal)
    .mockRejectedValueOnce(refusal);

  await Pet.createIndexes().catch(() => undefined);
  await until(async () => (await names(Pet)).length === 3);

  expect(await names(Pet)).toEqual(['_id_', 'age_1', 'name_1']);
  expect(create.mock.calls.length).toBeGreaterThan(3);
  expect(logger.error).not.toHaveBeenCalled();
});

it('logs any other failure and does not try again', async () => {
  const Pet = await pets();
  watchIndexBuilds(Pet, { peerBuildPollMs: 5 });
  await Pet.collection.insertMany([{ name: 'Rex' }, { name: 'Rex' }]);
  const create = jest.spyOn(Pet.collection, 'createIndex');

  await Pet.createIndexes().catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 50));

  expect(create).toHaveBeenCalledTimes(2);
  expect(logger.error).toHaveBeenCalledWith(
    expect.stringMatching(/^Index build failed for "Pet": .*E11000/),
  );
});
