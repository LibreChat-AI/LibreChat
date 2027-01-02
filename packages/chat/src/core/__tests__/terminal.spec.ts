import { Constants } from 'librechat-data-provider';
import type { TConversation, TMessage, TSubmission } from 'librechat-data-provider';
import type { TerminalContext, StreamStatusResponse } from '../resumable';
import {
  ResumableRun,
  withStatusDeadline,
  handoffToReplacement,
  recoverMissingStream,
  handleTransportFailure,
  settleAfterRetryCeiling,
  ResumableSubscription,
  STATUS_READ_TIMEOUT_MS,
  StatusReadTimeoutError,
  authorizeTerminalTeardown,
  reconcileGenerationLifecycle,
} from '../resumable';
import { clearMatchingDrainAfterAbort, matchesInterruptArm } from '../steer/drain';
import { createHost, createScheduler } from '../__fixtures__/resumable';

const submission = {
  userMessage: { messageId: 'u-1', conversationId: 'c-1', isCreatedByUser: true } as TMessage,
  initialResponse: { messageId: 'u-1_', conversationId: 'c-1' } as TMessage,
  conversation: { conversationId: 'c-1' },
} as TSubmission;

const setup = () => {
  const clock = createScheduler();
  const fetchStatus = jest.fn<Promise<StreamStatusResponse>, [string]>();
  const host = createHost(fetchStatus);
  const run = new ResumableRun(clock.scheduler);
  run.submission = submission;
  const sub = new ResumableSubscription(run, host, {
    streamId: 'c-1',
    submission,
    isResume: false,
    generationCreatedAt: 2000,
    generationProtocolVersion: 2,
  });
  sub.claim();
  const ctx: TerminalContext = { sub, host, applyPendingAction: jest.fn() };
  return { clock, fetchStatus, host, run, sub, ctx };
};

const replacement: StreamStatusResponse = {
  active: true,
  streamId: 'c-1',
  createdAt: 3000,
  generationProtocolVersion: 2,
  resumeState: { pendingSteers: [] } as unknown as StreamStatusResponse['resumeState'],
};

describe('terminal status generation', () => {
  it.each(['FINAL', '404', '409', 'retry ceiling'])(
    'keeps the current run on an older %s read',
    async (path) => {
      const { ctx, fetchStatus, run } = setup();
      fetchStatus.mockResolvedValue({
        active: false,
        generationProtocolVersion: 2,
        terminalOutcome: {
          createdAt: 1000,
          status: 'complete',
          userMessageId: 'old',
          responseMessageId: 'reply',
        },
      });
      if (path === 'FINAL') {
        expect(await authorizeTerminalTeardown(ctx, 'c-1', 'FINAL')).toBe(false);
      } else if (path === 'retry ceiling') {
        await settleAfterRetryCeiling(ctx);
      } else {
        await handleTransportFailure(ctx, { status: Number(path) });
      }
      expect(ctx.sub.retired).toBe(false);
      expect(run.submission).toBe(submission);
    },
  );

  it.each([1000, 3000])(
    'checks an apparently open stream against foreground outcome %i',
    async (createdAt) => {
      const { ctx, host, fetchStatus } = setup();
      let foreground = () => {};
      host.visibility.subscribe = (listener) => {
        foreground = listener;
        return () => {};
      };
      ctx.sub.watchForeground();
      fetchStatus.mockResolvedValue({
        active: false,
        createdAt,
        generationProtocolVersion: 2,
        terminalOutcome: {
          createdAt,
          status: 'complete',
          userMessageId: 'u',
          responseMessageId: 'r',
        },
      });
      foreground();
      await Promise.resolve();
      expect(ctx.sub.controller.signal.aborted).toBe(createdAt === 3000);
    },
  );

  it('hands Stop to a replacement waiting for approval', async () => {
    const { ctx, host, fetchStatus } = setup();
    let epoch: number | null = 2000;
    host.pane.setGenerationEpoch = (_id, next) => {
      epoch = next;
      return true;
    };
    fetchStatus.mockResolvedValue({ ...replacement, status: 'requires_action' });
    await handleTransportFailure(ctx, { status: 409 });
    expect(epoch).toBe(3000);
    expect(ctx.sub.run.replacementHandoff).toBe(true);
  });

  it('settles a 409 when status confirms the very same generation ended', async () => {
    const { ctx, fetchStatus } = setup();
    fetchStatus.mockResolvedValue({
      active: false,
      generationProtocolVersion: 2,
      terminalOutcome: {
        createdAt: 2000,
        status: 'complete',
        userMessageId: 'u-1',
        responseMessageId: 'r',
      },
    });
    await handleTransportFailure(ctx, { status: 409 });
    expect(ctx.sub.retired).toBe(true);
  });
});

describe('authorizeTerminalTeardown', () => {
  it('allows teardown once the status proves the run inactive', async () => {
    const { ctx, fetchStatus } = setup();
    fetchStatus.mockResolvedValue({ active: false, generationProtocolVersion: 2 });
    await expect(authorizeTerminalTeardown(ctx, 'c-1', 'FINAL')).resolves.toBe(true);
  });

  it('defers teardown and re-attaches while the same epoch is still active', async () => {
    const { ctx, fetchStatus, clock, host } = setup();
    fetchStatus.mockResolvedValue({ active: true, createdAt: 2000, generationProtocolVersion: 2 });
    await expect(authorizeTerminalTeardown(ctx, 'c-1', 'error')).resolves.toBe(false);
    expect(ctx.sub.controller.signal.aborted).toBe(true);
    clock.advance(249);
    expect(host.subscribe).not.toHaveBeenCalled();
    clock.advance(1);
    expect(host.subscribe).toHaveBeenCalledWith(
      expect.objectContaining({ streamId: 'c-1', isResume: true, generationCreatedAt: 2000 }),
    );
  });

  it('re-attaches instead of stranding the pane when the status read never answers', async () => {
    const { ctx, fetchStatus, clock, host } = setup();
    fetchStatus.mockReturnValue(new Promise<never>(() => undefined));
    host.fetchStatus = withStatusDeadline(fetchStatus, clock.scheduler);
    const authorized = authorizeTerminalTeardown(ctx, 'c-1', 'FINAL');
    clock.advance(STATUS_READ_TIMEOUT_MS);
    await expect(authorized).resolves.toBe(false);
    expect(host.logger.warn).toHaveBeenCalledWith(
      'ResumableSSE',
      'Could not verify FINAL generation status',
      expect.objectContaining({ error: expect.any(StatusReadTimeoutError) }),
    );
    clock.advance(250);
    expect(host.subscribe).toHaveBeenCalledWith(
      expect.objectContaining({ streamId: 'c-1', isResume: true, generationCreatedAt: 2000 }),
    );
  });

  it('hands a stale attachment to the newer epoch that owns the conversation', async () => {
    const { ctx, fetchStatus, host, run } = setup();
    fetchStatus.mockResolvedValue(replacement);
    await expect(authorizeTerminalTeardown(ctx, 'c-1', 'FINAL')).resolves.toBe(false);
    expect(run.replacementHandoff).toBe(true);
    expect(run.submission).toBeNull();
    expect(host.cache.setStreamStatus).toHaveBeenCalledWith('c-1', {
      ...replacement,
      generationHandoff: true,
    });
    expect(host.pane.setGenerationEpoch).toHaveBeenCalledWith('c-1', 3000, undefined, 2);
    expect(host.cache.addActiveJob).toHaveBeenCalledWith('c-1');
    expect(host.pane.setSubmission).toHaveBeenCalledWith(null);
  });

  it('skips the status read for a legacy generation', async () => {
    const { ctx, fetchStatus, run } = setup();
    const legacy = new ResumableSubscription(run, ctx.host, {
      streamId: 'c-1',
      submission,
      isResume: false,
      generationProtocolVersion: 1,
    });
    legacy.claim();
    await expect(authorizeTerminalTeardown({ ...ctx, sub: legacy }, 'c-1', 'FINAL')).resolves.toBe(
      true,
    );
    expect(fetchStatus).not.toHaveBeenCalled();
  });
});

describe('handoffToReplacement', () => {
  it('declines without a live, different v2 epoch', async () => {
    const { ctx } = setup();
    await expect(
      handoffToReplacement(ctx, 'c-1', { ...replacement, createdAt: 2000 }),
    ).resolves.toBe(false);
    await expect(
      handoffToReplacement(ctx, 'c-1', { ...replacement, generationProtocolVersion: 1 }),
    ).resolves.toBe(false);
    expect(ctx.sub.run.replacementHandoff).toBe(false);
  });

  it('adopts the saved conversation id and flushes pending deltas for a new-chat handoff', async () => {
    const { ctx, host, run } = setup();
    run.optimisticStreamIds.add('c-1');
    const newSub = new ResumableSubscription(run, host, {
      streamId: 'c-1',
      submission,
      isResume: false,
      generationCreatedAt: 2000,
      generationProtocolVersion: 2,
    });
    newSub.claim();

    await expect(handoffToReplacement({ ...ctx, sub: newSub }, 'c-1', replacement)).resolves.toBe(
      true,
    );

    const update = (host.pane.updateConversation as jest.Mock).mock.calls[0]?.[0] as (
      current: TConversation | null,
    ) => TConversation | null;
    expect(update({ conversationId: Constants.NEW_CONVO } as TConversation)).toEqual({
      conversationId: 'c-1',
    });
    expect(update({ conversationId: 'c-existing' } as TConversation)).toEqual({
      conversationId: 'c-existing',
    });
    expect(host.events.flushPendingDeltas).toHaveBeenCalledTimes(1);
    expect((host.events.flushPendingDeltas as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (host.events.clearStepMaps as jest.Mock).mock.invocationCallOrder[0],
    );
  });

  it.each([
    ['a sent message', {}, 'Question'],
    ['a rerun', { isRegenerate: true }, 'Saved question'],
    ['a compaction', { compact: true }, 'Saved question'],
  ])('keeps the answer that %s ended with', async (_turn, fields, question) => {
    const { ctx, host, run } = setup();
    const row = { conversationId: 'c-1', isCreatedByUser: false };
    const before: TMessage = { ...row, messageId: 'r-0', parentMessageId: null, text: 'Before' };
    const asked: TMessage = {
      ...row,
      messageId: 'u-1',
      parentMessageId: 'r-0',
      text: 'Saved question',
      isCreatedByUser: true,
    };
    const drawn: TMessage = { ...row, messageId: 'u-1_', parentMessageId: 'u-1', text: '' };
    /** What the server had saved of the answer when the page was loaded again. */
    host.messages.set([before, asked, { ...drawn, unfinished: true }]);
    const turn = { ...submission, userMessage: asked, initialResponse: drawn, ...fields };
    run.submission = turn;
    const sub = new ResumableSubscription(run, host, {
      streamId: 'c-1',
      submission: turn,
      isResume: true,
      generationCreatedAt: 2000,
      generationProtocolVersion: 2,
    });
    sub.claim();

    const final = {
      final: true as const,
      requestMessage: { messageId: 'u-1', text: 'Question' },
      responseMessage: { messageId: 'r-1', parentMessageId: 'u-1', text: 'Whole answer' },
    };
    await expect(handoffToReplacement({ ...ctx, sub }, 'c-1', replacement, final)).resolves.toBe(
      true,
    );

    expect(host.messages.get()).toEqual([
      before,
      { ...asked, text: question },
      { ...drawn, messageId: 'r-1', text: 'Whole answer' },
    ]);
  });
});

describe('reconcileGenerationLifecycle', () => {
  it('settles a completed run from durable history and publishes its end', async () => {
    const { ctx, fetchStatus, host, run } = setup();
    const persisted = [
      submission.userMessage,
      { messageId: 'r-1', parentMessageId: 'u-1', isCreatedByUser: false } as TMessage,
    ];
    (host.cache.fetchMessages as jest.Mock).mockResolvedValue(persisted);
    fetchStatus.mockResolvedValue({ active: false, generationProtocolVersion: 2 });
    await reconcileGenerationLifecycle(ctx, { terminalStatus: 'complete' });

    expect(host.cache.invalidateMessages).toHaveBeenCalledWith('c-1', 'none');
    expect(host.steers.convertLocalToQueued).toHaveBeenCalled();
    expect(host.pane.setIsSubmitting).toHaveBeenCalledWith(false);
    expect(host.pane.publishRunEnd).toHaveBeenCalledWith({
      conversationId: 'c-1',
      outcome: 'completed',
      endedAt: 0,
      generationCreatedAt: 2000,
      responseMessageId: 'r-1',
    });
    expect(run.reconnectAttempt).toBe(0);
  });

  it('keeps promoted steers out of the local sweep when the final payload was lost', async () => {
    const { ctx, fetchStatus, host } = setup();
    (host.cache.fetchMessages as jest.Mock).mockResolvedValue([]);
    fetchStatus.mockResolvedValue({ active: false, generationProtocolVersion: 2 });
    (host.steers.adoptPromoted as jest.Mock).mockReturnValue(['steer-1', 'client-1']);
    const promotedSteers = [
      {
        steerId: 'steer-1',
        clientSteerId: 'client-1',
        receipt: { queuedTurnId: 'queued-turn-1' },
      },
    ] as unknown as NonNullable<
      Parameters<typeof reconcileGenerationLifecycle>[1]['promotedSteers']
    >;
    await reconcileGenerationLifecycle(ctx, { terminalStatus: 'error', promotedSteers });

    expect(host.steers.adoptPromoted).toHaveBeenCalledWith('c-1', promotedSteers);
    expect(host.steers.convertLocalToQueued).toHaveBeenCalledWith(
      'c-1',
      expect.objectContaining({ excludeSteerIds: new Set(['steer-1', 'client-1']) }),
    );
  });

  it('reports an error after exhausting history retries for a completed run', async () => {
    jest.useFakeTimers();
    try {
      const { ctx, clock, fetchStatus, host } = setup();
      const fetchMessages = jest.mocked(host.cache.fetchMessages);
      fetchMessages.mockRejectedValue(new Error('offline'));
      fetchStatus.mockResolvedValue({ active: false, generationProtocolVersion: 2 });

      const reconciled = reconcileGenerationLifecycle(ctx, { terminalStatus: 'complete' });
      await jest.advanceTimersByTimeAsync(0);
      expect(fetchMessages).toHaveBeenCalledTimes(1);

      clock.advance(30_000);
      await jest.advanceTimersByTimeAsync(0);
      expect(fetchMessages).toHaveBeenCalledTimes(2);
      expect(host.pane.publishRunEnd).not.toHaveBeenCalled();

      clock.advance(30_000);
      await reconciled;
      expect(fetchMessages).toHaveBeenCalledTimes(3);
      expect(clock.pending()).toBe(0);
      expect(host.steers.convertLocalToQueued).not.toHaveBeenCalled();
      expect(host.pane.publishRunEnd).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'error' }),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([401, 403, 404])('settles at once when the history read answers %s', async (status) => {
    const { ctx, clock, fetchStatus, host } = setup();
    const fetchMessages = jest.mocked(host.cache.fetchMessages);
    fetchMessages.mockRejectedValue(Object.assign(new Error('refused'), { response: { status } }));
    fetchStatus.mockResolvedValue({ active: false, generationProtocolVersion: 2 });
    await reconcileGenerationLifecycle(ctx, { terminalStatus: 'complete' });
    expect(fetchMessages).toHaveBeenCalledTimes(1);
    expect(clock.pending()).toBe(0);
    expect(host.steers.convertLocalToQueued).not.toHaveBeenCalled();
    expect(host.pane.publishRunEnd).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'error' }),
    );
  });

  it('ignores a frame for a different epoch', async () => {
    const { ctx, host } = setup();
    await reconcileGenerationLifecycle(ctx, { generationCreatedAt: 1, terminalStatus: 'error' });
    expect(host.cache.invalidateMessages).not.toHaveBeenCalled();
  });

  it('consumes an armed interrupt when abort persistence failed', async () => {
    const { ctx, fetchStatus, host } = setup();
    fetchStatus.mockResolvedValue({ active: false, generationProtocolVersion: 2 });
    await reconcileGenerationLifecycle(ctx, {
      terminalStatus: 'aborted',
      reconcileReason: 'abort_persistence_failed',
    });
    expect(host.pane.clearDrainAfterAbort).toHaveBeenCalledWith('c-1', 2000);
    expect(host.pane.publishRunEnd).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'aborted' }),
    );
  });

  it('renews the active run when a completed lifecycle frame reconciles without prior created', async () => {
    const { ctx, fetchStatus, host } = setup();
    const persisted = [
      {
        messageId: 'r-1',
        parentMessageId: 'u-1',
        conversationId: 'c-1',
        isCreatedByUser: false,
      } as TMessage,
    ];
    jest.mocked(host.cache.fetchMessages).mockResolvedValue(persisted);
    fetchStatus.mockResolvedValue({ active: false, generationProtocolVersion: 2 });
    await reconcileGenerationLifecycle(ctx, { terminalStatus: 'complete' });
    expect(host.pane.renewActiveRun).toHaveBeenCalledTimes(1);
    expect((host.pane.renewActiveRun as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (host.pane.setIsSubmitting as jest.Mock).mock.invocationCallOrder[0],
    );
  });

  it('does not renew the active run when completed reconciliation has no reply for this turn', async () => {
    const { ctx, fetchStatus, host } = setup();
    const olderTurnOnly = [
      {
        messageId: 'old-reply',
        parentMessageId: 'old-user',
        conversationId: 'c-1',
        isCreatedByUser: false,
      } as TMessage,
    ];
    jest.mocked(host.cache.fetchMessages).mockResolvedValue(olderTurnOnly);
    fetchStatus.mockResolvedValue({ active: false, generationProtocolVersion: 2 });
    await reconcileGenerationLifecycle(ctx, { terminalStatus: 'complete' });
    expect(host.pane.renewActiveRun).not.toHaveBeenCalled();
  });

  it('renews the active run when a 404 stream recovery confirms completion without prior created', async () => {
    const { ctx, fetchStatus, host } = setup();
    const persisted = [
      {
        messageId: 'r-1',
        parentMessageId: 'u-1',
        conversationId: 'c-1',
        isCreatedByUser: false,
      } as TMessage,
    ];
    jest.mocked(host.cache.fetchMessages).mockResolvedValue(persisted);
    fetchStatus.mockResolvedValue({
      active: false,
      status: 'complete',
      generationProtocolVersion: 2,
    });
    await recoverMissingStream(ctx);
    expect(host.pane.renewActiveRun).toHaveBeenCalledTimes(1);
    expect((host.pane.renewActiveRun as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (host.pane.setIsSubmitting as jest.Mock).mock.invocationCallOrder[0],
    );
  });

  it('does not renew the active run when 404 recovery finds no persisted reply for this turn', async () => {
    const { ctx, fetchStatus, host } = setup();
    jest.mocked(host.cache.fetchMessages).mockResolvedValue([]);
    fetchStatus.mockResolvedValue({
      active: false,
      status: 'complete',
      generationProtocolVersion: 2,
    });
    await recoverMissingStream(ctx);
    expect(host.pane.renewActiveRun).not.toHaveBeenCalled();
  });
});

describe('reconcileGenerationLifecycle for a chat the pane just created', () => {
  const sent = { ...submission.userMessage, parentMessageId: Constants.NO_PARENT } as TMessage;
  const placeholder = { ...submission.initialResponse, parentMessageId: 'u-1' } as TMessage;
  const failed = { ...placeholder, messageId: 'r-1', error: true } as TMessage;
  const saved = { conversationId: 'c-1', title: 'New Chat' } as TConversation;

  const create = () => {
    const clock = createScheduler();
    const fetchStatus = jest.fn<Promise<StreamStatusResponse>, [string]>();
    fetchStatus.mockResolvedValue({ active: false, generationProtocolVersion: 2 });
    const host = createHost(fetchStatus);
    host.messages.set([sent, placeholder]);
    jest.mocked(host.cache.fetchConversation).mockResolvedValue(saved);
    const run = new ResumableRun(clock.scheduler);
    run.optimisticStreamIds.add('c-1');
    const target = { ...submission, userMessage: sent };
    run.submission = target;
    const sub = new ResumableSubscription(run, host, {
      streamId: 'c-1',
      submission: target,
      isResume: false,
      generationCreatedAt: 2000,
      generationProtocolVersion: 2,
    });
    sub.claim();
    const ctx: TerminalContext = { sub, host, applyPendingAction: jest.fn() };
    return { host, run, ctx };
  };

  it('leaves no interrupt armed under the new chat when abort persistence failed', async () => {
    const { host, ctx } = create();
    jest.mocked(host.cache.fetchMessages).mockResolvedValue([sent]);
    let armed: Parameters<typeof matchesInterruptArm>[0] = {
      conversationId: String(Constants.NEW_CONVO),
      generationCreatedAt: 2000,
    };
    jest.mocked(host.pane.clearDrainAfterAbort).mockImplementation((conversationId, createdAt) => {
      armed = clearMatchingDrainAfterAbort(armed, conversationId, createdAt as number);
    });
    await reconcileGenerationLifecycle(ctx, {
      terminalStatus: 'aborted',
      reconcileReason: 'abort_persistence_failed',
    });

    const [end] = jest.mocked(host.pane.publishRunEnd).mock.calls[0];
    expect(matchesInterruptArm(armed, end)).toBe(false);
  });

  it('shows the saved error reply and takes the conversation in', async () => {
    const { ctx, host } = create();
    jest.mocked(host.cache.fetchMessages).mockResolvedValue([sent, failed]);
    await reconcileGenerationLifecycle(ctx, { terminalStatus: 'complete' });

    expect(host.messages.get()).toEqual([sent, failed]);
    expect(host.cache.upsertConversation).toHaveBeenCalledWith(saved);
    expect(host.cache.refreshConversation).not.toHaveBeenCalled();
    expect(host.pane.publishRunEnd).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'completed', startedAsNewConvo: true }),
    );
  });

  it('keeps the typed message when history does not hold the turn', async () => {
    const { ctx, host } = create();
    jest.mocked(host.cache.fetchMessages).mockResolvedValue([]);
    await reconcileGenerationLifecycle(ctx, {
      terminalStatus: 'aborted',
      reconcileReason: 'abort_persistence_failed',
    });

    expect(host.messages.get()).toEqual([sent, placeholder]);
  });

  it('keeps a streamed reply when only the sent message was saved', async () => {
    const { ctx, host } = create();
    const streamed = { ...placeholder, text: 'half an ans' } as TMessage;
    host.messages.set([sent, streamed]);
    jest.mocked(host.cache.fetchMessages).mockResolvedValue([sent]);
    await reconcileGenerationLifecycle(ctx, {
      terminalStatus: 'aborted',
      reconcileReason: 'abort_persistence_failed',
    });

    expect(host.messages.get()).toEqual([sent, streamed]);
  });

  it('replaces a streamed reply with the one the server saved', async () => {
    const { ctx, host } = create();
    host.messages.set([sent, { ...placeholder, text: 'half an ans' } as TMessage]);
    jest.mocked(host.cache.fetchMessages).mockResolvedValue([sent, failed]);
    await reconcileGenerationLifecycle(ctx, { terminalStatus: 'aborted' });

    expect(host.messages.get()).toEqual([sent, failed]);
  });

  it('writes nothing once the pane has moved on', async () => {
    const { ctx, host, run } = create();
    jest.mocked(host.cache.fetchMessages).mockResolvedValue([sent, failed]);
    jest.mocked(host.cache.fetchConversation).mockImplementation(async () => {
      run.submission = submission;
      return saved;
    });
    await reconcileGenerationLifecycle(ctx, { terminalStatus: 'complete' });

    expect(host.messages.get()).toEqual([sent, placeholder]);
    expect(host.cache.upsertConversation).not.toHaveBeenCalled();
  });
});

describe('withStatusDeadline', () => {
  it('passes an answered read through and cancels its deadline', async () => {
    const clock = createScheduler();
    const status: StreamStatusResponse = { active: false, generationProtocolVersion: 2 };
    const read = withStatusDeadline(jest.fn().mockResolvedValue(status), clock.scheduler);
    await expect(read('c-1')).resolves.toBe(status);
    expect(clock.pending()).toBe(0);
  });

  it('keeps a read rejected when its answer arrives after the deadline', async () => {
    const clock = createScheduler();
    let answer: (status: StreamStatusResponse) => void = () => undefined;
    const read = withStatusDeadline(
      jest.fn(
        () =>
          new Promise<StreamStatusResponse>((resolve) => {
            answer = resolve;
          }),
      ),
      clock.scheduler,
    );
    const pending = read('c-1');
    clock.advance(STATUS_READ_TIMEOUT_MS - 1);
    expect(clock.pending()).toBe(1);
    clock.advance(1);
    answer({ active: false, generationProtocolVersion: 2 });
    await expect(pending).rejects.toBeInstanceOf(StatusReadTimeoutError);
  });

  it('passes a failed read through unchanged', async () => {
    const clock = createScheduler();
    const error = new Error('offline');
    const read = withStatusDeadline(jest.fn().mockRejectedValue(error), clock.scheduler);
    await expect(read('c-1')).rejects.toBe(error);
    expect(clock.pending()).toBe(0);
  });
});
