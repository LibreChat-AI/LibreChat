import { persistViolationBan, checkStoredAccountBan, createRefreshUserLookup } from './ban';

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

describe('createRefreshUserLookup', () => {
  const user = { _id: 'owner', email: 'owner@example.com' };
  const store = (record: unknown) => ({ get: jest.fn().mockResolvedValue(record) });
  const lookup = (record: unknown, enabled = true) => {
    const bans = store(record);
    const getUserById = jest.fn().mockResolvedValue(user);
    const read = createRefreshUserLookup({
      getUserById,
      isBanned: (id) => checkStoredAccountBan(id, () => bans, enabled),
    });
    return { read, bans, getUserById };
  };

  it('reads a banned account as missing', async () => {
    const { read } = lookup({ expiresAt: Date.now() + 60_000 });
    await expect(read('owner', 'email')).resolves.toBeNull();
  });

  it('returns an account without a ban', async () => {
    const { read, getUserById } = lookup(undefined);
    await expect(read('owner', 'email')).resolves.toBe(user);
    expect(getUserById).toHaveBeenCalledWith('owner', 'email');
  });

  it('returns an account whose ban has expired', async () => {
    const { read } = lookup({ expiresAt: Date.now() - 1 });
    await expect(read('owner', 'email')).resolves.toBe(user);
  });

  it('reads no ban when bans are turned off', async () => {
    const { read, bans } = lookup({ expiresAt: Date.now() + 60_000 }, false);
    await expect(read('owner', 'email')).resolves.toBe(user);
    expect(bans.get).not.toHaveBeenCalled();
  });

  it('reads the user and the ban at the same time', async () => {
    const order: string[] = [];
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const read = createRefreshUserLookup({
      getUserById: async () => {
        order.push('user');
        await held;
        return user;
      },
      isBanned: async () => {
        order.push('ban');
        return false;
      },
    });

    const pending = read('owner', 'email');
    expect(order).toEqual(['user', 'ban']);
    release();
    await expect(pending).resolves.toBe(user);
  });
});
