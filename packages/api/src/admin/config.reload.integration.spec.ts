import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { SystemRoles, Permissions, PermissionTypes } from 'librechat-data-provider';
import {
  runAsSystem,
  createMethods,
  createModels,
  loadDefaultInterface,
} from '@librechat/data-schemas';
import type { TConfigDefaults, TCustomConfig } from 'librechat-data-provider';
import type { AppConfig, CacheStore, IRole } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { InterfacePermissionDeps } from '~/app/permissions';
import type { ConfigReloadReport } from '~/app/invalidation';
import type { ServerRequest } from '~/types/http';
import { createInterfacePermissionSync, updateInterfacePermissions } from '~/app/permissions';
import { createAdminConfigHandlers } from './config';

let mongoServer: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;

/** The role cache, shared by every read and write as the app's ROLES store is. */
const roles = new Map<string, unknown>();
const cache: CacheStore = {
  get: async (key) => roles.get(key),
  set: async (key, value) => {
    roles.set(key, value);
    return true;
  },
};

/** The librechat.yaml the next reload loads. */
let file: TCustomConfig = { version: '1.0.0' } as TCustomConfig;

async function build(config: TCustomConfig): Promise<AppConfig> {
  const configDefaults = { interface: {} } as TConfigDefaults;
  const interfaceConfig = await loadDefaultInterface({ config, configDefaults });
  return { config, interfaceConfig } as unknown as AppConfig;
}

const report: ConfigReloadReport = { cleared: true, loaded: { ok: true }, broadcast: 'none' };

/** Startup's role methods as `api/server/index.js` wires them. */
function startupDeps(): InterfacePermissionDeps {
  return {
    getRoleByName: methods.getRoleByName,
    updateAccessPermissions: (name, update, role) =>
      methods.updateAccessPermissions(
        name,
        update as Record<string, Record<string, boolean>>,
        role ?? undefined,
      ),
  };
}

type ReadRole = InterfacePermissionDeps['getRoleByName'];

function createHandlers(getRoleByName: ReadRole) {
  const getAppConfig = jest.fn(async () => build(file));
  const sync = createInterfacePermissionSync({
    getRoleByName,
    getAppConfig,
    setRolePermissions: methods.setRolePermissions,
  });
  return createAdminConfigHandlers({
    listAllConfigs: jest.fn(),
    findConfigByPrincipal: jest.fn(),
    writeConfigDocument: jest.fn(),
    unsetConfigFieldTracked: jest.fn(),
    deleteConfig: jest.fn(),
    toggleConfigActiveTracked: jest.fn(),
    hasConfigCapability: jest.fn().mockResolvedValue(true),
    getAppConfig,
    reloadConfigCaches: jest.fn().mockResolvedValue(report),
    syncInterfacePermissions: sync,
  });
}

function mockRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(data: unknown) {
      res.body = data;
      return res;
    },
  };
  return res;
}

async function reload(
  getRoleByName: ReadRole = methods.getRoleByName,
): Promise<ReturnType<typeof mockRes>> {
  const req = {
    user: { id: 'u1', role: SystemRoles.ADMIN, _id: { toString: () => 'u1' } },
    params: {},
    body: {},
    query: {},
  } as Partial<ServerRequest> as ServerRequest;
  const res = mockRes();
  await createHandlers(getRoleByName).reloadConfig(req, res as unknown as Response);
  return res;
}

/** Startup's seeding of `config` over freshly created roles, as `api/server/index.js` runs it. */
async function start(config: TCustomConfig): Promise<void> {
  file = config;
  const appConfig = await build(config);
  await runAsSystem(() =>
    updateInterfacePermissions({
      ...startupDeps(),
      markRoleMigration: methods.markRoleMigration,
      appConfig,
    }),
  );
}

/** What a request reads: the cached role, as permission checks do. */
async function permissions(role: string): Promise<IRole['permissions'] | undefined> {
  return (await methods.getRoleByName(role)).permissions;
}

/** What the database holds, past the cache. */
async function stored(role: string): Promise<IRole['permissions'] | undefined> {
  const doc = await mongoose.models.Role.findOne({ name: role }).lean<IRole>();
  return doc?.permissions;
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose, { getCache: () => cache });
});

beforeEach(async () => {
  await mongoose.models.Role.deleteMany({});
  roles.clear();
  await methods.initializeRoles();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

const base = { version: '1.0.0' } as TCustomConfig;

describe('POST /api/admin/config/reload applies interface permissions', () => {
  it('grants agent events to every base role once the reloaded file turns them on', async () => {
    await start(base);
    /** Read once, so the role cache holds the pre-reload role. */
    expect((await permissions(SystemRoles.ADMIN))?.[PermissionTypes.AGENT_EVENTS]).toEqual({
      [Permissions.USE]: false,
      [Permissions.CREATE]: false,
    });

    file = { ...base, interface: { agentEvents: { use: true, create: true } } } as TCustomConfig;
    const res = await reload();

    expect(res.statusCode).toBe(200);
    for (const role of [SystemRoles.ADMIN, SystemRoles.USER]) {
      const expected = { [Permissions.USE]: true, [Permissions.CREATE]: true };
      expect((await stored(role))?.[PermissionTypes.AGENT_EVENTS]).toEqual(expected);
      expect((await permissions(role))?.[PermissionTypes.AGENT_EVENTS]).toEqual(expected);
    }
  });

  it('applies any interface permission field the same way, not only agent events', async () => {
    await start(base);
    expect((await permissions(SystemRoles.USER))?.[PermissionTypes.PROMPTS]?.USE).toBe(true);

    file = {
      ...base,
      interface: { prompts: { use: false }, temporaryChat: false },
    } as TCustomConfig;
    await reload();

    for (const role of [SystemRoles.ADMIN, SystemRoles.USER]) {
      const perms = await permissions(role);
      expect(perms?.[PermissionTypes.PROMPTS]?.[Permissions.USE]).toBe(false);
      expect(perms?.[PermissionTypes.TEMPORARY_CHAT]?.[Permissions.USE]).toBe(false);
    }
  });

  it('keeps a permission an admin changed by hand when the file does not set it', async () => {
    await start(base);
    /** What PUT /api/roles/USER/agents writes. */
    await methods.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.AGENTS]: { [Permissions.USE]: false },
    });

    file = { ...base, interface: { agentEvents: { use: true, create: true } } } as TCustomConfig;
    await reload();

    const perms = await stored(SystemRoles.USER);
    expect(perms?.[PermissionTypes.AGENTS]?.[Permissions.USE]).toBe(false);
    expect(perms?.[PermissionTypes.AGENT_EVENTS]?.[Permissions.USE]).toBe(true);
  });

  it('leaves a granted permission in place when the field is removed from the file, as a restart does', async () => {
    await start({
      ...base,
      interface: { agentEvents: { use: true, create: true } },
    } as TCustomConfig);

    file = base;
    await reload();

    expect((await stored(SystemRoles.ADMIN))?.[PermissionTypes.AGENT_EVENTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
    });
  });

  it('writes only the fields the file names on each role, keeping the rest of each role', async () => {
    await start(base);
    await methods.updateAccessPermissions(SystemRoles.ADMIN, {
      [PermissionTypes.SKILLS]: { [Permissions.CREATE]: false },
      [PermissionTypes.AGENT_EVENTS]: { [Permissions.CREATE]: true },
    });
    await methods.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: false },
    });

    /** `use` alone: the stored CREATE of each role is not the file's to change. */
    file = { ...base, interface: { agentEvents: { use: true } } } as TCustomConfig;
    await reload();

    const admin = await stored(SystemRoles.ADMIN);
    const user = await stored(SystemRoles.USER);
    expect(admin?.[PermissionTypes.AGENT_EVENTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: true,
    });
    expect(user?.[PermissionTypes.AGENT_EVENTS]).toEqual({
      [Permissions.USE]: true,
      [Permissions.CREATE]: false,
    });
    expect(admin?.[PermissionTypes.SKILLS]?.[Permissions.CREATE]).toBe(false);
    expect(user?.[PermissionTypes.BOOKMARKS]?.[Permissions.USE]).toBe(false);
  });

  it('keeps an admin edit made between the reload reading a role and writing it', async () => {
    await start(base);
    expect((await stored(SystemRoles.USER))?.[PermissionTypes.AGENTS]?.[Permissions.USE]).toBe(
      true,
    );
    /** The reload reads USER, then PUT /api/roles/USER/agents revokes AGENTS.USE before it writes. */
    const interleaved: ReadRole = async (name, fields) => {
      const role = await methods.getRoleByName(name, fields);
      if (name === SystemRoles.USER) {
        await methods.setRolePermissions(SystemRoles.USER, PermissionTypes.AGENTS, {
          [Permissions.USE]: false,
        });
      }
      return role;
    };

    file = { ...base, interface: { agentEvents: { use: true, create: true } } } as TCustomConfig;
    const res = await reload(interleaved);

    expect(res.statusCode).toBe(200);
    const user = await stored(SystemRoles.USER);
    expect(user?.[PermissionTypes.AGENTS]?.[Permissions.USE]).toBe(false);
    expect(user?.[PermissionTypes.AGENT_EVENTS]?.[Permissions.USE]).toBe(true);
  });

  it('answers CONFIG_RELOAD_FAILED when the database refuses a role write, and a retry applies it', async () => {
    await start(base);
    const refuse = jest
      .spyOn(mongoose.models.Role, 'findOneAndUpdate')
      .mockImplementationOnce(() => {
        throw new Error('write refused');
      });

    file = { ...base, interface: { agentEvents: { use: true, create: true } } } as TCustomConfig;
    const res = await reload();
    refuse.mockRestore();

    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to reload config', code: 'CONFIG_RELOAD_FAILED' });
    expect(JSON.stringify(res.body)).not.toContain('write refused');

    expect((await reload()).statusCode).toBe(200);
    for (const role of [SystemRoles.ADMIN, SystemRoles.USER]) {
      expect((await stored(role))?.[PermissionTypes.AGENT_EVENTS]).toEqual({
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
      });
    }
  });

  it('keeps a USER MCP create grant an admin set, which only startup corrects', async () => {
    await start(base);
    /** What PUT /api/roles/USER/mcp-servers writes. */
    await methods.setRolePermissions(SystemRoles.USER, PermissionTypes.MCP_SERVERS, {
      [Permissions.CREATE]: true,
    });

    file = { ...base, interface: { agentEvents: { use: true, create: true } } } as TCustomConfig;
    expect((await reload()).statusCode).toBe(200);

    const user = await stored(SystemRoles.USER);
    expect(user?.[PermissionTypes.MCP_SERVERS]?.[Permissions.CREATE]).toBe(true);
    expect(user?.[PermissionTypes.AGENT_EVENTS]?.[Permissions.USE]).toBe(true);
  });
});
