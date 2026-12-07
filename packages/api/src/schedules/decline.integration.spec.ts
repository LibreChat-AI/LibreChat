/* eslint jest/expect-expect: ["error", { "assertFunctionNames": ["expect", "expectRefusal"] }] */
/* eslint jest/no-standalone-expect: ["error", { "additionalTestBlockFunctions": ["testRedis"] }] */
import Redis from 'ioredis';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createMethods,
  createModels,
  fixedOccurrenceToken,
  runAsSystem,
  tenantStorage,
} from '@librechat/data-schemas';
import type { IJobStoreV2 } from '~/stream/interfaces/IJobStore';
import {
  admitFixedOccurrence,
  getFixedOccurrenceJob,
  registerFixedOccurrenceJob,
} from './occurrence';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { RedisJobStore } from '~/stream/implementations/RedisJobStore';

const db = new mongoose.Mongoose();
let mongo: MongoMemoryServer;
const methods = createMethods(db);
const tenantId = 'tenant';
const context = () => ({ userId: new db.Types.ObjectId().toString(), tenantId });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  createModels(db);
  await db.connect(mongo.getUri());
  await methods.ensureScheduleIndexes();
});

afterAll(async () => {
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
        _isAgentTrigger: true,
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

const endpoint = process.env.FIXED_SCHEDULE_TEST_REDIS;
const testRedis = endpoint ? it : it.skip;
testRedis(
  'uses actual Redis CAS proof only when the write could not have been replayed',
  async () => {
    for (const replay of [false, true]) {
      const redis = new Redis(endpoint!, {
        autoResendUnfulfilledCommands: replay,
        maxRetriesPerRequest: 0,
      });
      try {
        await expectRefusal(new RedisJobStore(redis), replay, replay ? 2 : 1);
      } finally {
        redis.disconnect();
      }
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
