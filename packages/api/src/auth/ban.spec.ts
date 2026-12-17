import { persistViolationBan } from './ban';

describe('persistViolationBan generation shutdown', () => {
  const violation = () => ({ user_id: 'owner', type: 'rate', violation_count: 20 });
  const run = { createdAt: 42, metadata: { userId: 'owner', tenantId: 'tenant' } };
  const setup = () => ({
    store: { get: jest.fn(), set: jest.fn().mockResolvedValue(undefined) },
    generations: {
      getAccountCleanupJobIdsForUser: jest.fn().mockResolvedValue(['run']),
      getCleanupJob: jest.fn().mockResolvedValue(run),
      abortJob: jest.fn().mockResolvedValue({ success: true }),
    },
  });

  it('stops the account’s generation after storing its ban, without waiting for a drain', async () => {
    const { store, generations } = setup();
    let started: () => void = () => undefined;
    const stopStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    generations.abortJob.mockImplementation(() => {
      started();
      return new Promise(() => undefined);
    });

    await persistViolationBan(violation(), store, 5000, undefined, {
      tenantId: 'tenant',
      generations,
    });
    await stopStarted;

    expect(store.set.mock.invocationCallOrder[0]).toBeLessThan(
      generations.abortJob.mock.invocationCallOrder[0],
    );
    expect(generations.getAccountCleanupJobIdsForUser).toHaveBeenCalledWith('owner', 'tenant');
    expect(generations.abortJob).toHaveBeenCalledWith('run', {
      expectedCreatedAt: 42,
      awaitProviderDrain: true,
    });
  });

  it('leaves runs alone when the account ban could not be stored', async () => {
    const { store, generations } = setup();
    store.set.mockRejectedValueOnce(new Error('storage unavailable'));
    await persistViolationBan(violation(), store, 5000, undefined, { generations });
    expect(generations.getAccountCleanupJobIdsForUser).not.toHaveBeenCalled();
  });
});
