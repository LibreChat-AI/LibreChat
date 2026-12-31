import { tenantStorage } from '@librechat/data-schemas';
import type { Agents } from 'librechat-data-provider';
import { isChildThreadJob, isListedChatJob, isBackgroundChildJob } from '~/stream/metadata';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';

jest.spyOn(console, 'log').mockImplementation();

const pendingAction = (
  streamId: string,
  expiresAt = Date.now() + 60_000,
): Agents.PendingAction => ({
  actionId: `action-${streamId}`,
  streamId,
  conversationId: streamId,
  payload: {
    type: 'ask_user_question',
    question: { question: 'Continue?' },
  },
  createdAt: Date.now(),
  expiresAt,
});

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

  it('reports the owner’s parent chat while a helper outlives the answer, then clears it', async () => {
    const start = (stream: string, owner: string, parent: string) =>
      manager.createJob(stream, owner, stream, {
        initialMetadata: { subagentTaskId: stream, subagentParentConversationId: parent },
      });
    await start('helper', userId, chatId);
    await start('foreign', 'other', 'their-chat');
    await start('private', userId, 'fixed-schedule:internal');
    await tenantStorage.run({ tenantId: 'other' }, () => start('tenant', userId, 'elsewhere'));
    expect(await manager.getActiveChatsForUser(userId)).toMatchObject({
      activeJobIds: [chatId],
      besideJobIds: [chatId],
    });
    await manager.completeJob(chatId);
    expect(await manager.getActiveChatsForUser(userId)).toMatchObject({
      activeJobIds: [],
      besideJobIds: [chatId],
    });
    await manager.completeJob('helper');
    expect((await manager.getActiveChatsForUser(userId)).besideJobIds).toBeUndefined();
    expect((await manager.getActiveChatsForUser('other')).besideJobIds).toEqual(['their-chat']);
  });

  it('names the chat that a run with a stream of its own writes into', async () => {
    await manager.createJob('resp_1', userId, 'api-chat', {
      initialMetadata: { writesChat: true },
    });
    await manager.createJob('resp_2', userId, 'unstored-chat');

    const active = await manager.getActiveChatsForUser(userId);
    expect(active.activeJobIds).toEqual([chatId]);
    expect(active.answering).toEqual({ 'api-chat': ['resp_1'] });
  });

  it('names as stoppable only the background responses that are under way', async () => {
    const start = (id: string, endpoint: string, external: boolean) =>
      manager.createJob(id, userId, `chat-of-${id}`, {
        initialMetadata: {
          writesChat: true,
          endpoint,
          ...(external && { terminalPersistenceOwner: 'external' as const }),
        },
      });
    await start('resp_plain', 'responses', false);
    await start('chatcmpl_1', 'chat.completions', false);
    await start('resp_waits', 'responses', true);
    const { createdAt } = await start('resp_1', 'responses', true);
    await jobStore.updateJob('resp_waits', {
      status: 'requires_action',
      pendingAction: pendingAction('resp_waits'),
    });
    const read = async () => (await manager.getActiveChatsForUser(userId)).stoppableRunIds;
    expect((await read())?.sort()).toEqual(['resp_1', 'resp_waits']);

    const ended = { status: 'complete' as const, completedAt: Date.now() };
    await jobStore.updateJob('resp_1', { ...ended, terminalPersistencePending: true }, createdAt);
    await expect(read()).resolves.toEqual(['resp_waits']);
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
    expect(active).toEqual({
      activeJobIds: [chatId],
      waitingJobIds: [],
      answering: { 'api-chat': ['resp_1'] },
    });

    await jobStore.finalizeTerminalPersistence('resp_1', createdAt, '{}');
    await expect(manager.getActiveChatsForUser(userId)).resolves.toEqual({
      activeJobIds: [chatId],
      waitingJobIds: [],
      answering: {},
    });
  });

  it('names only this user and tenant listed chats with live requires_action prompts in waitingJobIds', async () => {
    const waitingChat = 'waiting-chat';
    const expiredChat = 'expired-chat';
    const otherUserChat = 'other-user-chat';
    const tenantAChat = 'tenant-a-chat';
    const tenantBChat = 'tenant-b-chat';
    const privateScheduleChat = 'fixed-schedule:sched-1:occ-1';
    const apiChatRun = 'resp_waiting';

    const pause = async (
      streamId: string,
      owner: string,
      conversationId: string,
      opts: {
        tenantId?: string;
        expiresAt?: number;
        initialMetadata?: Parameters<GenerationJobManagerClass['createJob']>[3] extends infer O
          ? O extends { initialMetadata?: infer M }
            ? M
            : never
          : never;
      } = {},
    ) => {
      const create = () =>
        manager.createJob(streamId, owner, conversationId, {
          initialMetadata: opts.initialMetadata,
        });
      const { createdAt } = await (opts.tenantId
        ? tenantStorage.run({ tenantId: opts.tenantId }, create)
        : create());
      await jobStore.updateJob(
        streamId,
        {
          status: 'requires_action',
          pendingAction: pendingAction(streamId, opts.expiresAt),
        },
        createdAt,
      );
    };

    await pause(waitingChat, userId, waitingChat);
    await pause(expiredChat, userId, expiredChat, { expiresAt: Date.now() - 1_000 });
    await pause(otherUserChat, 'other-user', otherUserChat);
    await pause(tenantAChat, userId, tenantAChat, { tenantId: 'tenant-a' });
    await pause(tenantBChat, userId, tenantBChat, { tenantId: 'tenant-b' });
    await pause(privateScheduleChat, userId, privateScheduleChat);
    await pause(apiChatRun, userId, 'api-chat-2', { initialMetadata: { writesChat: true } });
    await pause('subagent-waiting', userId, 'subagent-waiting', {
      initialMetadata: { subagentTaskId: 'task-2', subagentParentConversationId: chatId },
    });
    await pause('event-waiting', userId, 'event-waiting', {
      initialMetadata: { agentEventBindingId: 'binding-2' },
    });

    const ownerDefault = await manager.getActiveChatsForUser(userId);
    expect(ownerDefault.activeJobIds.sort()).toEqual([chatId, waitingChat].sort());
    expect(ownerDefault.waitingJobIds).toEqual([waitingChat]);
    expect(ownerDefault.answering).toEqual({ 'api-chat-2': [apiChatRun] });

    const ownerTenantA = await manager.getActiveChatsForUser(userId, 'tenant-a');
    expect(ownerTenantA).toEqual({
      activeJobIds: [tenantAChat],
      waitingJobIds: [tenantAChat],
      answering: {},
    });

    const ownerTenantB = await manager.getActiveChatsForUser(userId, 'tenant-b');
    expect(ownerTenantB).toEqual({
      activeJobIds: [tenantBChat],
      waitingJobIds: [tenantBChat],
      answering: {},
    });

    const other = await manager.getActiveChatsForUser('other-user');
    expect(other).toEqual({
      activeJobIds: [otherUserChat],
      waitingJobIds: [otherUserChat],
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
