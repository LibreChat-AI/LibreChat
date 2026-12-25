/* eslint jest/no-standalone-expect: ["error", { "additionalTestBlockFunctions": ["testRedis"] }] */
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { fixedOccurrenceToken } from '@librechat/data-schemas';
import { clearRedisTestPrefix } from '~/stream/__tests__/helpers/redis';
import { RedisJobStore } from '~/stream/implementations/RedisJobStore';
import { sanitizeJobMetadata } from '~/stream/metadata';
import { retainedOutcome } from './types';

const ref = {
  scheduleId: 'schedule',
  scheduledFor: '2026-12-01T00:00:00.000Z',
  userId: 'owner',
  tenantId: 'tenant',
  conversationId: 'conversation',
};

/**
 * The agents integration lane sets REDIS_URI and shares that Redis with every other suite, and the first
 * case reads the global `stream:schedule_reconcile:v1` set whole. Every client therefore carries a key
 * prefix private to this file, and `afterEach` deletes whatever a case wrote, passed or failed.
 */
const REDIS_URI = process.env.REDIS_URI;
const keyPrefix = `occurrence-${randomUUID()}:`;
const testRedis = REDIS_URI ? it : it.skip;
const connect = () => new Redis(REDIS_URI!, { maxRetriesPerRequest: 1, keyPrefix });

afterEach(async () => {
  if (!REDIS_URI) return;
  const redis = connect();
  try {
    await clearRedisTestPrefix(redis, keyPrefix);
  } finally {
    redis.disconnect();
  }
});

testRedis('round-trips the occurrence token through the Redis job hash', async () => {
  const redis = connect();
  const store = new RedisJobStore(redis);
  const conversationId = `fixed-${Date.now()}`;
  const token = fixedOccurrenceToken({ ...ref, conversationId });
  let createdAt: number | undefined;
  try {
    const job = await store.createJob(
      conversationId,
      ref.userId,
      conversationId,
      ref.tenantId,
      sanitizeJobMetadata({
        scheduleId: ref.scheduleId,
        scheduledFor: ref.scheduledFor,
        fixedScheduleToken: token,
        preserveForScheduleReconcile: true,
      }),
    );
    createdAt = job.createdAt;
    expect(await store.getJob(conversationId)).toEqual(
      expect.objectContaining({ fixedScheduleToken: token }),
    );
    expect(await store.getScheduleReconcileJobs(10)).toEqual([
      expect.objectContaining({ streamId: conversationId, fixedScheduleToken: token }),
    ]);
  } finally {
    try {
      if (createdAt != null) await store.deleteJob(conversationId, createdAt);
    } finally {
      redis.disconnect();
    }
  }
});

testRedis('publishes one exact retained resume outcome and its drain together', async () => {
  const redis = connect();
  const store = new RedisJobStore(redis);
  const conversationId = `resume-drain-${Date.now()}`;
  const token = fixedOccurrenceToken({ ...ref, conversationId });
  const stream = `fixed-schedule:${token}`;
  const peer = new RedisJobStore(redis);
  const provider = 'resumed-segment';
  let createdAt: number | undefined;
  try {
    const job = await store.createJob(stream, ref.userId, conversationId, ref.tenantId, {
      ...sanitizeJobMetadata({
        scheduleId: ref.scheduleId,
        scheduledFor: ref.scheduledFor,
        fixedScheduleToken: token,
        preserveForScheduleReconcile: true,
      }),
      providerExecutionId: provider,
    });
    createdAt = job.createdAt;
    expect(await store.beginProviderExecution(stream, createdAt, provider)).toBe(true);
    expect(
      await store.transitionStatus(stream, {
        from: 'running',
        to: 'complete',
        expectCreatedAt: createdAt,
        expectProviderExecutionId: provider,
      }),
    ).toBe(true);
    const error = 'Scheduled run ended with an error response';
    const outcome = { status: 'error' as const, error };
    expect(await peer.getJob(stream)).toMatchObject({ status: 'complete', providerDrained: false });
    expect(
      await store.markProviderExecutionDrained(
        stream,
        createdAt,
        'old-provider',
        undefined,
        outcome,
      ),
    ).toBe(false);
    expect(await peer.getJob(stream)).not.toHaveProperty('scheduleOutcome', 'error');
    expect(
      await store.markProviderExecutionDrained(stream, createdAt, provider, undefined, outcome),
    ).toBe(true);
    expect(
      await store.markProviderExecutionDrained(stream, createdAt, provider, undefined, {
        status: 'success',
      }),
    ).toBe(true);
    const retained = (await peer.getScheduleReconcileJobs(10)).find(
      (row) => row.streamId === stream,
    );
    expect(retained).toMatchObject({
      status: 'complete',
      providerDrained: true,
      scheduleOutcome: 'error',
    });
    expect(retainedOutcome(retained ?? null, 'success')).toEqual(outcome);
  } finally {
    try {
      if (createdAt != null) await store.deleteJob(stream, createdAt);
    } finally {
      redis.disconnect();
    }
  }
});
