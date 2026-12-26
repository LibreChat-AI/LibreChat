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

describe('createApprovalExpiredHandler', () => {
  let manager: GenerationJobManagerClass;

  beforeEach(() => {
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

  it('saves the reason on the paused reply when the pause expires, and settles the host once', async () => {
    const appendPausedMessageError = jest.fn().mockResolvedValue(true);
    const settle = jest.fn().mockResolvedValue(undefined);
    manager.setApprovalExpiredHandler(
      createApprovalExpiredHandler({ appendPausedMessageError }, settle),
    );
    const action = await pause('conversation-expiry');

    await expect(manager.expireApproval('conversation-expiry', action.actionId)).resolves.toBe(
      true,
    );
    await expect(manager.expireApproval('conversation-expiry', action.actionId)).resolves.toBe(
      false,
    );

    expect(appendPausedMessageError).toHaveBeenCalledTimes(1);
    expect(appendPausedMessageError).toHaveBeenCalledWith({
      user: 'user-1',
      conversationId: 'conversation-expiry',
      messageId: 'reply-1',
      error: APPROVAL_EXPIRED_ERROR,
      endedAt: expect.any(Date),
    });
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('saves the reason when the answer arrives just after the deadline', async () => {
    const appendPausedMessageError = jest.fn().mockResolvedValue(true);
    const settle = jest.fn().mockResolvedValue(undefined);
    manager.setApprovalExpiredHandler(
      createApprovalExpiredHandler({ appendPausedMessageError }, settle),
    );
    const action = await pause('conversation-late', 60_000);
    const later = Date.now() + 120_000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later);

    await expect(manager.approvals.resolve('conversation-late', action.actionId)).resolves.toBe(
      false,
    );
    clock.mockRestore();

    expect(appendPausedMessageError).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('still settles the host, and keeps the work owed, when the reason cannot be saved', async () => {
    const appendPausedMessageError = jest.fn().mockRejectedValue(new Error('database down'));
    const settle = jest.fn().mockResolvedValue(undefined);
    const handler = createApprovalExpiredHandler({ appendPausedMessageError }, settle);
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

    await expect(handler('c-1', job)).rejects.toThrow('database down');
    expect(settle).toHaveBeenCalledWith('c-1', job);
  });
});
