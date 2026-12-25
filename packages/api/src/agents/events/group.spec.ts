import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  runAsSystem,
  createModels,
  createMethods,
  createWatches,
  createEventLogs,
  createConnections,
  createSubscriptions,
} from '@librechat/data-schemas';
import type { Connections, EventLogs, Subscriptions, Watches } from '@librechat/data-schemas';
import type { Connection, Subscription } from 'librechat-data-provider';
import type { AgentTriggerEnvelope } from '~/agents/triggers/envelope';
import type { Payload } from './fixtures.helper';
import type { Occurrence } from './occurrence';
import type { RouteDeps } from './route';
import {
  set,
  INSTALLATION_ID,
  REPOSITORY_ID,
  reviewSubmitted,
  checkSuiteCompleted,
  issueCommentCreated,
} from './fixtures.helper';
import { prepareAgentTriggerDelivery } from '~/agents/triggers/delivery';
import { describe as known } from './providers';
import { ProviderError } from './provider';
import { normalize } from './catalog';
import { createRoute } from './route';
import { groupOf } from './group';

const DB_SETUP_TIMEOUT_MS = 60_000;
const OWNER = new mongoose.Types.ObjectId().toString();
const AGENT = 'agent_root';
const REVIEW = 'github.pull_request_review.submitted';
const SUITE = 'github.check_suite.completed';
const COMMENT = 'github.issue_comment.created';
const DAY = 24 * 60 * 60 * 1000;
const WATCH = { ttlMs: 14 * DAY };

let server: MongoMemoryServer;
let subscriptions: Subscriptions;
let connections: Connections;
let watches: Watches;
let methods: ReturnType<typeof createMethods>;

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

/** The router as ingress wires it: the real watch store, claims included. */
const route = (overrides: Partial<RouteDeps> = {}) =>
  createRoute({
    match: subscriptions.match,
    enqueue: store,
    access: async () => 'write',
    watches: {
      following: watches.following,
      subscription: (id) => runAsSystem(() => subscriptions.get(id)),
      claim: watches.claim,
      publish: watches.publish,
      release: watches.release,
    },
    now: () => 1_000,
    ...overrides,
  });

/** Every queued delivery's mode and the lane it runs in, oldest first. */
async function lanes(): Promise<Array<{ mode: string; lane: string }>> {
  const rows = await mongoose.models.AgentTriggerDelivery.find({})
    .sort({ _id: 1 })
    .lean<Array<{ orderingKey: string; envelope: AgentTriggerEnvelope }>>();
  return rows.map((row) => ({ mode: row.envelope.mode, lane: row.orderingKey }));
}

/** Every envelope the store holds, oldest first. */
async function queued(): Promise<AgentTriggerEnvelope[]> {
  const rows = await mongoose.models.AgentTriggerDelivery.find({})
    .sort({ _id: 1 })
    .lean<Array<{ envelope: AgentTriggerEnvelope }>>();
  return rows.map((row) => row.envelope);
}

/** The conversation an envelope starts or continues. */
function conversationOf(envelope: AgentTriggerEnvelope): string | undefined {
  if (envelope.mode === 'fire') return envelope.run?.conversationId;
  return envelope.target.conversationId;
}

async function bind(): Promise<Connection> {
  const bound = await connections.bind({
    provider: 'github',
    installation: String(INSTALLATION_ID),
    account: { id: '99', name: 'example-org' },
    createdBy: OWNER,
  });
  if (!bound.ok) throw new Error('connection was not bound');
  return bound.value;
}

function subscribe(
  connection: Pick<Connection, 'id'>,
  overrides: Partial<Subscription> = {},
): Promise<Subscription> {
  return subscriptions.create(OWNER, {
    connection: connection.id,
    agentId: AGENT,
    events: [REVIEW, SUITE, COMMENT],
    target: 'new',
    prompt: 'Read the event and act on it.',
    actors: 'any',
    bots: false,
    enabled: true,
    ...overrides,
  });
}

function read(event: string, body: Payload): Occurrence[] {
  const outcome = normalize('github', event, body);
  if (!outcome.ok) throw new Error(`fixture did not read: ${JSON.stringify(outcome.error)}`);
  return outcome.value;
}

/** A review on pull request `number` of the repository with id `repo`. */
const review = (number = 42, repo = REPOSITORY_ID) =>
  read(
    'pull_request_review',
    set(set(reviewSubmitted(), 'pull_request.number', number), 'repository.id', repo),
  );
const suite = () => read('check_suite', checkSuiteCompleted());
const comment = () => read('issue_comment', issueCommentCreated());

/** One delivery of `occurrences`, signed with its own digest. */
const delivery = (connection: Connection, occurrences: Occurrence[], digest = 'a') => ({
  verified: { digest: digest.repeat(64) },
  occurrences,
  connection,
  watch: WATCH,
});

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
});

describe('groupOf', () => {
  const pr: Occurrence = {
    type: REVIEW,
    item: { provider: 'github', kind: 'pr', repo: REPOSITORY_ID, number: 42 },
    repo: { id: REPOSITORY_ID, name: 'example-org/widgets' },
    occurredAt: 1,
  };
  const issue: Occurrence = {
    type: 'linear.issue.update',
    item: { provider: 'linear', kind: 'issue', id: 'issue-1' },
    label: 'ENG-12',
    team: { id: 'team-1', key: 'ENG' },
    occurredAt: 1,
  };
  const hook: Occurrence = {
    type: 'webhook.received',
    item: { provider: 'webhook', kind: 'delivery', id: 'msg-1' },
    occurredAt: 1,
  };

  it('keys an item by the same key a chat that follows it holds, labelled as people read it', () => {
    expect(groupOf(pr, 'item', known('github'))).toEqual({
      key: `github:pr:${REPOSITORY_ID}#42`,
      label: 'example-org/widgets#42',
    });
    expect(groupOf(issue, 'item', known('linear'))).toEqual({
      key: 'linear:issue:issue-1',
      label: 'ENG-12',
    });
  });

  it("keys a repository by GitHub's id and a team by Linear's, which renames do not change", () => {
    expect(groupOf(pr, 'repository', known('github'))).toEqual({
      key: `github:repo:${REPOSITORY_ID}`,
      label: 'example-org/widgets',
    });
    expect(groupOf(issue, 'repository', known('linear'))).toEqual({
      key: 'linear:team:team-1',
      label: 'ENG',
    });
  });

  it('keys the whole subscription by its provider alone, as the claim is the subscription’s', () => {
    expect(groupOf(pr, 'single', known('github'))?.key).toBe('github:all:subscription');
    expect(groupOf(hook, 'single', known('webhook'))?.key).toBe('webhook:all:subscription');
  });

  it('groups nothing by event, nor by a key the event does not name', () => {
    expect(groupOf(pr, 'event', known('github'))).toBeNull();
    // A webhook delivery is about no item, and a source has no repository.
    expect(groupOf(hook, 'item', known('webhook'))).toBeNull();
    expect(groupOf(hook, 'repository', known('webhook'))).toBeNull();
    // A pull request event that names no repository has nothing to group it by.
    expect(groupOf({ ...pr, repo: undefined }, 'repository', known('github'))).toBeNull();
  });
});

describe('a subscription that groups its runs into conversations', () => {
  it('starts one conversation for an item, and continues it with the next event about it', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { group: { by: 'item' } });
    const first = await route()(delivery(connection, review()));
    const second = await route()(delivery(connection, suite(), 'b'));
    expect(first).toEqual({ enqueued: 1, duplicates: 0, skipped: {} });
    expect(second).toEqual({ enqueued: 1, duplicates: 0, skipped: {} });
    const [fire, next] = await queued();
    expect(fire.mode).toBe('fire');
    expect(next.mode).toBe('continue');
    const started = conversationOf(fire);
    expect(started).toEqual(expect.any(String));
    expect(conversationOf(next)).toBe(started);
    // The conversation holds the claim: a watch on the pull request under the subscription.
    const [claim] = await watches.list(OWNER, started as string);
    expect(claim).toMatchObject({
      subscription: subscription.id,
      item: `github:pr:${REPOSITORY_ID}#42`,
      label: 'example-org/widgets#42',
      origin: fire.deliveryId,
    });
  });

  it('starts one conversation when two events about a new item arrive together', async () => {
    const connection = await bind();
    await subscribe(connection, { group: { by: 'item' } });
    const routed = await Promise.all(
      ['a', 'b', 'c', 'd', 'e', 'f'].map((digest) =>
        route()(delivery(connection, review(), digest)),
      ),
    );
    expect(routed.every((one) => one.enqueued === 1)).toBe(true);
    const envelopes = await queued();
    expect(envelopes.filter((envelope) => envelope.mode === 'fire')).toHaveLength(1);
    expect(new Set(envelopes.map(conversationOf)).size).toBe(1);
  });

  it('queues a turn that comes before the start apart from it, so it cannot hold the start back', async () => {
    const connection = await bind();
    await subscribe(connection, { group: { by: 'item' } });
    // The start is held until the second event's turn is queued: the claim is visible first.
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const slow: RouteDeps['enqueue'] = async (envelope, options) => {
      if (envelope.mode === 'fire') await held;
      return store(envelope, options);
    };
    const first = route({ enqueue: slow })(delivery(connection, review()));
    // Wait for the claim, then route the second event while the start is still unqueued.
    for (let tries = 0; tries < 200; tries++) {
      if ((await mongoose.models.AgentEventWatch.countDocuments({ pending: true })) === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await mongoose.models.AgentEventWatch.countDocuments({ pending: true })).toBe(1);
    await route()(delivery(connection, suite(), 'b'));
    release();
    await first;
    const [early, start] = await lanes();
    expect([early.mode, start.mode]).toEqual(['continue', 'fire']);
    expect(early.lane).not.toBe(start.lane);
    expect(await mongoose.models.AgentEventWatch.countDocuments({ pending: true })).toBe(0);
    // A later turn is queued behind the early one, on the same lane, so it cannot overtake it.
    await route()(delivery(connection, comment(), 'c'));
    const [, , later] = await lanes();
    expect(later).toEqual({ mode: 'continue', lane: early.lane });
  });

  it('runs every turn continuing a grouped chat on one lane, whatever brought the event', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { group: { by: 'item' }, watch: true });
    await route()(delivery(connection, review(42)));
    const [start] = await queued();
    const chat = conversationOf(start) as string;
    // The agent in that chat follows another pull request as well.
    const added = await watches.add(
      OWNER,
      {
        conversationId: chat,
        agentId: AGENT,
        subscription: subscription.id,
        connection: connection.id,
        item: `github:pr:${REPOSITORY_ID}#43`,
        label: 'example-org/widgets#43',
      },
      { max: 5, ttlMs: DAY },
    );
    expect(added.ok).toBe(true);
    await route()(delivery(connection, suite(), 'b'));
    await route()(delivery(connection, review(43), 'c'));
    const [fire, claimed, watched] = await lanes();
    expect([fire.mode, claimed.mode, watched.mode]).toEqual(['fire', 'continue', 'continue']);
    expect(claimed.lane).toBe(watched.lane);
    expect(fire.lane).not.toBe(claimed.lane);
  });

  it('gives up a new claim when the event already started a chat whose claim is gone', async () => {
    const connection = await bind();
    await subscribe(connection, { group: { by: 'item' } });
    await route()(delivery(connection, review()));
    // The owner stops the chat following the pull request, and GitHub delivers the review again.
    const [claim] = await mongoose.models.AgentEventWatch.find({}).lean<Array<{ id: string }>>();
    expect(await watches.remove(claim.id, OWNER)).toBe(true);
    const again = await route()(delivery(connection, review()));
    expect(again).toEqual({ enqueued: 0, duplicates: 1, skipped: {} });
    expect(await mongoose.models.AgentEventWatch.countDocuments({})).toBe(0);
    // The next event about the pull request starts a chat that it does start.
    await route()(delivery(connection, suite(), 'b'));
    const envelopes = await queued();
    expect(envelopes.map((envelope) => envelope.mode)).toEqual(['fire', 'fire']);
    const [next] = await mongoose.models.AgentEventWatch.find({}).lean<
      Array<{ conversationId: string; pending?: boolean }>
    >();
    expect(next.conversationId).toBe(conversationOf(envelopes[1]));
    expect(next.pending).toBeUndefined();
  });

  it('queues the event that started the conversation once, however often it is delivered', async () => {
    const connection = await bind();
    await subscribe(connection, { group: { by: 'item' } });
    await route()(delivery(connection, review()));
    const again = await route()(delivery(connection, review()));
    expect(again).toEqual({ enqueued: 0, duplicates: 1, skipped: {} });
    expect(await queued()).toHaveLength(1);
  });

  it('queues it once when the same delivery arrives twice at once, before either is claimed', async () => {
    const connection = await bind();
    await subscribe(connection, { group: { by: 'item' } });
    const both = await Promise.all([
      route()(delivery(connection, review())),
      route()(delivery(connection, review())),
    ]);
    expect(both.map((one) => one.enqueued + one.duplicates)).toEqual([1, 1]);
    const envelopes = await queued();
    expect(envelopes.map((envelope) => envelope.mode)).toEqual(['fire']);
  });

  it('starts a conversation of its own for an event about another item', async () => {
    const connection = await bind();
    await subscribe(connection, { group: { by: 'item' } });
    await route()(delivery(connection, review(42)));
    await route()(delivery(connection, review(43), 'b'));
    const envelopes = await queued();
    expect(envelopes.map((envelope) => envelope.mode)).toEqual(['fire', 'fire']);
    expect(conversationOf(envelopes[0])).not.toBe(conversationOf(envelopes[1]));
  });

  it("puts a repository's pull requests in one conversation when grouped by repository", async () => {
    const connection = await bind();
    await subscribe(connection, { group: { by: 'repository' } });
    await route()(delivery(connection, review(42)));
    await route()(delivery(connection, review(43), 'b'));
    await route()(delivery(connection, review(42, REPOSITORY_ID + 1), 'c'));
    const envelopes = await queued();
    expect(envelopes.map((envelope) => envelope.mode)).toEqual(['fire', 'continue', 'fire']);
    expect(conversationOf(envelopes[1])).toBe(conversationOf(envelopes[0]));
    expect(conversationOf(envelopes[2])).not.toBe(conversationOf(envelopes[0]));
  });

  it.each([true, false])(
    'uses a shared continuation window only when opted in (%s)',
    async (across) => {
      const connection = await bind();
      await subscribe(connection, {
        group: { by: 'single' },
        window: { ms: 60_000, ...(across && { scope: 'group' }) },
      });
      for (const [number, digest] of [
        [41, 'a'],
        [42, 'b'],
        [43, 'c'],
      ] as const) {
        await route()({
          ...delivery(connection, review(number), digest),
          window: { defaultMs: 0, maxMs: 60_000 },
        });
      }
      const rows = await mongoose.models.AgentTriggerDelivery.find({}).lean<
        Array<{ envelope: AgentTriggerEnvelope; batchRootId?: unknown }>
      >();
      expect(rows).toHaveLength(3);
      expect(
        rows.filter((row) => row.envelope.mode === 'continue' && row.batchRootId == null),
      ).toHaveLength(across ? 1 : 2);
    },
  );

  it('puts every event in one conversation when grouped as the whole subscription', async () => {
    const connection = await bind();
    await subscribe(connection, { group: { by: 'single' } });
    await route()(delivery(connection, review(42)));
    await route()(delivery(connection, review(7, REPOSITORY_ID + 1), 'b'));
    const envelopes = await queued();
    expect(envelopes.map((envelope) => envelope.mode)).toEqual(['fire', 'continue']);
    expect(conversationOf(envelopes[1])).toBe(conversationOf(envelopes[0]));
  });

  it('takes only the events the subscription listens for into its conversation', async () => {
    const connection = await bind();
    await subscribe(connection, { events: [REVIEW], group: { by: 'item' } });
    await route()(delivery(connection, review()));
    // A comment in the same pull request's conversation: not an event it listens for.
    const routed = await route()(delivery(connection, comment(), 'b'));
    expect(routed.enqueued).toBe(0);
    expect(await queued()).toHaveLength(1);
  });

  it('starts one conversation per event while there is no store to hold a claim in', async () => {
    const connection = await bind();
    await subscribe(connection, { group: { by: 'item' } });
    const plain = route({
      watches: {
        following: watches.following,
        subscription: (id) => runAsSystem(() => subscriptions.get(id)),
      },
    });
    await plain(delivery(connection, review()));
    await plain(delivery(connection, suite(), 'b'));
    const envelopes = await queued();
    expect(envelopes.map((envelope) => envelope.mode)).toEqual(['fire', 'fire']);
    expect(envelopes.every((envelope) => conversationOf(envelope) == null)).toBe(true);
  });

  it('starts one conversation per event once it no longer groups, whatever it claimed', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { group: { by: 'item' } });
    await route()(delivery(connection, review()));
    const edited = await subscriptions.update(subscription.id, OWNER, { group: null });
    expect(edited.ok).toBe(true);
    const routed = await route()(delivery(connection, suite(), 'b'));
    // The old chat's claim is a watch the subscription does not let the agent hold.
    expect(routed).toEqual({ enqueued: 1, duplicates: 0, skipped: { watch: 1 } });
    const envelopes = await queued();
    expect(envelopes.map((envelope) => envelope.mode)).toEqual(['fire', 'fire']);
    expect(conversationOf(envelopes[1])).toBeUndefined();
  });

  it('keeps a chat it started following the item as a watch once it no longer groups, where watching is on', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { group: { by: 'item' }, watch: true });
    await route()(delivery(connection, review()));
    const edited = await subscriptions.update(subscription.id, OWNER, { group: null });
    expect(edited.ok).toBe(true);
    // Every event about the item reaches the chat that follows it, as any watching chat's does.
    const routed = await route()(delivery(connection, comment(), 'b'));
    expect(routed).toEqual({ enqueued: 1, duplicates: 0, skipped: { watched: 1 } });
    const [fire, next] = await queued();
    expect(next.mode).toBe('continue');
    expect(conversationOf(next)).toBe(conversationOf(fire));
  });
});

describe('a subscription stored before grouping', () => {
  it('starts a conversation for every event and claims nothing', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection);
    expect(subscription.group).toBeUndefined();
    await route()(delivery(connection, review()));
    await route()(delivery(connection, suite(), 'b'));
    const envelopes = await queued();
    expect(envelopes.map((envelope) => envelope.mode)).toEqual(['fire', 'fire']);
    expect(envelopes.every((envelope) => conversationOf(envelope) == null)).toBe(true);
    expect(await mongoose.models.AgentEventWatch.countDocuments({})).toBe(0);
  });
});

describe('a subscription that starts no conversation of its own', () => {
  it('skips an event no conversation follows, under a stable reason', async () => {
    const connection = await bind();
    await subscribe(connection, { group: { by: 'item', only: true } });
    const routed = await route()(delivery(connection, review()));
    expect(routed).toEqual({ enqueued: 0, duplicates: 0, skipped: { unfollowed: 1 } });
    expect(await queued()).toHaveLength(0);
    expect(await mongoose.models.AgentEventWatch.countDocuments({})).toBe(0);
  });

  it('continues a conversation the agent follows the item from', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, {
      group: { by: 'item', only: true },
      watch: true,
    });
    const added = await watches.add(
      OWNER,
      {
        conversationId: 'convo_watching',
        agentId: AGENT,
        subscription: subscription.id,
        connection: connection.id,
        item: `github:pr:${REPOSITORY_ID}#42`,
        label: 'example-org/widgets#42',
      },
      { max: 5, ttlMs: DAY },
    );
    expect(added.ok).toBe(true);
    const routed = await route()(delivery(connection, review()));
    expect(routed).toMatchObject({ enqueued: 1, skipped: { watched: 1 } });
    const [envelope] = await queued();
    expect(envelope).toMatchObject({ mode: 'continue' });
    expect(conversationOf(envelope)).toBe('convo_watching');
  });
});

describe('the first burst of a grouped conversation, gathered by a window', () => {
  /** The trigger store's own join-only enqueue. */
  const join: NonNullable<RouteDeps['join']> = async (envelope, options) => {
    const prepared = prepareAgentTriggerDelivery(envelope, options);
    const result = await runAsSystem(() => methods.joinAgentTriggerBatch(prepared));
    return result.joined
      ? { joined: true, replayed: result.replayed, deliveryKey: result.delivery.deliveryKey }
      : { joined: false };
  };
  let log: EventLogs;
  /** The router as ingress wires it: claims, the join-only enqueue and the event log. */
  const routed = (overrides: Partial<RouteDeps> = {}) => route({ join, log, ...overrides });
  const windowed = (connection: Connection, occurrences: Occurrence[], digest: string) => ({
    ...delivery(connection, occurrences, digest),
    window: { defaultMs: 4_000, maxMs: 60_000 },
  });
  const modes = async () => (await queued()).map((envelope) => envelope.mode);
  const DUPLICATE = { enqueued: 0, duplicates: 1, skipped: {} };

  beforeEach(async () => {
    log = createEventLogs(mongoose);
    await mongoose.models.AgentEventLog?.deleteMany({});
  });

  /** A review that starts the conversation and the checks that join its start. */
  async function burst(connection: Connection) {
    await routed()(windowed(connection, review(), 'a'));
    const joined = await routed()(windowed(connection, suite(), 'b'));
    expect(joined).toEqual({ enqueued: 1, duplicates: 0, skipped: {} });
    const rows = await mongoose.models.AgentTriggerDelivery.find({})
      .sort({ _id: 1 })
      .lean<Array<{ status: string }>>();
    expect(rows.map((row) => row.status)).toEqual(['pending', 'batched']);
  }

  it('joins the start, and counts the same event delivered again as a duplicate', async () => {
    const connection = await bind();
    await subscribe(connection, { group: { by: 'item' } });
    await burst(connection);
    expect(await routed()(windowed(connection, suite(), 'b'))).toEqual(DUPLICATE);
    expect(await modes()).toEqual(['fire', 'fire']);
  });

  it('counts it as a duplicate once its batch has run and settled', async () => {
    const connection = await bind();
    await subscribe(connection, { group: { by: 'item' } });
    await burst(connection);
    await mongoose.models.AgentTriggerDelivery.updateMany({}, { $set: { status: 'succeeded' } });
    expect(await routed()(windowed(connection, suite(), 'b'))).toEqual(DUPLICATE);
    expect(await modes()).toEqual(['fire', 'fire']);
  });

  it('counts it as a duplicate after the instructions were edited', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { group: { by: 'item' } });
    await burst(connection);
    const edited = await subscriptions.update(subscription.id, OWNER, { prompt: 'Summarise.' });
    expect(edited.ok).toBe(true);
    expect(await routed()(windowed(connection, suite(), 'b'))).toEqual(DUPLICATE);
    expect(await modes()).toEqual(['fire', 'fire']);
  });

  it('counts it as a duplicate once gathering is turned off', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { group: { by: 'item' } });
    await burst(connection);
    const edited = await subscriptions.update(subscription.id, OWNER, { window: { ms: 0 } });
    expect(edited.ok).toBe(true);
    expect(await routed()(windowed(connection, suite(), 'b'))).toEqual(DUPLICATE);
    expect(await modes()).toEqual(['fire', 'fire']);
  });

  it('counts it as a duplicate once the subscription stops grouping', async () => {
    const connection = await bind();
    const subscription = await subscribe(connection, { group: { by: 'item' }, watch: true });
    await burst(connection);
    const edited = await subscriptions.update(subscription.id, OWNER, { group: null });
    expect(edited.ok).toBe(true);
    // The chat it started now follows the pull request as any watching chat does.
    const again = await routed()(windowed(connection, suite(), 'b'));
    expect(again).toMatchObject({ enqueued: 0, duplicates: 1 });
    expect(await modes()).toEqual(['fire', 'fire']);
  });

  it('does not join an event it continued already, when that event is delivered again', async () => {
    const connection = await bind();
    await subscribe(connection, { group: { by: 'item' } });
    await routed()(windowed(connection, review(), 'a'));
    // The checks came where nothing could be joined, and continued the conversation.
    await routed({ join: undefined })(windowed(connection, suite(), 'b'));
    expect(await routed()(windowed(connection, suite(), 'b'))).toEqual(DUPLICATE);
    expect(await modes()).toEqual(['fire', 'continue']);
  });

  it('gathers no event about another item into the start of a wider group', async () => {
    const connection = await bind();
    await subscribe(connection, { group: { by: 'single' } });
    await routed()(windowed(connection, review(42), 'a'));
    // A review on another pull request is its own turn, told as about that pull request.
    const other = await routed()(windowed(connection, review(7, REPOSITORY_ID + 1), 'b'));
    expect(other).toEqual({ enqueued: 1, duplicates: 0, skipped: {} });
    expect(await modes()).toEqual(['fire', 'continue']);
  });
});

describe('an event the deployment cannot tell from its own app', () => {
  it('fails the whole delivery with nothing queued, and routes it once the app is known', async () => {
    const connection = await bind();
    await subscribe(connection, { bots: true, group: { by: 'item' } });
    const both = [...review(), ...comment()];
    const unknown = jest.fn(async (_installation: string, occurrence: Occurrence) => {
      if (occurrence.type === COMMENT) throw new ProviderError("app's id unread", 'upstream');
      return false;
    });

    await expect(route({ own: unknown })(delivery(connection, both))).rejects.toThrow(
      ProviderError,
    );
    // Not even the review before it, nor its claim on the pull request: the delivery fails as
    // one, with nothing of it begun, and is delivered again.
    expect(await queued()).toEqual([]);
    expect(await mongoose.models.AgentEventWatch.countDocuments({})).toBe(0);

    const recognized = jest.fn(
      async (_installation: string, occurrence: Occurrence) => occurrence.type === COMMENT,
    );
    const routed = await route({ own: recognized })(delivery(connection, both));
    expect(routed.skipped).toEqual({ own: 1 });
    expect(await queued()).toHaveLength(1);
  });
});
