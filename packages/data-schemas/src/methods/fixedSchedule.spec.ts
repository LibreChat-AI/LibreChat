import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { RetentionMode } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IConversation } from '~/types';
import {
  createFixedScheduleHold,
  FixedScheduleConflict,
  fixedOccurrenceToken,
  withFixedScheduleWriter,
} from './fixedSchedule';
import { createConversationMethods } from './conversation';
import { tenantStorage } from '~/config/tenantContext';
import { createScheduleMethods } from './schedule';
import { createMessageMethods } from './message';
import { createMethods } from './index';
import { createModels } from '~/models';

const user = 'owner';
const tenantId = 'tenant-a';
const inTenant = <T>(run: () => Promise<T>, tenant = tenantId) =>
  tenantStorage.run({ tenantId: tenant }, run);

let mongo: MongoMemoryServer;
const hold = createFixedScheduleHold(mongoose);
const guard = { claimFixedScheduleWrite: hold.claim };
const messages = createMessageMethods(mongoose, guard);
const conversations = createConversationMethods(mongoose, { ...messages, ...guard });
const setup = async (overrides = {}) => {
  const conversationId = randomUUID();
  await mongoose.models.Conversation.create({
    user,
    conversationId,
    endpoint: 'agents',
    ...overrides,
  });
  return { user, conversationId };
};
const ctx = { userId: user };
const message = (conversationId: string) => ({
  conversationId,
  messageId: randomUUID(),
  text: 'turn',
});

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  createModels(mongoose);
  await mongoose.connect(mongo.getUri());
  await mongoose.models.Message.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('admits one occurrence and denies sends, provenance edits and fixed writers with a stale token', () =>
  inTenant(async () => {
    const scope = await setup();
    const row = message(scope.conversationId);
    await messages.saveMessage(ctx, row);
    const tokens = [randomUUID(), randomUUID()];
    const results = await Promise.all(tokens.map((token) => hold.acquire(scope, token)));
    expect(results.filter(Boolean)).toHaveLength(1);
    const token = tokens[results.indexOf(true)];
    const stale = tokens[results.indexOf(false)];
    const next = message(scope.conversationId);
    await expect(messages.saveMessage(ctx, next)).rejects.toBeInstanceOf(FixedScheduleConflict);
    await expect(
      messages.updateMessage(user, {
        messageId: row.messageId,
        text: 'edit',
        userSubmittedPaths: ['/text'],
      }),
    ).rejects.toBeInstanceOf(FixedScheduleConflict);
    await expect(
      withFixedScheduleWriter({ ...scope, tenantId, token: stale }, () =>
        messages.saveMessage(ctx, next),
      ),
    ).rejects.toBeInstanceOf(FixedScheduleConflict);
    await hold.release(scope, stale);
    await expect(
      withFixedScheduleWriter({ ...scope, tenantId, token }, () => messages.saveMessage(ctx, next)),
    ).resolves.toMatchObject(next);
    await hold.release(scope, token);
    await expect(
      withFixedScheduleWriter({ ...scope, tenantId, token }, () =>
        messages.saveMessage(ctx, message(scope.conversationId)),
      ),
    ).rejects.toBeInstanceOf(FixedScheduleConflict);
    await expect(
      messages.updateMessage(user, { messageId: row.messageId, text: 'edit' }),
    ).resolves.toMatchObject({ text: 'edit' });
  }));

it('scopes acquisition and release to the owner, tenant, and existing persistent chat', () =>
  inTenant(async () => {
    const scope = await setup();
    const token = randomUUID();
    await expect(hold.acquire({ ...scope, user: 'another' }, token)).resolves.toBe(false);
    await expect(hold.acquire({ ...scope, conversationId: randomUUID() }, token)).resolves.toBe(
      false,
    );
    await expect(inTenant(() => hold.acquire(scope, token), 'tenant-b')).resolves.toBe(false);
    await expect(
      hold.acquire(await setup({ expiredAt: new Date('2099-01-01') }), token),
    ).resolves.toBe(false);
    await expect(hold.acquire(await setup({ isTemporary: true }), token)).resolves.toBe(false);
    await expect(hold.acquire(scope, token)).resolves.toBe(true);
    await inTenant(() => hold.release(scope, token), 'tenant-b');
    await expect(hold.claim(scope)).rejects.toBeInstanceOf(FixedScheduleConflict);
  }));

it('rejects child expiration before writes and does not exempt the occurrence from retention policy', () =>
  inTenant(async () => {
    const scope = await setup();
    const next = message(scope.conversationId);
    const token = randomUUID();
    const expiry = new Date('2099-01-01');
    const retention = { retentionMode: RetentionMode.EPHEMERAL };
    await expect(hold.acquire(scope, token)).resolves.toBe(true);
    await expect(messages.saveMessage({ ...ctx, expiredAt: expiry }, next)).rejects.toBeInstanceOf(
      FixedScheduleConflict,
    );
    await expect(
      withFixedScheduleWriter({ ...scope, tenantId, token }, () =>
        messages.saveMessage({ ...ctx, expiredAt: expiry }, next),
      ),
    ).rejects.toBeInstanceOf(FixedScheduleConflict);
    await expect(
      conversations.stampForcedRetention({ ...ctx, interfaceConfig: retention }, scope),
    ).rejects.toBeInstanceOf(FixedScheduleConflict);
    expect(await mongoose.models.Message.exists({ messageId: next.messageId })).toBeNull();
    expect(
      await mongoose.models.Conversation.findOne(scope)
        .select('expiredAt +retentionDeadline')
        .lean(),
    ).not.toMatchObject({ expiredAt: expiry });
    await hold.release(scope, token);
    await messages.saveMessage({ ...ctx, expiredAt: expiry }, next);
    await expect(hold.acquire(scope, randomUUID())).resolves.toBe(false);
    await expect(hold.claim(scope)).resolves.toBeUndefined();
  }));

it('allows the pre-claimed child write and preserves first-message-before-parent behavior', () =>
  inTenant(async () => {
    const conversationId = randomUUID();
    await expect(messages.saveMessage(ctx, message(conversationId))).resolves.toMatchObject({
      conversationId,
    });
    const scope = await setup();
    await hold.claim(scope);
    await expect(hold.acquire(scope, randomUUID())).resolves.toBe(true);
    const row = message(scope.conversationId);
    // Simulates a child write already admitted before the competing hold committed.
    await mongoose.models.Message.collection.insertOne({ ...row, user, tenantId });
    expect(await mongoose.models.Message.exists({ messageId: row.messageId })).not.toBeNull();
    await expect(messages.saveMessage(ctx, message(scope.conversationId))).rejects.toBeInstanceOf(
      FixedScheduleConflict,
    );
  }));

it.each([RetentionMode.ALL, RetentionMode.EPHEMERAL])(
  'skips held chats before archive-all can stamp child retention (%s)',
  (retentionMode) =>
    inTenant(async () => {
      const held = await setup();
      const control = await setup();
      const token = randomUUID();
      const row = message(held.conversationId);
      await messages.saveMessage(ctx, row);
      await expect(hold.acquire(held, token)).resolves.toBe(true);
      const config = { retentionMode, generalChatRetention: 30 };
      await expect(conversations.archiveAllConvos(user, config)).resolves.toMatchObject({
        archivedCount: expect.any(Number),
      });
      expect(await mongoose.models.Conversation.findOne(control).lean()).toMatchObject({
        isArchived: true,
      });
      const stored = await mongoose.models.Conversation.findOne(held)
        .select('isArchived expiredAt +retentionDeadline')
        .lean<{ isArchived?: boolean; expiredAt?: Date }>();
      expect(stored?.isArchived).not.toBe(true);
      expect(stored?.expiredAt ?? null).toBeNull();
      expect(
        await mongoose.models.Message.exists({
          messageId: row.messageId,
          expiredAt: { $ne: null },
        }),
      ).toBeNull();
    }),
);

it('does not change the default adapters when no guard is injected', () =>
  inTenant(async () => {
    const plain = createMessageMethods(mongoose);
    const scope = await setup();
    const token = randomUUID();
    await expect(hold.acquire(scope, token)).resolves.toBe(true);
    const row = message(scope.conversationId);
    await expect(plain.saveMessage(ctx, row)).resolves.toMatchObject(row);
    await expect(
      plain.updateMessage(user, { messageId: row.messageId, text: 'edit' }),
    ).resolves.toMatchObject({ text: 'edit' });
    await hold.release(scope, token);
  }));

it('refuses a held playground edit through the application adapter and admits its retry after release', () =>
  inTenant(async () => {
    const methods = createMethods(mongoose, guard);
    const scope = await setup();
    const root = message(scope.conversationId);
    const token = randomUUID();
    await methods.saveMessage(ctx, root);
    await expect(hold.acquire(scope, token)).resolves.toBe(true);
    const change = {
      action: 'insert' as const,
      parentMessageId: root.messageId,
      role: 'user' as const,
      text: 'manual turn',
      requestId: randomUUID(),
      revision: null,
    };
    const write = () => methods.changePlayground(scope, change, 2, async () => {});
    await expect(write()).resolves.toEqual({ code: 'conversation_busy' });
    expect(await mongoose.models.Message.countDocuments(scope)).toBe(1);
    await hold.release(scope, token);
    // Catch the window after publication but before the turn becomes visible on the Message row.
    const collection = mongoose.models.Message.collection;
    const original = collection.findOneAndUpdate.bind(collection);
    const interruption = new Error('interrupted after playground publication');
    const interrupted = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation(async (...args) => {
        if (!args[0].playgroundTurn) return original(...args);
        await expect(hold.acquire(scope, token)).resolves.toBe(false);
        throw interruption;
      });
    try {
      await expect(write()).rejects.toBe(interruption);
    } finally {
      interrupted.mockRestore();
    }
    // A regular read finishes the committed turn and attaches its conversation reference.
    const conversation = await mongoose.models.Conversation.findOne(scope)
      .select('+playgroundReceipt')
      .lean<Pick<IConversation, 'playgroundReceipt'>>();
    const messageId = conversation?.playgroundReceipt?.messageId;
    if (!messageId) throw new Error('Expected a published playground receipt');
    await expect(methods.getMessage({ user, messageId })).resolves.toMatchObject({
      text: change.text,
    });
    const stored = await mongoose.models.Message.findOne({ ...scope, messageId });
    expect(await mongoose.models.Conversation.findOne(scope)).toMatchObject({
      messages: expect.arrayContaining([stored?._id]),
    });
    await expect(write()).resolves.toEqual({ messageId });
  }));

it('admits playground and fixed schedule writes at mutually exclusive conversation CASes', () =>
  inTenant(async () => {
    const methods = createMethods(mongoose, guard);
    const scope = await setup();
    const root = message(scope.conversationId);
    await methods.saveMessage(ctx, root);
    const token = randomUUID();
    let fences = 0;
    const result = await methods.changePlayground(
      scope,
      {
        action: 'insert',
        parentMessageId: root.messageId,
        role: 'user',
        text: 'manual turn',
        requestId: randomUUID(),
        revision: null,
      },
      2,
      async () => {
        if (++fences === 2) await expect(hold.acquire(scope, token)).resolves.toBe(false);
      },
    );
    expect(fences).toBe(2);
    expect(result).toEqual({ messageId: expect.any(String) });
    await expect(hold.acquire(scope, token)).resolves.toBe(true);
  }));

it('rejects the entire held bulk batch and scopes upserts by conversation on both paths', () =>
  inTenant(async () => {
    const methods = createMethods(mongoose, guard);
    const held = await setup();
    const free = await setup();
    const token = randomUUID();
    const existing = { ...message(held.conversationId), user };
    await methods.bulkSaveMessages([existing]);
    await expect(hold.acquire(held, token)).resolves.toBe(true);
    const ordinary = { ...message(free.conversationId), user };
    await expect(
      methods.bulkSaveMessages([ordinary, { ...existing, text: 'edit' }]),
    ).rejects.toBeInstanceOf(FixedScheduleConflict);
    expect(await mongoose.models.Message.countDocuments(free)).toBe(0);
    // The existing unique message identity rejects the cross-chat upsert;
    // the duplicate-key slow path must not fall back to updating the held row.
    await expect(
      methods.bulkSaveMessages([
        { ...existing, conversationId: free.conversationId, text: 'moved' },
      ]),
    ).rejects.toThrow();
    expect(await mongoose.models.Message.findOne({ messageId: existing.messageId })).toMatchObject(
      existing,
    );
    await expect(
      withFixedScheduleWriter({ ...held, tenantId, token }, () =>
        methods.bulkSaveMessages([{ ...existing, expiredAt: new Date('2099-01-01') }]),
      ),
    ).rejects.toBeInstanceOf(FixedScheduleConflict);
    await expect(methods.bulkSaveMessages([ordinary])).resolves.toMatchObject({ upsertedCount: 1 });
    await expect(methods.bulkSaveMessages([ordinary])).resolves.toMatchObject({ matchedCount: 1 });
  }));

it.each(['no abort', 'lost Stop ack', 'unbound Stop ack'])(
  'requires terminal bookkeeping and exact generation proof with %s',
  async (scenario) => {
    const methods = createScheduleMethods(mongoose);
    const owner = new mongoose.Types.ObjectId();
    const scheduleId = randomUUID();
    const scheduledFor = new Date(Date.now() - 300_000);
    const deliveryKey = randomUUID();
    const createdAt = scheduledFor.getTime() + 1;
    await inTenant(async () => {
      const conversationId = randomUUID();
      await mongoose.models.Conversation.create({
        user: String(owner),
        conversationId,
        endpoint: 'agents',
      });
      const ref = { scheduleId, scheduledFor, userId: String(owner), tenantId, conversationId };
      const token = fixedOccurrenceToken(ref);
      const drain = { ...ref, createdAt, providerExecutionId: randomUUID() };
      await methods.reserveStartedRun({
        scheduleId,
        scheduledFor,
        user: owner,
        tenantId,
        conversationId,
        deliveryKey,
        fixedScheduleTarget: conversationId,
        firedAt: scheduledFor,
      });
      expect(await methods.admitFixedScheduleRun({ ...ref, deliveryKey: 'other' })).toBe(false);
      expect(await methods.admitFixedScheduleRun({ ...ref, deliveryKey })).toBe(true);
      // The reservation can be visible to dispatch before the conversation CAS.
      await expect(
        withFixedScheduleWriter({ user: String(owner), conversationId, tenantId, token }, () =>
          hold.claim({ user: String(owner), conversationId }),
        ),
      ).rejects.toBeInstanceOf(FixedScheduleConflict);
      expect(await hold.acquire({ user: String(owner), conversationId }, token)).toBe(true);
      expect(await methods.releaseSettledScheduleHold(drain, token)).toBe(false);
      await expect(hold.claim({ user: String(owner), conversationId })).rejects.toBeInstanceOf(
        FixedScheduleConflict,
      );
      expect(await methods.recordFixedScheduleDrain(drain)).toBe(false);
      expect(await methods.bindFixedScheduleGeneration(drain)).toBe(true);
      expect(await methods.recordFixedScheduleDrain({ ...drain, tenantId: 'other' })).toBe(false);
      expect(await methods.recordFixedScheduleDrain({ ...drain, createdAt: createdAt - 1 })).toBe(
        false,
      );
      expect(await methods.recordFixedScheduleDrain(drain)).toBe(true);
      expect(await methods.recordFixedScheduleDrain(drain)).toBe(true);
      expect(
        await methods.recordFixedScheduleDrain({ ...drain, providerExecutionId: 'stale' }),
      ).toBe(false);
      expect(await methods.releaseSettledScheduleHold(drain, token)).toBe(false);
      if (scenario !== 'no abort') {
        await methods.requestRunAbort(scheduleId, scheduledFor, 'stop');
        // An expired stamp must not substitute for the acknowledgment.
        await mongoose.models.ScheduleRun.updateOne(
          { scheduleId, scheduledFor },
          { $set: { abortRequestedAt: scheduledFor } },
        );
        if (scenario === 'unbound Stop ack') {
          await methods.markRunAbortPersisted(scheduleId, scheduledFor);
        }
      }
      await methods.recordRunOutcome({
        scheduleId,
        scheduledFor,
        status: 'interrupted',
        clearConversationId: true,
        autoDisableAfterFailures: 3,
      });
      const pending = (await methods.getScheduleHoldsForRelease(new Date(), 20)).filter(
        (run) => run.scheduleId === scheduleId,
      );
      expect(pending).toEqual([
        expect.objectContaining({ bookkept: true, fixedScheduleTarget: conversationId }),
      ]);
      expect(pending[0].settledAt).toBeUndefined();
      expect(
        await methods.releaseSettledScheduleHold({ ...drain, providerExecutionId: 'stale' }, token),
      ).toBe(false);
      expect(await methods.releaseSettledScheduleHold(drain, randomUUID())).toBe(false);
      expect(
        await methods.releaseSettledScheduleHold({ ...drain, createdAt: createdAt - 1 }, token),
      ).toBe(false);
      if (scenario !== 'no abort') {
        expect(await methods.releaseSettledScheduleHold(drain, token)).toBe(false);
        expect(await methods.getScheduleHoldsForRelease(new Date(), 20)).toEqual(
          expect.arrayContaining([expect.objectContaining({ scheduleId })]),
        );
        return;
      }
      expect(await methods.releaseSettledScheduleHold(drain, token)).toBe(true);
      expect(await methods.getScheduleHoldsForRelease(new Date(), 20)).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ scheduleId })]),
      );
      expect(await methods.releaseSettledScheduleHold(drain, token)).toBe(true);
      await expect(hold.claim({ user: String(owner), conversationId })).resolves.toBeUndefined();
    });
  },
);

const schedules = createScheduleMethods(mongoose);

async function reserve(fixed = true) {
  const ref = {
    scheduleId: randomUUID(),
    scheduledFor: new Date(),
    userId: new mongoose.Types.ObjectId().toString(),
    tenantId,
    conversationId: randomUUID(),
    deliveryKey: randomUUID(),
  };
  const { userId, ...row } = ref;
  await schedules.reserveStartedRun({
    ...row,
    user: new mongoose.Types.ObjectId(userId),
    ...(fixed && { fixedScheduleTarget: ref.conversationId }),
  });
  return ref;
}

it('lets only one of concurrent fixed creators proceed and never cancels their admission', () =>
  inTenant(async () => {
    const ref = await reserve();
    const winners = await Promise.all(
      Array.from({ length: 8 }, () => createScheduleMethods(mongoose).admitFixedScheduleRun(ref)),
    );
    expect(winners.filter(Boolean)).toHaveLength(1);
    // The creator can disappear before createJob; a fresh caller still cannot take over.
    await schedules.deleteScheduleRun(
      ref.scheduleId,
      ref.scheduledFor,
      'started',
      ref.conversationId,
    );
    const replay = createScheduleMethods(mongoose);
    await expect(replay.admitFixedScheduleRun(ref)).resolves.toBe(false);
    await expect(replay.cancelFixedScheduleRun(ref)).resolves.toBe(false);
    expect(
      await mongoose.models.ScheduleRun.findOne({ scheduleId: ref.scheduleId }).select(
        '+fixedScheduleAdmission',
      ),
    ).toMatchObject({ fixedScheduleAdmission: 'admitted' });
  }));

it('arbitrates admission and cancellation on one row and replays only the cancellation proof', () =>
  inTenant(async () => {
    for (const cancelFirst of [false, true]) {
      const ref = await reserve();
      const admit = () => schedules.admitFixedScheduleRun(ref);
      const cancel = () => createScheduleMethods(mongoose).cancelFixedScheduleRun(ref);
      const cancelRace = cancelFirst ? cancel() : undefined;
      const [admitted, cancelled] = await Promise.all([admit(), cancelRace ?? cancel()]);
      expect(Number(admitted) + Number(cancelled)).toBe(1);
      await expect(admit()).resolves.toBe(false);
      await expect(cancel()).resolves.toBe(cancelled);
      if (cancelled) {
        await schedules.recordRunOutcome({
          scheduleId: ref.scheduleId,
          scheduledFor: ref.scheduledFor,
          status: 'interrupted',
          clearConversationId: true,
          autoDisableAfterFailures: 3,
        });
        await expect(cancel()).resolves.toBe(true);
      }
    }
  }));

it('matches the whole fixed delivery identity and fails closed for ordinary, legacy, or erased rows', () =>
  inTenant(async () => {
    const ref = await reserve();
    const wrong = [
      { tenantId: 'tenant-b' },
      { userId: new mongoose.Types.ObjectId().toString() },
      { scheduleId: randomUUID() },
      { scheduledFor: new Date(0) },
      { conversationId: randomUUID() },
      { deliveryKey: randomUUID() },
    ];
    for (const patch of wrong) {
      await expect(schedules.admitFixedScheduleRun({ ...ref, ...patch })).resolves.toBe(false);
      await expect(schedules.cancelFixedScheduleRun({ ...ref, ...patch })).resolves.toBe(false);
    }
    const ordinary = await reserve(false);
    await expect(schedules.admitFixedScheduleRun(ordinary)).resolves.toBe(false);
    await expect(schedules.cancelFixedScheduleRun(ordinary)).resolves.toBe(false);
    const query = { scheduleId: ref.scheduleId };
    await mongoose.models.ScheduleRun.updateOne(query, { $unset: { fixedScheduleAdmission: 1 } });
    await expect(schedules.admitFixedScheduleRun(ref)).resolves.toBe(false);
    await expect(schedules.cancelFixedScheduleRun(ref)).resolves.toBe(false);
    await mongoose.models.ScheduleRun.deleteOne(query);
    await expect(schedules.admitFixedScheduleRun(ref)).resolves.toBe(false);
    await expect(schedules.cancelFixedScheduleRun(ref)).resolves.toBe(false);
  }));

it.each(['admitFixedScheduleRun', 'cancelFixedScheduleRun'] as const)(
  'does not authorize a creator after %s commits but its response is lost',
  (decide) =>
    inTenant(async () => {
      const ref = await reserve();
      const collection = mongoose.models.ScheduleRun.collection;
      const write = collection.updateOne.bind(collection);
      const lost = new Error('Mongo reply lost after commit');
      const fault = jest.spyOn(collection, 'updateOne').mockImplementationOnce(async (...args) => {
        await write(...args);
        throw lost;
      });
      try {
        await expect(schedules[decide](ref)).rejects.toBe(lost);
      } finally {
        fault.mockRestore();
      }
      const replay = createScheduleMethods(mongoose);
      await expect(replay.admitFixedScheduleRun(ref)).resolves.toBe(false);
      await expect(replay.cancelFixedScheduleRun(ref)).resolves.toBe(
        decide === 'cancelFixedScheduleRun',
      );
    }),
);
