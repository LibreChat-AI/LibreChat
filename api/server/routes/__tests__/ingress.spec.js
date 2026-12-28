/**
 * Loads the real ingress route against the real packages. Only the app's own singletons are
 * stood in for, so a dependency the handler needs and the route does not pass fails here.
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { createHmac, randomUUID } = require('node:crypto');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { Constants } = require('librechat-data-provider');
const {
  GenerationJobManager,
  InMemoryJobStore,
  InMemoryEventTransport,
} = require('@librechat/api');
const {
  createModels,
  createConnections,
  createSubscriptions,
  createTriggerRuns,
  runAsSystem,
  tenantStorage,
} = require('@librechat/data-schemas');

jest.mock('~/server/services/Agents/triggers', () => ({ enqueueAgentTrigger: jest.fn() }));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));

const { getAppConfig } = require('~/server/services/Config/app');
const models = require('~/models');
const router = require('../ingress');

const app = express();
app.use('/api/agents/events/in', router);

describe('agent event ingress route', () => {
  beforeEach(() => {
    getAppConfig.mockReset();
  });

  it('answers 404 with no session while events are off, reading the base config only', async () => {
    getAppConfig.mockResolvedValue({ endpoints: { agents: {} } });
    const res = await request(app)
      .post('/api/agents/events/in/github')
      .set('content-type', 'application/json')
      .send('{"action":"submitted"}');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'not_found' });
    expect(getAppConfig).toHaveBeenCalledWith({ baseOnly: true });
  });

  it('refuses an unsigned delivery once events are on', async () => {
    getAppConfig.mockResolvedValue({
      endpoints: {
        agents: {
          events: {
            enabled: true,
            github: {
              appId: '${INGRESS_SPEC_APP_ID}',
              privateKey: '${INGRESS_SPEC_KEY}',
              webhookSecret: '${INGRESS_SPEC_SECRET}',
            },
          },
        },
      },
    });
    process.env.INGRESS_SPEC_APP_ID = '1';
    process.env.INGRESS_SPEC_KEY = 'not-a-real-key';
    process.env.INGRESS_SPEC_SECRET = 'spec-secret';
    try {
      const res = await request(app)
        .post('/api/agents/events/in/github')
        .set('content-type', 'application/json')
        .set('x-github-event', 'pull_request_review')
        .send('{"action":"submitted"}');
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ code: 'signature' });
    } finally {
      delete process.env.INGRESS_SPEC_APP_ID;
      delete process.env.INGRESS_SPEC_KEY;
      delete process.env.INGRESS_SPEC_SECRET;
    }
  });

  it("takes a webhook source's or a GitHub token connection's delivery at its own address", async () => {
    getAppConfig.mockResolvedValue({ endpoints: { agents: { events: { enabled: true } } } });
    // An address that cannot be a connection id is refused without a lookup, as a bad signature.
    const addressed = await request(app)
      .post('/api/agents/events/in/webhook/conn_not-an-id')
      .set('content-type', 'application/json')
      .send('{"type":"invoice.paid"}');
    expect(addressed.status).toBe(401);
    expect(addressed.body).toEqual({ code: 'signature' });
    // GitHub takes addressed deliveries for its token connections whether or not new ones are
    // offered, so existing ones keep working; an address that is no connection id names nothing.
    const unset = await request(app)
      .post('/api/agents/events/in/github/conn_not-an-id')
      .set('content-type', 'application/json')
      .send('{"action":"submitted"}');
    expect(unset.status).toBe(401);
    expect(unset.body).toEqual({ code: 'signature' });
    getAppConfig.mockResolvedValue({
      endpoints: {
        agents: { events: { enabled: true, connections: { kinds: ['github_token'] } } },
      },
    });
    const github = await request(app)
      .post('/api/agents/events/in/github/conn_not-an-id')
      .set('content-type', 'application/json')
      .send('{"action":"submitted"}');
    expect(github.status).toBe(401);
    expect(github.body).toEqual({ code: 'signature' });
  });

  it('takes only POST', async () => {
    getAppConfig.mockResolvedValue({ endpoints: { agents: {} } });
    const res = await request(app).get('/api/agents/events/in/github');
    expect(res.status).toBe(404);
  });
});

const secret = 'linear-ingress-fixture';
const eventType = 'linear.agent_session.prompted';
const text = 'Partial answer from the running turn';

function deliverStop(installation, session, activity = randomUUID(), cutoff = Date.now()) {
  const body = JSON.stringify({
    type: 'AgentSessionEvent',
    action: 'prompted',
    organizationId: installation,
    webhookTimestamp: Date.now(),
    appUserId: randomUUID(),
    agentSession: { id: session },
    agentActivity: {
      id: activity,
      signal: 'stop',
      user: { id: randomUUID() },
      createdAt: new Date(cutoff).toISOString(),
    },
  });
  return request(app)
    .post('/api/agents/events/in/linear')
    .set('content-type', 'application/json')
    .set('linear-signature', createHmac('sha256', secret).update(body).digest('hex'))
    .send(body);
}

async function seedTurn(tenantId, scenario, shared = {}) {
  const user = await mongoose.models.User.create({
    email: `${randomUUID()}@example.com`,
    role: 'USER',
  });
  const userId = String(user._id);
  const installation = shared.installation ?? randomUUID();
  const session = shared.session ?? randomUUID();
  const conversationId = randomUUID();
  const agentId = 'agent-linear-stop';
  const project = await models.createChatProject(userId, { name: 'Subscription project' });
  const projectId = String(project._id);
  const bound = await createConnections(mongoose).bind({
    provider: 'linear',
    installation,
    account: { id: installation, name: 'Test workspace' },
    createdBy: userId,
  });
  expect(bound.ok).toBe(true);
  const subscriptions = createSubscriptions(mongoose);
  const subscription = await subscriptions.create(userId, {
    agentId,
    connection: bound.value.id,
    events: [eventType],
    target: 'new',
    prompt: 'Review this issue.',
    actors: 'any',
    bots: false,
    enabled: true,
    chatProjectId: projectId,
  });
  const subject = { kind: 'subscription', id: subscription.id };
  const delivery = {
    key: randomUUID(),
    event: { id: randomUUID(), type: eventType, occurredAt: shared.occurredAt ?? Date.now() },
  };
  let destination = projectId;
  let previous;
  if (scenario === 'existing') {
    destination = String((await models.createChatProject(userId, { name: 'Moved project' }))._id);
    await models.saveConvo(
      { userId },
      { conversationId, chatProjectId: destination, codeEnvironmentMode: 'attached' },
      { appendMessageIds: [] },
    );
    previous = await models.saveMessage(
      { userId },
      {
        messageId: randomUUID(),
        conversationId,
        parentMessageId: Constants.NO_PARENT,
        sender: 'AI',
        text: 'Previous answer',
        user: userId,
      },
    );
    await models.saveConvo(
      { userId },
      { conversationId },
      { appendMessageIds: [String(previous._id)] },
    );
  }
  const userMessage = {
    messageId: randomUUID(),
    conversationId,
    parentMessageId: previous?.messageId ?? Constants.NO_PARENT,
    text: 'Review this issue.',
  };
  const responseMessageId = randomUUID();
  const job = await GenerationJobManager.createJob(conversationId, userId, conversationId, {
    initialMetadata: {
      trigger: { subject, delivery },
      endpoint: 'agents',
      agent_id: agentId,
      userMessage,
      responseMessageId,
      ...(scenario !== 'existing' && {
        eventProject: { id: projectId, conversationId, revision: subscription.revision },
        mcpRequestBody: {
          conversationId,
          messageId: responseMessageId,
          codeEnvironmentMode: 'without_attached',
        },
      }),
    },
  });
  await GenerationJobManager.emitChunk(
    conversationId,
    {
      created: true,
      streamId: conversationId,
      message: { ...userMessage, sender: 'User', isCreatedByUser: true },
    },
    { expectedCreatedAt: job.createdAt },
  );
  GenerationJobManager.setContentParts(conversationId, [{ type: 'text', text }], job.createdAt);
  const runs = createTriggerRuns(mongoose);
  const reserved = await runs.reserve(
    { subject, delivery },
    {
      user: user._id,
      tenantId,
      conversationId,
      jobCreatedAt: new Date(job.createdAt),
      firedAt: new Date(),
      configRevision: subscription.revision,
      reply: { item: `linear:session:${session}` },
    },
  );
  expect(reserved).not.toHaveProperty('conflict');
  if (scenario !== 'first save') {
    expect((await subscriptions.update(subscription.id, userId, { enabled: false })).ok).toBe(true);
  }
  return {
    installation,
    session,
    deliveryKey: delivery.key,
    userId,
    conversationId,
    destination,
    userMessage,
    responseMessageId,
    previous,
  };
}

describe('provider Stop persistence', () => {
  let mongo;
  const strict = process.env.TENANT_ISOLATION_STRICT;

  beforeAll(async () => {
    process.env.TENANT_ISOLATION_STRICT = 'true';
    mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
    createModels(mongoose);
    GenerationJobManager.configure({
      jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
      eventTransport: new InMemoryEventTransport(),
      cleanupOnComplete: false,
    });
    GenerationJobManager.initialize();
    process.env.INGRESS_SPEC_LINEAR_SECRET = secret;
  }, 60_000);

  afterAll(async () => {
    if (strict === undefined) delete process.env.TENANT_ISOLATION_STRICT;
    else process.env.TENANT_ISOLATION_STRICT = strict;
    delete process.env.INGRESS_SPEC_LINEAR_SECRET;
    await GenerationJobManager.destroy();
    await mongoose.disconnect();
    await mongo?.stop();
  });

  it('withdraws only the matching queued delivery on a signed tenantless Stop in strict mode', async () => {
    const {
      AgentEventConnection: Connection,
      AgentEventSubscription: Subscription,
      AgentTriggerDelivery: Delivery,
      ScheduleRun,
    } = mongoose.models;
    await Promise.all([
      ScheduleRun.createIndexes(),
      Subscription.createIndexes(),
      Delivery.createIndexes(),
    ]);
    await expect(Subscription.distinct('id').exec()).rejects.toThrow('without tenant context');
    await expect(Delivery.find().exec()).rejects.toThrow('without tenant context');

    const user = new mongoose.Types.ObjectId();
    const subscriptions = createSubscriptions(mongoose);
    const bind = () =>
      runAsSystem(async () => {
        const installation = randomUUID();
        return Connection.create({
          id: `conn_${randomUUID()}`,
          provider: 'linear',
          installation,
          account: { id: installation, name: 'Test workspace' },
          createdBy: String(user),
          status: 'active',
        });
      });
    const [connection, otherConnection] = await Promise.all([bind(), bind()]);
    const subscribe = (connection) =>
      subscriptions.create(String(user), {
        connection: connection.id,
        agentId: 'agent-linear-stop',
        events: [eventType],
        target: 'new',
        prompt: 'Review this issue.',
        actors: 'any',
        bots: false,
        enabled: false,
      });
    const [subscription, otherSubscription] = await runAsSystem(async () =>
      Promise.all([subscribe(connection), subscribe(otherConnection)]),
    );
    const tenant = { tenantId: randomUUID() };
    const foreignSubscription = await tenantStorage.run(tenant, async () => subscribe(connection));

    const session = randomUUID();
    const cutoff = Date.now();
    const queue = async (subject) => {
      const key = randomUUID();
      await Delivery.create({
        deliveryKey: key,
        fingerprint: key,
        orderingKey: key,
        laneSequence: 1,
        envelope: {
          event: {
            occurredAt: cutoff,
            source: { type: 'subscription', id: subject.id },
            payload: { item: { key: `linear:session:${session}` } },
          },
          run: { metadata: { revision: subject.revision } },
        },
        user,
        availableAt: new Date(cutoff),
        envelopeBytes: 64,
      });
      return key;
    };
    // Each decoy differs on one fence: connection, subscription tenant, or delivery tenant.
    const [matching, other, foreignSubject, foreignDelivery] = await Promise.all([
      runAsSystem(async () => queue(subscription)),
      runAsSystem(async () => queue(otherSubscription)),
      runAsSystem(async () => queue(foreignSubscription)),
      tenantStorage.run(tenant, async () => queue(subscription)),
    ]);
    getAppConfig.mockResolvedValue({
      endpoints: {
        agents: {
          events: { enabled: true, linear: { webhookSecret: '${INGRESS_SPEC_LINEAR_SECRET}' } },
        },
      },
    });

    const res = await deliverStop(connection.installation, session, randomUUID(), cutoff);
    expect({ status: res.status, body: res.body }).toEqual({
      status: 200,
      body: { code: 'stopped' },
    });
    const rows = await runAsSystem(async () =>
      ScheduleRun.find({ deliveryKey: { $in: [matching, other, foreignSubject, foreignDelivery] } })
        .select('subject deliveryKey tenantId status error bookkept -_id')
        .lean(),
    );
    expect(rows).toEqual([
      {
        subject: subscription.id,
        deliveryKey: matching,
        status: 'refused',
        error: 'stopped',
        bookkept: true,
      },
    ]);
  });

  it('holds a signed retry to the first cutoff and leaves other connections and tenants untouched', async () => {
    const session = randomUUID();
    const activity = randomUUID();
    const cutoff = Date.now();
    const tenant = { tenantId: randomUUID() };
    const seed = (scope, options) =>
      tenantStorage.run(scope, () =>
        seedTurn(scope.tenantId, 'first save', { session, ...options }),
      );
    const original = await seed(tenant, { occurredAt: cutoff });
    const later = await seed(tenant, {
      installation: original.installation,
      occurredAt: cutoff + 1,
    });
    const otherConnection = await seed(tenant, { occurredAt: cutoff - 1 });
    const otherTenant = await seed({ tenantId: randomUUID() }, { occurredAt: cutoff - 1 });
    getAppConfig.mockResolvedValue({
      endpoints: {
        agents: {
          events: { enabled: true, linear: { webhookSecret: '${INGRESS_SPEC_LINEAR_SECRET}' } },
        },
      },
    });
    // Fail after the receipt is committed. A new signature and a different activity time
    // must not let the retry expand the original Stop to a later run.
    const update = jest
      .spyOn(mongoose.models.ScheduleRun, 'updateMany')
      .mockImplementationOnce(() => {
        throw new Error('test write failure');
      });
    try {
      const failed = await deliverStop(original.installation, session, activity, cutoff);
      expect(failed.status).toBe(503);
      expect(failed.body).toEqual({ code: 'unavailable' });
    } finally {
      update.mockRestore();
    }
    const retry = await deliverStop(original.installation, session, activity, cutoff + 100);
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ code: 'stopped' });
    const stores = GenerationJobManager.getJobStore();
    expect((await stores.getJob(original.conversationId)).status).toBe('aborted');
    for (const { conversationId } of [later, otherConnection, otherTenant]) {
      expect((await stores.getJob(conversationId)).status).toBe('running');
    }
    const find = jest.spyOn(mongoose.models.ScheduleRun, 'updateMany');
    try {
      const duplicate = await deliverStop(original.installation, session, activity, cutoff + 200);
      expect(duplicate.status).toBe(200);
      expect(find).not.toHaveBeenCalled();
    } finally {
      find.mockRestore();
    }
  });

  it.each(['existing', 'first save', 'disabled'])(
    'handles a signed Stop for a subscription chat (%s)',
    async (scenario) => {
      const tenantId = randomUUID();
      const within = (fn) => tenantStorage.run({ tenantId }, fn);
      const env = await within(() => seedTurn(tenantId, scenario));
      const { userId, conversationId } = env;
      getAppConfig.mockResolvedValue({
        endpoints: {
          agents: {
            events: { enabled: true, linear: { webhookSecret: '${INGRESS_SPEC_LINEAR_SECRET}' } },
          },
        },
      });
      const { promise: done, resolve } = Promise.withResolvers();
      const subscription = await GenerationJobManager.subscribe(conversationId, () => {}, resolve);
      try {
        const res = await deliverStop(env.installation, env.session);
        expect({ status: res.status, body: res.body }).toEqual({
          status: 200,
          body: { code: 'stopped' },
        });
        const final = await done;
        const row = await within(() => models.getConvo(userId, conversationId));
        const messages = await within(() => models.getMessages({ user: userId, conversationId }));
        if (scenario === 'disabled') {
          expect(final).toMatchObject({
            final: true,
            reconcile: true,
            reconcileReason: 'abort_persistence_failed',
          });
          expect(row).toBeNull();
          expect(messages).toEqual([]);
          return;
        }
        expect(final).toMatchObject({
          final: true,
          aborted: true,
          conversation: { conversationId, lastResponseMessageId: env.responseMessageId },
          responseMessage: { messageId: env.responseMessageId, unfinished: true },
        });
        expect(row).toMatchObject({
          chatProjectId: env.destination,
          codeEnvironmentMode: scenario === 'existing' ? 'attached' : 'without_attached',
          lastResponseMessageId: env.responseMessageId,
        });
        expect(messages).toMatchObject([
          ...(env.previous ? [{ messageId: env.previous.messageId, text: 'Previous answer' }] : []),
          { messageId: env.userMessage.messageId, isCreatedByUser: true },
          {
            messageId: env.responseMessageId,
            parentMessageId: env.userMessage.messageId,
            text,
            unfinished: true,
          },
        ]);
        expect(row.messages.map(String)).toEqual(messages.map((message) => String(message._id)));
      } finally {
        subscription?.unsubscribe();
      }
    },
  );
});
