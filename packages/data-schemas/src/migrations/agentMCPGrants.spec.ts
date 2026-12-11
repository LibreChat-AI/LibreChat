import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { migrateAgentMCPGrants } from './agentMCPGrants';

let mongo: MongoMemoryServer;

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

test('retains only current VIEW grants in the author tenant and is idempotent', async () => {
  const db = mongoose.connection.db!;
  const agents = db.collection('agents');
  const servers = db.collection('mcpservers');
  const entries = db.collection('aclentries');
  const author = new mongoose.Types.ObjectId();
  const other = new mongoose.Types.ObjectId();
  const owner = await servers.insertOne({ serverName: 'owner', author, tenantId: 'a' });
  const publicServer = await servers.insertOne({
    serverName: 'public',
    author: other,
    tenantId: 'a',
  });
  const blocked = await servers.insertOne({ serverName: 'blocked', author: other, tenantId: 'a' });
  await servers.insertOne({ serverName: 'foreign', author, tenantId: 'b' });
  await db.collection('users').insertOne({ _id: author, role: 'USER', tenantId: 'a' });
  await entries.insertMany([
    {
      resourceId: owner.insertedId,
      resourceType: 'mcpServer',
      principalType: 'user',
      principalId: author,
      permBits: 1,
      tenantId: 'a',
    },
    {
      resourceId: publicServer.insertedId,
      resourceType: 'mcpServer',
      principalType: 'public',
      permBits: 1,
      tenantId: 'a',
    },
    {
      resourceId: blocked.insertedId,
      resourceType: 'mcpServer',
      principalType: 'public',
      permBits: 1,
      tenantId: 'b',
    },
  ]);
  const names = ['owner', 'public', 'blocked', 'foreign', 'config'];
  const agent = await agents.insertOne({ author, tenantId: 'a', mcpServerNames: names });
  expect(await migrateAgentMCPGrants(mongoose.connection, { dryRun: true, batchSize: 1 })).toEqual({
    pending: 1,
    updated: 0,
    skipped: 0,
  });
  expect((await agents.findOne({ _id: agent.insertedId }))?.mcpServerGrants).toBeUndefined();
  expect(await migrateAgentMCPGrants(mongoose.connection, { batchSize: 1 })).toEqual({
    pending: 1,
    updated: 1,
    skipped: 0,
  });
  expect(await agents.findOne({ _id: agent.insertedId })).toMatchObject({
    mcpServerNames: ['owner', 'public'],
    mcpServerGrants: [
      { name: 'owner', source: 'user', dbId: owner.insertedId.toString() },
      { name: 'public', source: 'user', dbId: publicServer.insertedId.toString() },
    ],
  });
  expect(await migrateAgentMCPGrants(mongoose.connection)).toEqual({
    pending: 0,
    updated: 0,
    skipped: 0,
  });
});

test('resolves group, role and user access, ignores expired and non-VIEW ACLs', async () => {
  const db = mongoose.connection.db!;
  const author = new mongoose.Types.ObjectId();
  const other = new mongoose.Types.ObjectId();
  await db
    .collection('users')
    .insertOne({ _id: author, role: 'ADMIN', idOnTheSource: 'external', tenantId: 'a' });
  const group = await db.collection('groups').insertOne({ memberIds: ['external'], tenantId: 'a' });
  const names = ['group', 'role', 'user', 'expired', 'edit'];
  const servers = db.collection('mcpservers');
  const entries = db.collection('aclentries');
  for (const name of names) {
    const { insertedId } = await servers.insertOne({
      serverName: name,
      author: other,
      tenantId: 'a',
    });
    const type = ['group', 'role', 'user'].includes(name) ? name : 'public';
    const principals = { group: group.insertedId, role: 'ADMIN', user: author };
    const principal = principals[name as keyof typeof principals] ?? author;
    await entries.insertOne({
      resourceId: insertedId,
      resourceType: 'mcpServer',
      tenantId: 'a',
      principalType: type,
      principalId: principal,
      permBits: name === 'edit' ? 2 : 1,
      ...(name === 'expired' ? { expiredAt: new Date(0) } : {}),
    });
  }
  const agent = await db
    .collection('agents')
    .insertOne({ author, tenantId: 'a', mcpServerNames: names });
  await migrateAgentMCPGrants(mongoose.connection);
  expect(
    (await db.collection('agents').findOne({ _id: agent.insertedId }))?.mcpServerNames,
  ).toEqual(['group', 'role', 'user']);
});

test('does not replace an agent changed after the read', async () => {
  const db = mongoose.connection.db!;
  const author = new mongoose.Types.ObjectId();
  await db.collection('users').insertOne({ _id: author });
  const agent = await db.collection('agents').insertOne({ author, mcpServerNames: ['old'] });
  const original = db.collection('agents').bulkWrite.bind(db.collection('agents'));
  const spy = jest
    .spyOn(mongoose.mongo.Collection.prototype, 'bulkWrite')
    .mockImplementationOnce(async function (ops, opts) {
      await db
        .collection('agents')
        .updateOne({ _id: agent.insertedId }, { $set: { mcpServerNames: ['new'] } });
      return original(ops, opts);
    });
  try {
    expect(await migrateAgentMCPGrants(mongoose.connection)).toEqual({
      pending: 1,
      updated: 0,
      skipped: 1,
    });
    expect(
      (await db.collection('agents').findOne({ _id: agent.insertedId }))?.mcpServerNames,
    ).toEqual(['new']);
  } finally {
    spy.mockRestore();
  }
});
