import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createModels,
  createMethods,
  runAsSystem,
  tenantStorage,
  AGENT_TRIGGER_WORKER_CAPABILITY_SUBSCRIPTION_MANUAL_V2,
  createEventLogs,
  createTriggerRuns,
  createConnections,
  createSubscriptions,
} from '@librechat/data-schemas';
import type { EventLogs, Subscriptions, Connections, IUser } from '@librechat/data-schemas';
import type { Subscription, SubscriptionIdentity } from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import type { RunGrantService } from '~/agents/authority/service';
import { prepareAgentTriggerDelivery } from '~/agents/triggers/delivery';
import { createAgentTriggerEnvelope } from '~/agents/triggers/envelope';
import { createManualActivity, manualEnvelope } from './manual';
import { createSubscriptionHandlers } from './handlers';

const DB_SETUP_TIMEOUT_MS = 60_000;
const OWNER = new mongoose.Types.ObjectId().toString();
const OTHER = new mongoose.Types.ObjectId().toString();
const DAY = 24 * 60 * 60 * 1000;
const REVIEW = 'github.pull_request_review.submitted';
const SUITE = 'github.check_suite.completed';

let server: MongoMemoryServer;
let subscriptions: Subscriptions;
let connections: Connections;
let log: EventLogs;
let app: express.Express;
let methods: ReturnType<typeof createMethods>;

function build(
  withLog = true,
  visible: (resourceIds: string[]) => Promise<ReadonlySet<string>> = async (ids) => new Set(ids),
  size?: number,
): express.Express {
  const handlers = createSubscriptionHandlers({
    subscriptions,
    connections,
    access: async () => 'ok',
    grants: () => ({}) as unknown as RunGrantService<SubscriptionIdentity>,
    grantStates: async () => ({ states: {} }),
    runs: createTriggerRuns(mongoose),
    receipts: methods.getManualSubscriptionReceipts,
    dead: methods.getDeadAgentTriggerDeliveryKeys,
    ...(withLog && { log }),
    visible,
    ...(size != null && { bounds: async () => ({ listed: 20, activity: size }) }),
  });
  const built = express();
  built.use(express.json());
  built.use((req: Request, _res: Response, next: NextFunction) => {
    const tenantId = req.header('x-tenant');
    (req as Request & { user: Partial<IUser> }).user = {
      id: req.header('x-user') ?? OWNER,
      role: 'USER',
      tenantId,
    };
    tenantStorage.run({ tenantId }, next);
  });
  const as = (handler: unknown) => handler as express.RequestHandler;
  built.get('/subscriptions/:id/runs', as(handlers.runs));
  built.get('/subscriptions/:id/runs/:key', as(handlers.receipt));
  built.get('/subscriptions/:id/activity', as(handlers.activity));
  built.get('/activity', as(handlers.feed));
  built.get('/setup/activity', as(handlers.tenantFeed));
  built.post('/subscriptions/:id/test', as(handlers.test));
  built.delete('/subscriptions/:id', as(handlers.remove));
  return built;
}

async function subscribe(overrides: Partial<Subscription> = {}): Promise<Subscription> {
  const bound = await connections.bind({
    provider: 'github',
    installation: `inst-${Math.random()}`,
    account: { id: '99', name: 'acme' },
    createdBy: OWNER,
  });
  if (!bound.ok) throw new Error('connection was not bound');
  return subscriptions.create(OWNER, {
    connection: bound.value.id,
    agentId: 'agent_root',
    events: [REVIEW, SUITE],
    target: 'new',
    prompt: 'Read the result.',
    actors: 'write',
    bots: false,
    enabled: true,
    ...overrides,
  });
}

const draft = (subscription: Subscription, key: string, at: number) => ({
  key,
  pair: `pair_${key}`,
  user: OWNER,
  subscription: subscription.id,
  agentId: subscription.agentId,
  connection: subscription.connection,
  type: REVIEW,
  item: 'github:pr:101#7',
  label: 'acme/widgets#7',
  url: 'https://github.com/acme/widgets/pull/7',
  actor: 'octocat',
  occurredAt: new Date(at - 1000),
  at: new Date(at),
  expiresAt: new Date(at + 30 * DAY),
});

beforeAll(async () => {
  server = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  /** A subscription's run is refused until these are built. */
  await mongoose.models.ScheduleRun.createIndexes();
  methods = createMethods(mongoose);
  await runAsSystem(() => methods.ensureAgentTriggerDeliveryIndexes());
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  await Promise.all(
    [
      'AgentEventLog',
      'AgentEventSubscription',
      'AgentEventConnection',
      'ScheduleRun',
      'Conversation',
      'AgentTriggerDelivery',
      'AgentTriggerLaneSequence',
      'AgentTriggerOrderingLane',
    ].map((name) => mongoose.models[name]?.deleteMany({})),
  );
  subscriptions = createSubscriptions(mongoose);
  connections = createConnections(mongoose);
  log = createEventLogs(mongoose);
  app = build();
});

describe('GET /subscriptions/:id/activity', () => {
  it('lists what each event did, the latest first, with the run a queued one started', async () => {
    const subscription = await subscribe();
    const at = Date.parse('2026-12-01T12:00:00.000Z');
    await log.decide([
      { ...draft(subscription, 'evl_run', at), outcome: 'pending', mode: 'start' },
      { ...draft(subscription, 'evl_skip', at + 1000), outcome: 'skipped', reason: 'bot' },
    ]);
    await log.settle([{ key: 'evl_run', outcome: 'queued', delivery: 'dlv_run' }]);
    await mongoose.connection.collection('scheduleruns').insertOne({
      kind: 'subscription',
      subject: subscription.id,
      deliveryKey: 'dlv_run',
      user: new mongoose.Types.ObjectId(OWNER),
      status: 'success',
      scheduledFor: new Date(at),
      firedAt: new Date(at),
      conversationId: 'convo_1',
    });

    const response = await request(app).get(`/subscriptions/${subscription.id}/activity`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      activity: [
        expect.objectContaining({
          id: 'evl_skip',
          outcome: 'skipped',
          reason: 'bot',
          label: 'acme/widgets#7',
          actor: 'octocat',
        }),
        expect.objectContaining({
          id: 'evl_run',
          outcome: 'queued',
          mode: 'start',
          run: { status: 'success', conversationId: 'convo_1' },
        }),
      ],
    });
    expect(response.body.activity[1]).not.toHaveProperty('delivery');
  });

  it('shows a queued event that was given up with no run as failed, on every list', async () => {
    const subscription = await subscribe();
    const at = Date.parse('2026-12-01T12:00:00.000Z');
    await log.decide([
      { ...draft(subscription, 'evl_dead', at), outcome: 'pending', mode: 'start' },
      { ...draft(subscription, 'evl_waits', at + 500), outcome: 'pending', mode: 'start' },
      { ...draft(subscription, 'evl_shielded', at + 900), outcome: 'pending', mode: 'start' },
    ]);
    await log.settle([
      { key: 'evl_dead', outcome: 'queued', delivery: 'dlv_dead' },
      { key: 'evl_waits', outcome: 'queued', delivery: 'dlv_waits' },
      { key: 'evl_shielded', outcome: 'queued', delivery: 'dlv_shielded' },
    ]);
    await mongoose.connection.collection('agenttriggerdeliveries').insertMany([
      { deliveryKey: 'dlv_dead', status: 'dead' },
      { deliveryKey: 'dlv_waits', status: 'pending' },
      /** Dead while its lane still reads pending, as a worker capability leaves one. */
      {
        deliveryKey: 'dlv_shielded',
        status: 'pending',
        requiredWorkerCapability: 'batch',
        capabilityStatus: 'dead',
      },
    ]);

    for (const path of [`/subscriptions/${subscription.id}/activity`, '/activity']) {
      const response = await request(app).get(path);
      expect(response.body.activity).toMatchObject([
        { id: 'evl_shielded', outcome: 'failed', reason: 'gave_up' },
        { id: 'evl_waits', outcome: 'queued' },
        { id: 'evl_dead', outcome: 'failed', reason: 'gave_up' },
      ]);
    }
  });

  it('pages back from where the last page ended', async () => {
    const subscription = await subscribe();
    const at = Date.parse('2026-12-01T12:00:00.000Z');
    await log.decide(
      Array.from({ length: 23 }, (_, i) => ({
        ...draft(subscription, `evl_${i}`, at + i * 1000),
        outcome: 'skipped' as const,
        reason: 'off',
      })),
    );
    const first = await request(app).get(`/subscriptions/${subscription.id}/activity`);
    expect(first.body.activity).toHaveLength(20);
    expect(first.body.next).toBe(`${new Date(at + 3000).toISOString()}~evl_3`);
    const second = await request(app).get(
      `/subscriptions/${subscription.id}/activity?before=${encodeURIComponent(first.body.next)}`,
    );
    expect(second.body.activity.map((entry: { id: string }) => entry.id)).toEqual([
      'evl_2',
      'evl_1',
      'evl_0',
    ]);
    expect(second.body).not.toHaveProperty('next');
  });

  it('shows a gathered event with the run of the turn it was gathered into', async () => {
    const subscription = await subscribe();
    const at = Date.parse('2026-12-01T12:00:00.000Z');
    await log.decide([
      { ...draft(subscription, 'evl_root', at), outcome: 'pending', mode: 'start' },
      { ...draft(subscription, 'evl_member', at + 500), outcome: 'pending', mode: 'start' },
    ]);
    await log.settle([
      { key: 'evl_root', outcome: 'queued', delivery: 'dlv_root' },
      { key: 'evl_member', outcome: 'queued', delivery: 'dlv_member' },
    ]);
    const deliveries = mongoose.connection.collection('agenttriggerdeliveries');
    const { insertedId } = await deliveries.insertOne({ deliveryKey: 'dlv_root' });
    await deliveries.insertOne({ deliveryKey: 'dlv_member', batchRootId: insertedId });
    await mongoose.connection.collection('scheduleruns').insertOne({
      kind: 'subscription',
      subject: subscription.id,
      deliveryKey: 'dlv_root',
      user: new mongoose.Types.ObjectId(OWNER),
      status: 'success',
      scheduledFor: new Date(at),
      firedAt: new Date(at),
      conversationId: 'convo_gathered',
    });
    const response = await request(app).get(`/subscriptions/${subscription.id}/activity`);
    expect(
      response.body.activity.map((entry: { id: string; run?: { conversationId?: string } }) => [
        entry.id,
        entry.run?.conversationId,
      ]),
    ).toEqual([
      ['evl_member', 'convo_gathered'],
      ['evl_root', 'convo_gathered'],
    ]);
  });

  it("answers another owner's subscription as missing, and a bad page start as invalid", async () => {
    const subscription = await subscribe();
    const other = await request(app)
      .get(`/subscriptions/${subscription.id}/activity`)
      .set('x-user', OTHER);
    expect(other.status).toBe(404);
    expect(other.body).toEqual({ code: 'subscription_not_found' });
    for (const before of ['soon', '2026-12-01T12:00:00.000Z', '2026-12-01T12:00:00.000Z~x~y']) {
      const bad = await request(app).get(
        `/subscriptions/${subscription.id}/activity?before=${encodeURIComponent(before)}`,
      );
      expect(bad.status).toBe(400);
    }
  });

  it('removes what its events did with the subscription', async () => {
    const subscription = await subscribe();
    const kept = await subscribe();
    const at = Date.parse('2026-12-01T12:00:00.000Z');
    await log.decide([
      { ...draft(subscription, 'evl_gone', at), outcome: 'skipped', reason: 'bot' },
      { ...draft(kept, 'evl_kept', at), outcome: 'skipped', reason: 'bot' },
    ]);
    expect((await request(app).delete(`/subscriptions/${subscription.id}`)).status).toBe(204);
    const left = await mongoose.models.AgentEventLog.find({}).lean<Array<{ key: string }>>();
    expect(left.map((row) => row.key)).toEqual(['evl_kept']);
  });

  it('reads as empty where the deployment keeps no log', async () => {
    const subscription = await subscribe();
    const response = await request(build(false)).get(`/subscriptions/${subscription.id}/activity`);
    expect(response.body).toEqual({ activity: [] });
  });
});

describe('GET /activity and GET /setup/activity', () => {
  async function seed() {
    const mine = await subscribe();
    const other = await subscribe({ agentId: 'agent_other' });
    const theirs = await subscriptions.create(OTHER, {
      connection: mine.connection,
      agentId: 'agent_theirs',
      events: [REVIEW],
      target: 'new',
      prompt: 'Read the result.',
      actors: 'write',
      bots: false,
      enabled: true,
    });
    const at = Date.parse('2026-12-01T12:00:00.000Z');
    await log.decide([
      { ...draft(mine, 'evl_mine', at), outcome: 'pending', mode: 'start' },
      { ...draft(other, 'evl_other', at + 1000), outcome: 'skipped', reason: 'bot' },
      { ...draft(theirs, 'evl_theirs', at + 2000), user: OTHER, outcome: 'skipped', reason: 'bot' },
    ]);
    await log.settle([{ key: 'evl_mine', outcome: 'queued', delivery: 'dlv_mine' }]);
    await mongoose.connection.collection('scheduleruns').insertOne({
      kind: 'subscription',
      subject: mine.id,
      deliveryKey: 'dlv_mine',
      user: new mongoose.Types.ObjectId(OWNER),
      status: 'success',
      scheduledFor: new Date(at),
      firedAt: new Date(at),
      conversationId: 'convo_mine',
    });
    return { mine, other, theirs };
  }

  it("lists the caller's events across their subscriptions, each naming its subscription and agent", async () => {
    const { mine, other } = await seed();
    const response = await request(app).get('/activity');
    expect(response.status).toBe(200);
    expect(response.body.activity).toEqual([
      expect.objectContaining({ id: 'evl_other', subscription: other.id, agentId: 'agent_other' }),
      expect.objectContaining({
        id: 'evl_mine',
        subscription: mine.id,
        agentId: 'agent_root',
        run: { status: 'success', conversationId: 'convo_mine' },
      }),
    ]);
  });

  it("never lists another owner's events to the caller", async () => {
    await seed();
    const response = await request(app).get('/activity').set('x-user', OTHER);
    expect(response.body.activity.map((entry: { id: string }) => entry.id)).toEqual(['evl_theirs']);
  });

  it('removes revoked metadata from both personal routes before paging', async () => {
    const { mine, other } = await seed();
    const allowed = new Set((await connections.list()).map(({ resourceId }) => resourceId!));
    const checked = jest.fn(async (ids: string[]) => new Set(ids.filter((id) => allowed.has(id))));
    app = build(true, checked, 1);

    const detail = `/subscriptions/${other.id}/activity`;
    expect(
      (await request(app).get(detail)).body.activity.map(({ id }: { id: string }) => id),
    ).toEqual(['evl_other']);

    const revoked = await connections.get(other.connection);
    allowed.delete(revoked!.resourceId!);
    const denied = await request(app).get(detail);
    expect(denied.status).toBe(404);
    expect(denied.body).toEqual({ code: 'connection_not_found' });

    const personal = await request(app).get('/activity');
    expect(personal.body.activity).toEqual([
      expect.objectContaining({ id: 'evl_mine', subscription: mine.id }),
    ]);
    expect(personal.body.next).toBeUndefined();

    const admin = await request(build(true, checked)).get('/setup/activity');
    expect(admin.body.activity).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'evl_other' })]),
    );
  });

  it('lists every owner for the tenant view, with each run read under its own owner', async () => {
    await seed();
    const response = await request(app).get('/setup/activity');
    expect(response.status).toBe(200);
    expect(response.body.activity.map((entry: { id: string }) => entry.id)).toEqual([
      'evl_theirs',
      'evl_other',
      'evl_mine',
    ]);
    expect(response.body.activity[2].run).toEqual({
      status: 'success',
      conversationId: 'convo_mine',
    });
  });

  it('pages across subscriptions and refuses a bad page start', async () => {
    await seed();
    app = build(true, undefined, 1);
    const first = await request(app).get('/activity');
    expect(first.body.activity).toHaveLength(1);
    const next = await request(app).get('/activity').query({ before: first.body.next });
    expect(next.body.activity.map((entry: { id: string }) => entry.id)).toEqual(['evl_mine']);
    expect((await request(app).get('/activity').query({ before: 'nope' })).status).toBe(400);
  });
});

describe('POST /subscriptions/:id/test', () => {
  it('runs a sample its filters accept through its rules, and runs nothing', async () => {
    const subscription = await subscribe({
      filters: { repositories: ['acme/widgets'], branches: ['main'] },
      prompt: 'Review {{repo}}.',
    });
    const response = await request(app)
      .post(`/subscriptions/${subscription.id}/test`)
      .send({ type: REVIEW });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      sample: { type: REVIEW, label: 'acme/widgets#1', actor: 'sample-user' },
      matched: true,
      actorChecked: false,
      input: 'Review acme/widgets.',
      target: 'new',
    });
    expect(await mongoose.models.AgentTriggerDelivery?.countDocuments({})).toBeFalsy();
  });

  it('accepts a repository filter given by numeric id', async () => {
    const subscription = await subscribe({ filters: { repositories: ['12345'] } });
    const response = await request(app)
      .post(`/subscriptions/${subscription.id}/test`)
      .send({ type: REVIEW });
    expect(response.body).toMatchObject({ matched: true });
  });

  it('says which rule turns the sample away', async () => {
    const subscription = await subscribe({ enabled: false, actors: 'any' });
    const response = await request(app)
      .post(`/subscriptions/${subscription.id}/test`)
      .send({ type: SUITE });
    expect(response.body).toMatchObject({ matched: false, reason: 'off', actorChecked: true });
  });

  it('refuses an event type the subscription does not listen for', async () => {
    const subscription = await subscribe();
    for (const type of ['github.issue_comment.created', 'nonsense', 42]) {
      const response = await request(app)
        .post(`/subscriptions/${subscription.id}/test`)
        .send({ type });
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ code: 'subscription_invalid' });
    }
  });
});

describe('manual delivery receipts and activity', () => {
  it('joins the same manual row across retries, observes failure and requeue, and fences unrelated reads', async () => {
    const tenant = 'events-tenant';
    const scoped = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId: tenant }, work);
    const sub = await scoped(() => subscribe());
    const unrelated = await scoped(() => subscribe());
    const envelope = manualEnvelope(sub);
    const draft = prepareAgentTriggerDelivery(envelope, {
      requiredWorkerCapability: AGENT_TRIGGER_WORKER_CAPABILITY_SUBSCRIPTION_MANUAL_V2,
    });
    const { delivery } = await runAsSystem(() => methods.enqueueAgentTriggerDelivery(draft));
    const writer = createManualActivity({
      getSubscription: subscriptions.get,
      getAppConfig: async () => undefined,
      record: log.recordManual,
    });
    const receipt = `/subscriptions/${sub.id}/runs/${draft.deliveryKey}`;
    const paths = [`/subscriptions/${sub.id}/activity`, '/activity', '/setup/activity'];
    const read = (path: string) => request(app).get(path).set('x-tenant', tenant);
    const all = () => Promise.all(paths.map((path) => read(path).expect(200)));
    const point: string[] = [];
    const start = performance.now();
    mongoose.set('debug', (collection: string, operation: string) =>
      point.push(`${collection}.${operation}`),
    );
    try {
      await read(receipt).expect(200, { status: 'pending' });
    } finally {
      mongoose.set('debug', false);
    }
    expect(point).toEqual([
      'agenteventsubscriptions.findOne',
      'agenttriggerdeliveries.find',
      'scheduleruns.find',
    ]);
    if (process.env.MEASURE_MANUAL_EVENT === '1')
      process.stdout.write(
        `manual receipt: ${(performance.now() - start).toFixed(1)}ms; ${point.join(', ')}\n`,
      );

    const first = performance.now();
    const write: string[] = [];
    mongoose.set('debug', (collection: string, operation: string) =>
      write.push(`${collection}.${operation}`),
    );
    try {
      await Promise.all([runAsSystem(() => writer(envelope)), runAsSystem(() => writer(envelope))]);
    } finally {
      mongoose.set('debug', false);
    }
    expect(write.filter((cmd) => cmd === 'agenteventlogs.updateOne')).toHaveLength(2);
    if (process.env.MEASURE_MANUAL_EVENT === '1')
      process.stdout.write(
        `two concurrent manual activity writes: ${(performance.now() - first).toFixed(1)}ms; ${write.join(', ')}\n`,
      );

    for (const response of await all()) {
      expect(response.body.activity).toEqual([
        expect.objectContaining({
          id: expect.stringMatching(/^evl_/),
          type: 'subscription.manual',
          outcome: 'queued',
          mode: 'start',
        }),
      ]);
      expect(response.body.activity[0]).not.toHaveProperty('actor');
      expect(response.body.activity[0]).not.toHaveProperty('url');
      expect(response.body.activity[0]).not.toHaveProperty('label');
      expect(response.body.activity[0]).not.toHaveProperty('run');
    }
    await read(receipt).set('x-user', OTHER).expect(404);
    await read(receipt).set('x-tenant', 'other-tenant').expect(404);
    await read(`/subscriptions/${unrelated.id}/runs/${draft.deliveryKey}`).expect(404);
    await read(`/subscriptions/${unrelated.id}/activity`).expect(200, { activity: [] });
    await read('/activity').set('x-user', OTHER).expect(200, { activity: [] });
    await request(app).get('/activity').expect(200, { activity: [] });
    await read('/setup/activity').set('x-tenant', 'other-tenant').expect(200, { activity: [] });
    await request(build(true, async () => new Set()))
      .get('/activity')
      .set('x-tenant', tenant)
      .expect(200, { activity: [] });
    const webhook = createAgentTriggerEnvelope({
      mode: 'fire',
      deliveryId: 'automatic',
      requestId: 'automatic',
      receivedAt: Date.now(),
      principal: { id: sub.user, tenantId: tenant },
      target: { agentId: sub.agentId },
      input: 'automatic',
      event: {
        id: 'automatic',
        type: REVIEW,
        occurredAt: Date.now(),
        source: { type: 'subscription', id: sub.id },
      },
    });
    const auto = await runAsSystem(() =>
      methods.enqueueAgentTriggerDelivery(
        prepareAgentTriggerDelivery(webhook, { availableAt: new Date(Date.now() + DAY) }),
      ),
    );
    await read(`/subscriptions/${sub.id}/runs/${auto.delivery.deliveryKey}`).expect(404);
    await runAsSystem(() => writer(webhook));
    expect((await read('/activity')).body.activity).toHaveLength(1);

    async function claim(token: string) {
      return runAsSystem(async () => {
        const now = new Date();
        const fence = { workerId: 'manual-worker', claimToken: token };
        const pick = await methods.claimNextAgentTriggerDelivery({
          ...fence,
          now,
          leaseUntil: new Date(now.getTime() + 60_000),
          workerCapabilities: [AGENT_TRIGGER_WORKER_CAPABILITY_SUBSCRIPTION_MANUAL_V2],
        });
        expect(pick?.deliveryKey).toBe(draft.deliveryKey);
        const attempt = await methods.beginAgentTriggerDeliveryAttempt({
          ...fence,
          id: delivery.id,
          now,
        });
        if (attempt == null) throw new Error('Delivery attempt was not started');
        return { ...fence, id: delivery.id, attempt };
      });
    }
    const retry = await claim('retry');
    const error = {
      code: 'FAILED',
      message: 'private diagnostic',
      certainty: 'definite' as const,
      retryable: true,
      attemptedAt: new Date(),
    };
    expect(
      await runAsSystem(() =>
        methods.retryAgentTriggerDelivery({
          ...retry,
          error,
          availableAt: new Date(),
        }),
      ),
    ).toBe(true);
    await read(receipt).expect(200, { status: 'pending' });
    await runAsSystem(() => writer(envelope));
    const warm: string[] = [];
    const warmed = performance.now();
    mongoose.set('debug', (collection: string, operation: string) =>
      warm.push(`${collection}.${operation}`),
    );
    try {
      await runAsSystem(() => writer(envelope));
    } finally {
      mongoose.set('debug', false);
    }
    expect(warm).toEqual(['agenteventsubscriptions.findOne', 'agenteventlogs.updateOne']);
    if (process.env.MEASURE_MANUAL_EVENT === '1')
      process.stdout.write(
        `manual activity retry: ${(performance.now() - warmed).toFixed(1)}ms; ${warm.join(', ')}\n`,
      );
    const dead = await claim('dead');
    expect(
      await runAsSystem(() =>
        methods.deadLetterAgentTriggerDelivery({
          ...dead,
          error: { ...error, retryable: false },
          settledAt: new Date(),
        }),
      ),
    ).toBe(true);
    await read(receipt).expect(200, { status: 'unconfirmed' });
    for (const response of await all()) {
      expect(response.body.activity).toEqual([
        expect.objectContaining({
          outcome: 'failed',
          reason: 'manual_unconfirmed',
        }),
      ]);
      expect(response.text).not.toContain('private diagnostic');
    }
    await runAsSystem(() => methods.requeueAgentTriggerDelivery(delivery.id, new Date()));
    await read(receipt).expect(200, { status: 'pending' });
    await runAsSystem(() => writer(envelope));
    const last = await claim('success');
    const now = new Date();
    const ref = {
      subject: { kind: 'subscription' as const, id: sub.id },
      delivery: { key: draft.deliveryKey, event: { occurredAt: envelope.event.occurredAt } },
    };
    const runs = createTriggerRuns(mongoose);
    const generation = { conversationId: 'manual-chat', jobCreatedAt: now };
    expect(
      await scoped(() =>
        runs.reserve(ref, {
          user: new mongoose.Types.ObjectId(OWNER),
          tenantId: tenant,
          ...generation,
          manualAdmitted: false,
          firedAt: now,
        }),
      ),
    ).toHaveProperty('run');
    await read(receipt).expect(200, { status: 'pending' });
    expect((await read(paths[0])).body.activity[0]).not.toHaveProperty('run');
    expect(
      await runAsSystem(() =>
        methods.completeAgentTriggerDelivery({
          ...last,
          result: {
            mode: 'fire',
            status: 'started',
            conversationId: 'manual-chat',
            streamId: 'private-stream',
          },
          settledAt: now,
        }),
      ),
    ).toBe(true);
    const history = `/subscriptions/${sub.id}/runs`;
    await read(receipt).expect(200, { status: 'pending' });
    await read(history).expect(200, { runs: [] });
    expect((await read(paths[0])).body.activity[0]).not.toHaveProperty('run');

    const save = (user: string) =>
      scoped(() =>
        mongoose.models.Conversation.create({
          user,
          tenantId: tenant,
          conversationId: 'manual-chat',
          endpoint: 'agents',
        }),
      );
    const foreign = await save(OTHER);
    await read(receipt).expect(200, { status: 'pending' });
    expect(
      await scoped(() =>
        runs.confirmManualAdmission(ref, {
          ...generation,
          jobCreatedAt: new Date(+now + 1),
        }),
      ),
    ).toBe(false);
    expect(await scoped(() => runs.confirmManualAdmission(ref, generation))).toBe(true);
    // The acknowledged, admitted run still cannot expose another owner's chat.
    await read(receipt).expect(200, { status: 'pending' });
    expect((await read(history)).body.runs[0]).not.toHaveProperty('conversationId');
    await scoped(() => foreign.deleteOne());
    await save(OWNER);
    await read(receipt).expect(200, { status: 'admitted', conversationId: 'manual-chat' });
    expect((await read(history)).body.runs[0]).toMatchObject({ conversationId: 'manual-chat' });
    for (const response of await all()) {
      expect(response.body.activity).toEqual([
        expect.objectContaining({
          outcome: 'queued',
          run: { status: 'started', conversationId: 'manual-chat' },
        }),
      ]);
      expect(response.text).not.toContain('private-stream');
    }
  });
});
