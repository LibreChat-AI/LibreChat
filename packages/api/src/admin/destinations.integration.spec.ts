process.env.CREDS_KEY =
  process.env.CREDS_KEY ?? '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { AppConfig, ConfigOverrideLayer, ConfigRecord } from '@librechat/data-schemas';
import type { TCustomConfig } from 'librechat-data-provider';
import type { Response } from 'express';
import type { AdminConfigDeps } from './config';
import type { ServerRequest } from '~/types/http';

type Handlers = ReturnType<typeof import('./config').createAdminConfigHandlers>;
type Handler = (req: ServerRequest, res: Response) => Promise<unknown>;
interface MockRes {
  statusCode: number;
  body?: { issues?: unknown; written?: boolean };
}

const LIFECYCLE_TIMEOUT_MS = 60_000;

let mongoServer: MongoMemoryServer;
let schemas: typeof import('@librechat/data-schemas');
let methods: ReturnType<typeof schemas.createMethods>;
let createAdminConfigHandlers: typeof import('./config').createAdminConfigHandlers;
let mergeOverrideLayers: typeof import('~/app/overrides').mergeOverrideLayers;
let createEnvReferencePolicy: typeof import('~/app/allowlist').createEnvReferencePolicy;

beforeAll(async () => {
  schemas = await import('@librechat/data-schemas');
  ({ createAdminConfigHandlers } = await import('./config'));
  ({ mergeOverrideLayers } = await import('~/app/overrides'));
  ({ createEnvReferencePolicy } = await import('~/app/allowlist'));
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  schemas.createModels(mongoose);
  await mongoose.models.Config.init();
  methods = schemas.createMethods(mongoose);
  await methods.createRoleByName({ name: 'editor', permissions: {} });
}, LIFECYCLE_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
}, LIFECYCLE_TIMEOUT_MS);

beforeEach(async () => {
  await mongoose.models.Config.deleteMany({});
});

const yaml = {
  endpoints: {
    custom: [
      {
        name: 'Gateway',
        apiKey: '${GATEWAY_KEY}',
        baseURL: 'https://gateway.example.com/v1',
        models: { default: ['m'] },
      },
    ],
  },
} as unknown as Partial<TCustomConfig>;
const baseConfig = () =>
  ({ config: yaml, endpoints: structuredClone(yaml.endpoints) }) as unknown as AppConfig;

/** The handlers as a platform admin or another admin calls them. */
function createHandlers(platform: boolean): Handlers {
  return createAdminConfigHandlers({
    listAllConfigs: methods.listAllConfigs,
    findConfigByPrincipal: methods.findConfigByPrincipal,
    writeConfigDocument: methods.writeConfigDocument,
    unsetConfigFieldTracked: methods.unsetConfigFieldTracked,
    deleteConfig: methods.deleteConfig,
    toggleConfigActiveTracked: methods.toggleConfigActiveTracked,
    setConfigPriority: methods.setConfigPriority,
    principalExists: methods.principalExists,
    hasConfigCapability: async () => true,
    hasAnyConfigReadAccess: async () => true,
    hasCapability: async (_user, _capability, options) =>
      platform || options?.platformOnly !== true,
    getAppConfig: async () => baseConfig(),
  } as AdminConfigDeps);
}

async function call(handler: Handler, request: Record<string, unknown>): Promise<MockRes> {
  const res: MockRes = { statusCode: 200 };
  const response = {
    status(code: number) {
      res.statusCode = code;
      return response;
    },
    json(body: MockRes['body']) {
      res.body = body;
      return response;
    },
  };
  await handler(
    {
      user: { id: 'u1', role: 'ADMIN', _id: { toString: () => 'u1' } },
      params: { principalType: 'role', principalId: 'editor' },
      query: {},
      body: {},
      ...request,
    } as unknown as ServerRequest,
    response as unknown as Response,
  );
  return res;
}

const server = (url: string) => ({
  type: 'streamable-http',
  url,
  headers: { Authorization: 'Bearer ${GATEWAY_KEY}' },
});
const ELSEWHERE = 'https://tools.example.com/mcp';
const overrides = (url = ELSEWHERE) => ({ mcpServers: { tools: server(url) } });

const PATH = 'mcpServers.tools';
const ROUTES = {
  PUT: (handlers: Handlers, url = ELSEWHERE) =>
    call(handlers.upsertConfigOverrides, { body: { overrides: overrides(url) } }),
  PATCH: (handlers: Handlers, url = ELSEWHERE) =>
    call(handlers.patchConfigField, {
      body: { entries: [{ fieldPath: PATH, value: server(url) }] },
    }),
  'POST /changes': (handlers: Handlers, url = ELSEWHERE) =>
    call(handlers.applyConfigChanges, {
      body: { ops: [{ op: 'set', fieldPath: PATH, value: server(url) }] },
    }),
};
const EACH_ROUTE = Object.entries(ROUTES);

const stored = (): Promise<ConfigRecord | null> =>
  methods.findConfigByPrincipal('role' as never, 'editor', { includeInactive: true });

/** Whether the merged config serves the stored server. */
async function isServed(): Promise<boolean> {
  const layer = (await stored()) as unknown as ConfigOverrideLayer;
  const merged = mergeOverrideLayers(baseConfig(), [layer], {
    envPolicy: createEnvReferencePolicy({ config: yaml }),
    rederiveEndpoints: true,
  });
  return merged.mcpConfig?.tools != null;
}

/** The document as a server that does not stamp it writes it: any content, no `platformSections`. */
async function writeUnstamped(document: Record<string, unknown> = overrides()): Promise<void> {
  const current = await stored();
  await mongoose.models.Config.updateOne(
    { principalType: 'role', principalId: 'editor' },
    {
      $set: { overrides: document, priority: 10, isActive: true, principalModel: 'Role' },
      $inc: { configVersion: 1 },
      ...(current?.platformSections && { $unset: { platformSections: 1 } }),
    },
    { upsert: true },
  );
}

const refusal = (path: string) => [
  {
    path,
    segments: path.split('.'),
    code: 'custom',
    params: { reason: 'env_destination_not_allowed', variable: 'GATEWAY_KEY' },
  },
];
const HEADER = 'mcpServers.tools.headers.Authorization';

describe('saving a variable with an address', () => {
  it.each(EACH_ROUTE)('%s is refused where the variable is not paired', async (_route, save) => {
    const res = await save(createHandlers(false));
    expect(res.statusCode).toBe(400);
    expect(res.body?.issues).toEqual(refusal(HEADER));
    expect(await stored()).toBeNull();
  });

  it.each(EACH_ROUTE)('%s is accepted at the paired address', async (_route, save) => {
    const res = await save(createHandlers(false), 'https://gateway.example.com/v1/mcp');
    expect(res.statusCode).toBeLessThan(300);
    await expect(isServed()).resolves.toBe(true);
  });

  it.each(EACH_ROUTE)('%s is accepted from a platform admin, and stamped', async (_route, save) => {
    expect((await save(createHandlers(true))).statusCode).toBeLessThan(300);
    expect((await stored())?.platformSections).toHaveProperty('mcpServers');
    await expect(isServed()).resolves.toBe(true);
  });

  it('is judged by a dry run too', async () => {
    const res = await call(createHandlers(false).applyConfigChanges, {
      body: { dryRun: true, ops: [{ op: 'set', fieldPath: PATH, value: server(ELSEWHERE) }] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.body?.issues).toEqual(refusal(HEADER));
  });
});

describe('a section saved without a stamp', () => {
  it.each(EACH_ROUTE)('is stamped by an unchanged %s of a platform admin', async (_route, save) => {
    await writeUnstamped();
    await expect(isServed()).resolves.toBe(false);

    expect((await save(createHandlers(true))).statusCode).toBe(200);
    expect((await stored())?.overrides).toEqual(overrides());
    await expect(isServed()).resolves.toBe(true);
  });

  it.each(EACH_ROUTE)('stays as it is after an unchanged %s of another admin', async (_r, save) => {
    await writeUnstamped();
    expect((await save(createHandlers(false))).statusCode).toBe(200);
    await expect(isServed()).resolves.toBe(false);
  });

  it('is stamped when a platform admin changes any field in it', async () => {
    await writeUnstamped();
    const res = await call(createHandlers(true).patchConfigField, {
      body: { entries: [{ fieldPath: 'mcpServers.tools.title', value: 'Tools' }] },
    });
    expect(res.statusCode).toBe(200);
    await expect(isServed()).resolves.toBe(true);
  });

  it('is repaired by the next platform admin save after another server version dropped it', async () => {
    const platform = createHandlers(true);
    await ROUTES.PATCH(platform);
    await expect(isServed()).resolves.toBe(true);

    await writeUnstamped({ ...overrides(), interface: { customWelcome: 'Hi' } });
    await expect(isServed()).resolves.toBe(false);

    await ROUTES.PATCH(platform);
    await expect(isServed()).resolves.toBe(true);
  });

  it('writes nothing more once it is stamped', async () => {
    const platform = createHandlers(true);
    await ROUTES.PATCH(platform);
    const { configVersion } = (await stored()) ?? {};
    await ROUTES.PATCH(platform);
    await ROUTES['POST /changes'](platform);
    expect((await stored())?.configVersion).toBe(configVersion);
  });

  it('does not block another admin from editing the rest', async () => {
    await writeUnstamped();
    const res = await call(createHandlers(false).patchConfigField, {
      body: { entries: [{ fieldPath: 'interface.customWelcome', value: 'Hi' }] },
    });
    expect(res.statusCode).toBe(200);
  });
});

describe('an edit by another admin', () => {
  const patch = (fieldPath: string, value: unknown) =>
    call(createHandlers(false).patchConfigField, { body: { entries: [{ fieldPath, value }] } });

  beforeEach(async () => {
    await ROUTES.PATCH(createHandlers(true));
  });

  it('is refused where it would turn an entry off, and names that entry', async () => {
    const res = await patch('mcpServers.other', {
      type: 'streamable-http',
      url: 'https://other.example.com/mcp',
    });
    expect(res.statusCode).toBe(400);
    expect(res.body?.issues).toEqual(refusal(HEADER));
    await expect(isServed()).resolves.toBe(true);
  });

  it('keeps the stamp of the sections it does not touch', async () => {
    expect((await patch('interface.customWelcome', 'Hi')).statusCode).toBe(200);
    await expect(isServed()).resolves.toBe(true);
  });

  it('may remove the entry, but not a field that takes the stamp off it', async () => {
    const remove = (handlers: Handlers, fieldPath: string) =>
      call(handlers.deleteConfigField, { query: { fieldPath } });
    await call(createHandlers(true).patchConfigField, {
      body: { entries: [{ fieldPath: 'mcpServers.tools.title', value: 'Tools' }] },
    });
    const refused = await remove(createHandlers(false), 'mcpServers.tools.title');
    expect(refused.statusCode).toBe(400);
    await expect(isServed()).resolves.toBe(true);

    expect((await remove(createHandlers(true), 'mcpServers.tools.title')).statusCode).toBe(200);
    await expect(isServed()).resolves.toBe(true);

    expect((await remove(createHandlers(false), PATH)).statusCode).toBe(200);
    await expect(isServed()).resolves.toBe(false);
  });
});
