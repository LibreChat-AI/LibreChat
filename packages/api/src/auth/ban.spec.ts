import { Keyv } from 'keyv';
import { logger } from '@librechat/data-schemas';
import {
  persistViolationBan,
  checkStoredAccountBan,
  createRefreshUserLookup,
  parseBanDuration,
  banUserByEmail,
} from './ban';

describe('banUserByEmail', () => {
  const objectId = (value: string) => ({ toString: () => value });
  const setup = () => ({
    email: 'shared@example.com',
    duration: 60_000,
    enabled: true,
    store: new Keyv(),
    findAccounts: jest.fn().mockResolvedValue([
      { _id: objectId('first'), tenantId: 'a' },
      { _id: objectId('second'), tenantId: 'b' },
    ]),
    deleteSessions: jest.fn().mockResolvedValue(undefined),
  });

  it('stores a ban the sign-in check reads for every account with the email', async () => {
    const deps = setup();

    await expect(banUserByEmail(deps)).resolves.toMatchObject({ ok: true });

    for (const id of ['first', 'second']) {
      await expect(checkStoredAccountBan(id, () => deps.store, true)).resolves.toBe(true);
      expect(deps.deleteSessions).toHaveBeenCalledWith(id);
    }
  });

  it('changes nothing while banning is off', async () => {
    const deps = setup();

    await expect(banUserByEmail({ ...deps, enabled: false })).resolves.toEqual({
      ok: false,
      error: { code: 'disabled' },
    });

    expect(deps.deleteSessions).not.toHaveBeenCalled();
    await expect(checkStoredAccountBan('first', () => deps.store, true)).resolves.toBe(false);
  });

  it('reports an email that no account has', async () => {
    const deps = setup();
    deps.findAccounts.mockResolvedValue([]);

    await expect(banUserByEmail(deps)).resolves.toEqual({
      ok: false,
      error: { code: 'unknown_email' },
    });
  });

  it('keeps the sessions of an account whose ban is not stored, and logs why', async () => {
    const deps = setup();
    const log = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    jest
      .spyOn(deps.store, 'set')
      .mockRejectedValue(new TypeError('mongodb://admin:secret@db refused'));

    await expect(banUserByEmail(deps)).resolves.toMatchObject({
      ok: false,
      error: { code: 'incomplete' },
      accounts: [{ id: 'first', signedOut: false }, { id: 'second' }],
    });

    expect(deps.deleteSessions).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('[BAN] Failed to persist the account ban (TypeError)');
    log.mockRestore();
  });

  it('reports sessions it could not remove, with the ban stored', async () => {
    const deps = setup();
    deps.deleteSessions.mockRejectedValueOnce(new Error('write failed'));

    await expect(banUserByEmail(deps)).resolves.toMatchObject({
      ok: false,
      error: { code: 'incomplete' },
      accounts: [
        { id: 'first', expiresAt: expect.any(Number), signedOut: false },
        { id: 'second', signedOut: true },
      ],
    });
  });
});

describe('parseBanDuration', () => {
  it('reads a whole number in the given unit', () => {
    expect(parseBanDuration('600000')).toBe(600_000);
    expect(parseBanDuration(' 10 ', 60_000)).toBe(600_000);
  });

  it.each(['', '0', '-5', '1.5', '2h', 'abc', '1000*60', '8640000000000000'])(
    'refuses %j',
    (value) => {
      expect(parseBanDuration(value)).toBeUndefined();
    },
  );
});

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

  it('resumes refresh after account deletion is cancelled even with bans disabled', async () => {
    const { read, getUserById } = lookup(undefined, false);
    getUserById.mockResolvedValueOnce({ ...user, agentTriggerDeletionStartedAt: new Date() });
    await expect(read('owner', 'email')).resolves.toBeNull();
    await expect(read('owner', 'email')).resolves.toBe(user);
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
