import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createModels,
  tenantStorage,
  createTriggerRuns,
  createConnections,
  createSubscriptions,
} from '@librechat/data-schemas';
import type { Subscriptions, Connections, TriggerRuns, IUser } from '@librechat/data-schemas';
import type { Subscription, SubscriptionIdentity } from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import type { RunGrantService } from '~/agents/authority/service';
import { createSubscriptionHandlers } from './handlers';

const DB_SETUP_TIMEOUT_MS = 60_000;
const OWNER = new mongoose.Types.ObjectId().toString();
const OTHER = new mongoose.Types.ObjectId().toString();
const AGENT = 'agent_root';
const LEGACY = ['scheduleId_1_scheduledFor_1', 'scheduleId_1'];

let server: MongoMemoryServer;
let subscriptions: Subscriptions;
let connections: Connections;
let runs: TriggerRuns;
let app: express.Express;

/** Each request acts as the user its headers name, in that user's tenant as the app scopes it. */
function build(
  record: Pick<TriggerRuns, 'recent' | 'recorded'> | undefined,
  listed?: number,
): express.Express {
  const handlers = createSubscriptionHandlers({
    ...(listed != null && { bounds: async () => ({ listed }) }),
    subscriptions,
    connections,
    access: async () => 'ok',
    visible: async (ids) => new Set(ids),
    grants: () => ({}) as unknown as RunGrantService<SubscriptionIdentity>,
    grantStates: async () => ({ states: {} }),
    ...(record && { runs: record }),
  });
  const built = express();
  built.use((req: Request, _res: Response, next: NextFunction) => {
    const tenantId = req.header('x-tenant') || undefined;
    (req as Request & { user: Partial<IUser> }).user = {
      id: req.header('x-user') ?? OWNER,
      role: 'USER',
      ...(tenantId && { tenantId }),
    };
    if (tenantId) tenantStorage.run({ tenantId }, next);
    else next();
  });
  const as = (handler: unknown) => handler as express.RequestHandler;
  built.get('/subscriptions', as(handlers.list));
  built.get('/subscriptions/:id/runs', as(handlers.runs));
  return built;
}

async function subscribe(owner = OWNER, tenantId?: string): Promise<Subscription> {
  const write = async () => {
    const bound = await connections.bind({
      provider: 'github',
      installation: `${owner}-${tenantId ?? 'none'}`,
      account: { id: '99', name: 'acme' },
      createdBy: owner,
    });
    if (!bound.ok) throw new Error('connection was not bound');
    return subscriptions.create(owner, {
      connection: bound.value.id,
      agentId: AGENT,
      events: ['github.check_suite.completed'],
      target: 'new',
      prompt: 'Read the result.',
      actors: 'write',
      bots: false,
      enabled: true,
    });
  };
  return tenantId ? tenantStorage.run({ tenantId }, write) : write();
}

const ref = (subscription: Subscription, key: string) => ({
  subject: { kind: 'subscription', id: subscription.id },
  delivery: { key, event: { occurredAt: 1_800_000_000_000 } },
});

/** A run on record for a subscription, fired `minutes` ago. */
async function ran(
  subscription: Subscription,
  key: string,
  minutes: number,
  end?: { status: 'success' | 'error' | 'interrupted'; error?: string },
) {
  await runs.reserve(ref(subscription, key), {
    user: subscription.user as never,
    ...(subscription.tenantId != null && { tenantId: subscription.tenantId }),
    firedAt: new Date(Date.now() - minutes * 60_000),
    conversationId: `conversation-${key}`,
  });
  if (end) await runs.finish(ref(subscription, key), end);
}

const read = (subscription: Subscription, query = '', user = OWNER) =>
  request(app).get(`/subscriptions/${subscription.id}/runs${query}`).set('x-user', user);

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  await mongoose.models.ScheduleRun.createIndexes();
  for (const name of LEGACY)
    await mongoose.models.ScheduleRun.collection.dropIndex(name).catch(() => undefined);
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  subscriptions = createSubscriptions(mongoose);
  connections = createConnections(mongoose);
  runs = createTriggerRuns(mongoose);
  await mongoose.models.AgentEventSubscription.deleteMany({});
  await mongoose.models.AgentEventConnection.deleteMany({});
  await mongoose.models.ScheduleRun.deleteMany({});
  app = build(runs);
});

describe("a subscription's latest runs", () => {
  it('lists the latest first, with a status, a time and a conversation, five when none is asked', async () => {
    const subscription = await subscribe();
    for (let i = 0; i < 7; i++) await ran(subscription, `d${i}`, i, { status: 'success' });
    const res = await read(subscription);
    expect(res.status).toBe(200);
    expect(res.body.runs.map((run: { key: string }) => run.key)).toEqual([
      'd0',
      'd1',
      'd2',
      'd3',
      'd4',
    ]);
    expect(res.body.runs[0]).toEqual({
      key: 'd0',
      status: 'success',
      firedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      conversationId: 'conversation-d0',
    });
  });

  it('returns as many as asked, inside its bound, and refuses a number outside it', async () => {
    const subscription = await subscribe();
    for (let i = 0; i < 3; i++) await ran(subscription, `d${i}`, i);
    expect((await read(subscription, '?limit=1')).body.runs).toHaveLength(1);
    expect((await read(subscription, '?limit=20')).body.runs).toHaveLength(3);
    for (const limit of ['0', '21', '-1', '1.5', 'all', '']) {
      const res = await read(subscription, `?limit=${limit}`);
      expect([limit, res.status, res.body]).toEqual([limit, 400, { code: 'subscription_invalid' }]);
    }
  });

  it('lets a request ask for as many as the deployment sets, and refuses one above it', async () => {
    const subscription = await subscribe();
    for (let i = 0; i < 30; i++) await ran(subscription, `d${i}`, i);
    app = build(runs, 25);
    expect((await read(subscription, '?limit=25')).body.runs).toHaveLength(25);
    const over = await read(subscription, '?limit=26');
    expect([over.status, over.body]).toEqual([400, { code: 'subscription_invalid' }]);
    // The default page is unchanged by a higher bound.
    expect((await read(subscription)).body.runs).toHaveLength(5);
  });

  it('holds a request, and the default page, to a bound set below them', async () => {
    const subscription = await subscribe();
    for (let i = 0; i < 6; i++) await ran(subscription, `d${i}`, i);
    app = build(runs, 3);
    expect((await read(subscription)).body.runs).toHaveLength(3);
    expect((await read(subscription, '?limit=3')).body.runs).toHaveLength(3);
    expect((await read(subscription, '?limit=4')).status).toBe(400);
    // Twenty was only ever the default: it is refused here like any other number above three.
    expect((await read(subscription, '?limit=20')).status).toBe(400);
  });

  it("shows a run's reason only as a stable code, never as text a row might hold", async () => {
    const subscription = await subscribe();
    await ran(subscription, 'coded', 2, { status: 'error', error: 'run_failed' });
    await ran(subscription, 'worded', 1, {
      status: 'error',
      error: 'connect ECONNREFUSED SECRET-MARKER token=abc',
    });
    await runs.skip(ref(subscription, 'refused'), {
      user: subscription.user as never,
      status: 'refused',
      error: 'provider_missing',
    });
    const res = await read(subscription);
    expect(res.body.runs).toEqual([
      expect.objectContaining({ key: 'refused', status: 'refused', reason: 'provider_missing' }),
      expect.not.objectContaining({ reason: expect.anything() }),
      expect.objectContaining({ key: 'coded', status: 'error', reason: 'run_failed' }),
    ]);
    expect(JSON.stringify(res.body)).not.toContain('SECRET-MARKER');
  });

  it("answers as if it did not exist for another owner's subscription, and reads no run", async () => {
    const subscription = await subscribe();
    await ran(subscription, 'd0', 1);
    const recent = jest.spyOn(runs, 'recent');
    const res = await read(subscription, '', OTHER);
    expect([res.status, res.body]).toEqual([404, { code: 'subscription_not_found' }]);
    expect(recent).not.toHaveBeenCalled();
  });

  it("is not reached from another tenant, and lists only the caller's own runs of it", async () => {
    const subscription = await subscribe(OWNER, 'tenant-a');
    await tenantStorage.run({ tenantId: 'tenant-a' }, () => ran(subscription, 'mine', 1));
    const from = (tenant: string) =>
      request(app)
        .get(`/subscriptions/${subscription.id}/runs`)
        .set('x-user', OWNER)
        .set('x-tenant', tenant);
    expect((await from('tenant-b')).status).toBe(404);
    expect((await from('tenant-a')).body.runs.map((run: { key: string }) => run.key)).toEqual([
      'mine',
    ]);
    // A row filed under the same subscription id for someone else is not the caller's to read.
    await runs.reserve(ref(subscription, 'theirs'), { user: OTHER as never, firedAt: new Date() });
    expect((await from('tenant-a')).body.runs.map((run: { key: string }) => run.key)).toEqual([
      'mine',
    ]);
  });

  it('lists nothing where the server was given no record of runs', async () => {
    const subscription = await subscribe();
    await ran(subscription, 'd0', 1);
    app = build(undefined);
    expect((await read(subscription)).body).toEqual({ runs: [] });
    // No `recorded` at all: only what the list always says.
    expect((await request(app).get('/subscriptions').set('x-user', OWNER)).body).toEqual({
      subscriptions: [expect.objectContaining({ id: subscription.id })],
      actors: ['write', 'any'],
      placeholders: true,
      rules: 20,
      reply: true,
    });
  });
});

describe('whether a run can be put on record here', () => {
  it('is said beside the list: true once the record can hold a row', async () => {
    await subscribe();
    const res = await request(app).get('/subscriptions').set('x-user', OWNER);
    expect(res.body).toMatchObject({ recorded: true, subscriptions: [expect.anything()] });
  });

  it('is true while only an index earlier releases declared is left: the first write drops it', async () => {
    const collection = mongoose.models.ScheduleRun.collection;
    await collection.createIndex(
      { scheduleId: 1, scheduledFor: 1 },
      { name: LEGACY[0], unique: true },
    );
    try {
      // A record built anew, as at startup: nothing is remembered from before.
      app = build(createTriggerRuns(mongoose));
      const res = await request(app).get('/subscriptions').set('x-user', OWNER);
      expect(res.body).toEqual({
        subscriptions: [],
        recorded: true,
        actors: ['write', 'any'],
        placeholders: true,
        rules: 20,
        reply: true,
      });
      // Reading it drops nothing.
      const names = (await collection.indexes()).map((index) => index.name);
      expect(names).toContain(LEGACY[0]);
    } finally {
      await collection.dropIndex(LEGACY[0]);
    }
  });

  it('is false while another index holds every row to a schedule rule', async () => {
    const collection = mongoose.models.ScheduleRun.collection;
    await collection.createIndex({ scheduleId: 1, user: 1 }, { name: 'held', unique: true });
    try {
      app = build(createTriggerRuns(mongoose));
      const res = await request(app).get('/subscriptions').set('x-user', OWNER);
      expect(res.body).toEqual({
        subscriptions: [],
        recorded: false,
        actors: ['write', 'any'],
        placeholders: true,
        rules: 20,
        reply: true,
      });
    } finally {
      await collection.dropIndex('held');
    }
  });
});
