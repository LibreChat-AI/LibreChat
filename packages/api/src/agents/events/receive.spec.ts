import mongoose from 'mongoose';
import { PassThrough } from 'node:stream';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import {
  logger,
  runAsSystem,
  createModels,
  createMethods,
  tenantStorage,
  createWatches,
  createEventLogs,
  createConnections,
  createSubscriptions,
} from '@librechat/data-schemas';
import type { Connections, Subscriptions, Watches } from '@librechat/data-schemas';
import type { Connection, Subscription } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { AgentTriggerEnvelope } from '~/agents/triggers/envelope';
import type { EventsConfigSource, EventSettings } from './settings';
import type { ReceiveDeps, Received } from './receive';
import type { PullRequestFetch } from '~/pulls/shared';
import type { Payload } from './fixtures.helper';
import {
  set,
  REPOSITORY_ID,
  INSTALLATION_ID,
  reviewSubmitted,
  pullRequest,
  pullRequestClosed,
  checkSuiteCompleted,
  plainIssueCommentCreated,
  issueCommentCreated,
  issueOpened,
} from './fixtures.helper';
import { MAX_BODY_BYTES, WATCH_DEFAULTS, WINDOW_DEFAULTS } from './settings';
import { prepareAgentTriggerDelivery } from '~/agents/triggers/delivery';
import { createIngressHandler, createReceive } from './receive';
import { createProviders } from './providers';
import { itemKey } from './item';

// A token connection's token and secret are encrypted with a key the store reads when it loads.
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY = process.env.CREDS_KEY || 'c'.repeat(64);
  return jest.requireActual('@librechat/data-schemas');
});

const DB_SETUP_TIMEOUT_MS = 60_000;
const OWNER = new mongoose.Types.ObjectId().toString();
const AGENT = 'agent_root';
const SECRET = 'whsec-test-only-not-real';
const REVIEW = 'github.pull_request_review.submitted';
const SUITE = 'github.check_suite.completed';
const MARKER = 'SECRET-MARKER-9f2c';
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY = rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

let server: MongoMemoryServer;
let subscriptions: Subscriptions;
let connections: Connections;
let watches: Watches;
let methods: ReturnType<typeof createMethods>;
let fetchCalls: string[];

/** The trigger store's own enqueue: its duplicate rule is the real one. */
const store: ReceiveDeps['enqueue'] = async (envelope, options) => {
  const prepared = prepareAgentTriggerDelivery(envelope, options);
  const { delivery, replayed } = await runAsSystem(() =>
    methods.enqueueAgentTriggerDelivery(prepared),
  );
  return {
    id: delivery.id,
    deliveryKey: delivery.deliveryKey,
    status: delivery.status === 'batched' ? 'pending' : delivery.status,
    availableAt: delivery.availableAt,
    replayed,
  };
};

/** GitHub as the app sees it: a token, then a write answer for every account. */
/** What the fake provider reports for the install when asked: its state now. */
let install: 'active' | 'suspended' | 'missing' | 'outage' | 'forbidden' | 'rejected';
/** Lookups held open by a spec, answered in the order it chooses. */
let held: Array<(state: 'active' | 'suspended' | 'missing') => void>;
let gated: boolean;

/** The provider as the app sees it: a token, a write answer, and the install's current state. */
const github: PullRequestFetch = async (input, init) => {
  const path = new URL(input).pathname;
  fetchCalls.push(`${init?.method ?? 'GET'} ${path}`);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  if (path.endsWith('/access_tokens')) {
    return json(
      { token: 'ghs_test', expires_at: new Date(Date.now() + 3_600_000).toISOString() },
      201,
    );
  }
  if (/^\/app\/installations\/\d+$/.test(path)) {
    const state = gated
      ? await new Promise<'active' | 'suspended' | 'missing'>((resolve) => held.push(resolve))
      : install;
    if (state === 'outage') throw new TypeError('fetch failed');
    if (state === 'missing') return json({ message: 'Not Found' }, 404);
    if (state === 'forbidden') return json({ message: 'Forbidden' }, 403);
    if (state === 'rejected') return json({ message: 'Bad credentials' }, 401);
    return json({
      id: INSTALLATION_ID,
      account: { login: 'example-org', id: 9001, type: 'Organization' },
      suspended_at: state === 'suspended' ? '2026-11-25T10:00:00Z' : null,
    });
  }
  return json({ permission: 'write' });
};

const settings = (overrides: Partial<EventSettings> = {}): EventSettings => ({
  limits: { excerpt: 2000, fanout: 10 },
  maxBodyBytes: MAX_BODY_BYTES,
  webhook: null,
  github: {
    app: { id: '12345', key: KEY, host: 'github.com', timeoutMs: 10_000 },
    secret: SECRET,
    accessTtlMs: 300_000,
    host: 'github.com',
    timeoutMs: 10_000,
    tokens: false,
    hookPages: 10,
  },
  linear: null,
  window: WINDOW_DEFAULTS,
  watch: WATCH_DEFAULTS,
  ...overrides,
});

const deps = (overrides: Partial<ReceiveDeps> = {}): ReceiveDeps => ({
  connections,
  match: subscriptions.match,
  enqueue: store,
  providers: createProviders({ fetch: github, ...(overrides.now && { now: overrides.now }) }),
  ...overrides,
});

function signed(
  event: string,
  body: Payload | string,
  options: { secret?: string; delivery?: string } = {},
) {
  const raw = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const signature = createHmac('sha256', options.secret ?? SECRET)
    .update(raw)
    .digest('hex');
  return {
    body: raw,
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': options.delivery ?? 'a1b2c3d4-0000-1111-2222-333344445555',
      'x-hub-signature-256': `sha256=${signature}`,
    },
  };
}

/** `X-GitHub-Event: installation`, with the whole installation object GitHub sends with it. */
function installationEvent(action: string, id = INSTALLATION_ID): Payload {
  return {
    action,
    installation: {
      id,
      app_id: 12345,
      app_slug: 'example-agent-events',
      target_type: 'Organization',
      account: { login: 'example-org', id: 9001, type: 'Organization' },
      suspended_at: action === 'suspend' ? '2026-11-25T10:00:00Z' : null,
    },
    sender: { login: 'example-admin', id: 5009, type: 'User' },
  };
}

async function bind(tenantId?: string, installation = String(INSTALLATION_ID)) {
  const write = () =>
    connections.bind({
      provider: 'github',
      installation,
      account: { id: '99', name: 'example-org' },
      createdBy: OWNER,
    });
  const bound = tenantId ? await tenantStorage.run({ tenantId }, write) : await write();
  if (!bound.ok) throw new Error('connection was not bound');
  return bound.value;
}

async function subscribe(
  connection: Pick<Connection, 'id' | 'tenantId'>,
  overrides: Partial<Subscription> = {},
): Promise<Subscription> {
  const write = () =>
    subscriptions.create(OWNER, {
      connection: connection.id,
      agentId: AGENT,
      events: [REVIEW, SUITE],
      target: 'new',
      prompt: 'Read the event and act on it.',
      actors: 'any',
      bots: false,
      enabled: true,
      ...overrides,
    });
  return connection.tenantId
    ? tenantStorage.run({ tenantId: connection.tenantId }, write)
    : write();
}

async function queued(): Promise<Array<{ tenantId?: string; envelope: AgentTriggerEnvelope }>> {
  return mongoose.models.AgentTriggerDelivery.find({})
    .sort({ _id: 1 })
    .lean<Array<{ tenantId?: string; envelope: AgentTriggerEnvelope }>>();
}

async function stored(id: string): Promise<Connection | null> {
  return mongoose.models.AgentEventConnection.findOne({ id }).lean<Connection>();
}

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  createModels(mongoose);
  methods = createMethods(mongoose);
  await methods.ensureAgentTriggerDeliveryIndexes();
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  subscriptions = createSubscriptions(mongoose);
  connections = createConnections(mongoose);
  watches = createWatches(mongoose);
  fetchCalls = [];
  install = 'active';
  held = [];
  gated = false;
  await Promise.all([
    mongoose.models.AgentEventSubscription.deleteMany({}),
    mongoose.models.AgentEventConnection.deleteMany({}),
    mongoose.models.AgentTriggerDelivery.deleteMany({}),
    mongoose.models.AgentEventWatch.deleteMany({}),
    mongoose.models.AgentEventLog?.deleteMany({}),
  ]);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('receive', () => {
  it('answers as if there were no route while events are off', async () => {
    const receive = createReceive(deps());
    const result = await receive(null, 'github', signed('pull_request_review', reviewSubmitted()));
    expect(result).toEqual({ status: 404, body: { code: 'not_found' } });
    expect(await queued()).toHaveLength(0);
  });

  it('answers as if there were no route for a provider it does not know', async () => {
    const receive = createReceive(deps());
    for (const name of ['gitlab', 'constructor', '__proto__', 'toString']) {
      const result = await receive(
        settings(),
        name,
        signed('pull_request_review', reviewSubmitted()),
      );
      expect(result.status).toBe(404);
    }
  });

  it('refuses a body over the limit before reading it', async () => {
    const receive = createReceive(deps());
    const inbound = signed('pull_request_review', reviewSubmitted());
    const result = await receive(
      settings({ maxBodyBytes: inbound.body.byteLength - 1 }),
      'github',
      inbound,
    );
    expect(result).toEqual({ status: 413, body: { code: 'too_large' } });
  });

  it('says the app is not configured when its settings do not resolve', async () => {
    const receive = createReceive(deps());
    const result = await receive(
      settings({ github: null }),
      'github',
      signed('pull_request_review', reviewSubmitted()),
    );
    expect(result).toEqual({ status: 503, body: { code: 'unconfigured' } });
  });

  it.each([
    [
      'missing',
      (inbound: ReturnType<typeof signed>) => {
        const { ['x-hub-signature-256']: _, ...headers } = inbound.headers;
        return { ...inbound, headers };
      },
    ],
    [
      'signed with another secret',
      () => signed('pull_request_review', reviewSubmitted(), { secret: 'another-secret' }),
    ],
    [
      'over another body',
      (inbound: ReturnType<typeof signed>) => ({
        ...inbound,
        body: Buffer.from(JSON.stringify(set(reviewSubmitted(), 'review.body', 'changed'))),
      }),
    ],
  ])('refuses a delivery whose signature is %s, and enqueues nothing', async (_name, change) => {
    const connection = await bind();
    await subscribe(connection);
    const receive = createReceive(deps());
    const result = await receive(
      settings(),
      'github',
      change(signed('pull_request_review', reviewSubmitted())),
    );
    expect(result).toEqual({ status: 401, body: { code: 'signature' } });
    expect(await queued()).toHaveLength(0);
  });

  it('acknowledges an event nothing listens for without looking anything up', async () => {
    const resolve = jest.fn(connections.resolve);
    const receive = createReceive(deps({ connections: { ...connections, resolve } }));
    const result = await receive(settings(), 'github', signed('star', { action: 'created' }));
    expect(result).toEqual({ status: 202, body: { code: 'ignored', reason: 'event' } });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('refuses a body that does not read as the event it claims to be', async () => {
    const receive = createReceive(deps());
    const result = await receive(settings(), 'github', signed('pull_request_review', '{"action":'));
    expect(result).toEqual({ status: 400, body: { code: 'malformed', field: 'body' } });
  });

  it('acknowledges and drops a delivery for an install no tenant has bound', async () => {
    const receive = createReceive(deps());
    const result = await receive(
      settings(),
      'github',
      signed('pull_request_review', reviewSubmitted()),
    );
    expect(result).toEqual({ status: 202, body: { code: 'unbound' } });
    expect(await queued()).toHaveLength(0);
  });

  it('acknowledges and drops a delivery for a suspended connection', async () => {
    const connection = await bind();
    await subscribe(connection);
    await connections.mark(connection.id, 'suspended');
    const receive = createReceive(deps());
    const result = await receive(
      settings(),
      'github',
      signed('pull_request_review', reviewSubmitted()),
    );
    expect(result).toEqual({ status: 202, body: { code: 'suspended' } });
    expect(await queued()).toHaveLength(0);
  });

  it("queues a run for the subscription, under the connection's tenant", async () => {
    const connection = await bind('tenant-a');
    const subscription = await subscribe(connection);
    const receive = createReceive(deps());
    const result = await receive(
      settings(),
      'github',
      signed('pull_request_review', reviewSubmitted()),
    );
    expect(result).toEqual({
      status: 202,
      body: { code: 'routed', enqueued: 1, duplicates: 0, skipped: {} },
    });
    const [row] = await queued();
    expect(row.tenantId).toBe('tenant-a');
    expect(row.envelope.principal).toEqual({ userId: OWNER, tenantId: 'tenant-a' });
    expect(row.envelope.event.source).toEqual({ type: 'subscription', id: subscription.id });
  });

  it('routes a close delivery with a reopened snapshot only as an unmerged close', async () => {
    const connection = await bind();
    const events: Subscription['events'] = ['github.pull_request.closed'];
    const subscription = await subscribe(connection, { events });
    await subscribe(connection, {
      events,
      when: { match: 'all', rules: [{ field: 'outcome', op: 'is', value: 'merged' }] },
    });
    const updatedAt = '2026-11-20T12:00:03Z';
    const body = set(pullRequestClosed(), 'pull_request', {
      ...pullRequest(),
      merged: false,
      updated_at: updatedAt,
    });
    const result = await createReceive(deps())(settings(), 'github', signed('pull_request', body));
    expect(result).toEqual({
      status: 202,
      body: { code: 'routed', enqueued: 1, duplicates: 0, skipped: { condition: 1 } },
    });
    const rows = await queued();
    expect(rows).toHaveLength(1);
    expect(rows[0].envelope.event).toMatchObject({
      source: { id: subscription.id },
      payload: { state: 'closed', occurredAt: Date.parse(updatedAt) },
    });
  });

  it('continues a triage chat from a human issue comment without waking PR subscriptions or replying to itself', async () => {
    const connection = await bind();
    const triage = await subscribe(connection, {
      events: ['github.issues.opened', 'github.issues.commented'],
      group: { by: 'item' },
      bots: true,
    });
    const reviews = await subscribe(connection, { events: ['github.issue_comment.created'] });
    const receive = createReceive(
      deps({
        watches: {
          following: watches.following,
          subscription: subscriptions.get,
          claim: watches.claim,
          publish: watches.publish,
        },
      }),
    );
    const config = settings();
    const comment = plainIssueCommentCreated();
    const own = set(plainIssueCommentCreated(), 'comment.performed_via_github_app', { id: 12345 });
    for (const inbound of [signed('issues', issueOpened()), signed('issue_comment', comment)]) {
      const result = await receive(config, 'github', inbound);
      expect(result.body).toMatchObject({ code: 'routed', enqueued: 1 });
    }
    expect((await receive(config, 'github', signed('issue_comment', own))).body).toMatchObject({
      enqueued: 0,
      skipped: { own: 1 },
    });
    expect((await receive(config, 'github', signed('issue_comment', comment))).body).toMatchObject({
      enqueued: 0,
      duplicates: 1,
    });
    await receive(config, 'github', signed('issue_comment', issueCommentCreated()));

    const rows = await queued();
    expect(rows).toHaveLength(3);
    const [opened, followup, pull] = rows.map(({ envelope }) => envelope);
    if (opened.mode !== 'fire' || followup.mode !== 'continue') {
      throw new Error('Expected the issue comment to continue the opened issue’s chat');
    }
    expect(opened.run?.conversationId).toEqual(expect.any(String));
    expect(followup.target.conversationId).toBe(opened.run?.conversationId);
    expect(followup.event).toMatchObject({
      type: 'github.issues.commented',
      source: { id: triage.id },
      payload: { item: { key: `github:issue:${REPOSITORY_ID}#57` } },
    });
    expect(pull.event).toMatchObject({
      type: 'github.issue_comment.created',
      source: { id: reviews.id },
    });
  });

  describe('a pull request a conversation follows', () => {
    const ITEM = itemKey({ provider: 'github', kind: 'pr', repo: REPOSITORY_ID, number: 42 });
    const following = (overrides: Partial<ReceiveDeps> = {}) =>
      deps({
        watches: { following: watches.following, subscription: subscriptions.get },
        ...overrides,
      });

    async function follow(subscription: Subscription, tenantId: string) {
      const added = await tenantStorage.run({ tenantId }, () =>
        watches.add(
          OWNER,
          {
            conversationId: 'convo_watching',
            agentId: subscription.agentId,
            subscription: subscription.id,
            connection: subscription.connection,
            item: ITEM,
            label: 'example-org/widgets#42',
          },
          { max: 5, ttlMs: 24 * 60 * 60 * 1000 },
        ),
      );
      if (!added.ok) throw new Error('watch was not added');
      return added.value;
    }

    it('continues that conversation instead of starting a run for its subscription', async () => {
      const connection = await bind('tenant-a');
      const subscription = await subscribe(connection, { watch: true });
      const watch = await follow(subscription, 'tenant-a');
      const result = await createReceive(following())(
        settings(),
        'github',
        signed('pull_request_review', reviewSubmitted()),
      );
      expect(result).toEqual({
        status: 202,
        body: { code: 'routed', enqueued: 1, duplicates: 0, skipped: { watched: 1 } },
      });
      const rows = await queued();
      expect(rows).toHaveLength(1);
      const [{ tenantId, envelope }] = rows;
      if (envelope.mode !== 'continue')
        throw new Error(`expected a continuation, got ${envelope.mode}`);
      expect(tenantId).toBe('tenant-a');
      expect(envelope.target).toMatchObject({ agentId: AGENT, conversationId: 'convo_watching' });
      expect(envelope.principal).toEqual({ userId: OWNER, tenantId: 'tenant-a' });
      expect(envelope.event.source).toEqual({ type: 'subscription', id: subscription.id });
      expect(envelope.event.payload).toMatchObject({ item: { key: ITEM }, watch: watch.id });
    });

    it('gathers a burst into one turn of that conversation when a window is set', async () => {
      const connection = await bind('tenant-a');
      const subscription = await subscribe(connection, {
        watch: true,
        events: [REVIEW, 'github.issue_comment.created'],
      });
      await follow(subscription, 'tenant-a');
      const receive = createReceive(following());
      const gathering = settings({ window: { defaultMs: 60_000, maxMs: 300_000 } });
      for (const inbound of [
        signed('pull_request_review', reviewSubmitted()),
        signed('issue_comment', issueCommentCreated()),
      ]) {
        const result = await receive(gathering, 'github', inbound);
        expect(result.body).toMatchObject({ code: 'routed', enqueued: 1, duplicates: 0 });
      }
      const rows = await mongoose.models.AgentTriggerDelivery.find({}).sort({ _id: 1 }).lean<
        Array<{
          _id: unknown;
          status: string;
          batchRootId?: unknown;
          envelope: AgentTriggerEnvelope;
        }>
      >();
      expect(rows.map((row) => row.status)).toEqual(['pending', 'batched']);
      expect(String(rows[1].batchRootId)).toBe(String(rows[0]._id));
      expect(rows.map((row) => row.envelope.mode)).toEqual(['continue', 'continue']);
    });

    it('starts the usual run where the watch lookups are not wired', async () => {
      const connection = await bind('tenant-a');
      const subscription = await subscribe(connection, { watch: true });
      await follow(subscription, 'tenant-a');
      const result = await createReceive(deps())(
        settings(),
        'github',
        signed('pull_request_review', reviewSubmitted()),
      );
      expect(result.body).toMatchObject({ code: 'routed', enqueued: 1, skipped: {} });
      const [{ envelope }] = await queued();
      expect(envelope.mode).toBe('fire');
    });

    it('reads the subscription a watch follows under outside the scope the delivery arrives in', async () => {
      const connection = await bind('tenant-a');
      const subscription = await subscribe(connection, { watch: true });
      await follow(subscription, 'tenant-a');
      const scopes: Array<string | undefined> = [];
      const receive = createReceive(
        following({
          watches: {
            following: watches.following,
            subscription: async (id) => {
              scopes.push(tenantStorage.getStore()?.tenantId);
              return subscriptions.get(id);
            },
          },
        }),
      );
      // Another tenant's scope around the delivery must not narrow the read to nothing.
      const result = await tenantStorage.run({ tenantId: 'tenant-b' }, () =>
        receive(settings(), 'github', signed('pull_request_review', reviewSubmitted())),
      );
      expect(result.body).toMatchObject({ code: 'routed', enqueued: 1, skipped: { watched: 1 } });
      expect(scopes).toHaveLength(1);
      expect(scopes[0]).not.toBe('tenant-b');
    });
  });

  it("never queues into another tenant's subscription", async () => {
    const mine = await bind('tenant-a');
    const theirs = await bind('tenant-b', '9999');
    await subscribe(mine);
    await subscribe(theirs);
    const receive = createReceive(deps());
    await receive(settings(), 'github', signed('pull_request_review', reviewSubmitted()));
    const rows = await queued();
    expect(rows).toHaveLength(1);
    expect(rows.map((row) => row.tenantId)).toEqual(['tenant-a']);
  });

  it('queues a body once, however often and under whatever delivery id it is posted', async () => {
    const connection = await bind();
    await subscribe(connection);
    const receive = createReceive(deps());
    const first = await receive(
      settings(),
      'github',
      signed('pull_request_review', reviewSubmitted()),
    );
    const again = await receive(
      settings(),
      'github',
      signed('pull_request_review', reviewSubmitted(), {
        delivery: 'ffffffff-9999-8888-7777-666655554444',
      }),
    );
    expect(first.body.enqueued).toBe(1);
    expect(again.body).toMatchObject({ code: 'routed', enqueued: 0, duplicates: 1 });
    expect(await queued()).toHaveLength(1);
  });

  describe('a delivery GitHub sends again', () => {
    const send = (overrides: Partial<ReceiveDeps> = {}) =>
      createReceive(deps({ log: createEventLogs(mongoose), ...overrides }))(
        settings(),
        'github',
        signed('pull_request_review', reviewSubmitted()),
      );
    /** Queues the run, then loses the answer: GitHub is told 503 and sends the event again. */
    const lost: ReceiveDeps['enqueue'] = async (envelope, options) => {
      await store(envelope, options);
      throw new Error('connection closed');
    };
    const levels = ['warn', 'error'] as const;

    it.each<[string, () => Promise<unknown>]>([
      ['was taken the first time', () => send()],
      [
        'was answered with an error after its run was queued',
        async () => {
          expect(await send({ enqueue: lost })).toMatchObject({ status: 503 });
        },
      ],
      [
        'has a run that is over',
        async () => {
          await send();
          await mongoose.models.AgentTriggerDelivery.updateMany(
            {},
            { $set: { status: 'succeeded' } },
          );
        },
      ],
      [
        'came before its trigger was edited',
        async () => {
          await send();
          const [{ id }] = await mongoose.models.AgentEventSubscription.find({}).lean<
            Subscription[]
          >();
          const edited = await subscriptions.update(id, OWNER, { prompt: 'Summarise it.' });
          expect(edited.ok).toBe(true);
        },
      ],
    ])('starts no second run and logs no warning when it %s', async (_name, before) => {
      await subscribe(await bind());
      const spies = levels.map((level) => jest.spyOn(logger, level).mockReturnValue(logger));
      await before();
      const runs = await queued();
      expect(runs).toHaveLength(1);
      spies.forEach((spy) => spy.mockClear());

      expect(await send()).toEqual({
        status: 202,
        body: { code: 'routed', enqueued: 0, duplicates: 1, skipped: {} },
      });
      expect(await queued()).toEqual(runs);
      expect(spies.flatMap((spy) => spy.mock.calls)).toEqual([]);
    });

    it('starts one run and logs no warning when its copies arrive at once', async () => {
      await subscribe(await bind());
      const spies = levels.map((level) => jest.spyOn(logger, level).mockReturnValue(logger));
      const answers = await Promise.all([send(), send(), send()]);
      expect(answers.map(({ status }) => status)).toEqual([202, 202, 202]);
      expect(await queued()).toHaveLength(1);
      expect(spies.flatMap((spy) => spy.mock.calls)).toEqual([]);
    });
  });

  it('builds the app once per configuration, so its token is reused', async () => {
    const connection = await bind();
    await subscribe(connection, { actors: 'write' });
    const receive = createReceive(deps());
    await receive(settings(), 'github', signed('pull_request_review', reviewSubmitted()));
    await receive(
      settings(),
      'github',
      signed('pull_request_review', set(reviewSubmitted(), 'review.id', 3101)),
    );
    expect(fetchCalls.filter((call) => call.endsWith('/access_tokens'))).toHaveLength(1);
    expect(await queued()).toHaveLength(2);
  });

  it('answers 503 so the provider marks the delivery failed when the queue fails', async () => {
    const connection = await bind();
    await subscribe(connection);
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const receive = createReceive(
      deps({
        enqueue: async () => {
          throw new Error(`queue down ${MARKER}`);
        },
      }),
    );
    const result = await receive(
      settings(),
      'github',
      signed('pull_request_review', reviewSubmitted()),
    );
    expect(result).toEqual({ status: 503, body: { code: 'unavailable' } });
    expect(JSON.stringify(error.mock.calls)).not.toContain(MARKER);
  });

  it('answers 503 when the connection store fails', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const receive = createReceive(
      deps({
        connections: {
          ...connections,
          resolve: async () => {
            throw new Error('store down');
          },
        },
      }),
    );
    const result = await receive(
      settings(),
      'github',
      signed('pull_request_review', reviewSubmitted()),
    );
    expect(result.status).toBe(503);
  });

  it('never puts the signature, the secret or the body in a response or a log', async () => {
    const connection = await bind();
    await subscribe(connection);
    const spies = (['info', 'warn', 'error', 'debug'] as const).map((level) =>
      jest.spyOn(logger, level).mockImplementation(() => logger),
    );
    const receive = createReceive(deps());
    const body = set(reviewSubmitted(), 'review.body', MARKER);
    const inbound = signed('pull_request_review', body);
    const results: Received[] = [];
    results.push(await receive(settings(), 'github', inbound));
    results.push(
      await receive(settings(), 'github', signed('pull_request_review', body, { secret: 'x' })),
    );
    results.push(await receive(settings(), 'github', signed('pull_request_review', `${MARKER}{`)));
    const seen = JSON.stringify([results, spies.map((spy) => spy.mock.calls)]);
    expect(seen).not.toContain(MARKER);
    expect(seen).not.toContain(SECRET);
    expect(seen).not.toContain(inbound.headers['x-hub-signature-256'].slice(7));
  });

  describe("the provider's own installation events", () => {
    const post = (receive: ReturnType<typeof createReceive>, action: string) =>
      receive(settings(), 'github', signed('installation', installationEvent(action)));
    const status = async (id: string) => (await stored(id))?.status;

    it("applies the install's state the provider reports, in the connection's own tenant", async () => {
      const connection = await bind('tenant-a');
      const receive = createReceive(deps());
      install = 'suspended';
      expect((await post(receive, 'suspend')).body).toEqual({
        code: 'installation',
        state: 'suspended',
      });
      expect(await status(connection.id)).toBe('suspended');
      install = 'active';
      expect((await post(receive, 'unsuspend')).body).toEqual({
        code: 'installation',
        state: 'active',
      });
      expect(await status(connection.id)).toBe('active');
    });

    it('keeps the newer state when an older suspend arrives after the unsuspend', async () => {
      const connection = await bind();
      const receive = createReceive(deps());
      install = 'active';
      await post(receive, 'unsuspend');
      const late = await post(receive, 'suspend');
      expect(late.body).toEqual({ code: 'installation', state: 'active' });
      expect(await status(connection.id)).toBe('active');
    });

    it('keeps the newer state when an older unsuspend arrives after the suspend', async () => {
      const connection = await bind();
      const receive = createReceive(deps());
      install = 'suspended';
      await post(receive, 'suspend');
      await post(receive, 'unsuspend');
      expect(await status(connection.id)).toBe('suspended');
    });

    it('does not remove a connection the provider still lists, whatever the action', async () => {
      const connection = await bind();
      const receive = createReceive(deps());
      install = 'active';
      const result = await post(receive, 'deleted');
      expect(result.body).toEqual({ code: 'installation', state: 'active' });
      expect(await status(connection.id)).toBe('active');
    });

    it('removes the connection once the provider has no such install', async () => {
      const connection = await bind('tenant-a');
      const receive = createReceive(deps());
      install = 'missing';
      const result = await post(receive, 'deleted');
      expect(result.body).toEqual({ code: 'installation', state: 'removed' });
      expect(await stored(connection.id)).toBeNull();
    });

    it('answers 503 and changes nothing when the provider cannot be asked', async () => {
      jest.spyOn(logger, 'error').mockImplementation(() => logger);
      const connection = await bind();
      const receive = createReceive(deps());
      install = 'outage';
      const result = await post(receive, 'deleted');
      expect(result).toEqual({ status: 503, body: { code: 'unavailable' } });
      expect(await status(connection.id)).toBe('active');
    });

    it.each(['forbidden', 'rejected'] as const)(
      'answers 503 and keeps the connection when the provider refuses the lookup (%s)',
      async (refusal) => {
        jest.spyOn(logger, 'error').mockImplementation(() => logger);
        const connection = await bind();
        const receive = createReceive(deps());
        install = refusal;
        const result = await post(receive, 'deleted');
        expect(result).toEqual({ status: 503, body: { code: 'unavailable' } });
        expect(await status(connection.id)).toBe('active');
      },
    );

    /** Waits until `count` lookups are held open. */
    const until = async (count: number) => {
      while (held.length < count) await new Promise((resolve) => setImmediate(resolve));
    };

    it.each([
      ['the older answer lands first', [0, 1]],
      ['the newer answer lands first', [1, 0]],
    ] as const)('ends with the answer to the lookup sent last when %s', async (_name, order) => {
      const connection = await bind();
      let clock = 1_000;
      let written = 0;
      const record: Connections['record'] = async (...args) => {
        try {
          return await connections.record(...args);
        } finally {
          written++;
        }
      };
      const receive = createReceive(
        deps({ now: () => clock, connections: { ...connections, record } }),
      );
      gated = true;
      // B's lookup is sent first and finds the install suspended; A's is sent later, after
      // GitHub released it, and finds it active. A read the connection before B wrote.
      const b = post(receive, 'suspend');
      await until(1);
      clock = 2_000;
      const a = post(receive, 'unsuspend');
      await until(2);
      const answers = ['suspended', 'active'] as const;
      // Each answer is written before the next one lands, so the writes reach the store in the
      // order named rather than in whichever order a loaded runner finishes them.
      for (const [step, index] of order.entries()) {
        held[index](answers[index]);
        while (written <= step) await new Promise((resolve) => setImmediate(resolve));
      }
      // An older answer that lands last conflicts with the newer one recorded, so it asks
      // again and is told the install's state now.
      if (order[1] === 0) {
        await until(3);
        held[2]('active');
      }
      await Promise.all([a, b]);
      expect(held).toHaveLength(order[1] === 0 ? 3 : 2);
      expect(await status(connection.id)).toBe('active');
    });

    it('changes nothing when an older answer arrives after a newer one was recorded', async () => {
      const connection = await bind();
      let clock = 1_000;
      const receive = createReceive(deps({ now: () => clock }));
      gated = true;
      const older = post(receive, 'suspend');
      await until(1);
      clock = 2_000;
      const newer = post(receive, 'unsuspend');
      await until(2);
      held[1]('active');
      await newer;
      held[0]('suspended');
      await until(3);
      held[2]('active');
      const late = await older;
      expect(late.body).toEqual({ code: 'installation', state: 'active' });
      expect(await status(connection.id)).toBe('active');
    });

    it('keeps the connection when an older not-found answer arrives after a newer one', async () => {
      const connection = await bind();
      let clock = 1_000;
      const receive = createReceive(deps({ now: () => clock }));
      gated = true;
      const older = post(receive, 'deleted');
      await until(1);
      clock = 2_000;
      const newer = post(receive, 'created');
      await until(2);
      held[1]('active');
      await newer;
      held[0]('missing');
      await until(3);
      held[2]('active');
      await older;
      expect(await status(connection.id)).toBe('active');
    });

    /** Lookups sent so far for the install's state. */
    const lookups = () => fetchCalls.filter((call) => /\/app\/installations\/\d+$/.test(call));

    it('asks again when a lookup sent in the same millisecond recorded a different state', async () => {
      const connection = await bind();
      let clock = 1_000;
      const receive = createReceive(deps({ now: () => clock }));
      gated = true;
      const b = post(receive, 'suspend');
      await until(1);
      const a = post(receive, 'unsuspend');
      await until(2);
      held[0]('suspended');
      await b;
      clock = 1_001;
      held[1]('active');
      await until(3);
      held[2]('active');
      const result = await a;
      expect(result).toEqual({ status: 200, body: { code: 'installation', state: 'active' } });
      expect(await status(connection.id)).toBe('active');
      expect(lookups()).toHaveLength(3);
    });

    it('takes the same answer at the same time as done, without asking again', async () => {
      const connection = await bind();
      const receive = createReceive(deps({ now: () => 1_000 }));
      gated = true;
      const b = post(receive, 'suspend');
      await until(1);
      const a = post(receive, 'suspend');
      await until(2);
      held[0]('suspended');
      await b;
      held[1]('suspended');
      expect(await a).toEqual({
        status: 200,
        body: { code: 'installation', state: 'suspended' },
      });
      expect(await status(connection.id)).toBe('suspended');
      expect(lookups()).toHaveLength(2);
    });

    it('answers 503 when asking again still conflicts at the same time', async () => {
      jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      const connection = await bind();
      const receive = createReceive(deps({ now: () => 1_000 }));
      gated = true;
      const b = post(receive, 'suspend');
      await until(1);
      const a = post(receive, 'unsuspend');
      await until(2);
      held[0]('suspended');
      await b;
      held[1]('active');
      await until(3);
      held[2]('active');
      expect(await a).toEqual({ status: 503, body: { code: 'unavailable' } });
      expect(await status(connection.id)).toBe('suspended');
      expect(lookups()).toHaveLength(3);
    });

    it('asks the provider every time, never from a cache', async () => {
      const connection = await bind();
      const receive = createReceive(deps());
      install = 'suspended';
      await post(receive, 'suspend');
      install = 'active';
      await post(receive, 'suspend');
      expect(await status(connection.id)).toBe('active');
      expect(fetchCalls.filter((call) => /\/app\/installations\/\d+$/.test(call))).toHaveLength(2);
    });

    it('changes only the connection that holds the install', async () => {
      const mine = await bind('tenant-a');
      const theirs = await bind('tenant-b', '9999');
      const receive = createReceive(deps());
      install = 'missing';
      await post(receive, 'deleted');
      expect(await stored(mine.id)).toBeNull();
      expect(await status(theirs.id)).toBe('active');
    });

    it('acknowledges an event for an install no tenant has bound, without asking', async () => {
      const receive = createReceive(deps());
      const result = await post(receive, 'deleted');
      expect(result).toEqual({ status: 202, body: { code: 'unbound' } });
      expect(fetchCalls).toHaveLength(0);
    });

    it('does not act on an unsigned installation event', async () => {
      const connection = await bind();
      const receive = createReceive(deps());
      const result = await receive(
        settings(),
        'github',
        signed('installation', installationEvent('deleted'), { secret: 'another-secret' }),
      );
      expect(result.status).toBe(401);
      expect(await stored(connection.id)).not.toBeNull();
    });

    it.each([
      [
        'another deleted event that names the install',
        () =>
          ({
            action: 'deleted',
            comment: { id: 1 },
            installation: { id: INSTALLATION_ID },
          }) as Payload,
      ],
      [
        'a body naming a repository',
        () => ({ ...installationEvent('deleted'), repository: { id: 1 } }) as Payload,
      ],
      ['a catalog event', () => set(checkSuiteCompleted(), 'action', 'deleted')],
    ])('does not read %s, relabelled as an installation event', async (_name, body) => {
      const connection = await bind();
      const receive = createReceive(deps());
      const result = await receive(settings(), 'github', signed('installation', body()));
      expect(result.status).not.toBe(200);
      expect(await stored(connection.id)).not.toBeNull();
    });
  });
});

/** A request as Express hands it to the handler: a readable body and its headers. */
function request(
  body: Buffer,
  headers: Record<string, string>,
  provider = 'github',
): Request & { destroyed?: boolean } {
  const stream = new PassThrough();
  const req = Object.assign(stream, { headers, params: { provider } });
  setImmediate(() => stream.end(body));
  return req as unknown as Request;
}

function response() {
  const sent: { status?: number; body?: unknown; headers: Record<string, string> } = {
    headers: {},
  };
  const listeners: Array<() => void> = [];
  const res = {
    status(code: number) {
      sent.status = code;
      return res;
    },
    json(body: unknown) {
      sent.body = body;
      listeners.forEach((listener) => listener());
      return res;
    },
    set(name: string, value: string) {
      sent.headers[name] = value;
      return res;
    },
    once(_event: string, listener: () => void) {
      listeners.push(listener);
      return res;
    },
  };
  return { res: res as unknown as Response, sent };
}

describe('createIngressHandler', () => {
  const config = (events: Record<string, unknown>): EventsConfigSource => ({
    endpoints: { agents: { events } },
  });
  const env = {
    GH_APP_ID: '12345',
    GH_APP_KEY: KEY,
    GH_WEBHOOK_SECRET: SECRET,
  };
  const enabled = config({
    enabled: true,
    github: {
      appId: '${GH_APP_ID}',
      privateKey: '${GH_APP_KEY}',
      webhookSecret: '${GH_WEBHOOK_SECRET}',
    },
  });

  it('answers 404 while events are off, without reading the body', async () => {
    const handler = createIngressHandler({ ...deps(), getAppConfig: async () => config({}), env });
    const inbound = signed('pull_request_review', reviewSubmitted());
    const req = request(inbound.body, inbound.headers);
    const read = jest.spyOn(req, 'on');
    const { res, sent } = response();
    await handler(req, res);
    expect(sent).toMatchObject({ status: 404, body: { code: 'not_found' } });
    expect(read).not.toHaveBeenCalledWith('data', expect.anything());
  });

  it('reads the config from the base layer only', async () => {
    const getAppConfig = jest.fn(async () => config({}));
    const handler = createIngressHandler({ ...deps(), getAppConfig, env });
    const inbound = signed('pull_request_review', reviewSubmitted());
    await handler(request(inbound.body, inbound.headers), response().res);
    expect(getAppConfig).toHaveBeenCalledWith({ baseOnly: true });
  });

  it('queues a signed delivery end to end', async () => {
    const connection = await bind();
    await subscribe(connection);
    const handler = createIngressHandler({ ...deps(), getAppConfig: async () => enabled, env });
    const inbound = signed('pull_request_review', reviewSubmitted());
    const { res, sent } = response();
    await handler(request(inbound.body, inbound.headers), res);
    expect(sent).toMatchObject({ status: 202, body: { code: 'routed', enqueued: 1 } });
  });

  it('gathers nothing while no window is configured, and one turn once it is', async () => {
    const connection = await bind();
    await subscribe(connection, { events: [REVIEW, 'github.issue_comment.created'] });
    const post = async (source: EventsConfigSource, event: string, body: Payload) => {
      const handler = createIngressHandler({ ...deps(), getAppConfig: async () => source, env });
      const inbound = signed(event, body);
      const { res, sent } = response();
      await handler(request(inbound.body, inbound.headers), res);
      expect(sent).toMatchObject({ status: 202, body: { code: 'routed', enqueued: 1 } });
    };
    const statuses = async () =>
      (
        await mongoose.models.AgentTriggerDelivery.find({})
          .sort({ _id: 1 })
          .lean<Array<{ status: string; coalesceKey?: string }>>()
      ).map((row) => [row.status, row.coalesceKey != null]);

    await post(enabled, 'pull_request_review', reviewSubmitted());
    await post(enabled, 'issue_comment', issueCommentCreated());
    expect(await statuses()).toEqual([
      ['pending', false],
      ['pending', false],
    ]);

    await mongoose.models.AgentTriggerDelivery.deleteMany({});
    const gathering = config({
      ...enabled.endpoints!.agents!.events,
      window: { defaultMs: 60_000 },
    });
    await post(gathering, 'pull_request_review', reviewSubmitted());
    await post(gathering, 'issue_comment', issueCommentCreated());
    expect(await statuses()).toEqual([
      ['pending', true],
      ['batched', true],
    ]);
  });

  it('refuses a body that declares more than the limit, without reading it', async () => {
    const handler = createIngressHandler({
      ...deps(),
      getAppConfig: async () =>
        config({ ...enabled.endpoints!.agents!.events, maxBodyBytes: 65_536 }),
      env,
    });
    const inbound = signed('pull_request_review', reviewSubmitted());
    const req = request(inbound.body, { ...inbound.headers, 'content-length': '70000' });
    const read = jest.spyOn(req, 'on');
    const { res, sent } = response();
    await handler(req, res);
    expect(sent).toMatchObject({ status: 413, body: { code: 'too_large' } });
    expect(sent.headers.Connection).toBe('close');
    expect(read).not.toHaveBeenCalledWith('data', expect.anything());
  });

  it('stops reading a body that grows past the limit', async () => {
    const handler = createIngressHandler({
      ...deps(),
      getAppConfig: async () =>
        config({ ...enabled.endpoints!.agents!.events, maxBodyBytes: 65_536 }),
      env,
    });
    // A body that never ends: only stopping at the limit can answer it.
    const stream = new PassThrough();
    const req = Object.assign(stream, {
      headers: { 'content-type': 'application/json' },
      params: { provider: 'github' },
    }) as unknown as Request;
    const feed = setInterval(() => stream.write(Buffer.alloc(16_384, 'a')), 1);
    try {
      const { res, sent } = response();
      await handler(req, res);
      expect(sent).toMatchObject({ status: 413, body: { code: 'too_large' } });
    } finally {
      clearInterval(feed);
    }
  }, 5_000);

  it('answers 503 when the config cannot be read', async () => {
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const handler = createIngressHandler({
      ...deps(),
      getAppConfig: async () => {
        throw new Error('config store down');
      },
      env,
    });
    const inbound = signed('pull_request_review', reviewSubmitted());
    const { res, sent } = response();
    await handler(request(inbound.body, inbound.headers), res);
    expect(sent).toMatchObject({ status: 503, body: { code: 'unavailable' } });
  });
});

describe('a GitHub token connection', () => {
  const HOOK_SECRET = 'token-connection-hook-secret';
  /** A token connection whose deliveries arrive at its own address, signed with its own secret. */
  async function added(tenantId: string) {
    return tenantStorage.run({ tenantId }, () =>
      connections.token({
        account: { id: '42', name: 'octocat' },
        token: 'github_pat_example',
        secret: HOOK_SECRET,
        createdBy: OWNER,
      }),
    );
  }
  const tokenDeps = () =>
    deps({
      providers: createProviders({
        fetch: github,
        secrets: connections.secrets,
        tokens: {
          held: async (id) => {
            const held = await connections.held(id);
            return held?.token == null ? null : { ...held, token: held.token };
          },
          settle: connections.settle,
          pending: connections.pending,
          wanted: subscriptions.listening,
          watched: watches.labels,
          ingress: (id) => `https://chat.example.com/api/agents/events/in/github/${id}`,
          finish: async () => undefined,
          tombstone: connections.tombstone,
        },
      }),
    });
  /** A deployment that allows token connections and has no app of its own. */
  const tokenOnly = () =>
    settings({
      github: {
        accessTtlMs: 300_000,
        host: 'github.com',
        timeoutMs: 10_000,
        tokens: true,
        hookPages: 10,
      },
    });

  it('takes a delivery at its own address, checked with its own secret, for its subscriptions', async () => {
    const connection = await added('tenant-t');
    await subscribe(connection, { filters: { repositories: ['example-org/*'] } });
    const body = reviewSubmitted();
    delete (body as { installation?: unknown }).installation;
    const delivery = signed('pull_request_review', body, { secret: HOOK_SECRET });
    const result = await createReceive(tokenDeps())(tokenOnly(), 'github', {
      ...delivery,
      address: connection.id,
    });
    expect(result).toEqual({
      status: 202,
      body: { code: 'routed', enqueued: 1, duplicates: 0, skipped: {} },
    });
    const rows = await queued();
    expect(rows[rows.length - 1]?.tenantId).toBe('tenant-t');
  });

  it('takes no delivery once its connection is withdrawn for removal', async () => {
    const connection = await added('tenant-t');
    await subscribe(connection, { filters: { repositories: ['example-org/*'] } });
    await tenantStorage.run({ tenantId: 'tenant-t' }, () => connections.withdraw(connection.id));
    const delivery = signed('pull_request_review', reviewSubmitted(), { secret: HOOK_SECRET });
    await expect(
      createReceive(tokenDeps())(tokenOnly(), 'github', { ...delivery, address: connection.id }),
    ).resolves.toEqual({ status: 401, body: { code: 'signature' } });
  });

  it('refuses a delivery signed with another secret, or addressed to what is no token connection', async () => {
    const connection = await added('tenant-t');
    const forged = signed('pull_request_review', reviewSubmitted(), { secret: SECRET });
    const receive = createReceive(tokenDeps());
    await expect(
      receive(tokenOnly(), 'github', { ...forged, address: connection.id }),
    ).resolves.toEqual({ status: 401, body: { code: 'signature' } });
    // An install of the app is no addressed connection, whatever its secret.
    const install = await bind('tenant-t', '777001');
    await expect(
      receive(settings(), 'github', {
        ...signed('pull_request_review', reviewSubmitted()),
        address: install.id,
      }),
    ).resolves.toEqual({ status: 401, body: { code: 'signature' } });
    // A webhook source's address names its own secret, but it is no GitHub token connection.
    const source = await tenantStorage.run({ tenantId: 'tenant-t' }, () =>
      connections.source({
        name: 'Alerts',
        secret: `whsec_${Buffer.alloc(32, 7).toString('base64')}`,
        createdBy: OWNER,
      }),
    );
    await expect(
      receive(tokenOnly(), 'github', {
        ...signed('pull_request_review', reviewSubmitted(), {
          secret: `whsec_${Buffer.alloc(32, 7).toString('base64')}`,
        }),
        address: source.id,
      }),
    ).resolves.toEqual({ status: 401, body: { code: 'signature' } });
    // Without an app, an unaddressed delivery has no secret to be checked against.
    await expect(
      receive(tokenOnly(), 'github', signed('pull_request_review', reviewSubmitted())),
    ).resolves.toEqual({ status: 401, body: { code: 'signature' } });
  });
});
