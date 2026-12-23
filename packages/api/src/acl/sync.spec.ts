import type { EntraGroupSyncDeps, EntraSyncUser } from './sync';
import { createEntraGroupSync } from './sync';

function makeDeps(overrides: Partial<EntraGroupSyncDeps<string>> = {}) {
  const logger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };

  const deps: EntraGroupSyncDeps<string> = {
    isFeatureEnabled: jest.fn().mockReturnValue(true),
    getUserEntraGroups: jest.fn().mockResolvedValue([]),
    getUserOwnedEntraGroups: jest.fn().mockResolvedValue([]),
    getEntraGroupDetailsBatch: jest.fn().mockResolvedValue([]),
    includeOwners: false,
    findGroupsByMemberId: jest.fn().mockResolvedValue([]),
    findGroupsByExternalIds: jest.fn().mockResolvedValue([]),
    upsertGroupByExternalId: jest.fn().mockResolvedValue(null),
    bulkUpdateGroups: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
    logger,
    ...overrides,
  };

  return { deps, logger };
}

const user: EntraSyncUser = {
  _id: 'user-db-id',
  openidId: 'sub-1',
  idOnTheSource: 'entra-user-1',
  provider: 'openid',
};

describe('createEntraGroupSync', () => {
  it('skips all writes and external lookups when memberships are already in sync', async () => {
    const { deps } = makeDeps({
      getUserEntraGroups: jest.fn().mockResolvedValue(['g1', 'g2']),
      findGroupsByMemberId: jest.fn().mockResolvedValue([
        { _id: 'id-1', idOnTheSource: 'g1' },
        { _id: 'id-2', idOnTheSource: 'g2' },
      ]),
    });

    await createEntraGroupSync(deps)(user, 'token', 'sess-1');

    expect(deps.findGroupsByMemberId).toHaveBeenCalledWith('entra-user-1', 'entra', 'sess-1');
    expect(deps.findGroupsByExternalIds).not.toHaveBeenCalled();
    expect(deps.getEntraGroupDetailsBatch).not.toHaveBeenCalled();
    expect(deps.upsertGroupByExternalId).not.toHaveBeenCalled();
    expect(deps.bulkUpdateGroups).not.toHaveBeenCalled();
  });

  it('merges owned groups, deduplicates IDs, and writes only the add and remove deltas', async () => {
    const { deps } = makeDeps({
      includeOwners: true,
      getUserEntraGroups: jest.fn().mockResolvedValue(['g-keep', 'g-existing', 'g-keep']),
      getUserOwnedEntraGroups: jest.fn().mockResolvedValue(['g-existing', 'g-missing']),
      findGroupsByMemberId: jest.fn().mockResolvedValue([
        { _id: 'obj-keep', idOnTheSource: 'g-keep' },
        { _id: 'obj-drop', idOnTheSource: 'g-drop' },
      ]),
      findGroupsByExternalIds: jest.fn().mockResolvedValue([{ idOnTheSource: 'g-existing' }]),
      getEntraGroupDetailsBatch: jest
        .fn()
        .mockResolvedValue([{ id: 'g-missing', name: 'Missing Group' }]),
      bulkUpdateGroups: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    });

    await createEntraGroupSync(deps)(user, 'token', 'sess-2');

    expect(deps.findGroupsByExternalIds).toHaveBeenCalledWith(
      ['g-existing', 'g-missing'],
      'entra',
      'sess-2',
    );
    expect(deps.upsertGroupByExternalId).toHaveBeenCalledWith(
      'g-missing',
      'entra',
      { name: 'Missing Group', email: undefined, description: undefined },
      'sess-2',
    );
    expect(deps.bulkUpdateGroups).toHaveBeenNthCalledWith(
      1,
      {
        idOnTheSource: { $in: ['g-existing'] },
        source: 'entra',
        memberIds: { $ne: 'entra-user-1' },
      },
      { $addToSet: { memberIds: 'entra-user-1' } },
      { session: 'sess-2' },
    );
    expect(deps.bulkUpdateGroups).toHaveBeenNthCalledWith(
      2,
      {
        idOnTheSource: { $in: ['g-missing'] },
        source: 'entra',
        memberIds: { $ne: 'entra-user-1' },
      },
      { $addToSet: { memberIds: 'entra-user-1' } },
      { session: 'sess-2' },
    );
    expect(deps.bulkUpdateGroups).toHaveBeenNthCalledWith(
      3,
      {
        _id: { $in: ['obj-drop'] },
        source: 'entra',
        memberIds: 'entra-user-1',
      },
      { $pullAll: { memberIds: ['entra-user-1'] } },
      { session: 'sess-2' },
    );
  });

  it('clears only managed memberships when the directory reports no groups', async () => {
    const { deps } = makeDeps({
      includeOwners: true,
      findGroupsByMemberId: jest.fn().mockResolvedValue([
        { _id: 'obj-managed', idOnTheSource: 'g-managed' },
        { _id: 'obj-other', idOnTheSource: 'g-other' },
      ]),
    });

    await createEntraGroupSync(deps)(user, 'token', null, new Set(['g-managed']));

    expect(deps.bulkUpdateGroups).toHaveBeenCalledWith(
      { _id: { $in: ['obj-managed'] }, source: 'entra', memberIds: 'entra-user-1' },
      { $pullAll: { memberIds: ['entra-user-1'] } },
      {},
    );
  });

  it.each(['getUserEntraGroups', 'getUserOwnedEntraGroups'] as const)(
    'keeps every membership when %s fails',
    async (lookup) => {
      const { deps } = makeDeps({
        includeOwners: true,
        getUserEntraGroups: jest.fn().mockResolvedValue(['g-member']),
        getUserOwnedEntraGroups: jest.fn().mockResolvedValue(['g-owned']),
        findGroupsByMemberId: jest.fn().mockResolvedValue([{ _id: 'obj-1', idOnTheSource: 'g1' }]),
        [lookup]: jest.fn().mockRejectedValue(new Error('directory unavailable')),
      });

      await expect(createEntraGroupSync(deps)(user, 'token')).resolves.toBeUndefined();
      expect(deps.bulkUpdateGroups).not.toHaveBeenCalled();
    },
  );

  it('logs and swallows errors so authentication is not blocked', async () => {
    const boom = new Error('transient db outage');
    const { deps, logger } = makeDeps({
      getUserEntraGroups: jest.fn().mockResolvedValue(['g1']),
      findGroupsByMemberId: jest.fn().mockRejectedValue(boom),
    });

    await expect(createEntraGroupSync(deps)(user, 'token')).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      '[PermissionService.syncUserEntraGroupMemberships] Error syncing groups:',
      boom,
    );
  });
});
