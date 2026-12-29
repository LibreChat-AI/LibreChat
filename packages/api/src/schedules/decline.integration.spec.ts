/* eslint jest/expect-expect: ["error", { "assertFunctionNames": ["expect", "expectRefusal", "expectPrivateSettlement", "expectPrivateOwnerLoss"] }] */
/* eslint jest/no-standalone-expect: ["error", { "additionalTestBlockFunctions": ["testRedis"] }] */
import Redis from 'ioredis';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { emptyCheckpoint, INTERRUPT } from '@langchain/langgraph-checkpoint';
import {
  createMethods,
  createMongoCheckpointRepository,
  createModels,
  fixedOccurrenceToken,
  runAsSystem,
  tenantStorage,
} from '@librechat/data-schemas';
import type { FixedScheduleResume } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { RedisOptions } from 'ioredis';
import type { IJobStoreV2, ScheduleProviderOwner } from '~/stream/interfaces/IJobStore';
import {
  admitFixedOccurrence,
  createFixedDrainRecorder,
  getFixedDrainJob,
  getFixedOccurrenceJob,
  loadFixedResumeTarget,
  registerFixedOccurrenceJob,
} from './occurrence';
import { createFixedApprovalResolver, createScheduleResume, FIXED_APPROVAL_HEADER } from './resume';
import { GenerationJobManager, GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { LazyMongoSaver, LIBRECHAT_CHECKPOINT_NAMESPACE_KEY } from '~/agents/checkpointer';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { RedisEventTransport } from '~/stream/implementations/RedisEventTransport';
import { buildToolApprovalPayload } from '~/agents/hitl/__fixtures__/approval';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { clearRedisTestPrefix } from '~/stream/__tests__/helpers/redis';
import { RedisJobStore } from '~/stream/implementations/RedisJobStore';
import { createTestText } from '~/protection/private/keys.helper';
import { buildPendingAction } from '~/agents/hitl/policy';
import { createFixedPauseReferences } from './reference';
import { createFixedDispatchJob } from './dispatch';
import { createSchedulesService } from './service';
import { asTurn } from '~/agents/chat/turn.helper';

const db = new mongoose.Mongoose();
let mongo: MongoMemoryServer;
const methods = createMethods(db);
const tenantId = 'tenant';
/** The generic sentence a resumed chat is told, marked as this host's. */
const markedResumeFailure = '{"type":"host_error","message":"Resume failed"}';
const context = () => ({ userId: new db.Types.ObjectId().toString(), tenantId });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  createModels(db);
  await db.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  await mongoose.connect(mongo.getUri());
  await methods.ensureScheduleIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await db.disconnect();
  await mongo?.stop();
});

async function fixture(owner: ReturnType<typeof context>, slot: number) {
  const scheduledFor = new Date(Date.now() - 180_000);
  const ref = {
    ...owner,
    scheduleId: randomUUID(),
    conversationId: randomUUID(),
    deliveryKey: randomUUID(),
    agentId: 'agent',
    scheduledFor,
  };
  const user = new db.Types.ObjectId(owner.userId);
  await methods.saveConvo(
    { userId: owner.userId },
    { conversationId: ref.conversationId, endpoint: 'agents', agent_id: ref.agentId },
  );
  await methods.createSchedule({
    id: ref.scheduleId,
    user,
    agent_id: ref.agentId,
    name: 'Fixed chat',
    prompt: 'Run',
    cadence: { frequency: 'daily', hour: 8, minute: 0 },
    timezone: 'UTC',
    target: 'fixed',
    targetConversationId: ref.conversationId,
  });
  const reserve = (when: Date, deliveryKey: string) =>
    methods.reserveStartedRun({
      user,
      scheduleId: ref.scheduleId,
      conversationId: ref.conversationId,
      scheduledFor: when,
      firedAt: when,
      deliveryKey,
      capacitySlot: slot,
      configRevision: 0,
      fixedScheduleTarget: ref.conversationId,
    });
  expect(await reserve(scheduledFor, ref.deliveryKey)).not.toHaveProperty('conflict');
  const admit = async () => {
    const occurrence = await admitFixedOccurrence(
      {
        ...asTurn({ triggered: true }),
        body: {
          agentTrigger: {
            version: 1,
            event: {
              type: 'schedule.occurrence',
              occurredAt: scheduledFor.getTime(),
              source: { type: 'schedule', id: ref.scheduleId },
            },
            metadata: { configRevision: 0 },
          },
        },
      },
      { ...ref, isNewConversation: false },
      methods.admitFixedScheduleRun,
      methods.declineFixedScheduleRun,
    );
    if (!occurrence) throw new Error('Missing fixed admission');
    return occurrence;
  };
  return {
    ref,
    admit,
    reserve,
    hold: () =>
      db.models.Conversation.findOne({ conversationId: ref.conversationId })
        .select('+fixedScheduleHold')
        .lean<{ fixedScheduleHold?: string }>(),
    run: () =>
      db.models.ScheduleRun.findOne({ scheduleId: ref.scheduleId, scheduledFor })
        .select('+fixedScheduleTarget +fixedScheduleAdmission')
        .lean(),
  };
}

function manager(store: IJobStoreV2) {
  const jobs = new GenerationJobManagerClass();
  jobs.configure({ jobStore: store, eventTransport: new InMemoryEventTransport() });
  return jobs;
}

async function expectRefusal(store: IJobStoreV2, replay: boolean, slot: number) {
  const owner = context();
  await tenantStorage.run(owner, async () => {
    const f = await fixture(owner, slot);
    const { ref } = f;
    const occurrence = await f.admit();
    const jobs = manager(store);
    try {
      // Admit into Mongo first, then let an unrelated generation win the job CAS.
      const winner = await store.createJob(
        ref.conversationId,
        ref.userId,
        ref.conversationId,
        tenantId,
      );
      expect(await methods.cancelFixedScheduleRun(ref)).toBe(false);
      await methods.declineFixedScheduleRun({ ...ref, creator: randomUUID() }, occurrence.token);
      expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: slot });
      await expect(
        jobs.createJob(ref.conversationId, ref.userId, ref.conversationId, {
          rejectActivePredecessor: true,
          onPredecessorRefused: occurrence.decline,
        }),
      ).rejects.toMatchObject({
        code: 'GENERATION_PREDECESSOR_MISMATCH',
        definiteRefusal: !replay,
      });
      expect(await store.getJob(ref.conversationId)).toMatchObject({
        createdAt: winner.createdAt,
        status: 'running',
      });
      if (replay) {
        expect(await f.hold()).toMatchObject({ fixedScheduleHold: occurrence.token });
        expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: slot });
        return;
      }
      const ended = await f.run();
      expect(ended).toMatchObject({
        status: 'interrupted',
        fixedScheduleAdmission: 'never_started',
      });
      expect(ended).not.toHaveProperty('capacitySlot');
      expect(ended).not.toHaveProperty('fixedScheduleTarget');
      expect(await f.hold()).not.toHaveProperty('fixedScheduleHold');
      await expect(f.admit()).rejects.toThrow('Fixed schedule occurrence is unavailable');
      const next = { ...ref, scheduledFor: new Date(), deliveryKey: randomUUID() };
      expect(await f.reserve(next.scheduledFor, next.deliveryKey)).not.toHaveProperty('conflict');
      expect(await methods.admitFixedScheduleRun({ ...next, configRevision: 0 })).toBe(true);
      await occurrence.decline();
      await methods.releaseDeclinedScheduleHold(ref);
      expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(next) });
    } finally {
      await jobs.destroy();
    }
  });
}

it('releases only the fixed attempt that loses the in-memory generation CAS', async () => {
  await expectRefusal(new InMemoryJobStore(), false, 0);
});

/**
 * The agents integration lane sets REDIS_URI and shares that Redis with every other suite, and these
 * cases read global sets such as `stream:schedule_reconcile:v1` whole. Every client therefore carries a
 * key prefix private to this file, and `afterEach` deletes whatever a Redis case wrote, passed or failed.
 */
const REDIS_URI = process.env.REDIS_URI;
const keyPrefix = `decline-${randomUUID()}:`;
const testRedis = REDIS_URI ? it : it.skip;
let used = false;
const open = (options: RedisOptions = {}) =>
  new Redis(REDIS_URI!, { maxRetriesPerRequest: 0, ...options, keyPrefix });
const connect = (options?: RedisOptions) => {
  used = true;
  return open(options);
};

afterEach(async () => {
  if (!used) return;
  used = false;
  const redis = open();
  try {
    await clearRedisTestPrefix(redis, keyPrefix);
  } finally {
    redis.disconnect();
  }
});

testRedis(
  'uses actual Redis CAS proof only when the write could not have been replayed',
  async () => {
    for (const replay of [false, true]) {
      const redis = connect({ autoResendUnfulfilledCommands: replay });
      try {
        await expectRefusal(new RedisJobStore(redis), replay, replay ? 2 : 1);
      } finally {
        redis.disconnect();
      }
    }
  },
);

testRedis(
  'retries an exact failed private pause projection without publishing false drain',
  async () => {
    const redis = connect();
    const subscriber = redis.duplicate();
    const store = new RedisJobStore(redis);
    const transport = new RedisEventTransport(redis, subscriber);
    const jobs = new GenerationJobManagerClass();
    const owner = context();
    const project = jest.fn(methods.recordFixedSchedulePause);
    jobs.configure({
      jobStore: store,
      eventTransport: transport,
      isRedis: true,
      recordFixedDrain: createFixedDrainRecorder(methods.recordFixedScheduleDrain, {
        getJob: (id) => store.getJob(id),
        recordPause: project,
      }),
    });
    try {
      await tenantStorage.run(owner, async () => {
        const f = await fixture(owner, 24);
        const ref = { ...f.ref, creator: randomUUID(), configRevision: 0 };
        const anchor = randomUUID();
        await methods.saveMessage(
          { userId: owner.userId },
          { conversationId: ref.conversationId, messageId: anchor, text: 'Committed anchor' },
        );
        expect(await methods.admitFixedScheduleRun(ref)).toBe(true);
        const entry = await registerFixedOccurrenceJob(ref, anchor, methods, jobs, {
          initialMetadata: { endpoint: 'agents', agent_id: ref.agentId },
        });
        if (!entry?.initialProviderExecutionId) throw new Error('Missing private job');
        const { streamId, createdAt, initialProviderExecutionId: provider } = entry;
        expect(await jobs.beginProviderExecution(streamId, createdAt, provider)).toBe(true);
        const action = buildPendingAction(buildToolApprovalPayload([]), {
          streamId,
          conversationId: ref.conversationId,
          threadId: ref.conversationId,
          runId: 'run',
          responseMessageId: 'reply',
          ttlMs: 120_000,
        });
        expect(
          await jobs.approvals.pause(streamId, action, {
            expectedCreatedAt: createdAt,
            expectedProviderExecutionId: provider,
            persistencePending: true,
          }),
        ).toBe(true);
        expect(
          await jobs.approvals.finishPausePersistence(
            streamId,
            action.actionId,
            createdAt,
            provider,
          ),
        ).toBe(true);
        project.mockRejectedValueOnce(new Error('Mongo pause write unavailable'));
        await expect(
          jobs.markProviderExecutionDrained(streamId, createdAt, provider),
        ).rejects.toThrow('Mongo pause write unavailable');
        expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: 24 });
        expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(ref) });
        expect((await store.getJob(streamId))?.providerDrained).toBe(false);
        expect(await transport.hasProviderDrain(streamId, createdAt, provider)).toBe(false);

        const peer = new GenerationJobManagerClass();
        const peerRedis = redis.duplicate();
        const peerSubscriber = redis.duplicate();
        peer.configure({
          jobStore: new RedisJobStore(peerRedis),
          eventTransport: new RedisEventTransport(peerRedis, peerSubscriber),
          isRedis: true,
        });
        try {
          expect(await peer.markProviderExecutionDrained(streamId, createdAt, provider)).toBe(
            false,
          );
          expect(await jobs.markProviderExecutionDrained(streamId, createdAt, 'stale')).toBe(false);
          expect(await transport.hasProviderDrain(streamId, createdAt, 'stale')).toBe(false);
          expect(await transport.hasProviderDrain(streamId, createdAt, provider)).toBe(false);
          expect(project).toHaveBeenCalledTimes(1);
        } finally {
          await peer.destroy({ settlementBudgetMs: 0 });
          peerRedis.disconnect();
          peerSubscriber.disconnect();
        }

        await jobs['retryFixedDrains']();
        expect(project).toHaveBeenCalledTimes(2);
        expect(project).toHaveBeenLastCalledWith(
          expect.objectContaining({
            streamId,
            createdAt,
            providerExecutionId: provider,
            actionId: action.actionId,
          }),
        );
        expect(await f.run()).toMatchObject({ status: 'requires_action' });
        expect(await f.run()).not.toHaveProperty('capacitySlot');
        expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(ref) });
        expect(await store.getJob(streamId)).toMatchObject({ providerDrained: true });
        expect(await transport.hasProviderDrain(streamId, createdAt, provider)).toBe(true);
        await jobs['retryFixedDrains']();
        expect(project).toHaveBeenCalledTimes(2);
      });
    } finally {
      await jobs.destroy({ settlementBudgetMs: 0 });
      redis.disconnect();
      subscriber.disconnect();
    }
  },
);

testRedis(
  'retries terminal receipt false and rejection with the exact owner after Redis CAS',
  async () => {
    const redis = connect();
    const subscriber = redis.duplicate();
    const store = new RedisJobStore(redis);
    const transport = new RedisEventTransport(redis, subscriber);
    const jobs = GenerationJobManager;
    const peer = new GenerationJobManagerClass();
    const peerRedis = redis.duplicate();
    const peerSubscriber = redis.duplicate();
    peer.configure({
      jobStore: new RedisJobStore(peerRedis),
      eventTransport: new RedisEventTransport(peerRedis, peerSubscriber),
      isRedis: true,
    });
    const owner = context();
    jobs.configure({ jobStore: store, eventTransport: transport, isRedis: true });
    try {
      await tenantStorage.run(owner, async () => {
        const f = await registration(owner, 30);
        const { ref, anchor, token, streamId } = f;
        const service = lifecycleService();
        const entry = await registerFixedOccurrenceJob(ref, anchor, methods, jobs, {});
        if (!entry?.initialProviderExecutionId) throw new Error('Missing private job');
        const { createdAt, initialProviderExecutionId: provider } = entry;
        expect(await jobs.beginProviderExecution(streamId, createdAt, provider)).toBe(true);
        expect(
          await jobs.completeJob(streamId, undefined, createdAt, {
            expectedProviderExecutionId: provider,
          }),
        ).toBe(true);
        const receipt = jest
          .spyOn(transport, 'recordProviderDrain')
          .mockResolvedValueOnce(false)
          .mockRejectedValueOnce(new Error('Redis receipt unavailable'));
        const finish = {
          scheduleId: ref.scheduleId,
          scheduledFor: ref.scheduledFor,
          conversationId: ref.conversationId,
          streamId,
          jobCreatedAt: createdAt,
          providerExecutionId: provider,
          status: 'interrupted' as const,
          error: 'Tool call limit reached',
        };
        await expect(
          jobs.markProviderExecutionDrained(streamId, createdAt, provider, undefined, {
            status: finish.status,
            error: finish.error,
          }),
        ).rejects.toThrow('Fixed schedule provider drain receipt was not recorded');
        expect(await store.getJob(streamId)).toMatchObject({
          status: 'complete',
          providerDrained: true,
          scheduleOutcome: finish.status,
          scheduleOutcomeError: finish.error,
        });
        await expect(
          peer.markProviderExecutionDrained(streamId, createdAt, provider),
        ).resolves.toBe(false);
        await expect(jobs.markProviderExecutionDrained(streamId, createdAt, 'stale')).resolves.toBe(
          false,
        );
        await expect(
          jobs.markProviderExecutionDrained(streamId, createdAt - 1, provider),
        ).resolves.toBe(false);
        expect(receipt).toHaveBeenCalledTimes(1);
        await expect(service.recordScheduleOutcome(finish)).resolves.toBe(false);
        await jobs['retryFixedDrains']();
        expect(receipt).toHaveBeenCalledTimes(2);
        expect(await transport.hasProviderDrain(streamId, createdAt, provider)).toBe(false);
        await expect(runAsSystem(() => service.reconcileRetainedJobs())).resolves.toBeGreaterThan(
          0,
        );
        expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: 30 });
        expect(await f.hold()).toMatchObject({ fixedScheduleHold: token });
        await jobs['retryFixedDrains']();
        expect(receipt).toHaveBeenCalledTimes(3);
        expect(receipt).toHaveBeenLastCalledWith(streamId, createdAt, provider);
        expect(await transport.hasProviderDrain(streamId, createdAt, provider)).toBe(true);
        await jobs['retryFixedDrains']();
        expect(receipt).toHaveBeenCalledTimes(3);
        await expect(runAsSystem(() => service.reconcileRetainedJobs())).resolves.toBeGreaterThan(
          0,
        );
        expect(await f.run()).toMatchObject({ status: finish.status, bookkept: true });
        expect(await f.hold()).not.toHaveProperty('fixedScheduleHold');
      });
    } finally {
      await jobs.destroy({ settlementBudgetMs: 0 });
      await peer.destroy({ settlementBudgetMs: 0 });
      peerRedis.disconnect();
      peerSubscriber.disconnect();
      redis.disconnect();
      subscriber.disconnect();
    }
  },
);

it('retains admission after an applied create loses its reply', async () => {
  const owner = context();
  await tenantStorage.run(owner, async () => {
    const f = await fixture(owner, 3);
    const occurrence = await f.admit();
    const store = new InMemoryJobStore();
    const jobs = manager(store);
    const create = store.createJob.bind(store);
    const timeout = new Error('Timed out after write');
    jest.spyOn(store, 'createJob').mockImplementationOnce(async (...args) => {
      await create(...args);
      // Simulate an unreadable store during the manager's lost-reply recovery.
      jest.spyOn(store, 'getJob').mockResolvedValueOnce(null);
      throw timeout;
    });
    try {
      await expect(
        jobs.createJob(f.ref.conversationId, f.ref.userId, f.ref.conversationId, {
          rejectActivePredecessor: true,
          onPredecessorRefused: occurrence.decline,
          initialMetadata: {
            scheduleId: f.ref.scheduleId,
            scheduledFor: f.ref.scheduledFor.toISOString(),
            fixedScheduleToken: occurrence.token,
          },
        }),
      ).rejects.toBe(timeout);
      expect(await store.getJob(f.ref.conversationId)).toMatchObject({
        fixedScheduleToken: occurrence.token,
      });
      expect(await f.hold()).toMatchObject({ fixedScheduleHold: occurrence.token });
      expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: 3 });
    } finally {
      await jobs.destroy();
    }
  });
});

it('replays an acknowledged decline across a lost Mongo reply without looking at the job store', async () => {
  const owner = context();
  await tenantStorage.run(owner, async () => {
    const f = await fixture(owner, 4);
    const occurrence = await f.admit();
    const model = db.models.ScheduleRun;
    const update = model.updateOne.bind(model);
    const timeout = new Error('Lost decline acknowledgement');
    jest.spyOn(model, 'updateOne').mockImplementationOnce((...args) => {
      const query = update(...args);
      const exec = query.exec.bind(query);
      jest.spyOn(query, 'exec').mockImplementationOnce(async () => {
        await exec();
        throw timeout;
      });
      return query;
    });
    await expect(occurrence.decline()).rejects.toBe(timeout);
    expect(await f.hold()).toMatchObject({ fixedScheduleHold: occurrence.token });
    expect(await f.run()).not.toHaveProperty('capacitySlot');
    await runAsSystem(async () => {
      const pending = await methods.getScheduleHoldsForRelease(new Date(), 50);
      expect(pending).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            scheduleId: f.ref.scheduleId,
            fixedScheduleAdmission: 'never_started',
          }),
        ]),
      );
      await methods.releaseDeclinedScheduleHold({ ...f.ref, tenantId: 'other' });
      await methods.releaseDeclinedScheduleHold({ ...f.ref, deliveryKey: 'other' });
      await methods.releaseDeclinedScheduleHold({ ...f.ref, userId: context().userId });
    });
    expect(await f.hold()).toMatchObject({ fixedScheduleHold: occurrence.token });
    await runAsSystem(() => methods.releaseDeclinedScheduleHold(f.ref));
    expect(await f.hold()).not.toHaveProperty('fixedScheduleHold');
    expect(await f.run()).toHaveProperty('settledAt', expect.any(Date));
  });
});

async function registration(owner: ReturnType<typeof context>, slot: number) {
  const f = await fixture(owner, slot);
  const ref = { ...f.ref, creator: randomUUID(), configRevision: 0 };
  const anchor = randomUUID();
  const token = fixedOccurrenceToken(ref);
  const streamId = `fixed-schedule:${token}`;
  await methods.saveMessage(
    { userId: owner.userId },
    { conversationId: ref.conversationId, messageId: anchor, text: 'Committed anchor' },
  );
  expect(await methods.admitFixedScheduleRun(ref)).toBe(true);
  return { ...f, ref, anchor, token, streamId };
}

testRedis('declines only the foreground attempt whose post-admission read failed', async () => {
  const redis = connect();
  const store = new RedisJobStore(redis);
  const jobs = manager(store);
  const owner = context();
  try {
    await tenantStorage.run(owner, async () => {
      const f = await fixture(owner, 35);
      const ref = { ...f.ref, anchor: randomUUID(), configRevision: 0 };
      const read = store.getJob.bind(store);
      jest
        .spyOn(store, 'getJob')
        .mockImplementationOnce(read)
        .mockRejectedValueOnce(new Error('Foreground read unavailable'));
      const create = jest.spyOn(store, 'createJob');
      const admit = jest.fn(methods.admitFixedScheduleRun);
      const decline = jest.fn(methods.declineFixedScheduleRun);
      const registry = {
        ...methods,
        admitFixedScheduleRun: admit,
        declineFixedScheduleRun: decline,
      };
      const dispatch = () =>
        createFixedDispatchJob(
          ref,
          {},
          {
            agentId: ref.agentId,
            parentMessageId: ref.anchor,
            isTemporary: false,
          },
          registry,
          jobs,
        );
      await expect(dispatch()).rejects.toMatchObject({ code: 'SERVER_NOT_READY' });
      expect(create).not.toHaveBeenCalled();
      expect(decline).toHaveBeenCalledTimes(1);
      expect(decline).toHaveBeenCalledWith(admit.mock.calls[0][0], fixedOccurrenceToken(ref));
      expect(await f.run()).toMatchObject({
        status: 'interrupted',
        fixedScheduleAdmission: 'never_started',
      });
      expect(await f.run()).not.toHaveProperty('capacitySlot');
      expect(await f.hold()).not.toHaveProperty('fixedScheduleHold');

      const next = {
        ...ref,
        scheduledFor: new Date(),
        deliveryKey: randomUUID(),
        creator: randomUUID(),
      };
      expect(await f.reserve(next.scheduledFor, next.deliveryKey)).not.toHaveProperty('conflict');
      expect(await methods.admitFixedScheduleRun(next)).toBe(true);
      await expect(dispatch()).rejects.toMatchObject({ code: 'SERVER_NOT_READY' });
      await expect(methods.declineFixedScheduleRun(...decline.mock.calls[0])).resolves.toBe(false);
      expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(next) });
      expect(create).not.toHaveBeenCalled();
    });
  } finally {
    await jobs.destroy({ settlementBudgetMs: 0 });
    redis.disconnect();
  }
});

testRedis(
  'uses exact post-commit refusal proof and retains unconfirmed or started epochs',
  async () => {
    const redis = connect();
    try {
      for (const [failure, slot] of [
        ['shutdown', 36],
        ['read', 37],
        ['unknown', 38],
        ['started', 39],
        ['default', 40],
        ['stale', 41],
        ['abort-subscription', 42],
        ['abort-subscription-proof-unavailable', 43],
      ] as const) {
        const store = new RedisJobStore(redis);
        const transport = new RedisEventTransport(redis, redis.duplicate());
        const jobs = new GenerationJobManagerClass();
        jobs.configure({ jobStore: store, eventTransport: transport, isRedis: true });
        const owner = context();
        try {
          await tenantStorage.run(owner, async () => {
            const f = await registration(owner, slot);
            const { ref, anchor, token, streamId } = f;
            const create = store.createJob.bind(store);
            const write = jest.spyOn(store, 'createJob').mockImplementationOnce(async (...args) => {
              const job = await create(...args);
              if (failure === 'shutdown') jobs.prepareForShutdown();
              return job;
            });
            const decline = jest.fn(methods.declineFixedScheduleRun);
            const bind = jest.fn(methods.bindFixedScheduleJob);
            const registry = {
              ...methods,
              declineFixedScheduleRun: decline,
              bindFixedScheduleJob: bind,
            };
            const admissionCheck = jest
              .fn(async () => true)
              .mockImplementationOnce(async () => true)
              .mockImplementationOnce(async () => {
                if (failure === 'default' || failure.startsWith('abort-subscription')) return true;
                if (failure === 'started') {
                  const current = await store.getJob(streamId);
                  expect(current?.providerExecutionId).toBeDefined();
                  expect(
                    await store.beginProviderExecution(
                      streamId,
                      current!.createdAt,
                      current!.providerExecutionId!,
                    ),
                  ).toBe(true);
                }
                throw new Error('Admission read unavailable');
              });
            if (failure.startsWith('abort-subscription')) {
              jest
                .spyOn(transport, 'onAbort')
                .mockRejectedValueOnce(new Error('Abort subscription unavailable'));
            }
            if (
              failure === 'unknown' ||
              failure === 'stale' ||
              failure === 'abort-subscription-proof-unavailable'
            ) {
              const read = store.getJob.bind(store);
              const mark = jobs.markProviderExecutionDrained.bind(jobs);
              jest
                .spyOn(jobs, 'markProviderExecutionDrained')
                .mockImplementationOnce(async (...args) => {
                  const marked = await mark(...args);
                  if (failure !== 'stale') {
                    jest
                      .spyOn(store, 'getJob')
                      .mockRejectedValueOnce(new Error('Confirmation unavailable'))
                      .mockImplementation(read);
                  } else {
                    await store.updateJob(
                      streamId,
                      { preserveForScheduleReconcile: false },
                      args[1],
                    );
                    await create(streamId, ref.userId, ref.conversationId, ref.tenantId, {
                      preserveForScheduleReconcile: true,
                    });
                  }
                  return marked;
                });
            }
            const result = registerFixedOccurrenceJob(ref, anchor, registry, jobs, {
              admissionCheck,
            });
            if (failure === 'default') {
              await expect(result).resolves.toMatchObject({ streamId, job: { status: 'running' } });
              expect(bind).toHaveBeenCalledTimes(1);
            } else {
              let message = 'Generation admission could not be verified';
              if (failure === 'shutdown') message = 'Generation job manager is shutting down';
              if (failure.startsWith('abort-subscription'))
                message = 'Abort subscription unavailable';
              await expect(result).rejects.toThrow(message);
              expect(bind).not.toHaveBeenCalled();
            }
            expect(write).toHaveBeenCalledTimes(1);
            const job = await store.getJob(streamId);
            if (failure === 'stale') {
              const committed = await write.mock.results[0].value;
              expect(job?.createdAt).toBeGreaterThan(committed.createdAt);
              expect(job).toMatchObject({ status: 'running', preserveForScheduleReconcile: true });
            } else {
              expect(job).toMatchObject({
                status: failure === 'default' ? 'running' : 'error',
                fixedScheduleToken: token,
              });
            }
            if (failure === 'shutdown' || failure === 'read' || failure === 'abort-subscription') {
              expect(decline).toHaveBeenCalledTimes(1);
              expect(decline).toHaveBeenCalledWith(ref, token, anchor);
              expect(job).not.toHaveProperty('providerExecutionStartedId', expect.anything());
              expect(job).toMatchObject({
                providerDrained: true,
                preserveForScheduleReconcile: false,
              });
              expect(
                await store.beginProviderExecution(
                  streamId,
                  job!.createdAt,
                  job!.providerExecutionId!,
                ),
              ).toBe(false);
              expect(await f.run()).toMatchObject({
                status: 'interrupted',
                fixedScheduleAdmission: 'never_started',
              });
              expect(await f.hold()).not.toHaveProperty('fixedScheduleHold');
              const next = {
                ...ref,
                scheduledFor: new Date(),
                deliveryKey: randomUUID(),
                creator: randomUUID(),
              };
              expect(await f.reserve(next.scheduledFor, next.deliveryKey)).not.toHaveProperty(
                'conflict',
              );
              expect(await methods.admitFixedScheduleRun(next)).toBe(true);
              await expect(methods.declineFixedScheduleRun(...decline.mock.calls[0])).resolves.toBe(
                false,
              );
              expect(await f.hold()).toMatchObject({
                fixedScheduleHold: fixedOccurrenceToken(next),
              });
            } else {
              expect(decline).not.toHaveBeenCalled();
              expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: slot });
              expect(await f.hold()).toMatchObject({ fixedScheduleHold: token });
            }
          });
        } finally {
          await jobs.destroy({ settlementBudgetMs: 0 });
          jest.restoreAllMocks();
        }
      }
    } finally {
      redis.disconnect();
    }
  },
);

it.each([
  ['guard', 28],
  ['shutdown', 31],
  ['predecessor', 32],
] as const)(
  'cleans up only the exact private creator after a definite %s refusal',
  async (failure, slot) => {
    const owner = context();
    await tenantStorage.run(owner, async () => {
      const f = await registration(owner, slot);
      const { ref, anchor, token, streamId } = f;
      const store = new InMemoryJobStore();
      const jobs = manager(store);
      const create = jest.spyOn(store, 'createJob');
      try {
        if (failure === 'shutdown') jobs.prepareForShutdown();
        if (failure === 'predecessor') {
          await store.createJob(streamId, ref.userId, ref.conversationId, tenantId);
          create.mockClear();
        }
        const decline = jest.fn(
          async (...args: Parameters<typeof methods.declineFixedScheduleRun>) => {
            await methods.declineFixedScheduleRun({ ...ref, creator: randomUUID() }, token, anchor);
            await methods.declineFixedScheduleRun(ref, token, randomUUID());
            await methods.declineFixedScheduleRun(ref, token);
            expect(await f.hold()).toMatchObject({ fixedScheduleHold: token });
            expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: slot });
            return methods.declineFixedScheduleRun(...args);
          },
        );
        const error = {
          guard: 'Generation admission could not be verified',
          shutdown: 'Generation job manager is shutting down',
          predecessor: 'Generation predecessor changed before creation',
        }[failure];
        await expect(
          registerFixedOccurrenceJob(
            ref,
            anchor,
            { ...methods, declineFixedScheduleRun: decline },
            jobs,
            {
              admissionCheck: async () => {
                throw new Error('Guard lookup failed');
              },
              ...(failure === 'predecessor' && { admissionCheck: async () => true }),
            },
          ),
        ).rejects.toThrow(error);
        expect(create).toHaveBeenCalledTimes(failure === 'predecessor' ? 1 : 0);
        expect(decline).toHaveBeenCalledTimes(1);
        expect(await f.run()).toMatchObject({
          status: 'interrupted',
          fixedScheduleAdmission: 'never_started',
        });
        expect(await f.run()).not.toHaveProperty('capacitySlot');
        expect(await f.hold()).not.toHaveProperty('fixedScheduleHold');
        await expect(registerFixedOccurrenceJob(ref, anchor, methods, jobs)).resolves.toBeNull();
        const next = {
          ...ref,
          scheduledFor: new Date(),
          deliveryKey: randomUUID(),
          creator: randomUUID(),
        };
        expect(await f.reserve(next.scheduledFor, next.deliveryKey)).not.toHaveProperty('conflict');
        expect(await methods.admitFixedScheduleRun(next)).toBe(true);
        await methods.declineFixedScheduleRun(ref, token, anchor);
        await methods.releaseDeclinedScheduleHold(ref);
        expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(next) });
      } finally {
        await jobs.destroy({ settlementBudgetMs: 0 });
      }
    });
  },
);

it.each([
  ['absent', 29],
  ['unconfirmed', 33],
  ['confirmed', 34],
] as const)('handles a %s private create after a lost store reply', async (state, slot) => {
  const owner = context();
  await tenantStorage.run(owner, async () => {
    const f = await registration(owner, slot);
    const { ref, anchor, token, streamId } = f;
    const store = new InMemoryJobStore();
    const jobs = manager(store);
    const create = store.createJob.bind(store);
    const timeout = new Error('Lost create reply');
    const decline = jest.fn(methods.declineFixedScheduleRun);
    const bind = jest.fn(methods.bindFixedScheduleJob).mockImplementationOnce(async (...args) => {
      await methods.bindFixedScheduleJob(...args);
      throw new Error('Lost bind reply');
    });
    const registry = { ...methods, declineFixedScheduleRun: decline, bindFixedScheduleJob: bind };
    const write = jest.spyOn(store, 'createJob').mockImplementationOnce(async (...args) => {
      if (state !== 'absent') await create(...args);
      if (state === 'unconfirmed') jest.spyOn(store, 'getJob').mockResolvedValueOnce(null);
      throw timeout;
    });
    try {
      const result = registerFixedOccurrenceJob(ref, anchor, registry, jobs, {});
      if (state === 'confirmed') {
        await expect(result).resolves.toMatchObject({ streamId, createdAt: expect.any(Number) });
        expect(bind).toHaveBeenCalledTimes(2);
        expect(bind.mock.calls[0]).toEqual(bind.mock.calls[1]);
        await expect(
          registerFixedOccurrenceJob(ref, anchor, registry, jobs),
        ).resolves.toMatchObject({ streamId });
      } else {
        await expect(result).rejects.toBe(timeout);
        expect(bind).not.toHaveBeenCalled();
        await expect(registerFixedOccurrenceJob(ref, anchor, registry, jobs)).resolves.toBeNull();
        await expect(methods.cancelFixedScheduleRun(ref)).resolves.toBe(false);
        if (state === 'absent') await expect(store.getJob(streamId)).resolves.toBeNull();
        else
          await expect(store.getJob(streamId)).resolves.toMatchObject({
            fixedScheduleToken: token,
          });
      }
      expect(write).toHaveBeenCalledTimes(1);
      expect(decline).not.toHaveBeenCalled();
      expect(await f.hold()).toMatchObject({ fixedScheduleHold: token });
    } finally {
      await jobs.destroy({ settlementBudgetMs: 0 });
    }
  });
});

it('binds one private job and checkpoint to the admitted occurrence and committed anchor', async () => {
  const owner = context();
  await tenantStorage.run(owner, async () => {
    const f = await fixture(owner, 5);
    const ref = { ...f.ref, creator: randomUUID(), configRevision: 0 };
    const anchor = randomUUID();
    const unfinished = randomUUID();
    const alternate = randomUUID();
    for (const messageId of [anchor, unfinished, alternate]) {
      await methods.saveMessage(
        { userId: owner.userId },
        {
          conversationId: ref.conversationId,
          messageId,
          text: 'Stored response',
          unfinished: messageId === unfinished,
        },
      );
    }
    const store = new InMemoryJobStore();
    const jobs = manager(store);
    try {
      expect(await registerFixedOccurrenceJob(ref, anchor, methods, jobs)).toBeNull();
      expect(await methods.admitFixedScheduleRun(ref)).toBe(true);
      expect(await registerFixedOccurrenceJob(ref, unfinished, methods, jobs)).toBeNull();
      expect(await registerFixedOccurrenceJob(ref, randomUUID(), methods, jobs)).toBeNull();
      expect(
        await registerFixedOccurrenceJob({ ...ref, creator: randomUUID() }, anchor, methods, jobs),
      ).toBeNull();
      const foreground = await store.createJob(
        ref.conversationId,
        ref.userId,
        ref.conversationId,
        tenantId,
      );
      const entry = await registerFixedOccurrenceJob(ref, anchor, methods, jobs);
      if (!entry) throw new Error('Missing registered job');
      expect(entry.streamId).not.toBe(ref.conversationId);
      expect(entry.checkpointNamespace).not.toBe(foreground.checkpointNamespace);
      expect(await registerFixedOccurrenceJob(ref, anchor, methods, jobs)).toEqual(entry);
      expect(await registerFixedOccurrenceJob(ref, alternate, methods, jobs)).toBeNull();
      expect(await methods.getFixedScheduleJob({ ...ref, deliveryKey: randomUUID() })).toBeNull();
      expect(
        await methods.bindFixedScheduleJob(ref, { ...entry, checkpointNamespace: 'replacement' }),
      ).toBe(false);
      expect(await f.run()).not.toHaveProperty('fixedJob');

      const job = await getFixedOccurrenceJob(ref, methods, store);
      expect(job).toMatchObject({
        streamId: entry.streamId,
        conversationId: ref.conversationId,
        createdAt: entry.createdAt,
        checkpointNamespace: entry.checkpointNamespace,
      });
      expect(
        await store.transitionStatus(entry.streamId, {
          from: 'running',
          to: 'requires_action',
          expectCreatedAt: entry.createdAt,
        }),
      ).toBe(true);
      const paused = await getFixedOccurrenceJob(ref, methods, store);
      expect(paused).toMatchObject({
        status: 'requires_action',
        checkpointNamespace: entry.checkpointNamespace,
      });
      expect(
        await store.transitionStatus(entry.streamId, {
          from: 'requires_action',
          to: 'running',
          expectCreatedAt: entry.createdAt,
        }),
      ).toBe(true);
      expect(await getFixedOccurrenceJob(ref, methods, store)).toMatchObject({
        status: 'running',
        checkpointNamespace: entry.checkpointNamespace,
      });
      const stopped = await jobs.abortJob(entry.streamId, { expectedCreatedAt: entry.createdAt });
      expect(stopped.success).toBe(true);
      expect(await store.getJob(ref.conversationId)).toMatchObject({
        createdAt: foreground.createdAt,
        status: 'running',
      });
      await store.deleteJob(entry.streamId, entry.createdAt);
      expect(await getFixedOccurrenceJob(ref, methods, store)).toBeNull();
      expect(await registerFixedOccurrenceJob(ref, anchor, methods, jobs)).toBeNull();
      expect(await methods.cancelFixedScheduleRun(ref)).toBe(false);
      await methods.recordRunOutcome({
        scheduleId: ref.scheduleId,
        scheduledFor: ref.scheduledFor,
        status: 'interrupted',
        autoDisableAfterFailures: 3,
      });
      expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: 5 });
      expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(ref) });
    } finally {
      await jobs.destroy();
    }
  });
});

type Outcome =
  | 'success'
  | 'interrupted'
  | 'missing'
  | 'certified'
  | 'refused-resume'
  | 'racing-resume'
  | 'refused-create';
async function expectPrivateSettlement(outcome: Outcome, redis?: Redis) {
  const owner = context();
  await tenantStorage.run(owner, async () => {
    const slots: Partial<Record<Outcome, number>> = {
      missing: 8,
      'refused-resume': 44,
      'racing-resume': 45,
      'refused-create': 46,
    };
    const slot = slots[outcome] ?? 6;
    const f = await fixture(owner, slot);
    const ref = { ...f.ref, creator: randomUUID(), configRevision: 0 };
    const anchor = randomUUID();
    await methods.saveMessage(
      { userId: owner.userId },
      { conversationId: ref.conversationId, messageId: anchor, text: 'Committed anchor' },
    );
    const store = redis ? new RedisJobStore(redis) : new InMemoryJobStore();
    const subscriber = redis?.duplicate();
    const record = jest.fn(methods.recordFixedSchedulePause);
    const recorder = createFixedDrainRecorder(methods.recordFixedScheduleDrain, {
      getJob: (id) => store.getJob(id),
      recordPause: record,
    });
    const jobs = GenerationJobManager;
    const service = createSchedulesService({
      methods: {
        ...methods,
        getRoleByName: async () => null,
        getFiles: async () => [],
        extendFilesTTL: async () => 0,
        releaseSettledScheduleHold: (...args) => methods.releaseSettledScheduleHold(...args),
      },
      preflightMCP: async () => [],
      getAppConfig: async () => undefined,
      findUserById: async () => null,
      findBalance: async () => null,
      upsertBalance: async () => null,
      initializeNullBalance: async () => null,
      resolveAgentFireAccess: async () => 'ok',
      getChatProjectGrant: async () => null,
      isUserDeleting: async () => false,
      enqueueAgentTrigger: async () => undefined,
      getTriggerDelivery: async () => null,
    });
    jobs.configure({
      jobStore: store,
      eventTransport:
        redis && subscriber
          ? new RedisEventTransport(redis, subscriber)
          : new InMemoryEventTransport(),
      isRedis: !!redis,
      recordFixedDrain: recorder,
    });
    try {
      expect(await methods.admitFixedScheduleRun(ref)).toBe(true);
      const entry = await registerFixedOccurrenceJob(
        ref,
        anchor,
        methods,
        jobs,
        redis ? { initialMetadata: { endpoint: 'agents', agent_id: ref.agentId } } : undefined,
      );
      if (!entry) throw new Error('Missing registered job');
      const { streamId, createdAt, checkpointNamespace } = entry;
      await jobs.updateMetadata(streamId, { endpoint: 'agents', agent_id: ref.agentId }, createdAt);
      const job = await store.getJob(streamId);
      const provider = job?.providerExecutionId;
      if (!provider) throw new Error('Missing provider identity');
      if (outcome === 'refused-create') {
        jobs.prepareForShutdown();
        expect(await jobs.beginProviderExecution(streamId, createdAt, provider)).toBe(false);
        expect(await jobs.markProviderExecutionDrained(streamId, createdAt, provider)).toBe(false);
        expect(await jobs.completeJob(streamId, 'Initialization failed', createdAt)).toBe(true);
        await expect(runAsSystem(() => service.reconcileRetainedJobs())).resolves.toBeGreaterThan(
          0,
        );
        expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: slot });
        expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(ref) });
        expect(await jobs.markProviderExecutionDrained(streamId, createdAt, provider)).toBe(true);
        await expect(getFixedDrainJob(ref, methods, store)).resolves.toMatchObject({
          createdAt,
          providerExecutionId: provider,
        });
        await expect(runAsSystem(() => service.reconcileRetainedJobs())).resolves.toBeGreaterThan(
          0,
        );
        expect(await f.run()).toMatchObject({ status: 'error', bookkept: true });
        expect(await f.run()).not.toHaveProperty('capacitySlot');
        expect(await f.hold()).not.toHaveProperty('fixedScheduleHold');
        return;
      }
      expect(await jobs.beginProviderExecution(streamId, createdAt, provider)).toBe(true);
      const action = buildPendingAction(
        buildToolApprovalPayload([{ name: 'read', arguments: {}, tool_call_id: 'tool' }]),
        {
          streamId,
          conversationId: ref.conversationId,
          threadId: ref.conversationId,
          runId: 'run',
          responseMessageId: 'reply',
          ttlMs: 60_000,
        },
      );
      expect(
        await jobs.approvals.pause(streamId, action, {
          persistencePending: true,
          expectedCreatedAt: createdAt,
          expectedProviderExecutionId: provider,
        }),
      ).toBe(true);
      const pending = await store.getJob(streamId);
      if (!pending) throw new Error('Missing pending job');
      await recorder(pending, true);
      expect(record).not.toHaveBeenCalled();
      expect(
        await jobs.approvals.finishPausePersistence(streamId, action.actionId, createdAt, provider),
      ).toBe(true);
      const live = await store.getJob(streamId);
      if (!live) throw new Error('Missing live job');
      for (const stale of [
        { ...live, createdAt: createdAt - 1 },
        { ...live, providerExecutionId: 'old', providerExecutionStartedId: 'old' },
        { ...live, pendingActionId: 'old', pendingAction: { ...action, actionId: 'old' } },
        { ...live, pendingAction: { ...action, conversationId: 'foreign' } },
        { ...live, pendingAction: { ...action, threadId: 'foreign' } },
      ]) {
        await recorder(stale, true);
      }
      expect(record).not.toHaveBeenCalled();
      const proof = {
        scheduleId: ref.scheduleId,
        scheduledFor: ref.scheduledFor,
        userId: ref.userId,
        tenantId: ref.tenantId,
        conversationId: ref.conversationId,
        streamId,
        createdAt,
        checkpointNamespace,
        providerExecutionId: provider,
        actionId: action.actionId,
      };
      for (const foreign of [
        { ...proof, streamId: ref.conversationId },
        { ...proof, createdAt: createdAt + 1 },
        { ...proof, checkpointNamespace: 'foreign' },
        { ...proof, tenantId: 'foreign' },
        { ...proof, userId: context().userId },
        { ...proof, scheduledFor: new Date(ref.scheduledFor.getTime() + 1) },
      ]) {
        expect(await methods.recordFixedSchedulePause(foreign)).toBe(false);
      }
      await methods.recordRunOutcome({
        scheduleId: ref.scheduleId,
        scheduledFor: ref.scheduledFor,
        status: 'requires_action',
        autoDisableAfterFailures: 3,
      });
      expect(await methods.recordFixedScheduleDrain(proof, 'paused')).toBe(false);
      expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: slot });
      expect(await jobs.markProviderExecutionDrained(streamId, createdAt, provider)).toBe(true);
      expect(record).toHaveBeenCalledTimes(1);
      const paused = await db.models.ScheduleRun.findOne({ scheduleId: ref.scheduleId })
        .select('+fixedJob +fixedPausedDrainExecution +checkpointNamespace')
        .lean();
      expect(paused).toMatchObject({
        status: 'requires_action',
        checkpointNamespace,
        fixedJob: { pausedActionId: action.actionId },
        fixedPausedDrainExecution: provider,
      });
      expect(paused).not.toHaveProperty('capacitySlot');
      expect(await f.run()).not.toHaveProperty('fixedJob');
      expect(await methods.getScheduleById(ref.scheduleId)).toMatchObject({
        lastRun: { status: 'requires_action', conversationId: ref.conversationId },
      });
      expect(await methods.recordFixedSchedulePause(proof)).toBe(true);
      expect(await methods.recordFixedSchedulePause({ ...proof, actionId: 'old' })).toBe(false);
      expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(ref) });

      const foreground = await jobs.createJob(ref.conversationId, ref.userId, ref.conversationId);
      const foregroundNamespace = foreground.metadata.checkpointNamespace;
      if (!foregroundNamespace) throw new Error('Missing foreground checkpoint namespace');
      const resolved = { ...ref, anchorMessageId: anchor };
      const expected = {
        userId: ref.userId,
        conversationId: ref.conversationId,
        actionId: action.actionId,
        createdAt,
      };
      const load = () => loadFixedResumeTarget(resolved, expected, methods, store);
      await expect(load()).resolves.toEqual({
        pause: expect.objectContaining({ streamId, createdAt, providerExecutionId: provider }),
        action,
        agentId: ref.agentId,
        automatic: true,
        checkpoint: { threadId: ref.conversationId, namespace: checkpointNamespace },
        expiresAt: action.expiresAt,
        generationProtocolVersion: 2,
      });
      await expect(jobs.getActiveJobIdsForUser(ref.userId, tenantId)).resolves.toEqual([
        ref.conversationId,
      ]);
      await expect(
        loadFixedResumeTarget(
          { ...resolved, anchorMessageId: randomUUID() },
          expected,
          methods,
          store,
        ),
      ).resolves.toBeNull();
      await expect(
        loadFixedResumeTarget(resolved, { ...expected, actionId: 'old' }, methods, store),
      ).resolves.toBeNull();
      const text = createTestText('schedules');
      const deps = { text, registry: methods, store };
      const issuer = createFixedPauseReferences(deps);
      const reader = createFixedPauseReferences(deps);
      const approval = await issuer.issue('approval', resolved, expected);
      const stream = await issuer.issue('stream', resolved, expected);
      if (!approval || !stream) throw new Error('Missing pause references');
      const resumeReq = {
        user: { id: ref.userId, tenantId },
        headers: { [FIXED_APPROVAL_HEADER]: approval },
        body: {
          conversationId: ref.conversationId,
          actionId: action.actionId,
          generationCreatedAt: createdAt,
        },
      } as unknown as Request;
      const reject = jest.fn();
      const approved = await createFixedApprovalResolver({
        getOwnerText: () => text,
        registry: methods,
        canAccess: async () => true,
        jobs,
      })(resumeReq, { status: reject } as unknown as Response);
      if (!approved) throw new Error('Missing resolved generation');
      const schedule = createScheduleResume(
        resumeReq,
        ref.conversationId,
        jobs,
        service.recordScheduleOutcome,
        {
          warn: reject,
          error: reject,
        },
      );
      expect(await schedule.getJob()).toMatchObject({ streamId, createdAt });
      expect(schedule.rejectTarget(approved)).toBeUndefined();
      expect(schedule.acknowledgement).toEqual({
        conversationId: ref.conversationId,
        status: 'resuming',
      });
      const open = () => reader.resolve('approval', ref, approval);
      const attach = () => reader.resolve('stream', ref, stream);
      await expect(open()).resolves.toMatchObject({ target: { pause: proof } });
      await expect(attach()).resolves.toMatchObject({ target: { pause: proof } });
      expect(approval).not.toContain(streamId);
      expect(stream).not.toContain(streamId);

      if (outcome === 'success') {
        const abort = jest.fn();
        const prune = jest.fn();
        const beforeStop = jest.fn();
        await expect(schedule.inactive(approved, async () => false, abort, prune)).resolves.toEqual(
          {
            status: 409,
            body: { code: 'SCHEDULE_NO_LONGER_ACTIVE' },
          },
        );
        await expect(
          schedule.start(approved, randomUUID(), ref.userId).staleFence({
            finalize: async () => false,
            release: jest.fn(),
            beforeStop,
            stop: abort,
            prune,
          }),
        ).rejects.toThrow('Fixed schedule resume fence changed');
        expect(beforeStop).not.toHaveBeenCalled();
        expect(abort).not.toHaveBeenCalled();
        expect(prune).not.toHaveBeenCalled();

        await expect(
          issuer.issue('approval', resolved, { ...expected, createdAt: 1 }),
        ).resolves.toBeNull();
        await expect(reader.resolve('stream', ref, approval)).resolves.toBeNull();
        await expect(reader.resolve('approval', ref, stream)).resolves.toBeNull();
        const tagOffset = approval.indexOf(':', 3) + 1;
        const tampered =
          approval.slice(0, tagOffset) +
          (approval[tagOffset] === 'A' ? 'B' : 'A') +
          approval.slice(tagOffset + 1);
        await expect(reader.resolve('approval', ref, tampered)).resolves.toBeNull();
        for (const invalid of [undefined, '', streamId, `v0${approval.slice(2)}`, { approval }]) {
          await expect(reader.resolve('approval', ref, invalid)).resolves.toBeNull();
        }
        await expect(
          reader.resolve('approval', { ...ref, conversationId: randomUUID() }, approval),
        ).resolves.toBeNull();
        for (const foreign of [context(), { ...owner, tenantId: 'foreign' }]) {
          await tenantStorage.run(foreign, async () => {
            await expect(
              reader.resolve('approval', { ...ref, ...foreign }, approval),
            ).resolves.toBeNull();
            await expect(issuer.issue('approval', resolved, expected)).resolves.toBeNull();
          });
        }
        await runAsSystem(async () => {
          await expect(open()).resolves.toBeNull();
        });
        const clock = jest.spyOn(Date, 'now').mockReturnValue(action.expiresAt!);
        try {
          await expect(open()).resolves.toBeNull();
          await expect(attach()).resolves.toBeNull();
        } finally {
          clock.mockRestore();
        }

        const stop = await methods.beginFixedScheduleStop(proof);
        expect(stop).toEqual(expect.any(String));
        await expect(open()).resolves.toBeNull();
        await expect(attach()).resolves.toBeNull();
        await expect(issuer.issue('approval', resolved, expected)).resolves.toBeNull();
        await db.models.ScheduleRun.updateOne(
          { scheduleId: ref.scheduleId, fixedStopAttempt: stop },
          { $unset: { abortSource: 1, abortRequestedAt: 1, fixedStopAttempt: 1 } },
        );

        const saver = new LazyMongoSaver({
          repository: createMongoCheckpointRepository({ client: db.connection.getClient() }),
        });
        const config = (threadId: string, namespace: string) => ({
          configurable: {
            thread_id: threadId,
            checkpoint_ns: '',
            [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: namespace,
          },
        });
        const checkpoint = emptyCheckpoint();
        for (const [namespace, interruptId] of [
          [checkpointNamespace, action.actionId],
          [foregroundNamespace, 'foreground'],
        ]) {
          const options = config(ref.conversationId, namespace);
          await saver.putWrites(
            { configurable: { ...options.configurable, checkpoint_id: checkpoint.id } },
            [[INTERRUPT, { id: interruptId }]],
            'task',
          );
          await saver.put(options, checkpoint, { source: 'loop', step: 0, parents: {} });
        }
        const selected = (await open())?.target.checkpoint;
        if (!selected) throw new Error('Missing checkpoint selection');
        const replay = await saver.getTuple(config(selected.threadId, selected.namespace));
        expect(replay?.pendingWrites).toEqual([['task', INTERRUPT, { id: action.actionId }]]);
        const other = await saver.getTuple(config(ref.conversationId, foregroundNamespace));
        expect(other?.pendingWrites).toEqual([['task', INTERRUPT, { id: 'foreground' }]]);
      }

      const claim = { ...proof, attempt: randomUUID() };
      const reserve = (fixed?: FixedScheduleResume) =>
        methods.markRunResumeClaimed(ref.scheduleId, ref.scheduledFor, slot, fixed);
      const release = (fixed?: FixedScheduleResume) =>
        methods.releaseRunResumeClaim(ref.scheduleId, ref.scheduledFor, slot, fixed);
      expect(await reserve()).toEqual({ conflict: 'not-paused' });
      for (const stale of [
        { ...claim, actionId: 'old' },
        { ...claim, providerExecutionId: 'old' },
        { ...claim, attempt: provider },
        { ...claim, createdAt: createdAt + 1 },
        { ...claim, streamId: ref.conversationId },
        { ...claim, checkpointNamespace: 'other' },
        { ...claim, scheduledFor: new Date(ref.scheduledFor.getTime() + 1) },
      ]) {
        expect(await reserve(stale)).toEqual({ conflict: 'not-paused' });
      }
      expect(await tenantStorage.run(context(), () => reserve(claim))).toEqual({
        conflict: 'not-paused',
      });
      expect(
        await tenantStorage.run({ ...owner, tenantId: 'foreign' }, () => reserve(claim)),
      ).toEqual({ conflict: 'not-paused' });
      const retry = { ...claim, attempt: randomUUID() };
      const outcomes = await Promise.all([reserve(claim), reserve(retry)]);
      expect(outcomes).toContainEqual({ capacitySlot: slot });
      expect(outcomes).toContainEqual({ conflict: 'not-paused' });
      const [winner, loser] =
        outcomes[0] && 'capacitySlot' in outcomes[0] ? [claim, retry] : [retry, claim];
      expect(await release()).toBe(false);
      expect(await release(loser)).toBe(false);
      expect(await release(winner)).toBe(true);
      expect(await reserve(loser)).toEqual({ capacitySlot: slot });
      expect(await release(winner)).toBe(false);
      await expect(load()).resolves.toBeNull();
      await expect(open()).resolves.toBeNull();
      await expect(attach()).resolves.toBeNull();

      const next = loser.attempt;
      const execution = schedule.start(approved, next, ref.userId);
      expect(execution.claimOptions({ automatic: true }).fixed).toEqual(loser);
      await expect(execution.finalizeFailure('private upstream detail')).resolves.toBe(false);
      expect(
        await jobs.approvals.resolve(
          streamId,
          action.actionId,
          { providerExecutionId: next, providerDrained: true },
          createdAt,
          ...execution.previousProvider,
        ),
      ).toBe(true);
      if (outcome === 'success') {
        const cleanup = {
          rollback: jest.fn(async () => {}),
          releaseFence: jest.fn(async () => {}),
          decrementPending: jest.fn(async () => {}),
        };
        const lost = new Error('Approval CAS acknowledgement lost');
        await expect(execution.recoverClaim(lost, cleanup)).resolves.toBe(true);
        expect(cleanup.rollback).not.toHaveBeenCalled();
        expect(cleanup.releaseFence).not.toHaveBeenCalled();
        expect(cleanup.decrementPending).not.toHaveBeenCalled();

        const stale = schedule.start(approved, winner.attempt, ref.userId);
        await expect(stale.recoverClaim(lost, cleanup)).resolves.toBe(false);
        expect(cleanup.rollback).toHaveBeenCalledWith(
          expect.objectContaining({
            createdAt,
            status: 'running',
            metadata: expect.objectContaining({ providerExecutionId: next }),
          }),
        );
        expect(cleanup.rollback.mock.invocationCallOrder[0]).toBeLessThan(
          cleanup.releaseFence.mock.invocationCallOrder[0],
        );
        expect(cleanup.releaseFence.mock.invocationCallOrder[0]).toBeLessThan(
          cleanup.decrementPending.mock.invocationCallOrder[0],
        );
        expect(cleanup.decrementPending).toHaveBeenCalledWith(ref.userId);
      }
      if (outcome === 'refused-resume' || outcome === 'racing-resume') {
        expect(await jobs.hasProviderDrainReceipt(streamId, createdAt, provider)).toBe(true);
        jobs.prepareForShutdown();
        await expect(execution.beginFixed()).rejects.toThrow(
          'Fixed schedule resume ownership changed',
        );
        if (outcome === 'racing-resume') {
          const transition = store.transitionStatusAndDrainSteers.bind(store);
          jest
            .spyOn(store, 'transitionStatusAndDrainSteers')
            .mockImplementationOnce(async (id, args) => {
              expect(await store.beginProviderExecution(id, createdAt, next, randomUUID())).toBe(
                true,
              );
              return transition(id, args);
            });
          await expect(execution.finalizeFailure('private upstream detail')).resolves.toBe(false);
          await execution.drain();
          expect(await jobs.hasProviderDrainReceipt(streamId, createdAt, next)).toBe(false);
          expect(await store.getJob(streamId)).toMatchObject({
            status: 'running',
            providerExecutionStartedId: next,
            providerDrained: false,
          });
          expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: slot });
          expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(ref) });
        } else {
          await expect(execution.finalizeFailure('private upstream detail')).resolves.toBe(true);
          expect(await store.getJob(streamId)).not.toHaveProperty(
            'providerExecutionStartedId',
            expect.anything(),
          );
          expect(await jobs.hasProviderDrainReceipt(streamId, createdAt, next)).toBe(false);
          await execution.settleFailure(new Error('private upstream detail'));
          await execution.drain();
          expect(await f.run()).toMatchObject({ status: 'error', bookkept: true });
          expect(await f.run()).not.toHaveProperty('capacitySlot');
          expect(await f.hold()).not.toHaveProperty('fixedScheduleHold');
        }
        return;
      }
      await execution.beginFixed();
      const completion = jest.spyOn(jobs, 'completeJob').mockResolvedValueOnce(false);
      try {
        await expect(execution.finalizeFailure('private upstream detail')).resolves.toBe(false);
        expect(completion).toHaveBeenCalledWith(streamId, markedResumeFailure, createdAt, {
          expectedProviderExecutionId: next,
        });
      } finally {
        completion.mockRestore();
      }
      expect(await store.getJob(streamId)).toMatchObject({
        status: 'running',
        conversationId: ref.conversationId,
        checkpointNamespace,
        createdAt,
        providerExecutionStartedId: next,
      });
      const nextAction = buildPendingAction(action.payload, {
        streamId,
        conversationId: ref.conversationId,
        threadId: ref.conversationId,
        runId: 'run',
        responseMessageId: 'reply',
        ttlMs: 60_000,
      });
      const nextProof = { ...proof, actionId: nextAction.actionId, providerExecutionId: next };
      for (const stale of [
        proof,
        { ...nextProof, actionId: action.actionId },
        { ...nextProof, providerExecutionId: winner.attempt },
        { ...nextProof, createdAt: createdAt + 1 },
        { ...nextProof, checkpointNamespace: foregroundNamespace },
        { ...nextProof, scheduledFor: new Date(ref.scheduledFor.getTime() + 1) },
      ]) {
        expect(await methods.recordFixedSchedulePause(stale)).toBe(false);
      }
      expect(
        await tenantStorage.run(context(), () => methods.recordFixedSchedulePause(nextProof)),
      ).toBe(false);
      expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: slot });
      expect(
        await jobs.approvals.pause(streamId, nextAction, {
          persistencePending: true,
          expectedCreatedAt: createdAt,
          expectedProviderExecutionId: next,
        }),
      ).toBe(true);
      const repausing = await store.getJob(streamId);
      if (!repausing) throw new Error('Missing re-pausing job');
      await recorder(repausing, true);
      expect(record).toHaveBeenCalledTimes(1);
      expect(await jobs.markProviderExecutionDrained(streamId, createdAt, provider)).toBe(false);
      expect(
        await jobs.approvals.finishPausePersistence(streamId, nextAction.actionId, createdAt, next),
      ).toBe(true);
      expect(await jobs.markProviderExecutionDrained(streamId, createdAt, next)).toBe(true);
      expect(record).toHaveBeenNthCalledWith(2, expect.objectContaining(nextProof));
      const rotated = await db.models.ScheduleRun.findOne({ scheduleId: ref.scheduleId })
        .select('+fixedJob +fixedPausedDrainExecution +checkpointNamespace +fixedResumeAttempt')
        .lean();
      expect(rotated).toMatchObject({
        status: 'requires_action',
        scheduledFor: ref.scheduledFor,
        checkpointNamespace,
        fixedJob: {
          streamId,
          createdAt,
          anchorMessageId: anchor,
          pausedActionId: nextAction.actionId,
        },
        fixedPausedDrainExecution: next,
      });
      expect(rotated).not.toHaveProperty('capacitySlot');
      expect(rotated).not.toHaveProperty('resumeClaimedAt');
      expect(rotated).not.toHaveProperty('fixedResumeAttempt');
      expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(ref) });
      await expect(load()).resolves.toBeNull();
      await expect(open()).resolves.toBeNull();
      await expect(attach()).resolves.toBeNull();
      await expect(
        loadFixedResumeTarget(
          resolved,
          { ...expected, actionId: nextAction.actionId },
          methods,
          store,
        ),
      ).resolves.toEqual({
        pause: expect.objectContaining({
          actionId: nextAction.actionId,
          providerExecutionId: next,
        }),
        checkpoint: { threadId: ref.conversationId, namespace: checkpointNamespace },
        action: nextAction,
        agentId: ref.agentId,
        automatic: true,
        expiresAt: nextAction.expiresAt,
        generationProtocolVersion: 2,
      });
      const nextRef = await issuer.issue('approval', resolved, {
        ...expected,
        actionId: nextAction.actionId,
      });
      await expect(reader.resolve('approval', ref, nextRef)).resolves.toMatchObject({
        target: { pause: nextProof },
      });
      expect(await methods.recordFixedSchedulePause(nextProof)).toBe(true);
      expect(await methods.recordFixedSchedulePause(proof)).toBe(false);
      expect(await release(loser)).toBe(false);
      expect(await reserve(loser)).toEqual({ conflict: 'not-paused' });
      const subsequent = { ...nextProof, attempt: randomUUID() };
      expect(await reserve(subsequent)).toEqual({ capacitySlot: slot });
      expect(await methods.recordFixedSchedulePause(nextProof)).toBe(false);
      const finish = {
        scheduleId: ref.scheduleId,
        scheduledFor: ref.scheduledFor,
        streamId,
        conversationId: ref.conversationId,
        jobCreatedAt: createdAt,
        providerExecutionId: subsequent.attempt,
        status: outcome === 'interrupted' ? ('interrupted' as const) : ('success' as const),
      };
      await expect(service.recordScheduleOutcome(finish)).resolves.toBe(false);
      expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(ref) });
      expect(
        await jobs.approvals.resolve(
          streamId,
          nextAction.actionId,
          { providerExecutionId: subsequent.attempt, providerDrained: true },
          createdAt,
          next,
        ),
      ).toBe(true);
      expect(await jobs.beginProviderExecution(streamId, createdAt, subsequent.attempt)).toBe(true);
      let stopAttempt: string | false = false;
      if (outcome === 'interrupted') {
        expect(await methods.beginFixedScheduleStop(proof)).toBe(false);
        const { actionId: _pausedAction, ...running } = proof;
        expect(await methods.beginFixedScheduleStop(running)).toBe(false);
        stopAttempt = await methods.beginFixedScheduleStop({
          ...running,
          providerExecutionId: subsequent.attempt,
        });
        expect(stopAttempt).toEqual(expect.any(String));
        expect((await jobs.abortJob(streamId, { expectedCreatedAt: createdAt })).success).toBe(
          true,
        );
      } else {
        expect(
          await jobs.completeJob(streamId, undefined, createdAt, {
            expectedProviderExecutionId: subsequent.attempt,
          }),
        ).toBe(true);
      }
      // An owner-loss repair can set the job flag without a provider receipt.
      expect(
        await store.markProviderExecutionDrained(streamId, createdAt, subsequent.attempt),
      ).toBe(true);
      await expect(service.recordScheduleOutcome(finish)).resolves.toBe(false);
      expect(await jobs.markProviderExecutionDrained(streamId, createdAt, subsequent.attempt)).toBe(
        true,
      );
      for (const stale of [
        { ...finish, providerExecutionId: next },
        { ...finish, jobCreatedAt: createdAt - 1 },
        { ...finish, scheduledFor: new Date(ref.scheduledFor.getTime() + 1) },
        { ...finish, conversationId: 'foreign' },
      ]) {
        await expect(service.recordScheduleOutcome(stale)).resolves.toBe(false);
      }
      // Mongo also rejects the predecessor proof, even if presented as already drained.
      expect(
        await methods.recordPrivateFixedOutcome({
          ...finish,
          fixedTerminal: nextProof,
          autoDisableAfterFailures: 3,
        }),
      ).toBe(false);
      expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: slot });
      expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(ref) });

      if (stopAttempt) {
        const stop = { ...proof, attempt: stopAttempt, providerExecutionId: subsequent.attempt };
        expect(await methods.bindFixedScheduleStop(stop)).toBe(true);
        expect(await methods.acknowledgeFixedScheduleStop({ ...stop, attempt: randomUUID() })).toBe(
          false,
        );
        expect(
          await methods.acknowledgeFixedScheduleStop({ ...stop, providerExecutionId: next }),
        ).toBe(false);
        await expect(service.recordScheduleOutcome(finish)).resolves.toBe(false);
        expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: slot });
        expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(ref) });
        expect(await methods.acknowledgeFixedScheduleStop(stop)).toBe(true);
      }
      if (outcome === 'missing') {
        expect(await store.deleteJob(streamId, createdAt)).toBe(true);
        await expect(service.recordScheduleOutcome(finish)).resolves.toBe(false);
        await service.engineDeps.reconcileFixedHolds?.(new Date(), 100);
        expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: slot });
        expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(ref) });
      } else {
        if (outcome === 'certified') {
          const release = jest
            .spyOn(methods, 'releaseSettledScheduleHold')
            .mockResolvedValue(false);
          try {
            await expect(service.recordScheduleOutcome(finish)).resolves.toBe(false);
          } finally {
            release.mockRestore();
          }
          expect(await f.run()).toMatchObject({ status: 'success', bookkept: true });
          expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(ref) });
          expect(await store.deleteJob(streamId, createdAt)).toBe(true);
          await service.engineDeps.reconcileFixedHolds?.(new Date(), 100);
        } else if (outcome === 'success') {
          // The owning recovery seam uses the retained job, not the foreground stream.
          await expect(runAsSystem(() => service.reconcileRetainedJobs())).resolves.toBeGreaterThan(
            0,
          );
        } else {
          await expect(service.recordScheduleOutcome(finish)).resolves.toBe(true);
        }
        const settled = await db.models.ScheduleRun.findOne({ scheduleId: ref.scheduleId })
          .select(
            '+fixedScheduleTarget +fixedDrainExecution +fixedResumeAttempt +fixedPausedDrainExecution',
          )
          .lean();
        expect(settled).toMatchObject({
          status: finish.status,
          bookkept: true,
          fixedDrainExecution: subsequent.attempt,
        });
        expect(settled).not.toHaveProperty('capacitySlot');
        expect(settled).not.toHaveProperty('fixedScheduleTarget');
        expect(settled).not.toHaveProperty('fixedResumeAttempt');
        expect(settled).not.toHaveProperty('fixedPausedDrainExecution');
        expect(await f.hold()).not.toHaveProperty('fixedScheduleHold');
        expect(await methods.getScheduleById(ref.scheduleId)).toMatchObject({
          lastRun: { status: finish.status, conversationId: ref.conversationId },
        });
      }
      expect(await store.getJob(ref.conversationId)).toMatchObject({
        status: 'running',
        createdAt: foreground.createdAt,
        checkpointNamespace: foregroundNamespace,
      });
      expect(foregroundNamespace).not.toBe(checkpointNamespace);

      await store.deleteJob(streamId, createdAt);
      await store.createJob(streamId, ref.userId, ref.conversationId, ref.tenantId);
      await expect(load()).resolves.toBeNull();
      await expect(open()).resolves.toBeNull();
      await expect(attach()).resolves.toBeNull();
      await recorder({ ...live, providerDrained: false }, true);
      expect(record).toHaveBeenCalledTimes(2);
    } finally {
      await jobs.destroy({ settlementBudgetMs: 0 });
      subscriber?.disconnect();
    }
  });
}

it.each(['success', 'interrupted', 'missing', 'certified'] as const)(
  'settles only exact private terminal proof (%s)',
  async (outcome) => expectPrivateSettlement(outcome),
);

for (const outcome of ['refused-create', 'refused-resume', 'racing-resume'] as const) {
  testRedis(`settles only a confirmed unstarted private execution (${outcome})`, async () => {
    const redis = connect();
    try {
      await expectPrivateSettlement(outcome, redis);
    } finally {
      redis.disconnect();
    }
  });
}

it('still projects an ordinary schedule pause without private lifecycle evidence', async () => {
  const owner = context();
  await tenantStorage.run(owner, async () => {
    const scheduleId = randomUUID();
    const scheduledFor = new Date();
    const conversationId = randomUUID();
    const user = new db.Types.ObjectId(owner.userId);
    await methods.createSchedule({
      id: scheduleId,
      user,
      agent_id: 'agent',
      name: 'Ordinary schedule',
      prompt: 'Run',
      cadence: { frequency: 'daily', hour: 8, minute: 0 },
      timezone: 'UTC',
    });
    expect(
      await methods.reserveStartedRun({ scheduleId, scheduledFor, user, capacitySlot: 7 }),
    ).not.toHaveProperty('conflict');
    await methods.recordRunOutcome({
      scheduleId,
      scheduledFor,
      conversationId,
      checkpointNamespace: 'ordinary-checkpoint',
      status: 'requires_action',
      autoDisableAfterFailures: 3,
    });
    const row = await db.models.ScheduleRun.findOne({ scheduleId, scheduledFor })
      .select('+checkpointNamespace')
      .lean();
    expect(row).toMatchObject({
      status: 'requires_action',
      conversationId,
      checkpointNamespace: 'ordinary-checkpoint',
    });
    expect(row).not.toHaveProperty('capacitySlot');
    expect(await methods.getScheduleById(scheduleId)).toMatchObject({
      lastRun: { status: 'requires_action', conversationId },
    });
  });
});

it.each(['delete', 'quiesce'] as const)(
  '%s drains only the exact running private occurrence and retries a failed hold release',
  async (mode) => {
    const owner = context();
    await tenantStorage.run(owner, async () => {
      const f = await deletionFixture(owner);
      const { store, jobs, ref, entry, foreground, service, foregroundJob, drain } = f;
      try {
        const abort = jest.spyOn(jobs, 'abortJob');
        const original = store.getJob.bind(store);
        const probe = jest.spyOn(store, 'getJob').mockImplementation(async (id) => {
          if (id !== entry.streamId) return original(id);
          throw new Error('Read unavailable');
        });
        await expect(drain(mode)).resolves.toBe(mode === 'delete' ? 'unconfirmed' : false);
        expect(abort).not.toHaveBeenCalled();
        probe.mockImplementation((id) =>
          id === entry.streamId ? Promise.resolve(null) : original(id),
        );
        await expect(drain(mode)).resolves.toBe(mode === 'delete' ? 'unconfirmed' : false);
        expect(abort).not.toHaveBeenCalled();
        probe.mockImplementation(async (id) => {
          const job = await original(id);
          return id === entry.streamId && job ? { ...job, providerExecutionId: 'stale' } : job;
        });
        await expect(drain(mode)).resolves.toBe(mode === 'delete' ? 'unconfirmed' : false);
        expect(abort).not.toHaveBeenCalled();
        probe.mockRestore();
        await expect(
          service.deleteScheduleForOwner(ref.scheduleId, context().userId),
        ).resolves.toBe('not_found');
        await expect(service.quiesceUserSchedules(context().userId, 'foreign')).resolves.toBe(true);
        expect(abort).not.toHaveBeenCalled();
        expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: 20 });
        expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(ref) });

        const release = jest.spyOn(service.engineDeps.methods, 'releaseSettledScheduleHold');
        release.mockResolvedValue(false);
        const pending = drain(mode);
        await f.aborted;
        expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: 20 });
        expect(release).not.toHaveBeenCalled();
        await f.finishProvider();
        await expect(pending).resolves.toBe(mode === 'delete' ? 'draining' : false);
        expect(await f.run()).toMatchObject({ status: 'interrupted', bookkept: true });
        expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(ref) });
        expect(await store.getJob(entry.streamId)).not.toBeNull();
        release.mockRestore();
        await service.reconcileRetainedJobs();
        await expect(drain(mode)).resolves.toBe(mode === 'delete' ? 'not_found' : true);
        expect(await f.hold()).not.toHaveProperty('fixedScheduleHold');
        expect(await store.getJob(entry.streamId)).toBeNull();
        expect(await store.getJob(foreground.streamId)).toEqual(foregroundJob);
      } finally {
        await jobs.destroy({ settlementBudgetMs: 0 });
      }
    });
  },
);

it.each(['delete', 'quiesce'] as const)(
  '%s prunes only the drained private pause namespace, not the foreground checkpoint',
  async (mode) => {
    const owner = context();
    const slot = mode === 'delete' ? 21 : 22;
    await tenantStorage.run(owner, async () => {
      const f = await deletionFixture(owner, slot);
      const { jobs, ref, entry, foreground, foregroundJob, store, drain } = f;
      const {
        streamId,
        createdAt,
        checkpointNamespace,
        initialProviderExecutionId: provider,
      } = entry;
      const action = buildPendingAction(
        buildToolApprovalPayload([{ name: 'read', arguments: {}, tool_call_id: 'tool' }]),
        {
          streamId,
          conversationId: ref.conversationId,
          threadId: ref.conversationId,
          runId: 'run',
          responseMessageId: 'reply',
          ttlMs: 60_000,
        },
      );
      try {
        const saver = new LazyMongoSaver({
          repository: createMongoCheckpointRepository({ client: db.connection.getClient() }),
        });
        const config = (namespace: string) => ({
          configurable: {
            thread_id: ref.conversationId,
            checkpoint_ns: '',
            [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: namespace,
          },
        });
        const foregroundConfig = config(foreground.metadata.checkpointNamespace!);
        const privateConfig = config(checkpointNamespace);
        const write = async (cfg: typeof privateConfig) => {
          const checkpoint = emptyCheckpoint();
          await saver.putWrites(
            { configurable: { ...cfg.configurable, checkpoint_id: checkpoint.id } },
            [[INTERRUPT, { id: 'approval' }]],
            'task',
          );
          await saver.put(cfg, checkpoint, { source: 'loop', step: 0, parents: {} });
        };
        await write(foregroundConfig);
        await write(privateConfig);
        const pause = () =>
          jobs.approvals.pause(streamId, action, {
            persistencePending: true,
            expectedCreatedAt: createdAt,
            expectedProviderExecutionId: provider,
          });
        // The pause wins between the registry read and the abort CAS. It is not
        // covered by the running observation and must be retried after hand-off.
        const abort = jobs.abortJob.bind(jobs);
        jest.spyOn(jobs, 'abortJob').mockImplementationOnce(async (...args) => {
          expect(await pause()).toBe(true);
          return abort(...args);
        });
        await expect(drain(mode)).resolves.toBe(mode === 'delete' ? 'unconfirmed' : false);
        expect(await store.getJob(streamId)).toMatchObject({ status: 'requires_action' });
        expect(await saver.getTuple(privateConfig)).toBeDefined();
        expect(
          await jobs.approvals.finishPausePersistence(
            streamId,
            action.actionId,
            createdAt,
            provider,
          ),
        ).toBe(true);
        await f.finishProvider();
        expect(await f.run()).toMatchObject({ status: 'requires_action' });
        const claim = {
          ...ref,
          streamId,
          createdAt,
          checkpointNamespace,
          providerExecutionId: provider,
          actionId: action.actionId,
          attempt: randomUUID(),
        };
        expect(
          await methods.markRunResumeClaimed(ref.scheduleId, ref.scheduledFor, slot, claim),
        ).toEqual({ capacitySlot: slot });
        await expect(drain(mode)).resolves.toBe(mode === 'delete' ? 'unconfirmed' : false);
        expect(await store.getJob(streamId)).toMatchObject({ status: 'requires_action' });
        expect(
          await methods.releaseRunResumeClaim(ref.scheduleId, ref.scheduledFor, slot, claim),
        ).toBe(true);
        await expect(drain(mode)).resolves.toBe(mode === 'delete' ? 'deleted' : true);
        expect(await f.hold()).not.toHaveProperty('fixedScheduleHold');
        expect(await saver.getTuple(privateConfig)).toBeUndefined();
        expect(await saver.getTuple(foregroundConfig)).toBeDefined();
        expect(await store.getJob(foreground.streamId)).toEqual(foregroundJob);
      } finally {
        await jobs.destroy({ settlementBudgetMs: 0 });
      }
    });
  },
);

it('settles private owner loss in memory only after exact host proof', async () => {
  await expectPrivateOwnerLoss();
});

testRedis('retains exact private owner-loss proof in Redis across settlement retries', async () => {
  const redis = connect();
  try {
    await expectPrivateOwnerLoss(redis);
  } finally {
    redis.disconnect();
  }
});

async function expectPrivateOwnerLoss(redis?: Redis) {
  const owner = context();
  await tenantStorage.run(owner, async () => {
    const f = await deletionFixture(owner, 21, redis);
    const { store, jobs, ref } = f;
    const { streamId, createdAt, initialProviderExecutionId: provider } = f.entry;
    try {
      const error = 'Scheduled generation owner became unavailable';
      expect(
        await store.transitionStatus(streamId, {
          from: 'running',
          to: 'error',
          expectCreatedAt: createdAt,
          expectProviderExecutionId: provider,
          patch: { error, preserveForScheduleReconcile: true },
        }),
      ).toBe(true);
      const confirm = jest.fn<Promise<ScheduleProviderOwner | null>, [ScheduleProviderOwner]>();
      const reconcile = () => runAsSystem(() => lifecycleService(confirm).reconcileRetainedJobs());
      const held = async () => {
        expect(await f.hold()).toMatchObject({ fixedScheduleHold: fixedOccurrenceToken(ref) });
        expect(await f.run()).toMatchObject({ status: 'started', capacitySlot: 21 });
      };
      await runAsSystem(() => f.service.reconcileRetainedJobs());
      await held();
      confirm
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error('Proof unavailable'))
        .mockImplementationOnce(async (owner) => ({ ...owner, createdAt: createdAt + 1 }))
        .mockImplementationOnce(async (owner) => ({ ...owner, providerExecutionId: randomUUID() }));
      for (let i = 0; i < 4; i++) {
        await reconcile();
        await held();
        expect(await store.getJob(streamId)).toMatchObject({ providerDrained: false, error });
      }
      // An ordinary drained bit, without either receipt, must never release private history.
      await store.updateJob(streamId, { providerDrained: true }, createdAt);
      await reconcile();
      await held();
      await store.updateJob(streamId, { providerDrained: false }, createdAt);

      confirm.mockImplementationOnce(async (owner) => owner);
      const record = jest.spyOn(methods, 'recordPrivateFixedOutcome').mockResolvedValue(false);
      try {
        await reconcile();
        await held();
      } finally {
        record.mockRestore();
      }
      expect(await store.getJob(streamId)).toMatchObject({
        createdAt,
        providerDrained: true,
        providerOwnerLossExecutionId: provider,
      });
      expect(await jobs.hasProviderDrainReceipt(streamId, createdAt, provider)).toBe(false);
      // A later reconciler has no host hook and no transport receipt.
      await runAsSystem(() => f.service.reconcileRetainedJobs());
      expect(await f.run()).toMatchObject({ status: 'error', bookkept: true });
      expect(await f.run()).not.toHaveProperty('capacitySlot');
      expect(await f.hold()).not.toHaveProperty('fixedScheduleHold');
      expect(await store.getJob(streamId)).toBeNull();
      await expect(f.drain('delete')).resolves.toBe('deleted');
      expect(await store.getJob(f.foreground.streamId)).toEqual(f.foregroundJob);
    } finally {
      await jobs.destroy({ settlementBudgetMs: 0 });
    }
  });
}

function lifecycleService(
  confirmScheduleProviderOwnerLoss?: (
    owner: ScheduleProviderOwner,
  ) => Promise<ScheduleProviderOwner | null>,
) {
  return createSchedulesService(
    {
      methods: {
        ...methods,
        getRoleByName: async () => null,
        getFiles: async () => [],
        extendFilesTTL: async () => 0,
      },
      preflightMCP: async () => [],
      getAppConfig: async () => undefined,
      findUserById: async () => null,
      findBalance: async () => null,
      upsertBalance: async () => null,
      initializeNullBalance: async () => null,
      resolveAgentFireAccess: async () => 'ok',
      getChatProjectGrant: async () => null,
      isUserDeleting: async () => false,
      enqueueAgentTrigger: async () => undefined,
      getTriggerDelivery: async () => null,
      confirmScheduleProviderOwnerLoss,
    },
    { drainTimeoutMs: 10, drainPollMs: 2 },
  );
}

async function deletionFixture(owner: ReturnType<typeof context>, slot = 20, redis?: Redis) {
  const f = await fixture(owner, slot);
  const ref = { ...f.ref, creator: randomUUID(), configRevision: 0 };
  const anchor = randomUUID();
  await methods.saveMessage(
    { userId: owner.userId },
    { conversationId: ref.conversationId, messageId: anchor, text: 'Committed anchor' },
  );
  const store = redis ? new RedisJobStore(redis) : new InMemoryJobStore();
  const jobs = GenerationJobManager;
  jobs.configure({
    jobStore: store,
    eventTransport: redis
      ? new RedisEventTransport(redis, redis.duplicate())
      : new InMemoryEventTransport(),
    recordFixedDrain: createFixedDrainRecorder(methods.recordFixedScheduleDrain, {
      getJob: (id) => store.getJob(id),
      recordPause: methods.recordFixedSchedulePause,
    }),
  });
  try {
    expect(await methods.admitFixedScheduleRun(ref)).toBe(true);
    const entry = await registerFixedOccurrenceJob(ref, anchor, methods, jobs, {
      initialMetadata: { endpoint: 'agents', agent_id: ref.agentId },
    });
    if (!entry?.job || !entry.initialProviderExecutionId) throw new Error('Missing private job');
    const { streamId, createdAt, initialProviderExecutionId: provider } = entry;
    expect(await jobs.beginProviderExecution(streamId, createdAt, provider)).toBe(true);
    const foreground = await jobs.createJob(ref.conversationId, ref.userId, ref.conversationId);
    const foregroundJob = { ...(await store.getJob(foreground.streamId)) };
    const service = lifecycleService();
    const signal = entry.job.abortController.signal;
    const aborted = new Promise<void>((resolve) =>
      signal.addEventListener('abort', () => resolve(), { once: true }),
    );
    return {
      ...f,
      ref,
      store,
      jobs,
      entry: { ...entry, initialProviderExecutionId: provider },
      foreground,
      foregroundJob,
      service,
      aborted,
      finishProvider: async () => {
        expect(await jobs.markProviderExecutionDrained(streamId, createdAt, provider)).toBe(true);
      },
      drain: (mode: 'delete' | 'quiesce') =>
        mode === 'delete'
          ? service.deleteScheduleForOwner(ref.scheduleId, owner.userId)
          : service.quiesceUserSchedules(owner.userId, 'attempt'),
    };
  } catch (error) {
    await jobs.destroy({ settlementBudgetMs: 0 });
    throw error;
  }
}
