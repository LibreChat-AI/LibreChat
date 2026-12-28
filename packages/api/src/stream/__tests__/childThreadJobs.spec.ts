import { isChildThreadJob, isListedChatJob, isBackgroundChildJob } from '~/stream/metadata';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';

jest.spyOn(console, 'log').mockImplementation();

describe('child-thread jobs in the active chat list', () => {
  const userId = 'owner';
  const chatId = 'chat-conversation';
  const childId = 'child-thread-conversation';
  let manager: GenerationJobManagerClass;
  let jobStore: InMemoryJobStore;

  beforeEach(async () => {
    jobStore = new InMemoryJobStore({ ttlAfterComplete: 60000 });
    manager = new GenerationJobManagerClass();
    manager.configure({
      jobStore,
      eventTransport: new InMemoryEventTransport(),
      isRedis: false,
      cleanupOnComplete: false,
    });
    manager.initialize();
    await manager.createJob(chatId, userId, chatId);
    await manager.createJob(childId, userId, childId, {
      initialMetadata: { agentEventBindingId: 'binding-1' },
    });
  });

  afterEach(async () => {
    await manager.destroy();
  });

  it('leaves a running child thread out of the active chat list', async () => {
    await expect(manager.getActiveJobIdsForUser(userId)).resolves.toEqual([chatId]);
  });

  it('keeps the child thread in the unfiltered store read', async () => {
    const active = await jobStore.getActiveJobIdsByUser(userId);
    expect(active.sort()).toEqual([chatId, childId].sort());
  });

  it('still serves the child thread job to its own status and stream reads', async () => {
    const job = await manager.getJob(childId);
    expect(job).toMatchObject({ status: 'running' });
    expect(job?.metadata.userId).toBe(userId);
  });

  it('still counts the child thread for owner cleanup', async () => {
    const blocking = await manager.getCleanupBlockingJobIdsForUser(userId);
    expect(blocking).toContain(childId);
    expect(blocking).toContain(chatId);
  });

  it('lists nothing when only a child thread is running', async () => {
    await manager.completeJob(chatId);
    await expect(manager.getActiveJobIdsForUser(userId)).resolves.toEqual([]);
  });

  it('leaves a running background child out of the active chat list', async () => {
    const backgroundId = 'background-child-thread';
    await manager.createJob(backgroundId, userId, backgroundId, {
      initialMetadata: { subagentTaskId: 'task-1', subagentParentConversationId: chatId },
    });

    await expect(manager.getActiveJobIdsForUser(userId)).resolves.toEqual([chatId]);
    const job = await manager.getJob(backgroundId);
    expect(job?.metadata).toMatchObject({
      subagentTaskId: 'task-1',
      subagentParentConversationId: chatId,
    });
  });

  it('names the chat that a run with a stream of its own writes into', async () => {
    await manager.createJob('resp_1', userId, 'api-chat', {
      initialMetadata: { writesChat: true },
    });
    await manager.createJob('resp_2', userId, 'unstored-chat');

    const active = await manager.getActiveChatsForUser(userId);
    expect(active.activeJobIds.sort()).toEqual([chatId, 'resp_1', 'resp_2'].sort());
    expect(active.answering).toEqual({ 'api-chat': ['resp_1'] });
  });

  it('names the chat of a run that has ended until its answer is stored', async () => {
    const { createdAt } = await manager.createJob('resp_1', userId, 'api-chat', {
      initialMetadata: { writesChat: true },
    });
    await jobStore.updateJob(
      'resp_1',
      { status: 'complete', completedAt: Date.now(), terminalPersistencePending: true },
      createdAt,
    );
    const active = await manager.getActiveChatsForUser(userId);
    expect(active).toEqual({ activeJobIds: [chatId], answering: { 'api-chat': ['resp_1'] } });

    await jobStore.finalizeTerminalPersistence('resp_1', createdAt, '{}');
    await expect(manager.getActiveChatsForUser(userId)).resolves.toEqual({
      activeJobIds: [chatId],
      answering: {},
    });
  });

  it('tells a background child apart from an event-bound one', () => {
    expect(isBackgroundChildJob({ subagentTaskId: 'task-1' })).toBe(true);
    expect(isBackgroundChildJob({ subagentTaskId: '' })).toBe(false);
    expect(isBackgroundChildJob({})).toBe(false);
    expect(isChildThreadJob({ subagentTaskId: 'task-1' })).toBe(true);
    expect(isListedChatJob({ subagentTaskId: 'task-1' })).toBe(false);
  });

  it('reads the child-thread marker from the event binding', () => {
    expect(isChildThreadJob({ agentEventBindingId: 'binding-1' })).toBe(true);
    expect(isChildThreadJob({ agentEventBindingId: '' })).toBe(false);
    expect(isChildThreadJob({})).toBe(false);
    expect(isListedChatJob({})).toBe(true);
    expect(isListedChatJob({ agentEventBindingId: 'binding-1' })).toBe(false);
  });
});
