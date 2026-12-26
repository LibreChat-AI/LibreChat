import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Constants, RetentionMode } from 'librechat-data-provider';
import type { IConversation } from '~/types';
import {
  createFixedScheduleHold,
  FixedScheduleConflict,
  fixedOccurrenceToken,
  withFixedScheduleWriter,
} from './fixedSchedule';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { createConversationMethods } from './conversation';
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
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  await mongoose.models.Message.createIndexes();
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

it('rejects a new message deletion when a hold wins after the deletion read', () =>
  inTenant(async () => {
    const scope = await setup();
    const root = message(scope.conversationId);
    const child = { ...message(scope.conversationId), parentMessageId: root.messageId };
    await messages.saveMessage(ctx, root);
    await messages.saveMessage(ctx, child);
    const input = { ...scope, messageId: root.messageId };
    const token = randomUUID();
    const fence = jest.fn(async () => {
      await expect(hold.acquire(scope, token)).resolves.toBe(true);
    });
    await expect(messages.deleteMessage(input, fence)).resolves.toBe('conversation_busy');
    expect(fence).toHaveBeenCalledTimes(1);
    expect(await mongoose.models.Message.exists(input)).not.toBeNull();
    expect(await messages.getMessage({ user, messageId: child.messageId })).toMatchObject({
      parentMessageId: root.messageId,
    });
    expect(
      await mongoose.models.Conversation.exists({
        ...scope,
        messageDeletionInProgress: { $ne: null },
      }),
    ).toBeNull();
    await hold.release(scope, token);
    await expect(messages.deleteMessage(input)).resolves.toBeUndefined();
    expect(await mongoose.models.Message.exists(input)).toBeNull();
  }));

it('rejects hold acquisition until an interrupted message deletion finishes', () =>
  inTenant(async () => {
    const scope = await setup({ agent_id: 'agent' });
    const root = message(scope.conversationId);
    await messages.saveMessage(ctx, root);
    const input = { ...scope, messageId: root.messageId };
    const token = randomUUID();
    const target = { ...scope, agentId: 'agent' };
    const interrupted = new Error('interrupted after deletion claim');
    const fence = jest
      .fn(async () => {})
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(interrupted);
    await expect(messages.deleteMessage(input, fence)).rejects.toBe(interrupted);
    expect(
      await mongoose.models.Conversation.exists({
        ...scope,
        messageDeletionInProgress: root.messageId,
      }),
    ).not.toBeNull();
    await expect(hold.available(target)).resolves.toBe(false);
    await expect(hold.acquire(scope, token, target)).resolves.toBe(false);
    await expect(hold.acquire(scope, token)).resolves.toBe(false);
    await expect(messages.deleteMessage(input)).resolves.toBeUndefined();
    expect(await mongoose.models.Message.exists(input)).toBeNull();
    await expect(hold.acquire(scope, token, target)).resolves.toBe(true);
  }));

it('does not put the tree-edit fence on the whole-account storage cascade', () =>
  inTenant(async () => {
    const scope = { user: randomUUID(), conversationId: randomUUID() };
    await mongoose.models.Conversation.create({ ...scope, endpoint: 'agents' });
    await messages.saveMessage({ userId: scope.user }, message(scope.conversationId));
    await expect(hold.acquire(scope, randomUUID())).resolves.toBe(true);
    await expect(
      conversations.deleteConvos(scope.user, {}, { allowEmpty: true }),
    ).resolves.toMatchObject({
      deletedCount: 1,
    });
    expect(await mongoose.models.Conversation.exists(scope)).toBeNull();
    expect(await mongoose.models.Message.exists(scope)).toBeNull();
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
      const ref = {
        scheduleId,
        scheduledFor,
        userId: String(owner),
        tenantId,
        conversationId,
        agentId,
      };
      await createTarget(ref);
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
        configRevision: 0,
        firedAt: scheduledFor,
      });
      expect(
        await methods.admitFixedScheduleRun({ ...ref, deliveryKey: 'other', configRevision: 0 }),
      ).toBe(false);
      // A reserved occurrence cannot write before it acquires the hold.
      await expect(
        withFixedScheduleWriter({ user: String(owner), conversationId, tenantId, token }, () =>
          hold.claim({ user: String(owner), conversationId }),
        ),
      ).rejects.toBeInstanceOf(FixedScheduleConflict);
      expect(await methods.admitFixedScheduleRun({ ...ref, deliveryKey, configRevision: 0 })).toBe(
        true,
      );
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
const agentId = 'agent_fixed';

async function createTarget(ref: { scheduleId: string; conversationId: string; userId: string }) {
  await setup({ user: ref.userId, conversationId: ref.conversationId, agent_id: agentId });
  await schedules.createSchedule({
    id: ref.scheduleId,
    user: new mongoose.Types.ObjectId(ref.userId),
    agent_id: agentId,
    name: 'Fixed',
    prompt: 'Prompt',
    cadence: { frequency: 'daily', hour: 8, minute: 0 },
    timezone: 'UTC',
    target: 'fixed',
    targetConversationId: ref.conversationId,
  });
}

async function reserve(fixed = true) {
  const ref = {
    scheduleId: randomUUID(),
    scheduledFor: new Date(),
    userId: new mongoose.Types.ObjectId().toString(),
    tenantId,
    conversationId: randomUUID(),
    deliveryKey: randomUUID(),
    agentId,
    configRevision: 0,
  };
  await createTarget(ref);
  const { userId, agentId: _agentId, ...row } = ref;
  await schedules.reserveStartedRun({
    ...row,
    user: new mongoose.Types.ObjectId(userId),
    ...(fixed && { fixedScheduleTarget: ref.conversationId }),
  });
  return ref;
}

it('selects a committed fixed append anchor only from the requested history', () =>
  inTenant(async () => {
    const ref = { ...(await reserve()), creator: randomUUID() };
    const lookup = () => schedules.getFixedScheduleAnchor(ref);
    await expect(lookup()).resolves.toBeNull();
    const Message = mongoose.models.Message;
    const replies = await Message.create([
      { ...message(ref.conversationId), user: ref.userId, createdAt: new Date(10) },
      { ...message(ref.conversationId), user: ref.userId, createdAt: new Date(10) },
    ]);
    for (const patch of [
      { isCreatedByUser: true },
      { unfinished: true },
      { error: true },
      { isTemporary: true },
      { expiredAt: new Date('2099-01-01') },
      { checkpointReservation: { token: randomUUID() } },
      { messageId: Constants.NO_PARENT },
      { user: new mongoose.Types.ObjectId().toString() },
      { conversationId: randomUUID() },
    ]) {
      await Message.create({
        ...message(ref.conversationId),
        user: ref.userId,
        createdAt: new Date(20),
        ...patch,
      });
    }
    await expect(lookup()).resolves.toBe(replies[1].messageId);
    await expect(inTenant(lookup, 'tenant-b')).resolves.toBeNull();
    await expect(runAsSystem(lookup)).resolves.toBeNull();
    await Message.deleteOne({
      user: ref.userId,
      conversationId: ref.conversationId,
      expiredAt: { $ne: null },
    });
    await expect(schedules.admitFixedScheduleRun(ref)).resolves.toBe(true);
    await expect(schedules.claimFixedScheduleJob(ref, Constants.NO_PARENT)).resolves.toBeNull();
    await expect(schedules.claimFixedScheduleJob(ref, replies[1].messageId)).resolves.toBe(
      `fixed-schedule:${fixedOccurrenceToken(ref)}`,
    );
    await expect(schedules.claimFixedScheduleJob(ref, replies[1].messageId)).resolves.toBeNull();
    await expect(schedules.claimFixedScheduleJob(ref, replies[0].messageId)).resolves.toBeNull();
  }));

it.each(['deleted', 'unfinished'] as const)(
  'declines rather than replacing the exact anchor when it becomes %s before the hold',
  (change) =>
    inTenant(async () => {
      const ref = { ...(await reserve()), creator: randomUUID() };
      const scope = { user: ref.userId, conversationId: ref.conversationId };
      const token = fixedOccurrenceToken(ref);
      const Message = mongoose.models.Message;
      const older = await Message.create({
        ...message(ref.conversationId),
        ...scope,
        createdAt: new Date(10),
      });
      const selected = await Message.create({
        ...message(ref.conversationId),
        ...scope,
        createdAt: new Date(20),
      });
      const anchor = await schedules.getFixedScheduleAnchor(ref);
      expect(anchor).toBe(selected.messageId);
      await expect(schedules.claimFixedScheduleJob(ref, selected.messageId)).resolves.toBeNull();
      if (change === 'deleted') await Message.deleteOne({ _id: selected._id });
      else await Message.updateOne({ _id: selected._id }, { $set: { unfinished: true } });
      await expect(schedules.admitFixedScheduleRun(ref)).resolves.toBe(true);
      await expect(hold.held(scope, token)).resolves.toBe(true);
      await expect(schedules.getFixedScheduleAnchor(ref)).resolves.toBe(older.messageId);
      await expect(schedules.claimFixedScheduleJob(ref, selected.messageId)).resolves.toBeNull();
      await expect(schedules.getFixedScheduleJob(ref)).resolves.toBeNull();
      await schedules.declineFixedScheduleRun(ref, token);
      await expect(hold.held(scope, token)).resolves.toBe(false);
      await expect(schedules.admitFixedScheduleRun(ref)).resolves.toBe(false);
    }),
);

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

it.each(['claim', 'admission', 'pending cancellation'] as const)(
  'does not authorize a creator when the %s acknowledgment is lost',
  (step) =>
    inTenant(async () => {
      const ref = await reserve();
      const collection = mongoose.models.ScheduleRun.collection;
      const write = collection.updateOne.bind(collection);
      const lost = new Error('Mongo reply lost after commit');
      const fault = jest.spyOn(collection, 'updateOne');
      if (step === 'admission') fault.mockImplementationOnce(write);
      fault.mockImplementationOnce(async (...args) => {
        await write(...args);
        throw lost;
      });
      try {
        const decide =
          step === 'pending cancellation' ? 'cancelFixedScheduleRun' : 'admitFixedScheduleRun';
        await expect(schedules[decide](ref)).rejects.toBe(lost);
      } finally {
        fault.mockRestore();
      }
      const replay = createScheduleMethods(mongoose);
      await expect(replay.admitFixedScheduleRun(ref)).resolves.toBe(false);
      await expect(replay.cancelFixedScheduleRun(ref)).resolves.toBe(
        step === 'pending cancellation',
      );
    }),
);

it('recovers a committed hold whose acknowledgment was lost, in the reservation tenant only', () =>
  inTenant(async () => {
    const ref = await reserve();
    const scope = { user: ref.userId, conversationId: ref.conversationId };
    const token = fixedOccurrenceToken(ref);
    const collection = mongoose.models.Conversation.collection;
    const write = collection.findOneAndUpdate.bind(collection);
    const lost = new Error('Mongo hold reply lost after commit');
    jest.spyOn(collection, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      await write(...args);
      throw lost;
    });
    await expect(schedules.admitFixedScheduleRun(ref)).rejects.toBe(lost);
    const replay = createScheduleMethods(mongoose);
    await expect(replay.admitFixedScheduleRun(ref)).resolves.toBe(false);
    expect(
      await mongoose.models.ScheduleRun.exists({
        scheduleId: ref.scheduleId,
        fixedScheduleAdmission: 'acquiring',
        jobCreatedAt: null,
      }),
    ).not.toBeNull();
    await expect(inTenant(() => replay.cancelFixedScheduleRun(ref), 'tenant-b')).resolves.toBe(
      false,
    );
    await expect(
      runAsSystem(() => replay.cancelFixedScheduleRun({ ...ref, deliveryKey: randomUUID() })),
    ).resolves.toBe(false);
    await expect(hold.held(scope, token)).resolves.toBe(true);
    await expect(runAsSystem(() => replay.cancelFixedScheduleRun(ref))).resolves.toBe(true);
    await expect(hold.held(scope, token)).resolves.toBe(false);
    await expect(replay.cancelFixedScheduleRun(ref)).resolves.toBe(true);
    await expect(replay.admitFixedScheduleRun(ref)).resolves.toBe(false);
  }));

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

it.each(['admission', 'recovery'] as const)(
  'allows only %s to win after the parent hold is committed',
  (winner) =>
    inTenant(async () => {
      const ref = await reserve();
      const scope = { user: ref.userId, conversationId: ref.conversationId };
      const token = fixedOccurrenceToken(ref);
      const collection = mongoose.models.Conversation.collection;
      const write = collection.findOneAndUpdate.bind(collection);
      const entered = gate();
      const proceed = gate();
      const committed = gate();
      const acknowledge = gate();
      // Pause the original caller after the real parent write but before it can admit.
      const acquire = jest
        .spyOn(collection, 'findOneAndUpdate')
        .mockImplementationOnce(async (...args) => {
          entered.open();
          await proceed.wait;
          const result = await write(...args);
          committed.open();
          await acknowledge.wait;
          return result;
        });
      const admit = schedules.admitFixedScheduleRun(ref);
      const cancel = () => createScheduleMethods(mongoose).cancelFixedScheduleRun(ref);
      try {
        await Promise.race([entered.wait, admit]);
        // A parent CAS that has not executed yet is not recoverable.
        await expect(cancel()).resolves.toBe(false);
        proceed.open();
        await Promise.race([committed.wait, admit]);
        await expect(schedules.admitFixedScheduleRun(ref)).resolves.toBe(false);
        if (winner === 'recovery') {
          await expect(cancel()).resolves.toBe(true);
          acknowledge.open();
          await expect(admit).resolves.toBe(false);
        } else {
          const observed = gate();
          const recover = gate();
          const read = collection.findOne.bind(collection);
          const observation = jest
            .spyOn(collection, 'findOne')
            .mockImplementationOnce(async (...args) => {
              const result = await read(...args);
              observed.open();
              await recover.wait;
              return result;
            });
          const recovery = cancel();
          try {
            await Promise.race([observed.wait, recovery]);
            acknowledge.open();
            await expect(admit).resolves.toBe(true);
            recover.open();
            await expect(recovery).resolves.toBe(false);
          } finally {
            recover.open();
            await recovery.catch(() => undefined);
            observation.mockRestore();
          }
        }
        await expect(cancel()).resolves.toBe(winner === 'recovery');
        await expect(hold.held(scope, token)).resolves.toBe(winner === 'admission');
        await expect(schedules.admitFixedScheduleRun(ref)).resolves.toBe(false);
        expect(acquire).toHaveBeenCalledTimes(1);
      } finally {
        proceed.open();
        acknowledge.open();
        await admit.catch(() => undefined);
        acquire.mockRestore();
      }
    }),
);

it.each(['recovery decision', 'hold release'] as const)(
  'replays cancellation when the acknowledgment of the %s is lost',
  (step) =>
    inTenant(async () => {
      const ref = await reserve();
      const scope = { user: ref.userId, conversationId: ref.conversationId };
      const token = fixedOccurrenceToken(ref);
      const parent = mongoose.models.Conversation.collection;
      const runs = mongoose.models.ScheduleRun.collection;
      const acquire = parent.findOneAndUpdate.bind(parent);
      const lost = new Error('Mongo reply lost after commit');
      jest.spyOn(parent, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
        await acquire(...args);
        throw lost;
      });
      await expect(schedules.admitFixedScheduleRun(ref)).rejects.toBe(lost);
      const collection = step === 'hold release' ? parent : runs;
      const write = collection.updateOne.bind(collection);
      const fault = jest.spyOn(collection, 'updateOne');
      if (step === 'recovery decision') fault.mockImplementationOnce(write);
      fault.mockImplementationOnce(async (...args) => {
        await write(...args);
        throw lost;
      });
      await expect(schedules.cancelFixedScheduleRun(ref)).rejects.toBe(lost);
      fault.mockRestore();
      await schedules.recordRunOutcome({
        scheduleId: ref.scheduleId,
        scheduledFor: ref.scheduledFor,
        status: 'interrupted',
        clearConversationId: true,
        autoDisableAfterFailures: 3,
      });
      expect(
        await mongoose.models.ScheduleRun.exists({
          scheduleId: ref.scheduleId,
          status: 'started',
          fixedScheduleTarget: ref.conversationId,
        }),
      ).not.toBeNull();
      const successor = randomUUID();
      if (step === 'hold release') await expect(hold.acquire(scope, successor)).resolves.toBe(true);
      const replay = createScheduleMethods(mongoose);
      await expect(replay.cancelFixedScheduleRun(ref)).resolves.toBe(true);
      await expect(hold.held(scope, token)).resolves.toBe(false);
      await expect(hold.held(scope, successor)).resolves.toBe(step === 'hold release');
      await schedules.recordRunOutcome({
        scheduleId: ref.scheduleId,
        scheduledFor: ref.scheduledFor,
        status: 'interrupted',
        clearConversationId: true,
        autoDisableAfterFailures: 3,
      });
      expect(
        await mongoose.models.ScheduleRun.exists({
          scheduleId: ref.scheduleId,
          status: 'interrupted',
          bookkept: true,
          fixedScheduleTarget: { $exists: false },
          settledAt: { $type: 'date' },
        }),
      ).not.toBeNull();
      await expect(replay.cancelFixedScheduleRun(ref)).resolves.toBe(true);
      await expect(replay.admitFixedScheduleRun(ref)).resolves.toBe(false);
    }),
);

it.each([
  { expiredAt: new Date('2099-01-01') },
  { retentionDeadline: new Date('2099-01-01') },
  { agent_id: 'other' },
  { endpoint: 'openAI' },
  { isTemporary: true },
  { chatProjectId: 'moved' },
])('refuses a reserved occurrence after the chat changes: %j', (update) =>
  inTenant(async () => {
    const ref = await reserve();
    await mongoose.models.Conversation.updateOne(
      { conversationId: ref.conversationId },
      { $set: update },
    );
    await expect(schedules.admitFixedScheduleRun(ref)).resolves.toBe(false);
    expect(
      await mongoose.models.ScheduleRun.findOne({ scheduleId: ref.scheduleId }).select(
        '+fixedScheduleAdmission +fixedScheduleTarget',
      ),
    ).toMatchObject({ fixedScheduleAdmission: 'never_started' });
    expect(
      await mongoose.models.Conversation.countDocuments({
        conversationId: ref.conversationId,
        fixedScheduleHold: { $exists: true },
      }),
    ).toBe(0);
  }),
);

it('refuses a fixed create for any missing, foreign or expiring destination', () =>
  inTenant(async () => {
    const ref = await reserve();
    const source = await schedules.getScheduleById(ref.scheduleId, ref.userId);
    if (!source) throw new Error('Missing schedule fixture');
    const { _id, ...data } = source;
    const input = { ...data, id: randomUUID() };
    await expect(
      schedules.createSchedule({ ...input, targetConversationId: randomUUID() }),
    ).rejects.toBeInstanceOf(FixedScheduleConflict);
    await expect(
      schedules.createSchedule({ ...input, user: new mongoose.Types.ObjectId() }),
    ).rejects.toBeInstanceOf(FixedScheduleConflict);
    await expect(
      inTenant(() => schedules.createSchedule({ ...input, tenantId: 'tenant-b' }), 'tenant-b'),
    ).rejects.toBeInstanceOf(FixedScheduleConflict);
    await mongoose.models.Message.create({
      ...message(ref.conversationId),
      user: ref.userId,
      expiredAt: new Date('2099-01-01'),
    });
    await expect(schedules.createSchedule(input)).rejects.toBeInstanceOf(FixedScheduleConflict);
    await expect(schedules.admitFixedScheduleRun(ref)).resolves.toBe(false);
    await expect(
      hold.claim({ user: ref.userId, conversationId: ref.conversationId }),
    ).resolves.toBeUndefined();
  }));

it('cannot retarget a fixed schedule or change its agent', () =>
  inTenant(async () => {
    const ref = await reserve();
    await expect(
      schedules.updateScheduleById(ref.scheduleId, ref.userId, {
        targetConversationId: randomUUID(),
      }),
    ).rejects.toBeInstanceOf(FixedScheduleConflict);
    await expect(
      schedules.updateScheduleById(ref.scheduleId, ref.userId, { target: 'new' }),
    ).resolves.toBeNull();
    await expect(
      schedules.updateScheduleById(ref.scheduleId, ref.userId, { agent_id: 'other' }),
    ).resolves.toBeNull();
    await expect(schedules.admitFixedScheduleRun({ ...ref, agentId: 'other' })).resolves.toBe(
      false,
    );
    await expect(schedules.admitFixedScheduleRun({ ...ref, configRevision: 1 })).resolves.toBe(
      false,
    );
    await expect(schedules.admitFixedScheduleRun(ref)).resolves.toBe(true);
  }));

it('does not displace a competing occurrence or authorize a second hold attempt', () =>
  inTenant(async () => {
    const ref = await reserve();
    const scope = { user: ref.userId, conversationId: ref.conversationId };
    const token = randomUUID();
    await expect(hold.acquire(scope, token)).resolves.toBe(true);
    await expect(schedules.admitFixedScheduleRun(ref)).resolves.toBe(false);
    await expect(schedules.cancelFixedScheduleRun(ref)).resolves.toBe(true);
    await expect(hold.held(scope, token)).resolves.toBe(true);
    await hold.release(scope, token);
    await expect(schedules.admitFixedScheduleRun(ref)).resolves.toBe(false);
  }));

it('scrubs the immutable destination when erasing a fixed schedule', () =>
  inTenant(async () => {
    const ref = await reserve();
    await mongoose.models.ScheduleRun.deleteOne({ scheduleId: ref.scheduleId });
    await mongoose.models.Schedule.updateOne(
      { id: ref.scheduleId },
      { $set: { clientRequestId: randomUUID() } },
    );
    await schedules.markScheduleDeleting(ref.scheduleId, ref.userId);
    await expect(schedules.eraseScheduleIfDrained(ref.scheduleId)).resolves.toBe(true);
    const tombstone = await mongoose.models.Schedule.findOne({ id: ref.scheduleId }).lean();
    expect(tombstone).toMatchObject({ erased: true });
    expect(tombstone).not.toHaveProperty('target');
    expect(tombstone).not.toHaveProperty('targetConversationId');
  }));
