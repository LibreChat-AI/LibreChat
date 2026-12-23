import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { logger, tenantStorage, createConnections } from '@librechat/data-schemas';
import type { RecordAuditEntryInput, Connections, IUser } from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';
import type { EventsConfigSource } from '~/agents/events/settings';
import type { AdminConnectionDeps } from './connections';
import type { PullRequestFetch } from '~/pulls/shared';
import { createAdminConnectionHandlers } from './connections';

/** Encryption reads `CREDS_KEY` when data-schemas loads, before any spec code runs. */
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.CREDS_IV ??= '0123456789abcdef0123456789abcdef';
  return jest.requireActual('@librechat/data-schemas');
});

const DB_SETUP_TIMEOUT_MS = 60_000;
const ADMIN = new mongoose.Types.ObjectId().toString();
const OTHER = new mongoose.Types.ObjectId().toString();
const TENANT = 'tenant-a';
const STRANGER = 'tenant-b';
const START = Date.UTC(2026, 11, 1, 12, 0, 0);
const SECRET = 'state-secret-91d2';
const CLIENT_SECRET = 'linear-client-secret-5c1a';
const CODE = 'linear_code_4f2a';
const ACCESS = 'lin_oauth_access_8e1d';
const REFRESH = 'lin_oauth_refresh_2b7c';
const WORKSPACE = 'dc844923-f9a4-40a3-825c-dea7747e57d6';
const APP_USER = '6f0f2f0a-3c1d-4f0e-8a55-0d9a4d1b7c22';

const ENV = {
  JWT_SECRET: SECRET,
  DOMAIN_SERVER: 'https://chat.example.com/',
  DOMAIN_CLIENT: 'https://chat.example.com/',
  LINEAR_WEBHOOK_SECRET: 'linear-signing-secret-77aa',
  LINEAR_CLIENT_ID: 'linear-client-id',
  LINEAR_CLIENT_SECRET: CLIENT_SECRET,
};
const CONFIG: EventsConfigSource = {
  endpoints: {
    agents: {
      events: {
        enabled: true,
        linear: {
          webhookSecret: '${LINEAR_WEBHOOK_SECRET}',
          clientId: '${LINEAR_CLIENT_ID}',
          clientSecret: '${LINEAR_CLIENT_SECRET}',
        },
      },
    },
  },
};

let server: MongoMemoryServer;
let connections: Connections;
let audit: jest.Mock<Promise<unknown>, [RecordAuditEntryInput, unknown?]>;
let linear: jest.Mock<globalThis.Response, [string]>;
let calls: Array<{ url: string; body: string }>;

function json(body: unknown, status = 200): globalThis.Response {
  return new globalThis.Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Linear as the application sees it: the token endpoint, and the viewer a token names. */
function linearApi(
  workspace = WORKSPACE,
  name = 'Example workspace',
  app = true,
  scope = 'read,write,app:assignable,app:mentionable',
) {
  return (url: string): globalThis.Response => {
    if (url === 'https://api.linear.app/oauth/token') {
      return json({
        access_token: ACCESS,
        refresh_token: REFRESH,
        expires_in: 86_399,
        scope,
        token_type: 'Bearer',
      });
    }
    if (url === 'https://api.linear.app/graphql') {
      return json({
        data: { viewer: { id: APP_USER, app, organization: { id: workspace, name } } },
      });
    }
    return json({ error: 'not found' }, 404);
  };
}

function build(overrides: Partial<AdminConnectionDeps> = {}): express.Express {
  const fetch: PullRequestFetch = async (input, init) => {
    calls.push({ url: input, body: typeof init?.body === 'string' ? init.body : '' });
    return linear(input) as unknown as globalThis.Response;
  };
  const handlers = createAdminConnectionHandlers({
    connections,
    getAppConfig: async () => CONFIG,
    env: ENV,
    fetch,
    recordAuditEntry: audit,
    auditFailClosed: true,
    now: () => START,
    ...overrides,
  });
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const tenantId = req.header('x-tenant') ?? TENANT;
    (req as Request & { user: Partial<IUser> }).user = {
      id: req.header('x-user') ?? ADMIN,
      role: 'ADMIN',
      tenantId,
    };
    tenantStorage.run({ tenantId }, next);
  });
  const as = (handler: unknown) => handler as express.RequestHandler;
  app.get('/connections', as(handlers.list));
  app.post('/connections/install', as(handlers.install));
  app.post('/connections', as(handlers.bind));
  return app;
}

/** Starts a Linear install as `user` and returns the state its link carries. */
async function start(app: express.Express, user = ADMIN, tenant = TENANT): Promise<string> {
  const res = await request(app)
    .post('/connections/install')
    .set('x-user', user)
    .set('x-tenant', tenant)
    .send({ provider: 'linear' });
  expect(res.status).toBe(200);
  return new URL(res.body.url).searchParams.get('state') ?? '';
}

const finish = (app: express.Express, state: string, tenant = TENANT, user = ADMIN) =>
  request(app)
    .post('/connections')
    .set('x-user', user)
    .set('x-tenant', tenant)
    .send({ provider: 'linear', state, code: CODE });

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  connections = createConnections(mongoose);
  await mongoose.models.AgentEventConnection?.deleteMany({});
  calls = [];
  audit = jest.fn<Promise<unknown>, [RecordAuditEntryInput, unknown?]>(async () => undefined);
  linear = jest.fn(linearApi());
});

describe('listing what can be connected', () => {
  it('describes Linear with its webhook and the callback URL it is sent back to', async () => {
    const res = await request(build()).get('/connections');
    expect(res.status).toBe(200);
    expect(res.body.providers).toEqual([
      {
        provider: 'github',
        configured: false,
        ingress: 'https://chat.example.com/api/agents/events/in/github',
      },
      {
        provider: 'linear',
        configured: true,
        ingress: 'https://chat.example.com/api/agents/events/in/linear',
        callback: 'https://chat.example.com/events/connect/linear',
      },
    ]);
    // An older client reads these two as GitHub's, which is not set up here.
    expect(res.body).toMatchObject({
      configured: false,
      ingress: 'https://chat.example.com/api/agents/events/in/github',
    });
    expect(calls).toHaveLength(0);
  });

  it('lists Linear as not configured without its OAuth client, and asks Linear nothing', async () => {
    const app = build({ env: { ...ENV, LINEAR_CLIENT_SECRET: undefined } });
    const res = await request(app).get('/connections');
    expect(res.body.providers[1]).toEqual({
      provider: 'linear',
      configured: false,
      ingress: 'https://chat.example.com/api/agents/events/in/linear',
    });
    const install = await request(app).post('/connections/install').send({ provider: 'linear' });
    expect(install.status).toBe(409);
    expect(install.body.code).toBe('CONNECTION_NOT_CONFIGURED');
    expect(calls).toHaveLength(0);
  });
});

describe('starting a Linear install', () => {
  it("links to Linear's authorization as an app, with a state for this admin, tenant and provider", async () => {
    const res = await request(build()).post('/connections/install').send({ provider: 'linear' });
    expect(res.status).toBe(200);
    expect(res.body.authorize).toBe(res.body.url);
    const url = new URL(res.body.url);
    expect(`${url.origin}${url.pathname}`).toBe('https://linear.app/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'linear-client-id',
      redirect_uri: 'https://chat.example.com/events/connect/linear',
      scope: 'read,write,app:assignable,app:mentionable',
      state: expect.any(String),
      actor: 'app',
      prompt: 'consent',
    });
    const claims = jwt.verify(url.searchParams.get('state') ?? '', SECRET, {
      audience: 'agent-events-install',
      clockTimestamp: Math.floor(START / 1000),
    });
    expect(claims).toMatchObject({ sub: ADMIN, tenant: TENANT, provider: 'linear' });
    expect(calls).toHaveLength(0);
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuses a provider it does not connect by an install', async () => {
    for (const provider of ['webhook', 'gitlab', 7]) {
      const res = await request(build()).post('/connections/install').send({ provider });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CONNECTION_INVALID');
    }
  });
});

describe('finishing a Linear install', () => {
  it.each([
    [false, 'read,write,app:assignable,app:mentionable'],
    [true, 'read,write'],
  ])('refuses an unsuitable grant (%s, %s) without binding', async (actor, scopes) => {
    linear.mockImplementation(linearApi(WORKSPACE, 'Example workspace', actor, scopes));
    const app = build();
    const res = await finish(app, await start(app));
    expect(res.status).toBe(400);
    expect(await mongoose.models.AgentEventConnection.countDocuments()).toBe(0);
  });

  it("binds the workspace the code redeems to the caller's tenant, with its tokens sealed", async () => {
    const app = build();
    const res = await finish(app, await start(app));
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: expect.stringMatching(/^conn_/),
      provider: 'linear',
      installation: WORKSPACE,
      account: { id: WORKSPACE, name: 'Example workspace' },
      status: 'active',
      createdBy: ADMIN,
    });
    expect(JSON.stringify(res.body)).not.toContain('lin_oauth');

    // The code went back with the same callback URL, and the tokens it gave are saved.
    const exchange = new URLSearchParams(calls[0].body);
    expect(Object.fromEntries(exchange)).toEqual({
      grant_type: 'authorization_code',
      code: CODE,
      redirect_uri: 'https://chat.example.com/events/connect/linear',
      client_id: 'linear-client-id',
      client_secret: CLIENT_SECRET,
    });
    expect(await connections.credentials({ provider: 'linear', installation: WORKSPACE })).toEqual({
      access: ACCESS,
      refresh: REFRESH,
      expiresAt: new Date(START + 86_399_000),
      scopes: ['read', 'write', 'app:assignable', 'app:mentionable'],
      user: APP_USER,
    });
    const raw = await mongoose.models.AgentEventConnection.findOne({})
      .select('+credentials')
      .lean<{ tenantId: string; credentials: { access: string } }>();
    expect(raw?.tenantId).toBe(TENANT);
    expect(raw?.credentials.access).not.toContain('lin_oauth');
    expect(audit.mock.calls.map(([entry]) => [entry.action, entry.outcome])).toEqual([
      ['event_connection.bound', 'pending'],
      ['event_connection.bound', 'success'],
    ]);
  });

  it.each([
    ['another admin', OTHER, TENANT],
    ['the same admin in another tenant', ADMIN, STRANGER],
  ])('refuses a state %s was given, asking Linear nothing', async (_label, user, tenant) => {
    const app = build();
    const state = await start(app, user, tenant);
    calls = [];
    const res = await finish(app, state);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('CONNECTION_STATE_INVALID');
    expect(calls).toHaveLength(0);
    expect(await mongoose.models.AgentEventConnection.countDocuments()).toBe(0);
  });

  it("refuses a GitHub install's state for Linear", async () => {
    const github = jwt.sign(
      { sub: ADMIN, tenant: TENANT, provider: 'github', nonce: 'n', iat: START / 1000 },
      SECRET,
      { audience: 'agent-events-install', algorithm: 'HS256', expiresIn: 600 },
    );
    const legacy = jwt.sign({ sub: ADMIN, tenant: TENANT, nonce: 'n', iat: START / 1000 }, SECRET, {
      audience: 'agent-events-install',
      algorithm: 'HS256',
      expiresIn: 600,
    });
    for (const state of [github, legacy]) {
      const res = await finish(build(), state);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('CONNECTION_STATE_INVALID');
    }
    expect(calls).toHaveLength(0);
  });

  it('refuses a return without a code that reads', async () => {
    const app = build();
    const state = await start(app);
    const res = await request(app)
      .post('/connections')
      .send({ provider: 'linear', state, code: 'not a code' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CONNECTION_INVALID');
    expect(calls).toHaveLength(0);
  });

  it('answers a used or expired code as such, and binds nothing', async () => {
    linear.mockImplementation(() => json({ error: 'invalid_grant' }, 400));
    const app = build();
    const res = await finish(app, await start(app));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CONNECTION_CODE_INVALID');
    expect(await mongoose.models.AgentEventConnection.countDocuments()).toBe(0);
  });

  it('answers Linear out of reach as unavailable, naming Linear, and logs no credential', async () => {
    const spies = [jest.spyOn(logger, 'warn'), jest.spyOn(logger, 'error')];
    try {
      linear.mockImplementation(() => {
        throw new Error(`connect ECONNREFUSED ${CLIENT_SECRET}`);
      });
      const app = build();
      const res = await finish(app, await start(app));
      expect(res.status).toBe(503);
      expect(res.body).toEqual({
        error: 'Linear is not reachable',
        code: 'CONNECTION_GITHUB_UNAVAILABLE',
      });
      const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
      for (const secret of [CLIENT_SECRET, CODE, SECRET]) {
        expect(logged).not.toContain(secret);
      }
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  it.each([
    [
      'cannot be reached',
      () => {
        throw new Error('connect ECONNRESET');
      },
    ],
    ['answers with a server error', () => json({ errors: [{ message: 'boom' }] }, 500)],
    [
      'refuses the fresh token',
      () => json({ errors: [{ message: 'Authentication required' }] }, 401),
    ],
  ])(
    'answers a spent code, not a retry, when Linear %s after the code was redeemed',
    async (_label, graphql) => {
      const tokenOnly = linearApi();
      linear.mockImplementation((url) =>
        url === 'https://api.linear.app/graphql' ? graphql() : tokenOnly(url),
      );
      const app = build();
      const res = await finish(app, await start(app));
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CONNECTION_CODE_INVALID');
      expect(await mongoose.models.AgentEventConnection.countDocuments()).toBe(0);
    },
  );

  it('refuses a workspace another tenant holds, leaving its tokens as they are', async () => {
    const app = build();
    expect((await finish(app, await start(app, ADMIN, STRANGER), STRANGER)).status).toBe(201);
    const theirs = await connections.credentials({ provider: 'linear', installation: WORKSPACE });
    const res = await finish(app, await start(app));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CONNECTION_TAKEN');
    expect(await connections.credentials({ provider: 'linear', installation: WORKSPACE })).toEqual(
      theirs,
    );
  });

  it('connects a second workspace beside the first', async () => {
    const other = 'a1b2c3d4-0000-4000-8000-000000000001';
    const app = build();
    expect((await finish(app, await start(app))).status).toBe(201);
    linear.mockImplementation(linearApi(other, 'Second workspace'));
    expect((await finish(app, await start(app))).status).toBe(201);
    const names = (await request(app).get('/connections')).body.connections.map(
      (connection: { account: { name: string } }) => connection.account.name,
    );
    expect(names.sort()).toEqual(['Example workspace', 'Second workspace']);
  });
});
