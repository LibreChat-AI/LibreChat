import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  AccessRoleIds,
  Permissions,
  PermissionTypes,
  PrincipalType,
  ResourceType,
  roleDefaults,
  SystemRoles,
} from 'librechat-data-provider';
import { _resetStrictCache } from '~/models/plugins/tenantIsolation';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { SystemCapabilities } from '~/admin/capabilities';
import { defaultAgentCategories } from './agentCategory';
import { IndexesNotReadyError } from '~/utils/gate';
import { createSeedIndexGate } from '~/utils/seed';
import { createMethods } from './index';
import { createModels } from '~/models';
import logger from '~/config/winston';
import { RoleBits } from '~/common';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: MongoMemoryServer;
const originalStrict = process.env.TENANT_ISOLATION_STRICT;

const EXPECTED_CAPABILITY_COUNT = Object.values(SystemCapabilities).length;
const EXPECTED_CATEGORY_COUNT = defaultAgentCategories.length;
const EXPECTED_ACCESS_ROLE_COUNT = 32;

async function runSeed(methods: ReturnType<typeof createMethods>): Promise<void> {
  await runAsSystem(async () => {
    await methods.initializeRoles();
    await methods.seedDefaultRoles();
    await methods.ensureDefaultCategories();
    await methods.seedSystemGrants();
  });
}

async function indexNames(modelName: string): Promise<string[]> {
  const indexes = await mongoose.models[modelName].collection.indexes();
  return indexes.map((idx) => idx.name).filter((name): name is string => typeof name === 'string');
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  /** Simulate cold startup before background autoIndex completes. */
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
});

afterAll(async () => {
  if (originalStrict === undefined) {
    delete process.env.TENANT_ISOLATION_STRICT;
  } else {
    process.env.TENANT_ISOLATION_STRICT = originalStrict;
  }
  _resetStrictCache();
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  jest.restoreAllMocks();
  jest.mocked(logger.error).mockClear();
  jest.mocked(logger.warn).mockClear();
  jest.mocked(logger.info).mockClear();
  delete process.env.TENANT_ISOLATION_STRICT;
  _resetStrictCache();
  await mongoose.connection.dropDatabase();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('concurrent startup seeding', () => {
  it.each([2, 5])(
    'produces one document per default record and builds all unique indexes with %d concurrent servers on an empty database',
    async (serverCount) => {
      const servers = Array.from({ length: serverCount }, () => createMethods(mongoose));

      await Promise.all(servers.map((methods) => runSeed(methods)));

      await runAsSystem(async () => {
        const roles = await mongoose.models.Role.find({}).lean();
        expect(roles.map((r) => r.name).sort()).toEqual([SystemRoles.ADMIN, SystemRoles.USER]);
        expect(await indexNames('Role')).toContain('name_1_tenantId_1');

        const accessRoles = await mongoose.models.AccessRole.find({}).lean();
        expect(accessRoles).toHaveLength(EXPECTED_ACCESS_ROLE_COUNT);
        expect(new Set(accessRoles.map((r) => r.accessRoleId)).size).toBe(
          EXPECTED_ACCESS_ROLE_COUNT,
        );
        expect(await indexNames('AccessRole')).toContain('accessRoleId_1_tenantId_1');

        const categories = await mongoose.models.AgentCategory.find({}).lean();
        expect(categories).toHaveLength(EXPECTED_CATEGORY_COUNT);
        expect(new Set(categories.map((c) => c.value)).size).toBe(EXPECTED_CATEGORY_COUNT);
        expect(await indexNames('AgentCategory')).toContain('value_1_tenantId_1');

        const grants = await mongoose.models.SystemGrant.find({}).lean();
        expect(grants).toHaveLength(EXPECTED_CAPABILITY_COUNT);
        expect(new Set(grants.map((g) => g.capability)).size).toBe(EXPECTED_CAPABILITY_COUNT);
        expect(await indexNames('SystemGrant')).toContain(
          'principalType_1_principalId_1_capability_1_tenantId_1',
        );
      });

      expect(logger.error).not.toHaveBeenCalled();
    },
  );

  it('is a clean no-op on second start and performs no redundant role writes', async () => {
    const first = createMethods(mongoose);
    await runSeed(first);

    const roleSaveSpy = jest.spyOn(mongoose.models.Role.prototype, 'save');
    const roleBulkSpy = jest.spyOn(mongoose.models.Role, 'bulkWrite');
    const accessCreateSpy = jest.spyOn(mongoose.models.AccessRole, 'create');
    const categoryCreateSpy = jest.spyOn(mongoose.models.AgentCategory, 'create');

    const second = createMethods(mongoose);
    await runSeed(second);

    expect(roleSaveSpy).not.toHaveBeenCalled();
    expect(roleBulkSpy).not.toHaveBeenCalled();
    expect(accessCreateSpy).not.toHaveBeenCalled();
    expect(categoryCreateSpy).not.toHaveBeenCalled();
    expect(await mongoose.models.Role.countDocuments({})).toBe(2);
    expect(await mongoose.models.AccessRole.countDocuments({})).toBe(EXPECTED_ACCESS_ROLE_COUNT);
    expect(await mongoose.models.AgentCategory.countDocuments({})).toBe(EXPECTED_CATEGORY_COUNT);
    expect(await mongoose.models.SystemGrant.countDocuments({})).toBe(EXPECTED_CAPABILITY_COUNT);
  });

  it('converges cleanly when a second server starts while the first is still halfway through seeding', async () => {
    const server1 = createMethods(mongoose);
    const server2 = createMethods(mongoose);

    let pauseAfterFirstRole: (() => void) | undefined;
    let firstRoleInserted: (() => void) | undefined;
    const firstRoleDone = new Promise<void>((resolve) => {
      firstRoleInserted = resolve;
    });
    const resumeServer1 = new Promise<void>((resolve) => {
      pauseAfterFirstRole = resolve;
    });

    const originalSave = mongoose.models.Role.prototype.save;
    let pausedOnce = false;
    jest.spyOn(mongoose.models.Role.prototype, 'save').mockImplementation(async function (
      this: mongoose.Document,
      ...args: unknown[]
    ) {
      const saved = await originalSave.apply(this, args as []);
      if (!pausedOnce && this.get('name') === SystemRoles.ADMIN) {
        pausedOnce = true;
        firstRoleInserted?.();
        await resumeServer1;
      }
      return saved;
    });

    const run1 = runSeed(server1);
    await firstRoleDone;
    const run2 = runSeed(server2);
    await run2;
    pauseAfterFirstRole?.();
    await run1;

    expect(await mongoose.models.Role.countDocuments({})).toBe(2);
    expect(await mongoose.models.AccessRole.countDocuments({})).toBe(EXPECTED_ACCESS_ROLE_COUNT);
    expect(await mongoose.models.AgentCategory.countDocuments({})).toBe(EXPECTED_CATEGORY_COUNT);
    expect(await mongoose.models.SystemGrant.countDocuments({})).toBe(EXPECTED_CAPABILITY_COUNT);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('recovers cleanly when seeding fails halfway and is repeated', async () => {
    const first = createMethods(mongoose);
    const originalSave = mongoose.models.Role.prototype.save;
    let failedRoleOnce = false;
    jest.spyOn(mongoose.models.Role.prototype, 'save').mockImplementation(async function (
      this: mongoose.Document,
      ...args: unknown[]
    ) {
      if (!failedRoleOnce && this.get('name') === SystemRoles.USER) {
        failedRoleOnce = true;
        throw new Error('simulated crash mid-role-seed');
      }
      return originalSave.apply(this, args as []);
    });

    await expect(runSeed(first)).rejects.toThrow('simulated crash mid-role-seed');
    expect(await mongoose.models.Role.countDocuments({})).toBe(1);

    jest.restoreAllMocks();
    const originalCatCreate = mongoose.models.AgentCategory.create;
    let catCalls = 0;
    jest
      .spyOn(mongoose.models.AgentCategory, 'create')
      .mockImplementation(async (...args: unknown[]) => {
        catCalls += 1;
        if (catCalls === 4) {
          throw new Error('simulated crash mid-category-seed');
        }
        return Reflect.apply(originalCatCreate, mongoose.models.AgentCategory, args);
      });

    const second = createMethods(mongoose);
    await expect(runSeed(second)).rejects.toThrow('simulated crash mid-category-seed');
    const partialCatCount = await mongoose.models.AgentCategory.countDocuments({});
    expect(partialCatCount).toBeGreaterThan(0);
    expect(partialCatCount).toBeLessThan(EXPECTED_CATEGORY_COUNT);

    jest.restoreAllMocks();
    const third = createMethods(mongoose);
    await runSeed(third);

    expect(await mongoose.models.Role.countDocuments({})).toBe(2);
    expect(await mongoose.models.AccessRole.countDocuments({})).toBe(EXPECTED_ACCESS_ROLE_COUNT);
    expect(await mongoose.models.AgentCategory.countDocuments({})).toBe(EXPECTED_CATEGORY_COUNT);
    expect(await mongoose.models.SystemGrant.countDocuments({})).toBe(EXPECTED_CAPABILITY_COUNT);
  });

  it('preserves admin-edited role permissions and descriptions across repeated and concurrent starts', async () => {
    const methods = createMethods(mongoose);
    await runSeed(methods);

    await runAsSystem(async () => {
      await mongoose.models.Role.updateOne(
        { name: SystemRoles.USER },
        {
          $set: {
            description: 'Edited by admin',
            [`permissions.${PermissionTypes.AGENTS}.${Permissions.CREATE}`]: false,
            [`permissions.${PermissionTypes.PROMPTS}.${Permissions.USE}`]: false,
          },
          $unset: {
            [`permissions.${PermissionTypes.BOOKMARKS}`]: '',
          },
        },
      );
    });

    const peers = Array.from({ length: 5 }, () => createMethods(mongoose));
    await Promise.all(peers.map((peer) => runSeed(peer)));

    const userRole = await mongoose.models.Role.findOne({ name: SystemRoles.USER }).lean();
    expect(userRole?.description).toBe('Edited by admin');
    expect(userRole?.permissions?.[PermissionTypes.AGENTS]?.[Permissions.CREATE]).toBe(false);
    expect(userRole?.permissions?.[PermissionTypes.PROMPTS]?.[Permissions.USE]).toBe(false);
    /** Missing block was backfilled without touching the edited blocks. */
    expect(userRole?.permissions?.[PermissionTypes.BOOKMARKS]?.[Permissions.USE]).toBe(
      roleDefaults[SystemRoles.USER].permissions[PermissionTypes.BOOKMARKS][Permissions.USE],
    );
  });

  it('isolates tenants during concurrent platform and tenant-scoped seeding under strict mode', async () => {
    process.env.TENANT_ISOLATION_STRICT = 'true';
    _resetStrictCache();

    const setup = createMethods(mongoose);
    await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
      await setup.createRole({
        accessRoleId: AccessRoleIds.AGENT_OWNER,
        name: 'tenant-custom-owner',
        resourceType: ResourceType.AGENT,
        permBits: RoleBits.EDITOR,
      });
      await mongoose.models.Role.create({
        name: SystemRoles.USER,
        description: 'tenant-a user',
        permissions: roleDefaults[SystemRoles.USER].permissions,
      });
      await setup.createCategory({
        value: 'hr',
        label: 'Tenant HR',
        order: 1,
        isActive: true,
        custom: true,
      });
    });

    const platformServers = Array.from({ length: 3 }, () => createMethods(mongoose));
    const tenantServers = Array.from({ length: 3 }, () => createMethods(mongoose));
    await Promise.all([
      ...platformServers.map((m) => runSeed(m)),
      ...tenantServers.map((m) =>
        tenantStorage.run({ tenantId: 'tenant-b' }, async () => {
          await m.getRoleByName(SystemRoles.USER);
          await m.getPartitionRole(SystemRoles.ADMIN);
          await m.seedDefaultRoles();
        }),
      ),
    ]);

    await runAsSystem(async () => {
      const platformRoles = await mongoose.models.Role.find({
        tenantId: { $exists: false },
      }).lean();
      expect(platformRoles.map((r) => r.name).sort()).toEqual([
        SystemRoles.ADMIN,
        SystemRoles.USER,
      ]);

      /** Platform agent_owner was still seeded even though tenant-a already had its own copy. */
      const platformAccessRoles = await mongoose.models.AccessRole.find({
        tenantId: { $exists: false },
      }).lean();
      expect(platformAccessRoles).toHaveLength(EXPECTED_ACCESS_ROLE_COUNT);
      expect(
        platformAccessRoles.find((r) => r.accessRoleId === AccessRoleIds.AGENT_OWNER)?.permBits,
      ).toBe(RoleBits.OWNER);

      const tenantARole = await mongoose.models.Role.findOne({
        name: SystemRoles.USER,
        tenantId: 'tenant-a',
      }).lean();
      expect(tenantARole?.description).toBe('tenant-a user');

      const tenantACategory = await mongoose.models.AgentCategory.findOne({
        value: 'hr',
        tenantId: 'tenant-a',
      }).lean();
      expect(tenantACategory?.label).toBe('Tenant HR');

      const tenantBRoles = await mongoose.models.Role.find({ tenantId: 'tenant-b' }).lean();
      expect(tenantBRoles.map((r) => r.name).sort()).toEqual([SystemRoles.ADMIN, SystemRoles.USER]);

      const tenantBAccessRoles = await mongoose.models.AccessRole.find({
        tenantId: 'tenant-b',
      }).lean();
      expect(tenantBAccessRoles).toHaveLength(EXPECTED_ACCESS_ROLE_COUNT);
    });
  });

  it('replaces a stalled createIndex build when index creation takes long, and rejects without writing if it exceeds the deadline', async () => {
    const Role = mongoose.models.Role;
    const realCreateIndex = Role.collection.createIndex.bind(Role.collection);
    let calls = 0;
    jest.spyOn(Role.collection, 'createIndex').mockImplementation((...args) => {
      calls += 1;
      if (calls === 1) {
        return new Promise<never>(() => undefined);
      }
      return realCreateIndex(...args);
    });

    const recoveringGate = createSeedIndexGate({
      model: () => Role,
      uniqueKeys: { name: 1, tenantId: 1 },
      duplicateKey: (doc) => [doc.name ?? null, doc.tenantId ?? null],
      describeGroup: (doc) => `role "${String(doc.name ?? '')}"`,
      buildWaitMs: 30,
      startupWaitMs: 500,
    });

    const result = await recoveringGate.ensureSeedIndexes();
    expect(result.indexReady).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(await indexNames('Role')).toContain('name_1_tenantId_1');

    await mongoose.connection.dropDatabase();
    jest.restoreAllMocks();

    jest.spyOn(Role.collection, 'createIndex').mockReturnValue(new Promise<never>(() => undefined));

    const boundedGate = createSeedIndexGate({
      model: () => Role,
      uniqueKeys: { name: 1, tenantId: 1 },
      duplicateKey: (doc) => [doc.name ?? null, doc.tenantId ?? null],
      describeGroup: (doc) => `role "${String(doc.name ?? '')}"`,
      buildWaitMs: 25,
      startupWaitMs: 90,
    });

    await expect(boundedGate.ensureSeedIndexes()).rejects.toBeInstanceOf(IndexesNotReadyError);
    expect(await Role.countDocuments({})).toBe(0);
  });

  it('handles DocumentDB single-index-build 40333 contention lasting longer than buildWaitMs', async () => {
    const Role = mongoose.models.Role;
    const realCreateIndex = Role.collection.createIndex.bind(Role.collection);
    const unblockAt = Date.now() + 90;
    let attempts = 0;
    jest.spyOn(Role.collection, 'createIndex').mockImplementation(async (...args) => {
      attempts += 1;
      if (Date.now() < unblockAt) {
        const err = Object.assign(new Error('Index build in progress'), { code: 40333 });
        throw err;
      }
      return realCreateIndex(...args);
    });

    const gate = createSeedIndexGate({
      model: () => Role,
      uniqueKeys: { name: 1, tenantId: 1 },
      duplicateKey: (doc) => [doc.name ?? null, doc.tenantId ?? null],
      describeGroup: (doc) => `role "${String(doc.name ?? '')}"`,
      buildWaitMs: 30,
      startupWaitMs: 1_000,
      indexBuild: { peerBuildPollMs: 15 },
    });

    const result = await gate.ensureSeedIndexes();
    expect(result.indexReady).toBe(true);
    expect(attempts).toBeGreaterThanOrEqual(3);
    expect(await indexNames('Role')).toContain('name_1_tenantId_1');
  });

  it('boots cleanly on a pre-tenancy database that still holds legacy single-field unique indexes', async () => {
    await mongoose.models.Role.collection.createIndex({ name: 1 }, { unique: true });
    await mongoose.models.AccessRole.collection.createIndex({ accessRoleId: 1 }, { unique: true });
    await mongoose.models.AgentCategory.collection.createIndex({ value: 1 }, { unique: true });

    const servers = [createMethods(mongoose), createMethods(mongoose)];
    await Promise.all(servers.map((methods) => runSeed(methods)));

    expect(await mongoose.models.Role.countDocuments({})).toBe(2);
    expect(await mongoose.models.AccessRole.countDocuments({})).toBe(EXPECTED_ACCESS_ROLE_COUNT);
    expect(await mongoose.models.AgentCategory.countDocuments({})).toBe(EXPECTED_CATEGORY_COUNT);
    expect(await mongoose.models.SystemGrant.countDocuments({})).toBe(EXPECTED_CAPABILITY_COUNT);
    expect(await indexNames('Role')).toEqual(
      expect.arrayContaining(['name_1', 'name_1_tenantId_1']),
    );
    expect(await indexNames('AccessRole')).toEqual(
      expect.arrayContaining(['accessRoleId_1', 'accessRoleId_1_tenantId_1']),
    );
    expect(await indexNames('AgentCategory')).toEqual(
      expect.arrayContaining(['value_1', 'value_1_tenantId_1']),
    );
    expect(logger.error).not.toHaveBeenCalled();
  });
});

describe('existing databases with pre-existing duplicates', () => {
  it('never deletes duplicate copies at startup (even identical ones), preserves ACL references, and logs one clear line per group', async () => {
    const adminBase = { ...roleDefaults[SystemRoles.ADMIN], description: '' };
    const userBase = { ...roleDefaults[SystemRoles.USER], description: '' };
    await mongoose.models.Role.collection.insertMany([
      { ...adminBase, __v: 0 },
      { ...adminBase, __v: 2 },
      { ...userBase, __v: 0 },
      { ...userBase, __v: 0 },
    ]);

    const accessRole = {
      accessRoleId: AccessRoleIds.AGENT_OWNER,
      name: 'com_ui_role_owner',
      description: 'com_ui_role_owner_desc',
      resourceType: ResourceType.AGENT,
      permBits: RoleBits.OWNER,
    };
    const { insertedIds: accessIds } = await mongoose.models.AccessRole.collection.insertMany([
      { ...accessRole, createdAt: new Date(1000), updatedAt: new Date(1000) },
      { ...accessRole, createdAt: new Date(2000), updatedAt: new Date(2000) },
    ]);
    /** Simulate an existing ACL entry pointing at the second AccessRole _id. */
    await mongoose.models.AclEntry.collection.insertOne({
      principalType: PrincipalType.USER,
      principalId: new mongoose.Types.ObjectId(),
      resourceType: ResourceType.AGENT,
      resourceId: new mongoose.Types.ObjectId(),
      permBits: RoleBits.OWNER,
      roleId: accessIds[1],
    });

    const methods = createMethods(mongoose);
    await runSeed(methods);

    /** Every pre-existing duplicate stays untouched until explicit offline repair runs. */
    expect(await mongoose.models.Role.countDocuments({ name: SystemRoles.ADMIN })).toBe(2);
    expect(await mongoose.models.Role.countDocuments({ name: SystemRoles.USER })).toBe(2);
    expect(
      await mongoose.models.AccessRole.countDocuments({
        accessRoleId: AccessRoleIds.AGENT_OWNER,
      }),
    ).toBe(2);
    expect(await mongoose.models.AccessRole.findById(accessIds[1]).lean()).not.toBeNull();
    expect(await indexNames('Role')).not.toContain('name_1_tenantId_1');
    expect(await indexNames('AccessRole')).not.toContain('accessRoleId_1_tenantId_1');

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(
        /Collection "roles" has 2 duplicate documents \(identical content\) for role "ADMIN".*repair-authorization-duplicates/,
      ),
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(
        /Collection "accessroles" has 2 duplicate documents \(identical content\) for access role "agent_owner".*aclentries\.roleId/,
      ),
    );
  });

  it('logs differing duplicate roles without blocking subsequent admin writes, tenant role creation, or missing default categories', async () => {
    const userDefault = { ...roleDefaults[SystemRoles.USER], description: '' };
    const userEdited = {
      ...roleDefaults[SystemRoles.USER],
      description: '',
      permissions: {
        ...roleDefaults[SystemRoles.USER].permissions,
        [PermissionTypes.AGENTS]: {
          ...roleDefaults[SystemRoles.USER].permissions[PermissionTypes.AGENTS],
          [Permissions.CREATE]: false,
        },
      },
    };
    await mongoose.models.Role.collection.insertMany([userEdited, userDefault]);

    const cat = { ...defaultAgentCategories[0], isActive: true, custom: false };
    await mongoose.models.AgentCategory.collection.insertMany([
      { ...cat, label: 'Custom General' },
      { ...cat, label: 'com_agents_category_general' },
    ]);

    const grantBase = {
      principalType: PrincipalType.ROLE,
      principalId: SystemRoles.ADMIN,
      capability: SystemCapabilities.MANAGE_USERS,
      grantedAt: new Date(1000),
    };
    await mongoose.models.SystemGrant.collection.insertMany([
      { ...grantBase },
      { ...grantBase, tenantId: null },
    ]);

    const methods = createMethods(mongoose);
    await runSeed(methods);

    /** Differing copies stay untouched; missing defaults in the same collections are still seeded. */
    expect(await mongoose.models.Role.countDocuments({ name: SystemRoles.USER })).toBe(2);
    expect(await mongoose.models.Role.countDocuments({ name: SystemRoles.ADMIN })).toBe(1);
    expect(await mongoose.models.AgentCategory.countDocuments({ value: cat.value })).toBe(2);
    expect(await mongoose.models.AgentCategory.distinct('value')).toHaveLength(
      EXPECTED_CATEGORY_COUNT,
    );
    expect(
      await mongoose.models.SystemGrant.collection.countDocuments({
        capability: SystemCapabilities.MANAGE_USERS,
      }),
    ).toBe(2);

    /** Subsequent request-time writes still work instead of failing globally on E11000. */
    const customRole = await runAsSystem(() =>
      methods.createRoleByName({ name: 'CUSTOM_REVIEWER', description: 'Created after boot' }),
    );
    expect(customRole.name).toBe('CUSTOM_REVIEWER');

    const tenantRole = await tenantStorage.run({ tenantId: 'tenant-new' }, () =>
      methods.getRoleByName(SystemRoles.USER),
    );
    expect(tenantRole?.name).toBe(SystemRoles.USER);

    const granted = await methods.grantCapability({
      principalType: PrincipalType.USER,
      principalId: new mongoose.Types.ObjectId(),
      capability: SystemCapabilities.READ_USERS,
    });
    expect(granted.created).toBe(true);

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(
        /Collection "roles" has 2 duplicate documents \(differing content\) for role "USER"/,
      ),
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(
        /Collection "agentcategories" has 2 duplicate documents \(differing content\) for agent category "general"/,
      ),
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(
        /Collection "systemgrants" has 2 duplicate documents \(differing content\)/,
      ),
    );
  });

  it('treats roles differing only in hidden select:false rename metadata or in 1 of 3 copies as differing', async () => {
    const userBase = { ...roleDefaults[SystemRoles.USER], description: '' };
    await mongoose.models.Role.collection.insertMany([
      { ...userBase },
      { ...userBase },
      { ...userBase, rename: { from: 'USER', to: 'CUSTOM', token: 'tok', pending: true } },
    ]);

    const methods = createMethods(mongoose);
    await runAsSystem(() => methods.initializeRoles());

    expect(await mongoose.models.Role.countDocuments({ name: SystemRoles.USER })).toBe(3);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(
        /Collection "roles" has 3 duplicate documents \(differing content\) for role "USER"/,
      ),
    );
  });
});
