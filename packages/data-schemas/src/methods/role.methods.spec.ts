import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  AUTH_USER_DOC_BY_ID_PREFIX,
  SystemRoles,
  Permissions,
  roleDefaults,
  PermissionTypes,
  CacheKeys,
} from 'librechat-data-provider';
import type { IRole, IUser, RolePermissions } from '..';
import { createRoleMethods, RoleDeletionError, RoleConflictError } from './role';
import { _resetStrictCache } from '../models/plugins/tenantIsolation';
import { tenantStorage } from '~/config/tenantContext';
import { createModels } from '../models';
import logger from '~/config/winston';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const mockCache = {
  get: jest.fn(),
  set: jest.fn(),
  delete: jest.fn(),
};

const mockGetCache = jest.fn().mockReturnValue(mockCache);

let Role: mongoose.Model<IRole>;
let User: mongoose.Model<IUser>;
let getRoleByName: ReturnType<typeof createRoleMethods>['getRoleByName'];
let findRolesByNames: ReturnType<typeof createRoleMethods>['findRolesByNames'];
let updateAccessPermissions: ReturnType<typeof createRoleMethods>['updateAccessPermissions'];
let initializeRoles: ReturnType<typeof createRoleMethods>['initializeRoles'];
let createRoleByName: ReturnType<typeof createRoleMethods>['createRoleByName'];
let deleteRoleByName: ReturnType<typeof createRoleMethods>['deleteRoleByName'];
let updateUsersByRole: ReturnType<typeof createRoleMethods>['updateUsersByRole'];
let updateUsersRoleByIds: ReturnType<typeof createRoleMethods>['updateUsersRoleByIds'];
let listUsersByRole: ReturnType<typeof createRoleMethods>['listUsersByRole'];
let countUsersByRole: ReturnType<typeof createRoleMethods>['countUsersByRole'];
let updateRoleByName: ReturnType<typeof createRoleMethods>['updateRoleByName'];
let setRolePermissions: ReturnType<typeof createRoleMethods>['setRolePermissions'];
let markRoleMigration: ReturnType<typeof createRoleMethods>['markRoleMigration'];
let listRoles: ReturnType<typeof createRoleMethods>['listRoles'];
let countRoles: ReturnType<typeof createRoleMethods>['countRoles'];
let getPartitionRole: ReturnType<typeof createRoleMethods>['getPartitionRole'];
let findUserIdsByRole: ReturnType<typeof createRoleMethods>['findUserIdsByRole'];
let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  const mongoUri = mongoServer.getUri();
  await mongoose.connect(mongoUri);
  createModels(mongoose);
  Role = mongoose.models.Role;
  User = mongoose.models.User as mongoose.Model<IUser>;
  const methods = createRoleMethods(mongoose, { getCache: mockGetCache });
  getRoleByName = methods.getRoleByName;
  findRolesByNames = methods.findRolesByNames;
  updateAccessPermissions = methods.updateAccessPermissions;
  initializeRoles = methods.initializeRoles;
  createRoleByName = methods.createRoleByName;
  deleteRoleByName = methods.deleteRoleByName;
  updateRoleByName = methods.updateRoleByName;
  setRolePermissions = methods.setRolePermissions;
  markRoleMigration = methods.markRoleMigration;
  updateUsersByRole = methods.updateUsersByRole;
  updateUsersRoleByIds = methods.updateUsersRoleByIds;
  listUsersByRole = methods.listUsersByRole;
  countUsersByRole = methods.countUsersByRole;
  listRoles = methods.listRoles;
  countRoles = methods.countRoles;
  getPartitionRole = methods.getPartitionRole;
  findUserIdsByRole = methods.findUserIdsByRole;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await Role.deleteMany({});
  await User.deleteMany({});
  mockGetCache.mockClear();
  mockGetCache.mockReturnValue(mockCache);
  mockCache.get.mockReset();
  mockCache.set.mockReset();
  mockCache.delete.mockReset();
  delete process.env.AUTH_USER_CACHE_MODE;
});

describe('findRolesByNames', () => {
  it('queries storage without reading or writing the role cache', async () => {
    await Role.create([
      { name: 'STANDARD-USER', permissions: {} },
      { name: 'BASIC-USER', permissions: {} },
    ]);

    await expect(findRolesByNames(['STANDARD-USER', 'BASIC-USER'], 'name')).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'STANDARD-USER' }),
        expect.objectContaining({ name: 'BASIC-USER' }),
      ]),
    );
    expect(mockGetCache).not.toHaveBeenCalled();
    expect(mockCache.get).not.toHaveBeenCalled();
    expect(mockCache.set).not.toHaveBeenCalled();
  });

  it('matches role names case-insensitively without using pagination', async () => {
    const roles = Array.from({ length: 75 }, (_value, index) => ({
      name: `ROLE-${index}`,
      permissions: {},
    }));
    await Role.create([...roles, { name: 'STANDARD-USER', permissions: {} }]);

    await expect(findRolesByNames(['standard-user'], 'name')).resolves.toEqual([
      expect.objectContaining({ name: 'STANDARD-USER' }),
    ]);
  });

  it('uses the active tenant context for matching role names', async () => {
    await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
      await Role.create({ name: 'TENANT-ROLE', permissions: {} });
    });
    await tenantStorage.run({ tenantId: 'tenant-b' }, async () => {
      await Role.create({ name: 'TENANT-ROLE', permissions: {} });
    });

    const tenantARoles = await tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
      findRolesByNames(['TENANT-ROLE'], 'name tenantId'),
    );
    const tenantBRoles = await tenantStorage.run({ tenantId: 'tenant-b' }, async () =>
      findRolesByNames(['TENANT-ROLE'], 'name tenantId'),
    );

    expect(tenantARoles).toEqual([
      expect.objectContaining({ name: 'TENANT-ROLE', tenantId: 'tenant-a' }),
    ]);
    expect(tenantBRoles).toEqual([
      expect.objectContaining({ name: 'TENANT-ROLE', tenantId: 'tenant-b' }),
    ]);
  });

  it('matches only base roles when no tenant context is active', async () => {
    await Role.create({ name: 'SCOPED-ROLE', permissions: {} });
    await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
      await Role.create({ name: 'TENANT-ONLY-ROLE', permissions: {} });
    });

    const baseMatches = await findRolesByNames(
      ['SCOPED-ROLE', 'TENANT-ONLY-ROLE'],
      'name tenantId',
    );

    expect(baseMatches).toEqual([expect.objectContaining({ name: 'SCOPED-ROLE' })]);
    expect(baseMatches).toHaveLength(1);
  });

  it('matches base roles without a tenant context even under strict isolation', async () => {
    await Role.create({ name: 'STRICT-BASE-ROLE', permissions: {} });
    process.env.TENANT_ISOLATION_STRICT = 'true';
    _resetStrictCache();

    try {
      await expect(findRolesByNames(['STRICT-BASE-ROLE'], 'name')).resolves.toEqual([
        expect.objectContaining({ name: 'STRICT-BASE-ROLE' }),
      ]);
    } finally {
      delete process.env.TENANT_ISOLATION_STRICT;
      _resetStrictCache();
    }
  });
});

describe('updateAccessPermissions', () => {
  it('keeps the other flags of a type moved up from the legacy top level', async () => {
    await Role.collection.insertOne({
      name: 'legacy-picker',
      permissions: {},
      [PermissionTypes.PEOPLE_PICKER]: {
        [Permissions.VIEW_USERS]: false,
        [Permissions.VIEW_GROUPS]: true,
        [Permissions.VIEW_ROLES]: true,
      },
    });

    await updateAccessPermissions('legacy-picker', {
      [PermissionTypes.PEOPLE_PICKER]: { [Permissions.VIEW_USERS]: true },
    });

    const role = await Role.findOne({ name: 'legacy-picker' }).lean();
    expect(role?.permissions?.[PermissionTypes.PEOPLE_PICKER]).toEqual({
      [Permissions.VIEW_USERS]: true,
      [Permissions.VIEW_GROUPS]: true,
      [Permissions.VIEW_ROLES]: true,
    });
  });

  it('should update permissions when changes are needed', async () => {
    await new Role({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.PROMPTS]: {
          CREATE: true,
          USE: true,
          SHARE: false,
        },
      },
    }).save();

    await updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: {
        CREATE: true,
        USE: true,
        SHARE: true,
      },
    });

    const updatedRole = await getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).toEqual({
      CREATE: true,
      USE: true,
      SHARE: true,
    });
  });

  it('should not update permissions when no changes are needed', async () => {
    await new Role({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.PROMPTS]: {
          CREATE: true,
          USE: true,
          SHARE: false,
        },
      },
    }).save();

    await updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: {
        CREATE: true,
        USE: true,
        SHARE: false,
      },
    });

    const updatedRole = await getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).toEqual({
      CREATE: true,
      USE: true,
      SHARE: false,
    });
  });

  it('should handle non-existent roles', async () => {
    await updateAccessPermissions('NON_EXISTENT_ROLE', {
      [PermissionTypes.PROMPTS]: { CREATE: true },
    });
    const role = await Role.findOne({ name: 'NON_EXISTENT_ROLE' });
    expect(role).toBeNull();
  });

  it('should update only specified permissions', async () => {
    await new Role({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.PROMPTS]: {
          CREATE: true,
          USE: true,
          SHARE: false,
        },
      },
    }).save();

    await updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { SHARE: true },
    });

    const updatedRole = await getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).toEqual({
      CREATE: true,
      USE: true,
      SHARE: true,
    });
  });

  it('should handle partial updates', async () => {
    await new Role({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.PROMPTS]: {
          CREATE: true,
          USE: true,
          SHARE: false,
        },
      },
    }).save();

    await updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { USE: false },
    });

    const updatedRole = await getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).toEqual({
      CREATE: true,
      USE: false,
      SHARE: false,
    });
  });

  it('should update multiple permission types at once', async () => {
    await new Role({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.PROMPTS]: { CREATE: true, USE: true, SHARE: false },
        [PermissionTypes.BOOKMARKS]: { USE: true },
      },
    }).save();

    await updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { USE: false, SHARE: true },
      [PermissionTypes.BOOKMARKS]: { USE: false },
    });

    const updatedRole = await getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).toEqual({
      CREATE: true,
      USE: false,
      SHARE: true,
    });
    expect(updatedRole.permissions[PermissionTypes.BOOKMARKS]).toEqual({ USE: false });
  });

  it('should handle updates for a single permission type', async () => {
    await new Role({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.PROMPTS]: { CREATE: true, USE: true, SHARE: false },
      },
    }).save();

    await updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { USE: false, SHARE: true },
    });

    const updatedRole = await getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).toEqual({
      CREATE: true,
      USE: false,
      SHARE: true,
    });
  });

  it('should update MULTI_CONVO permissions', async () => {
    await new Role({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.MULTI_CONVO]: { USE: false },
      },
    }).save();

    await updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.MULTI_CONVO]: { USE: true },
    });

    const updatedRole = await getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.MULTI_CONVO]).toEqual({ USE: true });
  });

  it('should update MULTI_CONVO permissions along with other permission types', async () => {
    await new Role({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.PROMPTS]: { CREATE: true, USE: true, SHARE: false },
        [PermissionTypes.MULTI_CONVO]: { USE: false },
      },
    }).save();

    await updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { SHARE: true },
      [PermissionTypes.MULTI_CONVO]: { USE: true },
    });

    const updatedRole = await getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).toEqual({
      CREATE: true,
      USE: true,
      SHARE: true,
    });
    expect(updatedRole.permissions[PermissionTypes.MULTI_CONVO]).toEqual({ USE: true });
  });

  it('should inherit SHARED_GLOBAL value into SHARE when SHARE is absent from both DB and update', async () => {
    // Simulates the startup backfill path: caller sends SHARE_PUBLIC but not SHARE;
    // migration should inherit SHARED_GLOBAL to preserve the deployment's sharing intent.
    await Role.collection.insertOne({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.PROMPTS]: { USE: true, CREATE: true, SHARED_GLOBAL: true },
        [PermissionTypes.AGENTS]: { USE: true, CREATE: true, SHARED_GLOBAL: false },
      },
    });

    await updateAccessPermissions(SystemRoles.USER, {
      // No explicit SHARE — migration should inherit from SHARED_GLOBAL
      [PermissionTypes.PROMPTS]: { SHARE_PUBLIC: false },
      [PermissionTypes.AGENTS]: { SHARE_PUBLIC: false },
    });

    const updatedRole = await getRoleByName(SystemRoles.USER);

    // SHARED_GLOBAL=true → SHARE=true (inherited)
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]!.SHARE).toBe(true);
    // SHARED_GLOBAL=false → SHARE=false (inherited)
    expect(updatedRole.permissions[PermissionTypes.AGENTS]!.SHARE).toBe(false);
    // SHARED_GLOBAL cleaned up
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).not.toHaveProperty('SHARED_GLOBAL');
    expect(updatedRole.permissions[PermissionTypes.AGENTS]).not.toHaveProperty('SHARED_GLOBAL');
  });

  it('should respect explicit SHARE in update payload and not override it with SHARED_GLOBAL', async () => {
    // Caller explicitly passes SHARE: false even though SHARED_GLOBAL=true in DB.
    // The explicit intent must win; migration must not silently overwrite it.
    await Role.collection.insertOne({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.PROMPTS]: { USE: true, SHARED_GLOBAL: true },
      },
    });

    await updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { SHARE: false }, // explicit false — should be preserved
    });

    const updatedRole = await getRoleByName(SystemRoles.USER);

    expect(updatedRole.permissions[PermissionTypes.PROMPTS]!.SHARE).toBe(false);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).not.toHaveProperty('SHARED_GLOBAL');
  });

  it('should migrate SHARED_GLOBAL to SHARE even when the permType is not in the update payload', async () => {
    // Bug #2 regression: cleanup block removes SHARED_GLOBAL but migration block only
    // runs when the permType is in the update payload. Without the fix, SHARE would be
    // lost when any other permType (e.g. MULTI_CONVO) is the only thing being updated.
    await Role.collection.insertOne({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.PROMPTS]: {
          USE: true,
          SHARED_GLOBAL: true, // legacy — NO SHARE present
        },
        [PermissionTypes.MULTI_CONVO]: { USE: false },
      },
    });

    // Only update MULTI_CONVO — PROMPTS is intentionally absent from the payload
    await updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.MULTI_CONVO]: { USE: true },
    });

    const updatedRole = await getRoleByName(SystemRoles.USER);

    // SHARE should have been inherited from SHARED_GLOBAL, not silently dropped
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]!.SHARE).toBe(true);
    // SHARED_GLOBAL should be removed
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).not.toHaveProperty('SHARED_GLOBAL');
    // Original USE should be untouched
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]!.USE).toBe(true);
    // The actual update should have applied
    expect(updatedRole.permissions[PermissionTypes.MULTI_CONVO]!.USE).toBe(true);
  });

  it('should remove orphaned SHARED_GLOBAL when SHARE already exists and permType is not in update', async () => {
    // Safe cleanup case: SHARE already set, SHARED_GLOBAL is just orphaned noise.
    // SHARE must not be changed; SHARED_GLOBAL must be removed.
    await Role.collection.insertOne({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.PROMPTS]: {
          USE: true,
          SHARE: true, // already migrated
          SHARED_GLOBAL: true, // orphaned
        },
        [PermissionTypes.MULTI_CONVO]: { USE: false },
      },
    });

    await updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.MULTI_CONVO]: { USE: true },
    });

    const updatedRole = await getRoleByName(SystemRoles.USER);

    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).not.toHaveProperty('SHARED_GLOBAL');
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]!.SHARE).toBe(true);
    expect(updatedRole.permissions[PermissionTypes.MULTI_CONVO]!.USE).toBe(true);
  });

  it('should not update MULTI_CONVO permissions when no changes are needed', async () => {
    await new Role({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.MULTI_CONVO]: { USE: true },
      },
    }).save();

    await updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.MULTI_CONVO]: { USE: true },
    });

    const updatedRole = await getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.MULTI_CONVO]).toEqual({ USE: true });
  });
});

describe('initializeRoles', () => {
  beforeEach(async () => {
    await Role.deleteMany({});
  });

  it('should create default roles if they do not exist', async () => {
    await initializeRoles();

    const adminRole = await getRoleByName(SystemRoles.ADMIN);
    const userRole = await getRoleByName(SystemRoles.USER);

    expect(adminRole).toBeTruthy();
    expect(userRole).toBeTruthy();

    // Check if all permission types exist in the permissions field
    Object.values(PermissionTypes).forEach((permType) => {
      expect(adminRole.permissions[permType]).toBeDefined();
      expect(userRole.permissions[permType]).toBeDefined();
    });

    // Example: Check default values for ADMIN role
    expect(adminRole.permissions[PermissionTypes.PROMPTS]?.SHARE).toBe(true);
    expect(adminRole.permissions[PermissionTypes.BOOKMARKS]?.USE).toBe(true);
    expect(adminRole.permissions[PermissionTypes.AGENTS]?.CREATE).toBe(true);
  });

  it('should not modify existing permissions for existing roles', async () => {
    const customUserRole = {
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.PROMPTS]: {
          [Permissions.USE]: false,
          [Permissions.CREATE]: true,
          [Permissions.SHARE]: true,
          [Permissions.SHARE_PUBLIC]: false,
        },
        [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: false },
      },
    };

    await new Role(customUserRole).save();
    await initializeRoles();

    const userRole = await getRoleByName(SystemRoles.USER);
    const prompts = customUserRole.permissions[PermissionTypes.PROMPTS];
    /** The only addition: SHARE_GROUPS inherited from SHARE. */
    expect(userRole.permissions[PermissionTypes.PROMPTS]).toEqual({
      ...prompts,
      [Permissions.SHARE_GROUPS]: prompts[Permissions.SHARE],
    });
    expect(userRole.permissions[PermissionTypes.BOOKMARKS]).toEqual(
      customUserRole.permissions[PermissionTypes.BOOKMARKS],
    );
    expect(userRole.permissions[PermissionTypes.AGENTS]).toBeDefined();
  });

  it('should add new permission types to existing roles', async () => {
    const partialUserRole = {
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.PROMPTS]:
          roleDefaults[SystemRoles.USER].permissions[PermissionTypes.PROMPTS],
        [PermissionTypes.BOOKMARKS]:
          roleDefaults[SystemRoles.USER].permissions[PermissionTypes.BOOKMARKS],
      },
    };

    await new Role(partialUserRole).save();
    await initializeRoles();

    const userRole = await getRoleByName(SystemRoles.USER);
    expect(userRole.permissions[PermissionTypes.AGENTS]).toBeDefined();
    expect(userRole.permissions[PermissionTypes.AGENTS]?.CREATE).toBeDefined();
    expect(userRole.permissions[PermissionTypes.AGENTS]?.USE).toBeDefined();
    expect(userRole.permissions[PermissionTypes.AGENTS]?.SHARE).toBeDefined();
  });

  it('should handle multiple runs without duplicating or modifying data', async () => {
    await initializeRoles();
    await initializeRoles();

    const adminRoles = await Role.find({ name: SystemRoles.ADMIN });
    const userRoles = await Role.find({ name: SystemRoles.USER });

    expect(adminRoles).toHaveLength(1);
    expect(userRoles).toHaveLength(1);

    const adminPerms = adminRoles[0].toObject().permissions as RolePermissions;
    const userPerms = userRoles[0].toObject().permissions as RolePermissions;
    Object.values(PermissionTypes).forEach((permType) => {
      expect(adminPerms[permType]).toBeDefined();
      expect(userPerms[permType]).toBeDefined();
    });
  });

  it('should update roles with missing permission types from roleDefaults', async () => {
    const partialAdminRole = {
      name: SystemRoles.ADMIN,
      permissions: {
        [PermissionTypes.PROMPTS]: {
          [Permissions.USE]: false,
          [Permissions.CREATE]: false,
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
        [PermissionTypes.BOOKMARKS]:
          roleDefaults[SystemRoles.ADMIN].permissions[PermissionTypes.BOOKMARKS],
      },
    };

    await new Role(partialAdminRole).save();
    await initializeRoles();

    const adminRole = await getRoleByName(SystemRoles.ADMIN);
    const prompts = partialAdminRole.permissions[PermissionTypes.PROMPTS];
    expect(adminRole.permissions[PermissionTypes.PROMPTS]).toEqual({
      ...prompts,
      [Permissions.SHARE_GROUPS]: prompts[Permissions.SHARE],
    });
    expect(adminRole.permissions[PermissionTypes.AGENTS]).toBeDefined();
    expect(adminRole.permissions[PermissionTypes.AGENTS]?.CREATE).toBeDefined();
    expect(adminRole.permissions[PermissionTypes.AGENTS]?.USE).toBeDefined();
    expect(adminRole.permissions[PermissionTypes.AGENTS]?.SHARE).toBeDefined();
  });

  it('should include MULTI_CONVO permissions when creating default roles', async () => {
    await initializeRoles();

    const adminRole = await getRoleByName(SystemRoles.ADMIN);
    const userRole = await getRoleByName(SystemRoles.USER);

    expect(adminRole.permissions[PermissionTypes.MULTI_CONVO]).toBeDefined();
    expect(userRole.permissions[PermissionTypes.MULTI_CONVO]).toBeDefined();
    expect(adminRole.permissions[PermissionTypes.MULTI_CONVO]?.USE).toBe(
      roleDefaults[SystemRoles.ADMIN].permissions[PermissionTypes.MULTI_CONVO].USE,
    );
    expect(userRole.permissions[PermissionTypes.MULTI_CONVO]?.USE).toBe(
      roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MULTI_CONVO].USE,
    );
  });

  it('should add MULTI_CONVO permissions to existing roles without them', async () => {
    const partialUserRole = {
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.PROMPTS]:
          roleDefaults[SystemRoles.USER].permissions[PermissionTypes.PROMPTS],
        [PermissionTypes.BOOKMARKS]:
          roleDefaults[SystemRoles.USER].permissions[PermissionTypes.BOOKMARKS],
      },
    };

    await new Role(partialUserRole).save();
    await initializeRoles();

    const userRole = await getRoleByName(SystemRoles.USER);
    expect(userRole.permissions[PermissionTypes.MULTI_CONVO]).toBeDefined();
    expect(userRole.permissions[PermissionTypes.MULTI_CONVO]?.USE).toBeDefined();
  });
});

describe('initializeRoles - SHARE permission preservation', () => {
  beforeEach(async () => {
    await Role.deleteMany({});
  });

  it('preserves a fully-populated USER AGENTS block (SHARE stays true)', async () => {
    await new Role({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.AGENTS]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
          [Permissions.SHARE]: true,
          [Permissions.SHARE_PUBLIC]: false,
        },
      },
    }).save();

    await initializeRoles();

    const userRole = await getRoleByName(SystemRoles.USER);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.SHARE).toBe(true);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.SHARE_PUBLIC).toBe(false);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.USE).toBe(true);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.CREATE).toBe(true);
  });

  it('gives a role stored before SHARE_GROUPS the group sharing its SHARE allowed, once', async () => {
    await new Role({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.AGENTS]: { [Permissions.SHARE]: true },
      },
    }).save();

    await initializeRoles();
    const migrated = await Role.findOne({ name: SystemRoles.USER }).lean();
    expect(migrated?.permissions?.[PermissionTypes.AGENTS]?.SHARE_GROUPS).toBe(true);
    await Role.updateOne(
      { name: SystemRoles.USER },
      { $set: { [`permissions.${PermissionTypes.AGENTS}.${Permissions.SHARE_GROUPS}`]: false } },
    );
    await initializeRoles();

    const userRole = await Role.findOne({ name: SystemRoles.USER }).lean();
    expect(userRole?.permissions?.[PermissionTypes.AGENTS]?.SHARE_GROUPS).toBe(false);
  });

  it('fills missing fields without clobbering a present SHARE:true on USER AGENTS', async () => {
    await new Role({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.AGENTS]: {
          [Permissions.SHARE]: true,
        },
      },
    }).save();

    await initializeRoles();

    const userRole = await getRoleByName(SystemRoles.USER);
    // Present field preserved.
    expect(userRole.permissions[PermissionTypes.AGENTS]?.SHARE).toBe(true);
    // Genuinely-missing fields filled from the USER default.
    expect(userRole.permissions[PermissionTypes.AGENTS]?.USE).toBe(true);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.CREATE).toBe(true);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.SHARE_PUBLIC).toBe(false);
  });

  it('leaves an all-true ADMIN AGENTS block unchanged', async () => {
    await new Role({
      name: SystemRoles.ADMIN,
      permissions: {
        [PermissionTypes.AGENTS]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
          [Permissions.SHARE]: true,
          [Permissions.SHARE_PUBLIC]: true,
        },
      },
    }).save();

    await initializeRoles();

    const adminRole = await getRoleByName(SystemRoles.ADMIN);
    expect(adminRole.permissions[PermissionTypes.AGENTS]).toEqual({
      USE: true,
      CREATE: true,
      SHARE: true,
      SHARE_GROUPS: true,
      SHARE_PUBLIC: true,
    });
  });

  it('documents that hardening alone does not rescue a stripped (empty) block', async () => {
    // An empty block carries no SHARED_GLOBAL to migrate, so the per-field merge fills USER defaults (SHARE:false).
    await new Role({
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.AGENTS]: {},
      },
    }).save();

    await initializeRoles();

    const userRole = await getRoleByName(SystemRoles.USER);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.SHARE).toBe(false);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.USE).toBe(true);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.CREATE).toBe(true);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.SHARE_PUBLIC).toBe(false);
  });

  it('migrates AGENTS.SHARED_GLOBAL:true to SHARE:true and removes SHARED_GLOBAL', async () => {
    // Raw insert keeps the off-schema SHARED_GLOBAL field that strict mode would strip.
    await Role.collection.insertOne({
      name: SystemRoles.USER,
      permissions: { AGENTS: { SHARED_GLOBAL: true } },
    });

    await initializeRoles();

    const doc = await Role.collection.findOne({ name: SystemRoles.USER });
    expect(doc?.permissions.AGENTS.SHARE).toBe(true);
    expect(doc?.permissions.AGENTS.SHARED_GLOBAL).toBeUndefined();
    // Migration maps SHARED_GLOBAL to SHARE only, never SHARE_PUBLIC.
    expect(doc?.permissions.AGENTS.SHARE_PUBLIC).toBe(false);
  });

  it('migrates AGENTS.SHARED_GLOBAL:false to SHARE:false and removes SHARED_GLOBAL', async () => {
    await Role.collection.insertOne({
      name: SystemRoles.USER,
      permissions: { AGENTS: { SHARED_GLOBAL: false } },
    });

    await initializeRoles();

    const doc = await Role.collection.findOne({ name: SystemRoles.USER });
    expect(doc?.permissions.AGENTS.SHARE).toBe(false);
    expect(doc?.permissions.AGENTS.SHARED_GLOBAL).toBeUndefined();
  });

  it('preserves an existing SHARE:false when SHARED_GLOBAL:true is also present', async () => {
    await Role.collection.insertOne({
      name: SystemRoles.USER,
      permissions: { AGENTS: { SHARE: false, SHARED_GLOBAL: true } },
    });

    await initializeRoles();

    const doc = await Role.collection.findOne({ name: SystemRoles.USER });
    expect(doc?.permissions.AGENTS.SHARE).toBe(false);
    expect(doc?.permissions.AGENTS.SHARED_GLOBAL).toBeUndefined();
  });

  it('migrates PROMPTS.SHARED_GLOBAL:true to PROMPTS.SHARE:true', async () => {
    await Role.collection.insertOne({
      name: SystemRoles.USER,
      permissions: { PROMPTS: { SHARED_GLOBAL: true } },
    });

    await initializeRoles();

    const doc = await Role.collection.findOne({ name: SystemRoles.USER });
    expect(doc?.permissions.PROMPTS.SHARE).toBe(true);
    expect(doc?.permissions.PROMPTS.SHARED_GLOBAL).toBeUndefined();
  });

  it('is a no-op on a clean DB with no legacy SHARED_GLOBAL', async () => {
    await initializeRoles();

    const userDoc = await Role.collection.findOne({ name: SystemRoles.USER });
    const adminDoc = await Role.collection.findOne({ name: SystemRoles.ADMIN });
    expect('SHARED_GLOBAL' in (userDoc?.permissions.AGENTS ?? {})).toBe(false);
    expect('SHARED_GLOBAL' in (userDoc?.permissions.PROMPTS ?? {})).toBe(false);
    expect('SHARED_GLOBAL' in (adminDoc?.permissions.AGENTS ?? {})).toBe(false);
    expect('SHARED_GLOBAL' in (adminDoc?.permissions.PROMPTS ?? {})).toBe(false);
  });

  it('keeps the migrated SHARE:true across a second initializeRoles run', async () => {
    await Role.collection.insertOne({
      name: SystemRoles.USER,
      permissions: { AGENTS: { SHARED_GLOBAL: true } },
    });

    await initializeRoles();
    await initializeRoles();

    const doc = await Role.collection.findOne({ name: SystemRoles.USER });
    expect(doc?.permissions.AGENTS.SHARE).toBe(true);
    expect(doc?.permissions.AGENTS.SHARED_GLOBAL).toBeUndefined();
  });
});

describe('createRoleByName', () => {
  it('creates a custom role and caches it', async () => {
    const role = await createRoleByName({ name: 'editor', description: 'Can edit' });

    expect(role.name).toBe('editor');
    expect(role.description).toBe('Can edit');
    expect(mockCache.set).toHaveBeenCalledWith(
      'editor',
      expect.objectContaining({ name: 'editor' }),
    );

    const persisted = await Role.findOne({ name: 'editor' }).lean();
    expect(persisted).toBeTruthy();
  });

  it('trims whitespace from role name', async () => {
    const role = await createRoleByName({ name: '  editor  ' });

    expect(role.name).toBe('editor');
  });

  it('throws when name is empty', async () => {
    await expect(createRoleByName({ name: '' })).rejects.toThrow('Role name is required');
  });

  it('throws when name is whitespace-only', async () => {
    await expect(createRoleByName({ name: '   ' })).rejects.toThrow('Role name is required');
  });

  it('throws when name is undefined', async () => {
    await expect(createRoleByName({})).rejects.toThrow('Role name is required');
  });

  it('throws for reserved system role names', async () => {
    await expect(createRoleByName({ name: SystemRoles.ADMIN })).rejects.toThrow(
      /reserved system name/,
    );
    await expect(createRoleByName({ name: SystemRoles.USER })).rejects.toThrow(
      /reserved system name/,
    );
  });

  it('throws when role already exists', async () => {
    await createRoleByName({ name: 'editor' });

    await expect(createRoleByName({ name: 'editor' })).rejects.toThrow(/already exists/);
  });
});

/** Runs `around` in place of the role delete's execution, so a test can land writes on either
 * side of the delete; `remove` performs it. */
function aroundRoleDelete(around: (remove: () => Promise<unknown>) => Promise<unknown>) {
  const real = Role.findOneAndDelete.bind(Role);
  return jest.spyOn(Role, 'findOneAndDelete').mockImplementationOnce(((
    filter: mongoose.QueryFilter<IRole>,
  ) => {
    const query = real(filter);
    const exec = query.exec.bind(query);
    query.exec = (() => around(exec)) as typeof query.exec;
    return query;
  }) as unknown as typeof Role.findOneAndDelete);
}

describe('deleteRoleByName', () => {
  it('deletes a custom role and reassigns users to USER', async () => {
    await createRoleByName({ name: 'editor' });
    await User.create([
      { name: 'Alice', email: 'alice@test.com', role: 'editor', username: 'alice' },
      { name: 'Bob', email: 'bob@test.com', role: 'editor', username: 'bob' },
      { name: 'Carol', email: 'carol@test.com', role: SystemRoles.USER, username: 'carol' },
    ]);

    const deleted = await deleteRoleByName('editor');

    expect(deleted).toBeTruthy();
    expect(deleted!.role.name).toBe('editor');

    const alice = await User.findOne({ email: 'alice@test.com' }).lean();
    const bob = await User.findOne({ email: 'bob@test.com' }).lean();
    const carol = await User.findOne({ email: 'carol@test.com' }).lean();
    expect(alice!.role).toBe(SystemRoles.USER);
    expect(bob!.role).toBe(SystemRoles.USER);
    expect(carol!.role).toBe(SystemRoles.USER);
    expect([...deleted!.reassignedUserIds].sort()).toEqual(
      [alice!._id.toString(), bob!._id.toString()].sort(),
    );
  });

  it('reports exactly the members its write moved when other writes land mid-delete', async () => {
    /** The app filters strictly; the reassignment tag must still be matched. */
    const strictQuery = mongoose.get('strictQuery');
    mongoose.set('strictQuery', true);
    await createRoleByName({ name: 'editor' });
    const [alice, bob] = await User.create([
      { name: 'Alice', email: 'alice@test.com', role: 'editor', username: 'alice' },
      { name: 'Bob', email: 'bob@test.com', role: 'editor', username: 'bob' },
    ]);
    let eveId = '';
    let first = true;
    const realUpdateMany = User.updateMany.bind(User);
    const spy = jest.spyOn(User, 'updateMany').mockImplementation(((
      filter: mongoose.QueryFilter<IUser>,
      update: mongoose.UpdateQuery<IUser>,
      options: mongoose.mongo.UpdateOptions & mongoose.MongooseUpdateQueryOptions<IUser>,
    ) =>
      (async () => {
        if (!first) {
          return realUpdateMany(filter, update, options);
        }
        first = false;
        /** Between the member read and the write: another request moves Bob to USER (not this
         * deletion's move) and Eve joins (picked up by the next pass). */
        await User.updateOne({ _id: bob._id }, { $set: { role: SystemRoles.USER } });
        const eve = await User.create({
          name: 'Eve',
          email: 'eve@test.com',
          role: 'editor',
          username: 'eve',
        });
        eveId = eve._id.toString();
        const result = await realUpdateMany(filter, update, options);
        /** After the write and before its read-back: an unrelated update lands on Alice. */
        await User.updateOne({ _id: alice._id }, { $set: { name: 'Alice Renamed' } });
        return result;
      })()) as unknown as typeof User.updateMany);

    try {
      const deleted = await deleteRoleByName('editor');

      expect([...deleted!.reassignedUserIds].sort()).toEqual([alice._id.toString(), eveId].sort());
    } finally {
      spy.mockRestore();
      mongoose.set('strictQuery', strictQuery);
    }
    expect((await User.findById(bob._id).lean())!.role).toBe(SystemRoles.USER);
    expect((await User.findById(eveId).lean())!.role).toBe(SystemRoles.USER);
    expect(await User.collection.countDocuments({ _roleReassignment: { $exists: true } })).toBe(0);
  });

  it('keeps the members it moved when an overlapping deletion moves them again before the read-back', async () => {
    const strictQuery = mongoose.get('strictQuery');
    mongoose.set('strictQuery', true);
    await createRoleByName({ name: 'editor' });
    const [alice, bob] = await User.create([
      { name: 'Alice', email: 'alice@test.com', role: 'editor', username: 'alice' },
      { name: 'Bob', email: 'bob@test.com', role: 'editor', username: 'bob' },
    ]);
    let first = true;
    let overlapping: Awaited<ReturnType<typeof deleteRoleByName>> = null;
    const realUpdateMany = User.updateMany.bind(User);
    const spy = jest.spyOn(User, 'updateMany').mockImplementation(((
      filter: mongoose.QueryFilter<IUser>,
      update: mongoose.UpdateQuery<IUser>,
      options: mongoose.mongo.UpdateOptions & mongoose.MongooseUpdateQueryOptions<IUser>,
    ) =>
      (async () => {
        if (!first) {
          return realUpdateMany(filter, update, options);
        }
        first = false;
        /** Bob leaves before the write, so this batch must read its tag back. */
        await User.updateOne({ _id: bob._id }, { $set: { role: SystemRoles.USER } });
        const result = await realUpdateMany(filter, update, options);
        /** Before the read-back: Alice is added back and an overlapping deletion moves her. */
        await User.updateOne({ _id: alice._id }, { $set: { role: 'editor' } });
        overlapping = await deleteRoleByName('editor');
        return result;
      })()) as unknown as typeof User.updateMany);

    let caught: unknown;
    try {
      await deleteRoleByName('editor');
    } catch (error) {
      caught = error;
    } finally {
      spy.mockRestore();
      mongoose.set('strictQuery', strictQuery);
    }

    expect(caught).toBeInstanceOf(RoleDeletionError);
    expect((caught as RoleDeletionError).reason).toBe('deleted_elsewhere');
    expect((caught as RoleDeletionError).reassignedUserIds).toEqual([alice._id.toString()]);
    expect(overlapping!.reassignedUserIds).toEqual([alice._id.toString()]);
    expect(await User.collection.countDocuments({ _roleReassignment: { $exists: true } })).toBe(0);
  });

  it('reports an account re-added to the role between passes once', async () => {
    await createRoleByName({ name: 'editor' });
    const alice = await User.create({
      name: 'Alice',
      email: 'alice@test.com',
      role: 'editor',
      username: 'alice',
    });
    let readded = false;
    const realUpdateMany = User.updateMany.bind(User);
    const spy = jest.spyOn(User, 'updateMany').mockImplementation(((
      filter: mongoose.QueryFilter<IUser>,
      update: mongoose.UpdateQuery<IUser>,
      options: mongoose.mongo.UpdateOptions & mongoose.MongooseUpdateQueryOptions<IUser>,
    ) =>
      (async () => {
        const result = await realUpdateMany(filter, update, options);
        if (
          !readded &&
          (update as { $set?: Record<string, unknown> }).$set?.role === SystemRoles.USER
        ) {
          /** An administrator adds Alice back before the next pass. */
          readded = true;
          await User.updateOne({ _id: alice._id }, { $set: { role: 'editor' } });
        }
        return result;
      })()) as unknown as typeof User.updateMany);

    let deleted: Awaited<ReturnType<typeof deleteRoleByName>>;
    try {
      deleted = await deleteRoleByName('editor');
    } finally {
      spy.mockRestore();
    }

    expect(deleted!.reassignedUserIds).toEqual([alice._id.toString()]);
    expect((await User.findById(alice._id).lean())!.role).toBe(SystemRoles.USER);
  });

  it('keeps the role and reports who it moved when members keep joining after every pass', async () => {
    await createRoleByName({ name: 'editor' });
    await User.create({
      name: 'Alice',
      email: 'alice@test.com',
      role: 'editor',
      username: 'alice',
    });
    let joined = 0;
    const realUpdateMany = User.updateMany.bind(User);
    const spy = jest.spyOn(User, 'updateMany').mockImplementation(((
      filter: mongoose.QueryFilter<IUser>,
      update: mongoose.UpdateQuery<IUser>,
      options: mongoose.mongo.UpdateOptions & mongoose.MongooseUpdateQueryOptions<IUser>,
    ) =>
      (async () => {
        const result = await realUpdateMany(filter, update, options);
        if ((update as { $set?: Record<string, unknown> }).$set?.role === SystemRoles.USER) {
          /** Another member joins after every reassignment write. */
          joined++;
          await User.create({
            name: `Late ${joined}`,
            email: `late${joined}@test.com`,
            role: 'editor',
            username: `late${joined}`,
          });
        }
        return result;
      })()) as unknown as typeof User.updateMany);

    let caught: unknown;
    try {
      await deleteRoleByName('editor');
    } catch (error) {
      caught = error;
    } finally {
      spy.mockRestore();
    }

    expect(caught).toBeInstanceOf(RoleDeletionError);
    const moved = (caught as RoleDeletionError).reassignedUserIds;
    expect(moved).toHaveLength(joined);
    expect(await User.countDocuments({ _id: { $in: moved }, role: SystemRoles.USER })).toBe(
      moved.length,
    );
    expect(await Role.exists({ name: 'editor' })).toBeTruthy();
  });

  it('reports the members a write moved when it commits but its acknowledgement is lost', async () => {
    await createRoleByName({ name: 'editor' });
    const alice = await User.create({
      name: 'Alice',
      email: 'alice@test.com',
      role: 'editor',
      username: 'alice',
    });
    const realUpdateMany = User.updateMany.bind(User);
    const spy = jest.spyOn(User, 'updateMany').mockImplementation(((
      filter: mongoose.QueryFilter<IUser>,
      update: mongoose.UpdateQuery<IUser>,
      options: mongoose.mongo.UpdateOptions & mongoose.MongooseUpdateQueryOptions<IUser>,
    ) =>
      (async () => {
        const result = await realUpdateMany(filter, update, options);
        if ((update as { $set?: Record<string, unknown> }).$set?.role === SystemRoles.USER) {
          throw new Error('acknowledgement lost');
        }
        return result;
      })()) as unknown as typeof User.updateMany);

    let caught: unknown;
    try {
      await deleteRoleByName('editor');
    } catch (error) {
      caught = error;
    } finally {
      spy.mockRestore();
    }

    expect(caught).toBeInstanceOf(RoleDeletionError);
    expect((caught as RoleDeletionError).reassignedUserIds).toEqual([alice._id.toString()]);
    expect(await Role.exists({ name: 'editor' })).toBeTruthy();
    expect(await User.collection.countDocuments({ _roleReassignment: { $exists: true } })).toBe(0);
  });

  it('reports the members it moved when another deletion removes the role first', async () => {
    await createRoleByName({ name: 'editor' });
    const alice = await User.create({
      name: 'Alice',
      email: 'alice@test.com',
      role: 'editor',
      username: 'alice',
    });
    const realUpdateMany = User.updateMany.bind(User);
    const spy = jest.spyOn(User, 'updateMany').mockImplementation(((
      filter: mongoose.QueryFilter<IUser>,
      update: mongoose.UpdateQuery<IUser>,
      options: mongoose.mongo.UpdateOptions & mongoose.MongooseUpdateQueryOptions<IUser>,
    ) =>
      (async () => {
        const result = await realUpdateMany(filter, update, options);
        if ((update as { $set?: Record<string, unknown> }).$set?.role === SystemRoles.USER) {
          /** A concurrent deletion removes the role between the reassignment and the delete. */
          await Role.deleteOne({ name: 'editor' });
        }
        return result;
      })()) as unknown as typeof User.updateMany);

    let caught: unknown;
    try {
      await deleteRoleByName('editor');
    } catch (error) {
      caught = error;
    } finally {
      spy.mockRestore();
    }

    expect(caught).toBeInstanceOf(RoleDeletionError);
    expect((caught as RoleDeletionError).reassignedUserIds).toEqual([alice._id.toString()]);
  });

  it.each([
    ['given', true],
    ['resolved', false],
  ])(
    '@scenario:recreated-role-members-survive-deletion never moves the members of a role recreated mid-delete (id %s)',
    async (_label, withId) => {
      const original = await createRoleByName({ name: 'editor' });
      const alice = await User.create({
        name: 'Alice',
        email: 'alice@test.com',
        role: 'editor',
        username: 'alice',
      });
      let danaId = '';
      const realUpdateMany = User.updateMany.bind(User);
      const spy = jest.spyOn(User, 'updateMany').mockImplementation(((
        filter: mongoose.QueryFilter<IUser>,
        update: mongoose.UpdateQuery<IUser>,
        options: mongoose.mongo.UpdateOptions & mongoose.MongooseUpdateQueryOptions<IUser>,
      ) =>
        (async () => {
          const result = await realUpdateMany(filter, update, options);
          if ((update as { $set?: Record<string, unknown> }).$set?.role === SystemRoles.USER) {
            /** After the first pass: the role is deleted, recreated, and given a new member. */
            await Role.deleteOne({ _id: original._id });
            await createRoleByName({ name: 'editor' });
            const dana = await User.create({
              name: 'Dana',
              email: 'dana@test.com',
              role: 'editor',
              username: 'dana',
            });
            danaId = dana._id.toString();
          }
          return result;
        })()) as unknown as typeof User.updateMany);

      let caught: unknown;
      try {
        await deleteRoleByName('editor', withId ? { id: String(original._id) } : undefined);
      } catch (error) {
        caught = error;
      } finally {
        spy.mockRestore();
      }

      expect(caught).toBeInstanceOf(RoleDeletionError);
      expect((caught as RoleDeletionError).reason).toBe('deleted_elsewhere');
      expect((caught as RoleDeletionError).reassignedUserIds).toEqual([alice._id.toString()]);
      expect((await User.findById(danaId).lean())!.role).toBe('editor');
      expect(await Role.exists({ name: 'editor' })).toBeTruthy();
    },
  );

  it('checks the role identity before every batch of a large role', async () => {
    const original = await createRoleByName({ name: 'editor' });
    await User.insertMany(
      Array.from({ length: 1001 }, (_, i) => ({
        name: `Member ${i}`,
        email: `member${i}@test.com`,
        username: `member${i}`,
        role: 'editor',
      })),
    );
    let writes = 0;
    const realUpdateMany = User.updateMany.bind(User);
    const spy = jest.spyOn(User, 'updateMany').mockImplementation(((
      filter: mongoose.QueryFilter<IUser>,
      update: mongoose.UpdateQuery<IUser>,
      options: mongoose.mongo.UpdateOptions & mongoose.MongooseUpdateQueryOptions<IUser>,
    ) =>
      (async () => {
        const result = await realUpdateMany(filter, update, options);
        if (
          (update as { $set?: Record<string, unknown> }).$set?.role === SystemRoles.USER &&
          writes++ === 0
        ) {
          /** After the first batch: the role is deleted and recreated under the same name, so
           * the accounts still holding the name now belong to the replacement. */
          await Role.deleteOne({ _id: original._id });
          await createRoleByName({ name: 'editor' });
        }
        return result;
      })()) as unknown as typeof User.updateMany);

    let caught: unknown;
    try {
      await deleteRoleByName('editor', { id: String(original._id) });
    } catch (error) {
      caught = error;
    } finally {
      spy.mockRestore();
    }

    expect(caught).toBeInstanceOf(RoleDeletionError);
    expect((caught as RoleDeletionError).reason).toBe('deleted_elsewhere');
    expect((caught as RoleDeletionError).reassignedUserIds).toHaveLength(1000);
    expect(await User.countDocuments({ role: 'editor' })).toBe(1);
  });

  it('reports the members it moved and evicts caches when the role delete rejects', async () => {
    process.env.AUTH_USER_CACHE_MODE = 'on';
    await createRoleByName({ name: 'editor' });
    const alice = await User.create({
      name: 'Alice',
      email: 'alice@test.com',
      role: 'editor',
      username: 'alice',
    });
    const aliceIndex = `${AUTH_USER_DOC_BY_ID_PREFIX}:${alice._id.toString()}`;
    mockCache.get.mockImplementation(async (key: string) =>
      key === aliceIndex ? ['auth-cache-alice'] : undefined,
    );
    mockCache.set.mockClear();
    const spy = jest.spyOn(Role, 'findOneAndDelete').mockImplementationOnce((() => {
      throw new Error('acknowledgement lost');
    }) as unknown as typeof Role.findOneAndDelete);

    let caught: unknown;
    try {
      await deleteRoleByName('editor');
    } catch (error) {
      caught = error;
    } finally {
      spy.mockRestore();
    }

    expect(caught).toBeInstanceOf(RoleDeletionError);
    expect((caught as RoleDeletionError).reason).toBe('delete_failed');
    expect((caught as RoleDeletionError).reassignedUserIds).toEqual([alice._id.toString()]);
    expect(mockCache.delete).toHaveBeenCalledWith('auth-cache-alice');
    expect(mockCache.set).toHaveBeenCalledWith('editor', null);
  });

  it('a retry after a failed delete moves and reports only the members still on the role', async () => {
    await createRoleByName({ name: 'editor' });
    const alice = await User.create({
      name: 'Alice',
      email: 'alice@test.com',
      role: 'editor',
      username: 'alice',
    });
    const spy = jest.spyOn(Role, 'findOneAndDelete').mockImplementationOnce((() => {
      throw new Error('db down');
    }) as unknown as typeof Role.findOneAndDelete);
    await expect(deleteRoleByName('editor')).rejects.toBeInstanceOf(RoleDeletionError);
    spy.mockRestore();
    const bob = await User.create({
      name: 'Bob',
      email: 'bob@test.com',
      role: 'editor',
      username: 'bob',
    });

    const retried = await deleteRoleByName('editor');

    expect(retried!.reassignedUserIds).toEqual([bob._id.toString()]);
    expect((await User.findById(alice._id).lean())!.role).toBe(SystemRoles.USER);
    expect(await Role.exists({ name: 'editor' })).toBeNull();
  });

  async function createEve() {
    return User.create({
      name: 'Eve',
      email: 'eve@test.com',
      role: SystemRoles.USER,
      username: 'eve',
    });
  }

  it('moves and reports a member assigned after its last member read, evicting their cache', async () => {
    process.env.AUTH_USER_CACHE_MODE = 'on';
    await createRoleByName({ name: 'editor' });
    const eve = await createEve();
    const eveIndex = `${AUTH_USER_DOC_BY_ID_PREFIX}:${eve._id.toString()}`;
    mockCache.get.mockImplementation(async (key: string) =>
      key === eveIndex ? ['auth-cache-eve'] : undefined,
    );
    /** An administrator adds Eve once the deletion read no members left, before the delete. */
    const spy = aroundRoleDelete(async (remove) => {
      await User.updateOne({ _id: eve._id }, { $set: { role: 'editor' } });
      return remove();
    });

    let deleted: Awaited<ReturnType<typeof deleteRoleByName>>;
    try {
      deleted = await deleteRoleByName('editor');
    } finally {
      spy.mockRestore();
    }

    expect(deleted!.reassignedUserIds).toEqual([eve._id.toString()]);
    expect((await User.findById(eve._id).lean())!.role).toBe(SystemRoles.USER);
    expect(mockCache.delete).toHaveBeenCalledWith('auth-cache-eve');
    expect(await Role.exists({ name: 'editor' })).toBeNull();
  });

  it('moves and reports a late member when the delete commits but its acknowledgement is lost', async () => {
    await createRoleByName({ name: 'editor' });
    const eve = await createEve();
    const spy = aroundRoleDelete(async (remove) => {
      await User.updateOne({ _id: eve._id }, { $set: { role: 'editor' } });
      await remove();
      throw new Error('acknowledgement lost');
    });

    let caught: unknown;
    try {
      await deleteRoleByName('editor');
    } catch (error) {
      caught = error;
    } finally {
      spy.mockRestore();
    }

    expect(caught).toBeInstanceOf(RoleDeletionError);
    expect((caught as RoleDeletionError).reason).toBe('delete_failed');
    expect((caught as RoleDeletionError).reassignedUserIds).toEqual([eve._id.toString()]);
    expect((await User.findById(eve._id).lean())!.role).toBe(SystemRoles.USER);
    expect(await Role.exists({ name: 'editor' })).toBeNull();
  });

  it('leaves the members of a role recreated under the name right after the delete', async () => {
    await createRoleByName({ name: 'editor' });
    let danaId = '';
    const spy = aroundRoleDelete(async (remove) => {
      const removed = await remove();
      await createRoleByName({ name: 'editor' });
      const dana = await User.create({
        name: 'Dana',
        email: 'dana@test.com',
        role: 'editor',
        username: 'dana',
      });
      danaId = dana._id.toString();
      return removed;
    });

    let deleted: Awaited<ReturnType<typeof deleteRoleByName>>;
    try {
      deleted = await deleteRoleByName('editor');
    } finally {
      spy.mockRestore();
    }

    expect(deleted!.reassignedUserIds).toEqual([]);
    expect((await User.findById(danaId).lean())!.role).toBe('editor');
    expect(await Role.exists({ name: 'editor' })).toBeTruthy();
  });

  it('throws late_reassignment_failed after the delete commits when moving a late member fails', async () => {
    await createRoleByName({ name: 'editor' });
    const eve = await createEve();
    const deleteSpy = aroundRoleDelete(async (remove) => {
      await User.updateOne({ _id: eve._id }, { $set: { role: 'editor' } });
      return remove();
    });
    const realUpdateMany = User.updateMany.bind(User);
    const updateSpy = jest.spyOn(User, 'updateMany').mockImplementation(((
      filter: mongoose.QueryFilter<IUser>,
      update: mongoose.UpdateQuery<IUser>,
      options: mongoose.mongo.UpdateOptions & mongoose.MongooseUpdateQueryOptions<IUser>,
    ) => {
      if ((update as { $set?: Record<string, unknown> }).$set?.role === SystemRoles.USER) {
        throw new Error('database unreachable');
      }
      return realUpdateMany(filter, update, options);
    }) as unknown as typeof User.updateMany);

    let caught: unknown;
    try {
      await deleteRoleByName('editor');
    } catch (error) {
      caught = error;
    } finally {
      deleteSpy.mockRestore();
      updateSpy.mockRestore();
    }

    expect(caught).toBeInstanceOf(RoleDeletionError);
    expect((caught as RoleDeletionError).reason).toBe('late_reassignment_failed');
    expect((caught as RoleDeletionError).reassignedUserIds).toEqual([]);
    expect(((caught as RoleDeletionError).cause as Error).message).toBe('database unreachable');
    expect(await Role.exists({ name: 'editor' })).toBeNull();
    expect((await User.findById(eve._id).lean())!.role).toBe('editor');
  });

  it('keeps the reassignment tag as evidence when the write and its recovery read both fail', async () => {
    await createRoleByName({ name: 'editor' });
    const alice = await User.create({
      name: 'Alice',
      email: 'alice@test.com',
      role: 'editor',
      username: 'alice',
    });
    const realUpdateMany = User.updateMany.bind(User);
    const updateSpy = jest.spyOn(User, 'updateMany').mockImplementation(((
      filter: mongoose.QueryFilter<IUser>,
      update: mongoose.UpdateQuery<IUser>,
      options: mongoose.mongo.UpdateOptions & mongoose.MongooseUpdateQueryOptions<IUser>,
    ) =>
      (async () => {
        const result = await realUpdateMany(filter, update, options);
        if ((update as { $set?: Record<string, unknown> }).$set?.role === SystemRoles.USER) {
          throw new Error('acknowledgement lost');
        }
        return result;
      })()) as unknown as typeof User.updateMany);
    const realFind = User.find.bind(User);
    const findSpy = jest.spyOn(User, 'find').mockImplementation(((
      filter: mongoose.QueryFilter<IUser>,
      ...rest: unknown[]
    ) => {
      if (filter && '_roleReassignment' in filter) {
        throw new Error('database unreachable');
      }
      return (realFind as (...args: unknown[]) => unknown)(filter, ...rest);
    }) as unknown as typeof User.find);

    try {
      await expect(deleteRoleByName('editor')).rejects.toBeInstanceOf(RoleDeletionError);
    } finally {
      updateSpy.mockRestore();
      findSpy.mockRestore();
    }

    const stored = await User.collection.findOne({ _id: alice._id });
    expect(stored?.role).toBe(SystemRoles.USER);
    expect(stored?._roleReassignment).toBeDefined();
    expect(await Role.exists({ name: 'editor' })).toBeTruthy();
  });

  it('leaves a role recreated under the same name when the expected id no longer matches', async () => {
    const original = await createRoleByName({ name: 'editor' });
    await Role.deleteOne({ name: 'editor' });
    await createRoleByName({ name: 'editor' });
    await User.create({ name: 'Dana', email: 'dana@test.com', role: 'editor', username: 'dana' });

    const result = await deleteRoleByName('editor', { id: String(original._id) });

    expect(result).toBeNull();
    expect(await Role.exists({ name: 'editor' })).toBeTruthy();
    const dana = await User.findOne({ email: 'dana@test.com' }).lean();
    expect(dana!.role).toBe('editor');
  });

  it('deletes the role when the expected id matches', async () => {
    const created = await createRoleByName({ name: 'editor' });

    const result = await deleteRoleByName('editor', { id: String(created._id) });

    expect(result?.role.name).toBe('editor');
    expect(await Role.exists({ name: 'editor' })).toBeNull();
  });

  it('returns null when role does not exist', async () => {
    const result = await deleteRoleByName('nonexistent');
    expect(result).toBeNull();
  });

  it('throws for system roles', async () => {
    await expect(deleteRoleByName(SystemRoles.ADMIN)).rejects.toThrow(/Cannot delete system role/);
    await expect(deleteRoleByName(SystemRoles.USER)).rejects.toThrow(/Cannot delete system role/);
  });

  it('sets cache entry to null after deletion', async () => {
    await createRoleByName({ name: 'editor' });
    mockCache.set.mockClear();

    await deleteRoleByName('editor');

    expect(mockCache.set).toHaveBeenCalledWith('editor', null);
  });

  it('returns null and invalidates cache when role does not exist', async () => {
    mockCache.set.mockClear();

    const result = await deleteRoleByName('nonexistent');

    expect(result).toBeNull();
    expect(mockCache.set).toHaveBeenCalledWith('nonexistent', null);
  });

  it('invalidates cached auth user documents for reassigned users', async () => {
    process.env.AUTH_USER_CACHE_MODE = 'on';
    await createRoleByName({ name: 'editor' });
    const [alice, bob] = await User.create([
      { name: 'Alice', email: 'alice@test.com', role: 'editor', username: 'alice' },
      { name: 'Bob', email: 'bob@test.com', role: 'editor', username: 'bob' },
    ]);
    mockCache.get.mockImplementation((key: string) => {
      if (key === `${AUTH_USER_DOC_BY_ID_PREFIX}:${alice._id.toString()}`) {
        return Promise.resolve(['auth-cache-alice']);
      }
      if (key === `${AUTH_USER_DOC_BY_ID_PREFIX}:${bob._id.toString()}`) {
        return Promise.resolve(['auth-cache-bob']);
      }
      return Promise.resolve(undefined);
    });

    await deleteRoleByName('editor');

    expect(mockGetCache).toHaveBeenCalledWith(CacheKeys.AUTH_USER_DOC);
    expect(mockCache.delete).toHaveBeenCalledWith('auth-cache-alice');
    expect(mockCache.delete).toHaveBeenCalledWith(
      `${AUTH_USER_DOC_BY_ID_PREFIX}:${alice._id.toString()}`,
    );
    expect(mockCache.delete).toHaveBeenCalledWith('auth-cache-bob');
    expect(mockCache.delete).toHaveBeenCalledWith(
      `${AUTH_USER_DOC_BY_ID_PREFIX}:${bob._id.toString()}`,
    );
  });
});

describe('updateRoleByName - cache on rename', () => {
  it('invalidates old key and populates new key on rename', async () => {
    await createRoleByName({ name: 'editor', description: 'Can edit' });
    mockCache.set.mockClear();

    const updated = await updateRoleByName('editor', { name: 'senior-editor' });

    expect(updated.name).toBe('senior-editor');
    expect(mockCache.set).toHaveBeenCalledWith('editor', null);
    expect(mockCache.set).toHaveBeenCalledWith(
      'senior-editor',
      expect.objectContaining({ name: 'senior-editor' }),
    );
  });

  it('writes same key when name unchanged', async () => {
    await createRoleByName({ name: 'editor' });
    mockCache.set.mockClear();

    await updateRoleByName('editor', { description: 'Updated desc' });

    expect(mockCache.set).toHaveBeenCalledWith(
      'editor',
      expect.objectContaining({ name: 'editor', description: 'Updated desc' }),
    );
    expect(mockCache.set).toHaveBeenCalledTimes(1);
  });
});

describe('setRolePermissions', () => {
  it('checks expected flags where a legacy role still stores the type at the top level', async () => {
    await Role.collection.insertOne({
      name: 'legacy-share',
      permissions: { [PermissionTypes.PEOPLE_PICKER]: { [Permissions.VIEW_USERS]: true } },
      [PermissionTypes.PROMPTS]: { [Permissions.SHARE]: false },
    });

    const kept = await setRolePermissions(
      'legacy-share',
      PermissionTypes.PEOPLE_PICKER,
      { [Permissions.VIEW_USERS]: false },
      { expected: { [`${PermissionTypes.PROMPTS}.${Permissions.SHARE}`]: false } },
    );
    const raced = await setRolePermissions(
      'legacy-share',
      PermissionTypes.PEOPLE_PICKER,
      { [Permissions.VIEW_USERS]: true },
      { expected: { [`${PermissionTypes.PROMPTS}.${Permissions.SHARE}`]: true } },
    );

    expect(kept?.permissions?.[PermissionTypes.PEOPLE_PICKER]?.VIEW_USERS).toBe(false);
    expect(raced).toBeNull();
  });

  it('keeps concurrent updates to different permission types of the same role', async () => {
    await createRoleByName({
      name: 'editor',
      permissions: {
        [PermissionTypes.PROMPTS]: { [Permissions.USE]: true, [Permissions.CREATE]: true },
        [PermissionTypes.AGENTS]: { [Permissions.USE]: true, [Permissions.CREATE]: true },
      },
    });

    await Promise.all([
      setRolePermissions('editor', PermissionTypes.PROMPTS, { [Permissions.CREATE]: false }),
      setRolePermissions('editor', PermissionTypes.AGENTS, { [Permissions.USE]: false }),
    ]);

    const stored = await Role.findOne({ name: 'editor' }).lean();
    expect(stored?.permissions?.[PermissionTypes.PROMPTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: false,
    });
    expect(stored?.permissions?.[PermissionTypes.AGENTS]).toEqual({
      [Permissions.USE]: false,
      [Permissions.CREATE]: true,
    });
  });

  it('keeps concurrent flag updates of a type seeded from legacy top-level flags', async () => {
    const legacy = { [Permissions.USE]: true, [Permissions.CREATE]: true };
    await Role.collection.insertOne({
      name: 'editor',
      permissions: {},
      [PermissionTypes.PROMPTS]: legacy,
    });

    await Promise.all([
      setRolePermissions(
        'editor',
        PermissionTypes.PROMPTS,
        { [Permissions.CREATE]: false },
        { seed: legacy },
      ),
      setRolePermissions(
        'editor',
        PermissionTypes.PROMPTS,
        { [Permissions.USE]: false },
        { seed: legacy },
      ),
    ]);

    const stored = await Role.findOne({ name: 'editor' }).lean();
    expect(stored?.permissions?.[PermissionTypes.PROMPTS]).toEqual({
      [Permissions.USE]: false,
      [Permissions.CREATE]: false,
    });
  });

  it('returns the updated role and invalidates the cached one', async () => {
    await createRoleByName({ name: 'editor' });
    mockCache.set.mockClear();

    const updated = await setRolePermissions('editor', PermissionTypes.PROMPTS, {
      [Permissions.USE]: true,
    });

    expect(updated?.permissions?.[PermissionTypes.PROMPTS]).toEqual({ [Permissions.USE]: true });
    expect(mockCache.set).toHaveBeenCalledWith('editor', null);
    expect(mockCache.set).toHaveBeenCalledTimes(1);
  });

  it('returns null when no role matches the name or the id', async () => {
    const role = await createRoleByName({ name: 'editor' });

    const missing = await setRolePermissions('ghost', PermissionTypes.PROMPTS, {
      [Permissions.USE]: true,
    });
    const otherId = await setRolePermissions(
      'editor',
      PermissionTypes.PROMPTS,
      { [Permissions.USE]: true },
      { id: new mongoose.Types.ObjectId().toString() },
    );
    const sameId = await setRolePermissions(
      'editor',
      PermissionTypes.PROMPTS,
      { [Permissions.USE]: true },
      { id: String(role._id) },
    );

    expect(missing).toBeNull();
    expect(otherId).toBeNull();
    expect(sameId?.permissions?.[PermissionTypes.PROMPTS]).toEqual({ [Permissions.USE]: true });
    expect(await Role.countDocuments({ name: 'ghost' })).toBe(0);
  });

  it('returns the stored role unchanged when no flag is given', async () => {
    await createRoleByName({
      name: 'editor',
      permissions: { [PermissionTypes.PROMPTS]: { [Permissions.USE]: true } },
    });

    const role = await setRolePermissions('editor', PermissionTypes.PROMPTS, {});

    expect(role?.permissions?.[PermissionTypes.PROMPTS]).toEqual({ [Permissions.USE]: true });
    expect(await setRolePermissions('ghost', PermissionTypes.PROMPTS, {})).toBeNull();
  });
});

describe('markRoleMigration', () => {
  it('records a migration once and invalidates the cached role', async () => {
    await createRoleByName({ name: 'editor' });
    mockCache.set.mockClear();

    expect(await markRoleMigration('editor', 'first')).toBe(true);
    expect(await markRoleMigration('editor', 'first')).toBe(true);
    expect(await markRoleMigration('editor', 'second')).toBe(true);

    const stored = await Role.findOne({ name: 'editor' }).lean();
    expect(stored?.migrations).toEqual(['first', 'second']);
    expect(mockCache.set).toHaveBeenCalledWith('editor', null);
  });

  it('records it only while the stored flags hold the expected values', async () => {
    await createRoleByName({
      name: 'editor',
      permissions: { [PermissionTypes.MCP_SERVERS]: { [Permissions.CREATE]: true } },
    });
    const expected = { [PermissionTypes.MCP_SERVERS]: { [Permissions.CREATE]: false } };

    expect(await markRoleMigration('editor', 'fix', { expected })).toBe(false);
    expect((await Role.findOne({ name: 'editor' }).lean())?.migrations).toBeUndefined();

    await setRolePermissions('editor', PermissionTypes.MCP_SERVERS, {
      [Permissions.CREATE]: false,
    });
    expect(await markRoleMigration('editor', 'fix', { expected })).toBe(true);
    expect((await Role.findOne({ name: 'editor' }).lean())?.migrations).toEqual(['fix']);
  });

  it('returns false when no role matches the name or the id', async () => {
    await createRoleByName({ name: 'editor' });

    expect(await markRoleMigration('ghost', 'fix')).toBe(false);
    expect(
      await markRoleMigration('editor', 'fix', { id: new mongoose.Types.ObjectId().toString() }),
    ).toBe(false);
    expect((await Role.findOne({ name: 'editor' }).lean())?.migrations).toBeUndefined();
  });

  it('records a migration when the methods were created without a role cache', async () => {
    await createRoleByName({ name: 'editor' });
    const { markRoleMigration: mark } = createRoleMethods(mongoose);

    expect(await mark('editor', 'fix')).toBe(true);
    expect((await Role.findOne({ name: 'editor' }).lean())?.migrations).toEqual(['fix']);
  });

  it('refuses to run without a tenant context under strict isolation', async () => {
    await createRoleByName({ name: 'editor' });
    process.env.TENANT_ISOLATION_STRICT = 'true';
    _resetStrictCache();

    try {
      await expect(markRoleMigration('editor', 'fix')).rejects.toThrow(
        'markRoleMigration attempted without tenant context',
      );
    } finally {
      delete process.env.TENANT_ISOLATION_STRICT;
      _resetStrictCache();
    }
    expect((await Role.findOne({ name: 'editor' }).lean())?.migrations).toBeUndefined();
  });

  it('stores migration names as strings', async () => {
    await Role.create({ name: 'editor', migrations: [1] as unknown as string[] });

    expect((await Role.collection.findOne({ name: 'editor' }))?.migrations).toEqual(['1']);
  });
});

describe('listUsersByRole', () => {
  it('returns users matching the role', async () => {
    await User.create([
      { name: 'Alice', email: 'alice@test.com', role: 'editor', username: 'alice' },
      { name: 'Bob', email: 'bob@test.com', role: 'editor', username: 'bob' },
      { name: 'Carol', email: 'carol@test.com', role: SystemRoles.USER, username: 'carol' },
    ]);

    const users = await listUsersByRole('editor');

    expect(users).toHaveLength(2);
    const names = users.map((u) => u.name).sort();
    expect(names).toEqual(['Alice', 'Bob']);
  });

  it('returns empty array when no users have the role', async () => {
    const users = await listUsersByRole('nonexistent');
    expect(users).toEqual([]);
  });

  it('respects limit and offset for pagination', async () => {
    await User.create([
      { name: 'Alice', email: 'a@test.com', role: 'editor', username: 'a' },
      { name: 'Bob', email: 'b@test.com', role: 'editor', username: 'b' },
      { name: 'Carol', email: 'c@test.com', role: 'editor', username: 'c' },
      { name: 'Dave', email: 'd@test.com', role: 'editor', username: 'd' },
      { name: 'Eve', email: 'e@test.com', role: 'editor', username: 'e' },
    ]);

    const page1 = await listUsersByRole('editor', { limit: 2, offset: 0 });
    const page2 = await listUsersByRole('editor', { limit: 2, offset: 2 });
    const page3 = await listUsersByRole('editor', { limit: 2, offset: 4 });

    expect(page1).toHaveLength(2);
    expect(page2).toHaveLength(2);
    expect(page3).toHaveLength(1);

    const allIds = [...page1, ...page2, ...page3].map((u) => u._id!.toString());
    expect(new Set(allIds).size).toBe(5);
  });

  it('selects only expected fields', async () => {
    await User.create({
      name: 'Alice',
      email: 'alice@test.com',
      role: 'editor',
      username: 'alice',
      password: 'secret123',
    });

    const users = await listUsersByRole('editor');

    expect(users).toHaveLength(1);
    expect(users[0].name).toBe('Alice');
    expect(users[0].email).toBe('alice@test.com');
    expect(users[0]._id).toBeDefined();
    expect('password' in users[0]).toBe(false);
    expect('username' in users[0]).toBe(false);
  });
});

describe('updateUsersByRole', () => {
  it('migrates all users from one role to another', async () => {
    await User.create([
      { name: 'Alice', email: 'alice@test.com', role: 'editor', username: 'alice' },
      { name: 'Bob', email: 'bob@test.com', role: 'editor', username: 'bob' },
      { name: 'Carol', email: 'carol@test.com', role: SystemRoles.USER, username: 'carol' },
    ]);

    await updateUsersByRole('editor', 'senior-editor');

    const alice = await User.findOne({ email: 'alice@test.com' }).lean();
    const bob = await User.findOne({ email: 'bob@test.com' }).lean();
    const carol = await User.findOne({ email: 'carol@test.com' }).lean();
    expect(alice!.role).toBe('senior-editor');
    expect(bob!.role).toBe('senior-editor');
    expect(carol!.role).toBe(SystemRoles.USER);
  });

  it('is a no-op when no users have the source role', async () => {
    await User.create({
      name: 'Alice',
      email: 'alice@test.com',
      role: SystemRoles.USER,
      username: 'alice',
    });

    await updateUsersByRole('nonexistent', 'new-role');

    const alice = await User.findOne({ email: 'alice@test.com' }).lean();
    expect(alice!.role).toBe(SystemRoles.USER);
  });

  it('invalidates cached auth user documents for migrated users', async () => {
    process.env.AUTH_USER_CACHE_MODE = 'on';
    const [alice, bob] = await User.create([
      { name: 'Alice', email: 'alice@test.com', role: 'editor', username: 'alice' },
      { name: 'Bob', email: 'bob@test.com', role: 'editor', username: 'bob' },
    ]);
    mockCache.get.mockImplementation((key: string) => {
      if (key === `${AUTH_USER_DOC_BY_ID_PREFIX}:${alice._id.toString()}`) {
        return Promise.resolve(['auth-cache-alice']);
      }
      if (key === `${AUTH_USER_DOC_BY_ID_PREFIX}:${bob._id.toString()}`) {
        return Promise.resolve(['auth-cache-bob']);
      }
      return Promise.resolve(undefined);
    });

    await updateUsersByRole('editor', 'senior-editor');

    expect(mockGetCache).toHaveBeenCalledWith(CacheKeys.AUTH_USER_DOC);
    expect(mockCache.delete).toHaveBeenCalledWith('auth-cache-alice');
    expect(mockCache.delete).toHaveBeenCalledWith(
      `${AUTH_USER_DOC_BY_ID_PREFIX}:${alice._id.toString()}`,
    );
    expect(mockCache.delete).toHaveBeenCalledWith('auth-cache-bob');
    expect(mockCache.delete).toHaveBeenCalledWith(
      `${AUTH_USER_DOC_BY_ID_PREFIX}:${bob._id.toString()}`,
    );
  });
});

describe('updateUsersRoleByIds', () => {
  it('invalidates cached auth user documents for explicitly reassigned users', async () => {
    process.env.AUTH_USER_CACHE_MODE = 'on';
    const [alice, bob] = await User.create([
      { name: 'Alice', email: 'alice@test.com', role: 'editor', username: 'alice' },
      { name: 'Bob', email: 'bob@test.com', role: 'viewer', username: 'bob' },
    ]);
    mockCache.get.mockImplementation((key: string) => {
      if (key === `${AUTH_USER_DOC_BY_ID_PREFIX}:${alice._id.toString()}`) {
        return Promise.resolve(['auth-cache-alice']);
      }
      if (key === `${AUTH_USER_DOC_BY_ID_PREFIX}:${bob._id.toString()}`) {
        return Promise.resolve(['auth-cache-bob']);
      }
      return Promise.resolve(undefined);
    });

    await updateUsersRoleByIds([alice._id.toString(), bob._id.toString()], 'admin-lite');

    const updatedUsers = await User.find({ _id: { $in: [alice._id, bob._id] } }).lean();
    expect(updatedUsers.map((user) => user.role)).toEqual(['admin-lite', 'admin-lite']);
    expect(mockGetCache).toHaveBeenCalledWith(CacheKeys.AUTH_USER_DOC);
    expect(mockCache.delete).toHaveBeenCalledWith('auth-cache-alice');
    expect(mockCache.delete).toHaveBeenCalledWith(
      `${AUTH_USER_DOC_BY_ID_PREFIX}:${alice._id.toString()}`,
    );
    expect(mockCache.delete).toHaveBeenCalledWith('auth-cache-bob');
    expect(mockCache.delete).toHaveBeenCalledWith(
      `${AUTH_USER_DOC_BY_ID_PREFIX}:${bob._id.toString()}`,
    );
  });

  it('with fromRole, changes only the users still on that role', async () => {
    const [alice, bob] = await User.create([
      { name: 'Alice', email: 'alice@test.com', role: 'writer', username: 'alice' },
      { name: 'Bob', email: 'bob@test.com', role: 'viewer', username: 'bob' },
    ]);

    await updateUsersRoleByIds([alice._id.toString(), bob._id.toString()], 'editor', {
      fromRole: 'writer',
    });

    const roles = await User.find({ _id: { $in: [alice._id, bob._id] } })
      .sort({ username: 1 })
      .lean();
    expect(roles.map((user) => user.role)).toEqual(['editor', 'viewer']);
  });
});

describe('role tokens of a rename', () => {
  /** The stored token, which reads leave out unless they ask for it. */
  const roleToken = async (id: unknown) =>
    (await User.findById(id).select('+roleToken').lean())?.roleToken;

  it('uses the configured lifetime when acquiring and renewing the rename reservation', async () => {
    const methods = createRoleMethods(mongoose);
    await methods.createRoleByName({ name: 'editor' });
    await User.create({ email: 'member@example.com', role: 'editor' });
    const now = jest.spyOn(Date, 'now');
    const start = Date.now();
    try {
      now.mockReturnValue(start);
      const token = await methods.reserveRoleRename('editor', 'writer', undefined, 95000);
      if (!token) throw new Error('Missing rename reservation');
      const expiry = async () =>
        (
          await Role.findOne({ name: 'editor' }).select('+rename').lean()
        )?.rename?.expires.getTime();
      expect(await expiry()).toBe(start + 95000);
      now.mockReturnValue(start + 2500);
      await methods.prepareRoleMembers(token);
      expect(await expiry()).toBe(start + 97500);
    } finally {
      now.mockRestore();
    }
  });

  it('@scenario:interrupted-role-rename finishes the cascade after the role document commits', async () => {
    const methods = createRoleMethods(mongoose);
    await Role.init();
    await methods.createRoleByName({ name: 'editor' });
    const token = await methods.reserveRoleRename('editor', 'writer');
    if (!token) throw new Error('Missing rename reservation');
    await methods.prepareRoleRename(token);
    await methods.updateRoleByName('editor', { name: 'writer' }, { renameToken: token });
    await Role.updateOne({ name: 'writer' }, { $set: { 'rename.expires': new Date(0) } });

    const restarted = createRoleMethods(mongoose);
    await expect(restarted.createRoleByName({ name: 'editor' })).resolves.toMatchObject({
      name: 'editor',
    });
    expect(await Role.findOne({ name: 'writer' }).select('+rename').lean()).not.toHaveProperty(
      'rename',
    );
  });

  it('@scenario:legacy-rename warns once and retains both reserved names across retries', async () => {
    const methods = createRoleMethods(mongoose);
    await methods.createRoleByName({ name: 'editor' });
    const token = await methods.reserveRoleRename('editor', 'writer');
    if (!token) throw new Error('Missing rename reservation');
    await methods.updateRoleByName('editor', { name: 'writer' }, { renameToken: token });
    await Role.updateOne({ name: 'writer' }, { $set: { 'rename.expires': new Date(0) } });
    const warn = jest.mocked(logger.warn);
    warn.mockClear();

    const attempts = await Promise.allSettled(
      ['editor', 'writer', 'editor'].map((name) =>
        createRoleMethods(mongoose).createRoleByName({ name }),
      ),
    );
    for (const result of attempts) {
      expect(result).toMatchObject({ status: 'rejected', reason: expect.any(RoleConflictError) });
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('config profile, capability grants and ACL entries'),
      expect.objectContaining({ from: 'editor', to: 'writer' }),
    );
    expect((await Role.findOne({ name: 'writer' }).select('+names').lean())?.names).toHaveLength(2);
  });

  it('@scenario:confirmed-membership-sweeps-recover reserves both names during a rename and recovers the old name on the next create', async () => {
    const methods = createRoleMethods(mongoose);
    await Role.init();
    await methods.createRoleByName({ name: 'editor', permissions: {} });
    const token = await methods.reserveRoleRename('editor', 'writer');
    if (!token) throw new Error('Missing rename reservation');
    await methods.updateRoleByName('editor', { name: 'writer' }, { renameToken: token });
    const member = await User.create({
      name: 'Late member',
      email: 'late@example.com',
      role: 'editor',
    });
    await expect(methods.createRoleByName({ name: 'editor' })).rejects.toBeInstanceOf(
      RoleConflictError,
    );
    await expect(methods.reserveRoleRename('writer', 'reviewer')).rejects.toBeInstanceOf(
      RoleConflictError,
    );
    await Role.updateOne({ name: 'writer' }, { $set: { 'rename.expires': new Date(0) } });
    // An expired lease alone cannot confirm the authorization cascade.
    await expect(methods.createRoleByName({ name: 'editor' })).rejects.toBeInstanceOf(
      RoleConflictError,
    );
    expect(await Role.findOne({ name: 'editor' })).toBeNull();
    // The crash was after confirmation but before the final membership sweep.
    await Role.updateOne({ name: 'writer' }, { $set: { 'rename.pending': false } });
    await expect(methods.createRoleByName({ name: 'editor' })).resolves.toMatchObject({
      name: 'editor',
    });
    expect((await User.findById(member._id).lean())?.role).toBe('writer');
    await methods.settleRoleRename(token);
    expect(await methods.findUserIdsByRole('editor')).toEqual([]);
  });

  it('@scenario:rollback-preserves-later-assignments undoes only its own assignments when the rename stops before the document write', async () => {
    const methods = createRoleMethods(mongoose);
    await methods.createRoleByName({ name: 'editor' });
    const [first, second] = await User.create([
      { email: 'first@example.com', role: 'editor' },
      { email: 'second@example.com', role: 'editor' },
    ]);
    const token = await methods.reserveRoleRename('editor', 'writer');
    if (!token) throw new Error('Missing rename reservation');
    await methods.prepareRoleMembers(token);
    await User.updateOne({ _id: second._id }, { $set: { roleToken: 'later' } });
    await Role.updateOne({ name: 'editor' }, { $set: { 'rename.expires': new Date(0) } });
    await methods.createRoleByName({ name: 'writer' });
    expect((await User.findById(first._id).lean())?.role).toBe('editor');
    expect((await User.findById(second._id).lean())?.role).toBe('writer');
  });

  it('replaces the token of every member a rename or its undo moves, leaving reads without it', async () => {
    const [alice, bob] = await User.create([
      { name: 'Alice', email: 'alice@test.com', role: 'editor', username: 'alice' },
      { name: 'Bob', email: 'bob@test.com', role: 'viewer', username: 'bob' },
    ]);
    await User.updateMany({}, { $set: { roleToken: 'before' } });

    await updateUsersByRole('editor', 'writer');
    const renamed = await roleToken(alice._id);
    await updateUsersRoleByIds([alice._id.toString()], 'editor', { fromRole: 'writer' });

    expect(renamed).toBeDefined();
    expect(renamed).not.toBe('before');
    expect(await roleToken(alice._id)).not.toBe(renamed);
    expect(await roleToken(bob._id)).toBe('before');
    expect((await User.findById(alice._id).lean())?.roleToken).toBeUndefined();
  });
});

describe('countUsersByRole', () => {
  it('returns the count of users with the given role', async () => {
    await User.create([
      { name: 'Alice', email: 'alice@test.com', role: 'editor', username: 'alice' },
      { name: 'Bob', email: 'bob@test.com', role: 'editor', username: 'bob' },
      { name: 'Carol', email: 'carol@test.com', role: SystemRoles.USER, username: 'carol' },
    ]);

    expect(await countUsersByRole('editor')).toBe(2);
    expect(await countUsersByRole(SystemRoles.USER)).toBe(1);
  });

  it('returns 0 when no users have the role', async () => {
    expect(await countUsersByRole('nonexistent')).toBe(0);
  });
});

describe('listRoles', () => {
  beforeEach(async () => {
    await Role.deleteMany({});
  });

  it('returns roles sorted alphabetically by name', async () => {
    await Role.create([
      { name: 'zebra', permissions: {} },
      { name: 'alpha', permissions: {} },
      { name: 'middle', permissions: {} },
    ]);

    const roles = await listRoles();

    expect(roles.map((r) => r.name)).toEqual(['alpha', 'middle', 'zebra']);
  });

  it('respects limit and offset for pagination', async () => {
    await Role.create([
      { name: 'a-role', permissions: {} },
      { name: 'b-role', permissions: {} },
      { name: 'c-role', permissions: {} },
      { name: 'd-role', permissions: {} },
      { name: 'e-role', permissions: {} },
    ]);

    const page1 = await listRoles({ limit: 2, offset: 0 });
    const page2 = await listRoles({ limit: 2, offset: 2 });
    const page3 = await listRoles({ limit: 2, offset: 4 });

    expect(page1).toHaveLength(2);
    expect(page1.map((r) => r.name)).toEqual(['a-role', 'b-role']);
    expect(page2).toHaveLength(2);
    expect(page2.map((r) => r.name)).toEqual(['c-role', 'd-role']);
    expect(page3).toHaveLength(1);
    expect(page3.map((r) => r.name)).toEqual(['e-role']);
  });

  it('defaults to limit 50 and offset 0', async () => {
    await Role.create({ name: 'only-role', permissions: {} });

    const roles = await listRoles();

    expect(roles).toHaveLength(1);
    expect(roles[0].name).toBe('only-role');
  });

  it('returns only name and description fields', async () => {
    await Role.create({
      name: 'editor',
      description: 'Can edit',
      permissions: { PROMPTS: { USE: true } },
    });

    const roles = await listRoles();

    expect(roles).toHaveLength(1);
    expect(roles[0].name).toBe('editor');
    expect(roles[0].description).toBe('Can edit');
    expect(roles[0]._id).toBeDefined();
    expect('permissions' in roles[0]).toBe(false);
  });

  it('returns empty array when no roles exist', async () => {
    const roles = await listRoles();
    expect(roles).toEqual([]);
  });

  it('returns undefined description for pre-existing roles without the field', async () => {
    await Role.collection.insertOne({ name: 'legacy', permissions: {} });

    const roles = await listRoles();

    expect(roles).toHaveLength(1);
    expect(roles[0].name).toBe('legacy');
    expect(roles[0].description).toBeUndefined();
  });
});

describe('countRoles', () => {
  beforeEach(async () => {
    await Role.deleteMany({});
  });

  it('returns the total number of roles', async () => {
    await Role.create([
      { name: 'a', permissions: {} },
      { name: 'b', permissions: {} },
      { name: 'c', permissions: {} },
    ]);

    expect(await countRoles()).toBe(3);
  });

  it('returns 0 when no roles exist', async () => {
    expect(await countRoles()).toBe(0);
  });
});

describe('createRoleByName - duplicate key race', () => {
  beforeEach(async () => {
    await Role.deleteMany({});
  });

  it('throws RoleConflictError on concurrent insert (11000)', async () => {
    await createRoleByName({ name: 'editor' });

    const insertSpy = jest.spyOn(Role.prototype, 'save').mockImplementationOnce(() => {
      const err = new Error('E11000 duplicate key error') as Error & { code: number };
      err.code = 11000;
      throw err;
    });

    await expect(createRoleByName({ name: 'editor2' })).rejects.toThrow(/already exists/);

    insertSpy.mockRestore();
  });
});

describe('role-name-keyed operations stay in the caller tenant partition', () => {
  const inTenant = <T>(tenantId: string, run: () => Promise<T>): Promise<T> =>
    tenantStorage.run({ tenantId }, run);

  /** An `editor` role and member at platform level and in tenant-a, and a tenant-only role. */
  async function seed() {
    const platformRole = await Role.create({ name: 'editor', description: 'platform' });
    const platformUser = await User.create({ email: 'p@example.com', role: 'editor' });
    const tenant = await inTenant('tenant-a', async () => ({
      role: await Role.create({ name: 'editor', description: 'tenant' }),
      user: await User.create({ email: 't@example.com', role: 'editor' }),
      only: await Role.create({ name: 'tenant-only' }),
    }));
    return {
      platformRoleId: platformRole._id.toString(),
      platformUserId: platformUser._id.toString(),
      tenantRoleId: tenant.role._id.toString(),
      tenantUserId: tenant.user._id.toString(),
    };
  }

  const userRole = async (id: string) =>
    (await User.collection.findOne({ _id: new mongoose.Types.ObjectId(id) }))?.role;
  const roleDescription = async (id: string) =>
    (await Role.collection.findOne({ _id: new mongoose.Types.ObjectId(id) }))?.description;

  it('reads and lists only the platform roles and members outside a tenant', async () => {
    const ids = await seed();

    expect(String((await getPartitionRole('editor'))?._id)).toBe(ids.platformRoleId);
    expect(await getPartitionRole('tenant-only')).toBeNull();
    expect((await listRoles()).map(({ name }) => name)).toEqual(['editor']);
    expect(await countRoles()).toBe(1);
    expect(await findUserIdsByRole('editor')).toEqual([ids.platformUserId]);
    expect((await listUsersByRole('editor')).map(({ _id }) => String(_id))).toEqual([
      ids.platformUserId,
    ]);
    expect(await countUsersByRole('editor')).toBe(1);
  });

  it("reads and lists only the active tenant's roles and members inside it", async () => {
    const ids = await seed();

    const found = await inTenant('tenant-a', async () => ({
      role: await getPartitionRole('editor'),
      roles: (await listRoles()).map(({ name }) => name).sort(),
      members: await findUserIdsByRole('editor'),
      count: await countUsersByRole('editor'),
    }));

    expect(String(found.role?._id)).toBe(ids.tenantRoleId);
    expect(found.roles).toEqual(['editor', 'tenant-only']);
    expect(found.members).toEqual([ids.tenantUserId]);
    expect(found.count).toBe(1);
  });

  it('creates a missing system role in the partition that reads it, never reading the role cache', async () => {
    await inTenant('tenant-a', () => Role.create({ name: SystemRoles.USER }));

    const platform = await getPartitionRole(SystemRoles.USER);

    expect(platform?.name).toBe(SystemRoles.USER);
    expect(platform?.tenantId).toBeUndefined();
    expect(await Role.collection.countDocuments({ name: SystemRoles.USER })).toBe(2);
    expect(mockCache.get).not.toHaveBeenCalled();
  });

  it("renames and migrates only the platform role and its members, leaving the tenant's", async () => {
    const ids = await seed();
    const platform = await getPartitionRole('editor');

    await updateUsersByRole('editor', 'writer');
    const renamed = await updateRoleByName(
      'editor',
      { name: 'writer', description: 'moved' },
      { id: String(platform?._id) },
    );

    expect(String(renamed._id)).toBe(ids.platformRoleId);
    expect(await userRole(ids.platformUserId)).toBe('writer');
    expect(await userRole(ids.tenantUserId)).toBe('editor');
    expect(await roleDescription(ids.tenantRoleId)).toBe('tenant');
    expect(
      (await Role.collection.findOne({ _id: new mongoose.Types.ObjectId(ids.tenantRoleId) }))?.name,
    ).toBe('editor');
  });

  it("creates a platform role whose name a tenant's role holds, and refuses one the partition holds", async () => {
    await seed();

    const created = await createRoleByName({ name: 'tenant-only' });

    expect(created.tenantId).toBeUndefined();
    await expect(createRoleByName({ name: 'editor' })).rejects.toThrow(/already exists/);
    await expect(
      inTenant('tenant-a', () => createRoleByName({ name: 'tenant-only' })),
    ).rejects.toThrow(/already exists/);
  });

  it('updates only the role document an id names, and nothing once it no longer has the name', async () => {
    const tenantRole = await inTenant('tenant-a', () =>
      Role.create({ name: 'editor', description: 'tenant' }),
    );
    const platformRole = await Role.create({ name: 'editor', description: 'platform' });

    const updated = await updateRoleByName(
      'editor',
      { description: 'changed' },
      { id: String(platformRole._id) },
    );
    const missed = await updateRoleByName(
      'writer',
      { description: 'never' },
      { id: String(platformRole._id) },
    );

    expect(String(updated._id)).toBe(String(platformRole._id));
    expect(missed).toBeNull();
    expect(await roleDescription(String(platformRole._id))).toBe('changed');
    expect(await roleDescription(String(tenantRole._id))).toBe('tenant');
  });

  it('writes access permissions to the role document it was given, never another of its name', async () => {
    const tenantRole = await inTenant('tenant-a', () =>
      Role.create({ name: 'editor', permissions: {} }),
    );
    await Role.create({ name: 'editor', permissions: {} });
    const platform = await getPartitionRole('editor');

    await updateAccessPermissions(
      'editor',
      { [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: true } },
      platform as IRole,
    );

    const stored = await Role.collection
      .find({ name: 'editor' })
      .project({ tenantId: 1, permissions: 1 })
      .toArray();
    const byTenant = new Map(stored.map((role) => [role.tenantId ?? '-', role.permissions]));
    expect(byTenant.get('-')?.[PermissionTypes.BOOKMARKS]).toEqual({ [Permissions.USE]: true });
    expect(byTenant.get('tenant-a')?.[PermissionTypes.BOOKMARKS]).toBeUndefined();
    expect(String(tenantRole._id)).not.toBe(String(platform?._id));
  });

  it('reads and writes by name alone the platform role outside a tenant, though an older tenant role has its name', async () => {
    const tenantRole = await inTenant('tenant-a', () =>
      Role.create({ name: 'editor', description: 'tenant', permissions: {} }),
    );
    const platformRole = await Role.create({
      name: 'editor',
      description: 'platform',
      permissions: {},
    });

    const read = await getRoleByName('editor');
    const updated = await updateRoleByName('editor', { description: 'changed' });
    await updateAccessPermissions('editor', {
      [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: true },
    });
    /** A role read without its `_id`, as `GET /api/roles/:roleName` reads (and caches) it. */
    const withoutId = await getRoleByName('editor', '-_id -__v');
    await updateAccessPermissions(
      'editor',
      { [PermissionTypes.PROMPTS]: { [Permissions.USE]: false } },
      withoutId,
    );

    expect(String(read._id)).toBe(String(platformRole._id));
    expect(String(updated._id)).toBe(String(platformRole._id));
    expect(withoutId._id).toBeUndefined();
    const stored = async (id: unknown) =>
      Role.collection.findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
    expect(await stored(platformRole._id)).toMatchObject({
      description: 'changed',
      permissions: {
        [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: true },
        [PermissionTypes.PROMPTS]: { [Permissions.USE]: false },
      },
    });
    const tenantStored = await stored(tenantRole._id);
    expect(tenantStored?.description).toBe('tenant');
    expect(tenantStored?.permissions?.[PermissionTypes.BOOKMARKS]).toBeUndefined();
    expect(tenantStored?.permissions?.[PermissionTypes.PROMPTS]).toBeUndefined();
  });

  it("deletes only the platform role and reassigns only its members, leaving the tenant's", async () => {
    const ids = await seed();

    const deleted = await deleteRoleByName('editor');
    const refused = await deleteRoleByName('editor', { id: ids.tenantRoleId });

    expect(String(deleted?.role._id)).toBe(ids.platformRoleId);
    expect(refused).toBeNull();
    expect(await userRole(ids.platformUserId)).toBe(SystemRoles.USER);
    expect(await userRole(ids.tenantUserId)).toBe('editor');
    expect(await roleDescription(ids.tenantRoleId)).toBe('tenant');
  });

  it("moves only the platform role's late members after deleting it, leaving the tenant's", async () => {
    const ids = await seed();
    const late = await User.create({ email: 'late@example.com', role: SystemRoles.USER });
    const tenantLate = await inTenant('tenant-a', () =>
      User.create({ email: 'tenant-late@example.com', role: SystemRoles.USER }),
    );
    /** Between the last member read and the delete, each partition's `editor` gains a member. */
    const spy = aroundRoleDelete(async (remove) => {
      await User.updateOne({ _id: late._id }, { $set: { role: 'editor' } });
      await User.collection.updateOne({ _id: tenantLate._id }, { $set: { role: 'editor' } });
      return remove();
    });

    let deleted: Awaited<ReturnType<typeof deleteRoleByName>>;
    try {
      deleted = await deleteRoleByName('editor');
    } finally {
      spy.mockRestore();
    }

    expect([...deleted!.reassignedUserIds].sort()).toEqual(
      [ids.platformUserId, late._id.toString()].sort(),
    );
    expect(await userRole(late._id.toString())).toBe(SystemRoles.USER);
    expect(await userRole(tenantLate._id.toString())).toBe('editor');
    expect(await userRole(ids.tenantUserId)).toBe('editor');
    expect(await roleDescription(ids.tenantRoleId)).toBe('tenant');
  });

  it("deletes and renames only the active tenant's role and members inside it", async () => {
    const ids = await seed();

    await inTenant('tenant-a', async () => {
      await updateUsersByRole('editor', 'writer');
      await updateRoleByName('editor', { name: 'writer' });
      await deleteRoleByName('tenant-only');
    });

    expect(await userRole(ids.tenantUserId)).toBe('writer');
    expect(await userRole(ids.platformUserId)).toBe('editor');
    expect(await roleDescription(ids.platformRoleId)).toBe('platform');
    expect(
      (await Role.collection.findOne({ _id: new mongoose.Types.ObjectId(ids.platformRoleId) }))
        ?.name,
    ).toBe('editor');
    expect(await Role.collection.countDocuments({ name: 'tenant-only' })).toBe(0);
  });
});
