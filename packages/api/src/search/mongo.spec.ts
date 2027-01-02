import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { destinationPolicyVersion } from 'librechat-data-provider';
import {
  createModels,
  createSearchSourceStorage,
  createSearchTitleReader,
  tenantStorage,
} from '@librechat/data-schemas';
import type { DestinationEvidence, DestinationWrite } from 'librechat-data-provider';
import type { IndexedMessage, SearchSource } from './replacement';
import type { SearchOwner } from './projection';
import { createReplacementSearch } from './replacement';
import { createMongoSearchSource } from './mongo';

const db = new mongoose.Mongoose();
const owner = { tenantId: 'tenant-a', userId: 'owner' };
const key = { conversationId: 'conversation', messageId: 'message' };
const time = Date.UTC(2026, 0, 1);
const now = () => time;
const storage = createSearchSourceStorage(db);
let server: MongoMemoryServer;

// Synthetic inspection evidence is deliberately supplied only by the test.
const inspected = async (write: DestinationWrite): Promise<DestinationEvidence> => ({
  ...write,
  version: destinationPolicyVersion,
  proof: 'clean',
});
const source = createMongoSearchSource({ storage, now, evidence: inspected });
const rows = () => db.model('Message').collection;
const conversations = () => db.model('Conversation').collection;

async function seed(scope: SearchOwner, text: string, message = {}) {
  const fields = { tenantId: scope.tenantId, user: scope.userId, isTemporary: false };
  await conversations().insertOne({ ...fields, conversationId: key.conversationId });
  await rows().insertOne({ ...fields, ...key, text, isCreatedByUser: true, ...message });
}

async function rebuild(source: SearchSource, scope = owner) {
  const results: IndexedMessage[] = [];
  const search = createReplacementSearch({
    source,
    now,
    sink: {
      async replace(_owner, _keys, produce) {
        for await (const row of produce()) results.push(row);
      },
    },
  });
  await search.rebuild(scope);
  return results;
}

beforeAll(async () => {
  server = await MongoMemoryServer.create({
    instance: { args: ['--nounixsocket', '--setParameter', 'enableTestCommands=1'] },
  });
  await db.connect(server.getUri(), {
    autoIndex: false,
    readPreference: 'secondaryPreferred',
    retryReads: false,
  });
  createModels(db);
});

afterEach(async () => {
  await Promise.all([rows().deleteMany({}), conversations().deleteMany({})]);
});

afterAll(async () => {
  await db.disconnect();
  await server?.stop();
});

it('reads only current titles owned by the requested tenant and user in one batch', async () => {
  await conversations().insertMany([
    {
      ...key,
      tenantId: owner.tenantId,
      user: owner.userId,
      isTemporary: false,
      title: 'Current title',
    },
    {
      conversationId: 'peer',
      tenantId: owner.tenantId,
      user: 'peer',
      isTemporary: false,
      title: 'Private title',
    },
    {
      conversationId: 'foreign',
      tenantId: 'tenant-b',
      user: owner.userId,
      isTemporary: false,
      title: 'Foreign title',
    },
    {
      conversationId: key.conversationId,
      tenantId: 'tenant-b',
      user: owner.userId,
      isTemporary: false,
      title: 'Foreign collision',
    },
  ]);
  const find = jest.spyOn(db.model('Conversation'), 'find');
  try {
    const read = createSearchTitleReader(db);
    await expect(
      tenantStorage.run(owner, () => read(owner, [key.conversationId, 'peer', 'foreign'])),
    ).resolves.toEqual(new Map([[key.conversationId, 'Current title']]));
    expect(find).toHaveBeenCalledTimes(1);
  } finally {
    find.mockRestore();
  }
});

it('pins hydration and rebuild reads to primary despite the connection preference', async () => {
  await seed(owner, 'current');
  const read = jest.spyOn(mongoose.Aggregate.prototype, 'read');
  try {
    await expect(source.read(owner, [key])).resolves.toHaveLength(1);
    await expect(rebuild(source)).resolves.toHaveLength(1);
    expect(read.mock.calls).toEqual([['primary'], ['primary']]);
  } finally {
    read.mockRestore();
  }
});

it('hydrates only the current authorized text for exact keys and rejects stale evidence', async () => {
  await seed(owner, 'approved text', {
    privateText: 'sealed original',
    content: [{ text: 'tool' }],
  });
  const [{ candidate, evidence }] = await source.read(owner, [key]);
  const [stored] = await storage.read(owner, [key]);
  expect(stored).not.toHaveProperty('privateText');
  expect(stored).not.toHaveProperty('content');
  expect(candidate.text).toBe('approved text');
  expect(evidence).toBeDefined();
  const [hit] = await rebuild(source);
  const search = createReplacementSearch({
    source: createMongoSearchSource({ storage, now, evidence: async () => evidence }),
    sink: {
      replace: async () => {
        throw new Error('unexpected index write');
      },
    },
    now,
  });
  const forged = { ...hit, text: 'untrusted index text' };
  await expect(search.hydrate(owner, [forged])).resolves.toEqual([hit]);
  await expect(source.read(owner, [{ ...key, conversationId: 'wrong' }])).resolves.toEqual([]);
  await rows().updateOne(key, { $set: { text: 'edited' } });
  await expect(search.hydrate(owner, [hit])).resolves.toEqual([]);
  await rows().updateOne(key, { $set: { text: 'approved text' } });
  await conversations().deleteOne({ conversationId: key.conversationId });
  await expect(search.hydrate(owner, [hit])).resolves.toEqual([]);
});

it('streams only live rows backed by an owned conversation and withholds unverified text', async () => {
  const tenant = { ...owner, tenantId: 'tenant-b' };
  const user = { ...owner, userId: 'other' };
  await seed(owner, 'owner', { expiredAt: new Date(time + 2000) });
  await seed(tenant, 'other tenant');
  await seed(user, 'other user');
  await rows().insertOne({
    ...key,
    messageId: 'unfinished',
    tenantId: owner.tenantId,
    user: owner.userId,
    isTemporary: false,
    unfinished: true,
    text: 'partial',
    isCreatedByUser: false,
  });
  await conversations().updateOne(
    { tenantId: owner.tenantId, user: owner.userId },
    {
      $set: { retentionDeadline: new Date(time + 1000) },
    },
  );
  expect(await rebuild(source)).toMatchObject([{ text: 'owner', expiresAt: time + 1000 }]);
  expect(await rebuild(source, tenant)).toMatchObject([{ text: 'other tenant' }]);
  expect(await rebuild(source, user)).toMatchObject([{ text: 'other user' }]);
  // Cross-tenant conversationId collision and excluded conversation scopes must stay isolated.
  await conversations().insertOne({
    tenantId: owner.tenantId,
    user: owner.userId,
    conversationId: 'project-convo',
    isTemporary: false,
    chatProjectId: new mongoose.Types.ObjectId(),
  });
  await rows().insertOne({
    tenantId: owner.tenantId,
    user: owner.userId,
    conversationId: 'project-convo',
    messageId: 'project-msg',
    isTemporary: false,
    text: 'project message',
    isCreatedByUser: true,
  });
  expect(
    await source.read(owner, [{ conversationId: 'project-convo', messageId: 'project-msg' }]),
  ).toEqual([]);
  expect(await rebuild(source)).toHaveLength(1);
  await expect(tenantStorage.run(owner, () => rebuild(source, tenant))).rejects.toThrow(
    'Invalid replacement search scope',
  );
  expect(await rebuild(createMongoSearchSource({ storage, now }))).toEqual([]);
  expect(
    await rebuild(createMongoSearchSource({ storage, now, evidence: async () => undefined })),
  ).toEqual([]);
  const expired = createMongoSearchSource({ storage, now: () => time + 1000, evidence: inspected });
  expect(await rebuild(expired)).toEqual([]);
  await expect(expired.read(owner, [key])).resolves.toEqual([]);
});

it.each(['read', 'scan'] as const)(
  'rejects a failed Mongo %s and recovers on retry',
  async (mode) => {
    await seed(owner, 'available');
    const admin = db.connection.getClient().db('admin');
    await admin.command({
      configureFailPoint: 'failCommand',
      mode: { times: 1 },
      data: { failCommands: ['aggregate'], errorCode: 2 },
    });
    const load = () => (mode === 'read' ? source.read(owner, [key]) : rebuild(source));
    await expect(load()).rejects.toMatchObject({ code: 2 });
    await expect(load()).resolves.toHaveLength(1);
  },
);
