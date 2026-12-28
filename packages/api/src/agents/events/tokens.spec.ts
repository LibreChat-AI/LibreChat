import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ConnectionError, PermissionBits } from 'librechat-data-provider';
import {
  logger,
  tenantStorage,
  createConnections,
  createIntegrationAccounts,
} from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';
import type { Connections } from '@librechat/data-schemas';
import type { Connection } from 'librechat-data-provider';
import type { EventsConfigSource } from './settings';
import type { TokenHooks } from './provider';
import {
  createTokenStore,
  createTokenHandlers,
  createTokenUpkeep,
  createTokenReconciler,
} from './tokens';

// A token connection's token and secret are encrypted with a key the store reads when it loads.
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY = process.env.CREDS_KEY || 'c'.repeat(64);
  return jest.requireActual('@librechat/data-schemas');
});

const DB_SETUP_TIMEOUT_MS = 60_000;
const OWNER = new mongoose.Types.ObjectId().toString();
const TENANT = 'tenant_tokens';
const TOKEN = 'github_pat_example';

let server: MongoMemoryServer;
let connections: Connections;
let config: EventsConfigSource | null;
let hooks: jest.Mocked<TokenHooks>;
let bits: number;
const nudge = jest.fn();
const sharing = {
  welcome: jest.fn(async () => undefined),
  describe: jest.fn(async (listed: unknown[]) =>
    listed.map(() => ({ resourceId: 'r', permissions: bits })),
  ),
};

const allowing = (kinds: string[]): EventsConfigSource =>
  ({
    endpoints: { agents: { events: { enabled: true, connections: { kinds } } } },
  }) as EventsConfigSource;

function build(): express.Express {
  const handlers = createTokenHandlers({
    connections,
    getAppConfig: async () => config,
    env: {},
    providers: { get: () => ({ admit: () => null, tokens: hooks }) },
    sharing,
    nudge,
  });
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { user: unknown }).user = { id: OWNER, role: 'USER', tenantId: TENANT };
    tenantStorage.run({ tenantId: TENANT }, next);
  });
  app.post('/tokens', handlers.create as unknown as express.RequestHandler);
  app.delete('/tokens/:id', handlers.remove as unknown as express.RequestHandler);
  return app;
}

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  connections = createConnections(mongoose);
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  await mongoose.models.AgentEventConnection?.deleteMany({});
  config = allowing(['github_app', 'github_token']);
  bits = PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;
  hooks = {
    account: jest.fn<ReturnType<TokenHooks['account']>, Parameters<TokenHooks['account']>>(
      async () => ({ ok: true, value: { id: '42', name: 'octocat' } }),
    ),
    targets: jest.fn<string[], Parameters<TokenHooks['targets']>>((filters) =>
      (filters?.repositories ?? [])
        .filter((entry) => entry.includes('/'))
        .map((entry) => (entry.endsWith('/*') ? entry.slice(0, -2) : entry)),
    ),
    check: jest.fn<ReturnType<TokenHooks['check']>, Parameters<TokenHooks['check']>>(
      async () => 'ok',
    ),
    reconcile: jest.fn<Promise<boolean>, [string]>(async () => true),
  };
  jest.clearAllMocks();
});

describe('adding a GitHub token connection', () => {
  it('names it by the account GitHub says the token is, owns it, and never returns the token', async () => {
    const res = await request(build()).post('/tokens').send({ token: TOKEN, name: 'Mine' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      provider: 'github',
      kind: 'github_token',
      account: { id: '42', name: 'octocat' },
      name: 'Mine',
      createdBy: OWNER,
      hooks: [],
    });
    expect(JSON.stringify(res.body)).not.toContain(TOKEN);
    expect(hooks.account).toHaveBeenCalledWith(TOKEN);
    expect(sharing.welcome).toHaveBeenCalledWith(expect.objectContaining({ id: res.body.id }));
    // Stored encrypted, and handed back in the clear only to a trusted read.
    const raw = await mongoose.models.AgentEventConnection.findOne({ id: res.body.id })
      .select('+token +secrets')
      .lean<{ token: string; secrets: Array<{ value: string }> }>();
    expect(raw?.token).not.toContain(TOKEN);
    const held = await connections.held(res.body.id);
    expect(held).toMatchObject({ token: TOKEN, hooks: [] });
    expect(held?.secret).toHaveLength(64);
  });

  it('refuses a token GitHub does not accept, a kind the deployment does not list, and a bad body', async () => {
    hooks.account.mockResolvedValueOnce({ ok: false, error: { code: 'credential' } });
    let res = await request(build()).post('/tokens').send({ token: TOKEN });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe(ConnectionError.token);
    config = allowing(['github_app']);
    res = await request(build()).post('/tokens').send({ token: TOKEN });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(ConnectionError.kind);
    res = await request(build()).post('/tokens').send({ token: '' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe(ConnectionError.invalid);
    config = null;
    res = await request(build()).post('/tokens').send({ token: TOKEN });
    expect(res.status).toBe(503);
    expect(await mongoose.models.AgentEventConnection.countDocuments({})).toBe(0);
  });
});

describe('a GitHub token connection backed by an integration account', () => {
  it("asks GitHub with the account's current token, once per account, and ends with the account", async () => {
    const saved = await tenantStorage.run({ tenantId: TENANT }, () =>
      createIntegrationAccounts(mongoose).upsert({
        user: OWNER,
        provider: 'github',
        account: { id: '42' },
        client: 'oauth_app',
        features: { events: true },
      }),
    );
    if (!saved.ok) throw new Error('Account setup failed');
    const integration = saved.value.id;
    let current: string | null = 'account-token-1';
    const handlers = createTokenHandlers({
      connections,
      integrationToken: async (_user, id) =>
        id === integration
          ? { ok: true, token: 'account-token-1' }
          : { ok: false, error: { code: 'unusable' } },
      getAppConfig: async () => config,
      env: {},
      providers: { get: () => ({ admit: () => null, tokens: hooks }) },
      sharing,
      nudge,
    });
    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as Request & { user: unknown }).user = { id: OWNER, role: 'USER', tenantId: TENANT };
      tenantStorage.run({ tenantId: TENANT }, next);
    });
    app.post('/tokens', handlers.create as unknown as express.RequestHandler);

    const refused = await request(app).post('/tokens').send({ integration: 'acct-other' });
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe(ConnectionError.integration);

    const [made, again] = await Promise.all(
      [1, 2].map(() => request(app).post('/tokens').send({ integration })),
    );
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ kind: 'github_token', integration });
    expect(hooks.account).toHaveBeenCalledWith('account-token-1');
    expect(again.body.id).toBe(made.body.id);

    // An in-flight enable request must not withdraw a reused connection on rollback.
    await tenantStorage.run({ tenantId: TENANT }, async () => {
      const accounts = createIntegrationAccounts(mongoose);
      const until = new Date(Date.now() + 60_000);
      await accounts.beginRemoval(OWNER, integration);
      await accounts.claimRemoval(OWNER, integration, until);
      expect((await request(app).post('/tokens').send({ integration })).status).toBe(400);
      await accounts.prepareRemoval(OWNER, integration, until, { ok: false });
      expect(await connections.get(made.body.id)).toMatchObject({ status: 'active' });
    });

    const store = createTokenStore({
      connections,
      subscriptions: { listening: async () => [] },
      watches: { labels: async () => [] },
      integration: async () => current,
      env: {},
    });
    // The token is read from the account each time, so a refreshed one is used.
    current = 'account-token-2';
    await expect(store.held(made.body.id, 'github.com')).resolves.toMatchObject({
      token: 'account-token-2',
    });
    current = null;
    await connections.bump(made.body.id);
    const other = await request(app).post('/tokens').send({ token: TOKEN });
    await connections.bump(other.body.id);
    await expect(store.held(made.body.id, 'github.com')).resolves.toBeNull();
    expect(await connections.pending(1)).toEqual([other.body.id]);

    // A legacy link keeps its original token in storage, but uses the account grant.
    await tenantStorage.run({ tenantId: TENANT }, async () => {
      await connections.remove(made.body.id);
      await connections.linkIntegration(other.body.id, integration, OWNER);
    });
    current = 'account-token-3';
    const reused = await request(app).post('/tokens').send({ integration });
    expect(reused.body.id).toBe(other.body.id);
    await expect(store.held(other.body.id, 'github.com')).resolves.toMatchObject({
      token: current,
    });
    current = null;
    // A transient failure keeps withdrawal retryable before the account is removed.
    config = null;
    hooks.reconcile.mockResolvedValueOnce(false);
    await expect(
      tenantStorage.run({ tenantId: TENANT }, () => handlers.release(OWNER, integration)),
    ).rejects.toThrow('GitHub webhook removal is pending');
    await expect(
      tenantStorage.run({ tenantId: TENANT }, () => handlers.release(OWNER, integration)),
    ).resolves.toBe(1);
    config = allowing(['github_token']);
    const raced = await request(app).post('/tokens').send({ integration });
    expect(raced.status).toBe(400);
    expect(
      await mongoose.models.AgentEventConnection.countDocuments({ integration, status: 'active' }),
    ).toBe(0);
    await expect(store.held(other.body.id, 'github.com')).resolves.toMatchObject({
      token: '',
      connection: { removing: true },
    });
  });
});

describe('removing a GitHub token connection', () => {
  it('withdraws it for whoever may delete it, and wakes the job that removes it with its webhooks', async () => {
    const made = await request(build()).post('/tokens').send({ token: TOKEN });
    bits = PermissionBits.VIEW;
    let res = await request(build()).delete(`/tokens/${made.body.id}`);
    expect(res.status).toBe(403);
    expect(nudge).not.toHaveBeenCalled();
    bits = PermissionBits.VIEW | PermissionBits.DELETE;
    res = await request(build()).delete(`/tokens/${made.body.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: made.body.id, removed: true });
    expect(nudge).toHaveBeenCalled();
    // It takes no more deliveries, and waits for the job to delete its webhooks and then it.
    await expect(connections.secrets(made.body.id)).resolves.toMatchObject({
      connection: { removing: true },
    });
    await expect(connections.pending(10)).resolves.toEqual([made.body.id]);
  });

  it('answers a connection that is no token connection, or not shared, as missing', async () => {
    const res = await request(build()).delete('/tokens/conn_00000000-0000-4000-8000-000000000009');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe(ConnectionError.missing);
  });
});

describe('finishing a removal', () => {
  it("removes the record and its access entries in the connection's own tenant, whoever woke the job", async () => {
    const made = await tenantStorage.run({ tenantId: TENANT }, () =>
      connections.token({
        account: { id: '42', name: 'octocat' },
        token: TOKEN,
        secret: 's'.repeat(32),
        createdBy: OWNER,
      }),
    );
    await tenantStorage.run({ tenantId: TENANT }, () => connections.withdraw(made.id));
    const seen: Array<string | undefined> = [];
    const store = createTokenStore({
      connections,
      subscriptions: { listening: async () => [] },
      watches: { labels: async () => [] },
      forget: async () => {
        seen.push(tenantStorage.getStore()?.tenantId);
      },
      env: {},
    });
    const held = await store.held(made.id);
    expect(held?.connection.tenantId).toBe(TENANT);
    // Woken by a request of another tenant.
    await tenantStorage.run({ tenantId: 'tenant_elsewhere' }, () => store.finish(held!.connection));
    expect(seen).toEqual([TENANT]);
    await expect(store.held(made.id)).resolves.toBeNull();
  });
});

describe('the upkeep a subscription save asks for', () => {
  const upkeep = () =>
    createTokenUpkeep({
      getAppConfig: async () => config,
      env: {},
      providers: { get: () => ({ admit: () => null, tokens: hooks }) },
      bump,
      nudge,
    });
  const bump = jest.fn(async () => true);
  const connection = {
    id: 'conn_00000000-0000-4000-8000-000000000001',
    provider: 'github' as const,
    kind: 'github_token' as const,
    installation: 'conn_00000000-0000-4000-8000-000000000001',
    account: { id: '42', name: 'octocat' },
    status: 'active' as const,
    createdBy: OWNER,
  };

  it('needs a repository to hook, and says what GitHub answered', async () => {
    await expect(upkeep().check(connection, undefined)).resolves.toBe('repositories');
    await expect(upkeep().check(connection, { repositories: ['12345'] })).resolves.toBe(
      'repositories',
    );
    await expect(upkeep().check(connection, { repositories: ['octo/*'] })).resolves.toBe('ok');
    expect(hooks.check).toHaveBeenCalledWith(connection.id, ['octo']);
    hooks.check.mockResolvedValueOnce({
      code: 'forbidden',
      target: 'a/b',
      need: 'admin:repo_hook',
    });
    await expect(upkeep().check(connection, { repositories: ['a/b'] })).resolves.toEqual({
      code: 'forbidden',
      detail: { target: 'a/b', need: 'admin:repo_hook' },
    });
    hooks.check.mockResolvedValueOnce({ code: 'credential', target: 'a/b' });
    await expect(upkeep().check(connection, { repositories: ['a/b'] })).resolves.toEqual({
      code: 'forbidden',
      detail: { target: 'a/b' },
    });
    hooks.check.mockResolvedValueOnce('unavailable');
    await expect(upkeep().check(connection, { repositories: ['a/b'] })).resolves.toBe(
      'unavailable',
    );
    // A connection whose token is no longer held is not the token's refusal.
    hooks.check.mockResolvedValueOnce('gone');
    await expect(upkeep().check(connection, { repositories: ['a/b'] })).resolves.toBe('connection');
  });

  it('lets a change that could not be recorded fail the request', async () => {
    bump.mockRejectedValueOnce(new Error('store down'));
    await expect(upkeep().changed(connection.id)).rejects.toThrow('store down');
    expect(nudge).not.toHaveBeenCalled();
  });

  it('records the change and wakes the job, which applies it; nothing is reconciled inline', async () => {
    await upkeep().changed(connection.id);
    expect(bump).toHaveBeenCalledWith(connection.id);
    expect(nudge).toHaveBeenCalled();
    expect(hooks.reconcile).not.toHaveBeenCalled();
  });
});

describe('the reconcile job', () => {
  const job = (pending: string[], leads: () => Promise<boolean>, canArm = () => true) =>
    createTokenReconciler({
      getAppConfig: async () => config,
      env: {},
      providers: { get: () => ({ admit: () => null, tokens: hooks }) },
      pending: async () => pending,
      withdrawn: async () => [],
      finish: async () => undefined,
      leads,
      canArm,
    });

  it('runs on the leader only, one connection at a time, in order', async () => {
    const order: string[] = [];
    let inFlight = 0;
    hooks.reconcile.mockImplementation(async (id) => {
      inFlight += 1;
      expect(inFlight).toBe(1);
      await new Promise((resolve) => setImmediate(resolve));
      order.push(id);
      inFlight -= 1;
      return true;
    });
    await expect(job(['a', 'b', 'c'], async () => false).pass()).resolves.toMatchObject({
      end: 'follower',
    });
    expect(hooks.reconcile).not.toHaveBeenCalled();
    await expect(job(['a', 'b', 'c'], async () => true).pass()).resolves.toEqual({
      reconciled: 3,
      failed: 0,
      end: 'done',
    });
    expect(order).toEqual(['a', 'b', 'c']);
  });

  it('runs once more for a wake that came during a run, never two at once', async () => {
    let calls = 0;
    let inFlight = 0;
    hooks.reconcile.mockImplementation(async () => {
      calls += 1;
      inFlight += 1;
      expect(inFlight).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return true;
    });
    const reconciler = job(['a'], async () => true);
    // Before it is started, a wake does nothing.
    reconciler.nudge();
    expect(calls).toBe(0);
    await reconciler.initialize();
    reconciler.nudge();
    reconciler.nudge();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await reconciler.stop();
    expect(calls).toBe(2);
  });

  it('never runs where the replicas cannot coordinate, not even when a request wakes it', async () => {
    const reconciler = job(
      ['a'],
      async () => true,
      () => false,
    );
    await reconciler.initialize();
    reconciler.nudge();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await reconciler.stop();
    expect(hooks.reconcile).not.toHaveBeenCalled();
  });
});

describe('a pass while events are off or GitHub is not set up', () => {
  const forget = jest.fn(async (_connection: Connection) => undefined);
  const add = () =>
    tenantStorage.run({ tenantId: TENANT }, () =>
      connections.token({
        account: { id: '42', name: 'octocat' },
        token: TOKEN,
        secret: 'a-webhook-secret-of-some-length',
        createdBy: OWNER,
      }),
    );
  const withdraw = (id: string) =>
    tenantStorage.run({ tenantId: TENANT }, () => connections.withdraw(id));
  const job = (leads = async () => true) =>
    createTokenReconciler({
      getAppConfig: async () => config,
      env: {},
      providers: { get: () => (config == null ? { admit: () => null, tokens: hooks } : null) },
      pending: connections.pending,
      withdrawn: connections.withdrawn,
      finish: createTokenStore({
        connections,
        subscriptions: { listening: async () => [] },
        watches: { labels: async () => [] },
        forget,
        env: {},
      }).finish,
      leads,
    });

  beforeEach(() => forget.mockReset());

  it.each([
    ['events are off', null],
    ['GitHub is not set up', allowing([])],
  ])('removes a withdrawn connection and its token when %s', async (_when, settings) => {
    config = settings;
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const [kept, gone] = [await add(), await add()];
    await connections.settle(
      gone.id,
      [{ target: 'octo/widgets', id: 7, events: ['push'], status: 'active' }],
      0,
    );
    await withdraw(gone.id);

    await expect(job().pass()).resolves.toEqual({ reconciled: 1, failed: 0, end: 'off' });

    const rows = mongoose.models.AgentEventConnection.collection;
    await expect(rows.findOne({ id: gone.id })).resolves.toBeNull();
    expect(forget.mock.calls.map(([connection]) => connection.id)).toEqual([gone.id]);
    await expect(connections.held(kept.id)).resolves.toMatchObject({ token: TOKEN });
    expect(hooks.reconcile).not.toHaveBeenCalled();
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('remain at GitHub');
    expect(logged).not.toMatch(/octo|widgets/);
    warn.mockRestore();
  });

  it('is left to the leader, and tried again when removing one fails', async () => {
    config = null;
    const gone = await add();
    await withdraw(gone.id);
    await expect(job(async () => false).pass()).resolves.toMatchObject({ end: 'follower' });
    await expect(connections.held(gone.id)).resolves.not.toBeNull();

    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    forget.mockRejectedValueOnce(new Error('store down'));
    await expect(job().pass()).resolves.toEqual({ reconciled: 0, failed: 1, end: 'off' });
    await expect(connections.held(gone.id)).resolves.not.toBeNull();
    await expect(job().pass()).resolves.toEqual({ reconciled: 1, failed: 0, end: 'off' });
    await expect(connections.held(gone.id)).resolves.toBeNull();
    error.mockRestore();
  });
});
