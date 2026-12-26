import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels, runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { Agents } from 'librechat-data-provider';
import { InMemoryEventTransport } from './implementations/InMemoryEventTransport';
import { InMemoryJobStore } from './implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from './GenerationJobManager';
import { APPROVAL_EXPIRED_ERROR } from './interfaces/IJobStore';
import { buildPendingAction } from '~/agents/hitl/policy';
import { createExpiryReasonWriter } from './expiry';

jest.spyOn(console, 'log').mockImplementation();

const question: Agents.AskUserQuestionInterruptPayload = {
  type: 'ask_user_question',
  question: { question: 'Which fruit?' },
};
const notice = { type: 'error', error: APPROVAL_EXPIRED_ERROR };

describe('an approval that expires', () => {
  let server: MongoMemoryServer;
  let manager: GenerationJobManagerClass;
  let store: InMemoryJobStore;
  const settle = jest.fn();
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
    store = new InMemoryJobStore({ ttlAfterComplete: 60000 });
    manager.configure({
      jobStore: store,
      eventTransport: new InMemoryEventTransport(),
      isRedis: false,
      cleanupOnComplete: false,
    });
    manager.initialize();
    settle.mockReset().mockResolvedValue(undefined);
    manager.setApprovalExpiredHandler(settle);
    manager.setExpiryReasonWriter(createExpiryReasonWriter(methods));
  });

  afterEach(async () => {
    await manager.destroy();
  });

  const pause = async (streamId: string, ttlMs?: number, isEnding = false) => {
    const job = await manager.createJob(streamId, 'user-1', streamId);
    if (isEnding) {
      const executionId = job.metadata.providerExecutionId!;
      await manager.beginProviderExecution(streamId, job.createdAt, executionId);
    }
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

  /** Follows the stream, and reads the stored reply at the moment the error arrives. */
  const follow = (streamId: string) => {
    let attached: Promise<unknown> = Promise.resolve();
    const content = new Promise<unknown[]>((resolve, reject) => {
      const onError = () => void stored().then(([saved]) => resolve(saved.content), reject);
      attached = manager.subscribe(streamId, () => undefined, undefined, onError);
    });
    return { attached, content };
  };

  /** Another server's clean-up found the pause expired. It can only change the job. */
  const expireElsewhere = async (streamId: string) => {
    const job = (await store.getJob(streamId))!;
    await store.transitionStatus(streamId, {
      from: 'requires_action',
      to: 'aborted',
      clear: ['pendingAction', 'pendingActionId'],
      expectCreatedAt: job.createdAt,
      patch: {
        error: APPROVAL_EXPIRED_ERROR,
        completedAt: Date.now(),
        terminalHostActionPending: true,
      },
    });
  };
  const sweep = () => (manager as unknown as { cleanup(): Promise<void> }).cleanup();

  it("saves the reason once, on the paused reply of the job's own tenant", async () => {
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
    manager.setExpiryReasonWriter(createExpiryReasonWriter(createMethods(offline)));
    await reply('conversation-offline');
    const action = await pause('conversation-offline');
    const seen = follow('conversation-offline');
    await seen.attached;

    await manager.expireApproval('conversation-offline', action.actionId);
    expect(await seen.content).toHaveLength(1);
    expect(settle).toHaveBeenCalledTimes(1);
    expect(await store.getJob('conversation-offline')).toMatchObject({
      terminalHostActionPending: true,
    });

    manager.setExpiryReasonWriter(createExpiryReasonWriter(methods));
    await sweep();
    expect((await stored())[0].content).toContainEqual(notice);
    expect(await store.getJob('conversation-offline')).not.toHaveProperty(
      'terminalHostActionPending',
    );
  });

  describe('when the live stream ends with the reason', () => {
    it('has saved it for a browser that follows a pause another server expired', async () => {
      await reply('conversation-elsewhere');
      await pause('conversation-elsewhere');
      const seen = follow('conversation-elsewhere');
      await seen.attached;
      await expireElsewhere('conversation-elsewhere');
      await sweep();
      expect(await seen.content).toContainEqual(notice);
    });

    it('has saved it while the paused run is still ending', async () => {
      await reply('conversation-ending');
      await pause('conversation-ending', undefined, true);
      const seen = follow('conversation-ending');
      await seen.attached;
      await expireElsewhere('conversation-ending');
      await sweep();
      expect(await seen.content).toContainEqual(notice);
      expect(settle).not.toHaveBeenCalled();
    });

    it('has saved it for a browser that comes before the sweep', async () => {
      await reply('conversation-reload');
      await pause('conversation-reload');
      await expireElsewhere('conversation-reload');
      expect(await follow('conversation-reload').content).toContainEqual(notice);
    });
  });
});
