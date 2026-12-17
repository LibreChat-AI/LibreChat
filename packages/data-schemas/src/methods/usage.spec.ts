import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { tenantStorage } from '~/config/tenantContext';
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
