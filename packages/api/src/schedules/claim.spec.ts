import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { FileSources } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  LEASE_TTL_MS,
  createModels,
  createMethods,
  tenantStorage,
  withGenerationWrites,
  createFixedScheduleHold,
} from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import { conversationClaimsEnabled, createConversationClaims } from './claim';

const db = new mongoose.Mongoose();
const peer = new mongoose.Mongoose();
let mongo: MongoMemoryServer;
const user = 'owner';
const tenantId = 'tenant';

function acquire(instance: typeof mongoose) {
  const hold = createFixedScheduleHold(instance);
  const claim = createConversationClaims({
    ...createMethods(instance),
    claimFixedScheduleWrite: hold.claim,
  });
  return (conversationId: string, fixed: boolean, tenant = tenantId) =>
    tenantStorage.run({ userId: user, tenantId: tenant }, () =>
      withGenerationWrites(() => claim({ user, conversationId, tenantId: tenant, fixed })),
    );
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  createModels(db);
  createModels(peer);
  const options = { autoIndex: false, autoCreate: false };
  await Promise.all([db.connect(mongo.getUri(), options), peer.connect(mongo.getUri(), options)]);
  // The race targets lease ownership, not the cold unique-index build deadline.
  await db.models.ResourceLock.createIndexes();
  await peer.models.ResourceLock.createIndexes();
});

afterAll(async () => {
  await Promise.all([db.disconnect(), peer.disconnect()]);
  await mongo?.stop();
});

function config(interfaceConfig?: AppConfig['interfaceConfig']): AppConfig {
  return { config: {}, fileStrategy: FileSources.local, imageOutputType: 'png', interfaceConfig };
}

it('keeps fencing off by default and does not use the scheduler stop as a fence switch', () => {
  expect(conversationClaimsEnabled(config())).toBe(false);
  expect(conversationClaimsEnabled(config({ schedules: true }))).toBe(false);
  expect(
    conversationClaimsEnabled(config({ schedules: { fixedDispatch: true, use: false } })),
  ).toBe(true);
});

it.each([true, false])(
  'serializes simultaneous starts through persistence (first request fixed: %s)',
  async (fixed) => {
    const conversation = randomUUID();
    const first = acquire(db);
    const second = acquire(peer);
    const [a, b] = await Promise.allSettled([
      first(conversation, fixed),
      second(conversation, !fixed),
    ]);
    const [winner, rejected, retry] = a.status === 'fulfilled' ? [a, b, second] : [b, a, first];
    if (winner.status !== 'fulfilled') throw new Error('Neither generation acquired the claim');
    try {
      expect(rejected).toMatchObject({ status: 'rejected', reason: { code: 'SERVER_NOT_READY' } });
      const other = await retry(conversation, fixed, 'other-tenant');
      await other.release();
      await expect(retry(conversation, !fixed)).rejects.toMatchObject({ status: 503 });
    } finally {
      await winner.value.release();
    }
    const next = await retry(conversation, !fixed);
    await next.release();
  },
);

it('recovers a crashed holder and ignores its late release', async () => {
  const conversation = randomUUID();
  const first = acquire(db);
  const second = acquire(peer);
  const stale = await first(conversation, false);
  try {
    // Expire the stored lease without relying on a wall-clock sleep or the TTL monitor.
    const key = `chat-generation:${JSON.stringify([tenantId, user, conversation])}`;
    await db.models.ResourceLock.updateOne({ key }, { expiresAt: new Date(0) });
    const current = await second(conversation, true);
    try {
      await stale.release();
      await expect(first(conversation, false)).rejects.toMatchObject({ status: 503 });
    } finally {
      await current.release();
    }
  } finally {
    await stale.release();
  }
});

it('rejects writes from a released generation without affecting another scope', async () => {
  const conversationId = randomUUID();
  const hold = createFixedScheduleHold(db);
  const claim = createConversationClaims({
    ...createMethods(db),
    claimFixedScheduleWrite: hold.claim,
  });
  await tenantStorage.run({ userId: user, tenantId }, () =>
    withGenerationWrites(async () => {
      const current = await claim({ user, conversationId, tenantId, fixed: false });
      await expect(hold.claim({ user, conversationId })).resolves.toBeUndefined();
      await current.release();
      await expect(hold.claim({ user, conversationId })).rejects.toMatchObject({ status: 503 });
      await expect(hold.claim({ user, conversationId: randomUUID() })).resolves.toBeUndefined();
    }),
  );
});

it('keeps the existing fixed hold authoritative after the provider lease drains', async () => {
  const conversationId = randomUUID();
  const first = acquire(db);
  const second = acquire(peer);
  const hold = createFixedScheduleHold(db);
  const fixed = await first(conversationId, true);
  try {
    await tenantStorage.run({ userId: user, tenantId }, async () => {
      await db.models.Conversation.create({ user, conversationId, endpoint: 'agents' });
      expect(await hold.acquire({ user, conversationId }, 'occurrence')).toBe(true);
    });
  } finally {
    await fixed.release();
  }
  await expect(second(conversationId, false)).rejects.toMatchObject({ status: 503 });
  // A fixed resume may acquire a new provider lease without clearing its occurrence hold.
  const resumed = await first(conversationId, true);
  await resumed.release();
});

it('retries a transient renewal error while preserving the current deadline', async () => {
  jest.useFakeTimers();
  const renew = jest.fn().mockRejectedValueOnce(new Error('disconnected')).mockResolvedValue(true);
  const acquire = createConversationClaims({
    acquireResourceLock: async () => true,
    renewResourceLock: renew,
    releaseResourceLock: async () => true,
    claimFixedScheduleWrite: async () => {},
  });
  try {
    await withGenerationWrites(async () => {
      const claim = await acquire({ user, conversationId: randomUUID(), tenantId, fixed: false });
      try {
        await jest.advanceTimersByTimeAsync(LEASE_TTL_MS / 3);
        expect(renew).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(LEASE_TTL_MS / 6);
        expect(renew).toHaveBeenCalledTimes(2);
        await jest.advanceTimersByTimeAsync(LEASE_TTL_MS / 2);
        expect(() => claim.assert()).not.toThrow();
      } finally {
        await claim.release();
      }
    });
  } finally {
    jest.useRealTimers();
  }
});
