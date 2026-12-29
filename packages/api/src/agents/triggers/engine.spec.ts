import { isTracingSuppressed } from '@opentelemetry/core';
import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import { getProtectedTelemetryScope } from '@librechat/data-schemas';
import type {
  AgentTriggerDeliveryFailure,
  AgentTriggerDeliveryRecord,
  AgentTriggerDeliveryStore,
} from './engine';
import type { AgentTriggerExecutionResult } from './host';
import { AgentTriggerDeliveryDeferredError, createAgentTriggerDeliveryEngine } from './engine';
import { createAgentTriggerEnvelope } from './envelope';
import { AgentTriggerDispatchError } from './dispatch';
import { AgentTriggerExecutionError } from './host';
import { settlingCompletion } from './settle';

jest.mock('@librechat/data-schemas', () => {
  const actual = jest.requireActual('@librechat/data-schemas');
  return {
    ...actual,
    logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
  };
});

const START = new Date('2026-08-17T12:00:00.000Z');

const successResult = (): AgentTriggerExecutionResult => ({
  mode: 'fire',
  status: 'started',
  conversationId: 'conversation-1',
});

function delivery(overrides: Partial<AgentTriggerDeliveryRecord> = {}): AgentTriggerDeliveryRecord {
  return {
    id: 'delivery-row-1',
    user: 'user-1',
    claimToken: 'claim-1',
    deliveryKey: 'trigger_1',
    fingerprint: 'fingerprint-1',
    orderingKey: 'ordering-1',
    laneSequence: 1,
    envelope: { version: 1 },
    status: 'leased',
    attempts: 0,
    availableAt: START,
    createdAt: START,
    leaseBy: 'worker-1',
    leaseUntil: new Date(START.getTime() + 120_000),
    ...overrides,
  };
}

function storeWith(overrides: Partial<AgentTriggerDeliveryStore> = {}): AgentTriggerDeliveryStore {
  return {
    claimNext: jest.fn(async () => delivery()),
    findEarlierUnsettled: jest.fn(async () => null),
    getBatch: jest.fn(async () => []),
    release: jest.fn(async () => true),
    beginAttempt: jest.fn(async () => 1),
    defer: jest.fn(async () => true),
    complete: jest.fn(async () => true),
    retry: jest.fn(async () => true),
    dead: jest.fn(async () => true),
    ...overrides,
  };
}

describe('createAgentTriggerDeliveryEngine', () => {
  it('keeps detached retries and recovered attempts inside the worker telemetry scope', async () => {
    const scopes: boolean[] = [];
    const observe = () => scopes.push(getProtectedTelemetryScope() != null);
    const store = storeWith({
      retry: jest.fn(async () => {
        observe();
        return true;
      }),
      complete: jest.fn(async () => {
        observe();
        return true;
      }),
    });
    const dispatch = jest.fn(async () => {
      await Promise.resolve();
      observe();
      return successResult();
    });
    dispatch.mockImplementationOnce(async () => {
      observe();
      throw new AgentTriggerExecutionError('fixture failure', {
        mode: 'fire',
        certainty: 'definite',
        retryable: true,
        code: 'RATE_LIMITED',
        status: 429,
      });
    });
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch, now: () => START },
      { concurrency: 1 },
    );
    await engine.runTick();
    const recovered = createAgentTriggerDeliveryEngine(
      { store, dispatch, now: () => START },
      { concurrency: 1 },
    );
    await recovered.runTick();
    expect(store.retry).toHaveBeenCalledTimes(1);
    expect(store.complete).toHaveBeenCalledTimes(1);
    expect(scopes).toEqual([true, true, true, true]);
    expect(getProtectedTelemetryScope()).toBeUndefined();
  });

  it('claims, dispatches, and completes with the per-claim fence', async () => {
    const store = storeWith();
    const dispatch = jest.fn(async () => successResult());
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch, now: () => START, workerId: 'worker-1' },
      { concurrency: 1 },
    );

    await expect(engine.runTick()).resolves.toBe(1);

    expect(dispatch).toHaveBeenCalledWith(
      { version: 1 },
      {
        signal: expect.any(AbortSignal),
        attempt: 1,
        maxAttempts: 8,
        deliveryClaimToken: 'claim-1',
      },
    );
    expect(store.beginAttempt).toHaveBeenCalledWith({
      id: 'delivery-row-1',
      workerId: 'worker-1',
      claimToken: 'claim-1',
      now: START,
    });
    expect(store.complete).toHaveBeenCalledWith({
      id: 'delivery-row-1',
      workerId: 'worker-1',
      claimToken: 'claim-1',
      attempt: 1,
      result: successResult(),
      settledAt: START,
    });
  });

  it.each([
    ['honours a longer requested wait', '30', 30_000],
    ['keeps the default re-check for a shorter request', '1', 5_000],
    ['keeps the default re-check without a request', undefined, 5_000],
  ])('%s for a readiness deferral', async (_label, retryAfter, expectedDelayMs) => {
    const store = storeWith();
    const dispatch = jest.fn(async () => {
      throw new AgentTriggerExecutionError('The parent generation has not settled yet.', {
        mode: 'continue',
        certainty: 'definite',
        code: 'PARENT_NOT_READY',
        retryable: true,
        deferWithoutAttempt: true,
        ...(retryAfter != null && { retryAfter }),
      });
    });
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch, now: () => START, workerId: 'worker-1' },
      { concurrency: 1 },
    );

    await engine.runTick();

    expect(store.defer).toHaveBeenCalledWith(
      expect.objectContaining({
        availableAt: new Date(START.getTime() + expectedDelayMs),
      }),
    );
    expect(store.retry).not.toHaveBeenCalled();
  });

  it('schedules a completion settle at its exact deadline, below the polling floor', async () => {
    const store = storeWith();
    const deadline = new Date(START.getTime() + 75);
    const engine = createAgentTriggerDeliveryEngine(
      {
        store,
        now: () => START,
        dispatch: async () => {
          throw settlingCompletion(deadline);
        },
      },
      { concurrency: 1 },
    );
    await engine.runTick();
    expect(store.defer).toHaveBeenCalledWith(
      expect.objectContaining({ availableAt: deadline, completionSettleUntil: deadline }),
    );
    expect(store.retry).not.toHaveBeenCalled();
  });

  it('re-dispatches at once a delivery its deferral found expedited while held', async () => {
    const dispatchesWithin = async (deferred: boolean | 'expedited'): Promise<number> => {
      jest.useFakeTimers();
      try {
        /** Models the store: the deferred row is claimable again only when the
         * deferral honored a wake marker and moved it to now. */
        let claimable = true;
        const store = storeWith({
          claimNext: jest.fn(async () => {
            if (!claimable) {
              return null;
            }
            claimable = false;
            return delivery();
          }),
          defer: jest.fn(async () => {
            claimable = deferred === 'expedited';
            return deferred;
          }),
        });
        let dispatches = 0;
        const dispatch = jest.fn(async () => {
          dispatches++;
          if (dispatches > 1) {
            return successResult();
          }
          throw new AgentTriggerExecutionError('The parent generation has not settled yet.', {
            mode: 'continue',
            certainty: 'definite',
            code: 'PARENT_NOT_READY',
            retryable: true,
            deferWithoutAttempt: true,
            retryAfter: '30',
          });
        });
        const engine = createAgentTriggerDeliveryEngine(
          { store, dispatch, now: () => START, workerId: 'worker-1' },
          { concurrency: 1, tickMs: 60_000, maxIdleTickMs: 60_000 },
        );
        engine.start();
        await jest.advanceTimersByTimeAsync(100);
        await engine.stop();
        return dispatches;
      } finally {
        jest.useRealTimers();
      }
    };

    await expect(dispatchesWithin(true)).resolves.toBe(1);
    await expect(dispatchesWithin('expedited')).resolves.toBe(2);
  });

  it('reclaims an ordering release made due by a held wake signal without waiting for its stale deadline', async () => {
    jest.useFakeTimers();
    try {
      let claimable = true;
      const store = storeWith({
        claimNext: jest.fn(async () => {
          if (!claimable) return null;
          claimable = false;
          return delivery();
        }),
        findEarlierUnsettled: jest
          .fn()
          .mockResolvedValueOnce({ availableAt: new Date(START.getTime() + 60_000) })
          .mockResolvedValue(null),
        release: jest.fn(async () => {
          claimable = true;
          return true;
        }),
      });
      const dispatch = jest.fn(async () => successResult());
      const engine = createAgentTriggerDeliveryEngine(
        { store, dispatch, now: () => START },
        { concurrency: 1, tickMs: 60_000, maxIdleTickMs: 60_000 },
      );
      engine.start();
      await jest.advanceTimersByTimeAsync(100);
      await engine.stop();
      expect(store.release).toHaveBeenCalledTimes(1);
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('runs each claim pass under the protected log scope and a suppressed trace context', async () => {
    const withContext = jest.spyOn(context, 'with');
    const scopes: boolean[] = [];
    const store = storeWith({
      claimNext: jest.fn(async () => {
        scopes.push(getProtectedTelemetryScope() != null);
        return null;
      }),
    });
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch: jest.fn(async () => successResult()), now: () => START },
      { concurrency: 1 },
    );

    try {
      await engine.runTick();
      expect(scopes).toEqual([true]);
      expect(withContext.mock.calls.some(([scope]) => isTracingSuppressed(scope))).toBe(true);
      expect(getProtectedTelemetryScope()).toBeUndefined();
    } finally {
      withContext.mockRestore();
    }
  });

  it('arms each poll timer under the root trace context', async () => {
    jest.useFakeTimers();
    const withContext = jest.spyOn(context, 'with');
    try {
      const store = storeWith({ claimNext: jest.fn(async () => null) });
      const engine = createAgentTriggerDeliveryEngine(
        { store, dispatch: jest.fn(async () => successResult()), now: () => START },
        { concurrency: 1, tickMs: 1_000 },
      );
      engine.start();
      await jest.advanceTimersByTimeAsync(0);

      const timersArmed = withContext.mock.results.filter(
        (result, index) =>
          withContext.mock.calls[index][0] === ROOT_CONTEXT &&
          result.type === 'return' &&
          typeof (result.value as { unref?: unknown } | undefined)?.unref === 'function',
      );
      expect(timersArmed.length).toBeGreaterThan(0);
      await engine.stop();
    } finally {
      withContext.mockRestore();
      jest.useRealTimers();
    }
  });

  it('persists generation identity when a bound continuation starts', async () => {
    const envelope = createAgentTriggerEnvelope({
      mode: 'continue',
      requestId: 'request-1',
      deliveryId: 'delivery-1',
      receivedAt: 10,
      principal: { id: 'user-1' },
      target: {
        agentId: 'agent-1',
        conversationId: 'conversation-1',
        parentMessageId: 'response-1',
        bindingId: `evtbind_${'a'.repeat(48)}`,
        sourceKeyId: 'source-key',
      },
      event: {
        id: 'event-1',
        type: 'turn.ready',
        occurredAt: 9,
        source: { id: 'source-key', type: 'remote_api_key' },
      },
      input: 'Take the turn.',
    });
    const store = storeWith({
      claimNext: jest.fn(async () => delivery({ envelope, awaitTerminalHandling: true })),
    });
    const result: AgentTriggerExecutionResult = {
      mode: 'continue',
      status: 'started',
      conversationId: 'conversation-1',
      streamId: 'conversation-1',
      generationCreatedAt: 1_787_000_000_000,
    };
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch: jest.fn(async () => result), now: () => START, workerId: 'worker-1' },
      { concurrency: 1 },
    );

    await engine.runTick();

    expect(store.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        awaitTerminalHandling: true,
        handling: {
          status: 'started',
          conversationId: 'conversation-1',
          streamId: 'conversation-1',
          generationCreatedAt: 1_787_000_000_000,
          startedAt: START,
        },
      }),
    );
  });

  describe('the run a delivery starts', () => {
    const fired = (type: string) => ({
      version: 1,
      event: { id: 'event-1', type: 'review.submitted', source: { id: 'source-key', type } },
    });
    const started: AgentTriggerExecutionResult = {
      mode: 'fire',
      status: 'started',
      conversationId: 'conversation-1',
      streamId: 'conversation-1',
      generationCreatedAt: 1_787_000_000_000,
    };
    const completeWith = async (envelope: unknown, result: AgentTriggerExecutionResult) => {
      const store = storeWith({ claimNext: jest.fn(async () => delivery({ envelope })) });
      const engine = createAgentTriggerDeliveryEngine(
        { store, dispatch: jest.fn(async () => result), now: () => START, workerId: 'worker-1' },
        { concurrency: 1 },
      );
      await engine.runTick();
      return jest.mocked(store.complete).mock.calls[0][0];
    };

    it('is recorded as running for a delivery a key posted', async () => {
      await expect(completeWith(fired('remote_api_key'), started)).resolves.toMatchObject({
        run: {
          status: 'running',
          conversationId: 'conversation-1',
          generationCreatedAt: 1_787_000_000_000,
          startedAt: START,
        },
      });
    });

    it.each([
      ['a delivery from another source', fired('schedule'), started],
      [
        'a start reply that settled the delivery',
        fired('remote_api_key'),
        { ...started, status: 'settled' },
      ],
      [
        'a start reply with no generation',
        fired('remote_api_key'),
        { mode: 'fire', status: 'started', conversationId: 'conversation-1' },
      ],
      [
        'a steer into a running generation',
        fired('remote_api_key'),
        {
          mode: 'steer',
          status: 'queued',
          conversationId: 'conversation-1',
          steerId: 'steer-1',
          position: 0,
          preempt: false,
        },
      ],
    ] as const)('is not recorded for %s', async (_case, envelope, result) => {
      await expect(completeWith(envelope, result)).resolves.not.toHaveProperty('run');
    });
  });

  it('dispatches one structured invocation for every member of a claimed batch', async () => {
    const envelope = createAgentTriggerEnvelope({
      mode: 'continue',
      requestId: 'request-1',
      deliveryId: 'delivery-1',
      receivedAt: 10,
      principal: { id: 'user-1' },
      target: {
        agentId: 'agent-1',
        conversationId: 'thread-1',
        parentMessageId: 'placeholder',
        bindingId: `evtbind_${'a'.repeat(48)}`,
        sourceKeyId: 'source-key',
      },
      event: {
        id: 'event-1',
        type: 'notification.ready',
        occurredAt: 10,
        source: { id: 'source-key', type: 'remote_api_key' },
      },
      input: 'Handle event 1.',
    });
    const root = delivery({ envelope, batchMemberIds: ['row-2'] });
    const member = delivery({
      id: 'row-2',
      deliveryKey: 'trigger_2',
      claimToken: undefined,
      leaseBy: undefined,
      leaseUntil: undefined,
      status: 'batched',
      envelope: createAgentTriggerEnvelope({
        mode: 'continue',
        requestId: 'request-2',
        deliveryId: 'delivery-2',
        receivedAt: 11,
        principal: { id: 'user-1' },
        target: {
          agentId: 'agent-1',
          conversationId: 'thread-1',
          parentMessageId: 'placeholder',
          bindingId: `evtbind_${'a'.repeat(48)}`,
          sourceKeyId: 'source-key',
        },
        event: { ...envelope.event, id: 'event-2', occurredAt: 11 },
        input: 'Handle event 2.',
      }),
    });
    const store = storeWith({
      claimNext: jest.fn(async () => root),
      getBatch: jest.fn(async () => [member]),
    });
    const dispatch = jest.fn<
      Promise<AgentTriggerExecutionResult>,
      [unknown, { signal?: AbortSignal }?]
    >(async () => successResult());
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch, now: () => START, workerId: 'worker-1' },
      { concurrency: 1 },
    );

    await engine.runTick();

    expect(dispatch).toHaveBeenCalledTimes(1);
    const dispatched = dispatch.mock.calls[0]?.[0] as { input: string };
    expect(JSON.parse(dispatched.input)).toMatchObject({
      kind: 'librechat.agent_event_batch',
      count: 2,
    });
  });

  it('cancels and drains an in-flight delivery for one user', async () => {
    const store = storeWith();
    let dispatchStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      dispatchStarted = resolve;
    });
    const dispatch = jest.fn(
      async (_envelope: unknown, options?: { signal?: AbortSignal }) =>
        new Promise<AgentTriggerExecutionResult>((_resolve, reject) => {
          dispatchStarted?.();
          options?.signal?.addEventListener(
            'abort',
            () =>
              reject(
                new AgentTriggerExecutionError('cancelled', {
                  mode: 'fire',
                  certainty: 'ambiguous',
                  retryable: true,
                  code: 'ABORTED',
                }),
              ),
            { once: true },
          );
        }),
    );
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch, now: () => START, workerId: 'worker-1' },
      { concurrency: 1, maxAttempts: 1 },
    );

    const tick = engine.runTick();
    await started;
    await engine.cancelUser('user-1');
    await tick;

    expect(store.defer).toHaveBeenCalledWith({
      id: 'delivery-row-1',
      workerId: 'worker-1',
      claimToken: 'claim-1',
      attempt: 1,
      availableAt: new Date(START.getTime() + 5_000),
    });
    expect(store.retry).not.toHaveBeenCalled();
    expect(store.dead).not.toHaveBeenCalled();
    expect(store.complete).not.toHaveBeenCalled();
  });

  it('releases a claimed delivery without dispatch after its user is fenced', async () => {
    const store = storeWith();
    const dispatch = jest.fn(async () => successResult());
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch, now: () => START, workerId: 'worker-1' },
      { concurrency: 1 },
    );

    await engine.cancelUser('user-1');
    await expect(engine.runTick()).resolves.toBe(1);

    expect(store.release).toHaveBeenCalledWith({
      id: 'delivery-row-1',
      workerId: 'worker-1',
      claimToken: 'claim-1',
      availableAt: START,
    });
    expect(store.beginAttempt).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();

    engine.releaseUserCancellation('user-1');
    await engine.runTick();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('honors Retry-After for a retryable admission rejection', async () => {
    const store = storeWith();
    const error = new AgentTriggerExecutionError('busy', {
      mode: 'fire',
      certainty: 'definite',
      retryable: true,
      code: 'RATE_LIMITED',
      status: 429,
      retryAfter: '120',
    });
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch: async () => Promise.reject(error), now: () => START },
      { concurrency: 1 },
    );

    await engine.runTick();

    expect(store.retry).toHaveBeenCalledWith(
      expect.objectContaining({
        claimToken: 'claim-1',
        availableAt: new Date(START.getTime() + 120_000),
        error: expect.objectContaining({
          code: 'RATE_LIMITED',
          certainty: 'definite',
          retryable: true,
          status: 429,
        }),
      }),
    );
    expect(store.dead).not.toHaveBeenCalled();
  });

  it('defers a fenced principal without consuming its delivery attempt', async () => {
    const store = storeWith();
    const engine = createAgentTriggerDeliveryEngine(
      {
        store,
        dispatch: async () =>
          Promise.reject(new AgentTriggerDeliveryDeferredError('principal fenced')),
        now: () => START,
        workerId: 'worker-1',
      },
      { concurrency: 1 },
    );

    await engine.runTick();

    expect(store.defer).toHaveBeenCalledWith({
      id: 'delivery-row-1',
      workerId: 'worker-1',
      claimToken: 'claim-1',
      attempt: 1,
      availableAt: new Date(START.getTime() + 5_000),
    });
    expect(store.retry).not.toHaveBeenCalled();
    expect(store.dead).not.toHaveBeenCalled();
  });

  it('defers a cross-replica account-deletion rejection without consuming its attempt', async () => {
    const store = storeWith();
    const engine = createAgentTriggerDeliveryEngine(
      {
        store,
        dispatch: async () =>
          Promise.reject(
            new AgentTriggerExecutionError('account deletion is in progress', {
              mode: 'fire',
              certainty: 'definite',
              retryable: false,
              code: 'ACCOUNT_DELETION_IN_PROGRESS',
              status: 409,
            }),
          ),
        now: () => START,
        workerId: 'worker-1',
      },
      { concurrency: 1, maxAttempts: 1 },
    );

    await engine.runTick();

    expect(store.defer).toHaveBeenCalledWith({
      id: 'delivery-row-1',
      workerId: 'worker-1',
      claimToken: 'claim-1',
      attempt: 1,
      availableAt: new Date(START.getTime() + 5_000),
    });
    expect(store.retry).not.toHaveBeenCalled();
    expect(store.dead).not.toHaveBeenCalled();
  });

  it('defers an auth-stage account-deletion rejection without consuming its attempt', async () => {
    const store = storeWith();
    const engine = createAgentTriggerDeliveryEngine(
      {
        store,
        dispatch: async () =>
          Promise.reject(
            new AgentTriggerExecutionError('account deletion is in progress', {
              mode: 'fire',
              certainty: 'definite',
              retryable: false,
              code: 'ACCOUNT_DELETION_IN_PROGRESS',
              status: 401,
            }),
          ),
        now: () => START,
        workerId: 'worker-1',
      },
      { concurrency: 1, maxAttempts: 1 },
    );

    await engine.runTick();

    expect(store.defer).toHaveBeenCalledWith({
      id: 'delivery-row-1',
      workerId: 'worker-1',
      claimToken: 'claim-1',
      attempt: 1,
      availableAt: new Date(START.getTime() + 5_000),
    });
    expect(store.retry).not.toHaveBeenCalled();
    expect(store.dead).not.toHaveBeenCalled();
  });

  it('defers a continuation until its parent generation settles without consuming an attempt', async () => {
    const store = storeWith();
    const engine = createAgentTriggerDeliveryEngine(
      {
        store,
        dispatch: async () =>
          Promise.reject(
            new AgentTriggerExecutionError('parent generation is still running', {
              mode: 'continue',
              certainty: 'definite',
              retryable: true,
              deferWithoutAttempt: true,
              code: 'PARENT_NOT_READY',
              status: 409,
            }),
          ),
        now: () => START,
        workerId: 'worker-1',
      },
      { concurrency: 1, maxAttempts: 1 },
    );

    await engine.runTick();

    expect(store.defer).toHaveBeenCalledWith({
      id: 'delivery-row-1',
      workerId: 'worker-1',
      claimToken: 'claim-1',
      attempt: 1,
      availableAt: new Date(START.getTime() + 5_000),
    });
    expect(store.retry).not.toHaveBeenCalled();
    expect(store.dead).not.toHaveBeenCalled();
  });

  it('does not shorten Retry-After to the exponential backoff cap', async () => {
    const store = storeWith();
    const error = new AgentTriggerExecutionError('maintenance', {
      mode: 'fire',
      certainty: 'definite',
      retryable: true,
      retryAfter: '3600',
    });
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch: async () => Promise.reject(error), now: () => START },
      { concurrency: 1, retryCapMs: 1_000 },
    );

    await engine.runTick();

    expect(store.retry).toHaveBeenCalledWith(
      expect.objectContaining({
        availableAt: new Date(START.getTime() + 60 * 60_000),
      }),
    );
  });

  it('stamps dead letters with the configured retention deadline', async () => {
    const store = storeWith();
    const engine = createAgentTriggerDeliveryEngine(
      {
        store,
        dispatch: async () => Promise.reject(new AgentTriggerDispatchError('invalid envelope')),
        now: () => START,
      },
      { concurrency: 1, deadLetterRetentionMs: 7 * 24 * 60 * 60_000 },
    );

    await engine.runTick();

    expect(store.dead).toHaveBeenCalledWith(
      expect.objectContaining({
        expiresAt: new Date(START.getTime() + 7 * 24 * 60 * 60_000),
      }),
    );
  });

  it('leaves dead letters without a deadline when no retention is configured', async () => {
    const store = storeWith();
    const engine = createAgentTriggerDeliveryEngine(
      {
        store,
        dispatch: async () => Promise.reject(new AgentTriggerDispatchError('invalid envelope')),
        now: () => START,
      },
      { concurrency: 1 },
    );

    await engine.runTick();

    expect(store.dead).toHaveBeenCalledWith(
      expect.not.objectContaining({ expiresAt: expect.anything() }),
    );
  });

  it('dead-letters invalid envelopes without retrying', async () => {
    const transitions: string[] = [];
    const store = storeWith({
      dead: jest.fn(async () => {
        transitions.push('delivery-dead');
        return true;
      }),
    });
    const settleSourceBeforeDeadLetter = jest.fn(async () => {
      transitions.push('source-dead');
    });
    const engine = createAgentTriggerDeliveryEngine(
      {
        store,
        dispatch: async () => Promise.reject(new AgentTriggerDispatchError('invalid envelope')),
        settleSourceBeforeDeadLetter,
        now: () => START,
      },
      { concurrency: 1 },
    );

    await engine.runTick();

    expect(store.dead).toHaveBeenCalledWith(
      expect.objectContaining({
        claimToken: 'claim-1',
        error: expect.objectContaining({
          code: 'INVALID_ENVELOPE',
          certainty: 'definite',
          retryable: false,
        }),
      }),
    );
    expect(settleSourceBeforeDeadLetter).toHaveBeenCalledWith(
      { version: 1 },
      expect.objectContaining({ code: 'INVALID_ENVELOPE' }),
    );
    expect(transitions).toEqual(['source-dead', 'delivery-dead']);
    expect(store.retry).not.toHaveBeenCalled();
  });

  it('bounds one terminal failure before source and delivery settlement', async () => {
    const oversized = 'x'.repeat(3_000);
    const store = storeWith();
    const settleSourceBeforeDeadLetter = jest.fn(
      async (_envelope: unknown, _failure: AgentTriggerDeliveryFailure) => undefined,
    );
    const engine = createAgentTriggerDeliveryEngine(
      {
        store,
        dispatch: async () =>
          Promise.reject(
            new AgentTriggerExecutionError(oversized, {
              mode: 'fire',
              certainty: 'definite',
              retryable: false,
              code: oversized,
            }),
          ),
        settleSourceBeforeDeadLetter,
        now: () => START,
      },
      { concurrency: 1 },
    );

    await engine.runTick();

    const sourceFailure = settleSourceBeforeDeadLetter.mock.calls[0]?.[1];
    const deliveryFailure = (store.dead as jest.Mock).mock.calls[0]?.[0]?.error;
    expect(sourceFailure).toMatchObject({
      code: 'x'.repeat(128),
      message: 'x'.repeat(2_048),
    });
    expect(deliveryFailure).toEqual(sourceFailure);
  });

  it('only settles a delivery again that failed for good, later each time, with its first reason', async () => {
    let at = START;
    let row = delivery({ attempts: 0 });
    const waits: number[] = [];
    const store = storeWith({
      claimNext: jest.fn(async () => row),
      beginAttempt: jest.fn(async () => 1),
      retry: jest.fn(async ({ error, availableAt, attempt }) => {
        row = delivery({ attempts: attempt, lastError: error });
        waits.push((availableAt.getTime() - at.getTime()) / 1000);
        at = availableAt;
        return true;
      }),
    });
    const dispatch = jest.fn(async () =>
      Promise.reject(new AgentTriggerDispatchError('invalid envelope')),
    );
    let writable = false;
    const engine = createAgentTriggerDeliveryEngine(
      {
        store,
        dispatch,
        settleSourceBeforeDeadLetter: async () => {
          if (!writable) throw new Error('source write unavailable');
        },
        now: () => at,
      },
      { concurrency: 1, maxAttempts: 8 },
    );

    for (let i = 0; i < 8; i += 1) await engine.runTick();
    expect(waits).toEqual([30, 30, 60, 120, 240, 420, 900, 900]);
    expect(store.dead).not.toHaveBeenCalled();

    writable = true;
    await engine.runTick();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(store.dead).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'INVALID_ENVELOPE', attemptedAt: START }),
      }),
    );
  });

  it('dead-letters an exhausted row without dispatching again', async () => {
    const store = storeWith({
      claimNext: jest.fn(async () => delivery({ attempts: 8 })),
    });
    const dispatch = jest.fn(async () => successResult());
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch, now: () => START },
      { concurrency: 1, maxAttempts: 8 },
    );

    await engine.runTick();

    expect(dispatch).not.toHaveBeenCalled();
    expect(store.beginAttempt).not.toHaveBeenCalled();
    expect(store.dead).toHaveBeenCalledWith(expect.objectContaining({ claimToken: 'claim-1' }));
  });

  it.each([false, true])(
    'offers configured receipt recovery when already exhausted is %s',
    async (exhausted) => {
      const store = storeWith({
        claimNext: jest.fn(async () => delivery({ attempts: exhausted ? 1 : 0 })),
      });
      const engine = createAgentTriggerDeliveryEngine(
        {
          store,
          now: () => START,
          dispatch: async () => {
            throw new Error('database unavailable');
          },
        },
        { concurrency: 1, maxAttempts: 1, retryCapMs: 123_000 },
      );
      await engine.runTick();
      expect(store.dead).toHaveBeenCalledWith(
        expect.objectContaining({
          receiptRetryAt: new Date(START.getTime() + 123_000),
          error: expect.objectContaining({ retryable: true }),
        }),
      );
    },
  );

  it('bounds a persisted last failure before exhausting its source', async () => {
    const oversized = 'x'.repeat(3_000);
    const store = storeWith({
      claimNext: jest.fn(async () =>
        delivery({
          attempts: 8,
          lastError: {
            code: oversized,
            message: oversized,
            certainty: 'ambiguous',
            retryable: true,
            attemptedAt: START,
          },
        }),
      ),
    });
    const settleSourceBeforeDeadLetter = jest.fn(async () => undefined);
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch: jest.fn(), settleSourceBeforeDeadLetter, now: () => START },
      { concurrency: 1, maxAttempts: 8 },
    );

    await engine.runTick();

    expect(settleSourceBeforeDeadLetter).toHaveBeenCalledWith(
      { version: 1 },
      expect.objectContaining({ code: 'x'.repeat(128), message: 'x'.repeat(2_048) }),
    );
    expect(store.dead).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          code: 'x'.repeat(128),
          message: 'x'.repeat(2_048),
        }),
      }),
    );
  });

  it('does not dead-letter an exhausted row until its source is terminal', async () => {
    const store = storeWith({
      claimNext: jest.fn(async () => delivery({ attempts: 8 })),
    });
    const settleSourceBeforeDeadLetter = jest.fn(async () => {
      throw new Error('source write unavailable');
    });
    const engine = createAgentTriggerDeliveryEngine(
      {
        store,
        dispatch: jest.fn(async () => successResult()),
        settleSourceBeforeDeadLetter,
        now: () => START,
        workerId: 'worker-1',
      },
      { concurrency: 1, maxAttempts: 8 },
    );

    await engine.runTick();

    expect(settleSourceBeforeDeadLetter).toHaveBeenCalledWith(
      { version: 1 },
      expect.objectContaining({ retryable: true }),
    );
    expect(store.dead).not.toHaveBeenCalled();
    expect(store.retry).toHaveBeenCalledWith(
      expect.objectContaining({
        attempt: 8,
        error: expect.objectContaining({ code: 'DELIVERY_FAILED' }),
        availableAt: new Date(START.getTime() + 30_000),
      }),
    );
  });

  it('rechecks a leased predecessor promptly instead of waiting for its full lease', async () => {
    const store = storeWith({
      findEarlierUnsettled: jest.fn(async () => ({
        availableAt: new Date(START.getTime() + 2_000),
        leaseUntil: new Date(START.getTime() + 4_000),
      })),
    });
    const dispatch = jest.fn(async () => successResult());
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch, now: () => START },
      { concurrency: 1 },
    );

    await engine.runTick();

    expect(store.release).toHaveBeenCalledWith({
      id: 'delivery-row-1',
      workerId: expect.any(String),
      claimToken: 'claim-1',
      availableAt: new Date(START.getTime() + 250),
    });
    expect(store.beginAttempt).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('does not poll ahead of a pending predecessor eligibility time', async () => {
    const store = storeWith({
      findEarlierUnsettled: jest.fn(async () => ({
        availableAt: new Date(START.getTime() + 4_000),
      })),
    });
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch: async () => successResult(), now: () => START },
      { concurrency: 1 },
    );

    await engine.runTick();

    expect(store.release).toHaveBeenCalledWith(
      expect.objectContaining({ availableAt: new Date(START.getTime() + 4_000) }),
    );
  });

  it('rechecks an active actor turn without a tight delivery-lease polling loop', async () => {
    const store = storeWith({
      findEarlierUnsettled: jest.fn(async () => ({
        availableAt: START,
        reason: 'active_handling' as const,
      })),
    });
    const dispatch = jest.fn(async () => successResult());
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch, now: () => START },
      { concurrency: 1 },
    );

    await engine.runTick();

    expect(store.release).toHaveBeenCalledWith(
      expect.objectContaining({ availableAt: new Date(START.getTime() + 5_000) }),
    );
    expect(store.beginAttempt).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('starts independent deliveries up to the configured concurrency', async () => {
    let releaseDispatch: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseDispatch = resolve;
    });
    let dispatchStarts = 0;
    let bothStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      bothStarted = resolve;
    });
    const records = [delivery(), delivery({ id: 'delivery-row-2', claimToken: 'claim-2' })];
    const store = storeWith({
      claimNext: jest.fn(async () => records.shift() ?? null),
    });
    const dispatch = jest.fn(async () => {
      dispatchStarts += 1;
      if (dispatchStarts === 2) {
        bothStarted?.();
      }
      await gate;
      return successResult();
    });
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch, now: () => START },
      { concurrency: 2 },
    );

    const tick = engine.runTick();
    await started;
    expect(dispatch).toHaveBeenCalledTimes(2);
    releaseDispatch?.();
    await tick;
  });

  it('backs off polling while idle and snaps back on a wake', async () => {
    jest.useFakeTimers();
    try {
      const store = storeWith({ claimNext: jest.fn(async () => null) });
      const dispatch = jest.fn(async () => successResult());
      const engine = createAgentTriggerDeliveryEngine(
        { store, dispatch, now: () => START, workerId: 'worker-1' },
        { concurrency: 1, tickMs: 1_000, maxIdleTickMs: 8_000 },
      );

      engine.start();
      await jest.advanceTimersByTimeAsync(0);
      expect(store.claimNext).toHaveBeenCalledTimes(1);

      /** Idle polls land at +1s, +5s, +13s (doubling, capped at 8s): 3 more claims in 15s, not 15. */
      await jest.advanceTimersByTimeAsync(15_000);
      expect(store.claimNext).toHaveBeenCalledTimes(4);

      /** A wake — an enqueue nudge or a finished delivery — claims immediately and
       *  re-arms the base cadence, so the next idle poll is one second out again. */
      engine.wake();
      await jest.advanceTimersByTimeAsync(0);
      expect(store.claimNext).toHaveBeenCalledTimes(5);
      await jest.advanceTimersByTimeAsync(1_000);
      expect(store.claimNext).toHaveBeenCalledTimes(6);

      await engine.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('returns to the base cadence after a claimed delivery interrupts an idle stretch', async () => {
    jest.useFakeTimers();
    try {
      const responses: Array<AgentTriggerDeliveryRecord | null> = [
        null,
        null,
        delivery(),
        null,
        null,
      ];
      const store = storeWith({
        claimNext: jest.fn(async () => (responses.length > 0 ? (responses.shift() ?? null) : null)),
      });
      const dispatch = jest.fn(async () => successResult());
      const engine = createAgentTriggerDeliveryEngine(
        { store, dispatch, now: () => START, workerId: 'worker-1' },
        { concurrency: 1, tickMs: 1_000, maxIdleTickMs: 8_000 },
      );

      engine.start();
      /** start (null) -> +1s (null) -> +5s: the third claim finds work. */
      await jest.advanceTimersByTimeAsync(5_000);
      expect(dispatch).toHaveBeenCalledTimes(1);
      const claimsAfterWork = (store.claimNext as jest.Mock).mock.calls.length;

      /** The completed delivery wakes the engine, so polling resumes at one-second steps. */
      await jest.advanceTimersByTimeAsync(1_000);
      expect((store.claimNext as jest.Mock).mock.calls.length).toBeGreaterThan(claimsAfterWork);

      await engine.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps polling at the base cadence while claims are failing', async () => {
    jest.useFakeTimers();
    try {
      const store = storeWith({
        claimNext: jest.fn(async () => {
          throw new Error('mongo unavailable');
        }),
      });
      const dispatch = jest.fn(async () => successResult());
      const engine = createAgentTriggerDeliveryEngine(
        { store, dispatch, now: () => START, workerId: 'worker-1' },
        { concurrency: 1, tickMs: 1_000, maxIdleTickMs: 8_000 },
      );

      engine.start();
      /** A failed claim proves nothing about the queue, so recovery attempts stay
       *  one second apart instead of stretching toward the idle ceiling. */
      await jest.advanceTimersByTimeAsync(10_000);
      expect((store.claimNext as jest.Mock).mock.calls.length).toBeGreaterThanOrEqual(10);

      await engine.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('claims a scheduled retry when it becomes eligible instead of waiting out the idle backoff', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(START);
    try {
      let handedFirst = false;
      let handedRetry = false;
      const store = storeWith({
        claimNext: jest.fn(async () => {
          if (!handedFirst) {
            handedFirst = true;
            return delivery();
          }
          if (!handedRetry && Date.now() >= START.getTime() + 20_000) {
            handedRetry = true;
            return delivery({ claimToken: 'claim-2', attempts: 1 });
          }
          return null;
        }),
      });
      const retryable = new AgentTriggerExecutionError('busy', {
        mode: 'fire',
        certainty: 'definite',
        retryable: true,
        code: 'RATE_LIMITED',
        status: 429,
        retryAfter: '20',
      });
      const dispatch = jest
        .fn()
        .mockRejectedValueOnce(retryable)
        .mockImplementation(async () => successResult());
      const engine = createAgentTriggerDeliveryEngine(
        { store, dispatch, now: () => new Date(), workerId: 'worker-1' },
        { concurrency: 1, tickMs: 1_000, maxIdleTickMs: 60_000 },
      );

      engine.start();
      await jest.advanceTimersByTimeAsync(0);
      expect(store.retry).toHaveBeenCalledWith(
        expect.objectContaining({ availableAt: new Date(START.getTime() + 20_000) }),
      );

      /** The idle backoff alone would next poll at +31s; the recorded eligibility
       *  caps the sleep so the retry is claimed on time. */
      await jest.advanceTimersByTimeAsync(21_000);
      expect(dispatch).toHaveBeenCalledTimes(2);

      await engine.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('tracks several eligibility deadlines and interrupts a capped idle sleep for a new earliest', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(START);
    try {
      const handed = new Set<string>();
      const pendingAt = new Map<string, number>([
        ['claim-1', 0],
        ['claim-2', 0],
        ['retry-1', START.getTime() + 5_000],
        ['retry-2', START.getTime() + 23_000],
      ]);
      const store = storeWith({
        claimNext: jest.fn(async () => {
          for (const [token, at] of pendingAt) {
            if (!handed.has(token) && Date.now() >= at) {
              handed.add(token);
              return delivery({ claimToken: token });
            }
          }
          return null;
        }),
      });
      const retryable = (retryAfter: string) =>
        new AgentTriggerExecutionError('busy', {
          mode: 'fire',
          certainty: 'definite',
          retryable: true,
          code: 'RATE_LIMITED',
          status: 429,
          retryAfter,
        });
      const dispatch = jest
        .fn()
        .mockRejectedValueOnce(retryable('5'))
        .mockRejectedValueOnce(retryable('23'))
        .mockImplementation(async () => successResult());
      const engine = createAgentTriggerDeliveryEngine(
        { store, dispatch, now: () => new Date(), workerId: 'worker-1' },
        { concurrency: 2, tickMs: 1_000, maxIdleTickMs: 60_000 },
      );

      engine.start();
      await jest.advanceTimersByTimeAsync(0);
      expect(dispatch).toHaveBeenCalledTimes(2);

      /** Both retry deadlines are tracked: the +5s one fires on time, and the +23s one
       *  survives it — a single-slot tracker would discard it and idle to the cap. */
      await jest.advanceTimersByTimeAsync(6_000);
      expect(dispatch).toHaveBeenCalledTimes(3);
      await jest.advanceTimersByTimeAsync(18_000);
      expect(dispatch).toHaveBeenCalledTimes(4);

      /** And a deadline learned while the timer already sleeps toward the idle cap
       *  re-arms it: nothing new until the engine has idled well past base cadence. */
      await jest.advanceTimersByTimeAsync(40_000);
      pendingAt.set('late-arrival', Date.now() + 3_000);
      engine.noteEligibleAt(new Date(Date.now() + 3_000));
      await jest.advanceTimersByTimeAsync(4_000);
      expect(dispatch).toHaveBeenCalledTimes(5);

      await engine.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('coalesces overlapping ticks into one claim pass', async () => {
    let releaseClaim: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    const claimNext = jest.fn(async () => {
      await gate;
      return null;
    });
    const store = storeWith({ claimNext });
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch: async () => successResult() },
      { concurrency: 1 },
    );

    const first = engine.runTick();
    const second = engine.runTick();
    releaseClaim?.();
    await Promise.all([first, second]);
    expect(claimNext).toHaveBeenCalledTimes(1);
  });

  it('uses one claim when an idle worker has no due work', async () => {
    const claimNext = jest.fn(async () => null);
    const engine = createAgentTriggerDeliveryEngine(
      { store: storeWith({ claimNext }), dispatch: async () => successResult() },
      { concurrency: 4 },
    );

    await expect(engine.runTick()).resolves.toBe(0);

    expect(claimNext).toHaveBeenCalledTimes(1);
  });

  describe('with four slots', () => {
    const queue = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        delivery({ id: `row-${index}`, claimToken: `claim-${index}` }),
      );
    const gated = () => {
      let open = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { gate, open };
    };
    const engineOf = (
      claimNext: AgentTriggerDeliveryStore['claimNext'],
      dispatch = jest.fn(async () => successResult()),
    ) => {
      const store = storeWith({ claimNext });
      const engine = createAgentTriggerDeliveryEngine(
        { store, dispatch, now: () => START },
        { concurrency: 4 },
      );
      return { store, dispatch, engine };
    };

    it('ends the search with the first claim that finds nothing', async () => {
      const records = queue(1);
      const claimNext = jest.fn(async () => records.shift() ?? null);
      const { engine, dispatch } = engineOf(claimNext);
      await expect(engine.runTick()).resolves.toBe(1);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(claimNext).toHaveBeenCalledTimes(2);
    });

    it('runs four at the same time and leaves the fifth', async () => {
      const records = queue(5);
      const claimNext = jest.fn(async () => records.shift() ?? null);
      const { gate, open } = gated();
      const running = gated();
      const dispatch = jest.fn(async () => {
        if (dispatch.mock.calls.length === 4) running.open();
        await gate;
        return successResult();
      });
      const { engine } = engineOf(claimNext, dispatch);
      const tick = engine.runTick();
      await running.gate;
      open();
      await expect(tick).resolves.toBe(4);
      expect(claimNext).toHaveBeenCalledTimes(4);
    });

    it('starts a delivery before the next search has ended', async () => {
      const [first] = queue(1);
      const { gate, open } = gated();
      const claimNext = jest
        .fn<Promise<AgentTriggerDeliveryRecord | null>, []>()
        .mockResolvedValueOnce(first)
        .mockImplementationOnce(() => gate.then(() => null));
      const running = gated();
      const { engine } = engineOf(
        claimNext,
        jest.fn(async () => {
          running.open();
          return successResult();
        }),
      );
      const tick = engine.runTick();
      await running.gate;
      open();
      await expect(tick).resolves.toBe(1);
    });

    it('keeps what it has when a later claim fails', async () => {
      const [first] = queue(1);
      const claimNext = jest
        .fn<Promise<AgentTriggerDeliveryRecord | null>, []>()
        .mockResolvedValueOnce(first)
        .mockRejectedValueOnce(new Error('mongo unavailable'));
      const { engine, store } = engineOf(claimNext);
      await expect(engine.runTick()).resolves.toBe(1);
      expect(store.complete).toHaveBeenCalledTimes(1);
      expect(claimNext).toHaveBeenCalledTimes(2);
    });

    it('hands back what a claim finds after the stop, and claims no more', async () => {
      const [first, late] = queue(2);
      const { gate, open } = gated();
      const claimNext = jest
        .fn<Promise<AgentTriggerDeliveryRecord | null>, []>()
        .mockResolvedValueOnce(first)
        .mockImplementation(() => gate.then(() => late));
      const running = gated();
      const { engine, store, dispatch } = engineOf(
        claimNext,
        jest.fn(async () => {
          running.open();
          return successResult();
        }),
      );
      const tick = engine.runTick();
      await running.gate;
      const stopping = engine.stop();
      open();
      await Promise.all([tick, stopping]);
      expect(store.release).toHaveBeenCalledWith(expect.objectContaining({ id: late.id }));
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(claimNext).toHaveBeenCalledTimes(2);
    });
  });

  it('fills an open worker slot while an earlier independent delivery is still running', async () => {
    const records = [delivery({ envelope: { delivery: 1 } })];
    const store = storeWith({
      claimNext: jest.fn(async () => records.shift() ?? null),
    });
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseSecond: (() => void) | undefined;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let firstStarted: (() => void) | undefined;
    const firstStart = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    let secondStarted: (() => void) | undefined;
    const secondStart = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    const dispatch = jest.fn(async (value: unknown) => {
      const deliveryNumber = (value as { delivery: number }).delivery;
      if (deliveryNumber === 1) {
        firstStarted?.();
        await firstGate;
      } else {
        secondStarted?.();
        await secondGate;
      }
      return successResult();
    });
    const engine = createAgentTriggerDeliveryEngine({ store, dispatch }, { concurrency: 2 });

    engine.start();
    await firstStart;
    records.push(
      delivery({ id: 'delivery-row-2', claimToken: 'claim-2', envelope: { delivery: 2 } }),
    );
    engine.wake();
    await secondStart;

    expect(dispatch).toHaveBeenCalledTimes(2);
    releaseFirst?.();
    releaseSecond?.();
    await engine.stop();
  });

  it('retries ambiguously when execution succeeds but result persistence fails', async () => {
    const store = storeWith({
      complete: jest.fn(async () => Promise.reject(new Error('mongo unavailable'))),
    });
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch: async () => successResult(), now: () => START, random: () => 0 },
      { concurrency: 1, retryBaseMs: 1_000 },
    );

    await engine.runTick();

    expect(store.retry).toHaveBeenCalledWith(
      expect.objectContaining({
        claimToken: 'claim-1',
        availableAt: new Date(START.getTime() + 500),
        error: expect.objectContaining({
          code: 'RESULT_PERSISTENCE_FAILED',
          certainty: 'ambiguous',
          retryable: true,
        }),
      }),
    );
  });

  it('aborts in-flight dispatch during stop and persists a retry', async () => {
    const store = storeWith();
    let dispatchStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      dispatchStarted = resolve;
    });
    const dispatch = jest.fn(
      (
        _envelope: unknown,
        options?: { signal?: AbortSignal },
      ): Promise<AgentTriggerExecutionResult> =>
        new Promise((_, reject) => {
          dispatchStarted?.();
          options?.signal?.addEventListener(
            'abort',
            () =>
              reject(
                new AgentTriggerExecutionError('stopping', {
                  mode: 'fire',
                  certainty: 'definite',
                  retryable: true,
                  code: 'ABORTED',
                }),
              ),
            { once: true },
          );
        }),
    );
    const engine = createAgentTriggerDeliveryEngine(
      { store, dispatch, now: () => START },
      { concurrency: 1 },
    );

    const tick = engine.runTick();
    await started;
    await engine.stop();
    await tick;

    expect(store.retry).toHaveBeenCalledWith(
      expect.objectContaining({
        claimToken: 'claim-1',
        error: expect.objectContaining({ code: 'ABORTED', retryable: true }),
      }),
    );
  });
});
