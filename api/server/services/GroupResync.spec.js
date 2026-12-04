const mongoose = require('mongoose');
const { createModels } = require('@librechat/data-schemas');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  getTransactionSupport: jest.fn().mockResolvedValue(false),
  createModels: jest.requireActual('@librechat/data-schemas').createModels,
}));

/** Microsoft Graph is the only external service here; the sync and its queries run for real. */
jest.mock('~/server/services/GraphApiService', () => ({
  entraIdPrincipalFeatureEnabled: jest.fn().mockReturnValue(true),
  createGraphClient: jest.fn(),
  getUserOwnedEntraGroups: jest.fn().mockResolvedValue([]),
  getUserEntraGroups: jest.fn().mockResolvedValue([]),
  getEntraGroupDetailsBatch: jest.fn().mockResolvedValue([]),
  getGroupMembers: jest.fn().mockResolvedValue([]),
  getGroupOwners: jest.fn().mockResolvedValue([]),
}));

jest.mock('~/config', () => ({
  logger: { error: jest.fn() },
}));

const mockGetAppConfig = jest.fn();
jest.mock('./Config', () => ({
  getAppConfig: (...args) => mockGetAppConfig(...args),
}));

jest.mock('~/cache/getLogStores', () => {
  const { Keyv } = require('keyv');
  const cache = new Keyv();
  return () => cache;
});

const { getUserEntraGroups } = require('~/server/services/GraphApiService');
const { syncUserEntraGroupMemberships } = require('./PermissionService');
const { recordSync, resyncOnRefresh } = require('./GroupResync');
const getLogStores = require('~/cache/getLogStores');

const MINUTE_MS = 60_000;

describe('GroupResync', () => {
  const userEntraId = 'entra-user-001';
  const user = {
    _id: new mongoose.Types.ObjectId(),
    openidId: 'openid-sub-001',
    idOnTheSource: userEntraId,
    provider: 'openid',
  };

  let mongoServer;
  let Group;
  let elapsedMs;
  let dateNow;

  const configureInterval = (groupSyncIntervalMinutes) =>
    mockGetAppConfig.mockResolvedValue({ config: { permissions: { groupSyncIntervalMinutes } } });

  const membersByGroup = async () => {
    const groups = await Group.find({ source: 'entra' }).sort({ name: 1 }).lean();
    return Object.fromEntries(groups.map((group) => [group.name, group.memberIds]));
  };

  /** Signs the user in as a member of Group A, then moves them to Group B in the directory. */
  const signInThenMoveGroups = async () => {
    getUserEntraGroups.mockResolvedValue(['entra-group-a']);
    await syncUserEntraGroupMemberships(user, 'sign-in-token');
    await recordSync(user);
    expect(await membersByGroup()).toEqual({ 'Group A': [userEntraId], 'Group B': [] });

    getUserEntraGroups.mockResolvedValue(['entra-group-b']);
  };

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    createModels(mongoose);
    const dbModels = require('~/db/models');
    Object.assign(mongoose.models, dbModels);
    Group = dbModels.Group;
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(async () => {
    await getLogStores().clear();
    await Group.deleteMany({});
    await Group.create([
      { name: 'Group A', source: 'entra', idOnTheSource: 'entra-group-a', memberIds: [] },
      { name: 'Group B', source: 'entra', idOnTheSource: 'entra-group-b', memberIds: [] },
    ]);
    elapsedMs = 0;
    const realNow = Date.now.bind(Date);
    dateNow = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + elapsedMs);
  });

  afterEach(() => {
    dateNow.mockRestore();
  });

  it('applies a directory membership change on the first refresh after the interval', async () => {
    configureInterval(60);
    await signInThenMoveGroups();

    elapsedMs += 15 * MINUTE_MS;
    await expect(resyncOnRefresh(user, 'refreshed-token-1')).resolves.toBe(false);
    expect(await membersByGroup()).toEqual({ 'Group A': [userEntraId], 'Group B': [] });

    elapsedMs += 46 * MINUTE_MS;
    await expect(resyncOnRefresh(user, 'refreshed-token-2')).resolves.toBe(true);
    expect(getUserEntraGroups).toHaveBeenLastCalledWith('refreshed-token-2', user.openidId);
    expect(await membersByGroup()).toEqual({ 'Group A': [], 'Group B': [userEntraId] });
  });

  it('leaves memberships as they were at sign-in when no interval is configured', async () => {
    configureInterval(undefined);
    await signInThenMoveGroups();

    elapsedMs += 24 * 60 * MINUTE_MS;
    await expect(resyncOnRefresh(user, 'refreshed-token')).resolves.toBe(false);

    expect(getUserEntraGroups).not.toHaveBeenCalledWith('refreshed-token', user.openidId);
    expect(await membersByGroup()).toEqual({ 'Group A': [userEntraId], 'Group B': [] });
  });
});
