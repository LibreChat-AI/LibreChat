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
    repairs: 0,
    pending: 1,
    updated: 0,
    skipped: 0,
  });
  expect((await agents.findOne({ _id: agent.insertedId }))?.mcpServerGrants).toBeUndefined();
  expect(await migrateAgentMCPGrants(mongoose.connection, { batchSize: 1 })).toEqual({
    repairs: 0,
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
    repairs: 0,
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

test('repairs empty and partial arrays without replacing identities or granting revoked servers', async () => {
  const db = mongoose.connection.db!;
  const agents = db.collection('agents');
  const author = new mongoose.Types.ObjectId();
  await db.collection('users').insertOne({ _id: author, tenantId: 'a' });
  const servers = db.collection('mcpservers');
  const allowed = await servers.insertOne({ serverName: 'allowed', tenantId: 'a' });
  const revoked = await servers.insertOne({ serverName: 'revoked', tenantId: 'a' });
  const foreign = await servers.insertOne({ serverName: 'foreign', tenantId: 'b' });
  await servers.insertMany([
    { serverName: 'ambiguous', tenantId: 'a' },
    { serverName: 'ambiguous', tenantId: 'a' },
    { serverName: 'existing', tenantId: 'a' },
  ]);
  const ambiguous = await servers.findOne({ serverName: 'ambiguous', tenantId: 'a' });
  await db.collection('aclentries').insertMany(
    [allowed.insertedId, revoked.insertedId, foreign.insertedId, ambiguous!._id].map((id) => ({
      resourceId: id,
      resourceType: 'mcpServer',
      tenantId: 'a',
      principalType: 'user',
      principalId: author,
      permBits: 1,
    })),
  );
  await db.collection('aclentries').deleteOne({ resourceId: revoked.insertedId });
  const base = { author, tenantId: 'a' };
  const existing = {
    name: 'existing',
    source: 'user',
    dbId: new mongoose.Types.ObjectId().toString(),
  };
  const added = { name: 'allowed', source: 'user', dbId: allowed.insertedId.toString() };
  const names = ['allowed', 'revoked', 'foreign', 'ambiguous'];
  const { insertedIds } = await agents.insertMany([
    { ...base, mcpServerNames: ['allowed'] },
    { ...base, mcpServerNames: names, mcpServerGrants: [] },
    { ...base, mcpServerNames: ['existing', ...names], mcpServerGrants: [existing] },
    { ...base, mcpServerNames: ['revoked'], mcpServerGrants: [] },
  ]);
  const read = (i: number) => agents.findOne({ _id: insertedIds[i] });
  expect(await migrateAgentMCPGrants(mongoose.connection, { dryRun: true })).toEqual({
    pending: 1,
    repairs: 2,
    updated: 0,
    skipped: 0,
  });
  expect((await read(0))?.mcpServerGrants).toBeUndefined();
  expect((await read(1))?.mcpServerGrants).toEqual([]);
  expect((await read(2))?.mcpServerGrants).toEqual([existing]);

  expect(await migrateAgentMCPGrants(mongoose.connection, { batchSize: 2 })).toEqual({
    pending: 1,
    repairs: 2,
    updated: 3,
    skipped: 0,
  });
  expect((await read(0))?.mcpServerGrants).toEqual([added]);
  expect(await read(1)).toMatchObject({ mcpServerNames: names, mcpServerGrants: [added] });
  expect((await read(2))?.mcpServerGrants).toEqual([existing, added]);
  expect((await read(3))?.mcpServerGrants).toEqual([]);
  expect(await migrateAgentMCPGrants(mongoose.connection)).toEqual({
    pending: 0,
    repairs: 0,
    updated: 0,
    skipped: 0,
  });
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
      repairs: 0,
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

test('does not overwrite a concurrent grant write on an agent being repaired', async () => {
  const db = mongoose.connection.db!;
  const agents = db.collection('agents');
  const author = new mongoose.Types.ObjectId();
  await db.collection('users').insertOne({ _id: author });
  const server = await db.collection('mcpservers').insertOne({ serverName: 'docs' });
  await db.collection('aclentries').insertOne({
    resourceId: server.insertedId,
    resourceType: 'mcpServer',
    principalType: 'public',
    permBits: 1,
  });
  const { insertedId } = await agents.insertOne({
    author,
    mcpServerNames: ['docs'],
    mcpServerGrants: [],
  });
  const newer = [{ name: 'docs', source: 'config' }];
  const original = agents.bulkWrite.bind(agents);
  jest
    .spyOn(mongoose.mongo.Collection.prototype, 'bulkWrite')
    .mockImplementationOnce(async (ops, opts) => {
      await agents.updateOne({ _id: insertedId }, { $set: { mcpServerGrants: newer } });
      return original(ops, opts);
    });
  expect(await migrateAgentMCPGrants(mongoose.connection)).toEqual({
    pending: 0,
    repairs: 1,
    updated: 0,
    skipped: 1,
  });
  expect((await agents.findOne({ _id: insertedId }))?.mcpServerGrants).toEqual(newer);
});
