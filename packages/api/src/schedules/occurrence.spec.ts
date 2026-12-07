/* eslint jest/no-standalone-expect: ["error", { "additionalTestBlockFunctions": ["testRedis"] }] */
import Redis from 'ioredis';
import { RetentionMode } from 'librechat-data-provider';
import { fixedOccurrenceToken, tenantStorage } from '@librechat/data-schemas';
import { fixedOccurrenceDrained, admitFixedOccurrence, persistFixedOccurrence } from './occurrence';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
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
const input = { ...ref, isNewConversation: false, deliveryKey: 'delivery', agentId: 'agent' };
const req = {
  _isAgentTrigger: true,
  body: {
    agentTrigger: {
      version: 1,
      event: {
        type: 'schedule.occurrence',
        occurredAt: Date.parse(ref.scheduledFor),
        source: { type: 'schedule', id: ref.scheduleId },
      },
    },
  },
};

it('admits only an existing destination enrolled by the verified schedule delivery', async () => {
  const target = jest.fn(async () => true);
  const decline = jest.fn(async () => undefined);
  await expect(
    admitFixedOccurrence({ ...req, _isAgentTrigger: false }, input, target, decline),
  ).resolves.toBeUndefined();
  await expect(
    admitFixedOccurrence(req, { ...input, isNewConversation: true }, target, decline),
  ).resolves.toBeUndefined();
  expect(target).not.toHaveBeenCalled();
  await tenantStorage.run(ref, async () => {
    const occurrence = await admitFixedOccurrence(req, input, target, decline);
    expect(occurrence?.token).toBe(fixedOccurrenceToken(ref));
    await occurrence?.decline();
    expect(decline).toHaveBeenCalledWith(
      {
        ...ref,
        scheduledFor: new Date(ref.scheduledFor),
        deliveryKey: 'delivery',
        creator: expect.any(String),
      },
      fixedOccurrenceToken(ref),
    );
    expect(target).toHaveBeenCalledWith({
      ...ref,
      scheduledFor: new Date(ref.scheduledFor),
      deliveryKey: 'delivery',
      agentId: 'agent',
      creator: expect.any(String),
    });
  });
});

it.each([
  { isTemporary: true },
  { retentionMode: RetentionMode.ALL },
  { retentionMode: RetentionMode.EPHEMERAL },
])('refuses effective expiring retention before acquiring the hold: %j', async (retention) => {
  const admit = jest.fn(async () => true);
  await expect(
    admitFixedOccurrence(req, { ...input, ...retention }, admit, jest.fn()),
  ).rejects.toThrow('Fixed schedule occurrence is unavailable');
  expect(admit).not.toHaveBeenCalled();
});

it('restores writer scope from stored metadata and requires the exact terminal drain', async () => {
  const store = new InMemoryJobStore();
  const fixedScheduleToken = fixedOccurrenceToken(ref);
  const patch = sanitizeJobMetadata({
    scheduleId: ref.scheduleId,
    scheduledFor: ref.scheduledFor,
    fixedScheduleToken,
  });
  const job = await store.createJob(
    ref.conversationId,
    ref.userId,
    ref.conversationId,
    ref.tenantId,
    patch,
  );
  const stored = await store.getJob(ref.conversationId);
  expect(stored?.fixedScheduleToken).toBe(fixedScheduleToken);
  const save = jest.fn(async () => 'saved');
  await expect(
    tenantStorage.run(ref, async () =>
      persistFixedOccurrence(stored ?? undefined, ref.userId, ref.conversationId, save),
    ),
  ).resolves.toBe('saved');
  expect(() =>
    persistFixedOccurrence(stored ?? undefined, ref.userId, ref.conversationId, save),
  ).toThrow();
  expect(fixedOccurrenceDrained(stored, ref)).toBe(false);
  const terminal = { ...job, status: 'complete' as const, providerDrained: true };
  expect(fixedOccurrenceDrained(terminal, ref)).toBe(true);
  expect(fixedOccurrenceDrained({ ...terminal, terminalPersistencePending: true }, ref)).toBe(
    false,
  );
  expect(fixedOccurrenceDrained({ ...terminal, providerDrained: false }, ref)).toBe(false);
  expect(fixedOccurrenceDrained({ ...terminal, tenantId: 'other' }, ref)).toBe(false);
  expect(fixedOccurrenceDrained(null, ref)).toBe(false);
});

const redisEndpoint = process.env.FIXED_SCHEDULE_TEST_REDIS;
const testRedis = redisEndpoint ? it : it.skip;
testRedis('round-trips the occurrence token through the Redis job hash', async () => {
  const redis = new Redis(redisEndpoint!, { maxRetriesPerRequest: 1 });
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
  const redis = new Redis(redisEndpoint!, { maxRetriesPerRequest: 1 });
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
