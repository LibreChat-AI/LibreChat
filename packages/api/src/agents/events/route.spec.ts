import mongoose from 'mongoose';
import { runInThisContext } from 'node:vm';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  runAsSystem,
  createModels,
  createMethods,
  tenantStorage,
  createConnections,
  createWatches,
  createSubscriptions,
  createEventLogs,
} from '@librechat/data-schemas';
import type { Connections, Subscriptions, Watches, EventLogs } from '@librechat/data-schemas';
import type { Connection, Subscription } from 'librechat-data-provider';
import type { AgentTriggerEnvelope } from '~/agents/triggers/envelope';
import type { Payload } from './fixtures.helper';
import type { Occurrence } from './catalog';
import type { AccessCheck } from './access';
import type { RouteDeps } from './route';
import {
  set,
  user,
  INSTALLATION_ID,
  REPOSITORY_ID,
  reviewSubmitted,
  suitePullRequest,
  pullRequestClosed,
  issueCommentCreated,
  checkSuiteCompleted,
} from './fixtures.helper';
import { getAgentTriggerIdempotencyKey } from '~/agents/triggers/envelope';
import { prepareAgentTriggerDelivery } from '~/agents/triggers/delivery';
import { AgentTriggerQueueFullError } from '~/agents/triggers/wait';
import { SUBSCRIPTION_SOURCE } from '~/agents/authority/context';
import { createRoute, match } from './route';
import { normalize } from './catalog';
import { itemKey } from './item';

const DB_SETUP_TIMEOUT_MS = 60_000;
const OWNER = new mongoose.Types.ObjectId().toString();
const OTHER = new mongoose.Types.ObjectId().toString();
const AGENT = 'agent_root';
const DIGEST = 'a'.repeat(64);
const REVIEW = 'github.pull_request_review.submitted';
const SUITE = 'github.check_suite.completed';
const COMMENT = 'github.issue_comment.created';
const CLOSED = 'github.pull_request.closed';

let server: MongoMemoryServer;
let subscriptions: Subscriptions;
let connections: Connections;
let watches: Watches;
let methods: ReturnType<typeof createMethods>;
let access: jest.Mock<ReturnType<AccessCheck>, Parameters<AccessCheck>>;
let enqueue: jest.MockedFunction<RouteDeps['enqueue']>;

/** The trigger store's own enqueue: its duplicate and conflict rules are the real ones. */
const store: RouteDeps['enqueue'] = async (envelope, options) => {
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

const route = (overrides: Partial<RouteDeps> = {}) =>
  createRoute({ match: subscriptions.match, enqueue, access, now: () => 1_000, ...overrides });

/** Every envelope the store holds, oldest first. */
async function queued(): Promise<Array<{ tenantId?: string; envelope: AgentTriggerEnvelope }>> {
  return mongoose.models.AgentTriggerDelivery.find({})
    .sort({ _id: 1 })
    .lean<Array<{ tenantId?: string; envelope: AgentTriggerEnvelope }>>();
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
  owner = OWNER,
): Promise<Subscription> {
  const write = () =>
    subscriptions.create(owner, {
      connection: connection.id,
      agentId: AGENT,
      events: [REVIEW, SUITE, COMMENT, CLOSED],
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

function read(event: string, body: Payload): Occurrence[] {
  const outcome = normalize('github', event, body);
  if (!outcome.ok) throw new Error(`fixture did not read: ${JSON.stringify(outcome.error)}`);
  return outcome.value;
}

const review = (body = reviewSubmitted()) => read('pull_request_review', body);
const suite = (body = checkSuiteCompleted()) => read('check_suite', body);
const comment = () => read('issue_comment', issueCommentCreated());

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
  await Promise.all([
    mongoose.models.AgentEventWatch?.deleteMany({}),
    mongoose.models.AgentEventSubscription.deleteMany({}),
    mongoose.models.AgentEventConnection.deleteMany({}),
    mongoose.models.AgentTriggerDelivery.deleteMany({}),
  ]);
  access = jest.fn<ReturnType<AccessCheck>, Parameters<AccessCheck>>(async () => 'write');
  enqueue = jest.fn(store);
});

describe('an event that finds the line full', () => {
  it('is skipped with why, asks for no redelivery, and leaves its group to the next event', async () => {
    const connection = await bind();
    await subscribe(connection, { group: { by: 'item' } });
    const log = { decide: jest.fn(async () => new Set<string>()), settle: jest.fn(async () => {}) };
    const send = (digest: string) =>
      route({ watches: { ...watches, subscription: async () => null }, log } as never)({
        verified: { digest },
        occurrences: review(),
        connection,
        watch: { ttlMs: 60_000 },
      });
    enqueue.mockRejectedValueOnce(new AgentTriggerQueueFullError());

    expect(await send(DIGEST)).toEqual({ enqueued: 0, duplicates: 0, skipped: { queue_full: 1 } });
    expect(log.settle).toHaveBeenCalledWith([
      expect.objectContaining({ outcome: 'skipped', reason: 'queue_full' }),
    ]);
    expect(await mongoose.models.AgentEventWatch.countDocuments({})).toBe(0);
    expect(await send('b'.repeat(64))).toMatchObject({ enqueued: 1 });
  });
});

describe('createRoute', () => {
  it("starts a run for the subscription's agent, as its owner, with the event attached", async () => {
    const connection = await bind();
    const subscription = await subscribe(connection);
    const routed = await route()({
      verified: { digest: DIGEST },
      occurrences: review(),
      connection,
    });
    expect(routed).toEqual({ enqueued: 1, duplicates: 0, skipped: {} });
    const [stored] = await queued();
    const envelope = stored.envelope;
    expect(envelope).toMatchObject({
      mode: 'fire',
      principal: { userId: OWNER },
      target: { agentId: AGENT },
      input: 'Read the event and act on it.',
      run: { metadata: { revision: subscription.revision } },
      event: {
        type: REVIEW,
        source: { type: SUBSCRIPTION_SOURCE, id: subscription.id },
        payload: {
          provider: 'github',
          type: REVIEW,
          item: {
            provider: 'github',
            kind: 'pr',
            repo: REPOSITORY_ID,
            number: 42,
            key: `github:pr:${REPOSITORY_ID}#42`,
          },
          actor: { login: 'example-reviewer', bot: false },
          repo: { id: REPOSITORY_ID, name: 'example-org/widgets' },
          title: 'Add a retry to the widget loader',
          state: 'changes_requested',
          text: 'The retry count should come from config.',
          branch: 'main',
          labels: ['needs-agent', 'backend'],
        },
      },
    });
    expect(envelope.principal.tenantId).toBeUndefined();
    expect(envelope.deliveryId).toBe(envelope.event.id);
    expect(envelope.event.id).toMatch(/^github_[0-9a-f]{64}$/);
  });

  it('names nothing of the delivery but the event the catalog read', async () => {
    const connection = await bind();
    await subscribe(connection);
    await route()({ verified: { digest: DIGEST }, occurrences: review(), connection });
    const [{ envelope }] = await queued();
    const payload = envelope.event.payload as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(
      [
        'provider',
        'type',
        'item',
        'actor',
        'repo',
        'occurredAt',
        'title',
        'state',
        'url',
        'text',
        'sha',
        'branch',
        'labels',
      ].sort(),
    );
    /** Ids and digests are random hex, so the number may occur inside one; only a standalone
     *  value would mean the installation leaked. */
    const serialized = JSON.stringify(envelope);
    expect(serialized).not.toMatch(new RegExp(`(?<![\\w-])${INSTALLATION_ID}(?![\\w-])`));
    expect(serialized).not.toContain('installation');
  });

  describe('a delivery seen again', () => {
    it('queues nothing new for the same body, however often it arrives', async () => {
      const connection = await bind();
      await subscribe(connection);
      const run = route();
      const delivery = { verified: { digest: DIGEST }, occurrences: review(), connection };
      expect(await run(delivery)).toMatchObject({ enqueued: 1, duplicates: 0 });
      expect(await run(delivery)).toMatchObject({ enqueued: 0, duplicates: 1 });
      // A capture posted again comes with a fresh receipt time and request id; still one run.
      expect(await route({ now: () => 9_000 })(delivery)).toMatchObject({ duplicates: 1 });
      expect(await queued()).toHaveLength(1);
    });

    it('queues another body as another run', async () => {
      const connection = await bind();
      await subscribe(connection);
      const run = route();
      await run({ verified: { digest: DIGEST }, occurrences: review(), connection });
      const other = { verified: { digest: 'b'.repeat(64) }, occurrences: review(), connection };
      expect(await run(other)).toMatchObject({ enqueued: 1 });
      expect(await queued()).toHaveLength(2);
    });

    it('counts a delivery queued before the subscription was edited as a duplicate', async () => {
      const connection = await bind();
      const subscription = await subscribe(connection);
      const delivery = { verified: { digest: DIGEST }, occurrences: review(), connection };
      await route()(delivery);
      const edited = await subscriptions.update(subscription.id, OWNER, { prompt: 'Changed.' });
      expect(edited.ok).toBe(true);
      expect(await route()(delivery)).toEqual({ enqueued: 0, duplicates: 1, skipped: {} });
      expect(await queued()).toHaveLength(1);
    });
  });

  describe('fan-out', () => {
    it('starts one run for each pull request a check suite reports on', async () => {
      const connection = await bind();
      await subscribe(connection);
      const body = set(checkSuiteCompleted(), 'check_suite.pull_requests', [
        suitePullRequest(42),
        suitePullRequest(43),
      ]);
      const routed = await route()({
        verified: { digest: DIGEST },
        occurrences: suite(body),
        connection,
      });
      expect(routed.enqueued).toBe(2);
      const keys = (await queued()).map(
        ({ envelope }) => (envelope.event.payload as { item: { key: string } }).item.key,
      );
      expect(keys.sort()).toEqual([
        `github:pr:${REPOSITORY_ID}#42`,
        `github:pr:${REPOSITORY_ID}#43`,
      ]);
      const ids = (await queued()).map(({ envelope }) => getAgentTriggerIdempotencyKey(envelope));
      expect(new Set(ids).size).toBe(2);
    });

    it('starts one run for each subscription that listens, each as its own owner', async () => {
      const connection = await bind();
      const mine = await subscribe(connection);
      const theirs = await subscribe(connection, { agentId: 'agent_other' }, OTHER);
      const routed = await route()({
        verified: { digest: DIGEST },
        occurrences: review(),
        connection,
      });
      expect(routed.enqueued).toBe(2);
      const runs = (await queued()).map(({ envelope }) => [
        envelope.event.source.id,
        envelope.principal.userId,
        envelope.target.agentId,
      ]);
      expect(runs).toEqual(
        expect.arrayContaining([
          [mine.id, OWNER, AGENT],
          [theirs.id, OTHER, 'agent_other'],
        ]),
      );
    });

    it('keeps runs about one pull request in one lane per subscription', async () => {
      const connection = await bind();
      await subscribe(connection);
      const run = route();
      await run({ verified: { digest: DIGEST }, occurrences: review(), connection });
      await run({ verified: { digest: 'c'.repeat(64) }, occurrences: comment(), connection });
      const lanes = enqueue.mock.calls.map(([, options]) => options.orderingKey);
      expect(lanes[0]).toMatch(/^event_[0-9a-f]{64}$/);
      expect(lanes[1]).toBe(lanes[0]);
      const other = set(reviewSubmitted(), 'pull_request.number', 7);
      await run({ verified: { digest: 'd'.repeat(64) }, occurrences: review(other), connection });
      expect(enqueue.mock.calls[2][1].orderingKey).not.toBe(lanes[0]);
    });
  });

  describe('tenants and connections', () => {
    it("queues each run in its subscription's tenant", async () => {
      const connection = await bind('tenant-a');
      await subscribe(connection);
      await route()({ verified: { digest: DIGEST }, occurrences: review(), connection });
      const [stored] = await queued();
      expect(stored.tenantId).toBe('tenant-a');
      expect(stored.envelope.principal.tenantId).toBe('tenant-a');
    });

    it('never matches a subscription on another connection', async () => {
      const connection = await bind();
      const elsewhere = await bind(undefined, '9999');
      await subscribe(elsewhere);
      const routed = await route()({
        verified: { digest: DIGEST },
        occurrences: review(),
        connection,
      });
      expect(routed).toEqual({ enqueued: 0, duplicates: 0, skipped: {} });
    });

    it('never matches a subscription of another tenant naming the same connection', async () => {
      const connection = await bind('tenant-a');
      await tenantStorage.run({ tenantId: 'tenant-b' }, () =>
        subscriptions.create(OWNER, {
          connection: connection.id,
          agentId: AGENT,
          events: [REVIEW],
          target: 'new',
          prompt: 'Read the event.',
          actors: 'any',
          bots: false,
          enabled: true,
        }),
      );
      const routed = await route()({
        verified: { digest: DIGEST },
        occurrences: review(),
        connection,
      });
      expect(routed.enqueued).toBe(0);
      expect(await queued()).toHaveLength(0);
    });

    it('refuses a subscription the lookup hands over for another connection or tenant', async () => {
      const connection = await bind('tenant-a');
      const own = await subscribe(connection);
      const strangers: Subscription[] = [
        { ...own, connection: 'conn_other' },
        { ...own, tenantId: 'tenant-b' },
        { ...own, tenantId: undefined },
      ];
      const routed = await route({ match: async () => strangers })({
        verified: { digest: DIGEST },
        occurrences: review(),
        connection,
      });
      expect(routed).toEqual({ enqueued: 0, duplicates: 0, skipped: { connection: 3 } });
    });

    it('refuses an event from another installation than the connection', async () => {
      const connection = await bind();
      await subscribe(connection);
      const body = set(reviewSubmitted(), 'installation', { id: INSTALLATION_ID + 1 });
      const routed = await route()({
        verified: { digest: DIGEST },
        occurrences: review(body),
        connection,
      });
      expect(routed).toEqual({ enqueued: 0, duplicates: 0, skipped: { installation: 1 } });
    });

    it('refuses everything on a connection whose installation id does not read', async () => {
      const connection = await bind(undefined, 'not-a-number');
      await subscribe(connection);
      const routed = await route()({
        verified: { digest: DIGEST },
        occurrences: review(),
        connection,
      });
      expect(routed.skipped).toEqual({ installation: 1 });
      expect(access).not.toHaveBeenCalled();
    });

    it('refuses an event that names no installation on a connection whose id does not read', async () => {
      const connection = await bind(undefined, 'not-a-number');
      await subscribe(connection, { actors: 'write' });
      const body = set(reviewSubmitted(), 'installation', undefined);
      const occurrences = review(body);
      expect(occurrences[0].installation).toBeUndefined();
      const routed = await route()({ verified: { digest: DIGEST }, occurrences, connection });
      expect(routed).toEqual({ enqueued: 0, duplicates: 0, skipped: { installation: 1 } });
      expect(access).not.toHaveBeenCalled();
    });
  });

  describe('who may start a run', () => {
    const bot = () => set(reviewSubmitted(), 'review.user', user('helper[bot]', 7000, 'Bot'));

    it('lets in an actor GitHub confirms may push, asking about that actor', async () => {
      const connection = await bind();
      await subscribe(connection, { actors: 'write' });
      const routed = await route()({
        verified: { digest: DIGEST },
        occurrences: review(),
        connection,
      });
      expect(routed.enqueued).toBe(1);
      expect(access).toHaveBeenCalledWith(
        INSTALLATION_ID,
        'example-org/widgets',
        'example-reviewer',
      );
    });

    it.each([
      ['none', 'actor'],
      ['unknown', 'unknown'],
    ] as const)('refuses an actor GitHub answers %s about', async (answer, reason) => {
      const connection = await bind();
      await subscribe(connection, { actors: 'write' });
      access.mockResolvedValue(answer);
      const routed = await route()({
        verified: { digest: DIGEST },
        occurrences: review(),
        connection,
      });
      expect(routed).toEqual({ enqueued: 0, duplicates: 0, skipped: { [reason]: 1 } });
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('refuses everyone a write rule asks about when no GitHub App is configured', async () => {
      const connection = await bind();
      await subscribe(connection, { actors: 'write' });
      const routed = await route({ access: null })({
        verified: { digest: DIGEST },
        occurrences: review(),
        connection,
      });
      expect(routed.skipped).toEqual({ unknown: 1 });
    });

    it('lets anyone in under the open rule without asking GitHub', async () => {
      const connection = await bind();
      await subscribe(connection, { actors: 'any' });
      expect(
        (await route()({ verified: { digest: DIGEST }, occurrences: review(), connection }))
          .enqueued,
      ).toBe(1);
      expect(access).not.toHaveBeenCalled();
    });

    it('refuses everyone under the linked rule, since no account links are recorded', async () => {
      const connection = await bind();
      await subscribe(connection, { actors: 'linked' });
      const routed = await route()({
        verified: { digest: DIGEST },
        occurrences: review(),
        connection,
      });
      expect(routed.skipped).toEqual({ linked: 1 });
      expect(access).not.toHaveBeenCalled();
    });

    it('refuses a bot unless the subscription lets bots in, and never asks about one', async () => {
      const connection = await bind();
      const closed = await subscribe(connection, { actors: 'write' });
      const open = await subscribe(connection, { actors: 'write', bots: true }, OTHER);
      const routed = await route()({
        verified: { digest: DIGEST },
        occurrences: review(bot()),
        connection,
      });
      expect(routed).toEqual({ enqueued: 1, duplicates: 0, skipped: { bot: 1 } });
      expect((await queued())[0].envelope.event.source.id).toBe(open.id);
      expect((await queued()).map(({ envelope }) => envelope.event.source.id)).not.toContain(
        closed.id,
      );
      expect(access).not.toHaveBeenCalled();
    });

    it('holds no actor rule against a finished check suite, whoever pushed', async () => {
      const connection = await bind();
      await subscribe(connection, { actors: 'linked' });
      await subscribe(connection, { actors: 'write' }, OTHER);
      const body = set(checkSuiteCompleted(), 'sender', user('helper[bot]', 7000, 'Bot'));
      const routed = await route()({
        verified: { digest: DIGEST },
        occurrences: suite(body),
        connection,
      });
      expect(routed.enqueued).toBe(2);
      expect(access).not.toHaveBeenCalled();
    });

    it('holds the actor rule against a closed pull request', async () => {
      const connection = await bind();
      await subscribe(connection, { actors: 'linked' });
      const routed = await route()({
        verified: { digest: DIGEST },
        occurrences: read('pull_request', pullRequestClosed()),
        connection,
      });
      expect(routed.skipped).toEqual({ linked: 1 });
    });
  });

  describe('filters', () => {
    it('starts nothing for a subscription whose filter the event fails, and runs the rest', async () => {
      const connection = await bind();
      const narrow = await subscribe(connection, { filters: { branches: ['main'] } });
      const wide = await subscribe(connection, {}, OTHER);
      const routed = await route()({
        verified: { digest: DIGEST },
        occurrences: comment(),
        connection,
      });
      expect(routed).toEqual({ enqueued: 1, duplicates: 0, skipped: { branch: 1 } });
      const sources = (await queued()).map(({ envelope }) => envelope.event.source.id);
      expect(sources).toEqual([wide.id]);
      expect(sources).not.toContain(narrow.id);
    });
  });

  describe('a failed enqueue', () => {
    it('leaves no rejection unhandled while another subscription still waits on GitHub', async () => {
      const connection = await bind();
      await subscribe(connection, { actors: 'any' });
      await subscribe(connection, { actors: 'write', agentId: 'agent_other' }, OTHER);
      // A spec's own `process` is Jest's copy; rejections are reported on the real one.
      const real = runInThisContext('process') as NodeJS.Process;
      const unhandled = jest.fn();
      real.on('unhandledRejection', unhandled);
      try {
        // The open subscription's enqueue fails at once; the other's answer arrives later.
        access.mockImplementation(
          () => new Promise((resolve) => setTimeout(() => resolve('write'), 50)),
        );
        const outage = new Error('queue down');
        enqueue.mockRejectedValueOnce(outage);
        await expect(
          route()({ verified: { digest: DIGEST }, occurrences: review(), connection }),
        ).rejects.toBe(outage);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unhandled).not.toHaveBeenCalled();
        expect(await queued()).toHaveLength(1);
      } finally {
        real.off('unhandledRejection', unhandled);
      }
    });

    it('queues the other runs, then throws the failure', async () => {
      const connection = await bind();
      await subscribe(connection);
      await subscribe(connection, { agentId: 'agent_other' }, OTHER);
      const outage = new Error('queue down');
      enqueue.mockRejectedValueOnce(outage);
      await expect(
        route()({ verified: { digest: DIGEST }, occurrences: review(), connection }),
      ).rejects.toBe(outage);
      expect(await queued()).toHaveLength(1);
      // The provider delivers again: the run already queued is a duplicate, the other is queued.
      expect(
        await route()({ verified: { digest: DIGEST }, occurrences: review(), connection }),
      ).toEqual({ enqueued: 1, duplicates: 1, skipped: {} });
    });
  });
});

describe('watches', () => {
  const ITEM = itemKey({ provider: 'github', kind: 'pr', repo: REPOSITORY_ID, number: 42 });
  const DAY = 24 * 60 * 60 * 1000;

  /** A conversation of the owner's following the fixtures' pull request under `subscription`. */
  async function follow(
    subscription: Subscription,
    conversationId = 'convo_watching',
    owner = OWNER,
    tenantId?: string,
    events?: string[],
  ) {
    const write = () =>
      watches.add(
        owner,
        {
          conversationId,
          agentId: subscription.agentId,
          subscription: subscription.id,
          connection: subscription.connection,
          item: ITEM,
          label: 'example-org/widgets#42',
          ...(events != null && { madeBy: 'agent', events }),
        },
        { max: 5, ttlMs: DAY },
      );
    const added = tenantId ? await tenantStorage.run({ tenantId }, write) : await write();
    if (!added.ok) throw new Error('watch was not added');
    return added.value;
  }

  const routeWatching = (overrides: Partial<RouteDeps> = {}) =>
    route({
      watches: {
        following: watches.following,
        subscription: (id) => runAsSystem(() => subscriptions.get(id)),
      },
      ...overrides,
    });

  it('brings a chat only the events it asked for, and leaves the rest to the subscription', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true });
    await follow(subscription, 'convo_watching', OWNER, undefined, ['github.pull_request.closed']);
    const delivery = { verified: { digest: DIGEST }, occurrences: review(), connection };
    expect(await routeWatching()(delivery)).toEqual({
      enqueued: 1,
      duplicates: 0,
      skipped: { event: 1 },
    });
    expect((await queued())[0].envelope.mode).toBe('fire');
    await follow(subscription, 'convo_watching', OWNER, undefined, [REVIEW]);
    const again = await routeWatching()({ ...delivery, verified: { digest: 'e'.repeat(64) } });
    expect(again).toEqual({ enqueued: 1, duplicates: 0, skipped: { watched: 1 } });
  });

  it('continues the watching conversation under its subscription instead of starting one', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true });
    const watch = await follow(subscription);
    const routed = await routeWatching()({
      verified: { digest: DIGEST },
      occurrences: review(),
      connection,
    });
    expect(routed).toEqual({ enqueued: 1, duplicates: 0, skipped: { watched: 1 } });
    const [stored] = await queued();
    const envelope = stored.envelope;
    if (envelope.mode !== 'continue')
      throw new Error(`expected a continuation, got ${envelope.mode}`);
    expect(envelope.target).toEqual({
      agentId: AGENT,
      conversationId: 'convo_watching',
      parentMessageId: '00000000-0000-0000-0000-000000000000',
    });
    expect(envelope.principal.userId).toBe(OWNER);
    expect(envelope.event.source).toEqual({ type: SUBSCRIPTION_SOURCE, id: subscription.id });
    expect(envelope.event.payload).toMatchObject({
      type: REVIEW,
      item: { key: ITEM },
      watch: watch.id,
      subscriptionRevision: subscription.revision,
    });
    expect(envelope.input).toBe(subscription.prompt);
  });

  it('still starts the runs of other subscriptions on the same event', async () => {
    const connection = await bind();
    const watching = await subscribe(connection, { watch: true });
    await subscribe(connection, { agentId: 'agent_other' });
    await follow(watching);
    const routed = await routeWatching()({
      verified: { digest: DIGEST },
      occurrences: review(),
      connection,
    });
    expect(routed).toEqual({ enqueued: 2, duplicates: 0, skipped: { watched: 1 } });
    expect((await queued()).map(({ envelope }) => envelope.mode).sort()).toEqual([
      'continue',
      'fire',
    ]);
  });

  it('continues once when the same body is delivered again', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true });
    await follow(subscription);
    const delivery = { verified: { digest: DIGEST }, occurrences: review(), connection };
    await routeWatching()(delivery);
    const again = await routeWatching()(delivery);
    expect(again).toEqual({ enqueued: 0, duplicates: 1, skipped: { watched: 1 } });
    expect(await queued()).toHaveLength(1);
  });

  it('keeps each watching conversation on its own lane', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true });
    await follow(subscription, 'convo_a');
    await follow(subscription, 'convo_b');
    await routeWatching()({ verified: { digest: DIGEST }, occurrences: review(), connection });
    const lanes = enqueue.mock.calls.map(([, options]) => options.orderingKey);
    expect(new Set(lanes).size).toBe(2);
  });

  it('continues nothing under a subscription turned off', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true });
    await follow(subscription);
    await subscriptions.update(subscription.id, OWNER, { enabled: false });
    const routed = await routeWatching()({
      verified: { digest: DIGEST },
      occurrences: review(),
      connection,
    });
    expect(routed.enqueued).toBe(0);
    expect(routed.skipped.watch).toBe(1);
    expect(await queued()).toEqual([]);
  });

  it('starts the usual run of a subscription that no longer allows watching', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true });
    await follow(subscription);
    await subscriptions.update(subscription.id, OWNER, { watch: false });
    const routed = await routeWatching()({
      verified: { digest: DIGEST },
      occurrences: review(),
      connection,
    });
    // The stored watch no longer wins, so it silences nothing: the subscription runs as before.
    expect(routed.skipped.watch).toBe(1);
    expect(routed.skipped.watched).toBeUndefined();
    expect(routed.enqueued).toBe(1);
    const modes = (await queued()).map(({ envelope }) => envelope.mode);
    expect(modes).toEqual(['fire']);
  });

  it("continues nothing for a watch whose subscription is another owner's or agent's", async () => {
    const connection = await bind();
    const theirs = await subscribe(connection, { watch: true }, OTHER);
    const other = await subscribe(connection, { watch: true, agentId: 'agent_other' });
    // Stored as if they named subscriptions they do not belong to.
    await follow({ ...theirs, agentId: AGENT }, 'convo_1');
    await follow({ ...other, agentId: AGENT }, 'convo_2');
    const routed = await routeWatching()({
      verified: { digest: DIGEST },
      occurrences: review(),
      connection,
    });
    expect(routed.skipped.watch).toBe(2);
    expect((await queued()).some(({ envelope }) => envelope.mode === 'continue')).toBe(false);
  });

  it("never continues a watch in another tenant than the connection's", async () => {
    const connection = await bind('tenant-a');
    const subscription = await subscribe(connection, { watch: true });
    const stranger = new mongoose.Types.ObjectId().toString();
    await follow({ ...subscription }, 'convo_b', stranger, 'tenant-b');
    await follow(subscription, 'convo_a', OWNER, 'tenant-a');
    await routeWatching()({ verified: { digest: DIGEST }, occurrences: review(), connection });
    const continued = (await queued()).filter(({ envelope }) => envelope.mode === 'continue');
    expect(
      continued.map(
        ({ envelope }) => envelope.mode === 'continue' && envelope.target.conversationId,
      ),
    ).toEqual(['convo_a']);
  });

  it("refuses another tenant's watch even where the lookup hands it over", async () => {
    const connection = await bind('tenant-a');
    const subscription = await subscribe(connection, { watch: true });
    const watch = await follow(subscription, 'convo_a', OWNER, 'tenant-a');
    const routed = await routeWatching({
      watches: {
        following: async () => [{ ...watch, tenantId: 'tenant-b' }],
        subscription: (id) => runAsSystem(() => subscriptions.get(id)),
      },
    })({ verified: { digest: DIGEST }, occurrences: review(), connection });
    expect(routed.skipped.watch).toBe(1);
    expect((await queued()).some(({ envelope }) => envelope.mode === 'continue')).toBe(false);
  });

  it("holds a watch to its subscription's bot rule", async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true, bots: false });
    await follow(subscription);
    const routed = await routeWatching()({
      verified: { digest: DIGEST },
      occurrences: review(set(reviewSubmitted(), 'review.user', user('helper[bot]', 7000, 'Bot'))),
      connection,
    });
    expect(routed.skipped.bot).toBeGreaterThanOrEqual(1);
    expect((await queued()).some(({ envelope }) => envelope.mode === 'continue')).toBe(false);
  });

  it('brings a chat events by bots where its person let them in for that item alone', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true, bots: false });
    const watch = await follow(subscription);
    await watches.add(OWNER, { ...watch, madeBy: 'agent', bots: true }, { max: 5, ttlMs: DAY });
    const routed = await routeWatching()({
      verified: { digest: DIGEST },
      occurrences: review(set(reviewSubmitted(), 'review.user', user('helper[bot]', 7000, 'Bot'))),
      connection,
    });
    expect(routed).toMatchObject({ enqueued: 1 });
    expect((await queued())[0].envelope.mode).toBe('continue');
  });

  it("holds a watch to its subscription's conditions, and starts no run in its place", async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, {
      watch: true,
      bots: true,
      when: {
        match: 'all',
        rules: [
          { field: 'repo', op: 'is', value: review()[0].repo?.name ?? '' },
          { field: 'actor', op: 'is_not', value: 'helper[bot]' },
        ],
      },
    });
    await follow(subscription);
    const log = { decide: jest.fn(async () => new Set<string>()), settle: jest.fn(async () => {}) };
    const by = (login: string, id: number) =>
      review(set(reviewSubmitted(), 'review.user', user(login, id, 'Bot')));

    const left = await routeWatching({ log })({
      verified: { digest: DIGEST },
      occurrences: by('helper[bot]', 7000),
      connection,
    });
    expect(left).toEqual({ enqueued: 0, duplicates: 0, skipped: { condition: 1, watched: 1 } });
    expect(await queued()).toHaveLength(0);
    expect(log.decide).toHaveBeenCalledWith([
      expect.objectContaining({ outcome: 'skipped', reason: 'condition', rule: 1 }),
    ]);

    const taken = await routeWatching()({
      verified: { digest: 'e'.repeat(64) },
      occurrences: by('reviewer[bot]', 7001),
      connection,
    });
    expect(taken).toEqual({ enqueued: 1, duplicates: 0, skipped: { watched: 1 } });
    expect((await queued())[0].envelope.mode).toBe('continue');
  });

  it('routes every event to subscriptions alone when no watches are wired', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true });
    await follow(subscription);
    const routed = await route()({
      verified: { digest: DIGEST },
      occurrences: review(),
      connection,
    });
    expect(routed).toEqual({ enqueued: 1, duplicates: 0, skipped: {} });
    expect((await queued())[0].envelope.mode).toBe('fire');
  });
});

describe('match', () => {
  const base: Subscription = {
    id: 'sub_1',
    user: OWNER,
    connection: 'conn_1',
    agentId: AGENT,
    events: [REVIEW, COMMENT, SUITE],
    target: 'new',
    prompt: 'Act.',
    actors: 'any',
    bots: false,
    enabled: true,
    watch: false,
    revision: 0,
  };
  const [event] = review();
  const [talk] = comment();
  const [check] = suite();
  const filtered = (filters: Subscription['filters']): Subscription => ({ ...base, filters });

  it('passes an event a subscription with no filters listens for', () => {
    expect(match(base, event)).toBeNull();
  });

  it('refuses a subscription that is off, or does not listen for the event', () => {
    expect(match({ ...base, enabled: false }, event)).toBe('off');
    expect(match({ ...base, events: [SUITE] }, event)).toBe('event');
  });

  it('refuses a subscription that targets anything but a new conversation', () => {
    const watching = { ...base, target: 'item' } as unknown as Subscription;
    expect(match(watching, event)).toBe('target');
  });

  it('matches a repository by name without case, or by its id', () => {
    expect(match(filtered({ repositories: ['Example-Org/Widgets'] }), event)).toBeNull();
    expect(match(filtered({ repositories: [String(REPOSITORY_ID)] }), event)).toBeNull();
    expect(match(filtered({ repositories: ['example-org/gadgets', '1'] }), event)).toBe(
      'repository',
    );
  });

  it('matches a branch exactly', () => {
    expect(match(filtered({ branches: ['release', 'main'] }), event)).toBeNull();
    expect(match(filtered({ branches: ['Main'] }), event)).toBe('branch');
    expect(match(filtered({ branches: ['main'] }), check)).toBeNull();
  });

  it('refuses a branch filter for an event that names no branch', () => {
    expect(talk.branch).toBeUndefined();
    expect(match(filtered({ branches: ['main'] }), talk)).toBe('branch');
  });

  it('matches a label without case, and refuses an event that lists none', () => {
    expect(match(filtered({ labels: ['NEEDS-AGENT'] }), event)).toBeNull();
    expect(match(filtered({ labels: ['needs-agent'] }), talk)).toBeNull();
    expect(match(filtered({ labels: ['frontend'] }), event)).toBe('label');
    expect(match(filtered({ labels: ['needs-agent'] }), check)).toBe('label');
  });

  it('needs every filter it sets to hold', () => {
    const all = filtered({
      repositories: ['example-org/widgets'],
      branches: ['main'],
      labels: ['backend'],
    });
    expect(match(all, event)).toBeNull();
    expect(match({ ...all, filters: { ...all.filters, branches: ['dev'] } }, event)).toBe('branch');
  });

  it('builds the item key every run of one pull request shares', () => {
    expect(itemKey(event.item)).toBe(itemKey(check.item));
  });

  it("holds an event that names no repository to a repository filter, and one with no sender's type to a types filter", () => {
    const { repo: _repo, ...bare } = event;
    expect(match(filtered({ repositories: ['example-org/widgets'] }), bare)).toBe('repository');
    expect(match(base, bare)).toBeNull();
    expect(match(filtered({ types: ['invoice.*'] }), event)).toBe('type');
    expect(
      match(filtered({ types: ['invoice.*'] }), { ...event, kind: 'invoice.paid' }),
    ).toBeNull();
    expect(match(filtered({ types: ['invoice.paid'] }), { ...event, kind: 'invoice.void' })).toBe(
      'type',
    );
  });
});

describe('conditions', () => {
  const base: Subscription = {
    id: 'sub_1',
    user: OWNER,
    connection: 'conn_1',
    agentId: AGENT,
    events: [REVIEW, COMMENT, SUITE],
    target: 'new',
    prompt: 'Act.',
    actors: 'any',
    bots: false,
    enabled: true,
    watch: false,
    revision: 0,
  };
  const [event] = review();
  const [check] = suite();
  const when = (
    rules: NonNullable<Subscription['when']>['rules'],
    joined: 'all' | 'any' = 'all',
  ): Subscription => ({ ...base, when: { match: joined, rules } });

  it('passes an event whose conditions hold, and skips one whose do not as `condition`', () => {
    expect(match(when([{ field: 'labels', op: 'contains', value: 'Backend' }]), event)).toBeNull();
    expect(match(when([{ field: 'labels', op: 'contains', value: 'frontend' }]), event)).toBe(
      'condition',
    );
    expect(match(when([{ field: 'review.state', op: 'is', value: 'approved' }]), event)).toBe(
      'condition',
    );
    expect(
      match(when([{ field: 'review.state', op: 'in', value: ['changes_requested'] }]), event),
    ).toBeNull();
  });

  it('reads each field from the event as the catalog normalized it', () => {
    expect(
      match(
        when([
          { field: 'repo', op: 'is', value: 'Example-Org/Widgets' },
          { field: 'number', op: 'is', value: 42 },
          { field: 'actor', op: 'is', value: 'example-reviewer' },
          { field: 'bot', op: 'is', value: false },
          { field: 'base', op: 'like', value: 'ma*' },
          { field: 'title', op: 'contains', value: 'retry' },
          { field: 'body', op: 'contains', value: 'config' },
        ]),
        event,
      ),
    ).toBeNull();
  });

  it('applies a rule only to the event types that carry its field', () => {
    const passing = when([{ field: 'check.conclusion', op: 'is', value: 'success' }]);
    expect(check.state).toBe('failure');
    expect(match(passing, event)).toBeNull();
    expect(match(passing, check)).toBe('condition');
    expect(
      match(when([{ field: 'check.conclusion', op: 'is', value: 'failure' }]), check),
    ).toBeNull();
  });

  it('needs one rule to hold with `any`', () => {
    const rules = [
      { field: 'labels', op: 'contains', value: 'frontend' },
      { field: 'actor', op: 'is', value: 'example-reviewer' },
    ] as const;
    expect(match(when([...rules], 'any'), event)).toBeNull();
    expect(match(when([...rules], 'all'), event)).toBe('condition');
  });

  it('holds an event to its filters before its conditions', () => {
    const both: Subscription = {
      ...when([{ field: 'labels', op: 'contains', value: 'frontend' }]),
      filters: { branches: ['dev'] },
    };
    expect(match(both, event)).toBe('branch');
  });
});

describe('a delivery held to conditions', () => {
  it('starts a run for the subscription whose conditions hold and counts the other as skipped', async () => {
    const connection = await bind();
    const kept = await subscribe(connection, {
      events: [REVIEW],
      when: { match: 'all', rules: [{ field: 'labels', op: 'contains', value: 'backend' }] },
    });
    const dropped = await subscribe(connection, {
      events: [REVIEW],
      when: { match: 'all', rules: [{ field: 'labels', op: 'contains', value: 'frontend' }] },
    });
    expect(dropped.when?.rules).toHaveLength(1);
    const routed = await route()({
      verified: { digest: DIGEST },
      occurrences: review(),
      connection,
    });
    expect(routed).toEqual({ enqueued: 1, duplicates: 0, skipped: { condition: 1 } });
    const [stored] = await queued();
    expect(stored.envelope.event.source).toEqual({ type: SUBSCRIPTION_SOURCE, id: kept.id });
  });
});

describe('an event that names nobody', () => {
  it('starts a run only for a subscription that lets anyone in, and asks no one about it', async () => {
    const connection = await bind();
    const open = await subscribe(connection, { actors: 'any', events: [REVIEW] });
    await subscribe(connection, { actors: 'write', events: [REVIEW] });
    const [named] = review();
    const { actor: _actor, ...nobody } = named;
    const routed = await route()({
      verified: { digest: DIGEST },
      occurrences: [nobody],
      connection,
    });
    expect(routed).toEqual({ enqueued: 1, duplicates: 0, skipped: { unknown: 1 } });
    expect(access).not.toHaveBeenCalled();
    const [{ envelope }] = await queued();
    expect(envelope.event.source.id).toBe(open.id);
    expect(envelope.event.payload).not.toHaveProperty('actor');
  });
});

describe('the event log', () => {
  const ITEM = itemKey({ provider: 'github', kind: 'pr', repo: REPOSITORY_ID, number: 42 });
  const DAY = 24 * 60 * 60 * 1000;
  let log: EventLogs;

  beforeEach(async () => {
    log = createEventLogs(mongoose);
    await mongoose.models.AgentEventLog.deleteMany({});
  });

  type Row = {
    subscription: string;
    outcome: string;
    mode?: string;
    reason?: string;
    delivery?: string;
    label?: string;
  };
  const entries = () =>
    runAsSystem(async () =>
      mongoose.models.AgentEventLog.find({}).sort({ outcome: 1 }).lean<Row[]>(),
    );

  async function follow(subscription: Subscription, conversationId = 'convo_watching') {
    const added = await watches.add(
      OWNER,
      {
        conversationId,
        agentId: subscription.agentId,
        subscription: subscription.id,
        connection: subscription.connection,
        item: ITEM,
        label: 'example-org/widgets#42',
      },
      { max: 5, ttlMs: DAY },
    );
    if (!added.ok) throw new Error('watch was not added');
    return added.value;
  }

  const logged = (overrides: Partial<RouteDeps> = {}) =>
    route({
      log,
      watches: {
        following: watches.following,
        subscription: (id) => runAsSystem(() => subscriptions.get(id)),
      },
      ...overrides,
    });

  it('records what each event did for each subscription in one write, with the run it queued', async () => {
    const connection = await bind();
    const started = await subscribe(connection);
    const filtered = await subscribe(connection, { filters: { repositories: ['other/repo'] } });
    const bulkWrite = jest.spyOn(mongoose.models.AgentEventLog, 'bulkWrite');
    const routed = await logged()({
      verified: { digest: DIGEST },
      occurrences: review(),
      connection,
    });
    expect(routed).toEqual({ enqueued: 1, duplicates: 0, skipped: { repository: 1 } });
    // One write decides the delivery, one settles what was queued.
    expect(bulkWrite).toHaveBeenCalledTimes(2);
    bulkWrite.mockRestore();
    const [{ deliveryKey }] = await mongoose.models.AgentTriggerDelivery.find({}).lean<
      Array<{ deliveryKey: string }>
    >();
    expect(await entries()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subscription: started.id,
          outcome: 'queued',
          mode: 'start',
          delivery: deliveryKey,
          label: 'example-org/widgets#42',
        }),
        expect.objectContaining({
          subscription: filtered.id,
          outcome: 'skipped',
          reason: 'repository',
        }),
      ]),
    );
  });

  it('does not start a chat for an event that continued one, delivered again after the chat stopped following', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true });
    const watch = await follow(subscription);
    const delivery = { verified: { digest: DIGEST }, occurrences: review(), connection };
    expect(await logged()(delivery)).toEqual({
      enqueued: 1,
      duplicates: 0,
      skipped: { watched: 1 },
    });

    await watches.remove(watch.id, OWNER);
    expect(await logged()(delivery)).toEqual({ enqueued: 0, duplicates: 1, skipped: {} });
    const stored = await queued();
    expect(stored).toHaveLength(1);
    expect(stored[0].envelope.mode).toBe('continue');
    expect(await entries()).toEqual([
      expect.objectContaining({ outcome: 'queued', mode: 'continue' }),
    ]);
  });

  it('without a log, starts the chat again: the gap the log closes', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true });
    const watch = await follow(subscription);
    const delivery = { verified: { digest: DIGEST }, occurrences: review(), connection };
    await logged({ log: undefined })(delivery);
    await watches.remove(watch.id, OWNER);
    expect(await logged({ log: undefined })(delivery)).toEqual({
      enqueued: 1,
      duplicates: 0,
      skipped: {},
    });
  });

  it('still gives the event to a second chat following the same item under one subscription', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true });
    await follow(subscription, 'convo_a');
    await follow(subscription, 'convo_b');
    const routed = await logged()({
      verified: { digest: DIGEST },
      occurrences: review(),
      connection,
    });
    expect(routed).toEqual({ enqueued: 2, duplicates: 0, skipped: { watched: 1 } });
    expect((await entries()).map((row) => row.outcome)).toEqual(['queued', 'queued']);
  });

  it('retries a chat whose continuation failed, though another chat that took the event stopped following', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true });
    const first = await follow(subscription, 'convo_a');
    await follow(subscription, 'convo_b');
    const delivery = { verified: { digest: DIGEST }, occurrences: review(), connection };
    // The second chat's continuation fails; the first one's is queued.
    let calls = 0;
    const flaky: RouteDeps['enqueue'] = async (envelope, options) => {
      const target = envelope.target as { conversationId?: string };
      if (target.conversationId === 'convo_b' && calls++ === 0) {
        throw new Error('queue down');
      }
      return store(envelope, options);
    };
    await expect(logged({ enqueue: flaky })(delivery)).rejects.toThrow('queue down');
    await watches.remove(first.id, OWNER);
    expect(await logged()(delivery)).toEqual({
      enqueued: 1,
      duplicates: 0,
      skipped: { watched: 1 },
    });
    const continued = (await queued()).map(
      ({ envelope }) => (envelope.target as { conversationId?: string }).conversationId,
    );
    expect(continued.sort()).toEqual(['convo_a', 'convo_b']);
  });

  it('does not continue a chat with an event the subscription already started its own chat for', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true });
    const delivery = { verified: { digest: DIGEST }, occurrences: review(), connection };
    expect(await logged()(delivery)).toEqual({ enqueued: 1, duplicates: 0, skipped: {} });
    await follow(subscription);
    expect(await logged()(delivery)).toEqual({
      enqueued: 0,
      duplicates: 1,
      skipped: { watched: 1 },
    });
    expect(await queued()).toHaveLength(1);
  });

  it('keeps the queued run on the entry when the same delivery is routed twice at once', async () => {
    const connection = await bind();
    await subscribe(connection);
    const delivery = { verified: { digest: DIGEST }, occurrences: review(), connection };
    const both = await Promise.all([logged()(delivery), logged()(delivery)]);
    expect(both.map((routed) => routed.enqueued + routed.duplicates)).toEqual([1, 1]);
    const [{ deliveryKey }] = await mongoose.models.AgentTriggerDelivery.find({}).lean<
      Array<{ deliveryKey: string }>
    >();
    expect(await entries()).toEqual([
      expect.objectContaining({ outcome: 'queued', delivery: deliveryKey }),
    ]);
  });

  it('marks an event that could not be queued as failed, so its next delivery claims it again', async () => {
    const connection = await bind();
    await subscribe(connection);
    const delivery = { verified: { digest: DIGEST }, occurrences: review(), connection };
    const down = jest.fn(async () => {
      throw new Error('queue down');
    });
    await expect(logged({ enqueue: down })(delivery)).rejects.toThrow('queue down');
    expect(await entries()).toEqual([
      expect.objectContaining({ outcome: 'failed', reason: 'unavailable' }),
    ]);
    expect(await logged()(delivery)).toEqual({ enqueued: 1, duplicates: 0, skipped: {} });
    expect(await entries()).toEqual([expect.objectContaining({ outcome: 'queued' })]);
  });

  it('queues the delivery even when the log cannot settle, leaving the entry pending', async () => {
    const connection = await bind();
    await subscribe(connection);
    const settle = jest.fn(async () => {
      throw new Error('log down');
    });
    const routed = await logged({ log: { decide: log.decide, settle } })({
      verified: { digest: DIGEST },
      occurrences: review(),
      connection,
    });
    expect(routed).toEqual({ enqueued: 1, duplicates: 0, skipped: {} });
    expect(await entries()).toEqual([expect.objectContaining({ outcome: 'pending' })]);
  });
});
