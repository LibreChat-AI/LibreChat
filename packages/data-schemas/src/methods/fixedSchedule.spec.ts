import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { RetentionMode } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createFixedScheduleHold,
  FixedScheduleConflict,
  withFixedScheduleWriter,
} from './fixedSchedule';
import { createConversationMethods } from './conversation';
import { tenantStorage } from '~/config/tenantContext';
import { createMessageMethods } from './message';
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
