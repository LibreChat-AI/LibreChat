import { Keyv } from 'keyv';
import type { AppConfig } from '@librechat/data-schemas';
import type { GroupResyncUser } from './resync';
import { createGroupResync } from './resync';

const MINUTE_MS = 60_000;

const appConfig = (groupSyncIntervalMinutes?: number): AppConfig =>
  ({ config: { permissions: { groupSyncIntervalMinutes } } }) as AppConfig;

function setup(groupSyncIntervalMinutes?: number) {
  const cache = new Keyv<number>();
  const getAppConfig = jest.fn(async () => appConfig(groupSyncIntervalMinutes));
  const syncMemberships = jest.fn(async (_user: GroupResyncUser, _accessToken: string) => {});
  const logger = { warn: jest.fn() };
  const resync = createGroupResync({ getAppConfig, cache, syncMemberships, logger });
  return { ...resync, cache, getAppConfig, syncMemberships, logger };
}

describe('createGroupResync', () => {
  const user = { _id: 'user-1' };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-01T00:00:00.000Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('leaves the sync at sign-in only when no interval is configured', async () => {
    const { resyncOnRefresh, recordSync, syncMemberships, cache } = setup();
    const set = jest.spyOn(cache, 'set');

    await recordSync(user);
    await expect(resyncOnRefresh(user, 'access-token')).resolves.toBe(false);

    expect(syncMemberships).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it('reads the interval from the YAML config without a database read', async () => {
    const { resyncOnRefresh, getAppConfig } = setup(60);

    await resyncOnRefresh(user, 'access-token');

    expect(getAppConfig).toHaveBeenCalledWith({ baseOnly: true });
  });

  it('syncs with the refreshed token, then waits out the interval', async () => {
    const { resyncOnRefresh, syncMemberships } = setup(60);

    await expect(resyncOnRefresh(user, 'token-1')).resolves.toBe(true);
    expect(syncMemberships).toHaveBeenCalledWith(user, 'token-1');

    jest.advanceTimersByTime(59 * MINUTE_MS);
    await expect(resyncOnRefresh(user, 'token-2')).resolves.toBe(false);
    expect(syncMemberships).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(2 * MINUTE_MS);
    await expect(resyncOnRefresh(user, 'token-3')).resolves.toBe(true);
    expect(syncMemberships).toHaveBeenLastCalledWith(user, 'token-3');
  });

  it('counts the sync that ran at sign-in toward the interval', async () => {
    const { resyncOnRefresh, recordSync, syncMemberships } = setup(60);

    await recordSync(user);
    jest.advanceTimersByTime(15 * MINUTE_MS);
    await expect(resyncOnRefresh(user, 'access-token')).resolves.toBe(false);
    expect(syncMemberships).not.toHaveBeenCalled();

    jest.advanceTimersByTime(46 * MINUTE_MS);
    await expect(resyncOnRefresh(user, 'access-token')).resolves.toBe(true);
  });

  it('keeps one interval per user and per tenant', async () => {
    const { resyncOnRefresh, syncMemberships } = setup(60);

    await resyncOnRefresh(user, 'access-token');
    await expect(resyncOnRefresh({ _id: 'user-2' }, 'access-token')).resolves.toBe(true);
    await expect(
      resyncOnRefresh({ _id: 'user-1', tenantId: 'tenant-a' }, 'access-token'),
    ).resolves.toBe(true);
    await expect(
      resyncOnRefresh({ _id: 'user-1', tenantId: 'tenant-a' }, 'access-token'),
    ).resolves.toBe(false);

    expect(syncMemberships).toHaveBeenCalledTimes(3);
  });

  it('identifies a user by the id of a stored document or of a plain record', async () => {
    const { resyncOnRefresh, syncMemberships } = setup(60);
    const stored = { _id: { toString: () => 'user-1' } };

    await expect(resyncOnRefresh(stored, 'access-token')).resolves.toBe(true);
    await expect(resyncOnRefresh({ id: 'user-1' }, 'access-token')).resolves.toBe(false);
    await expect(resyncOnRefresh({}, 'access-token')).resolves.toBe(false);

    expect(syncMemberships).toHaveBeenCalledTimes(1);
  });

  it('runs one sync for refreshes of the same user that overlap', async () => {
    const { resyncOnRefresh, syncMemberships } = setup(60);
    let finish!: () => void;
    syncMemberships.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );

    const first = resyncOnRefresh(user, 'token-1');
    const second = resyncOnRefresh(user, 'token-2');
    await expect(second).resolves.toBe(false);
    await jest.advanceTimersByTimeAsync(0);
    finish();

    await expect(first).resolves.toBe(true);
    expect(syncMemberships).toHaveBeenCalledTimes(1);
  });

  it('does not sync for a refresh that issued no tokens', async () => {
    const { resyncOnRefresh, syncMemberships, getAppConfig } = setup(60);

    await expect(resyncOnRefresh(undefined, undefined)).resolves.toBe(false);
    await expect(resyncOnRefresh(user, undefined)).resolves.toBe(false);
    await expect(resyncOnRefresh(user, '')).resolves.toBe(false);

    expect(syncMemberships).not.toHaveBeenCalled();
    expect(getAppConfig).not.toHaveBeenCalled();
  });

  it('resolves when the sync fails and tries again after the interval', async () => {
    const { resyncOnRefresh, syncMemberships, logger } = setup(60);
    const failure = Object.assign(new Error('directory token: secret-value'), { status: 503 });
    syncMemberships.mockRejectedValueOnce(failure);

    await expect(resyncOnRefresh(user, 'access-token')).resolves.toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { type: 'Error', status: 503 });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret-value');

    await expect(resyncOnRefresh(user, 'access-token')).resolves.toBe(false);
    jest.advanceTimersByTime(61 * MINUTE_MS);
    await expect(resyncOnRefresh(user, 'access-token')).resolves.toBe(true);
  });

  it('resolves when the config or the cache cannot be read', async () => {
    const { resyncOnRefresh, recordSync, getAppConfig, cache, syncMemberships, logger } = setup(60);

    getAppConfig.mockRejectedValueOnce(new Error('config unavailable'));
    await expect(resyncOnRefresh(user, 'access-token')).resolves.toBe(false);

    jest.spyOn(cache, 'get').mockRejectedValueOnce(new Error('cache unavailable'));
    await expect(resyncOnRefresh(user, 'access-token')).resolves.toBe(false);

    jest.spyOn(cache, 'set').mockRejectedValueOnce(new Error('cache unavailable'));
    await expect(recordSync(user)).resolves.toBeUndefined();

    expect(syncMemberships).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });
});
