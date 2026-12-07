import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  runAsSystem,
  createModels,
  createMethods,
  tenantStorage,
  createWatches,
  createConnections,
  createSubscriptions,
} from '@librechat/data-schemas';
import type { Connections, Subscriptions, Watches } from '@librechat/data-schemas';
import type { Connection, Subscription } from 'librechat-data-provider';
import type {
  AgentTriggerDeliveryPersistence,
  AgentTriggerService,
} from '~/agents/triggers/service';
import type { AgentTriggerEnqueueOptions } from '~/agents/triggers/delivery';
import type { AgentTriggerEnvelope } from '~/agents/triggers/envelope';
import type { AgentTriggerFetch } from '~/agents/triggers/host';
import type { Delivery, RouteDeps } from './route';
import type { WindowSettings } from './settings';
import type { Payload } from './fixtures.helper';
import type { Occurrence } from './catalog';
import {
  set,
  REPOSITORY_ID,
  INSTALLATION_ID,
  reviewSubmitted,
  issueCommentCreated,
  reviewCommentCreated,
} from './fixtures.helper';
import { createAgentTriggerBatchEnvelope } from '~/agents/triggers/batch';
import { prepareAgentTriggerDelivery } from '~/agents/triggers/delivery';
import { createAgentTriggerService } from '~/agents/triggers/service';
import { __resetShutdownStateForTests } from '~/app/shutdown';
import { describeEvent, toDetail } from './turn';
import { createRoute } from './route';
import { normalize } from './catalog';
import { itemKey } from './item';

const DB_SETUP_TIMEOUT_MS = 60_000;
const OWNER = new mongoose.Types.ObjectId().toString();
const AGENT = 'agent_root';
const REVIEW = 'github.pull_request_review.submitted';
const REVIEW_COMMENT = 'github.pull_request_review_comment.created';
const COMMENT = 'github.issue_comment.created';
const MINUTE = 60_000;
/** A window long enough that no test outlives it; a worker's clock is moved past it instead. */
const LONG: WindowSettings = { defaultMs: MINUTE, maxMs: 5 * MINUTE };

interface Row {
  _id: mongoose.Types.ObjectId;
  deliveryKey: string;
  status: string;
  tenantId?: string;
  orderingKey: string;
  availableAt: Date;
  coalesceKey?: string;
  coalesceUntil?: Date;
  batchSize?: number;
  batchMemberIds?: mongoose.Types.ObjectId[];
  batchRootId?: mongoose.Types.ObjectId;
  envelope: AgentTriggerEnvelope;
}

let server: MongoMemoryServer;
let subscriptions: Subscriptions;
let connections: Connections;
let watches: Watches;
let methods: ReturnType<typeof createMethods>;
let enqueue: jest.MockedFunction<RouteDeps['enqueue']>;
let digests = 0;

/** The trigger store's own enqueue: its batching, duplicate and conflict rules are the real ones. */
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
  createRoute({
    match: subscriptions.match,
    enqueue,
    access: async () => 'write',
    watches: {
      following: watches.following,
      subscription: (id) => runAsSystem(() => subscriptions.get(id)),
    },
    ...overrides,
  });

/** A body digest no other delivery of the run has: each stands for one signed webhook body. */
const digest = () => (++digests).toString(16).padStart(64, '0');

async function rows(): Promise<Row[]> {
  return mongoose.models.AgentTriggerDelivery.find({}).sort({ _id: 1 }).lean<Row[]>();
}

const roots = async () => (await rows()).filter((row) => row.batchRootId == null);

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
      events: [REVIEW, REVIEW_COMMENT, COMMENT],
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

/** A review on pull request `number`, submitted `second` seconds into the minute. */
function review(second = 0, number = 42): Occurrence[] {
  const body = reviewSubmitted();
  set(body, 'pull_request.number', number);
  set(body, 'review.submitted_at', `2025-11-18T10:00:${String(second).padStart(2, '0')}Z`);
  set(body, 'review.body', `review at ${second}`);
  return read('pull_request_review', body);
}

/** A comment in the conversation of pull request 42, posted `second` seconds into the minute. */
function comment(second = 0): Occurrence[] {
  const body = issueCommentCreated();
  set(body, 'comment.created_at', `2025-11-18T10:00:${String(second).padStart(2, '0')}Z`);
  set(body, 'comment.body', `comment at ${second}`);
  return read('issue_comment', body);
}

/** A comment on a line of pull request 42, posted `second` seconds into the minute. */
function note(second = 0): Occurrence[] {
  const body = reviewCommentCreated();
  set(body, 'comment.created_at', `2025-11-18T10:00:${String(second).padStart(2, '0')}Z`);
  set(body, 'comment.body', `note at ${second}`);
  return read('pull_request_review_comment', body);
}

/** Routes one signed body's events, as one delivery from the provider. */
function deliver(
  connection: Delivery['connection'],
  occurrences: Occurrence[],
  window: WindowSettings | undefined = LONG,
  body = digest(),
) {
  return route()({
    verified: { digest: body },
    occurrences,
    connection,
    ...(window && { window }),
  });
}

/**
 * What a worker does with the next delivery due at `at`: claims it, reads the deliveries
 * gathered under it and builds the envelope it dispatches, exactly as the engine does.
 */
async function claim(at: Date) {
  const delivery = await runAsSystem(() =>
    methods.claimNextAgentTriggerDelivery({
      workerId: 'worker-1',
      claimToken: randomUUID(),
      now: at,
      leaseUntil: new Date(at.getTime() + MINUTE),
    }),
  );
  if (delivery == null) return null;
  const members = await runAsSystem(() => methods.getAgentTriggerDeliveryBatch(delivery));
  const envelope =
    members.length === 0
      ? (delivery.envelope as AgentTriggerEnvelope)
      : createAgentTriggerBatchEnvelope(delivery, members);
  return { delivery, members, envelope };
}

/** Settles a claimed delivery as started, the way the engine does once the run is accepted. */
async function finish(claimed: NonNullable<Awaited<ReturnType<typeof claim>>>, at: Date) {
  const fence = {
    id: claimed.delivery.id,
    workerId: 'worker-1',
    claimToken: claimed.delivery.claimToken,
  };
  const attempt = await runAsSystem(() =>
    methods.beginAgentTriggerDeliveryAttempt({ ...fence, now: at }),
  );
  if (attempt == null) throw new Error('the claim was lost before its attempt began');
  const done = await runAsSystem(() =>
    methods.completeAgentTriggerDelivery({
      ...fence,
      attempt,
      result: { mode: claimed.envelope.mode, status: 'started' },
      settledAt: at,
    }),
  );
  if (!done) throw new Error('the delivery was not settled');
}

const later = (ms = 2 * MINUTE) => new Date(Date.now() + ms);

/** The text of every event a dispatched envelope carries, the turn's own first. */
function texts(envelope: AgentTriggerEnvelope): string[] {
  const payload = envelope.event.payload as { text?: string; more?: Array<{ text?: string }> };
  return [payload.text, ...(payload.more ?? []).map((event) => event.text)].map(String);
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
  await Promise.all([
    mongoose.models.AgentEventWatch?.deleteMany({}),
    mongoose.models.AgentEventSubscription.deleteMany({}),
    mongoose.models.AgentEventConnection.deleteMany({}),
    mongoose.models.AgentTriggerDelivery.deleteMany({}),
    mongoose.models.AgentTriggerLaneSequence?.deleteMany({}),
  ]);
  enqueue = jest.fn(store);
});

describe('a window of 0', () => {
  /** What the queue stores of an enqueue, without the request id and the moment it was made. */
  function stored(call: [AgentTriggerEnvelope, AgentTriggerEnqueueOptions]) {
    const [envelope, options] = call;
    const { availableAt: _availableAt, ...prepared } = prepareAgentTriggerDelivery(
      { ...envelope, requestId: 'request' },
      options,
    );
    return JSON.stringify(prepared);
  }

  it('queues each event exactly as it was queued before windows existed', async () => {
    const connection = await bind();
    const plain = await subscribe(connection);
    const capture = jest.fn<ReturnType<RouteDeps['enqueue']>, Parameters<RouteDeps['enqueue']>>(
      async () => ({
        id: 'row',
        deliveryKey: 'key',
        status: 'pending',
        availableAt: new Date(),
        replayed: false,
      }),
    );
    const send = (window?: WindowSettings) =>
      route({ enqueue: capture, now: () => 1_000 })({
        verified: { digest: 'a'.repeat(64) },
        occurrences: review(),
        connection,
        ...(window && { window }),
      });

    await send();
    await send({ defaultMs: 0, maxMs: 5 * MINUTE });
    // The deployment's longest window of 0 turns off a window its default would open.
    await send({ defaultMs: 0, maxMs: 0 });
    // The owner's own 0 turns off the deployment's default.
    await subscriptions.update(plain.id, OWNER, { window: { ms: 0 } });
    const off = await subscriptions.get(plain.id, OWNER);
    await send({ defaultMs: MINUTE, maxMs: 5 * MINUTE });

    const [before, unset, capped, owner] = capture.mock.calls;
    expect(before[1]).toStrictEqual({ orderingKey: expect.stringMatching(/^event_[0-9a-f]{64}$/) });
    expect(stored(unset)).toBe(stored(before));
    expect(stored(capped)).toBe(stored(before));
    // Only the revision the edit moved differs from the envelope made before the edit.
    expect(owner[1]).toStrictEqual(before[1]);
    expect(owner[0]).toEqual({
      ...before[0],
      requestId: expect.any(String),
      run: { metadata: { revision: off?.revision } },
    });
  });

  it('stores a delivery that is due at once and gathers nothing', async () => {
    const connection = await bind();
    await subscribe(connection);
    const started = Date.now();
    await deliver(connection, review(1), { defaultMs: 0, maxMs: 5 * MINUTE });
    await deliver(connection, comment(2), { defaultMs: 0, maxMs: 5 * MINUTE });
    const queued = await rows();
    expect(queued.map((row) => row.status)).toEqual(['pending', 'pending']);
    for (const row of queued) {
      expect(row.coalesceKey).toBeUndefined();
      expect(row.batchSize).toBeUndefined();
      expect(row.batchMemberIds).toBeUndefined();
      expect(row.availableAt.getTime()).toBeLessThanOrEqual(Date.now());
      expect(row.availableAt.getTime()).toBeGreaterThanOrEqual(started);
    }
    const first = await claim(new Date());
    expect(first?.members).toEqual([]);
    expect(first?.envelope.event.payload).not.toHaveProperty('more');
  });
});

describe('a burst inside the window', () => {
  it('becomes one delivery that carries every event, under one delivery key', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection);
    const burst = [review(5), note(1), comment(3), note(2), comment(4)];
    for (const occurrences of burst) {
      expect(await deliver(connection, occurrences)).toEqual({
        enqueued: 1,
        duplicates: 0,
        skipped: {},
      });
    }

    const queued = await rows();
    expect(queued.map((row) => row.status)).toEqual([
      'pending',
      'batched',
      'batched',
      'batched',
      'batched',
    ]);
    const [root, ...members] = queued;
    expect(root.batchSize).toBe(5);
    expect(members.every((row) => String(row.batchRootId) === String(root._id))).toBe(true);
    // Nothing runs before the window closes.
    expect(await claim(new Date())).toBeNull();

    const claimed = await claim(later());
    if (claimed == null) throw new Error('nothing was due after the window');
    expect(claimed.delivery.deliveryKey).toBe(root.deliveryKey);
    expect(claimed.envelope).toMatchObject({
      mode: 'fire',
      deliveryId: root.envelope.deliveryId,
      input: subscription.prompt,
      event: { id: root.envelope.event.id, type: REVIEW },
      run: { metadata: { revision: subscription.revision } },
    });
    // The turn's own event first, then the others oldest first.
    expect(texts(claimed.envelope)).toEqual([
      'review at 5',
      'note at 1',
      'note at 2',
      'comment at 3',
      'comment at 4',
    ]);

    const detail = toDetail(claimed.envelope.event.payload);
    expect(detail?.more?.map((event) => event.type)).toEqual([
      REVIEW_COMMENT,
      REVIEW_COMMENT,
      COMMENT,
      COMMENT,
    ]);
    const block = describeEvent({
      event: { type: REVIEW, occurredAt: '2025-11-18T10:00:05.000Z' },
      subject: { kind: 'subscription', id: subscription.id },
      ...(detail && { detail }),
    });
    const data = JSON.parse(String(block).split('Event data (JSON):\n')[1]) as {
      events: Array<{ text: string }>;
    };
    expect(data.events.map((event) => event.text)).toEqual([
      'note at 1',
      'note at 2',
      'comment at 3',
      'comment at 4',
      'review at 5',
    ]);

    // One run settles every event of the batch: no member is left to run on its own.
    await finish(claimed, later());
    expect((await rows()).map((row) => row.status)).toEqual(Array(5).fill('succeeded'));
    expect(await claim(later(10 * MINUTE))).toBeNull();
  });

  it('closes when the first event said it would, however many events follow', async () => {
    const connection = await bind();
    await subscribe(connection);
    await deliver(connection, review(1));
    const [opened] = await rows();
    await new Promise((resolve) => setTimeout(resolve, 40));
    await deliver(connection, comment(2));
    await deliver(connection, note(3));
    const [root] = await rows();
    expect(root.batchSize).toBe(3);
    expect(root.coalesceUntil).toEqual(opened.coalesceUntil);
    expect(root.availableAt).toEqual(opened.availableAt);
    expect(root.availableAt).toEqual(root.coalesceUntil);
  });

  it("holds the owner's window to the deployment's longest", async () => {
    const connection = await bind();
    await subscribe(connection, { window: { ms: 30 * MINUTE } });
    const before = Date.now();
    await deliver(connection, review(1), { defaultMs: 0, maxMs: MINUTE });
    const [root] = await rows();
    const waits = (root.coalesceUntil?.getTime() ?? 0) - before;
    expect(waits).toBeGreaterThanOrEqual(MINUTE - 5);
    expect(waits).toBeLessThan(MINUTE + 5_000);
  });
});

describe('an event that misses the batch', () => {
  it('starts the next batch once a worker has taken the first', async () => {
    const connection = await bind();
    await subscribe(connection);
    await deliver(connection, review(1));
    await deliver(connection, comment(2));
    const claimed = await claim(later());
    expect(texts(claimed!.envelope)).toEqual(['review at 1', 'comment at 2']);

    await deliver(connection, note(3));
    const queued = await rows();
    expect(queued.map((row) => row.status)).toEqual(['leased', 'batched', 'pending']);
    const next = queued[2];
    expect(next.batchRootId).toBeUndefined();
    expect(next.batchSize).toBe(1);
    expect(next.coalesceUntil!.getTime()).toBeGreaterThan(queued[0].coalesceUntil!.getTime());

    await finish(claimed!, later());
    const second = await claim(later(5 * MINUTE));
    expect(texts(second!.envelope)).toEqual(['note at 3']);
  });

  it('starts the next batch once the window has closed, though no worker has run it yet', async () => {
    const connection = await bind();
    await subscribe(connection);
    const short: WindowSettings = { defaultMs: 120, maxMs: MINUTE };
    await deliver(connection, review(1), short);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await deliver(connection, comment(2), short);
    const queued = await rows();
    expect(queued.map((row) => row.status)).toEqual(['pending', 'pending']);
    expect(queued.map((row) => row.batchSize)).toEqual([1, 1]);
  });

  it('starts a second turn with the ninth event, and loses none', async () => {
    const connection = await bind();
    await subscribe(connection);
    for (let second = 0; second < 10; second++) {
      await deliver(connection, second % 2 === 0 ? comment(second) : note(second));
    }
    const heads = await roots();
    expect(heads.map((row) => row.batchSize)).toEqual([8, 2]);
    // The second turn's window opens with the ninth event.
    expect(heads[1].coalesceUntil!.getTime()).toBeGreaterThanOrEqual(
      heads[0].coalesceUntil!.getTime(),
    );

    const first = await claim(later());
    expect(first!.members).toHaveLength(7);
    expect(toDetail(first!.envelope.event.payload)?.more).toHaveLength(7);
    await finish(first!, later());
    const second = await claim(later());
    expect(second!.members).toHaveLength(1);
    const seen = [...texts(first!.envelope), ...texts(second!.envelope)].sort();
    expect(seen).toEqual(
      Array.from({ length: 10 }, (_, second) =>
        second % 2 === 0 ? `comment at ${second}` : `note at ${second}`,
      ).sort(),
    );
  });
});

describe('an event racing the dispatch', () => {
  it('joins the turn a worker takes or starts the next, and is never left out of both', async () => {
    const connection = await bind();
    await subscribe(connection);
    const ROUNDS = 60;
    /** How many start times the worker is given across one and a half enqueues. */
    const STEPS = 12;
    // How long storing an event that joins a batch takes here, so the start times span it.
    await deliver(connection, review(1));
    const began = performance.now();
    await deliver(connection, comment(2));
    const span = performance.now() - began;
    let joined = 0;
    let next = 0;
    for (let round = 0; round < ROUNDS; round++) {
      await mongoose.models.AgentTriggerDelivery.deleteMany({});
      await mongoose.models.AgentTriggerLaneSequence?.deleteMany({});
      await deliver(connection, review(1));
      // The worker's clock is past the window while the router's is inside it, so only the
      // store can decide. Both writes are real: the spy does nothing but start the worker
      // while the event is being stored, a little later each round, so the claim lands
      // before, between and after the writes that add the event to the batch.
      let taking: ReturnType<typeof claim> | undefined;
      enqueue.mockImplementationOnce((envelope, options) => {
        const wait = ((round % STEPS) / (STEPS - 1)) * 1.5 * span;
        taking = new Promise((resolve) => setTimeout(resolve, wait)).then(() => claim(later()));
        return store(envelope, options);
      });
      const routed = await deliver(connection, comment(2));
      const claimed = await taking;
      expect(routed).toEqual({ enqueued: 1, duplicates: 0, skipped: {} });
      if (claimed == null) throw new Error('the worker found nothing due');

      const queued = await rows();
      expect(queued).toHaveLength(2);
      const late = queued.find((row) => row.envelope.event.type === COMMENT);
      if (late == null) throw new Error('the racing event was not stored');
      const dispatched = texts(claimed.envelope);
      if (late.status === 'batched') {
        expect(String(late.batchRootId)).toBe(claimed.delivery.id);
        expect(dispatched).toEqual(['review at 1', 'comment at 2']);
        joined += 1;
      } else {
        expect(late.status).toBe('pending');
        expect(late.batchRootId).toBeUndefined();
        expect(dispatched).toEqual(['review at 1']);
        await finish(claimed, later());
        const second = await claim(later(5 * MINUTE));
        expect(texts(second!.envelope)).toEqual(['comment at 2']);
        next += 1;
      }
    }
    expect(joined + next).toBe(ROUNDS);
    // Both orders happened, so both sides of the race were held to the rule above.
    expect(joined).toBeGreaterThan(0);
    expect(next).toBeGreaterThan(0);
  }, 60_000);
});

describe('a redelivery', () => {
  it('queues nothing new for an event already gathered, waiting or run', async () => {
    const connection = await bind();
    await subscribe(connection);
    const [first, second] = [digest(), digest()];
    await deliver(connection, review(1), LONG, first);
    await deliver(connection, comment(2), LONG, second);

    const same = { enqueued: 0, duplicates: 1, skipped: {} };
    expect(await deliver(connection, comment(2), LONG, second)).toEqual(same);
    expect(await deliver(connection, review(1), LONG, first)).toEqual(same);
    const [root] = await rows();
    expect(await rows()).toHaveLength(2);
    expect(root.batchSize).toBe(2);
    expect(root.batchMemberIds).toHaveLength(1);

    const claimed = await claim(later());
    expect(texts(claimed!.envelope)).toEqual(['review at 1', 'comment at 2']);
    await finish(claimed!, later());
    expect(await deliver(connection, comment(2), LONG, second)).toEqual(same);
    expect(await deliver(connection, review(1), LONG, first)).toEqual(same);
    expect(await rows()).toHaveLength(2);
  });
});

describe('what a batch never mixes', () => {
  /** Every batch in the store: its root and the deliveries gathered under it. */
  async function batches() {
    const all = await rows();
    return all
      .filter((row) => row.batchRootId == null)
      .map((root) => ({
        root,
        members: all.filter((row) => String(row.batchRootId) === String(root._id)),
      }));
  }

  const itemOf = (row: Row) => (row.envelope.event.payload as { item: { key: string } }).item.key;

  it('keeps two subscriptions on one pull request in their own turns', async () => {
    const connection = await bind();
    const one = await subscribe(connection);
    const two = await subscribe(connection, { agentId: 'agent_other' });
    for (const occurrences of [review(1), comment(2), note(3)]) {
      expect((await deliver(connection, occurrences)).enqueued).toBe(2);
    }
    const gathered = await batches();
    expect(gathered.map(({ root }) => root.envelope.event.source.id).sort()).toEqual(
      [one.id, two.id].sort(),
    );
    for (const { root, members } of gathered) {
      expect(members).toHaveLength(2);
      for (const member of members) {
        expect(member.envelope.event.source.id).toBe(root.envelope.event.source.id);
        expect(member.envelope.target.agentId).toBe(root.envelope.target.agentId);
      }
    }
  });

  it('keeps two pull requests under one subscription in their own turns', async () => {
    const connection = await bind();
    await subscribe(connection);
    await deliver(connection, review(1, 42));
    await deliver(connection, review(2, 43));
    await deliver(connection, review(3, 42));
    await deliver(connection, review(4, 43));
    const gathered = await batches();
    expect(gathered).toHaveLength(2);
    for (const { root, members } of gathered) {
      expect(members).toHaveLength(1);
      expect(itemOf(members[0])).toBe(itemOf(root));
    }
  });

  it('keeps two tenants in their own turns', async () => {
    const [left, right] = [await bind('tenant-a', '4400'), await bind('tenant-b', '4401')];
    await subscribe(left);
    await subscribe(right);
    const from = (installation: number, occurrences: Occurrence[]) =>
      occurrences.map((occurrence) => ({ ...occurrence, installation }));
    await deliver(left, from(4400, review(1)));
    await deliver(right, from(4401, review(2)));
    await deliver(left, from(4400, comment(3)));
    await deliver(right, from(4401, comment(4)));
    const gathered = await batches();
    expect(gathered.map(({ root }) => root.tenantId).sort()).toEqual(['tenant-a', 'tenant-b']);
    for (const { root, members } of gathered) {
      expect(members.map((member) => member.tenantId)).toEqual([root.tenantId]);
      expect(members[0].envelope.principal.tenantId).toBe(root.tenantId);
    }
  });

  it('keeps an event that arrives after an edit out of the batch gathered before it', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection);
    await deliver(connection, review(1));
    await subscriptions.update(subscription.id, OWNER, { prompt: 'Summarise the event.' });
    await deliver(connection, comment(2));
    const gathered = await batches();
    expect(gathered.map(({ root }) => root.envelope.input)).toEqual([
      'Read the event and act on it.',
      'Summarise the event.',
    ]);
    expect(gathered.every(({ members }) => members.length === 0)).toBe(true);
  });

  describe('with a conversation watching the pull request', () => {
    const item = (number: number) =>
      itemKey({ provider: 'github', kind: 'pr', repo: REPOSITORY_ID, number });

    async function follow(subscription: Subscription, conversationId: string, number = 42) {
      const added = await watches.add(
        OWNER,
        {
          conversationId,
          agentId: subscription.agentId,
          subscription: subscription.id,
          connection: subscription.connection,
          item: item(number),
          label: `example-org/widgets#${number}`,
        },
        { max: 5, ttlMs: 24 * 60 * MINUTE },
      );
      if (!added.ok) throw new Error('watch was not added');
      return added.value;
    }

    it('gathers a burst into one turn of the watching conversation', async () => {
      const connection = await bind();
      const subscription = await subscribe(connection, { watch: true });
      const watch = await follow(subscription, 'convo_watching');
      for (const occurrences of [review(3), comment(1), note(2)]) {
        expect(await deliver(connection, occurrences)).toEqual({
          enqueued: 1,
          duplicates: 0,
          skipped: { watched: 1 },
        });
      }
      const queued = await rows();
      expect(queued.map((row) => row.status)).toEqual(['pending', 'batched', 'batched']);

      const claimed = await claim(later());
      if (claimed?.envelope.mode !== 'continue') throw new Error('expected a continuation');
      expect(claimed.delivery.deliveryKey).toBe(queued[0].deliveryKey);
      expect(claimed.envelope.target.conversationId).toBe('convo_watching');
      // The resolver still finds the watch the turn runs under.
      expect(claimed.envelope.event.payload).toMatchObject({ watch: watch.id });
      expect(texts(claimed.envelope)).toEqual(['review at 3', 'comment at 1', 'note at 2']);
    });

    it('keeps two pull requests one conversation watches in their own turns', async () => {
      const connection = await bind();
      const subscription = await subscribe(connection, { watch: true });
      await follow(subscription, 'convo_watching', 42);
      await follow(subscription, 'convo_watching', 43);
      // One lane, since both land in one conversation: only the window's key keeps them apart.
      await deliver(connection, review(1, 42));
      await deliver(connection, review(2, 43));
      await deliver(connection, review(3, 43));
      expect(new Set(enqueue.mock.calls.map(([, options]) => options.orderingKey)).size).toBe(1);

      const gathered = await batches();
      expect(gathered.map(({ root, members }) => [itemOf(root), members.map(itemOf)])).toEqual([
        [item(42), []],
        [item(43), [item(43)]],
      ]);
    });

    it('keeps two watching conversations, and another subscription, in their own turns', async () => {
      const connection = await bind();
      const watching = await subscribe(connection, { watch: true });
      const other = await subscribe(connection, { agentId: 'agent_other' });
      const [a, b] = [await follow(watching, 'convo_a'), await follow(watching, 'convo_b')];
      await deliver(connection, review(1));
      await deliver(connection, comment(2));

      const gathered = await batches();
      expect(gathered).toHaveLength(3);
      const lands = (row: Row) =>
        row.envelope.mode === 'continue'
          ? `${row.envelope.target.conversationId}:${(row.envelope.event.payload as { watch: string }).watch}`
          : `new:${row.envelope.event.source.id}`;
      expect(gathered.map(({ root }) => lands(root)).sort()).toEqual(
        [`convo_a:${a.id}`, `convo_b:${b.id}`, `new:${other.id}`].sort(),
      );
      for (const { root, members } of gathered) {
        expect(members.map(lands)).toEqual([lands(root)]);
      }
    });
  });
});

describe('through the running engine', () => {
  let service: AgentTriggerService | undefined;
  /** The chat route, which starts the run of every request the trigger host makes. */
  let chat: jest.MockedFunction<AgentTriggerFetch>;

  beforeEach(async () => {
    chat = jest.fn<ReturnType<AgentTriggerFetch>, Parameters<AgentTriggerFetch>>(
      async () =>
        new Response(
          JSON.stringify({
            status: 'started',
            streamId: randomUUID(),
            conversationId: randomUUID(),
            generationCreatedAt: Date.now(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    service = createAgentTriggerService({
      methods: methods as ReturnType<typeof createMethods> & AgentTriggerDeliveryPersistence,
      fetch: chat,
      mintToken: () => 'trigger-token',
      deliveryOptions: { concurrency: 4, tickMs: 5, retryBaseMs: 5 },
    });
    await service.initialize({ address: { address: '127.0.0.1', family: 'IPv4', port: 3080 } });
    const running = service;
    enqueue = jest.fn<ReturnType<RouteDeps['enqueue']>, Parameters<RouteDeps['enqueue']>>(
      (envelope, options) => running.enqueue(envelope, options),
    );
  });

  afterEach(async () => {
    await service?.stop();
    service = undefined;
    jest.useRealTimers();
    __resetShutdownStateForTests();
  });

  /**
   * Waits until every stored delivery has been settled by a run. The wait is bounded on the
   * clock that keeps running, because a test may hold the date.
   */
  async function settled(): Promise<Row[]> {
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline) {
      const all = await rows();
      if (all.length > 0 && all.every((row) => row.status === 'succeeded')) return all;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('the queued deliveries did not settle');
  }

  /** The event texts each request to the chat route carried, the turn's own first. */
  function requests(): string[][] {
    return chat.mock.calls.map(([, init]) => {
      const body = JSON.parse(String(init?.body)) as {
        text: string;
        agentTrigger: { detail: { text: string; more?: Array<{ text: string }> } };
      };
      const { text, more = [] } = body.agentTrigger.detail;
      return [text, ...more.map((event) => event.text)];
    });
  }

  it('starts one run for a burst: one request, one delivery key, every receipt settled', async () => {
    // The date is held still, so the window closes when the test moves it on and never because a
    // slow host let its length pass between two of the three writes. Only the date is held: the
    // driver, the engine and the waits keep their real timers. It starts at the present, because
    // the store dates a record's expiry from it and the database expires records by its own clock.
    jest.useFakeTimers({
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    const connection = await bind();
    const subscription = await subscribe(connection);
    const short: WindowSettings = { defaultMs: 250, maxMs: MINUTE };
    await Promise.all([
      deliver(connection, review(1), short),
      deliver(connection, comment(2), short),
      deliver(connection, note(3), short),
    ]);
    // Every event is stored: the window closes as the held date reaches its end.
    jest.advanceTimersByTime(short.defaultMs);
    const all = await settled();
    expect(all).toHaveLength(3);
    // One run is what the hourly cap counts, and one key is what the run is recorded under.
    expect(chat).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(chat.mock.calls[0][1]?.body)) as {
      text: string;
      clientRequestId: string;
      agentTrigger: { detail: Record<string, unknown>; event: { type: string } };
    };
    const [root] = all.filter((row) => row.batchRootId == null);
    expect(body.clientRequestId).toBe(root.deliveryKey);
    // The prompt is the subscription's alone; the events ride beside it.
    expect(body.text).toBe(subscription.prompt);
    const detail = toDetail(body.agentTrigger.detail);
    expect([detail?.text, ...(detail?.more ?? []).map((event) => event.text)].sort()).toEqual([
      'comment at 2',
      'note at 3',
      'review at 1',
    ]);
  });

  it('runs every event once when later ones arrive as the window closes', async () => {
    const connection = await bind();
    await subscribe(connection);
    const short: WindowSettings = { defaultMs: 60, maxMs: MINUTE };
    const ROUNDS = 12;
    for (let round = 0; round < ROUNDS; round++) {
      chat.mockClear();
      await mongoose.models.AgentTriggerDelivery.deleteMany({});
      await mongoose.models.AgentTriggerLaneSequence?.deleteMany({});
      const opened = Date.now();
      await deliver(connection, review(1), short);
      // Timed to land just before, at and just after the moment the window closes.
      const arrive = (second: number, offset: number) =>
        new Promise((resolve) =>
          setTimeout(resolve, Math.max(0, opened + 60 + offset - Date.now())),
        ).then(() => deliver(connection, comment(second), short));
      await Promise.all([arrive(2, -12 + round * 2), arrive(3, -6 + round * 2)]);
      await settled();
      const seen = requests();
      expect(seen.flat().sort()).toEqual(['comment at 2', 'comment at 3', 'review at 1']);
      expect(seen[0][0]).toBe('review at 1');
    }
  }, 60_000);
});
