import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  migrateAgentMCPGrants,
  formatAgentMCPGrantReport,
  warnOnUnmigratedAgentMCPGrants,
} from './agentMCPGrants';
import logger from '~/config/winston';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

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
  jest.clearAllMocks();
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
  expect(
    await migrateAgentMCPGrants(mongoose.connection, { dryRun: true, batchSize: 1 }),
  ).toMatchObject({
    repairs: 0,
    pending: 1,
    updated: 0,
    skipped: 0,
  });
  expect((await agents.findOne({ _id: agent.insertedId }))?.mcpServerGrants).toBeUndefined();
  expect(await migrateAgentMCPGrants(mongoose.connection, { batchSize: 1 })).toMatchObject({
    repairs: 0,
    pending: 1,
    updated: 1,
    skipped: 0,
  });
  const migrated = await agents.findOne({ _id: agent.insertedId });
  expect(migrated).toMatchObject({
    mcpServerNames: names,
    mcpServerGrants: [
      { name: 'owner', source: 'user', dbId: owner.insertedId.toString() },
      { name: 'public', source: 'user', dbId: publicServer.insertedId.toString() },
    ],
  });
  expect(await migrateAgentMCPGrants(mongoose.connection)).toMatchObject({
    repairs: 0,
    pending: 0,
    updated: 0,
    skipped: 0,
  });
  expect(await agents.findOne({ _id: agent.insertedId })).toEqual(migrated);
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
  const migrated = await db.collection('agents').findOne({ _id: agent.insertedId });
  expect(migrated?.mcpServerNames).toEqual(names);
  expect(migrated?.mcpServerGrants.map((grant: { name: string }) => grant.name)).toEqual([
    'group',
    'role',
    'user',
  ]);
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
  expect(await migrateAgentMCPGrants(mongoose.connection, { dryRun: true })).toMatchObject({
    pending: 1,
    repairs: 2,
    updated: 0,
    skipped: 0,
  });
  expect((await read(0))?.mcpServerGrants).toBeUndefined();
  expect((await read(1))?.mcpServerGrants).toEqual([]);
  expect((await read(2))?.mcpServerGrants).toEqual([existing]);

  expect(await migrateAgentMCPGrants(mongoose.connection, { batchSize: 2 })).toMatchObject({
    pending: 1,
    repairs: 2,
    updated: 3,
    skipped: 0,
  });
  expect((await read(0))?.mcpServerGrants).toEqual([added]);
  expect(await read(1)).toMatchObject({ mcpServerNames: names, mcpServerGrants: [added] });
  expect((await read(2))?.mcpServerGrants).toEqual([existing, added]);
  expect((await read(3))?.mcpServerGrants).toEqual([]);
  expect(await migrateAgentMCPGrants(mongoose.connection)).toMatchObject({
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
    expect(await migrateAgentMCPGrants(mongoose.connection)).toMatchObject({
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
  expect(await migrateAgentMCPGrants(mongoose.connection)).toMatchObject({
    pending: 0,
    repairs: 1,
    updated: 0,
    skipped: 1,
  });
  expect((await agents.findOne({ _id: insertedId }))?.mcpServerGrants).toEqual(newer);
});

/** One owner with four agents: a usable server, an unusable one, a name only librechat.yaml or a
 *  deleted server can explain, and all three at once. */
async function seedMixedAgents() {
  const db = mongoose.connection.db!;
  const author = new mongoose.Types.ObjectId();
  await db.collection('users').insertOne({ _id: author, role: 'USER' });
  const usable = await db.collection('mcpservers').insertOne({ serverName: 'usable' });
  const hidden = await db.collection('mcpservers').insertOne({ serverName: 'private' });
  const allow = (resourceId: mongoose.Types.ObjectId) =>
    db.collection('aclentries').insertOne({
      resourceId,
      resourceType: 'mcpServer',
      principalType: 'user',
      principalId: author,
      permBits: 1,
    });
  await allow(usable.insertedId);
  await db.collection('agents').insertMany(
    [['usable'], ['private'], ['yaml'], ['yaml', 'private', 'usable']].map((names, index) => ({
      id: `agent_${index}`,
      author,
      mcpServerNames: names,
    })),
  );
  return { db, privateId: hidden.insertedId, allow };
}

test('reports who gets a grant, who is left without one and which names it cannot judge', async () => {
  const { db } = await seedMixedAgents();
  const expected = {
    pending: 4,
    granted: { count: 2, ids: ['agent_0', 'agent_3'] },
    denied: { count: 2, ids: ['agent_1', 'agent_3'] },
    unknown: { count: 2, ids: ['agent_2', 'agent_3'] },
  };
  const before = await db.collection('agents').find().toArray();
  const preview = await migrateAgentMCPGrants(mongoose.connection, { dryRun: true });
  expect(preview).toMatchObject({ ...expected, updated: 0 });
  expect(await db.collection('agents').find().toArray()).toEqual(before);

  const report = formatAgentMCPGrantReport(preview, { dryRun: true });
  expect(report).toContain('Dry run: nothing was changed. Agents not migrated yet: 4.');
  expect(report).toContain('Agents that get a grant: 2 (agent_0, agent_3)');
  expect(report).toContain('their owner cannot use: 2 (agent_1, agent_3)');
  expect(report).toContain('created in the UI has: 2 (agent_2, agent_3)');
  expect(report).toContain('does not read librechat.yaml');
  /** Names, owners and server addresses stay out of the output. */
  expect(report).not.toMatch(/usable|private/);

  expect(await migrateAgentMCPGrants(mongoose.connection)).toMatchObject({
    ...expected,
    updated: 4,
  });
  const none = await migrateAgentMCPGrants(mongoose.connection, { maxIds: 1 });
  expect(none).toMatchObject({
    pending: 0,
    updated: 0,
    granted: { count: 0, ids: [] },
    denied: { count: 2, ids: ['agent_1'] },
  });
  expect(formatAgentMCPGrantReport(none)).toContain('cannot use: 2 (agent_1, and 1 more)');
  await expect(migrateAgentMCPGrants(mongoose.connection, { maxIds: -1 })).rejects.toThrow(
    RangeError,
  );
});

test('says nothing about problems an instance does not have, and asks for a rerun after a skip', () => {
  const group = { count: 0, ids: [] };
  const result = { pending: 0, repairs: 0, updated: 3, skipped: 0 };
  const groups = { granted: group, denied: group, unknown: group };
  expect(formatAgentMCPGrantReport({ ...result, ...groups }).split('\n')).toEqual([
    'Agents updated: 3.',
    'Agents that get a grant: 0',
    'Agents left with a server their owner cannot use: 0',
    'Agents left with a name that no server created in the UI has: 0',
  ]);
  expect(formatAgentMCPGrantReport({ ...result, ...groups, skipped: 2 })).toContain(
    'not updated: 2. Run it again.',
  );
});

test('a rerun repairs an agent once its owner can use the server', async () => {
  const { db, privateId, allow } = await seedMixedAgents();
  const read = (id: string) => db.collection('agents').findOne({ id });
  await migrateAgentMCPGrants(mongoose.connection);
  expect(await read('agent_1')).toMatchObject({ mcpServerNames: ['private'], mcpServerGrants: [] });

  await allow(privateId);
  expect(await migrateAgentMCPGrants(mongoose.connection)).toMatchObject({
    pending: 0,
    repairs: 2,
    updated: 2,
    denied: { count: 0, ids: [] },
  });
  const added = { name: 'private', source: 'user', dbId: privateId.toString() };
  expect((await read('agent_1'))?.mcpServerGrants).toEqual([added]);
  expect((await read('agent_3'))?.mcpServerGrants).toEqual([
    expect.objectContaining({ name: 'usable' }),
    added,
  ]);
});

describe('warnOnUnmigratedAgentMCPGrants', () => {
  const WARNING = expect.stringContaining('npm run migrate:agent-mcp-grants');

  it('warns until the migration has run, whatever it could grant', async () => {
    await seedMixedAgents();
    await warnOnUnmigratedAgentMCPGrants(mongoose.connection);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(WARNING);

    jest.mocked(logger.warn).mockClear();
    await migrateAgentMCPGrants(mongoose.connection);
    await warnOnUnmigratedAgentMCPGrants(mongoose.connection);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('stays quiet with no agents, or none that use an MCP server', async () => {
    await warnOnUnmigratedAgentMCPGrants(mongoose.connection);
    await mongoose.connection.db!.collection('agents').insertOne({ id: 'a', mcpServerNames: [] });
    await warnOnUnmigratedAgentMCPGrants(mongoose.connection);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('logs a failed check and never throws', async () => {
    const failure = new Error('probe failed');
    const spy = jest.spyOn(mongoose.connection.db!, 'collection').mockImplementationOnce(() => {
      throw failure;
    });
    await expect(warnOnUnmigratedAgentMCPGrants(mongoose.connection)).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), failure);
    spy.mockRestore();
  });
});
