import { Run } from '@librechat/agents';
import { queueCompaction, resolveCompactionCapabilities } from './queuedCompaction';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';

const conversationId = 'compaction-conversation';
const providerExecutionId = 'owner-segment';
const user = { id: 'owner', tenantId: 'tenant' };

async function createHarness() {
  const store = new InMemoryJobStore();
  const { createdAt } = await store.createJob(
    conversationId,
    user.id,
    conversationId,
    user.tenantId,
    { providerExecutionId },
  );
  const checkAgentAccess = jest.fn(async () => true);
  const params = {
    user,
    target: { conversationId, generationCreatedAt: createdAt },
    enabled: true,
    store,
    checkAgentAccess,
  };
  return { ...params, createdAt, params };
}

describe('resolveCompactionCapabilities', () => {
  it('advertises both actions by default with the pinned SDK', () => {
    expect(resolveCompactionCapabilities(undefined)).toEqual({
      compactionEnabled: true,
      queuedCompactionEnabled: true,
    });
  });

  it('disables both actions when summarization is disabled', () => {
    expect(resolveCompactionCapabilities({ summarization: { enabled: false } })).toEqual({
      compactionEnabled: false,
      queuedCompactionEnabled: false,
    });
  });

  it('keeps standalone compaction available without SDK queue support', () => {
    const sdk: { supportsQueuedCompaction?: boolean } = Run;
    jest.replaceProperty(sdk, 'supportsQueuedCompaction', undefined);
    expect(resolveCompactionCapabilities(undefined)).toEqual({
      compactionEnabled: true,
      queuedCompactionEnabled: false,
    });
  });
});

describe('queueCompaction', () => {
  it('rejects an owner, tenant, epoch, or ACL mismatch without arming the job', async () => {
    const { params, store, createdAt, checkAgentAccess } = await createHarness();
    await store.updateQueuedCompaction(conversationId, createdAt, 'enable', providerExecutionId);
    expect(await queueCompaction({ ...params, user: { ...user, id: 'other' } })).toEqual({
      status: 403,
      code: 'UNAUTHORIZED',
    });
    expect(await queueCompaction({ ...params, user: { ...user, tenantId: 'other' } })).toEqual({
      status: 403,
      code: 'UNAUTHORIZED',
    });
    expect(
      await queueCompaction({
        ...params,
        target: { conversationId, generationCreatedAt: createdAt + 1 },
      }),
    ).toEqual({
      status: 409,
      code: 'RUN_REPLACED',
    });
    expect(checkAgentAccess).not.toHaveBeenCalled();
    checkAgentAccess.mockResolvedValueOnce(false);
    expect(await queueCompaction(params)).toEqual({ status: 403, code: 'FORBIDDEN' });
    expect(
      await store.updateQueuedCompaction(conversationId, createdAt, 'claim', providerExecutionId),
    ).toBe(false);
  });

  it('requires an opted-in owner and consumes duplicate queue requests only once', async () => {
    const { params, store, createdAt } = await createHarness();
    expect(await queueCompaction(params)).toEqual({
      status: 409,
      code: 'COMPACTION_NOT_AVAILABLE',
    });
    await store.updateQueuedCompaction(conversationId, createdAt, 'enable', providerExecutionId);
    expect(await Promise.all([queueCompaction(params), queueCompaction(params)])).toEqual([
      { status: 202 },
      { status: 202 },
    ]);
    expect(
      await store.updateQueuedCompaction(conversationId, createdAt, 'claim', providerExecutionId),
    ).toBe(true);
    expect(await queueCompaction(params)).toEqual({ status: 202 });
    expect(
      await store.updateQueuedCompaction(conversationId, createdAt, 'close', providerExecutionId),
    ).toBe(false);
  });

  it('atomically refuses new requests after the terminal boundary closes admission', async () => {
    const { params, store, createdAt } = await createHarness();
    await store.updateQueuedCompaction(conversationId, createdAt, 'enable', providerExecutionId);
    expect(
      await store.updateQueuedCompaction(conversationId, createdAt, 'close', providerExecutionId),
    ).toBe(false);
    expect(await queueCompaction(params)).toEqual({
      status: 409,
      code: 'COMPACTION_NOT_AVAILABLE',
    });
  });

  it('reopens a terminally closed queue only when another model entry happens', async () => {
    const { params, store, createdAt } = await createHarness();
    const update = (action: 'enable' | 'claim' | 'close') =>
      store.updateQueuedCompaction(conversationId, createdAt, action, providerExecutionId);
    await update('enable');
    expect(await update('close')).toBe(false);
    expect((await queueCompaction(params)).status).toBe(409);
    expect(await update('claim')).toBe(false);
    expect((await queueCompaction(params)).status).toBe(202);
    expect(await update('claim')).toBe(true);
  });

  it('fences an older resume owner and carries the request to a compatible segment', async () => {
    const { params, store, createdAt } = await createHarness();
    await store.updateQueuedCompaction(conversationId, createdAt, 'enable', providerExecutionId);
    expect(await queueCompaction(params)).toEqual({ status: 202 });
    const newExecutionId = 'resume-segment';
    await store.updateJob(conversationId, { providerExecutionId: newExecutionId }, createdAt);
    expect(await queueCompaction(params)).toEqual({
      status: 409,
      code: 'COMPACTION_NOT_AVAILABLE',
    });
    expect(
      await store.updateQueuedCompaction(conversationId, createdAt, 'claim', providerExecutionId),
    ).toBe(false);
    expect(
      await store.updateQueuedCompaction(conversationId, createdAt, 'enable', newExecutionId),
    ).toBe(true);
    expect(
      await store.updateQueuedCompaction(conversationId, createdAt, 'claim', newExecutionId),
    ).toBe(true);
  });

  it('does not affect a replacement that starts while the agent ACL is checked', async () => {
    const { params, store, createdAt, checkAgentAccess } = await createHarness();
    await store.updateQueuedCompaction(conversationId, createdAt, 'enable', providerExecutionId);
    checkAgentAccess.mockImplementationOnce(async () => {
      const replacement = await store.createJob(
        conversationId,
        user.id,
        conversationId,
        user.tenantId,
        { providerExecutionId },
      );
      await store.updateQueuedCompaction(
        conversationId,
        replacement.createdAt,
        'enable',
        providerExecutionId,
      );
      return true;
    });
    expect(await queueCompaction(params)).toEqual({
      status: 409,
      code: 'COMPACTION_NOT_AVAILABLE',
    });
    expect((await store.getJob(conversationId))?.queuedCompaction).toBe('open');
  });
});
