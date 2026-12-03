import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalType, SystemRoles } from 'librechat-data-provider';
import type * as t from '~/types';
import { runAsSystem, tenantStorage, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createUserGroupMethods } from './userGroup';
import groupSchema from '~/schema/group';
import userSchema from '~/schema/user';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const TENANT = 'tenant-a';

let mongoServer: MongoMemoryServer;
let Group: mongoose.Model<t.IGroup>;
let User: mongoose.Model<t.IUser>;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  Group = mongoose.models.Group || mongoose.model<t.IGroup>('Group', groupSchema);
  User = mongoose.models.User || mongoose.model<t.IUser>('User', userSchema);
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await Group.deleteMany({});
  await User.deleteMany({});
});

function createFakeCache() {
  const store = new Map<string, unknown>();
  return {
    store,
    get: jest.fn(async (key: string) => store.get(key)),
    set: jest.fn(async (key: string, value: unknown) => {
      store.set(key, value);
    }),
    delete: jest.fn(async (key: string) => store.delete(key)),
    clear: jest.fn(async () => store.clear()),
  };
}

async function seedMembership() {
  const user = await User.create({
    name: 'Member',
    email: `member-${new Types.ObjectId()}@test.com`,
    provider: 'local',
    role: SystemRoles.USER,
  });
  const userId = user._id.toString();
  const group = await Group.create({ name: 'Team', source: 'local', memberIds: [userId] });
  const cache = createFakeCache();
  const methods = createUserGroupMethods(mongoose, { getCache: jest.fn(() => cache) });
  const readGroups = () =>
    tenantStorage.run({ tenantId: TENANT }, async () => {
      const principals = await methods.getUserPrincipals({
        userId,
        role: SystemRoles.USER,
        idOnTheSource: null,
      });
      return principals
        .filter((p) => p.principalType === PrincipalType.GROUP)
        .map((p) => p.principalId!.toString());
    });

  expect(await readGroups()).toEqual([group._id.toString()]);
  const scopedKey = `${userId}:${TENANT}`;
  expect(cache.store.has(scopedKey)).toBe(true);
  return { userId, cache, methods, readGroups, scopedKey };
}

describe('group membership cache eviction outside the member tenant context', () => {
  it('leaves the tenant-scoped key cached when runAsSystem omits the tenant', async () => {
    const { userId, cache, methods, scopedKey } = await seedMembership();

    await runAsSystem(() => methods.removeUserFromAllGroups(userId));

    expect(cache.store.has(scopedKey)).toBe(true);
  });

  it('removeUserFromAllGroups evicts the tenant-scoped key when given the tenant', async () => {
    const { userId, cache, methods, readGroups, scopedKey } = await seedMembership();

    await runAsSystem(() => methods.removeUserFromAllGroups(userId, TENANT));

    expect(cache.store.has(scopedKey)).toBe(false);
    expect(await readGroups()).toEqual([]);
  });

  it('invalidatePrincipalMemberships evicts the tenant-scoped key when given the tenant', async () => {
    const { userId, cache, methods, scopedKey } = await seedMembership();

    await runAsSystem(() => methods.invalidatePrincipalMemberships([userId], TENANT));

    expect(cache.store.has(scopedKey)).toBe(false);
    expect(cache.delete).toHaveBeenCalledWith(userId);
  });

  it('names no tenant-scoped key for the system tenant, which caches under the bare id', async () => {
    const { userId, cache, methods } = await seedMembership();

    await runAsSystem(() => methods.invalidatePrincipalMemberships([userId], SYSTEM_TENANT_ID));

    expect(cache.delete).toHaveBeenCalledWith(userId);
    expect(cache.delete).not.toHaveBeenCalledWith(`${userId}:${SYSTEM_TENANT_ID}`);
  });

  it('scopes external and email member removal and cache eviction to the target tenant under runAsSystem', async () => {
    const sharedExtId = 'shared-entra-oid';
    const sharedEmail = 'shared@test.com';
    const otherTenant = 'tenant-b';

    const userA = await User.create({
      name: 'User A',
      email: sharedEmail,
      provider: 'openid',
      idOnTheSource: sharedExtId,
      role: SystemRoles.USER,
      tenantId: TENANT,
    });
    await User.create({
      name: 'User B',
      email: sharedEmail,
      provider: 'openid',
      idOnTheSource: sharedExtId,
      role: SystemRoles.USER,
      tenantId: otherTenant,
    });

    const groupA = await Group.create({
      name: 'Tenant A Team',
      source: 'local',
      tenantId: TENANT,
      memberIds: [sharedExtId, sharedEmail, userA._id.toString(), 'keep-a'],
    });
    const groupB = await Group.create({
      name: 'Tenant B Team',
      source: 'local',
      tenantId: otherTenant,
      memberIds: [sharedExtId, sharedEmail, 'keep-b'],
    });

    const cache = createFakeCache();
    cache.store.set(`${sharedExtId}:${TENANT}`, [groupA._id.toString()]);
    cache.store.set(`${sharedExtId}:${otherTenant}`, [groupB._id.toString()]);
    const methods = createUserGroupMethods(mongoose, { getCache: jest.fn(() => cache) });

    await runAsSystem(() => methods.removeUserFromAllGroups(userA._id.toString(), TENANT));

    const updatedA = await Group.findById(groupA._id).lean();
    const updatedB = await Group.findById(groupB._id).lean();
    expect(updatedA!.memberIds).toEqual(['keep-a']);
    expect(updatedB!.memberIds).toEqual([sharedExtId, sharedEmail, 'keep-b']);
    expect(cache.store.has(`${sharedExtId}:${TENANT}`)).toBe(false);
    expect(cache.store.has(`${sharedExtId}:${otherTenant}`)).toBe(true);
  });

  it('keeps tenant-stamped groups intact when deleting a tenantless external user under runAsSystem', async () => {
    const sharedExtId = 'tenantless-entra-oid';
    const sharedEmail = 'tenantless@test.com';

    const legacyUser = await User.create({
      name: 'Legacy User',
      email: sharedEmail,
      provider: 'openid',
      idOnTheSource: sharedExtId,
      role: SystemRoles.USER,
    });

    const legacyGroup = await Group.create({
      name: 'Legacy Team',
      source: 'local',
      memberIds: [sharedExtId, sharedEmail, 'keep-legacy'],
    });
    const tenantGroup = await Group.create({
      name: 'Tenant Team',
      source: 'local',
      tenantId: TENANT,
      memberIds: [sharedExtId, sharedEmail, 'keep-tenant'],
    });

    const methods = createUserGroupMethods(mongoose);
    await runAsSystem(() => methods.removeUserFromAllGroups(legacyUser._id.toString()));

    const updatedLegacy = await Group.findById(legacyGroup._id).lean();
    const updatedTenant = await Group.findById(tenantGroup._id).lean();
    expect(updatedLegacy!.memberIds).toEqual(['keep-legacy']);
    expect(updatedTenant!.memberIds).toEqual([sharedExtId, sharedEmail, 'keep-tenant']);
  });

  it('keeps tenant-stamped external and email members intact when deleting a tenantless user in an unscoped context', async () => {
    const sharedExtId = 'unscoped-entra-oid';
    const sharedEmail = 'unscoped@test.com';

    const legacyUser = await User.create({
      name: 'Unscoped Legacy User',
      email: sharedEmail,
      provider: 'openid',
      idOnTheSource: sharedExtId,
      role: SystemRoles.USER,
    });
    const userId = legacyUser._id.toString();

    const legacyGroup = await Group.create({
      name: 'Unscoped Legacy Team',
      source: 'local',
      memberIds: [sharedExtId, sharedEmail, userId, 'keep-legacy'],
    });
    const tenantGroup = await Group.create({
      name: 'Unscoped Tenant Team',
      source: 'local',
      tenantId: TENANT,
      memberIds: [sharedExtId, sharedEmail, userId, 'keep-tenant'],
    });

    const methods = createUserGroupMethods(mongoose);
    await methods.removeUserFromAllGroups(userId);

    const updatedLegacy = await Group.findById(legacyGroup._id).lean();
    const updatedTenant = await Group.findById(tenantGroup._id).lean();
    expect(updatedLegacy!.memberIds).toEqual(['keep-legacy']);
    expect(updatedTenant!.memberIds).toEqual([sharedExtId, sharedEmail, 'keep-tenant']);
  });
});
