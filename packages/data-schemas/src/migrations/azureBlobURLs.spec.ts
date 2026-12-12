import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { migrateAzureBlobURLs } from './azureBlobURLs';

let mongo: MongoMemoryServer;
const signed = 'https://acct.blob.core.windows.net/files/a%20b.png?sv=1&sig=secret#fragment';
const plain = 'https://acct.blob.core.windows.net/files/a%20b.png';

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});

test('dry-run, batched updates and rerun cover file metadata and stored copies', async () => {
  const db = mongoose.connection.db!;
  const files = db.collection('files');
  const file = await files.insertOne({ source: 'azure_blob', filepath: signed, filename: 'a' });
  await db.collection('skillfiles').insertOne({ source: 'azure_blob', filepath: signed });
  await db.collection('users').insertOne({ avatar: `${plain}?sv=1&sig=secret&manual=true` });
  await db.collection('groups').insertOne({ avatar: signed, source: 'local' });
  await db.collection('agents').insertOne({
    avatar: { filepath: `${plain}?manual=true&sig=secret`, source: 'azure_blob' },
    versions: [{ avatar: { filepath: signed, source: 'azure_blob' } }, { name: 'other' }],
  });
  await db
    .collection('sharedlinks')
    .insertOne({ fileSnapshots: [{ filepath: signed, source: 'azure_blob' }] });
  await db.collection('messages').insertOne({
    files: [{ filepath: signed, source: 'azure_blob' }],
    attachments: [{ filepath: signed, source: 'azure_blob' }],
    content: [{ type: 'steer', files: [{ filepath: signed }] }],
  });
  await db
    .collection('agentqueuedturns')
    .insertOne({ files: [{ filepath: signed, source: 'azure_blob' }] });
  await db.collection('files').insertOne({ source: 's3', filepath: `${signed}` });
  await db.collection('files').insertOne({ filepath: 'https://other.example/a?sv=1&sig=secret' });
  await db.collection('groups').insertOne({
    avatar: 'https://another.blob.core.windows.net/files/avatar.png?sv=1&sig=other',
    source: 'local',
  });
  const endpoint = 'https://acct.blob.core.windows.net/files';
  const before = await migrateAzureBlobURLs(mongoose.connection, {
    dryRun: true,
    batchSize: 1,
    endpoint,
  });
  expect(before.files).toEqual({ pending: 1, updated: 0, skipped: 0 });
  expect((await files.findOne({ _id: file.insertedId }))?.filepath).toBe(signed);
  const written = await migrateAzureBlobURLs(mongoose.connection, { batchSize: 1, endpoint });
  for (const name of [
    'files',
    'skillfiles',
    'users',
    'groups',
    'agents',
    'sharedlinks',
    'messages',
    'agentqueuedturns',
  ]) {
    expect(written[name]).toEqual({ pending: 1, updated: 1, skipped: 0 });
  }
  expect((await files.findOne({ _id: file.insertedId }))?.filepath).toBe(plain);
  expect((await db.collection('users').findOne())?.avatar).toBe(`${plain}?manual=true`);
  expect(
    (await db.collection('groups').findOne({ source: 'local', avatar: /another/ }))?.avatar,
  ).toBe('https://another.blob.core.windows.net/files/avatar.png?sv=1&sig=other');
  expect((await db.collection('agents').findOne())?.versions).toMatchObject([
    { avatar: { filepath: plain } },
    { name: 'other' },
  ]);
  expect((await db.collection('agents').findOne())?.avatar).toMatchObject({
    filepath: `${plain}?manual=true`,
  });
  expect((await db.collection('messages').findOne())?.files).toMatchObject([{ filepath: plain }]);
  expect((await db.collection('messages').findOne())?.attachments).toMatchObject([
    { filepath: plain },
  ]);
  expect((await db.collection('messages').findOne())?.content).toMatchObject([
    { files: [{ filepath: plain }] },
  ]);
  expect((await db.collection('sharedlinks').findOne())?.fileSnapshots).toMatchObject([
    { filepath: plain },
  ]);
  expect((await db.collection('agentqueuedturns').findOne())?.files).toMatchObject([
    { filepath: plain },
  ]);
  expect((await files.findOne({ source: 's3' }))?.filepath).toBe(signed);
  expect((await files.findOne({ filepath: /other.example/ }))?.filepath).toBe(
    'https://other.example/a?sv=1&sig=secret',
  );
  const again = await migrateAzureBlobURLs(mongoose.connection, { endpoint });
  expect(Object.values(again).every(({ pending, updated }) => pending === 0 && updated === 0)).toBe(
    true,
  );
});

test('guards every changed field in one conditional document update', async () => {
  const db = mongoose.connection.db!;
  const messages = db.collection('messages');
  const inserted = await messages.insertOne({
    files: [{ filepath: signed, source: 'azure_blob' }],
    attachments: [{ filepath: signed, source: 'azure_blob' }],
    content: [{ type: 'steer', files: [{ filepath: signed }] }],
  });
  const original = mongoose.mongo.Collection.prototype.bulkWrite;
  const spy = jest
    .spyOn(mongoose.mongo.Collection.prototype, 'bulkWrite')
    .mockImplementationOnce(async function (this: typeof messages, ops, opts) {
      await messages.updateOne(
        { _id: inserted.insertedId },
        { $set: { 'attachments.0.filepath': 'new' } },
      );
      return original.call(this, ops, opts);
    });
  try {
    const result = await migrateAzureBlobURLs(mongoose.connection);
    expect(result.messages).toEqual({ pending: 1, updated: 0, skipped: 1 });
    expect((await messages.findOne({ _id: inserted.insertedId }))?.files).toMatchObject([
      { filepath: signed },
    ]);
  } finally {
    spy.mockRestore();
  }
});

test('rejects invalid batch size', async () => {
  await expect(migrateAzureBlobURLs(mongoose.connection, { batchSize: 0 })).rejects.toThrow(
    RangeError,
  );
});

test('accepts configured emulator endpoint without touching unrelated hosts', async () => {
  const files = mongoose.connection.db!.collection('files');
  await files.insertMany([
    { filepath: 'http://127.0.0.1:10000/devstoreaccount1/files/x?sv=1&sig=secret' },
    { filepath: 'http://127.0.0.1:10000/other/files/x?sv=1&sig=secret' },
  ]);
  const result = await migrateAzureBlobURLs(mongoose.connection, {
    endpoint: 'http://127.0.0.1:10000/devstoreaccount1/files',
  });
  expect(result.files).toEqual({ pending: 1, updated: 1, skipped: 0 });
  expect((await files.findOne({ filepath: /devstoreaccount1/ }))?.filepath).toBe(
    'http://127.0.0.1:10000/devstoreaccount1/files/x',
  );
});
