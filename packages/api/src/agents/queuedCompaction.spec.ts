import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { queueCompaction } from './queuedCompaction';

const conversationId = 'compaction-conversation';
const user = { id: 'owner', tenantId: 'tenant' };

async function createHarness() {
  const store = new InMemoryJobStore();
  const { createdAt } = await store.createJob(
    conversationId,
    user.id,
    conversationId,
    user.tenantId,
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

describe('queueCompaction', () => {
  it('rejects an owner, tenant, epoch, or ACL mismatch without arming the job', async () => {
    const { params, store, createdAt, checkAgentAccess } = await createHarness();
    await store.updateQueuedCompaction(conversationId, createdAt, 'enable');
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
    expect(await store.updateQueuedCompaction(conversationId, createdAt, 'claim')).toBe(false);
  });

  it('requires an opted-in owner and consumes duplicate queue requests only once', async () => {
    const { params, store, createdAt } = await createHarness();
    expect(await queueCompaction(params)).toEqual({
      status: 409,
      code: 'COMPACTION_NOT_AVAILABLE',
    });
    await store.updateQueuedCompaction(conversationId, createdAt, 'enable');
    expect(await Promise.all([queueCompaction(params), queueCompaction(params)])).toEqual([
      { status: 202 },
      { status: 202 },
    ]);
    expect(await store.updateQueuedCompaction(conversationId, createdAt, 'claim')).toBe(true);
    expect(await queueCompaction(params)).toEqual({ status: 202 });
    expect(await store.updateQueuedCompaction(conversationId, createdAt, 'close')).toBe(false);
  });

  it('atomically refuses new requests after the terminal boundary closes admission', async () => {
    const { params, store, createdAt } = await createHarness();
    await store.updateQueuedCompaction(conversationId, createdAt, 'enable');
    expect(await store.updateQueuedCompaction(conversationId, createdAt, 'close')).toBe(false);
    expect(await queueCompaction(params)).toEqual({
      status: 409,
      code: 'COMPACTION_NOT_AVAILABLE',
    });
  });

  it('does not affect a replacement that starts while the agent ACL is checked', async () => {
    const { params, store, createdAt, checkAgentAccess } = await createHarness();
    await store.updateQueuedCompaction(conversationId, createdAt, 'enable');
    checkAgentAccess.mockImplementationOnce(async () => {
      const replacement = await store.createJob(
        conversationId,
        user.id,
        conversationId,
        user.tenantId,
      );
      await store.updateQueuedCompaction(conversationId, replacement.createdAt, 'enable');
      return true;
    });
    expect(await queueCompaction(params)).toEqual({
      status: 409,
      code: 'COMPACTION_NOT_AVAILABLE',
    });
    expect((await store.getJob(conversationId))?.queuedCompaction).toBe('open');
  });
});
