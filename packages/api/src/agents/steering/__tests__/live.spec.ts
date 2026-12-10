import { createHash } from 'node:crypto';
import type { SerializableJobData } from '~/stream/interfaces/IJobStore';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { createLiveSteerApproval } from '../live';

const actor = { id: 'owner', tenantId: 'tenant' };
const template = {
  conversationId: 'conversation',
  agentId: 'agent_saved',
  executionId: 'segment',
  executionOwnerId: 'worker',
  provider: 'openAI',
  model: 'resolved-model',
  digest: createHash('sha256').update('instruction').digest('hex'),
  maxSpendMicrousd: 500_000,
};
const access = { agentId: template.agentId, tenantId: actor.tenantId, allowed: true };

type Approval = Parameters<typeof createLiveSteerApproval>;

afterEach(() => jest.restoreAllMocks());

async function setup() {
  const store = new InMemoryJobStore();
  const job = await store.createJob(
    template.conversationId,
    actor.id,
    template.conversationId,
    actor.tenantId,
    {
      agent_id: template.agentId,
      endpoint: 'agents',
      model: 'display-model',
      generationProtocolVersion: 2,
      providerExecutionId: template.executionId,
    },
  );
  const scope = { ...template, createdAt: job.createdAt };
  await store.beginProviderExecution(
    job.streamId,
    job.createdAt,
    scope.executionId,
    scope.executionOwnerId,
  );
  await store.updateJob(job.streamId, { providerAbortReady: true });
  const controller = new AbortController();
  const execution = {
    ...scope,
    userId: actor.id,
    tenantId: actor.tenantId,
    signal: controller.signal,
  };
  const getJob = jest.fn(store.getJob.bind(store));
  const readAccess = jest.fn<
    ReturnType<Approval[3]['readAccess']>,
    Parameters<Approval[3]['readAccess']>
  >(async () => access);
  const readExecution = jest.fn(() => execution);
  const create = (owner = actor, binding = scope, expiresAt = Date.now() + 60_000) =>
    createLiveSteerApproval(owner, binding, expiresAt, {
      store: { getJob },
      readAccess,
      readExecution,
    });
  const issue = async () => {
    const approval = await create();
    if (!approval.ok) throw new Error(approval.code);
    return approval.consume;
  };
  return {
    scope,
    create,
    issue,
    readAccess,
    readExecution,
    getJob,
    job,
    store,
    execution,
    controller,
  };
}

it('rechecks the same authenticated owner, tenant and saved-agent ACL at consumption', async () => {
  const { scope, issue, readAccess, getJob, readExecution } = await setup();
  const consume = await issue();
  await expect(consume(actor, scope)).resolves.toEqual({ ok: true });
  expect(readAccess.mock.calls).toEqual([
    [actor, scope.agentId],
    [actor, scope.agentId],
  ]);
  expect(getJob.mock.calls).toEqual([[scope.conversationId], [scope.conversationId]]);
  expect(readExecution.mock.calls).toEqual([[scope.conversationId], [scope.conversationId]]);
  await expect(consume(actor, scope)).resolves.toMatchObject({ code: 'APPROVAL_USED' });
  expect(readAccess).toHaveBeenCalledTimes(2);
});

it.each([{ id: 'other' }, { tenantId: 'other' }, { id: '' }, { tenantId: '' }])(
  'rejects another or missing principal without burning approval: %j',
  async (patch) => {
    const { scope, issue, readAccess } = await setup();
    const consume = await issue();
    await expect(consume({ ...actor, ...patch }, scope)).resolves.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(readAccess).toHaveBeenCalledTimes(1);
    await expect(consume(actor, scope)).resolves.toEqual({ ok: true });
  },
);

it.each(['__SYSTEM__', '_'])('rejects the reserved tenant %s before reads', async (tenantId) => {
  const { create, readAccess, getJob } = await setup();
  await expect(create({ ...actor, tenantId })).resolves.toMatchObject({ code: 'INVALID_TARGET' });
  expect(readAccess).not.toHaveBeenCalled();
  expect(getJob).not.toHaveBeenCalled();
});

it.each([
  { conversationId: 'other' },
  { agentId: 'agent_other' },
  { createdAt: 2 },
  { executionId: 'new-segment' },
  { executionOwnerId: 'other-worker' },
  { provider: 'other' },
  { model: 'other' },
  { digest: 'a'.repeat(64) },
  { maxSpendMicrousd: 500_001 },
])('rejects a changed approval binding: %j', async (patch) => {
  const { scope, issue, readAccess } = await setup();
  const consume = await issue();
  await expect(consume(actor, { ...scope, ...patch })).resolves.toMatchObject({
    code: 'APPROVAL_MISMATCH',
  });
  expect(readAccess).toHaveBeenCalledTimes(1);
});

it.each([{ agentId: 'openAI__model' }, { digest: 'bad' }, { maxSpendMicrousd: 0 }])(
  'rejects invalid issuance before reads: %j',
  async (patch) => {
    const { scope, create, readAccess, getJob } = await setup();
    await expect(create(actor, { ...scope, ...patch })).resolves.toMatchObject({
      code: 'INVALID_TARGET',
    });
    expect(readAccess).not.toHaveBeenCalled();
    expect(getJob).not.toHaveBeenCalled();
  },
);

it.each([
  null,
  { ...access, allowed: false },
  { ...access, agentId: 'agent_other' },
  { ...access, tenantId: 'other' },
])('rejects missing, revoked, or mis-scoped access on issue and consume: %j', async (denied) => {
  const { scope, create, issue, readAccess } = await setup();
  readAccess.mockResolvedValueOnce(denied);
  await expect(create()).resolves.toMatchObject({ code: 'UNAUTHORIZED' });
  const consume = await issue();
  readAccess.mockResolvedValueOnce(denied);
  await expect(consume(actor, scope)).resolves.toMatchObject({ code: 'UNAUTHORIZED' });
});

it.each<[Partial<SerializableJobData>, string]>([
  [{ userId: 'other' }, 'UNAUTHORIZED'],
  [{ tenantId: 'other' }, 'UNAUTHORIZED'],
  [{ createdAt: 2 }, 'RUN_REPLACED'],
  [{ status: 'requires_action' }, 'RUN_PAUSED'],
  [{ pendingActionId: 'pending' }, 'RUN_PAUSED'],
  [{ status: 'aborted' }, 'NO_ACTIVE_RUN'],
  [{ status: 'complete' }, 'NO_ACTIVE_RUN'],
  [{ providerDrained: true }, 'NO_ACTIVE_RUN'],
  [{ providerAbortReady: false }, 'NO_ACTIVE_RUN'],
  [{ providerExecutionStartedId: undefined }, 'NO_ACTIVE_RUN'],
  [{ providerExecutionOwnerId: undefined }, 'NO_ACTIVE_RUN'],
  [{ providerExecutionOwnerId: 'other' }, 'RUN_REPLACED'],
  [{ providerExecutionId: 'resumed', providerExecutionStartedId: 'resumed' }, 'RUN_REPLACED'],
  [{ generationProtocolVersion: 1 }, 'NO_ACTIVE_RUN'],
  [{ agent_id: 'agent_other' }, 'NO_ACTIVE_RUN'],
  [{ compact: true }, 'NO_ACTIVE_RUN'],
  [{ isTemporary: true }, 'NO_ACTIVE_RUN'],
  [{ retentionExpiresAt: '2020-01-01T00:00:00.000Z' }, 'NO_ACTIVE_RUN'],
  [{ retentionExpiresAt: 'invalid' }, 'NO_ACTIVE_RUN'],
  [{ scheduleId: 'schedule' }, 'NO_ACTIVE_RUN'],
  [{ isNewConversation: true }, 'NO_ACTIVE_RUN'],
  [{ subagentTaskId: 'child' }, 'NO_ACTIVE_RUN'],
  [{ steersClosed: true }, 'NO_ACTIVE_RUN'],
])('rejects a changed durable job: %j', async (patch, code) => {
  const { scope, issue, getJob, job } = await setup();
  const consume = await issue();
  getJob.mockResolvedValueOnce({ ...job, ...patch });
  await expect(consume(actor, scope)).resolves.toMatchObject({ code });
});

it.each([
  { provider: 'other-provider' },
  { model: 'other-model' },
  { executionId: 'other-segment' },
  { executionOwnerId: 'other-worker' },
  { userId: 'other-owner' },
  { tenantId: 'other-tenant' },
])('rejects a stale local execution despite matching job metadata: %j', async (patch) => {
  const { scope, issue, execution } = await setup();
  const consume = await issue();
  Object.assign(execution, patch);
  await expect(consume(actor, scope)).resolves.toMatchObject({ code: 'RUN_REPLACED' });
});

it('uses the latest durable snapshot after an ACL read and rejects local cancellation', async () => {
  const { scope, issue, readAccess, getJob, job, controller } = await setup();
  const consume = await issue();
  readAccess.mockImplementationOnce(async () => {
    getJob.mockResolvedValueOnce({ ...job, status: 'requires_action' });
    return access;
  });
  await expect(consume(actor, scope)).resolves.toMatchObject({ code: 'RUN_PAUSED' });
  controller.abort();
  await expect(consume(actor, scope)).resolves.toMatchObject({ code: 'RUN_REPLACED' });
});

it('rejects expiry at issuance, before consumption, and during the final job read', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(10);
  const { scope, create, getJob, job, readAccess } = await setup();
  await expect(create(actor, scope, 10)).resolves.toMatchObject({ code: 'APPROVAL_EXPIRED' });
  expect(readAccess).not.toHaveBeenCalled();
  const approval = await create(actor, scope, 20);
  if (!approval.ok) throw new Error(approval.code);
  getJob.mockImplementationOnce(async () => {
    now.mockReturnValue(20);
    return job;
  });
  await expect(approval.consume(actor, scope)).resolves.toMatchObject({ code: 'APPROVAL_EXPIRED' });
  await expect(approval.consume(actor, scope)).resolves.toMatchObject({ code: 'APPROVAL_EXPIRED' });
  expect(getJob).toHaveBeenCalledTimes(2);
});

it('allows exactly one of two consumes after both revalidate', async () => {
  const { scope, issue, getJob, job } = await setup();
  const consume = await issue();
  let release = () => {};
  const pending = new Promise<SerializableJobData>((resolve) => {
    release = () => resolve(job);
  });
  getJob.mockReturnValueOnce(pending).mockReturnValueOnce(pending);
  const first = consume(actor, scope);
  const second = consume(actor, scope);
  await Promise.resolve();
  expect(getJob).toHaveBeenCalledTimes(3);
  release();
  await expect(Promise.all([first, second])).resolves.toEqual([
    { ok: true },
    { ok: false, code: 'APPROVAL_USED' },
  ]);
});

it('rejects approval when its real store generation is drained or removed', async () => {
  const { scope, issue, store } = await setup();
  const consume = await issue();
  await store.markProviderExecutionDrained(
    scope.conversationId,
    scope.createdAt,
    scope.executionId,
  );
  await expect(consume(actor, scope)).resolves.toMatchObject({ code: 'NO_ACTIVE_RUN' });
  await store.deleteJob(scope.conversationId, scope.createdAt);
  await expect(consume(actor, scope)).resolves.toMatchObject({ code: 'NO_ACTIVE_RUN' });
});

it('does not consume on unavailable ACL or generation state', async () => {
  const { scope, issue, readAccess, getJob } = await setup();
  const consume = await issue();
  const error = new Error('unavailable');
  readAccess.mockRejectedValueOnce(error);
  await expect(consume(actor, scope)).rejects.toBe(error);
  getJob.mockRejectedValueOnce(error);
  await expect(consume(actor, scope)).rejects.toBe(error);
  await expect(consume(actor, scope)).resolves.toEqual({ ok: true });
});
