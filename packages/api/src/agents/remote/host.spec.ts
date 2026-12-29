import type { ChatCompletionRunEnvelope } from '../envelope';
import type { AgentExecutionConnection } from './host';
import { OwnAccessUncheckedError, requireOwnAccess } from '../ownAccess';
import { inPublicRun } from '../__tests__/helpers/publicRun';
import { createToolPreparation } from '../preparation';
import { GenerationJobManager } from '~/stream';
import { executeAgentRun } from './host';

jest.mock('~/stream', () => ({
  GenerationJobManager: {
    createJob: jest.fn(),
    getJobStore: jest.fn(() => ({})),
    beginProviderExecution: jest.fn(),
    completeJob: jest.fn(),
    markProviderExecutionDrained: jest.fn(),
  },
}));

const manager = GenerationJobManager as jest.Mocked<typeof GenerationJobManager>;

function createEnvelope(): ChatCompletionRunEnvelope {
  return {
    version: 1,
    protocol: 'chat.completions',
    requestId: 'request-1',
    receivedAt: 1,
    principal: { userId: 'user-1' },
    payload: {
      model: 'agent-1',
      messages: [{ role: 'user', content: 'hello' }],
    },
  };
}

describe('executeAgentRun', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    manager.createJob.mockResolvedValue({
      streamId: 'run-1',
      createdAt: 10,
      status: 'running',
      abortController: new AbortController(),
      metadata: { providerExecutionId: 'provider-1' },
    } as never);
    manager.beginProviderExecution.mockResolvedValue(true);
    manager.completeJob.mockResolvedValue(true);
    manager.markProviderExecutionDrained.mockResolvedValue(true);
  });

  it('executes and settles from an envelope without HTTP request or response objects', async () => {
    const execute = jest.fn(async () => 'done');

    await expect(
      executeAgentRun({
        envelope: createEnvelope(),
        runId: 'run-1',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        execute,
      }),
    ).resolves.toBe('done');

    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'run-1' }),
      expect.objectContaining({ admitBalance: expect.any(Function) }),
    );
    expect(manager.completeJob).toHaveBeenCalledWith('run-1', undefined, 10);
    expect(manager.markProviderExecutionDrained).toHaveBeenCalledWith('run-1', 10, 'provider-1');
  });

  it('holds a balance admission until the run has settled, then releases it', async () => {
    const order: string[] = [];
    const release = jest.fn(async () => {
      order.push('release');
    });
    const admit = jest.fn(async () => ({ reservationId: 'hold', release }));
    manager.completeJob.mockImplementation(async () => {
      order.push('settle');
      return true;
    });
    const admission = {
      user: 'user-1',
      agent: { model: 'gpt-4o-mini' },
      prompt: 'hello',
    };

    await executeAgentRun({
      envelope: createEnvelope(),
      runId: 'run-1',
      conversationId: 'conversation-1',
      isPrincipalActive: async () => true,
      balance: { admit },
      execute: async (_execution, scope) => {
        await scope.admitBalance(admission);
        order.push('execute');
        return 'done';
      },
    });

    expect(admit).toHaveBeenCalledWith(admission);
    expect(order).toEqual(['execute', 'settle', 'release']);
  });

  it('settles a run whose balance admission is refused, holding nothing', async () => {
    const refusal = new Error('insufficient');
    const handleExecutionError = jest.fn(async () => 'refused');

    await expect(
      executeAgentRun({
        envelope: createEnvelope(),
        runId: 'run-1',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        balance: { admit: async () => Promise.reject(refusal) },
        execute: async (_execution, scope) => {
          await scope.admitBalance({ user: 'user-1', agent: {}, prompt: '' });
          return 'done';
        },
        handleExecutionError,
      }),
    ).resolves.toBe('refused');
    expect(handleExecutionError).toHaveBeenCalledWith(refusal, expect.any(AbortSignal));
    expect(manager.completeJob).toHaveBeenCalledWith('run-1', 'Remote agent execution failed', 10);
  });

  it.each([
    ['goes through', async () => 'done'],
    ['fails before it asks for admission', async () => Promise.reject(new Error('no tools'))],
  ])('takes over what its decision holds, and releases it when the run %s', async (_case, end) => {
    const release = jest.fn(async () => undefined);
    const admit = jest.fn(async () => undefined);
    const result = executeAgentRun<string>({
      envelope: createEnvelope(),
      runId: 'run-1',
      conversationId: 'conversation-1',
      isPrincipalActive: async () => true,
      balance: { admit, takeDecision: async () => ({ release }) },
      execute: async (_execution, scope) => {
        expect(release).not.toHaveBeenCalled();
        const ended = await end();
        await scope.admitBalance({ user: 'user-1', agent: {}, prompt: '' });
        return ended;
      },
      handleExecutionError: async () => 'failed',
    });

    await expect(result).resolves.toMatch(/done|failed/);
    expect(admit).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('leaves what a decision holds to the delivery that started the provider', async () => {
    const takeDecision = jest.fn(async () => undefined);
    manager.beginProviderExecution.mockResolvedValueOnce(false);

    await expect(
      executeAgentRun({
        envelope: createEnvelope(),
        runId: 'run-1',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        balance: { admit: jest.fn(), takeDecision },
        execute: async () => 'done',
      }),
    ).rejects.toThrow();

    expect(takeDecision).not.toHaveBeenCalled();
  });

  it('asks for admission itself when nothing was held for it', async () => {
    const admit = jest.fn(async () => undefined);
    await executeAgentRun({
      envelope: createEnvelope(),
      runId: 'run-1',
      conversationId: 'conversation-1',
      isPrincipalActive: async () => true,
      balance: { admit, takeDecision: async () => undefined },
      execute: async (_execution, scope) =>
        scope.admitBalance({ user: 'user-1', agent: {}, prompt: '' }),
    });
    expect(admit).toHaveBeenCalledTimes(1);
  });

  it('admits nothing for a run given no balance', async () => {
    await expect(
      executeAgentRun({
        envelope: createEnvelope(),
        runId: 'run-1',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        execute: async (_execution, scope) => {
          await scope.admitBalance({ user: 'user-1', agent: {}, prompt: '' });
          return 'done';
        },
      }),
    ).resolves.toBe('done');
  });

  it('aborts the enrolled run when the transport closes', async () => {
    let closeListener: (() => void) | undefined;
    const connection: AgentExecutionConnection = {
      isClosed: () => false,
      onClose: (listener) => {
        closeListener = listener;
        return () => {
          closeListener = undefined;
        };
      },
    };

    await executeAgentRun({
      envelope: createEnvelope(),
      runId: 'run-1',
      conversationId: 'conversation-1',
      connection,
      isPrincipalActive: async () => true,
      execute: async (execution) => {
        closeListener?.();
        expect(execution.signal.aborted).toBe(true);
      },
    });
  });

  it('aborts a run that is refused the access of its person, also when the refusal is swallowed', async () => {
    let aborted: boolean | undefined;
    await inPublicRun(() =>
      executeAgentRun({
        envelope: createEnvelope(),
        runId: 'run-1',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        execute: async ({ signal }) => {
          await requireOwnAccess().catch(() => undefined);
          aborted = signal.aborted;
        },
      }),
    );
    expect(aborted).toBe(true);
  });

  it('ends a run whose access cannot be checked, also when a tool goes on without it', async () => {
    const unreadable = async (): Promise<boolean> => {
      throw new Error('not authorized on the database');
    };
    const run = () =>
      executeAgentRun({
        envelope: createEnvelope(),
        runId: 'run-1',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        execute: async ({ signal }) => {
          await createToolPreparation(signal)
            .prepare(['tool'], requireOwnAccess)
            .catch(() => undefined);
        },
      });

    await expect(inPublicRun(run, [], unreadable)).rejects.toThrow(OwnAccessUncheckedError);
    expect(manager.completeJob).toHaveBeenCalledWith('run-1', 'Remote agent execution failed', 10);
  });

  it('settles failed execution with terminal error evidence', async () => {
    const failure = new Error('provider failed');

    await expect(
      executeAgentRun({
        envelope: createEnvelope(),
        runId: 'run-1',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        execute: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);

    expect(manager.completeJob).toHaveBeenCalledWith('run-1', 'Remote agent execution failed', 10);
  });

  it('renders an execution error before terminal settlement', async () => {
    const events: string[] = [];
    manager.completeJob.mockImplementation(async () => {
      events.push('settled');
      return true;
    });

    await expect(
      executeAgentRun({
        envelope: createEnvelope(),
        runId: 'run-1',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        execute: async () => {
          throw new Error('provider failed');
        },
        handleExecutionError: () => {
          events.push('rendered');
          return 'handled';
        },
      }),
    ).resolves.toBe('handled');

    expect(events).toEqual(['rendered', 'settled']);
  });

  it('passes the canonical aborted signal to execution error handling', async () => {
    let closeListener: (() => void) | undefined;
    const handleExecutionError = jest.fn<string, [unknown, AbortSignal?]>(() => 'handled');
    const abortError = Object.assign(new Error('request aborted'), { name: 'AbortError' });

    await expect(
      executeAgentRun({
        envelope: createEnvelope(),
        runId: 'run-1',
        conversationId: 'conversation-1',
        connection: {
          isClosed: () => false,
          onClose: (listener) => {
            closeListener = listener;
            return () => undefined;
          },
        },
        isPrincipalActive: async () => true,
        execute: async () => {
          closeListener?.();
          throw abortError;
        },
        handleExecutionError,
      }),
    ).resolves.toBe('handled');

    expect(handleExecutionError).toHaveBeenCalledWith(abortError, expect.any(AbortSignal));
    const executionSignal = handleExecutionError.mock.calls[0]?.[1];
    expect(executionSignal).toBeDefined();
    expect(executionSignal?.aborted).toBe(true);
  });

  it('settles even when trailing-write registration fails', async () => {
    const failure = new Error('trailing write registration failed');

    await expect(
      executeAgentRun({
        envelope: createEnvelope(),
        runId: 'run-1',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        execute: async () => 'done',
        beforeSettle: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);

    expect(manager.completeJob).toHaveBeenCalledWith('run-1', 'Remote agent execution failed', 10);
  });

  it('journals enrollment before provider work and publishes only after drain', async () => {
    const order: string[] = [];
    manager.beginProviderExecution.mockImplementation(async () => {
      order.push('provider');
      return true;
    });
    manager.markProviderExecutionDrained.mockImplementation(async () => {
      order.push('drain');
      return true;
    });
    await executeAgentRun({
      envelope: createEnvelope(),
      runId: 'run-1',
      conversationId: 'conversation-1',
      isPrincipalActive: async () => true,
      onEnrolled: async (execution) => {
        expect(execution.createdAt).toBe(10);
        order.push('journal');
      },
      execute: async () => {
        order.push('execute');
      },
      afterSettle: async () => {
        order.push('publish');
      },
    });
    expect(order).toEqual(['journal', 'provider', 'execute', 'drain', 'publish']);
  });

  describe('release', () => {
    const failure = new Error('failed');
    const fail = async () => {
      throw failure;
    };

    it.each([
      ['finishes', {}],
      ['fails', { execute: fail }],
      ['cannot be published', { onEnrolled: fail }],
      ['cannot be settled', { afterSettle: fail }],
    ])('runs once, after settlement, when the run %s', async (_outcome, overrides) => {
      const release = jest.fn(async () => undefined);
      const run = executeAgentRun({
        envelope: createEnvelope(),
        runId: 'run-1',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        execute: async () => undefined,
        release,
        ...overrides,
      });

      await run.catch((error) => expect(error).toBe(failure));

      expect(release).toHaveBeenCalledTimes(1);
      expect(release.mock.invocationCallOrder[0]).toBeGreaterThan(
        manager.completeJob.mock.invocationCallOrder[0],
      );
    });

    it('runs once for a run that another server started first', async () => {
      manager.beginProviderExecution.mockResolvedValue(false);
      const release = jest.fn(async () => undefined);

      await expect(
        executeAgentRun({
          envelope: createEnvelope(),
          runId: 'run-1',
          conversationId: 'conversation-1',
          isPrincipalActive: async () => true,
          execute: async () => undefined,
          release,
        }),
      ).rejects.toMatchObject({ code: 'RUN_REPLACED' });

      expect(release).toHaveBeenCalledTimes(1);
    });
  });

  it('does not start provider work if durable enrollment publication fails', async () => {
    const failure = new Error('enrollment journal unavailable');
    const execute = jest.fn();
    await expect(
      executeAgentRun({
        envelope: createEnvelope(),
        runId: 'run-1',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        onEnrolled: async () => {
          throw failure;
        },
        execute,
      }),
    ).rejects.toBe(failure);
    expect(manager.beginProviderExecution).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('does not publish terminal success when provider drain fails', async () => {
    manager.markProviderExecutionDrained.mockResolvedValue(false);
    const publish = jest.fn();
    const onError = jest.fn();
    await expect(
      executeAgentRun({
        envelope: createEnvelope(),
        runId: 'run-1',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        execute: async () => 'output',
        afterSettle: publish,
        onSettlementError: onError,
      }),
    ).rejects.toThrow('drain');
    expect(publish).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalled();
  });

  it('does not run terminal hooks for a provider-start CAS loser', async () => {
    manager.beginProviderExecution.mockResolvedValue(false);
    const execute = jest.fn();
    const beforeSettle = jest.fn();
    const afterSettle = jest.fn();
    await expect(
      executeAgentRun({
        envelope: createEnvelope(),
        runId: 'run-1',
        conversationId: 'conversation-1',
        isPrincipalActive: async () => true,
        execute,
        beforeSettle,
        afterSettle,
      }),
    ).rejects.toMatchObject({ code: 'RUN_REPLACED' });
    expect(execute).not.toHaveBeenCalled();
    expect(beforeSettle).not.toHaveBeenCalled();
    expect(afterSettle).not.toHaveBeenCalled();
    expect(manager.completeJob).not.toHaveBeenCalled();
    expect(manager.markProviderExecutionDrained).not.toHaveBeenCalled();
  });
});
