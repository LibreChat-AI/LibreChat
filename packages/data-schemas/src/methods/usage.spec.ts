import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalType, ResourceType, PermissionBits } from 'librechat-data-provider';
import { createAclEntryModel } from '~/models/aclEntry';
import { OWNER_ACL_PERMISSION_BITS } from './aclEntry';
import { tenantStorage } from '~/config/tenantContext';
import { createAgentModel } from '~/models/agent';
import { createSkillModel } from '~/models/skill';
import { createUsageModel } from '~/models/usage';
import { createUsageMethods } from './usage';

let server: MongoMemoryServer;
const model = createUsageModel(mongoose);
const { recordItemUsage, getItemUsage, purgeItemUsage } = createUsageMethods(mongoose);
const item = { tenantId: 'one', kind: 'mcp', itemId: 'server' } as const;
const use = { ...item, secret: 'test-key', userId: 'account-a' };
const now = new Date('2100-01-01T00:00:00Z');
const query = { ...item, days: 7, now } as const;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  await model.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  await model.deleteMany({});
});

it('counts concurrent calls in one row and keeps the latest timestamp on late delivery', async () => {
  const at = new Date(now.getTime() + 1000);
  await Promise.all(
    Array.from({ length: 20 }, (_, i) => recordItemUsage({ ...use, at, failed: i % 2 === 0 })),
  );
  await recordItemUsage({ ...use, at: now });
  expect(await model.countDocuments()).toBe(1);
  expect(await getItemUsage({ ...query, now: at })).toEqual({
    users: 1,
    uses: 21,
    failed: 10,
    lastUsed: at.toISOString(),
    daily: [{ date: '2100-01-01', uses: 21, failed: 10 }],
  });
});

it('counts accounts once across UTC days and excludes expired buckets before TTL cleanup', async () => {
  const previous = new Date(now.getTime() - 1);
  await recordItemUsage({ ...use, at: previous });
  await recordItemUsage({ ...use, at: now });
  await recordItemUsage({ ...use, at: now, userId: 'account-b' });
  expect(await getItemUsage(query)).toMatchObject({
    users: 2,
    uses: 3,
    daily: [
      { date: '2099-12-31', uses: 1 },
      { date: '2100-01-01', uses: 2 },
    ],
  });
  const yesterday = { ...item, start: new Date('2099-12-31'), end: now, now };
  expect(await getItemUsage(yesterday)).toMatchObject({ users: 1, uses: 1 });
  const expiry = new Date('2100-03-31T00:00:00Z');
  expect(await model.findOne({ lastUsed: previous }).lean()).toMatchObject({ expiresAt: expiry });
  expect(await getItemUsage({ ...query, days: 90, now: expiry })).toMatchObject({ uses: 2 });
  expect(await getItemUsage({ ...query, days: 90, now: new Date('2100-04-01') })).toEqual({
    uses: 0,
    users: 0,
    failed: 0,
    lastUsed: null,
    daily: [],
  });
});

it('separates digests, reads and purges across tenants including the tenantless partition', async () => {
  for (const tenantId of ['one', 'two', undefined]) {
    await recordItemUsage({ ...use, tenantId, at: now });
  }
  const rows = await model.find().lean();
  expect(new Set(rows.map((row) => row.actor)).size).toBe(3);
  expect(JSON.stringify(rows)).not.toContain(use.userId);
  await tenantStorage.run({ tenantId: 'two' }, async () => {
    await expect(purgeItemUsage(item)).rejects.toThrow('Invalid item usage scope');
  });
  await purgeItemUsage({ ...item, tenantId: undefined });
  expect((await getItemUsage({ ...query, tenantId: undefined })).uses).toBe(0);
  expect((await getItemUsage(query)).uses).toBe(1);
  expect((await getItemUsage({ ...query, tenantId: 'two' })).uses).toBe(1);
});

it('honors shorter retention before TTL cleanup without extending an existing deadline', async () => {
  await recordItemUsage({ ...use, at: now, retentionDays: 1 });
  await recordItemUsage({ ...use, at: now });
  expect((await getItemUsage(query)).uses).toBe(2);
  const tomorrow = new Date('2100-01-02T00:00:00Z');
  expect((await getItemUsage({ ...query, now: tomorrow })).uses).toBe(0);
  expect(await model.countDocuments({ expiresAt: tomorrow })).toBe(1);
});

it('requires a current direct owner grant, even for the displayed author of a copy', async () => {
  const owner = new mongoose.Types.ObjectId();
  const copy = new mongoose.Types.ObjectId();
  const publisher = new mongoose.Types.ObjectId();
  const skills = createSkillModel(mongoose);
  const grants = createAclEntryModel(mongoose);
  const { resolveUsageItem } = createUsageMethods(mongoose);
  const request = {
    tenantId: 'one',
    configured: [],
    kind: 'skill' as const,
    itemId: String(copy),
    ownerId: String(owner),
  };
  await skills.collection.insertOne({
    _id: copy,
    tenantId: 'one',
    name: 'copy',
    author: publisher,
    marketplace: { listingId: new mongoose.Types.ObjectId() },
  });
  const grant = {
    principalType: PrincipalType.USER,
    resourceType: ResourceType.SKILL,
    resourceId: copy,
    tenantId: 'one',
  };
  await grants.collection.insertMany([
    { ...grant, principalId: publisher, permBits: PermissionBits.VIEW },
    { ...grant, principalId: owner, permBits: OWNER_ACL_PERMISSION_BITS },
  ]);
  expect(await resolveUsageItem(request)).toMatchObject({ name: 'copy' });
  expect(await resolveUsageItem({ ...request, ownerId: String(publisher) })).toBeNull();
  await grants.updateOne({ principalId: owner }, { $set: { expiredAt: new Date(0) } });
  expect(await resolveUsageItem(request)).toBeNull();
  await skills.updateOne({ _id: copy }, { $set: { deletingAt: new Date() } });
  expect(await resolveUsageItem({ ...request, ownerId: undefined })).toBeNull();
});

it('paginates live items, drops removed servers and counts accounts once across each section', async () => {
  const { getUsageComparison, getUsageSections } = createUsageMethods(mongoose);
  const scope = {
    tenantId: 'one',
    configured: ['a', 'b'],
    now,
    start: new Date('2099-12-26'),
    end: new Date('2100-01-02'),
    limit: 1,
  };
  const servers = ['a', 'b', 'b', 'gone', 'gone', 'gone'];
  for (const name of servers) {
    await recordItemUsage({ ...use, itemId: 'config:' + name, at: now });
  }
  await recordItemUsage({
    ...use,
    itemId: 'config:b',
    userId: 'second',
    at: new Date(now.getTime() - 1),
  });
  await recordItemUsage({ ...use, itemId: 'config:a', tenantId: 'two', at: now });
  const agents = createAgentModel(mongoose);
  await agents.collection.insertOne({ tenantId: 'one', id: 'agent_a', name: 'Analyst' });
  await recordItemUsage({ ...use, kind: 'agent', itemId: 'agent_a', at: now, failed: true });
  expect(await getUsageComparison({ ...scope, kind: 'mcp', page: 1 })).toMatchObject({
    items: [{ name: 'b', uses: 3, users: 2 }],
    hasMore: true,
  });
  expect(await getUsageComparison({ ...scope, kind: 'mcp', page: 2 })).toMatchObject({
    items: [{ name: 'a', uses: 1, users: 1 }],
    hasMore: false,
  });
  const result = await getUsageSections(scope);
  expect(result.find((row) => row.kind === 'mcp')).toMatchObject({
    uses: 4,
    users: 2,
    items: [{ name: 'b' }],
    daily: [{ uses: 1 }, { uses: 3 }],
  });
  expect(result.find((row) => row.kind === 'agent')).toMatchObject({
    uses: 1,
    failed: 1,
    items: [{ name: 'Analyst' }],
  });
});

it('keeps the earliest observed enablement across restarts without relying on item activity', async () => {
  const { updateUsageCoverage, getUsageSince } = createUsageMethods(mongoose);
  await updateUsageCoverage('one', now, 7);
  await updateUsageCoverage('one', new Date(now.getTime() + 1000), 7);
  expect(await getUsageSince('one')).toEqual(now);
  expect(await getUsageSince('one', new Date('2100-01-30T12:00:00Z'))).toEqual(
    new Date('2100-01-24T00:00:00Z'),
  );
  expect(await getUsageSince('two')).toBeNull();
  const expanded = new Date('2100-02-01T00:00:00Z');
  await updateUsageCoverage('one', expanded, 90);
  expect(await getUsageSince('one')).toEqual(expanded);
  await updateUsageCoverage('one', expanded, null);
  expect(await getUsageSince('one')).toBeNull();
  const resumed = new Date('2100-03-01T00:00:00Z');
  await updateUsageCoverage('one', resumed, 90);
  expect(await getUsageSince('one')).toEqual(resumed);
});

it('counts one user across batches of active skills without including pending deletions', async () => {
  const { getUsageSections } = createUsageMethods(mongoose);
  const skills = createSkillModel(mongoose);
  const docs = Array.from({ length: 102 }, (_, index) => ({
    _id: new mongoose.Types.ObjectId(),
    tenantId: 'one',
    name: 'skill-' + index,
    ...(index === 0 && { deletingAt: now }),
  }));
  await skills.collection.insertMany(docs);
  await model.collection.insertMany(
    docs.map(({ _id }) => ({
      tenantId: 'one',
      kind: 'skill',
      itemId: String(_id),
      actor: 'digest',
      uses: 1,
      failed: 0,
      lastUsed: now,
      day: now,
      expiresAt: new Date('2100-01-03'),
    })),
  );
  const sections = await getUsageSections({
    tenantId: 'one',
    configured: [],
    now,
    start: now,
    end: new Date('2100-01-02'),
    limit: 1,
  });
  const result = sections.find(({ kind }) => kind === 'skill');
  expect(result).toMatchObject({ users: 1, uses: 101, daily: [{ uses: 101 }] });
  expect(result?.items).toHaveLength(1);
});

it('stops promising coverage when shorter actor retention expires', async () => {
  const { updateUsageCoverage, getUsageSince, recordItemUsage } = createUsageMethods(mongoose);
  const tenantId = 'mixed';
  await updateUsageCoverage(tenantId, now, 90);
  const at = new Date('2100-01-02');
  await recordItemUsage({ ...use, tenantId, at, retentionDays: 7 });
  await updateUsageCoverage(tenantId, at, null);
  await updateUsageCoverage(tenantId, at, 90);
  await recordItemUsage({ ...use, tenantId, at, retentionDays: 7 });
  await updateUsageCoverage(tenantId, new Date('2100-01-05'), 90);
  expect(await getUsageSince(tenantId, new Date('2100-01-08'))).toEqual(at);
  expect(await getUsageSince(tenantId, new Date('2100-01-30'))).toEqual(new Date('2100-01-03'));
});
