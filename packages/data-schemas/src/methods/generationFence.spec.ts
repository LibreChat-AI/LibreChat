import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createGenerationFenceStorage } from './generationFence';

const instance = new mongoose.Mongoose();
let server: MongoMemoryServer;
const fence = createGenerationFenceStorage(instance);
const scope = { user: 'owner', conversationId: 'conversation', tenantId: 'tenant' };
const messages = () => instance.connection.collection('messages');
const lanes = () =>
  instance.connection.collection<{ _id: string; epoch: number; ready: boolean }>(
    'generationWriteFences',
  );

beforeAll(async () => {
  server = await MongoMemoryServer.create({
    instance: { args: process.platform === 'win32' ? [] : ['--nounixsocket'] },
  });
  await instance.connect(server.getUri());
  await messages().createIndex({ messageId: 1, user: 1, tenantId: 1 }, { unique: true });
});

afterAll(async () => {
  await instance.disconnect();
  await server?.stop();
});

afterEach(async () => {
  await lanes().deleteMany({});
  await messages().deleteMany({});
});

test('revokes both an existing message and an unwritten target before opening admission', async () => {
  const existing = new mongoose.Types.ObjectId();
  const unwritten = new mongoose.Types.ObjectId();
  const successor = new mongoose.Types.ObjectId();
  expect(await fence.advance(scope, 1)).toBe(true);
  expect(await fence.reserve(scope, 1, existing.toHexString())).toBe(true);
  expect(await fence.reserve(scope, 1, unwritten.toHexString())).toBe(true);
  await messages().updateOne({ _id: existing }, { $set: { text: 'partial' } });

  expect(await fence.advance(scope, 2)).toBe(true);
  expect(await fence.reserve(scope, 2, successor.toHexString())).toBe(true);
  expect(await fence.advance(scope, 1)).toBe(false);
  expect(await fence.reserve(scope, 1, successor.toHexString())).toBe(false);
  for (const id of [existing, unwritten]) {
    const written = await messages().updateOne(
      { _id: id, generationWriteEpoch: 1 },
      { $set: { text: 'late' } },
    );
    expect(written.matchedCount).toBe(0);
  }
  expect(await messages().findOne({ _id: existing })).toMatchObject({ text: 'partial' });
  expect(await messages().findOne({ _id: unwritten })).not.toHaveProperty('text');
});

test('retries a partial revocation without granting either writer admission during it', async () => {
  const target = new mongoose.Types.ObjectId();
  expect(await fence.advance(scope, 1)).toBe(true);
  expect(await fence.reserve(scope, 1, target.toHexString())).toBe(true);

  // The first takeover committed the lane CAS but exited before touching its targets.
  await lanes().updateOne(
    { _id: JSON.stringify(['tenant', 'owner', 'conversation']) },
    { $set: { epoch: 2, ready: false } },
  );
  const next = new mongoose.Types.ObjectId().toHexString();
  expect(await fence.reserve(scope, 1, next)).toBe(false);
  expect(await fence.reserve(scope, 2, next)).toBe(false);
  expect(await fence.advance(scope, 2)).toBe(true);
  expect(await fence.reserve(scope, 2, next)).toBe(true);
  expect(await messages().findOne({ _id: target })).toMatchObject({ generationWriteEpoch: 2 });
});
