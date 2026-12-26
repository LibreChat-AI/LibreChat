import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels, runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { Agents } from 'librechat-data-provider';
import { InMemoryEventTransport } from './implementations/InMemoryEventTransport';
import { InMemoryJobStore } from './implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from './GenerationJobManager';
import { APPROVAL_EXPIRED_ERROR } from './interfaces/IJobStore';
import { buildPendingAction } from '~/agents/hitl/policy';
import { createApprovalExpiredHandler } from './expiry';

jest.spyOn(console, 'log').mockImplementation();

const question: Agents.AskUserQuestionInterruptPayload = {
  type: 'ask_user_question',
  question: { question: 'Which fruit?' },
};
const notice = { type: 'error', error: APPROVAL_EXPIRED_ERROR };

describe('createApprovalExpiredHandler', () => {
  let server: MongoMemoryServer;
  let manager: GenerationJobManagerClass;
  let methods: ReturnType<typeof createMethods>;

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri());
    createModels(mongoose);
    methods = createMethods(mongoose);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await server.stop();
  });

  beforeEach(async () => {
    await mongoose.models.Message.deleteMany({});
    manager = new GenerationJobManagerClass();
    manager.configure({
      jobStore: new InMemoryJobStore({ ttlAfterComplete: 60000 }),
      eventTransport: new InMemoryEventTransport(),
      isRedis: false,
      cleanupOnComplete: false,
    });
    manager.initialize();
  });

  afterEach(async () => {
    await manager.destroy();
  });

  const pause = async (streamId: string, ttlMs?: number) => {
    await manager.createJob(streamId, 'user-1', streamId);
    await manager.updateMetadata(streamId, { responseMessageId: 'reply-1' });
    const action = buildPendingAction(question, {
      streamId,
      conversationId: streamId,
      runId: 'run-1',
      responseMessageId: 'reply-1',
      ttlMs,
    });
    expect(await manager.approvals.pause(streamId, action)).toBe(true);
    return action;
  };

  const reply = async (conversationId: string) => {
    await mongoose.models.Message.create({
      messageId: 'reply-1',
      conversationId,
      user: 'user-1',
      unfinished: true,
      content: [{ type: 'text', text: 'Let me ask.' }],
    });
  };

  /** Every stored copy of the reply, whichever tenant owns it. */
  const stored = () =>
    runAsSystem(async () =>
      mongoose.models.Message.find({ messageId: 'reply-1' })
        .sort({ tenantId: 1 })
        .lean<Array<{ tenantId?: string; content: unknown[] }>>(),
    );

  it("saves the reason once, on the paused reply of the job's own tenant", async () => {
    const settle = jest.fn().mockResolvedValue(undefined);
    manager.setApprovalExpiredHandler(createApprovalExpiredHandler(methods, settle));
    const tenant = { tenantId: 'tenant-a', userId: 'user-1' };
    await reply('conversation-expiry');
    await tenantStorage.run(tenant, () => reply('conversation-expiry'));
    const action = await tenantStorage.run(tenant, () => pause('conversation-expiry'));

    await expect(manager.expireApproval('conversation-expiry', action.actionId)).resolves.toBe(
      true,
    );
    await expect(manager.expireApproval('conversation-expiry', action.actionId)).resolves.toBe(
      false,
    );

    const [untenanted, owned] = await stored();
    expect(untenanted.content).toHaveLength(1);
    expect(owned.tenantId).toBe('tenant-a');
    expect(owned.content).toEqual([{ type: 'text', text: 'Let me ask.' }, notice]);
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('saves the reason when the answer arrives just after the deadline', async () => {
    const settle = jest.fn().mockResolvedValue(undefined);
    manager.setApprovalExpiredHandler(createApprovalExpiredHandler(methods, settle));
    await reply('conversation-late');
    const action = await pause('conversation-late', 60_000);
    const later = Date.now() + 120_000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later);

    await expect(manager.approvals.resolve('conversation-late', action.actionId)).resolves.toBe(
      false,
    );
    clock.mockRestore();

    const [saved] = await stored();
    expect(saved.content).toEqual([{ type: 'text', text: 'Let me ask.' }, notice]);
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('still settles the host, and keeps the work owed, when the reason cannot be saved', async () => {
    const offline = new mongoose.Mongoose();
    offline.set('bufferCommands', false);
    createModels(offline);
    const settle = jest.fn().mockResolvedValue(undefined);
    const handler = createApprovalExpiredHandler(createMethods(offline), settle);
    const job = {
      streamId: 'c-1',
      userId: 'user-1',
      conversationId: 'c-1',
      responseMessageId: 'reply-1',
      createdAt: 1,
      completedAt: 2,
      syncSent: false,
      status: 'aborted' as const,
    };

    await expect(handler('c-1', job)).rejects.toThrow('bufferCommands');
    expect(settle).toHaveBeenCalledWith('c-1', job);
  });
});
