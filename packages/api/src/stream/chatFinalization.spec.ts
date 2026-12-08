import { createChatFinalization } from './chatFinalization';
import { REDIS_STREAM_INTERRUPTED } from './redisOutage';

function fixture(
  redisFinalizationRecoveryTimeoutMs?: number,
  isRedis = true,
  {
    claimProviderOwner,
    redisGenerationLease,
    legacyHandoff,
  }: {
    claimProviderOwner?: boolean;
    redisGenerationLease?: false;
    legacyHandoff?: boolean;
  } = {},
) {
  const jobs = {
    isRedis,
    supportsProviderStartOwnership: true,
    beginProviderExecution: jest.fn().mockResolvedValue(true),
    beginFencedChatProvider: jest.fn().mockResolvedValue(true),
    claimTerminalJob: jest.fn().mockResolvedValue({ status: 'aborted' }),
    completeJob: jest.fn().mockImplementation(async (_id, _message, _epoch, options) => {
      await options.beforeErrorPublication();
      await options.beforeTerminalCleanup();
      return true;
    }),
    markProviderExecutionDrained: jest.fn().mockResolvedValue(true),
  };
  const abort = new AbortController();
  const save = jest.fn().mockResolvedValue(undefined);
  const settle = jest.fn().mockResolvedValue(undefined);
  const read = jest.fn(() => ({ content: [], turn: { conversationId: 'chat' } }));
  const req = {};
  const finalization = createChatFinalization({
    jobs,
    config: { redisFinalizationRecoveryTimeoutMs, redisGenerationLease },
    streamId: 'chat',
    createdAt: 1,
    provider: 'provider',
    claimProviderOwner,
    legacyHandoff,
    signal: abort.signal,
    failure: { req, read, save, settle },
  });
  return { abort, jobs, finalization, read, req, save, settle };
}

it.each([
  [undefined, 30_000],
  [1250, 1250],
  [0, 0],
])('uses the injected timeout %s (effective %s)', async (timeout, expected) => {
  const { finalization, jobs } = fixture(timeout);
  await finalization.begin();
  expect(jobs.beginFencedChatProvider).toHaveBeenCalledWith(
    'chat',
    1,
    'provider',
    expected,
    undefined,
  );
});

it('uses the legacy provider start when leases are explicitly disabled', async () => {
  const { finalization, jobs } = fixture(1250, true, { redisGenerationLease: false });
  await finalization.begin();
  expect(jobs.beginFencedChatProvider).not.toHaveBeenCalled();
  expect(jobs.beginProviderExecution).toHaveBeenCalledWith('chat', 1, 'provider', undefined, 1250);
});

it('keeps the non-Redis stop and claim contract', async () => {
  const { finalization, abort, jobs } = fixture(undefined, false);
  await finalization.begin();
  expect(jobs.beginProviderExecution).toHaveBeenCalledWith('chat', 1, 'provider');
  abort.abort();
  expect(finalization.stopped(new Error('cancelled'))).toBe(true);
  await finalization.claim({});
  expect(jobs.claimTerminalJob).toHaveBeenCalledWith('chat', 'aborted', undefined, 1, {
    persistencePending: true,
  });
});

it('marks received content unfinished only after the exact claim wins', async () => {
  const { finalization, abort, jobs } = fixture();
  abort.abort(REDIS_STREAM_INTERRUPTED);
  const response = { content: [{ type: 'text', text: 'Received prefix' }], unfinished: false };
  jobs.claimTerminalJob.mockResolvedValueOnce(null);
  await expect(finalization.claim(response)).resolves.toBeNull();
  expect(response.unfinished).toBe(false);
  await finalization.claim(response);
  expect(response.unfinished).toBe(true);
  expect(jobs.claimTerminalJob).toHaveBeenLastCalledWith('chat', 'aborted', undefined, 1, {
    persistencePending: true,
    expectedProviderExecutionId: 'provider',
  });
});

it('routes an empty interrupted reply to fenced error persistence', async () => {
  const { finalization, abort, jobs, req, save, settle } = fixture();
  abort.abort(REDIS_STREAM_INTERRUPTED);
  await expect(finalization.claim({ content: [], text: ' ' })).rejects.toBe(
    REDIS_STREAM_INTERRUPTED,
  );
  expect(jobs.claimTerminalJob).not.toHaveBeenCalled();
  expect(finalization.stopped(REDIS_STREAM_INTERRUPTED)).toBe(false);
  const release = jest.fn();
  await finalization.fail(REDIS_STREAM_INTERRUPTED, 'Generation interrupted');
  expect(jobs.completeJob).toHaveBeenCalledWith(
    'chat',
    'Generation interrupted',
    1,
    expect.objectContaining({ expectedProviderExecutionId: 'provider' }),
  );
  expect(save).toHaveBeenCalledWith(req, {
    conversationId: 'chat',
    errorText: 'Generation interrupted',
    receivedContent: [],
  });
  expect(settle).toHaveBeenCalledTimes(1);
  jobs.markProviderExecutionDrained.mockRejectedValueOnce(new Error('drain unavailable'));
  await expect(finalization.drain(release)).rejects.toThrow('drain unavailable');
  expect(save.mock.invocationCallOrder[0]).toBeLessThan(
    jobs.markProviderExecutionDrained.mock.invocationCallOrder[0],
  );
  expect(release).toHaveBeenCalledTimes(1);
});

it('leaves a failed pause to its exact action and does not attempt fallback persistence', async () => {
  const { finalization, jobs, read, save } = fixture();
  await expect(
    finalization.failBackground(new Error('fixture'), () => 'Generation failed', {
      pausePersistenceFailed: true,
      isCompaction: true,
    }),
  ).resolves.toBe(false);
  expect(read).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  expect(jobs.completeJob).not.toHaveBeenCalled();
});

it('keeps ordinary fallback completion epoch-scoped without starting another write', async () => {
  const { finalization, jobs, read, save } = fixture();
  jobs.completeJob.mockResolvedValueOnce(false);
  await expect(
    finalization.failBackground(new Error('fixture'), () => 'Generation failed', {
      pausePersistenceFailed: false,
      isCompaction: false,
    }),
  ).resolves.toBe(false);
  expect(read).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  expect(jobs.completeJob).toHaveBeenCalledWith('chat', 'Generation failed', 1);
});

it('passes the owner receipt through default-on Redis fencing', async () => {
  const { finalization, jobs } = fixture(undefined, true, { claimProviderOwner: true });
  const owner = await finalization.begin();
  expect(owner).toEqual(expect.any(String));
  expect(jobs.beginFencedChatProvider).toHaveBeenCalledWith(
    'chat',
    1,
    'provider',
    30_000,
    undefined,
    owner,
  );
  expect(jobs.beginProviderExecution).not.toHaveBeenCalled();
});

it.each([
  [false, {}, []],
  [true, { redisGenerationLease: false as const }, [30_000]],
  [true, { legacyHandoff: true }, [30_000]],
])(
  'stamps a provider receipt on the unfenced path (Redis: %s, %j)',
  async (redis, options, rest) => {
    const { finalization, jobs } = fixture(undefined, redis, {
      ...options,
      claimProviderOwner: true,
    });
    const owner = await finalization.begin();
    expect(owner).toEqual(expect.any(String));
    expect(jobs.beginProviderExecution).toHaveBeenCalledWith('chat', 1, 'provider', owner, ...rest);
    expect(jobs.beginFencedChatProvider).not.toHaveBeenCalled();
  },
);
