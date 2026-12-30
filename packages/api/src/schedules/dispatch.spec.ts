import { tenantStorage } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import { authenticateFixedDispatch, createScheduleDispatch, fixedDispatchDigest } from './dispatch';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { generateFixedScheduleToken } from '../crypto/jwt';
import { retainedOutcome } from './types';

const scope = { userId: 'owner', tenantId: 'tenant' };
const owner = {
  streamId: 'private-stream',
  jobCreatedAt: 123,
  providerExecutionId: 'provider',
};
const scheduledFor = new Date('2026-12-01T00:00:00Z');

function setup(signed = true) {
  const body = {
    fixedDispatchVersion: 1,
    endpoint: 'agents',
    conversationId: 'conversation',
    isContinued: false,
    isRegenerate: false,
    agent_id: 'agent',
    parentMessageId: 'b7feda9e-6a88-484c-9a0e-36ff52aafcdb',
    clientRequestId: `trigger_${'a'.repeat(64)}`,
    agentTrigger: {
      version: 1,
      event: {
        type: 'schedule.occurrence',
        occurredAt: scheduledFor.getTime(),
        source: { type: 'schedule', id: 'schedule' },
      },
    },
  };
  const secret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-only-dispatch-secret';
  const req = {
    user: { id: scope.userId, tenantId: scope.tenantId },
    headers: {
      'x-lc-agent-trigger': '1',
      authorization: `Bearer ${generateFixedScheduleToken(scope, fixedDispatchDigest(JSON.stringify(body)))}`,
    },
    body,
  } as unknown as Request;
  try {
    if (signed)
      tenantStorage.run(scope, () => authenticateFixedDispatch(req, {} as Response, jest.fn()));
  } finally {
    if (secret == null) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = secret;
  }
  const record = jest.fn(async () => true);
  const mark = jest.fn(async () => true);
  const getFixedScheduleJob = jest.fn();
  const claim = { assert: jest.fn(), attach: jest.fn(), release: jest.fn(async () => {}) };
  const claimConversation = jest.fn(async () => claim);
  const updateMetadata = jest.fn();
  const dispatch = createScheduleDispatch(
    req,
    {
      admitFixedScheduleRun: jest.fn(),
      declineFixedScheduleRun: jest.fn(),
      claimFixedScheduleJob: jest.fn(),
      bindFixedScheduleJob: jest.fn(),
      getFixedScheduleJob,
    },
    {
      createJob: jest.fn(),
      getJob: jest.fn(),
      getJobStore: jest.fn(),
      updateMetadata,
      markProviderExecutionDrained: mark,
      claimConversation,
    },
    jest.fn(),
    record,
  );
  return {
    dispatch,
    getFixedScheduleJob,
    mark,
    record,
    body,
    claim,
    claimConversation,
    updateMetadata,
  };
}

describe('a run whose process ends before it settles', () => {
  const receipt = {
    server: 'calendar',
    detail: 'unattended_auth_required',
    status: 'mcp_reauth_required',
  };
  const encoded = `mcp_reauth_required: ${JSON.stringify([receipt])}`;

  it.each([
    ['the error the run recorded', undefined, 'error', 'Provider failed'],
    ['the reason a run was interrupted', undefined, 'interrupted', 'Schedule deleted'],
    ['an authorization receipt over a plain message', encoded, 'error', encoded],
  ] as const)('leaves %s for the reconciler', async (_name, held, status, error) => {
    const store = new InMemoryJobStore();
    const job = await store.createJob(owner.streamId, scope.userId, 'conversation');
    try {
      if (held)
        await store.updateJob(owner.streamId, {
          scheduleOutcome: 'error',
          scheduleOutcomeError: held,
        });
      const { dispatch, updateMetadata } = setup();
      updateMetadata.mockImplementation((streamId, metadata) =>
        store.updateJob(streamId, metadata),
      );
      const message = status === 'interrupted' ? 'Schedule deleted' : 'Provider failed';
      await dispatch.stage({ status, error: message }, owner.streamId, job.createdAt, jest.fn());

      const retained = await store.getJob(owner.streamId);
      expect(retainedOutcome(retained, 'success')).toEqual({ status, error });
    } finally {
      await store.destroy();
    }
  });
});

it.each(['background', 'initialization'] as const)(
  'drains pending writes and the exact provider before settling %s',
  async (phase) => {
    const { dispatch, mark, record } = setup();
    const outcome = { status: 'error', error: 'Provider failed' } as const;
    const legacy = jest.fn(async () => false);
    await dispatch.stage(outcome, owner.streamId, owner.jobCreatedAt, legacy);
    expect(legacy).not.toHaveBeenCalled();
    const writes = Promise.withResolvers<void>();
    const provider = Promise.withResolvers<boolean>();
    const started = Promise.withResolvers<void>();
    mark.mockImplementationOnce(() => {
      started.resolve();
      return provider.promise;
    });
    const snapshots = { close: jest.fn() };
    const writer = { drain: jest.fn(() => writes.promise) };
    const finish =
      phase === 'initialization'
        ? dispatch.finishInitialization(owner, writer, snapshots, { warn: jest.fn() })
        : dispatch.finish(owner, writer, snapshots, async () => {
            await mark();
          });
    expect(writer.drain).toHaveBeenCalledWith(snapshots);
    expect(mark).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    writes.resolve();
    await started.promise;
    if (phase === 'initialization') {
      expect(mark).toHaveBeenCalledWith(
        owner.streamId,
        owner.jobCreatedAt,
        owner.providerExecutionId,
      );
    }
    expect(record).not.toHaveBeenCalled();
    provider.resolve(true);
    await finish;
    expect(record.mock.calls).toEqual([
      [
        {
          ...outcome,
          ...owner,
          scheduleId: 'schedule',
          scheduledFor,
          conversationId: 'conversation',
        },
      ],
    ]);
  },
);

it('short-circuits replay and only continues a signed dispatch without a bound job', async () => {
  const { dispatch, getFixedScheduleJob, body } = setup();
  const status = jest.fn();
  const json = jest.fn();
  const res = { status, json } as unknown as Response;
  const next = jest.fn(async () => 'continued');
  getFixedScheduleJob.mockResolvedValueOnce({
    anchorMessageId: body.parentMessageId,
    createdAt: owner.jobCreatedAt,
    initialProviderExecutionId: owner.providerExecutionId,
  });
  await dispatch.proceed(true, false, res, next);
  expect(json).toHaveBeenCalledWith({
    fixedDispatchVersion: 1,
    status: 'resumed',
    conversationId: body.conversationId,
    deliveryKey: body.clientRequestId,
    generationCreatedAt: owner.jobCreatedAt,
  });
  expect(next).not.toHaveBeenCalled();
  expect(status).not.toHaveBeenCalled();
  await expect(dispatch.proceed(true, false, res, next)).resolves.toBe('continued');
  expect(next).toHaveBeenCalledTimes(1);
});

it('rejects an unsigned fixed schedule fire but keeps ordinary and new-chat paths', async () => {
  const { dispatch, getFixedScheduleJob } = setup(false);
  const json = jest.fn();
  const status = jest.fn(() => ({ json }));
  const res = { status } as unknown as Response;
  const next = jest.fn(async () => 'continued');
  await dispatch.proceed(true, false, res, next);
  expect(status).toHaveBeenCalledWith(409);
  expect(json).toHaveBeenCalledWith({ code: 'FIXED_DISPATCH_UNAVAILABLE' });
  expect(next).not.toHaveBeenCalled();
  await expect(dispatch.proceed(false, false, res, next)).resolves.toBe('continued');
  await expect(dispatch.proceed(true, true, res, next)).resolves.toBe('continued');
  expect(next).toHaveBeenCalledTimes(2);
  expect(getFixedScheduleJob).not.toHaveBeenCalled();
});

it('does not settle an unbound scheduled initialization and stages a bound failure', async () => {
  const { dispatch, record } = setup();
  const trigger = jest.fn(async () => true);
  const outcome = dispatch.outcome({
    scheduled: true,
    isNew: false,
    read: () => ({ ...owner, scheduleId: 'schedule', scheduledFor }),
    trigger,
  });
  expect(outcome.shouldSettleInitialization(true)).toBe(false);
  expect(outcome.shouldSettleInitialization(false, owner.jobCreatedAt)).toBe(false);
  expect(outcome.shouldSettleInitialization(true, owner.jobCreatedAt)).toBe(true);
  await expect(outcome.settle({ status: 'error' })).resolves.toBe(true);
  expect(record).not.toHaveBeenCalled();
  expect(trigger).not.toHaveBeenCalled();
});

it.each([
  [true, 'no_access', true],
  [false, 'no_access', false],
  [true, 'provider exploded', false],
])(
  'names the chat of a failed run unless it was never made (%s, %s)',
  async (isNew, error, clear) => {
    const { dispatch, record } = setup(false);
    const outcome = dispatch.outcome({
      scheduled: true,
      isNew,
      read: () => ({ ...owner, scheduleId: 'schedule', scheduledFor }),
      trigger: jest.fn(),
    });
    await outcome.settle({ status: 'error', error });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ clearConversationId: clear }));
  },
);

it('records a public schedule terminal once without suppressing pause updates', async () => {
  const { dispatch, record } = setup(false);
  const outcome = dispatch.outcome({
    scheduled: true,
    isNew: true,
    read: () => ({
      ...owner,
      scheduleId: 'schedule',
      scheduledFor,
      checkpointNamespace: 'checkpoint',
    }),
    trigger: jest.fn(),
  });
  await outcome.settle({ status: 'requires_action' });
  expect(outcome.terminalRecorded()).toBe(false);
  await outcome.settle({ status: 'success' });
  await outcome.settle({ status: 'error' });
  expect(outcome.shouldSettleInitialization(true, owner.jobCreatedAt)).toBe(false);
  expect(record.mock.calls).toHaveLength(2);
  expect(record.mock.calls[0]).toEqual([
    expect.objectContaining({ status: 'requires_action', checkpointNamespace: 'checkpoint' }),
  ]);
  expect(record.mock.calls[1]).toEqual([expect.objectContaining({ status: 'success' })]);
});

it('does not settle a failure once a terminal outcome was recorded', async () => {
  const { dispatch, record } = setup(false);
  const outcome = dispatch.outcome({
    scheduled: true,
    isNew: false,
    read: () => ({ ...owner, scheduleId: 'schedule', scheduledFor }),
    trigger: jest.fn(),
  });
  await outcome.settle({ status: 'success' });
  const jobLost = jest.fn(async () => true);
  await outcome.settleFailure({
    finalized: false,
    pausePersistenceFailed: false,
    error: new Error('boom'),
    jobLost,
  });
  expect(record).toHaveBeenCalledTimes(1);
  expect(record.mock.calls[0]).toEqual([expect.objectContaining({ status: 'success' })]);
  expect(jobLost).not.toHaveBeenCalled();
});

it('asks whether the job was lost before settling an unclaimed run', async () => {
  const { dispatch, record } = setup(false);
  const outcome = dispatch.outcome({
    scheduled: true,
    isNew: false,
    read: () => ({ ...owner, scheduleId: 'schedule', scheduledFor }),
    trigger: jest.fn(),
  });
  const onStopped = jest.fn(async () => undefined);
  await outcome.settleUnclaimed(async () => false, onStopped);
  expect(onStopped).toHaveBeenCalledTimes(1);
  expect(record).not.toHaveBeenCalled();
});

it.each([true, false])(
  'holds the conversation claim until persistence settles (fixed: %s)',
  async (fixed) => {
    const { dispatch, claim, claimConversation } = setup(fixed);
    const writes = Promise.withResolvers<void>();
    const drain = jest.fn(async () => {});
    await expect(dispatch.claim(scope.userId, 'conversation')).resolves.toBe(true);
    expect(claimConversation).toHaveBeenCalledWith(scope.userId, 'conversation', fixed, undefined);
    const finished = dispatch.launch(
      async () => {},
      jest.fn(),
      () => ({ owner, writer: { drain: () => writes.promise }, snapshots: undefined, drain }),
      { warn: jest.fn() },
    );
    await dispatch.releaseForeground();
    expect(claim.release).not.toHaveBeenCalled();
    expect(drain).not.toHaveBeenCalled();
    writes.resolve();
    await finished;
    expect(drain).toHaveBeenCalledTimes(1);
    expect(claim.release).toHaveBeenCalledTimes(1);
  },
);

it('keeps foreground ownership if launching throws synchronously', async () => {
  const { dispatch, claim } = setup(false);
  await dispatch.claim(scope.userId, 'conversation');
  const cleanup = jest.fn();
  expect(() =>
    dispatch.launch(
      () => {
        throw new Error('startup');
      },
      jest.fn(),
      cleanup,
      { warn: jest.fn() },
    ),
  ).toThrow('startup');
  await dispatch.releaseForeground();
  expect(claim.release).toHaveBeenCalledTimes(1);
  expect(cleanup).not.toHaveBeenCalled();
});
