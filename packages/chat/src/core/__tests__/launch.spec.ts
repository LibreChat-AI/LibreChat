import type { TMessage, TSubmission } from 'librechat-data-provider';
import { createHost, createScheduler } from '../__fixtures__/resumable';
import { ResumableRun, startGeneration } from '../resumable';

const submission = {
  userMessage: { messageId: 'u-1', conversationId: 'c-1', isCreatedByUser: true, text: 'Hi' },
  initialResponse: { messageId: 'u-1_', conversationId: 'c-1' } as TMessage,
  conversation: { conversationId: 'c-1', endpoint: 'agents' },
  endpointOption: { endpoint: 'agents' },
} as unknown as TSubmission;

const httpError = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  Object.assign(new Error('failed'), { response: { status, data, headers } });

const setup = () => {
  const host = createHost();
  const run = new ResumableRun(createScheduler().scheduler);
  return { host, run };
};

describe('startGeneration', () => {
  it('resolves to the stream a start names', async () => {
    const { host, run } = setup();
    (host.start as jest.Mock).mockResolvedValue({
      streamId: 's-1',
      generationCreatedAt: 1000,
      generationProtocolVersion: 2,
    });
    await expect(startGeneration(run, host, submission)).resolves.toEqual({
      status: 'stream',
      streamId: 's-1',
      resumed: false,
      generationCreatedAt: 1000,
      generationProtocolVersion: 2,
    });
    expect(host.events.clearStepMaps).toHaveBeenCalled();
  });

  it('reports a settled v2 start', async () => {
    const { host, run } = setup();
    (host.start as jest.Mock).mockResolvedValue({
      status: 'settled',
      conversationId: 'c-1',
      generationProtocolVersion: 2,
    });
    await expect(startGeneration(run, host, submission)).resolves.toEqual({
      status: 'settled',
      conversationId: 'c-1',
      generationProtocolVersion: 2,
    });
  });

  it('restores the queued turn when the predecessor fence was lost', async () => {
    const { host, run } = setup();
    (host.start as jest.Mock).mockRejectedValue(
      httpError(409, {
        status: 'predecessor_mismatch',
        code: 'GENERATION_PREDECESSOR_MISMATCH',
        streamId: 'c-1',
        conversationId: 'c-1',
        generationCreatedAt: 3000,
        active: true,
      }),
    );
    await expect(startGeneration(run, host, submission)).resolves.toMatchObject({
      status: 'predecessor_mismatch',
      generationCreatedAt: 3000,
    });
    expect(host.steers.restoreQueued).toHaveBeenCalledWith(submission);
  });

  it('writes the error card and idles the pane on a rejected start', async () => {
    const { host, run } = setup();
    const body = { message: 'forbidden' };
    const failure = httpError(403, body);
    (host.start as jest.Mock).mockRejectedValue(failure);
    await expect(startGeneration(run, host, submission)).resolves.toBeNull();
    expect(host.steers.restoreQueued).toHaveBeenCalledWith(submission);
    expect(host.events.showStartFailure).toHaveBeenCalledWith(submission, body, undefined, failure);
    expect(host.pane.setIsSubmitting).toHaveBeenCalledWith(false);
    expect(host.pane.setSubmission).toHaveBeenCalledWith(null);
  });

  it('blocks a recovery the server refused', async () => {
    const { host, run } = setup();
    (host.start as jest.Mock).mockRejectedValue(
      httpError(400, { code: 'RECOVERY_PAYLOAD_MISMATCH' }),
    );
    await startGeneration(run, host, { ...submission, recoverySteerId: 'steer-1' } as TSubmission);
    expect(host.steers.blockRecovery).toHaveBeenCalledWith('c-1', 'steer-1');
  });

  it('refuses a recovery the user already dealt with', async () => {
    const { host, run } = setup();
    (host.steers.isRecoveryHeld as jest.Mock).mockReturnValue(true);
    const recovery = { ...submission, recoverySteerId: 'steer-1' } as TSubmission;
    await expect(startGeneration(run, host, recovery)).resolves.toBeNull();
    expect(host.start).not.toHaveBeenCalled();
    expect(host.events.showStartFailure).toHaveBeenCalledWith(recovery, undefined, 'recovery_held');
  });

  it('stops quietly once the pane abandons the start', async () => {
    const { host, run } = setup();
    const controller = new AbortController();
    (host.start as jest.Mock).mockImplementation(async () => {
      controller.abort();
      throw Object.assign(new Error('offline'), { code: 'ERR_NETWORK' });
    });
    await expect(startGeneration(run, host, submission, controller.signal)).resolves.toBeNull();
    expect(host.events.showStartFailure).not.toHaveBeenCalled();
  });

  it.each([
    [
      'server not ready with not-taken header (open)',
      httpError(
        503,
        { code: 'SERVER_NOT_READY' },
        { 'retry-after': '0', 'x-lc-run-not-taken': '1' },
      ),
      false,
      false,
    ],
    [
      'server not ready without header (open)',
      httpError(503, { code: 'SERVER_NOT_READY' }, { 'retry-after': '0' }),
      false,
      true,
    ],
    [
      'lost connection (open)',
      Object.assign(new Error('offline'), { code: 'ERR_NETWORK' }),
      false,
      true,
    ],
    [
      'server not ready with not-taken header (left)',
      httpError(
        503,
        { code: 'SERVER_NOT_READY' },
        { 'retry-after': '0', 'x-lc-run-not-taken': '1' },
      ),
      true,
      false,
    ],
    [
      'server not ready without header (left)',
      httpError(503, { code: 'SERVER_NOT_READY' }, { 'retry-after': '0' }),
      true,
      true,
    ],
  ])(
    'marks a later refusal uncertain only when an earlier retry may have started: %s',
    async (_label, firstError, left, expectedUncertain) => {
      jest.useFakeTimers();
      try {
        const { host, run } = setup();
        const controller = new AbortController();
        const transport = new AbortController();
        const body = { type: 'message_limit' };
        const refusal = httpError(429, body);
        if (left) {
          host.trackDraft = () => ({ current: () => true, release: jest.fn() });
        }
        (host.start as jest.Mock)
          .mockRejectedValueOnce(firstError)
          .mockImplementationOnce(async () => {
            if (left) controller.abort();
            throw refusal;
          });
        const pending = startGeneration(run, host, submission, controller.signal, transport.signal);
        await jest.runAllTimersAsync();
        await expect(pending).resolves.toBeNull();
        if (left) {
          expect(host.events.showStartFailure).toHaveBeenCalledWith(
            submission,
            body,
            undefined,
            refusal,
            { interrupted: true, hadNetworkRetry: expectedUncertain },
          );
        } else if (expectedUncertain) {
          expect(host.events.showStartFailure).toHaveBeenCalledWith(
            submission,
            body,
            undefined,
            refusal,
            { hadNetworkRetry: true },
          );
          expect(host.steers.restoreQueued).toHaveBeenCalledWith(submission, undefined, undefined, {
            needsExplicitSend: true,
          });
        } else {
          expect(host.events.showStartFailure).toHaveBeenCalledWith(
            submission,
            body,
            undefined,
            refusal,
          );
          expect(host.steers.restoreQueued).toHaveBeenCalledWith(submission);
        }
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it.each([
    ['certain refusal', null, false],
    ['uncertain by network', Object.assign(new Error('offline'), { code: 'ERR_NETWORK' }), true],
    [
      'uncertain by server not ready',
      httpError(503, { code: 'SERVER_NOT_READY' }, { 'retry-after': '0' }),
      true,
    ],
    [
      'server not ready with not-taken header',
      httpError(
        503,
        { code: 'SERVER_NOT_READY' },
        { 'retry-after': '0', 'x-lc-run-not-taken': '1' },
      ),
      false,
    ],
  ])(
    'restores a plain queued row on refusal (%s) and keeps recovery steers on status check',
    async (_label, firstError, needsExplicitSend) => {
      jest.useFakeTimers();
      try {
        const queued = {
          ...submission,
          queuedMessageOrigin: {
            item: { id: 'q-1', text: 'Hi', createdAt: 1 },
            beforeIds: [],
            afterIds: [],
          },
        } as unknown as TSubmission;
        const refusal = httpError(429, { type: 'message_limit' });
        const { host, run } = setup();
        if (firstError != null) {
          (host.start as jest.Mock).mockRejectedValueOnce(firstError);
        }
        (host.start as jest.Mock).mockRejectedValueOnce(refusal);
        const pending = startGeneration(run, host, queued);
        await jest.runAllTimersAsync();
        await expect(pending).resolves.toBeNull();
        if (needsExplicitSend) {
          expect(host.steers.restoreQueued).toHaveBeenCalledWith(queued, undefined, undefined, {
            needsExplicitSend: true,
          });
        } else {
          expect(host.steers.restoreQueued).toHaveBeenCalledWith(queued);
        }

        if (needsExplicitSend) {
          const recovery = { ...queued, recoverySteerId: 'steer-1' } as unknown as TSubmission;
          const recoverySetup = setup();
          (recoverySetup.host.start as jest.Mock)
            .mockRejectedValueOnce(firstError)
            .mockRejectedValueOnce(refusal);
          const pendingRecovery = startGeneration(recoverySetup.run, recoverySetup.host, recovery);
          await jest.runAllTimersAsync();
          await expect(pendingRecovery).resolves.toBeNull();
          expect(recoverySetup.host.steers.restoreQueued).not.toHaveBeenCalled();
          expect(recoverySetup.host.fetchStatus).toHaveBeenCalledWith('c-1');
        }
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it.each([
    ['5xx response', httpError(502, { error: 'Bad gateway' })],
    ['network error on every try', Object.assign(new Error('offline'), { code: 'ERR_NETWORK' })],
    ['request timeout (408)', httpError(408, { error: 'Request timeout' })],
    ['transport timeout', Object.assign(new Error('timeout'), { code: 'ECONNABORTED' })],
  ])(
    'restores a plain queued row with needsExplicitSend when start ends in %s',
    async (_label, failure) => {
      jest.useFakeTimers();
      try {
        const queued = {
          ...submission,
          queuedMessageOrigin: {
            item: { id: 'q-1', text: 'Hi', createdAt: 1 },
            beforeIds: [],
            afterIds: [],
          },
        } as unknown as TSubmission;
        const { host, run } = setup();
        (host.start as jest.Mock).mockRejectedValue(failure);
        const pending = startGeneration(run, host, queued);
        await jest.runAllTimersAsync();
        await expect(pending).resolves.toBeNull();
        expect(host.steers.restoreQueued).toHaveBeenCalledWith(queued, undefined, undefined, {
          needsExplicitSend: true,
        });
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it('parks a plain queued row on mid-POST reload or departed failure without double-restoring on success', async () => {
    const queued = {
      ...submission,
      queuedMessageOrigin: {
        item: { id: 'q-1', text: 'Hi', createdAt: 1 },
        beforeIds: [],
        afterIds: [],
      },
    } as unknown as TSubmission;

    // Mid-POST reload fires pagehide before the POST resolves; if bfcache restores and the
    // same start succeeds after signal aborts, refresh status/messages to clear card and row.
    let onPageHide: (() => void) | undefined;
    const hideUnsubscribe = jest.fn();
    const reloadSetup = setup();
    const reloadView = new AbortController();
    const reloadTransport = new AbortController();
    reloadSetup.host.visibility.onPageHide = (fn) => {
      onPageHide = fn;
      return hideUnsubscribe;
    };
    (reloadSetup.host.pane.setSubmission as jest.Mock).mockImplementation((value) => {
      if (value === null) reloadView.abort();
    });
    let resolveStart!: (value: unknown) => void;
    (reloadSetup.host.start as jest.Mock).mockImplementationOnce(
      () => new Promise((resolve) => (resolveStart = resolve)),
    );
    const pendingReload = startGeneration(
      reloadSetup.run,
      reloadSetup.host,
      queued,
      reloadView.signal,
      reloadTransport.signal,
    );
    onPageHide?.();
    expect(reloadSetup.host.steers.restoreQueued).toHaveBeenCalledWith(
      queued,
      undefined,
      undefined,
      { needsExplicitSend: true },
    );
    resolveStart({ streamId: 's-1', generationCreatedAt: 1000, generationProtocolVersion: 2 });
    await pendingReload;
    expect(reloadSetup.host.cache.addActiveJob).toHaveBeenCalledWith('s-1');
    expect(reloadSetup.host.cache.invalidateStreamStatus).toHaveBeenCalledWith('s-1');
    expect(reloadSetup.host.cache.invalidateMessages).toHaveBeenCalledWith('s-1', 'all');
    expect(hideUnsubscribe).toHaveBeenCalled();

    // Another chat opened meanwhile: POST fails with 502 while transport stays alive.
    const navSetup = setup();
    const viewController = new AbortController();
    const transportController = new AbortController();
    (navSetup.host.start as jest.Mock).mockImplementationOnce(async () => {
      viewController.abort();
      throw httpError(502, { error: 'Bad gateway' });
    });
    await expect(
      startGeneration(
        navSetup.run,
        navSetup.host,
        queued,
        viewController.signal,
        transportController.signal,
      ),
    ).resolves.toBeNull();
    expect(navSetup.host.steers.restoreQueued).toHaveBeenCalledWith(queued, undefined, undefined, {
      needsExplicitSend: true,
    });
    expect(navSetup.host.events.showStartFailure).toHaveBeenCalledWith(
      queued,
      { error: 'Bad gateway' },
      undefined,
      expect.anything(),
      expect.objectContaining({ interrupted: true }),
    );
  });
});
