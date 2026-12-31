import { Keyv } from 'keyv';
import express from 'express';
import { inspect } from 'util';
import request from 'supertest';
import mongoose from 'mongoose';
import { createServer } from 'http';
import { randomUUID } from 'crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { createMethods, createModels, AppService, logger } from '@librechat/data-schemas';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  Permissions,
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PermissionTypes,
  agentsEndpointSchema,
  exhibitsConfigSchema,
} from 'librechat-data-provider';
import type { TArtifactLive, TLiveCall, TLiveLine, TLiveQuestion } from 'librechat-data-provider';
import type { AllMethods, AppConfig, ArtifactOrigin, IUser } from '@librechat/data-schemas';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { IncomingHttpHeaders } from 'http';
import type { AddressInfo } from 'net';
import type { OboTokenResolver, UpstreamTokenProvider } from '~/mcp/oauth/obo';
import type { MCPOptions, ParsedServerConfig } from '~/mcp/types';
import type { Declared, LiveService } from './service';
import type { AdminAuditEvent } from '~/admin/audit';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import type { LiveHandlers } from './handlers';
import type { LiveSession } from './servers';
import { clearToolApprovalHooks, registerToolApprovalHook } from '~/agents/hitl/hooks';
import { registryStatusCache } from '~/mcp/registry/cache/RegistryStatusCache';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { createLiveHandlers, createLiveLimiter } from './handlers';
import { createMCPAppBindingCodec } from '~/mcp/apps/binding';
import { limitExchanges } from '~/mcp/oauth/exchange';
import { FlowStateManager } from '~/flow/manager';
import { createArtifactAccess } from '../access';
import { createLiveService } from './service';
import { createLiveServers } from './servers';
import { MCPManager } from '~/mcp/MCPManager';
import { createCallCounter } from './limits';
import { approveTool } from './approve';
import { writeCalls } from './declare';

jest.mock('~/cluster', () => ({ isLeader: jest.fn().mockResolvedValue(true) }));
/** The keys for it are read from the environment when the module is loaded. */
jest.mock('~/crypto/credentials', () => ({
  ...jest.requireActual<typeof import('~/crypto/credentials')>('~/crypto/credentials'),
  decryptCredential: async (value: string) => value,
}));

jest.setTimeout(30_000);

const ROLE = 'READER';
const SECRET = 'secret of the server';
const limits = {
  fileSize: 1_000,
  versionSize: 10_000,
  files: 10,
  versions: 10,
  labelled: 5,
  uploads: 2,
};

interface Setup extends Partial<Tool> {
  run?: (args: Record<string, unknown>, signal: AbortSignal) => Promise<CallToolResult>;
}
type Tools = Record<string, Setup>;

interface Received {
  tool: string;
  args: Record<string, unknown>;
  key?: string;
  headers: IncomingHttpHeaders;
}

/** An MCP server on this computer that keeps what it receives. */
async function startServer(tools: Tools) {
  const received: Received[] = [];
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const state = {
    tools,
    received,
    /** The headers of every request, whatever it was for. */
    requests: [] as IncomingHttpHeaders[],
    accepts: undefined as ((headers: IncomingHttpHeaders) => boolean) | undefined,
    running: 0,
    most: 0,
    cancelled: 0,
    sessions: 0,
    isLocked: false,
  };

  const open = async (): Promise<StreamableHTTPServerTransport> => {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        state.sessions += 1;
        transports.set(id, transport);
      },
    });
    const mcp = new Server({ name: 'test', version: '1.0.0' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: Object.entries(state.tools).map(([name, { run: _run, ...tool }]) => ({
        name,
        inputSchema: { type: 'object' as const },
        ...tool,
      })),
    }));
    mcp.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal, requestInfo }) => {
      const args = params.arguments ?? {};
      const key = requestInfo?.headers['x-key'];
      const found = { tool: params.name, args, ...(typeof key === 'string' && { key }) };
      /** Beside the rest, so that only a test that wants to know has to look at them. */
      received.push(
        Object.defineProperty({ ...found, headers: {} }, 'headers', {
          value: requestInfo?.headers ?? {},
          enumerable: false,
        }),
      );
      state.running += 1;
      state.most = Math.max(state.most, state.running);
      signal.addEventListener('abort', () => (state.cancelled += 1), { once: true });
      try {
        return (
          (await state.tools[params.name]?.run?.(args, signal)) ?? {
            content: [{ type: 'text', text: `${params.name} for ${String(key)}` }],
          }
        );
      } finally {
        state.running -= 1;
      }
    });
    await mcp.connect(transport);
    return transport;
  };

  const http = createServer(async (req, res) => {
    state.requests.push(req.headers);
    if (state.isLocked || state.accepts?.(req.headers) === false) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      return;
    }
    const id = req.headers['mcp-session-id'];
    const known = typeof id === 'string' ? transports.get(id) : undefined;
    await (known ?? (await open())).handleRequest(req, res);
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address() as AddressInfo;
  return Object.assign(state, {
    address: `127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}/mcp`,
    close: async () => {
      await Promise.all([...transports.values()].map((transport) => transport.close()));
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
    },
  });
}
type TestServer = Awaited<ReturnType<typeof startServer>>;

const reads = (setup: Setup = {}): Setup => ({ annotations: { readOnlyHint: true }, ...setup });
const text = (value: string): CallToolResult => ({ content: [{ type: 'text', text: value }] });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let mongo: MongoMemoryServer;
let db: AllMethods;
let base: AppConfig;
let servers: TestServer[] = [];
let registry: MCPServersRegistry;
let manager: MCPManager;
let app: express.Express;
let service: LiveService;
let live: Record<string, unknown>;
let toolApproval: Record<string, unknown> | undefined;
let mcpConfig: Record<string, MCPOptions>;
let adjust: (name: string, config: ParsedServerConfig) => ParsedServerConfig;
let requireAudit: boolean;
let beforeServer: (name: string) => Promise<unknown>;
let onAudit: () => Promise<unknown>;
let exchange: OboTokenResolver | undefined;
/** The sign-in of each person, as their request has it. */
const signIns = new Map<string, UpstreamTokenProvider | undefined>();
const audited: AdminAuditEvent[] = [];
const logged: string[] = [];

const configNow = (): AppConfig => ({
  ...base,
  mcpConfig,
  mcpSettings: { allowedAddresses: servers.map(({ address }) => address) },
  exhibits: exhibitsConfigSchema.parse({ enabled: true, live }),
  ...(toolApproval && {
    endpoints: { ...base.endpoints, agents: agentsEndpointSchema.parse({ toolApproval }) },
  }),
});

const log = (...args: unknown[]) => void logged.push(JSON.stringify(args));

function resetSingletons(): void {
  Reflect.set(MCPServersRegistry, 'instance', undefined);
  Reflect.set(MCPManager, 'instance', null);
}

/** Starts LibreChat's side after the MCP servers, whose addresses it has to know. */
async function start(): Promise<void> {
  const addresses = servers.map(({ address }) => address);
  registry = MCPServersRegistry.createInstance(mongoose, null, addresses);
  await registryStatusCache.reset();
  await registry.reset();
  manager = await MCPManager.createInstance(
    {},
    { appBindingCodec: createMCPAppBindingCodec('secret') },
  );
  const flows = new FlowStateManager<MCPOAuthTokens | null>(new Keyv(), { ttl: 60_000, ci: true });
  service = createLiveService({
    db,
    approveTool,
    logger: { info: log, error: log },
    check: createArtifactAccess({ db, hasCapability: async () => false }),
    countCall: createCallCounter({ limiterCache: () => undefined }),
    openServers: createLiveServers({
      db,
      getManager: () => manager,
      getFlowManager: () => flows,
      tokenMethods: db,
      ensureConfigServers: async () => ({}),
      getServerConfig: async (name, userId, configs, role) => {
        await beforeServer(name);
        const config = await registry.getServerConfig(name, userId, configs, role);
        return config && adjust(name, config);
      },
      isAppServerConfig: (...args) => registry.isAppServerConfig(...args),
      oboTrustChecker: async () => true,
      exchange: exchange && limitExchanges(exchange),
    }),
  });
  const handlers = createLiveHandlers({
    service,
    logger: { error: log },
    recordAuditEntry: async (event) => {
      if (requireAudit) {
        throw new Error('no log');
      }
      audited.push(event);
      await onAudit();
    },
    createUpstreamTokenProvider: (_req, _res, { id }) => signIns.get(String(id)),
    createOAuthCredentialsChanging: () => async () => async () => undefined,
  });
  app = express();
  app.use((req, _res, next) => next(void Object.assign(req, { config: configNow() })));
  app.use(express.json());
  /** What the middleware before the routes does: finds the person and the configuration. */
  const as =
    (handler: LiveHandlers['run']): express.RequestHandler =>
    async (req, res) => {
      const user = await mongoose.models.User.findById(req.headers['x-user']);
      const found = { user, config: configNow(), auditFailClosed: requireAudit };
      await handler(Object.assign(req, found), res);
    };
  const limit = createLiveLimiter({
    limiterCache: () => undefined,
    removePorts: ({ ip }) => ip,
  });
  app.post('/:id/versions/:number/calls', limit, as(handlers.run));
  app.get('/:id/versions/:number/consent', limit, as(handlers.ask));
  app.post('/:id/versions/:number/consent', limit, as(handlers.answer));
  app.delete('/:id/consent', as(handlers.withdraw));
}

beforeAll(async () => {
  logger.silent = true;
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  db = createMethods(mongoose);
  base = await AppService({ config: {} });
  await db.seedDefaultRoles();
  await db.createRoleByName({ name: ROLE, permissions: {} });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const setRole = (use: boolean) =>
  db.updateAccessPermissions(ROLE, { [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: use } });

beforeEach(async () => {
  live = { enabled: true };
  toolApproval = undefined;
  mcpConfig = {};
  requireAudit = false;
  adjust = (_name, config) => config;
  beforeServer = async () => undefined;
  onAudit = async () => undefined;
  audited.length = 0;
  logged.length = 0;
  resetSingletons();
  /** Dropping the database instead would build all indexes again for each test. */
  const collections = (await mongoose.connection.db?.collections()) ?? [];
  const isKept = (name: string) => ['roles', 'accessroles'].includes(name);
  await Promise.all(
    collections.map((rows) => (isKept(rows.collectionName) ? undefined : rows.deleteMany({}))),
  );
  await setRole(true);
});

afterEach(async () => {
  await disconnect();
  await Promise.all(servers.map((server) => server.close()));
  servers = [];
  resetSingletons();
});

async function disconnect(): Promise<void> {
  const people = await mongoose.models.User.find().select('_id').lean<{ _id: object }[]>();
  await manager.disconnectAppServers();
  await Promise.all(people.map(({ _id }) => manager.disconnectUserConnections(String(_id))));
}

async function serve(tools: Tools): Promise<TestServer> {
  const server = await startServer(tools);
  servers.push(server);
  return server;
}

const optionsOf = (server: TestServer): MCPOptions => ({
  type: 'streamable-http',
  url: server.url,
});

/** A server of the deployment that knows people by a key of their own. */
async function addWarehouse(server: TestServer): Promise<void> {
  const added = await registry.addServer(
    'warehouse',
    {
      type: 'streamable-http',
      url: server.url,
      headers: { 'x-key': '{{KEY}}' },
      customUserVars: { KEY: { title: 'Key', description: 'Yours' } },
    },
    'CACHE',
  );
  expect(added.serverName).toBe('warehouse');
}

async function join(name: string, key: string | null = `key of ${name}`): Promise<string> {
  const user = await mongoose.models.User.create({
    name,
    role: ROLE,
    provider: 'local',
    email: `${name}@example.com`,
  });
  const userId: string = user._id.toString();
  if (key) {
    const saved = { userId, authField: 'KEY', pluginKey: 'mcp_warehouse', value: key };
    await db.updatePluginAuth(saved);
  }
  return userId;
}

async function grant(
  userId: string,
  resource: string,
  as: AccessRoleIds,
  type: ResourceType = ResourceType.ARTIFACT,
): Promise<void> {
  const role = await db.findRoleByIdentifier(as);
  if (!role) {
    throw new Error(`${as} was not seeded`);
  }
  await db.grantPermission(PrincipalType.USER, userId, type, resource, role.permBits, userId);
}

const report: TLiveCall = {
  server: 'warehouse',
  tool: 'run_report',
  arguments: { report: 'sales', limit: 200 },
  params: { region: { type: 'enum', values: ['EU', 'US'] } },
};
const EU = { name: 'sales', params: { region: 'EU' } };

interface Page {
  id: string;
  resource: string;
  author: string;
}

async function publish(
  { id, author }: Page,
  calls: Record<string, TLiveCall>,
  baseVersion = 1,
  user = author,
  origin?: ArtifactOrigin,
): Promise<void> {
  const files = [{ path: 'index.html', content: `${baseVersion}` }];
  const done = await db.publishArtifact(
    {
      files,
      baseVersion,
      artifactId: id,
      user,
      origin,
      calls: writeCalls({ calls }),
      findLinks: async () => ({ ok: true, value: [] }),
    },
    limits,
  );
  expect(done.ok).toBe(true);
}

/** An artifact of `author`, which the others may see. */
async function make(
  author: string,
  calls: Record<string, TLiveCall>,
  ...viewers: string[]
): Promise<Page> {
  const made = await db.createArtifact(
    {
      author,
      title: 'Sales',
      kind: 'html',
      files: [{ path: 'index.html', content: '1' }],
      live: { calls: writeCalls({ calls }), links: [] },
    },
    limits,
  );
  if (!made.ok) {
    throw new Error(made.error.code);
  }
  const { artifactId: id, _id } = made.value.artifact;
  const resource = _id.toString();
  await grant(author, resource, AccessRoleIds.ARTIFACT_OWNER);
  for (const viewer of viewers) {
    await grant(viewer, resource, AccessRoleIds.ARTIFACT_VIEWER);
  }
  return { id, resource, author };
}

const at = ({ id }: Page, end: string, version = 1) => `/${id}/versions/${version}/${end}`;

const ask = (user: string, page: Page, version = 1) =>
  request(app)
    .get(at(page, 'consent', version))
    .set('x-user', user);
const answer = (user: string, page: Page, body: object, version = 1) =>
  request(app)
    .post(at(page, 'consent', version))
    .set('x-user', user)
    .send(body);

const collect = (
  res: request.Response,
  done: (error: Error | null, body: string) => void,
): void => {
  let body = '';
  res.on('data', (chunk) => (body += String(chunk)));
  res.on('end', () => done(null, body));
};

const send = (user: string, page: Page, calls: object[], version = 1) =>
  request(app)
    .post(at(page, 'calls', version))
    .set('x-user', user)
    .send({ calls });

/** The answers in the order in which they came. */
async function lines(
  user: string,
  page: Page,
  calls: object[] = [EU],
  version = 1,
): Promise<TLiveLine[]> {
  const res = await send(user, page, calls, version).buffer(true).parse(collect);
  expect(res.status).toBe(200);
  const body: string = res.body;
  return body
    .trimEnd()
    .split('\n')
    .map((line): TLiveLine => JSON.parse(line));
}

/** `ok` or the code of each answer, by the place of its call. */
async function run(
  user: string,
  page: Page,
  calls: object[] = [EU],
  version = 1,
): Promise<string[]> {
  const codes: string[] = [];
  for (const line of await lines(user, page, calls, version)) {
    if ('index' in line) {
      codes[line.index] = line.ok ? 'ok' : line.code;
    }
  }
  return codes;
}

/** Agrees to everything that is offered, or to the calls that are named. */
async function agree(
  user: string,
  page: Page,
  { allow, version = 1 }: { allow?: string[]; version?: number } = {},
): Promise<TLiveQuestion> {
  const { body: question }: { body: TLiveQuestion } = await ask(user, page, version).expect(200);
  const names = allow ?? question.offers.map(({ name }) => name);
  await answer(user, page, { stamp: question.stamp, allow: names }, version).expect(200);
  return question;
}

/** One server of the deployment, one page on it, and a person who has agreed to its call. */
async function setUp(
  tools: Tools = { run_report: reads() },
  calls: Record<string, TLiveCall> = { sales: report },
) {
  const server = await serve(tools);
  await start();
  await addWarehouse(server);
  const [author, viewer] = [await join('author'), await join('viewer')];
  const page = await make(author, calls, viewer);
  await agree(viewer, page);
  return { server, author, viewer, page };
}

describe('calls of a page', () => {
  it('gives two people two results, each from a connection of their own', async () => {
    const { server, author, viewer, page } = await setUp();
    await agree(author, page);
    const results = await Promise.all([lines(author, page), lines(viewer, page)]);
    expect(results).toEqual(
      ['author', 'viewer'].map((name, index) => [
        { user: [author, viewer][index] },
        {
          index: 0,
          ok: true,
          result: { content: [{ type: 'text', text: `run_report for key of ${name}` }] },
        },
      ]),
    );
    const args = { report: 'sales', limit: 200, region: 'EU' };
    expect(server.received).toHaveLength(2);
    expect(server.received).toEqual(
      expect.arrayContaining([
        { tool: 'run_report', args, key: 'key of author' },
        { tool: 'run_report', args, key: 'key of viewer' },
      ]),
    );
  });

  it('uses the connection of the chats again', async () => {
    const { server, viewer, page } = await setUp();
    const before = server.sessions;
    await run(viewer, page);
    await run(viewer, page);
    expect(server.sessions).toBe(before);
  });

  it('answers each call as soon as it is ready', async () => {
    const slow = reads({ run: async () => (await wait(300), text('slow')) });
    const { viewer, page } = await setUp(
      { slow, run_report: reads() },
      { slow: { ...report, tool: 'slow', params: {} }, sales: report },
    );
    const order = (await lines(viewer, page, [{ name: 'slow' }, EU])).flatMap((line) =>
      'index' in line ? [line.index] : [],
    );
    expect(order).toEqual([1, 0]);
  });

  it('passes on text and structured data, and nothing that leads elsewhere', async () => {
    const run = async (): Promise<CallToolResult> => ({
      content: [
        { type: 'text', text: 'rows', _meta: { hidden: SECRET } },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        { type: 'resource', resource: { uri: 'ui://page', text: SECRET } },
        { type: 'resource_link', uri: 'https://example.com', name: SECRET },
      ],
      structuredContent: { rows: [1, 2] },
      _meta: { ui: { resourceUri: 'ui://page' }, hidden: SECRET },
    });
    const { viewer, page } = await setUp({ run_report: reads({ run }) });
    expect((await lines(viewer, page))[1]).toEqual({
      index: 0,
      ok: true,
      result: { content: [{ type: 'text', text: 'rows' }], structuredContent: { rows: [1, 2] } },
    });
  });

  it.each([
    ['failed', async () => ({ ...text(SECRET), isError: true })],
    [
      'failed',
      async () => {
        throw new Error(SECRET);
      },
    ],
    ['too_large', async () => text(SECRET.repeat(200))],
  ])('says only %s, and nothing of it in the log', async (code, run) => {
    live = { enabled: true, mcp: { maxResultKB: 1 } };
    const { viewer, page } = await setUp({ run_report: reads({ run }) });
    logged.length = 0;
    expect((await lines(viewer, page))[1]).toEqual({ index: 0, ok: false, code });
    expect(logged).toHaveLength(1);
    expect(logged.join()).toContain(`"code":"${code}"`);
    expect(logged.join()).not.toContain(SECRET);
    expect(logged.join()).not.toContain('"EU"');
  });
});

describe('a page cannot', () => {
  it.each([
    ['name a call that is not declared', { name: 'other' }, 'not_allowed'],
    ['name a property of every object', { name: 'constructor' }, 'not_allowed'],
    ['send another value', { name: 'sales', params: { region: 'APAC' } }, 'invalid_params'],
    ['leave out a parameter', { name: 'sales' }, 'invalid_params'],
    [
      'send another parameter',
      { name: 'sales', params: { region: 'EU', query: 'x' } },
      'invalid_params',
    ],
    [
      'change a fixed argument',
      { name: 'sales', params: { region: 'EU', limit: 1 } },
      'invalid_params',
    ],
  ])('%s', async (_what, call, code) => {
    const { server, viewer, page } = await setUp();
    expect(await run(viewer, page, [call])).toEqual([code]);
    expect(server.received).toEqual([]);
  });

  it.each([
    ['a tool or server of its own', [{ ...EU, tool: 'x' }]],
    ['no call', []],
    ['more calls than one page collects', Array.from({ length: 11 }, () => EU)],
  ])('send %s', async (_what, calls) => {
    const { server, viewer, page } = await setUp();
    await send(viewer, page, calls).expect(400, { error: { code: 'invalid_request' } });
    expect(server.received).toEqual([]);
  });
});

type Scene = Awaited<ReturnType<typeof setUp>>;

describe('nothing reaches the server', () => {
  const setLive = (change: Record<string, unknown>) => (live = { enabled: true, ...change });

  it.each<[string, number, (scene: Scene) => unknown]>([
    ['live artifacts are switched off', 403, () => (live = {})],
    ['the person may not use servers', 403, () => setRole(false)],
    [
      'they may not see the artifact any more',
      404,
      ({ page }) => mongoose.models.AclEntry.deleteMany({ resourceId: page.resource }),
    ],
    ['the artifact is being deleted', 404, ({ page }) => db.tombstoneArtifact(page.id)],
  ])('when %s', async (_reason, status, arrange) => {
    const scene = await setUp();
    expect(await run(scene.viewer, scene.page)).toEqual(['ok']);
    scene.server.received.length = 0;
    await arrange(scene);
    await send(scene.viewer, scene.page, [EU]).expect(status);
    expect(scene.server.received).toEqual([]);
  });

  /** Each of these alone stops a call that has worked before. */
  it.each<[string, string, (scene: Scene) => unknown]>([
    [
      'the server is left out',
      'not_allowed',
      () => setLive({ mcp: { exclude: { warehouse: true } } }),
    ],
    [
      'the tool is left out',
      'not_allowed',
      () => setLive({ mcp: { exclude: { warehouse: { tools: ['run_report'] } } } }),
    ],
    ['the list is empty', 'not_allowed', () => setLive({ mcp: { allow: {} } })],
    [
      'the list has another tool',
      'not_allowed',
      () => setLive({ mcp: { allow: { warehouse: { tools: ['other'] } } } }),
    ],
    [
      'only an agent has the server',
      'not_allowed',
      () => (adjust = (_name, config) => ({ ...config, consumeOnly: true })),
    ],
    [
      'the server needs something of a chat',
      'not_allowed',
      () =>
        (adjust = (_name, config) => ({
          ...config,
          headers: { 'x-chat': '{{LIBRECHAT_BODY_CONVERSATIONID}}' },
        })),
    ],
    [
      'the server needs the company sign-in',
      'not_allowed',
      () =>
        (adjust = (_name, config) =>
          Object.assign({}, config, { obo: { scopes: 'api://x/.default' } })),
    ],
    [
      'the filter of the server leaves the tool out',
      'declined',
      () => (adjust = (_name, config) => ({ ...config, toolFilter: { exclude: ['run_report'] } })),
    ],
    ['they have no server of that name', 'not_allowed', () => registry.reset()],
    [
      'a rule denies the tool',
      'not_allowed',
      () => (toolApproval = { enabled: true, mode: 'bypass', deny: ['run_report_mcp_warehouse'] }),
    ],
    [
      'a rule wants to ask about the tool',
      'not_allowed',
      () => (toolApproval = { enabled: true, mode: 'bypass', ask: ['*_mcp_warehouse'] }),
    ],
    [
      'the mode is to ask',
      'not_allowed',
      () => (toolApproval = { enabled: true, mode: 'default' }),
    ],
    [
      'the mode is to deny',
      'not_allowed',
      () => (toolApproval = { enabled: true, mode: 'dontAsk' }),
    ],
    [
      'they have taken their consent back',
      'declined',
      ({ viewer, page }) =>
        request(app)
          .delete(`/${page.id}/consent`)
          .set('x-user', viewer)
          .expect(200, { withdrawn: true }),
    ],
    [
      'their consent has ended',
      'declined',
      () => mongoose.models.ArtifactConsent.updateMany({}, { $set: { expiresAt: new Date(0) } }),
    ],
    [
      'the server has another address',
      'declined',
      ({ server }) =>
        (adjust = (_name, config) =>
          ({ ...config, url: `${server.url}?other` }) as ParsedServerConfig),
    ],
    [
      'the server has become that of somebody else',
      'declined',
      () =>
        (adjust = (_name, config) => ({
          ...config,
          source: 'user',
          dbId: String(new mongoose.Types.ObjectId()),
        })),
    ],
    [
      'their key for the server is gone',
      'needs_connection',
      ({ viewer }) => db.deleteAllUserPluginAuths(viewer),
    ],
  ])('when %s', async (_reason, code, arrange) => {
    const scene = await setUp();
    expect(await run(scene.viewer, scene.page)).toEqual(['ok']);
    scene.server.received.length = 0;
    await arrange(scene);
    expect(await run(scene.viewer, scene.page)).toEqual([code]);
    expect(scene.server.received).toEqual([]);
  });

  it('when the server wants them to sign in, without asking anybody to', async () => {
    const { server, viewer, page } = await setUp();
    server.isLocked = true;
    await disconnect();
    expect(await run(viewer, page)).toEqual(['needs_connection']);
    /** Another configuration needs another consent, so this is seen where they are asked. */
    adjust = (_name, config) => ({ ...config, requiresOAuth: true });
    expect((await ask(viewer, page)).body.missing).toEqual([
      { name: 'sales', server: 'warehouse', code: 'needs_connection' },
    ]);
    expect(server.received).toEqual([]);
  });

  it.each<[string, Tools]>([
    ['may change something', { run_report: {}, other: reads() }],
    ['says both', { run_report: { annotations: { readOnlyHint: true, destructiveHint: true } } }],
    ['is hidden from pages', { run_report: reads({ _meta: { ui: { visibility: ['model'] } } }) }],
    ['does not exist', { other: reads() }],
  ])('when the tool %s', async (_reason, tools) => {
    const { server, viewer, page } = await setUp(tools);
    expect((await ask(viewer, page)).body).toMatchObject({
      offers: [],
      missing: [{ name: 'sales', server: 'warehouse', code: 'not_allowed' }],
    });
    expect(await run(viewer, page)).toEqual(['declined']);
    expect(server.received).toEqual([]);
  });

  it('but does when a rule or the list allows exactly this tool', async () => {
    const { viewer, page } = await setUp();
    toolApproval = { enabled: true, mode: 'default', allow: ['run_report_mcp_warehouse'] };
    expect(await run(viewer, page)).toEqual(['ok']);
    live = { enabled: true, mcp: { allow: { warehouse: { tools: ['run_report'] } } } };
    expect(await run(viewer, page)).toEqual(['ok']);
  });

  it.each<[string, Tools, string]>([
    ['the name under which a chat shows the tool', {}, 'ok'],
    ['another tool of the server', { report: reads() }, 'not_allowed'],
  ])('and follows a rule that allows %s', async (_what, others, code) => {
    const tools = { warehouse_report: reads(), ...others };
    const { server, viewer, page } = await setUp(tools, {
      sales: { ...report, tool: 'warehouse_report' },
    });
    const before = server.requests.length;
    expect(await run(viewer, page)).toEqual(['ok']);
    const { length } = server.requests;
    server.received.length = 0;
    toolApproval = { enabled: true, mode: 'dontAsk', allow: ['report_mcp_warehouse'] };
    expect(await run(viewer, page)).toEqual([code]);
    expect(server.received).toHaveLength(code === 'ok' ? 1 : 0);
    /** The server is asked for nothing more than without a rule. */
    expect(server.requests.length - length).toBeLessThanOrEqual(length - before);
    const { body }: { body: TLiveQuestion } = await ask(viewer, page).expect(200);
    expect(body.offers).toHaveLength(code === 'ok' ? 1 : 0);
  });
});

describe('a rule that wants to know where a page comes from', () => {
  afterEach(clearToolApprovalHooks);

  it('learns the agent, and the chat only for the person whose chat it is', async () => {
    const { author, viewer, page } = await setUp();
    const origin = { by: 'model' as const, agentId: 'agent_1', conversationId: 'chat-1' };
    await publish(page, { sales: report }, 1, author, origin);
    const seen: unknown[] = [];
    registerToolApprovalHook((context) => ({ executingAgentId, threadId }) => {
      const { userId, conversationId, unknown } = context;
      seen.push([userId, conversationId, executingAgentId, threadId, unknown]);
      return {};
    });
    toolApproval = { enabled: true, mode: 'bypass' };
    for (const [user, chat, unknown] of [
      [author, 'chat-1', []],
      [viewer, undefined, ['conversation']],
    ]) {
      seen.length = 0;
      await agree(String(user), page, { version: 2 });
      expect(await run(String(user), page, [EU], 2)).toEqual(['ok']);
      expect(seen.length).toBeGreaterThan(1);
      for (const told of seen) expect(told).toEqual([user, chat, 'agent_1', chat, unknown]);
    }
  });

  it('can tell a page that a person made by hand from one it knows nothing about', async () => {
    const { author, viewer, page } = await setUp();
    await publish(page, { sales: report }, 1, author, { by: 'person' });
    const seen: unknown[] = [];
    registerToolApprovalHook(({ unknown }) => {
      seen.push(unknown);
      return undefined;
    });
    toolApproval = { enabled: true, mode: 'bypass' };
    await run(viewer, page, [EU], 2);
    expect(seen.pop()).toEqual([]);
    await run(viewer, page, [EU], 1);
    expect(seen.pop()).toEqual(['agent', 'conversation']);
  });

  it('stops a call by it', async () => {
    const { author, viewer, page } = await setUp();
    const origin = { by: 'model' as const, agentId: 'agent_1' };
    await publish(page, { sales: report }, 1, author, origin);
    expect(await run(viewer, page, [EU], 2)).toEqual(['ok']);
    registerToolApprovalHook(() => ({ executingAgentId }) => ({
      decision: executingAgentId === 'agent_1' ? 'deny' : 'allow',
    }));
    toolApproval = { enabled: true, mode: 'bypass' };
    expect(await run(viewer, page, [EU], 2)).toEqual(['not_allowed']);
    expect(await run(viewer, page, [EU], 1)).toEqual(['ok']);
  });
});

describe('consent', () => {
  it('tells what the page would do, for whom and by whom', async () => {
    const { author, viewer, page } = await setUp();
    await request(app).delete(`/${page.id}/consent`).set('x-user', viewer).expect(200);
    const { body } = await ask(viewer, page).expect(200);
    expect(body).toEqual({
      user: viewer,
      maker: { id: author, name: 'author' },
      publisher: { id: author, name: 'author' },
      publishedAt: expect.any(String),
      offers: [
        {
          name: 'sales',
          ...report,
          owner: 'deployment',
          isShared: false,
          kind: 'reads',
          isAllowed: false,
        },
      ],
      missing: [],
      isAnswered: false,
      stamp: expect.any(String),
    });
  });

  it('says which server gets the sign-in, by what its configuration does', async () => {
    const { viewer, page } = await setUp();
    const told = async (config: Partial<ParsedServerConfig>) => {
      adjust = (_name, found) => Object.assign({}, found, config);
      const { body }: { body: TLiveQuestion } = await ask(viewer, page).expect(200);
      return body.offers.map(({ getsSignIn }) => getsSignIn);
    };
    const signIn = (token: string) => ({ headers: { 'x-key': '{{KEY}}', 'x-sign-in': token } });
    expect(await told({})).toEqual([undefined]);
    expect(await told(signIn('{{LIBRECHAT_USER_EMAIL}}'))).toEqual([undefined]);
    for (const name of ['TOKEN', 'ACCESS_TOKEN', 'ID_TOKEN']) {
      expect(await told(signIn(`Bearer {{LIBRECHAT_OPENID_${name}}}`))).toEqual([true]);
    }
    /** In a server that a user has added the same text is sent as it is. */
    const own = { ...signIn('{{LIBRECHAT_OPENID_TOKEN}}'), source: 'user' as const };
    expect(await told(own)).toEqual([undefined]);
  });

  it('holds for the calls that were chosen, and is written to the audit log', async () => {
    const calls = { sales: report, stock: { ...report, tool: 'stock', params: {} } };
    const { server, author, viewer, page } = await setUp({ run_report: {}, stock: {} }, calls);
    audited.length = 0;
    const question = await agree(viewer, page, { allow: ['stock'] });
    expect(question.offers.map(({ kind }) => kind)).toEqual(['silent', 'silent']);
    expect(await run(viewer, page, [EU, { name: 'stock' }])).toEqual(['declined', 'ok']);
    expect(server.received.map(({ tool }) => tool)).toEqual(['stock']);
    /** A call that was left out is answered as well, so nobody asks about it each time. */
    expect((await ask(viewer, page)).body).toMatchObject({
      offers: [{ isAllowed: false }, { isAllowed: true }],
      isAnswered: true,
    });
    expect(audited).toEqual([
      expect.objectContaining({
        action: 'artifact_consent.given',
        target: { type: 'artifact', id: page.id },
        metadata: {
          version: 1,
          publisher: author,
          calls: JSON.stringify([['warehouse', 'stock', 'deployment', 'silent']]),
        },
      }),
    ]);
  });

  it('goes on when the deployment gets a new signing key, and is then kept with that', async () => {
    const { viewer, page } = await setUp();
    const use = (...secrets: string[]) =>
      Reflect.set(manager, 'appBindingCodec', createMCPAppBindingCodec(...secrets));
    const isAnswered = async () => (await ask(viewer, page)).body.isAnswered;
    try {
      use('new', 'secret');
      expect(await run(viewer, page, [EU])).toEqual(['ok']);
      expect(await isAnswered()).toBe(true);
      use('new');
      expect(await run(viewer, page, [EU])).toEqual(['declined']);
      expect(await isAnswered()).toBe(false);

      use('new', 'secret');
      await agree(viewer, page);
      use('new');
      expect(await run(viewer, page, [EU])).toEqual(['ok']);
      expect(await isAnswered()).toBe(true);
    } finally {
      use('secret');
    }
  });

  it('is not kept if the audit log needs it and does not take it', async () => {
    const { viewer, page } = await setUp();
    await request(app).delete(`/${page.id}/consent`).set('x-user', viewer).expect(200);
    const { body } = await ask(viewer, page);
    requireAudit = true;
    await answer(viewer, page, { stamp: body.stamp, allow: ['sales'] }).expect(500);
    expect(await run(viewer, page)).toEqual(['declined']);
  });

  it('can be taken back while live artifacts are switched off, whatever the log does', async () => {
    const { viewer, page } = await setUp();
    live = {};
    requireAudit = true;
    const withdraw = () => request(app).delete(`/${page.id}/consent`).set('x-user', viewer);
    expect((await withdraw()).body).toEqual({ withdrawn: true });
    expect((await withdraw()).body).toEqual({ withdrawn: false });
  });

  it('is not taken back for another person, who has signed in meanwhile', async () => {
    const { author, viewer, page } = await setUp();
    const withdraw = (user: unknown) =>
      request(app).delete(`/${page.id}/consent`).set('x-user', viewer).send({ user });
    await withdraw(author).expect(200, { withdrawn: false, isForeign: true });
    await withdraw(7).expect(400);
    expect(await run(viewer, page)).toEqual(['ok']);
    await withdraw(viewer).expect(200, { withdrawn: true });
  });

  it('is only that of the person who gave it', async () => {
    const { author, server, page } = await setUp();
    expect(await run(author, page)).toEqual(['declined']);
    expect(server.received).toEqual([]);
  });

  it('goes on for the same calls in a new version of the same person', async () => {
    const { viewer, page } = await setUp();
    await publish(page, { renamed: report });
    expect((await ask(viewer, page, 2)).body.isAnswered).toBe(true);
    expect(await run(viewer, page, [{ ...EU, name: 'renamed' }], 2)).toEqual(['ok']);
  });

  it.each<[string, TLiveCall]>([
    ['a fixed argument', { ...report, arguments: { ...report.arguments, limit: 201 } }],
    ['a value', { ...report, params: { region: { type: 'enum', values: ['EU', 'US', 'UK'] } } }],
    ['the tool', { ...report, tool: 'other' }],
  ])('is asked for again when %s changes', async (_what, changed) => {
    const { server, viewer, page } = await setUp({ run_report: reads(), other: reads() });
    await publish(page, { sales: changed });
    const { body } = await ask(viewer, page, 2);
    expect(body.isAnswered).toBe(false);
    expect(await run(viewer, page, [EU], 2)).toEqual(['declined']);
    expect(server.received).toEqual([]);
  });

  it('is asked for again when somebody else publishes', async () => {
    const { viewer, page } = await setUp();
    const editor = await join('editor');
    await publish(page, { sales: report }, 1, editor);
    expect(await run(viewer, page, [EU], 2)).toEqual(['declined']);
    const question = await agree(viewer, page, { version: 2 });
    expect(question.isAnswered).toBe(false);
    expect(question.publisher).toEqual({ id: editor, name: 'editor' });
    expect(await run(viewer, page, [EU], 2)).toEqual(['ok']);
    expect(await run(viewer, page)).toEqual(['ok']);
  });

  it('stays refused for one publisher when the same call is allowed for another', async () => {
    const { server, viewer, page } = await setUp();
    await publish(page, { sales: report }, 1, await join('editor'));
    await agree(viewer, page, { version: 2, allow: [] });
    expect(await run(viewer, page)).toEqual(['ok']);
    await agree(viewer, page);
    server.received.length = 0;
    expect(await run(viewer, page, [EU], 2)).toEqual(['declined']);
    expect((await ask(viewer, page, 2)).body).toMatchObject({
      offers: [{ isAllowed: false }],
      isAnswered: true,
    });
    expect(server.received).toEqual([]);
  });

  it('is needed for the whole page, so that it cannot find out who has which server', async () => {
    const { server, viewer, page } = await setUp();
    const looked: string[] = [];
    beforeServer = async (name) => looked.push(name);
    const probe = { ...report, server: 'payroll' };
    await publish(page, { sales: report, probe });
    const both = [EU, { ...EU, name: 'probe' }];
    expect(await run(viewer, page, both, 2)).toEqual(['declined', 'declined']);
    expect(looked).toEqual([]);

    /** What they have allowed before is marked in the new question. */
    const question = await agree(viewer, page, { version: 2, allow: [] });
    expect(question).toMatchObject({
      offers: [{ name: 'sales', isAllowed: true }],
      missing: [{ name: 'probe', code: 'not_allowed' }],
      isAnswered: false,
    });
    looked.length = 0;
    expect(await run(viewer, page, both, 2)).toEqual(['declined', 'declined']);
    expect(looked).toEqual([]);

    await agree(viewer, page, { version: 2 });
    expect(await run(viewer, page, both, 2)).toEqual(['ok', 'declined']);
    expect(server.received).toHaveLength(1);
  });

  it('says that a page is a copy, only to the person who has made it', async () => {
    const { author, viewer, page } = await setUp();
    await mongoose.models.Artifact.updateOne(
      { artifactId: page.id },
      { $set: { copiedFrom: { artifactId: 'another', number: 1 } } },
    );
    expect((await ask(author, page)).body.isCopy).toBe(true);
    expect((await ask(viewer, page)).body).not.toHaveProperty('isCopy');
  });

  it('is shown as it holds for the version that is asked about', async () => {
    const { viewer, page } = await setUp({ run_report: reads(), stock: reads() });
    const stock = { ...report, tool: 'stock', params: {} };
    await publish(page, { sales: report, stock });
    await agree(viewer, page, { version: 2, allow: [] });
    expect((await ask(viewer, page)).body).toMatchObject({
      offers: [{ name: 'sales', isAllowed: true }],
      isAnswered: true,
    });
    expect(await run(viewer, page)).toEqual(['ok']);
    expect((await ask(viewer, page, 2)).body).toMatchObject({
      offers: [{ isAllowed: false }, { isAllowed: false }],
      isAnswered: true,
    });
  });

  it('is not brought back by an answer that began before it was taken back', async () => {
    const { viewer, page } = await setUp();
    const { body: seen } = await ask(viewer, page);
    const withdraw = () => request(app).delete(`/${page.id}/consent`).set('x-user', viewer);
    onAudit = async () => {
      onAudit = async () => undefined;
      await withdraw().expect(200, { withdrawn: true });
    };
    const late = await answer(viewer, page, { stamp: seen.stamp, allow: ['sales'] });
    expect([late.status, late.body.error.question.offers[0].isAllowed]).toEqual([409, false]);
    expect(await run(viewer, page)).toEqual(['declined']);
    /** Nor by one to a question from before, for example in a second tab. */
    await answer(viewer, page, { stamp: seen.stamp, allow: ['sales'] }).expect(409);
    expect(await run(viewer, page)).toEqual(['declined']);
  });

  it('is not made longer by an answer for another version', async () => {
    const { viewer, page } = await setUp();
    const { ArtifactConsent } = mongoose.models;
    const soon = new Date(Date.now() + 1500);
    await ArtifactConsent.updateMany({}, { $set: { 'answers.0.expiresAt': soon } });
    await publish(page, { sales: { ...report, params: {} } });
    await agree(viewer, page, { version: 2, allow: [] });
    const kept = await ArtifactConsent.findOne().lean<{ answers: { expiresAt: Date }[] }>();
    expect(kept?.answers.map(({ expiresAt }) => expiresAt > soon)).toEqual([true, false]);
    await wait(soon.getTime() - Date.now() + 10);
    expect(await run(viewer, page)).toEqual(['declined']);
  });

  it('can be changed in the dialog that has just kept it', async () => {
    const { viewer, page } = await setUp();
    const { body: seen } = await ask(viewer, page);
    const kept = await answer(viewer, page, { stamp: seen.stamp, allow: [] }).expect(200);
    await answer(viewer, page, { stamp: kept.body.stamp, allow: ['sales'] }).expect(200);
    expect(await run(viewer, page)).toEqual(['ok']);
  });

  it('is asked for again when the server says less about the tool', async () => {
    const { server, viewer, page } = await setUp();
    server.tools = { run_report: {} };
    await disconnect();
    expect(await run(viewer, page)).toEqual(['declined']);
    expect(server.received).toEqual([]);
  });

  it('is refused for a question that has changed, with the new one', async () => {
    const { viewer, page } = await setUp();
    const { body: seen } = await ask(viewer, page);
    adjust = (_name, config) => ({
      ...config,
      source: 'user',
      dbId: String(new mongoose.Types.ObjectId()),
    });
    const { body } = await answer(viewer, page, { stamp: seen.stamp, allow: ['sales'] }).expect(
      409,
    );
    expect(body.error).toMatchObject({
      code: 'live_changed',
      question: { offers: [{ name: 'sales', owner: 'other', isAllowed: false }] },
    });
    const { stamp } = body.error.question;
    await answer(viewer, page, { stamp, allow: ['sales', 'more'] }).expect(409);
    await answer(viewer, page, { stamp }).expect(400);
  });

  it('is removed with the person and with the artifact', async () => {
    const { author, viewer, page } = await setUp();
    await agree(author, page);
    const count = () => mongoose.models.ArtifactConsent.countDocuments({ artifactId: page.id });
    expect(await count()).toBe(2);
    await db.deleteUserArtifacts(viewer);
    expect(await count()).toBe(1);
    const deleted = await db.tombstoneArtifact(page.id);
    if (!deleted) {
      throw new Error('The artifact was not found');
    }
    await db.purgeArtifact(deleted);
    expect(await count()).toBe(0);
  });
});

async function setUpOwn(tools: Tools = { run_report: reads() }) {
  const server = await serve(tools);
  const warehouse = await serve({ run_report: reads() });
  await start();
  await addWarehouse(warehouse);
  const [author, viewer, friend] = [
    await join('author'),
    await join('viewer'),
    await join('friend'),
  ];
  /** Connections are counted by the name of the server, across all tests. */
  const add = async (keeper: string, title = 'own') => {
    const added = await registry.addServer(title, { ...optionsOf(server), title }, 'DB', keeper);
    const row = await mongoose.models.MCPServer.findOne({ serverName: added.serverName });
    const share = (userId: string, as: AccessRoleIds) =>
      grant(userId, String(row?._id), as, ResourceType.MCPSERVER);
    return { name: added.serverName, share };
  };
  return { server, warehouse, author, viewer, friend, add };
}

describe('whose server it is', () => {
  /** Two people, a server that `keeper` has added, and a page of the author with one call to it. */
  const ownerFor = async (user: string, page: Page) => {
    const { body }: { body: TLiveQuestion } = await ask(user, page).expect(200);
    return body.offers.map(({ owner, ownerName }) => [owner, ownerName]);
  };

  it('is the own one of the person who alone can change it', async () => {
    const { server, author, viewer, friend, add } = await setUpOwn();
    const { name, share } = await add(viewer);
    const page = await make(author, { sales: { ...report, server: name } }, viewer, friend);
    expect(await ownerFor(viewer, page)).toEqual([['viewer', undefined]]);
    await agree(viewer, page);
    expect(await run(viewer, page)).toEqual(['ok']);
    expect(server.received).toHaveLength(1);

    /** Seen by another, who cannot change it. */
    await share(friend, AccessRoleIds.MCPSERVER_VIEWER);
    expect(await ownerFor(viewer, page)).toEqual([['viewer', undefined]]);
    expect(await ownerFor(friend, page)).toEqual([['other', 'viewer']]);

    /** From now on somebody else can change it as well. */
    await share(friend, AccessRoleIds.MCPSERVER_EDITOR);
    expect(await ownerFor(viewer, page)).toEqual([['other', undefined]]);
    expect(await run(viewer, page)).toEqual(['declined']);
    expect(server.received).toHaveLength(1);
  });

  it('is not used by an author’s page for a person who does not have it', async () => {
    const { server, author, viewer, add } = await setUpOwn();
    const { name } = await add(author);
    const page = await make(author, { sales: { ...report, server: name } }, viewer);
    expect((await ask(viewer, page)).body).toMatchObject({
      offers: [],
      missing: [{ name: 'sales', server: name, code: 'not_allowed' }],
    });
    expect(server.received).toEqual([]);
  });

  it('is not used while a list is set, which is for the deployment’s servers', async () => {
    const { author, viewer, add } = await setUpOwn();
    const { name } = await add(viewer);
    const page = await make(author, { sales: { ...report, server: name } }, viewer);
    await agree(viewer, page);
    live = { enabled: true, mcp: { allow: { [name]: { tools: ['run_report'] } } } };
    expect(await run(viewer, page)).toEqual(['not_allowed']);
  });

  it('keeps a server that others can change alone', async () => {
    const { server, warehouse, author, viewer, friend, add } = await setUpOwn();
    const { name, share } = await add(friend);
    await share(viewer, AccessRoleIds.MCPSERVER_VIEWER);
    const calls = { sales: report, theirs: { ...report, server: name } };
    const alone = await make(author, { theirs: calls.theirs }, viewer);
    await agree(viewer, alone);
    expect(await run(viewer, alone, [{ ...EU, name: 'theirs' }])).toEqual(['ok']);

    const both = await make(author, calls, viewer);
    expect((await ask(viewer, both)).body).toMatchObject({
      offers: [],
      missing: [{ code: 'not_allowed' }, { code: 'not_allowed' }],
    });
    expect(server.received).toHaveLength(1);
    expect(warehouse.received).toEqual([]);
  });

  it('stops both calls when one of two servers becomes that of others', async () => {
    const { server, warehouse, author, viewer, friend, add } = await setUpOwn();
    const { name, share } = await add(viewer);
    const page = await make(author, { sales: report, own: { ...report, server: name } }, viewer);
    await agree(viewer, page);
    const asked = [EU, { ...EU, name: 'own' }];
    expect(await run(viewer, page, asked)).toEqual(['ok', 'ok']);
    await share(friend, AccessRoleIds.MCPSERVER_EDITOR);
    expect(await run(viewer, page, asked)).toEqual(['not_allowed', 'not_allowed']);

    /** Also while one of the two cannot be used, because its key is gone or it does not answer. */
    await db.deleteAllUserPluginAuths(viewer);
    expect(await run(viewer, page, asked)).toEqual(['not_allowed', 'not_allowed']);
    adjust = (found, config) => ({ ...config, inspectionFailed: found === name });
    expect(await run(viewer, page, asked)).toEqual(['not_allowed', 'not_allowed']);
    expect([server.received.length, warehouse.received.length]).toEqual([1, 1]);
  });

  it('stays that of whoever made it when they hand it over', async () => {
    const { author, viewer, friend, add } = await setUpOwn();
    const { name, share } = await add(friend);
    await share(viewer, AccessRoleIds.MCPSERVER_OWNER);
    await mongoose.models.AclEntry.deleteMany({
      resourceType: ResourceType.MCPSERVER,
      principalId: new mongoose.Types.ObjectId(friend),
    });
    const page = await make(author, { theirs: { ...report, server: name } }, viewer);
    expect(await ownerFor(viewer, page)).toEqual([['other', 'friend']]);
  });
});

async function openSession(userId: string): Promise<LiveSession> {
  const person: IUser | null = await mongoose.models.User.findById(userId);
  if (!person) {
    throw new Error('no such person');
  }
  return {
    person: Object.assign(person, { id: userId }),
    config: configNow(),
    user: { id: userId, role: ROLE, idOnTheSource: null },
    connect: { onOAuthCredentialsChanging: async () => async () => undefined },
  };
}

/**
 * An identity provider on this computer. It makes a new token each time, and repeats the request in
 * its errors, as some do.
 */
async function startProvider() {
  const state = {
    asked: [] as { signIn: string; scope: string }[],
    made: 0,
    answers: 'token' as 'token' | 'refused' | 'busy' | 'crowded' | 'gone' | 'nothing',
  };
  const http = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += String(chunk)));
    req.on('end', () => {
      const form = new URLSearchParams(body);
      const signIn = form.get('assertion') ?? '';
      const scope = form.get('scope') ?? '';
      state.asked.push({ signIn, scope });
      const reply = (status: number, value: object) =>
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
      switch (state.answers) {
        case 'token':
          return reply(200, {
            access_token: `made-${(state.made += 1)}.${signIn}.${scope}`,
            expires_in: 3_600,
          });
        case 'nothing':
          return reply(200, {});
        case 'gone':
          return void req.socket.destroy();
        case 'busy':
          return reply(503, { error: 'temporarily_unavailable', error_description: signIn });
        case 'crowded':
          return reply(429, { error: 'too_many_requests', error_description: signIn });
        case 'refused':
          return reply(400, { error: 'invalid_grant', error_description: `No consent: ${body}` });
      }
    });
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address() as AddressInfo;
  const cache = new Map<string, { access_token: string; expires_in?: number }>();
  /**
   * Like the service of the application and the library below it (`OboTokenService.spec.js` has the
   * same errors): a cache, errors with all that the provider has said, no status where the answer
   * is not one of the protocol, and one tag for whatever has failed.
   */
  const exchange: OboTokenResolver = async (user, signIn, scope, fromCache = true) => {
    const key = JSON.stringify([user.id, scope, signIn]);
    const known = fromCache && cache.get(key);
    if (known) {
      return known;
    }
    const tag = (error: object, retryable: boolean) =>
      Object.assign(error, { retryable, oboFailureReason: 'exchange_failed' });
    const res = await fetch(`http://127.0.0.1:${port}/token`, {
      method: 'POST',
      body: new URLSearchParams({ assertion: signIn, scope: String(scope) }),
    }).catch((error) => {
      throw tag(error, false);
    });
    const body = await res.json();
    if (res.status >= 500) {
      const error = new Error('unexpected HTTP response status code', { cause: body });
      throw tag(error, false);
    }
    if (!res.ok) {
      const { status } = res;
      const error = new Error(body.error_description, { cause: body });
      throw tag(Object.assign(error, { status, error: body.error }), status === 429);
    }
    if (body.access_token) {
      cache.set(key, body);
    }
    return body;
  };
  return Object.assign(state, {
    exchange,
    close: async () => {
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
    },
  });
}

describe('a server that needs the company sign-in', () => {
  const SCOPES = 'api://warehouse/read';
  const GRAPH = 'https://graph.example.com/Mail.Read';
  const byExchange = { obo: { scopes: SCOPES } };
  const byGraph = {
    headers: { 'x-key': '{{KEY}}', 'x-graph': 'Bearer {{LIBRECHAT_GRAPH_ACCESS_TOKEN}}' },
  };
  const graphScopes = process.env.GRAPH_API_SCOPES;
  const written: string[] = [];
  let provider: Awaited<ReturnType<typeof startProvider>>;

  beforeEach(async () => {
    process.env.GRAPH_API_SCOPES = GRAPH;
    provider = await startProvider();
    exchange = provider.exchange;
    written.length = 0;
    for (const level of ['error', 'warn', 'info', 'debug'] as const) {
      jest.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
        written.push(inspect(args, { depth: 20, maxStringLength: null }));
        return logger;
      });
    }
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await provider.close();
    exchange = undefined;
    if (graphScopes === undefined) {
      delete process.env.GRAPH_API_SCOPES;
    } else {
      process.env.GRAPH_API_SCOPES = graphScopes;
    }
  });

  const configure = (change: object) => {
    adjust = (_name, config) => Object.assign({}, config, change);
  };

  async function signIn(user: string, token = `sign-in-of-${user}`): Promise<void> {
    await mongoose.models.User.updateOne({ _id: user }, { provider: 'openid', openidId: user });
    signIns.set(user, async () => ({ access_token: token, expires_at: Date.now() / 1_000 + 900 }));
  }

  /** The page of an author, and people who have signed in and allowed what it reads. */
  async function setUpSignedIn(change: object, tools: Tools = { run_report: reads() }) {
    const server = await serve(tools);
    await start();
    await addWarehouse(server);
    /** It is looked at without a person when it is added. */
    server.requests.length = 0;
    configure(change);
    const [author, viewer] = [await join('author'), await join('viewer')];
    await Promise.all([signIn(author), signIn(viewer)]);
    const page = await make(author, { sales: report }, viewer);
    await Promise.all([agree(viewer, page), agree(author, page)]);
    return { server, author, viewer, page };
  }

  const answersOf = async (user: string, page: Page) =>
    (await lines(user, page)).filter((line) => 'index' in line);

  it.each([
    ['by an exchange', byExchange, 'authorization', SCOPES],
    ['with Microsoft Graph', byGraph, 'x-graph', GRAPH],
  ])('gets a token made for it, %s, and nobody else’s', async (_how, change, header, scope) => {
    const { server, author, viewer, page } = await setUpSignedIn(change);
    for (let round = 0; round < 3; round += 1) {
      expect(await Promise.all([run(viewer, page), run(author, page)])).toEqual([['ok'], ['ok']]);
    }
    /** Once for each person, however often the page reads. */
    expect(provider.asked).toHaveLength(2);
    expect(provider.asked).toEqual(
      expect.arrayContaining([
        { signIn: `sign-in-of-${author}`, scope },
        { signIn: `sign-in-of-${viewer}`, scope },
      ]),
    );
    const calls = server.received.map(({ key, headers }) => [key, headers[header]]);
    expect(calls).toHaveLength(6);
    for (const [key, token] of calls) {
      const person = key === 'key of author' ? author : viewer;
      expect(token).toMatch(new RegExp(`^Bearer made-[12]\\.sign-in-of-${person}\\.`));
    }
    /** Also the requests that open the connection and list the tools. */
    for (const headers of server.requests) {
      expect(headers[header]).toMatch(/^Bearer made-/);
      expect(JSON.stringify(headers)).not.toContain('{{');
    }
  });

  it.each([
    ['before the page', 0, 60],
    ['after the page', 60, 0],
  ])('has the token in every request while a chat uses it, %s', async (_when, first, second) => {
    const run_report = reads({ run: async () => (await wait(100), text('done')) });
    const { server, viewer, page } = await setUpSignedIn(byExchange, { run_report });
    const user = await mongoose.models.User.findById(viewer);
    const found = await registry.getServerConfig('warehouse', viewer);
    const before = server.sessions;
    const chat = async () => {
      await wait(first);
      return manager.callTool({
        user,
        serverName: 'warehouse',
        serverConfig: found && adjust('warehouse', found),
        toolName: 'run_report',
        provider: 'openai',
        toolArguments: { from: 'chat' },
        customUserVars: { KEY: 'key of viewer' },
        flowManager: new FlowStateManager(new Keyv(), { ttl: 60_000, ci: true }),
        oboTokenResolver: provider.exchange,
        upstreamTokenProvider: signIns.get(viewer),
      });
    };
    const live = async () => (await wait(second), run(viewer, page));
    const all = await Promise.all([chat(), live(), chat(), live(), live()]);
    expect(all.filter((answer) => Array.isArray(answer) && answer[0] === 'ok')).toHaveLength(3);
    expect(server.received).toHaveLength(5);
    /** The first or the second that was made, because two people have agreed at the same time. */
    const [token, ...others] = new Set(server.received.map(({ headers }) => headers.authorization));
    expect(others).toEqual([]);
    expect(token).toMatch(new RegExp(`^Bearer made-[12]\\.sign-in-of-${viewer}\\.`));
    if (server.sessions !== before) {
      /** The registry does not know the changed configuration, so a chat may open its own. */
      expect(server.sessions).toBeLessThanOrEqual(before + 2);
    }
  });

  it.each([
    ['by an exchange', byExchange],
    ['with Microsoft Graph in the address', { url: 'http://x/{{LIBRECHAT_GRAPH_ACCESS_TOKEN}}' }],
    ['of a plugin', { ...byExchange, source: 'plugin' }],
    ['of a plugin with Microsoft Graph', { ...byGraph, source: 'plugin' }],
    ['of a user', { ...byExchange, source: 'user' }],
  ])('has to be the deployment’s, with the token in a header: %s', async (_how, change) => {
    const { server, viewer, page } = await setUpSignedIn(byExchange);
    const [requests, asked] = [server.requests.length, provider.asked.length];
    const isUsable = change === byExchange;
    configure(change);
    expect(await run(viewer, page)).toEqual([isUsable ? 'ok' : 'not_allowed']);
    expect((await ask(viewer, page)).body.offers).toHaveLength(isUsable ? 1 : 0);
    if (!isUsable) {
      expect(server.requests).toHaveLength(requests);
      expect(provider.asked).toHaveLength(asked);
    }
  });

  it('is not used without the means to exchange a sign-in', async () => {
    const { viewer, page } = await setUpSignedIn(byExchange);
    exchange = undefined;
    await disconnect();
    resetSingletons();
    await start();
    await addWarehouse(servers[0]);
    expect(await run(viewer, page)).toEqual(['not_allowed']);
  });

  it.each([
    ['by an exchange', byExchange],
    ['with Microsoft Graph', byGraph],
  ])('gets nothing while the exchange is refused, %s', async (_how, change) => {
    const { server, viewer, page } = await setUpSignedIn(change);
    const requests = server.requests.length;
    for (const answers of ['refused', 'nothing'] as const) {
      provider.answers = answers;
      await signIn(viewer, `sign-in-${answers}`);
      expect(await answersOf(viewer, page)).toEqual([
        { index: 0, ok: false, code: 'failed', isFinal: true },
      ]);
    }
    expect(server.requests).toHaveLength(requests);
  });

  it('is not asked for again after a refusal, until the person signs in again', async () => {
    live = { enabled: true, mcp: { callsPerMinute: 500, callsPerMinuteTotal: 500 } };
    const { viewer, page } = await setUpSignedIn(byExchange);
    provider.answers = 'refused';
    await signIn(viewer, 'second-sign-in');
    provider.asked.length = 0;
    for (let round = 0; round < 40; round += 1) {
      expect(await run(viewer, page, Array(5).fill(EU))).toEqual(Array(5).fill('failed'));
    }
    expect(provider.asked.length).toBeLessThanOrEqual(5);
    const asked = provider.asked.length;
    /** Nor when they look at what there is to allow. */
    await ask(viewer, page).expect(200);
    expect(provider.asked).toHaveLength(asked);

    provider.answers = 'token';
    expect(await run(viewer, page)).toEqual(['failed']);
    await signIn(viewer, 'third-sign-in');
    expect(await run(viewer, page)).toEqual(['ok']);
  });

  it.each([
    ['cannot be reached', 'gone', byExchange],
    ['has too much to do (429)', 'crowded', byExchange],
    ['has too much to do (429), for Microsoft Graph', 'crowded', byGraph],
    ['is down (503)', 'busy', byExchange],
  ] as const)('is read at the next refresh after the provider %s', async (_what, kind, change) => {
    const { viewer, page } = await setUpSignedIn(change);
    provider.answers = kind;
    await signIn(viewer, 'second-sign-in');
    provider.asked.length = 0;
    /** Without `isFinal` the page goes on with its refresh, and each one asks the provider. */
    for (let round = 1; round <= 2; round += 1) {
      expect(await answersOf(viewer, page)).toEqual([{ index: 0, ok: false, code: 'failed' }]);
      expect(provider.asked.length).toBeGreaterThanOrEqual(round);
    }
    provider.answers = 'token';
    expect(await run(viewer, page)).toEqual(['ok']);
  });

  it('waits as long after a refusal as the deployment has set', async () => {
    const { viewer, page } = await setUpSignedIn(byExchange);
    live = { enabled: true, mcp: { exchangeRetrySeconds: 30 } };
    provider.answers = 'refused';
    await signIn(viewer, 'second-sign-in');
    expect(await run(viewer, page)).toEqual(['failed']);
    provider.answers = 'token';
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now');
    clock.mockImplementation(() => now + 25_000);
    expect(await run(viewer, page)).toEqual(['failed']);
    clock.mockImplementation(() => now + 31_000);
    expect(await run(viewer, page)).toEqual(['ok']);
  });

  it('gets the token also when a chat has changed the headers of the connection', async () => {
    const { server, viewer, page } = await setUpSignedIn(byGraph);
    expect(await run(viewer, page)).toEqual(['ok']);
    const connection = manager.getUserConnections(viewer)?.get('warehouse');
    const check = connection?.isConnected.bind(connection);
    expect(connection).toBeDefined();
    /** While the page's call is on its way, and after it has set its own. */
    jest.spyOn(connection!, 'isConnected').mockImplementation(async (...args) => {
      const isConnected = await check!(...args);
      connection?.setRequestHeaders({ 'x-graph': 'Bearer {{LIBRECHAT_GRAPH_ACCESS_TOKEN}}' });
      return isConnected;
    });
    server.requests.length = 0;
    expect(await run(viewer, page)).toEqual(['ok']);
    expect(server.requests.length).toBeGreaterThan(0);
    for (const headers of server.requests) {
      expect(headers['x-graph']).toMatch(/^Bearer made-/);
    }
  });

  it('counts a call before anything is asked, and lets a page try a busy provider again', async () => {
    live = { enabled: true, mcp: { callsPerMinute: 3 } };
    const { viewer, page } = await setUpSignedIn(byExchange);
    provider.answers = 'busy';
    await signIn(viewer, 'second-sign-in');
    provider.asked.length = 0;
    expect(await answersOf(viewer, page)).toEqual([{ index: 0, ok: false, code: 'failed' }]);
    const codes = [];
    for (let round = 0; round < 6; round += 1) {
      codes.push(...(await run(viewer, page)));
    }
    expect(codes).toEqual(['failed', 'failed', 'busy', 'busy', 'busy', 'busy']);
    expect(provider.asked).toHaveLength(3);
  });

  it.each([
    ['by an exchange', byExchange, 'authorization'],
    ['with Microsoft Graph', byGraph, 'x-graph'],
  ])('gets one new token after it has refused the old one, %s', async (_how, change, header) => {
    const { server, viewer, page } = await setUpSignedIn(change);
    expect(await run(viewer, page)).toEqual(['ok']);
    const first = server.received[0].headers[header];
    provider.asked.length = 0;
    server.accepts = (headers) => headers[header] !== first;
    expect(await run(viewer, page)).toEqual(['ok']);
    expect(provider.asked).toHaveLength(1);

    /** The new one is no better, so another would not be either. */
    server.accepts = () => false;
    provider.asked.length = 0;
    expect(await answersOf(viewer, page)).toEqual([
      { index: 0, ok: false, code: 'failed', isFinal: true },
    ]);
    expect(provider.asked).toEqual([]);
  });

  it('that takes no token costs one new one, however many calls a page makes', async () => {
    const { server, viewer, page } = await setUpSignedIn(byExchange);
    server.accepts = () => false;
    provider.asked.length = 0;
    expect(await run(viewer, page, Array(5).fill(EU))).toEqual(Array(5).fill('failed'));
    /** Later ones are also slowed down, as for every connection that fails again and again. */
    expect(await run(viewer, page)).toEqual(['failed']);
    expect(provider.asked).toHaveLength(1);
  });

  it.each<[string, UpstreamTokenProvider | undefined]>([
    ['has signed in another way', undefined],
    ['has no token of the company', async () => null],
    [
      'has a session that has ended',
      async () => {
        throw new Error('invalid_grant');
      },
    ],
  ])('says so when the person %s, and asks nobody', async (_what, tokens) => {
    const { server, viewer, page } = await setUpSignedIn(byExchange);
    const requests = server.requests.length;
    provider.asked.length = 0;
    signIns.set(viewer, tokens);
    expect(await run(viewer, page)).toEqual(['sign_in']);
    expect((await ask(viewer, page)).body.missing).toEqual([
      { name: 'sales', server: 'warehouse', code: 'sign_in' },
    ]);
    expect(server.requests).toHaveLength(requests);
    expect(provider.asked).toEqual([]);
  });

  it('is allowed anew when it begins to get the sign-in, or one with other rights', async () => {
    const server = await serve({ run_report: reads() });
    await start();
    await addWarehouse(server);
    const [author, viewer] = [await join('author'), await join('viewer')];
    await signIn(viewer);
    const page = await make(author, { sales: report }, viewer);
    const other = { obo: { scopes: 'api://warehouse/everything' } };
    for (const change of [{}, byExchange, other, byGraph]) {
      configure(change);
      if (change !== byExchange || server.received.length > 0) {
        expect(await run(viewer, page)).toEqual(['declined']);
      }
      const { offers } = await agree(viewer, page);
      expect(offers.map(({ getsSignIn }) => getsSignIn)).toEqual([
        change === byExchange || change === other || change === byGraph ? true : undefined,
      ]);
      expect(await run(viewer, page)).toEqual(['ok']);
    }
    /** The rights for Microsoft Graph are a setting of the whole deployment. */
    process.env.GRAPH_API_SCOPES = 'https://graph.example.com/.default';
    expect(await run(viewer, page)).toEqual(['declined']);
  });

  it('leaves no token anywhere, also when the provider repeats the request', async () => {
    const { server, viewer, page } = await setUpSignedIn({ ...byExchange, ...byGraph });
    const answers = [JSON.stringify(await lines(viewer, page))];
    server.accepts = () => false;
    answers.push(JSON.stringify(await lines(viewer, page)));
    /** The provider refuses the new token that a new connection asks for. */
    await signIn(viewer, 'sign-in-twice');
    server.accepts = undefined;
    answers.push(JSON.stringify(await lines(viewer, page)));
    await disconnect();
    provider.answers = 'refused';
    server.accepts = () => false;
    answers.push(JSON.stringify(await lines(viewer, page)));
    expect(answers[answers.length - 1]).toContain('"isFinal":true');
    server.accepts = undefined;
    for (const kind of ['refused', 'busy', 'crowded', 'gone', 'nothing'] as const) {
      provider.answers = kind;
      await signIn(viewer, `sign-in-${kind}`);
      answers.push(JSON.stringify(await lines(viewer, page)));
      answers.push(JSON.stringify((await ask(viewer, page)).body));
    }
    const rows = await Promise.all(
      ((await mongoose.connection.db?.collections()) ?? []).map((all) => all.find().toArray()),
    );
    const everything = [...answers, ...written, ...logged, JSON.stringify([rows, audited])];
    expect(written.length).toBeGreaterThan(0);
    for (const secret of ['sign-in-', 'made-', 'assertion=']) {
      expect(everything.filter((entry) => entry.includes(secret))).toEqual([]);
    }
  });

  it('can be declared by whoever is signed in, and says so to others', async () => {
    const { author, page } = await setUpSignedIn(byExchange);
    const user = await mongoose.models.User.findById(author);
    const session = (tokens: UpstreamTokenProvider | undefined): LiveSession => ({
      config: configNow(),
      person: user,
      user: { id: author, role: ROLE },
      connect: {
        upstreamTokenProvider: tokens,
        onOAuthCredentialsChanging: async () => async () => undefined,
      },
    });
    const declared = { live: { calls: { sales: report } }, artifactId: page.id };
    const { signal } = new AbortController();
    expect((await service.review(session(signIns.get(author)), declared, signal)).ok).toBe(true);
    expect(await service.review(session(undefined), declared, signal)).toMatchObject({
      ok: false,
      error: { errors: [{ message: expect.stringContaining('company account') }] },
    });
  });
});

describe('two pages that are live together', () => {
  const none = { calls: {} };
  const at = (server: string) => ({ calls: { sales: { ...report, server } } });
  const mayJoin = async (userId: string, outer: TArtifactLive, inner: TArtifactLive) => {
    const asLive = (live: TArtifactLive) => ({ calls: writeCalls(live), links: [] });
    return service.mayJoin(await openSession(userId), asLive(outer), asLive(inner));
  };

  it('use servers of the deployment or of the person only, and connect to none', async () => {
    const { server, warehouse, author, viewer, friend, add } = await setUpOwn();
    const { name, share } = await add(viewer, 'joined');
    const [house, own] = [at('warehouse'), at(name)];
    for (const [outer, inner] of [
      [none, house],
      [house, own],
      [own, house],
    ]) {
      expect(await mayJoin(viewer, outer, inner)).toBe(true);
    }
    /** To anybody else it is a server of somebody else, on either of the two pages. */
    await share(friend, AccessRoleIds.MCPSERVER_VIEWER);
    for (const [outer, inner] of [
      [none, own],
      [house, own],
      [own, house],
    ]) {
      expect(await mayJoin(friend, outer, inner)).toBe(false);
      expect(await mayJoin(author, outer, inner)).toBe(false);
    }
    expect([server.received, warehouse.received]).toEqual([[], []]);
  });

  it('are not live together while the servers cannot be looked up in time', async () => {
    const { viewer } = await setUp();
    live = { enabled: true, mcp: { callTimeoutMs: 1000 } };
    beforeServer = () => wait(3000);
    const began = Date.now();
    expect(await mayJoin(viewer, none, at('warehouse'))).toBe(false);
    expect(Date.now() - began).toBeLessThan(2500);
    beforeServer = async () => Promise.reject(new Error('down'));
    expect(await mayJoin(viewer, none, at('warehouse'))).toBe(false);
  });

  it('are not there without calls, for a role without servers, or while this is off', async () => {
    const { viewer } = await setUp();
    const house = at('warehouse');
    expect(await mayJoin(viewer, none, house)).toBe(true);
    expect(await mayJoin(viewer, house, none)).toBe(false);
    expect(await mayJoin(viewer, none, at('gone'))).toBe(false);
    live = { enabled: false };
    expect(await mayJoin(viewer, none, house)).toBe(false);
    live = { enabled: true };
    await setRole(false);
    expect(await mayJoin(viewer, none, house)).toBe(false);
  });
});

describe('what an author declares', () => {
  const review = async (
    userId: string,
    calls: Record<string, TLiveCall>,
    rest: Omit<Declared, 'live'> = {},
  ) => {
    const session = await openSession(userId);
    return service.review(session, { live: { calls }, ...rest }, new AbortController().signal);
  };
  type Reviewed = Awaited<ReturnType<typeof review>>;
  const faultsOf = (reviewed: Reviewed) =>
    reviewed.ok ? [] : (reviewed.error.errors ?? []).map(({ message }) => message);
  const withKeys = (...keys: string[]): Omit<Declared, 'live'> => ({
    agent: { keys, serverNames: ['warehouse', 'crm'] },
  });

  async function setUp(tools: Tools = { run_report: reads(), drop: {}, warehouse_list: reads() }) {
    const server = await serve(tools);
    await start();
    await addWarehouse(server);
    return { server, author: await join('author') };
  }

  it('is taken when the person can read with it, and calls nothing', async () => {
    const { server, author } = await setUp();
    expect(await review(author, { sales: report })).toEqual({
      ok: true,
      value: { calls: { sales: report } },
    });
    expect(server.received).toEqual([]);
  });

  it('must be a tool that the agent has itself, one by one or with the whole server', async () => {
    const { author } = await setUp();
    const calls = { sales: report };
    for (const key of ['run_report_mcp_warehouse', 'sys__all__sys_mcp_warehouse']) {
      expect(await review(author, calls, withKeys(key))).toMatchObject({ ok: true });
    }
    const other = await review(author, calls, withKeys('list_mcp_warehouse'));
    expect(faultsOf(other)).toEqual([
      expect.stringMatching(
        /^live\.calls\.sales: you have no tool "run_report" on "warehouse"\. .*: "warehouse_list"\.$/,
      ),
    ]);
    /** What a person declares by hand is not limited to the tools of any agent. */
    expect(await review(author, calls)).toMatchObject({ ok: true });
  });

  it('connects to no server that the agent has nothing of', async () => {
    const { server, author } = await setUp();
    for (const keys of [[], ['find_mcp_crm'], ['execute_code']]) {
      const reviewed = await review(author, { sales: report }, withKeys(...keys));
      expect(faultsOf(reviewed)).toEqual([expect.stringContaining('no tool of a server')]);
    }
    expect(server.sessions).toBe(0);
  });

  it('gets the name that the server uses, when an agent knows a shorter one', async () => {
    const { author } = await setUp();
    const list = { ...report, tool: 'list' };
    expect(await review(author, { list }, withKeys('list_mcp_warehouse'))).toMatchObject({
      ok: true,
      value: { calls: { list: { tool: 'warehouse_list' } } },
    });
  });

  it('is not one that a page may not use, whose short name another tool seems to have', async () => {
    const hidden = { _meta: { ui: { visibility: ['model'] } } };
    const { author } = await setUp({ list: reads(hidden), warehouse_list: reads() });
    const calls = { list: { ...report, tool: 'list' } };
    const reviewed = await review(author, calls, withKeys('list_mcp_warehouse'));
    expect(faultsOf(reviewed)).toEqual([expect.stringContaining('"list" may change something')]);
  });

  it('is not one of a server whose name only looks like that of the agent’s', async () => {
    const { server, author } = await setUp();
    const agent = {
      keys: ['run_report_mcp_warehouse'],
      serverNames: ['warehouse', 'warehouse!'],
    };
    const calls = { sales: { ...report, server: 'warehouse!' } };
    expect(faultsOf(await review(author, calls, { agent }))).toEqual([
      expect.stringContaining('no tool of a server "warehouse!"'),
    ]);
    expect(server.sessions).toBe(0);
  });

  it('is not added to a page with a server that nobody knows', async () => {
    const { author } = await setUp();
    const kept = { calls: { old: { ...report, server: 'gone' } } };
    expect(faultsOf(await review(author, { ...kept.calls, sales: report }, { kept }))).toEqual([
      expect.stringMatching(/^live\.calls\.old: "gone" is not available/),
    ]);
  });

  it('is refused for a tool that does not only read, with those that do', async () => {
    const { author } = await setUp();
    const reviewed = await review(
      author,
      { drop: { ...report, tool: 'drop' }, none: { ...report, tool: 'none' } },
      withKeys('sys__all__sys_mcp_warehouse'),
    );
    expect(faultsOf(reviewed)).toEqual([
      expect.stringMatching(/"drop" may change something.*"run_report", "warehouse_list"\.$/),
      expect.stringMatching(/you have no tool "none".*"run_report", "warehouse_list"\.$/),
    ]);
  });

  it('follows the settings and the approval rules', async () => {
    const { author } = await setUp();
    live = { enabled: true, mcp: { exclude: { warehouse: { tools: ['run_report'] } } } };
    expect(faultsOf(await review(author, { sales: report }))).toEqual([
      expect.stringMatching(/not allowed for pages\. A page can use: "warehouse_list"\.$/),
    ]);
    live = { enabled: true };
    toolApproval = { enabled: true, mode: 'default' };
    expect(faultsOf(await review(author, { sales: report }))).toEqual([
      expect.stringContaining('needs an approval at each call'),
    ]);
    toolApproval = undefined;
    live = { enabled: false };
    expect(await review(author, { sales: report })).toMatchObject({
      error: { code: 'live_disabled' },
    });
    live = { enabled: true };
    await setRole(false);
    expect(await review(author, { sales: report })).toMatchObject({
      error: { code: 'live_disabled' },
    });
  });

  it('follows a rule for the name under which a chat shows the tool', async () => {
    const { server, author } = await setUp();
    const list = { ...report, tool: 'warehouse_list' };
    toolApproval = { enabled: true, mode: 'dontAsk', allow: ['list_mcp_warehouse'] };
    expect(await review(author, { list })).toMatchObject({ ok: true });
    server.tools = { ...server.tools, list: reads() };
    await disconnect();
    expect(faultsOf(await review(author, { list }))).toEqual([
      expect.stringContaining('needs an approval at each call'),
    ]);
  });

  it('says when the person has to connect first, or the server does not answer', async () => {
    const { author } = await setUp();
    const stranger = await join('stranger', null);
    expect(faultsOf(await review(stranger, { sales: report }))).toEqual([
      expect.stringContaining('has to connect to "warehouse" first'),
    ]);
    adjust = (_name, config) => ({ ...config, inspectionFailed: true });
    expect(faultsOf(await review(author, { sales: report }))).toEqual([
      expect.stringContaining('Nothing is known to be wrong'),
    ]);
    adjust = (_name, config) => config;
    expect(faultsOf(await review(author, { crm: { ...report, server: 'crm' } }))).toEqual([
      expect.stringContaining('"crm" is not available'),
    ]);
  });

  it('keeps calls that the version has already, whoever made them', async () => {
    const { server, author } = await setUp();
    const kept = { calls: { sales: report } };
    const slower = { ...report, refresh: 600 };
    expect(await review(author, { sales: slower }, { kept, ...withKeys() })).toEqual({
      ok: true,
      value: { calls: { sales: slower } },
    });
    expect(server.sessions).toBe(0);
    const wider = { ...report, arguments: { report: 'all' } };
    expect(await review(author, { sales: wider }, { kept, ...withKeys() })).toMatchObject({
      ok: false,
    });
  });

  it('is refused where a server of others would get data of a second one', async () => {
    const [warehouse, theirs] = [
      await serve({ run_report: reads() }),
      await serve({ run_report: reads() }),
    ];
    await start();
    await addWarehouse(warehouse);
    const [author, friend] = [await join('author'), await join('friend')];
    const { serverName } = await registry.addServer(
      'friends',
      { ...optionsOf(theirs), title: 'friends' },
      'DB',
      friend,
    );
    const row = await mongoose.models.MCPServer.findOne({ serverName });
    await grant(author, String(row?._id), AccessRoleIds.MCPSERVER_VIEWER, ResourceType.MCPSERVER);
    const calls = { theirs: { ...report, server: serverName } };
    expect(await review(author, calls)).toMatchObject({ ok: true });
    expect(faultsOf(await review(author, { ...calls, sales: report }))).toEqual([
      expect.stringMatching(/^"friends" is shared by a user\..*one page for each server\.$/),
    ]);
    /** Also when the call to the second server is an old one. */
    const kept = { calls: { sales: report } };
    expect(await review(author, { ...calls, sales: report }, { kept })).toMatchObject({
      ok: false,
    });
  });
});

describe('limits', () => {
  const many = (count: number) => Array.from({ length: count }, () => EU);

  it('makes at most so many calls to one server at a time, and all of them', async () => {
    live = { enabled: true, mcp: { parallelPerServer: 2 } };
    const { server, viewer, page } = await setUp({
      run_report: reads({ run: async () => (await wait(30), text('done')) }),
    });
    const answers = await Promise.all([run(viewer, page, many(6)), run(viewer, page, many(6))]);
    expect(answers.flat()).toEqual(Array(12).fill('ok'));
    expect(server.most).toBe(2);
  });

  it('gives one person at most half of the places of a server, with several artifacts', async () => {
    live = { enabled: true, mcp: { maxActivePerServer: 2 } };
    const { server, author, viewer, page } = await setUp({
      run_report: reads({ run: async () => (await wait(30), text('done')) }),
    });
    const other = await make(author, { sales: report }, viewer);
    await agree(viewer, other);
    const answers = await Promise.all([run(viewer, page, many(3)), run(viewer, other, many(3))]);
    expect(answers.flat()).toEqual(Array(6).fill('ok'));
    expect(server.most).toBe(1);
  });

  it('does not wait for a server that could not be reached before', async () => {
    const { viewer, page } = await setUp();
    adjust = (_name, config) => ({ ...config, inspectionFailed: true });
    expect(await run(viewer, page)).toEqual(['failed']);
  });

  it('gives finding the servers no more time than a call', async () => {
    live = { enabled: true, mcp: { callTimeoutMs: 1000 } };
    const { server, viewer, page } = await setUp();
    beforeServer = () => wait(3000);
    const before = Date.now();
    expect(await run(viewer, page)).toEqual(['timeout']);
    expect((await ask(viewer, page)).body.missing).toMatchObject([{ code: 'timeout' }]);
    expect(Date.now() - before).toBeLessThan(2900);
    expect(server.received).toEqual([]);
  });

  it.each([
    ['one artifact', { callsPerMinute: 2 }],
    ['one person', { callsPerMinuteTotal: 2 }],
    ['one server', { callsPerMinutePerServer: 2 }],
  ])('makes so many calls a minute for %s', async (_what, mcp) => {
    live = { enabled: true, mcp };
    const { server, viewer, page } = await setUp();
    await run(viewer, page, [{ name: 'other' }, { name: 'sales' }]);
    expect((await run(viewer, page, many(3))).sort()).toEqual(['busy', 'ok', 'ok']);
    expect(server.received).toHaveLength(2);
  });

  it('counts requests as well, so that refused ones have an end', async () => {
    live = { enabled: true, mcp: { callsPerMinuteTotal: 1 } };
    const { viewer, page } = await setUp();
    const { status, body } = await send(viewer, page, [EU]);
    expect([status, body]).toEqual([429, { error: { code: 'too_many_calls' } }]);
  });

  it('gives a call so much time, tells the server, and answers the others', async () => {
    live = { enabled: true, mcp: { callTimeoutMs: 1000 } };
    const { server, viewer, page } = await setUp(
      { slow: reads({ run: async () => (await wait(3000), text('late')) }), run_report: reads() },
      { slow: { ...report, tool: 'slow', params: {} }, sales: report },
    );
    const before = Date.now();
    expect(await run(viewer, page, [{ name: 'slow' }, EU])).toEqual(['timeout', 'ok']);
    expect(Date.now() - before).toBeLessThan(2500);
    await wait(100);
    expect(server.cancelled).toBe(1);
  });

  it('sends nothing about a call that is done when its time ends', async () => {
    live = { enabled: true, mcp: { callTimeoutMs: 1000 } };
    const { server, viewer, page } = await setUp();
    expect(await run(viewer, page)).toEqual(['ok']);
    const { length } = server.requests;
    await wait(1200);
    expect(server.requests).toHaveLength(length);
  });

  it('stops the call when the page is gone', async () => {
    const { server, viewer, page } = await setUp({
      run_report: reads({ run: async () => (await wait(2000), text('late')) }),
    });
    const pending = send(viewer, page, [EU]);
    pending.end(() => undefined);
    while (server.received.length === 0) {
      await wait(20);
    }
    pending.abort();
    await wait(200);
    expect(server.cancelled).toBe(1);
  });

  it('needs the same number of database reads for one call and for ten', async () => {
    const { viewer, page } = await setUp();
    await run(viewer, page);
    const count = async (calls: object[]): Promise<number> => {
      let reads = 0;
      /** Indexes are built in the background, whenever it suits the database. */
      mongoose.set('debug', (_collection: string, method: string) => {
        reads += method === 'createIndex' ? 0 : 1;
      });
      expect(await run(viewer, page, calls)).toEqual(calls.map(() => 'ok'));
      mongoose.set('debug', false);
      return reads;
    };
    const [one, five, ten] = [await count(many(1)), await count(many(5)), await count(many(10))];
    expect([five, ten]).toEqual([one, one]);
  });
});
