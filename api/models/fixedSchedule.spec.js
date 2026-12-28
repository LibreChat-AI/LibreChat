const mongoose = require('mongoose');
const { randomUUID } = require('node:crypto');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { RetentionMode } = require('librechat-data-provider');
const {
  createModels,
  tenantStorage,
  createFixedScheduleHold,
  withFixedScheduleWriter,
} = require('@librechat/data-schemas');

const mockStores = [];
jest.mock('@librechat/data-schemas', () => {
  const actual = jest.requireActual('@librechat/data-schemas');
  return {
    ...actual,
    createResponseStorage: (...args) => {
      const storage = actual.createResponseStorage(...args);
      mockStores.push(storage);
      return storage;
    },
  };
});
jest.mock('~/server/services/Config', () => ({ getAppConfig: async () => ({}) }));

const db = require('./index');
require('~/server/services/Responses');
require('~/server/services/Channels');

let mongo;
const userId = '507f1f77bcf86cd799439011';
const tenantId = 'fixed-storage';
const run = (work, tenant = tenantId) => tenantStorage.run({ tenantId: tenant }, work);
const hold = createFixedScheduleHold(mongoose);
const conflict = { code: 'fixed_schedule_conflict' };
const context = { userId };
const message = (conversationId) => ({ conversationId, messageId: randomUUID(), text: 'Turn' });

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ instanceOpts: [{ args: ['--nounixsocket'] }] });
  createModels(mongoose);
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  await mongoose.models.Message.createIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('fences real model and Responses writers on a fresh dispatch-disabled server', async () => {
  await run(async () => {
    const scope = { user: userId, conversationId: randomUUID() };
    const { conversationId } = scope;
    const convo = { conversationId, endpoint: 'agents', agent_id: 'agent-fixed' };
    await db.saveConvo(context, convo);
    const row = message(conversationId);
    await expect(db.saveMessage(context, row)).resolves.toMatchObject(row);
    const token = randomUUID();
    expect(await hold.acquire(scope, token)).toBe(true);
    // Reconnect to the same durable data. The production writers have never enabled dispatch.
    await mongoose.disconnect();
    await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
    // An ordinary writer's claim is a primary read of the hold; failing it must fail closed.
    const claim = jest
      .spyOn(mongoose.models.Conversation.collection, 'findOne')
      .mockRejectedValueOnce(new Error('Mongo unavailable'));
    try {
      const refused = message(conversationId);
      await expect(db.saveMessage(context, refused)).rejects.toThrow('Mongo unavailable');
      expect(await mongoose.models.Message.exists({ messageId: refused.messageId })).toBeNull();
    } finally {
      claim.mockRestore();
    }
    await expect(db.saveMessage(context, message(conversationId))).rejects.toMatchObject(conflict);
    for (const update of [
      { text: 'Edit' },
      { isUserSubmitted: true },
      { userSubmittedPaths: ['/text'] },
      { userSubmittedMessageFieldPaths: ['/text'] },
    ]) {
      await expect(
        db.updateMessage(userId, { messageId: row.messageId, ...update }),
      ).rejects.toMatchObject(conflict);
    }
    await expect(
      db.stampForcedRetention(
        { ...context, interfaceConfig: { retentionMode: RetentionMode.EPHEMERAL } },
        scope,
      ),
    ).rejects.toMatchObject(conflict);
    const change = {
      action: 'insert',
      parentMessageId: row.messageId,
      role: 'user',
      text: 'Playground',
      requestId: randomUUID(),
      revision: null,
    };
    await expect(db.changePlayground(scope, change, 2, async () => {})).resolves.toEqual({
      code: 'conversation_busy',
    });
    const next = message(conversationId);
    const write = () => db.saveMessage(context, next);
    await expect(
      withFixedScheduleWriter({ ...scope, tenantId, token: randomUUID() }, write),
    ).rejects.toMatchObject(conflict);
    await expect(
      withFixedScheduleWriter({ ...scope, tenantId, token }, write),
    ).resolves.toMatchObject(next);
    await expect(
      run(() => db.updateMessage(userId, { messageId: row.messageId, text: 'Foreign' }), 'other'),
    ).rejects.toThrow('Message not found');

    expect(mockStores).toHaveLength(3);
    const pending = [];
    const owner = { userId, tenantId };
    for (const storage of mockStores) {
      const responseId = `resp_${randomUUID()}`;
      const reserved = await storage.reserve({
        ...owner,
        responseId,
        requestKey: responseId,
        fingerprint: responseId,
        agentId: 'agent-fixed',
        requestJSON: '{}',
        conversationId,
        parentMessageId: row.messageId,
      });
      expect(reserved.ok).toBe(true);
      const enrolled = await storage.publish(owner, responseId, reserved.record.revision, {
        status: 'in_progress',
        generationCreatedAt: 17,
        responseJSON: '{}',
      });
      expect(enrolled.ok).toBe(true);
      const receipt = {
        generationCreatedAt: 17,
        providerExecutionId: 'execution',
        status: 'completed',
        responseJSON: '{}',
        turnJSON: '{}',
      };
      const staged = await storage.stageTerminal(
        owner,
        responseId,
        { execution: enrolled.record },
        receipt,
      );
      expect(staged.ok).toBe(true);
      const finish = () =>
        storage.finishTerminal(owner, responseId, staged.record.revision, receipt, {
          intentJSON: receipt.turnJSON,
          context,
          conversation: convo,
          initialAgentId: null,
          messages: [
            { ...message(conversationId), messageId: responseId, parentMessageId: row.messageId },
          ],
        });
      await expect(finish()).rejects.toMatchObject(conflict);
      expect(await mongoose.models.Message.exists({ messageId: responseId })).toBeNull();
      pending.push(finish);
    }
    await expect(db.saveMessage(context, message(conversationId))).rejects.toMatchObject(conflict);
    await hold.release(scope, token);
    for (const finish of pending) await expect(finish()).resolves.toMatchObject({ ok: true });
    await expect(
      db.updateMessage(userId, { messageId: row.messageId, text: 'Released' }),
    ).resolves.toMatchObject({ text: 'Released' });
    await expect(db.changePlayground(scope, change, 2, async () => {})).resolves.toEqual({
      messageId: expect.any(String),
    });
  });
});
