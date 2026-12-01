import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { SystemRoles, Permissions, roleDefaults, PermissionTypes } from 'librechat-data-provider';
import {
  logger,
  runAsSystem,
  createModels,
  createMethods,
  tenantStorage,
  loadDefaultInterface,
} from '@librechat/data-schemas';
import type { TConfigDefaults, TCustomConfig } from 'librechat-data-provider';
import type { AppConfig, IRole } from '@librechat/data-schemas';
import { updateInterfacePermissions } from './permissions';

type Methods = ReturnType<typeof createMethods>;

let mongo: MongoMemoryServer;
let methods: Methods;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
});

afterEach(async () => {
  await runAsSystem(async () => mongoose.models.Role.deleteMany({}));
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

/** Runs the startup sync the way `api/server/index.js` does, against the real role methods. */
async function start(
  config: Partial<TCustomConfig> = {},
  overrides: Partial<Parameters<typeof updateInterfacePermissions>[0]> = {},
) {
  const configDefaults = { interface: {} } as TConfigDefaults;
  const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
  const appConfig = { config, interfaceConfig } as unknown as AppConfig;
  await runAsSystem(async () =>
    updateInterfacePermissions({
      appConfig,
      getRoleByName: methods.getRoleByName,
      updateAccessPermissions: methods.updateAccessPermissions,
      markRoleMigration: methods.markRoleMigration,
      ...overrides,
    } as Parameters<typeof updateInterfacePermissions>[0]),
  );
}

/** A USER role saved before the roleDefaults fix, when Zod resolved MCP_SERVERS.CREATE to true. */
async function seedStaleUser(tenantId?: string) {
  const permissions = structuredClone(roleDefaults[SystemRoles.USER].permissions);
  permissions[PermissionTypes.MCP_SERVERS] = {
    ...permissions[PermissionTypes.MCP_SERVERS],
    [Permissions.CREATE]: true,
  };
  await tenantStorage.run({ tenantId }, async () =>
    mongoose.models.Role.collection.insertOne({
      name: SystemRoles.USER,
      permissions,
      ...(tenantId ? { tenantId } : {}),
    }),
  );
}

async function storedUser(tenantId?: string): Promise<IRole | null> {
  return tenantStorage.run({ tenantId }, async () =>
    mongoose.models.Role.collection.findOne<IRole>({
      name: SystemRoles.USER,
      tenantId: tenantId ?? { $exists: false },
    }),
  );
}

async function mcpCreate(tenantId?: string): Promise<boolean | undefined> {
  return (await storedUser(tenantId))?.permissions?.[PermissionTypes.MCP_SERVERS]?.[
    Permissions.CREATE
  ];
}

/** The grant `PUT /api/roles/USER/mcp-servers` makes. */
async function grantCreate() {
  await runAsSystem(async () =>
    methods.setRolePermissions(SystemRoles.USER, PermissionTypes.MCP_SERVERS, {
      [Permissions.CREATE]: true,
    }),
  );
}

describe('updateInterfacePermissions - one-time MCP_SERVERS.CREATE correction', () => {
  it('corrects a stale USER grant on the first start and records that it ran', async () => {
    await seedStaleUser();

    await start();

    expect(await mcpCreate()).toBe(false);
    expect((await storedUser())?.migrations).toEqual(['mcpServers.create']);
  });

  it('keeps an admin grant made after the correction across later starts', async () => {
    await seedStaleUser();
    await start();

    await grantCreate();
    await start();
    await start();

    expect(await mcpCreate()).toBe(true);
    expect((await storedUser())?.migrations).toEqual(['mcpServers.create']);
  });

  it('records the migration on a fresh install so a later grant survives', async () => {
    await start();
    expect(await mcpCreate()).toBe(false);
    expect((await storedUser())?.migrations).toEqual(['mcpServers.create']);

    await grantCreate();
    await start();

    expect(await mcpCreate()).toBe(true);
  });

  it('applies explicit interface.mcpServers.create over the stored value on every start', async () => {
    await seedStaleUser();
    await start();
    await grantCreate();

    await start({ interface: { mcpServers: { create: false } } });
    expect(await mcpCreate()).toBe(false);

    await start({ interface: { mcpServers: { create: true } } });
    expect(await mcpCreate()).toBe(true);
  });

  it('keeps an explicit create: true and runs the correction once the config omits it', async () => {
    await seedStaleUser();

    await start({ interface: { mcpServers: { create: true } } });
    expect(await mcpCreate()).toBe(true);
    expect((await storedUser())?.migrations).toBeUndefined();

    await start();
    expect(await mcpCreate()).toBe(false);
    expect((await storedUser())?.migrations).toEqual(['mcpServers.create']);
  });

  it('leaves the migration pending when the correction write does not land', async () => {
    await seedStaleUser();

    await start({}, { updateAccessPermissions: jest.fn().mockResolvedValue(undefined) });
    expect(await mcpCreate()).toBe(true);
    expect((await storedUser())?.migrations).toBeUndefined();

    await start();
    expect(await mcpCreate()).toBe(false);
    expect((await storedUser())?.migrations).toEqual(['mcpServers.create']);
  });

  it('finishes startup and retries the migration when recording it fails', async () => {
    await seedStaleUser();
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

    await start({}, { markRoleMigration: jest.fn().mockRejectedValue(new Error('db down')) });
    expect(await mcpCreate()).toBe(false);
    expect((await storedUser())?.migrations).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("could not record the 'mcpServers.create' migration"),
      expect.anything(),
    );
    warn.mockRestore();

    await grantCreate();
    await start();
    expect(await mcpCreate()).toBe(false);
    expect((await storedUser())?.migrations).toEqual(['mcpServers.create']);
  });

  it('leaves the correction to startup when a reload skips migrations', async () => {
    await seedStaleUser();

    await start({}, { migrate: false, markRoleMigration: undefined });
    expect(await mcpCreate()).toBe(true);
    expect((await storedUser())?.migrations).toBeUndefined();

    await start();
    expect(await mcpCreate()).toBe(false);
    expect((await storedUser())?.migrations).toEqual(['mcpServers.create']);
  });

  it('records the migration per tenant role', async () => {
    await start();
    await grantCreate();
    await seedStaleUser('tenant-a');

    await start({}, { tenantId: 'tenant-a' });

    expect(await mcpCreate('tenant-a')).toBe(false);
    expect((await storedUser('tenant-a'))?.migrations).toEqual(['mcpServers.create']);
    expect(await mcpCreate()).toBe(true);
  });
});
