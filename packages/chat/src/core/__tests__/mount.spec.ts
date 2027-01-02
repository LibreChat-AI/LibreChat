import { Constants, EModelEndpoint } from 'librechat-data-provider';
import type {
  TMessage,
  TSubmission,
  TConversation,
  ChatTransportOptions,
} from 'librechat-data-provider';
import type { ResumableHost, StreamStatusResponse } from '../resumable';
import {
  ResumableRun,
  mountSubmission,
  releaseSubmission,
  hydrateSubmissionMessages,
} from '../resumable';
import { createHost, createScheduler } from '../__fixtures__/resumable';

const submission = {
  userMessage: { messageId: 'u-1', conversationId: 'c-1', isCreatedByUser: true, text: 'Hi' },
  initialResponse: { messageId: 'u-1_', conversationId: 'c-1' } as TMessage,
  conversation: { conversationId: 'c-1', endpoint: 'agents' },
  endpointOption: { endpoint: 'agents' },
} as unknown as TSubmission;

const newChat = {
  ...submission,
  userMessage: { ...submission.userMessage, conversationId: null },
  conversation: { conversationId: Constants.NEW_CONVO, endpoint: 'agents' },
} as unknown as TSubmission;

const flush = () => new Promise((resolve) => setImmediate(resolve));

const setup = () => {
  const fetchStatus = jest.fn<Promise<StreamStatusResponse>, [string]>();
  const host: ResumableHost = createHost(fetchStatus);
  const run = new ResumableRun(createScheduler().scheduler);
  return { host, run, fetchStatus };
};

describe('mountSubmission', () => {
  it('re-attaches a resume submission without starting a generation', () => {
    const { host, run } = setup();
    mountSubmission(run, host, {
      ...submission,
      resumeStreamId: 'c-1',
      resumeGenerationCreatedAt: 2000,
      resumeGenerationProtocolVersion: 2,
    } as TSubmission);
    expect(host.queue.clearSupersededMarkers).toHaveBeenCalledWith('c-1', expect.any(Function));
    const [, isSameGeneration] = (host.queue.clearSupersededMarkers as jest.Mock).mock.calls[0];
    expect(isSameGeneration(2000)).toBe(true);
    expect(isSameGeneration(1000)).toBe(false);
    expect(host.start).not.toHaveBeenCalled();
    expect(host.cache.addActiveJob).toHaveBeenCalledWith('c-1');
    expect(host.stream.reconnectToStream).toHaveBeenCalledWith(
      expect.objectContaining({ url: expect.stringContaining('resume=true') }),
      expect.anything(),
    );
  });

  it.each([
    ['an untitled chat', { title: 'New Chat' }, true],
    ['a chat with no title yet', { title: null }, true],
    ['a titled chat', { title: 'Saved title' }, false],
    ['a chat the user renamed', { title: 'New Chat', titleSetByUser: true }, false],
  ])('asks again for a pending title when re-attaching %s', (_case, cached, queued) => {
    const { host, run } = setup();
    (host.cache.getConversation as jest.Mock).mockReturnValue({
      conversationId: 'c-1',
      ...cached,
    });
    mountSubmission(run, host, {
      ...submission,
      resumeStreamId: 'c-1',
      resumeGenerationCreatedAt: 2000,
      resumeGenerationProtocolVersion: 2,
    } as TSubmission);
    if (queued) {
      expect(host.cache.queueTitleGeneration).toHaveBeenCalledWith('c-1', { restored: true });
    } else {
      expect(host.cache.queueTitleGeneration).not.toHaveBeenCalled();
    }
  });

  it('does not ask for a title when re-attaching a temporary chat', () => {
    const { host, run } = setup();
    mountSubmission(run, host, {
      ...submission,
      isTemporary: true,
      resumeStreamId: 'c-1',
      resumeGenerationCreatedAt: 2000,
      resumeGenerationProtocolVersion: 2,
    } as TSubmission);
    expect(host.cache.queueTitleGeneration).not.toHaveBeenCalled();
  });

  it('hydrates the missing acknowledged wake-up branch before attaching', async () => {
    const { host, run } = setup();
    const reply = { messageId: 'wakeup-reply', parentMessageId: 'wakeup-user' };
    const history = [{ messageId: 'wakeup-user' }, reply];
    (host.cache.fetchMessages as jest.Mock).mockResolvedValue([...history, submission.userMessage]);
    (host.start as jest.Mock).mockResolvedValue({
      streamId: 'c-1',
      generationCreatedAt: 5,
      parentMessageId: reply.messageId,
    });
    mountSubmission(run, host, {
      ...submission,
      messages: [],
      userMessage: { ...submission.userMessage, parentMessageId: 'older' },
    });
    await flush();
    expect(host.cache.fetchMessages).toHaveBeenCalledWith('c-1', true);
    expect(run.submission).toMatchObject({
      messages: history,
      userMessage: { parentMessageId: reply.messageId },
    });
    expect(host.stream.reconnectToStream).toHaveBeenCalledTimes(1);
  });

  it('starts a new chat, creates its optimistic records and attaches', async () => {
    const { host, run } = setup();
    (host.start as jest.Mock).mockResolvedValue({ streamId: 'c-9', generationCreatedAt: 5 });
    mountSubmission(run, host, newChat);
    await flush();
    expect(host.cache.queueTitleGeneration).toHaveBeenCalledWith('c-9');
    expect(host.pane.replaceNewConversationUrl).toHaveBeenCalledWith('c-9');
    expect(host.cache.addOptimisticConversation).toHaveBeenCalledWith('c-9', newChat);
    expect(
      (host.cache.addOptimisticConversation as jest.Mock).mock.invocationCallOrder[0],
    ).toBeLessThan((host.pane.replaceNewConversationUrl as jest.Mock).mock.invocationCallOrder[0]);
    expect(run.optimisticStreamIds.has('c-9')).toBe(true);
    expect(host.stream.reconnectToStream).toHaveBeenCalledTimes(1);
  });

  it('queues a retry title only when the server signals titlePending on an existing chat, and skips new chats with titlePending false', async () => {
    const retry = setup();
    (retry.host.start as jest.Mock).mockResolvedValue({
      streamId: 'c-1',
      generationCreatedAt: 5,
      titlePending: true,
    });
    mountSubmission(retry.run, retry.host, submission);
    await flush();
    expect(retry.host.cache.queueTitleGeneration).toHaveBeenCalledWith('c-1', { retry: true });

    const ordinary = setup();
    (ordinary.host.start as jest.Mock).mockResolvedValue({
      streamId: 'c-1',
      generationCreatedAt: 5,
    });
    mountSubmission(ordinary.run, ordinary.host, submission);
    await flush();
    expect(ordinary.host.cache.queueTitleGeneration).not.toHaveBeenCalled();

    const disabled = setup();
    (disabled.host.start as jest.Mock).mockResolvedValue({
      streamId: 'c-9',
      generationCreatedAt: 5,
      titlePending: false,
    });
    mountSubmission(disabled.run, disabled.host, newChat);
    await flush();
    expect(disabled.host.cache.queueTitleGeneration).not.toHaveBeenCalled();
  });

  it.each([
    { owns: true, snapshotId: 'c-9', paneId: String(Constants.NEW_CONVO), expected: 'c-9' },
    {
      owns: false,
      snapshotId: 'c-9',
      paneId: String(Constants.NEW_CONVO),
      expected: Constants.NEW_CONVO,
    },
    {
      owns: true,
      snapshotId: 'c-8',
      paneId: String(Constants.NEW_CONVO),
      expected: Constants.NEW_CONVO,
    },
    { owns: true, snapshotId: 'c-9', paneId: 'c-8', expected: 'c-8' },
  ])(
    'adopts a first-turn SYNC only for the owning draft pane (%j)',
    async ({ owns, snapshotId, paneId, expected }) => {
      const { host, run } = setup();
      let pane: TConversation = {
        conversationId: paneId,
        title: 'Local title',
        endpoint: EModelEndpoint.agents,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      host.pane.ownsSubmission = jest.fn((original) => owns && original === newChat);
      host.pane.updateConversation = jest.fn((update) => {
        pane = update(pane) ?? pane;
      });
      (host.start as jest.Mock).mockResolvedValue({
        streamId: 'c-9',
        generationCreatedAt: 5,
        resumed: true,
      });
      (host.cache.addOptimisticConversation as jest.Mock).mockImplementation((id, submission) =>
        hydrateSubmissionMessages(submission, id),
      );
      mountSubmission(run, host, newChat);
      await flush();
      const [, callbacks] = (host.stream.reconnectToStream as jest.Mock).mock.calls[0] as [
        object,
        ChatTransportOptions,
      ];
      callbacks.onEvent({
        type: 'sync',
        data: {
          sync: true,
          resumeState: {
            runSteps: [],
            conversationId: snapshotId,
            userMessage: { messageId: 'u-1', conversationId: snapshotId, text: 'Hi' },
          },
        },
      });

      expect(pane).toMatchObject({
        conversationId: expected,
        title: 'Local title',
        endpoint: 'agents',
      });
      expect(host.events.createdHandler).not.toHaveBeenCalled();
    },
  );

  it('ends a settled start from the persisted conversation without attaching', async () => {
    const { host, run } = setup();
    (host.start as jest.Mock).mockResolvedValue({
      status: 'settled',
      conversationId: 'c-1',
      generationProtocolVersion: 2,
    });
    const persisted = { conversationId: 'c-1', title: 'Saved' } as TConversation;
    (host.cache.fetchConversation as jest.Mock).mockResolvedValue(persisted);
    mountSubmission(run, host, submission);
    await flush();
    expect(host.cache.setConversation).toHaveBeenCalledWith('c-1', persisted);
    expect(host.cache.invalidateMessages).toHaveBeenCalledWith('c-1', 'all');
    expect(host.pane.publishRunEnd).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'c-1', outcome: 'aborted' }),
    );
    expect(host.stream.reconnectToStream).not.toHaveBeenCalled();
  });

  it('shows the saved reply when a new chat starts already settled', async () => {
    const { host, run } = setup();
    (host.start as jest.Mock).mockResolvedValue({
      status: 'settled',
      conversationId: 'c-1',
      generationProtocolVersion: 2,
    });
    const reply = [
      { ...newChat.userMessage, conversationId: 'c-1' },
      { messageId: 'r-1', parentMessageId: 'u-1', conversationId: 'c-1', error: true },
    ] as TMessage[];
    (host.cache.fetchConversation as jest.Mock).mockResolvedValue({ conversationId: 'c-1' });
    (host.cache.fetchMessages as jest.Mock).mockResolvedValue(reply);
    mountSubmission(run, host, newChat);
    await flush();
    await flush();
    expect(host.messages.get()).toEqual(reply);
  });

  it('hands a lost predecessor fence to the live replacement', async () => {
    const { host, run, fetchStatus } = setup();
    const error = Object.assign(new Error('mismatch'), {
      response: {
        status: 409,
        headers: {},
        data: {
          status: 'predecessor_mismatch',
          code: 'GENERATION_PREDECESSOR_MISMATCH',
          streamId: 'c-1',
          conversationId: 'c-1',
          generationCreatedAt: 3000,
          active: true,
        },
      },
    });
    (host.start as jest.Mock).mockRejectedValue(error);
    fetchStatus.mockResolvedValue({
      active: true,
      streamId: 'c-1',
      createdAt: 3000,
      generationProtocolVersion: 2,
    });
    mountSubmission(run, host, {
      ...submission,
      expectedPredecessorCreatedAt: 1000,
    } as TSubmission);
    await flush();
    await flush();
    expect(host.steers.restoreQueued).toHaveBeenCalledWith(expect.anything(), 3000);
    expect(run.replacementHandoff).toBe(true);
    expect(host.cache.setStreamStatus).toHaveBeenCalledWith(
      'c-1',
      expect.objectContaining({ generationHandoff: true, createdAt: 3000 }),
    );
    expect(host.pane.setSubmission).toHaveBeenCalledWith(null);
  });

  it('remembers a confirmed run the pane leaves mid-stream', () => {
    const { host, run } = setup();
    const cleanup = mountSubmission(run, host, {
      ...submission,
      resumeStreamId: 'c-1',
      resumeGenerationCreatedAt: 2000,
    } as TSubmission);
    run.identityConfirmed = true;
    cleanup();
    expect(host.queue.rememberDetachedRun).toHaveBeenCalledWith('c-1', {
      userMessageId: 'u-1',
      responseMessageId: 'u-1_',
      generationCreatedAt: 2000,
    });
    expect(run.stream).toBeNull();
    expect(host.pane.setIsSubmitting).toHaveBeenLastCalledWith(false);
  });

  describe('a new chat whose first turn the pane leaves', () => {
    /** Streams a new chat's first turn the way the app's cache names it: under the started id. */
    const startFirstTurn = async () => {
      const { host, run } = setup();
      (host.start as jest.Mock).mockResolvedValue({ streamId: 'c-9', generationCreatedAt: 5 });
      (host.cache.addOptimisticConversation as jest.Mock).mockImplementation(
        (conversationId: string, started: TSubmission) =>
          hydrateSubmissionMessages(started, conversationId),
      );
      const cleanup = mountSubmission(run, host, newChat);
      await flush();
      expect(run.stream).not.toBeNull();
      return { host, run, cleanup };
    };
    const callOrder = (mock: unknown) => (mock as jest.Mock).mock.invocationCallOrder[0];

    it('takes the first turn queue out of the shared composer on detach', async () => {
      const { host, cleanup } = await startFirstTurn();
      const detachFirstQueue = jest.fn();
      Object.assign(host.queue, { detachFirstQueue });
      cleanup();
      expect(detachFirstQueue).toHaveBeenCalledWith(expect.anything(), 'c-9');
    });

    it.each([403, 408, 409, 425, 500, 502])(
      'hands queued rows back before cleanup when the first start answers %s',
      async (status) => {
        const { host, run } = setup();
        (host.start as jest.Mock).mockRejectedValue({ response: { status } });
        const detachFirstQueue = jest.fn(() => true);
        const settleFirstQueue = jest.fn();
        Object.assign(host.queue, { detachFirstQueue, settleFirstQueue });
        const cleanup = mountSubmission(run, host, newChat);
        await flush();
        expect(host.pane.setSubmission).toHaveBeenCalledWith(null);
        expect(settleFirstQueue).toHaveBeenCalledWith(newChat, null);
        cleanup();
        expect(settleFirstQueue).toHaveBeenCalledTimes(1);
      },
    );

    it.each(['started', 'refused', 'uncertain'] as const)(
      'settles a detached first POST that is %s',
      async (result) => {
        const { run, host } = setup();
        let finish!: () => void;
        (host.start as jest.Mock).mockReturnValue(
          new Promise((resolve, reject) => {
            finish = () =>
              result === 'started'
                ? resolve({
                    streamId: 'late-conversation',
                    generationCreatedAt: 1234,
                    responseMessageId: 'reply',
                  })
                : reject({ response: { status: result === 'refused' ? 400 : 503 } });
          }),
        );
        const detachFirstQueue = jest.fn(() => true);
        const settleFirstQueue = jest.fn();
        Object.assign(host.queue, { detachFirstQueue, settleFirstQueue });
        const cleanup = mountSubmission(run, host, newChat);
        cleanup();
        expect(detachFirstQueue).toHaveBeenCalledWith(newChat, undefined);
        finish();
        await flush();
        if (result === 'started')
          expect(settleFirstQueue).toHaveBeenNthCalledWith(
            1,
            newChat,
            'late-conversation',
            1234,
            'reply',
          );
        else expect(settleFirstQueue).toHaveBeenCalledWith(newChat, null);
        expect(host.pane.replaceNewConversationUrl).not.toHaveBeenCalled();
        expect(host.start).toHaveBeenCalledTimes(1);
      },
    );

    it('is taken out of the new chat once its stream is closed', async () => {
      const { host, run, cleanup } = await startFirstTurn();
      cleanup();
      expect(host.cache.releaseNewConversation).toHaveBeenCalledTimes(1);
      expect(host.cache.releaseNewConversation).toHaveBeenCalledWith('c-9');
      expect(run.stream).toBeNull();
      /** Its last queued frame is dropped first, so nothing of the turn can write it back. */
      expect(callOrder(host.events.clearStepMaps)).toBeLessThan(
        callOrder(host.cache.releaseNewConversation),
      );
    });

    it('stays in the new chat after it published its end', async () => {
      const { host, run, cleanup } = await startFirstTurn();
      run.runEndPublished = true;
      cleanup();
      expect(host.cache.releaseNewConversation).not.toHaveBeenCalled();
    });

    it('is not a turn of a saved conversation', () => {
      const { host, run } = setup();
      const cleanup = mountSubmission(run, host, {
        ...submission,
        resumeStreamId: 'c-1',
        resumeGenerationCreatedAt: 2000,
      } as TSubmission);
      expect(run.stream).not.toBeNull();
      cleanup();
      expect(host.cache.releaseNewConversation).not.toHaveBeenCalled();
    });
  });

  it('keeps the pane busy through a generation handoff', () => {
    const { host, run } = setup();
    const cleanup = mountSubmission(run, host, submission);
    run.replacementHandoff = true;
    (host.pane.setIsSubmitting as jest.Mock).mockClear();
    cleanup();
    expect(host.pane.setIsSubmitting).not.toHaveBeenCalled();
    expect(run.replacementHandoff).toBe(false);
  });
});

describe('releaseSubmission', () => {
  it('closes the connection without aborting the generation', () => {
    const { host, run } = setup();
    const stream = new AbortController();
    run.stream = stream;
    run.submission = submission;
    run.reconnectAttempt = 3;
    releaseSubmission(run, host);
    expect(stream.signal.aborted).toBe(true);
    expect(run.submission).toBeNull();
    expect(run.reconnectAttempt).toBe(0);
    expect(host.pane.setStreamId).toHaveBeenCalledWith(null);
  });
});
