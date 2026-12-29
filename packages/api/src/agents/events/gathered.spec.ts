import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import {
  runAsSystem,
  createModels,
  createMethods,
  createWatches,
  createTriggerRuns,
  createEventLogs,
  createConnections,
  createSubscriptions,
  createSubscriptionGrantStorage,
} from '@librechat/data-schemas';
import type {
  Subscriptions,
  Connections,
  AppConfig,
  Watches,
  IRole,
  IUser,
} from '@librechat/data-schemas';
import type { Connection, Subscription, Watch } from 'librechat-data-provider';
import type {
  AgentTriggerDeliveryPersistence,
  AgentTriggerServiceDeps,
  AgentTriggerService,
} from '~/agents/triggers/service';
import type { AgentTriggerEnvelope } from '~/agents/triggers/envelope';
import type { AgentTriggerFetch } from '~/agents/triggers/host';
import type { EventProjectRequest } from './project';
import type { Delivery, RouteDeps } from './route';
import type { SubscriptionHost } from './subject';
import type { WindowSettings } from './settings';
import type { Payload } from './fixtures.helper';
import type { Occurrence } from './catalog';
import {
  set,
  REPOSITORY_ID,
  INSTALLATION_ID,
  reviewSubmitted,
  pullRequestClosed,
  issueCommentCreated,
  reviewCommentCreated,
} from './fixtures.helper';
import { getConversationWriteContext, saveTurnConversation } from '~/conversations/save';
import { createSubscriptionHost, subscriptionSubject, RunRefusal } from './subject';
import { createAgentContinuationResolver } from '~/agents/triggers/continuation';
import { createTriggerExecutionContext } from '~/agents/authority/context';
import { createAgentTriggerService } from '~/agents/triggers/service';
import { SUBSCRIPTION_SOURCE } from '~/agents/authority/context';
import { __resetShutdownStateForTests } from '~/app/shutdown';
import { createDeadLetters } from '~/agents/triggers/dead';
import { createWatchContinueResolver } from './watch';
import { getMCPRequestContext } from '~/mcp/request';
import { placeRun } from '~/agents/authority/host';
import { asTurn } from '~/agents/chat/turn.helper';
import { describeEvent, toDetail } from './turn';
import { createRoute } from './route';
import { normalize } from './catalog';
import { itemKey } from './item';

/**
 * What becomes of a batch a subscription's window gathered once the engine dispatches it: the
 * run it is counted as, the watching conversation it continues, and the dead letter it leaves.
 * The trigger store, the engine, the trigger host, the watch resolver and the subscription
 * host are the real ones. Only the chat route is played here, by a function that does what
 * the route does with a trigger's request: answer that the generation started, then put the
 * run under its subscription.
 *
 * The date is held still, so a window closes when a test moves it on and never because a slow
 * host let its length pass between two events of a burst.
 */

const DB_SETUP_TIMEOUT_MS = 60_000;
const OWNER = new mongoose.Types.ObjectId().toString();
const AGENT = 'agent_root';
const REVIEW = 'github.pull_request_review.submitted';
const REVIEW_COMMENT = 'github.pull_request_review_comment.created';
const COMMENT = 'github.issue_comment.created';
const MINUTE = 60_000;
/** The window a burst is gathered over; `close` moves the held date on by its length. */
const WINDOW: WindowSettings = { defaultMs: 300, maxMs: MINUTE };
const WATCHING = 'convo_watching';

interface Row {
  _id: mongoose.Types.ObjectId;
  deliveryKey: string;
  status: string;
  attempts: number;
  availableAt: Date;
  batchRootId?: mongoose.Types.ObjectId;
  batchMemberIds?: mongoose.Types.ObjectId[];
  lastError?: { code?: string };
  envelope: AgentTriggerEnvelope;
}

/** A request the trigger host made to the chat route, as far as these tests read it. */
interface Sent {
  url: string;
  user: { id: string; tenantId?: string };
  body: {
    text: string;
    agent_id: string;
    clientRequestId: string;
    conversationId?: string;
    newConversationId?: string;
    parentMessageId?: string;
    agentTrigger?: { detail?: Told };
    agentEvent?: { detail?: Told };
  };
}

interface Told {
  text?: string;
  watch?: string;
  more?: Array<{ text?: string }>;
}

let server: MongoMemoryServer;
let subscriptions: Subscriptions;
let connections: Connections;
let watches: Watches;
let methods: ReturnType<typeof createMethods>;
let host: SubscriptionHost;
let service: AgentTriggerService | undefined;
/** Every request the trigger host made, in order. */
let sent: Sent[];
/** How the chat route answers a request; a test replaces it to refuse one. */
let answer: (request: Sent) => Response | undefined;
/** What became of each run the chat route tried to put under its subscription. */
let placed: Array<Promise<string>>;
let writeConversation: boolean;
let digests = 0;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/** Puts a request's run under its subscription, as the chat route does once it has answered. */
async function place(request: Sent, conversationId: string): Promise<string> {
  const req: EventProjectRequest & {
    user: Sent['user'];
    body: Sent['body'] & { conversationId: string };
  } = {
    user: request.user,
    ...asTurn({ triggered: true }),
    body: { ...request.body, conversationId },
  };
  try {
    await placeRun([subscriptionSubject(() => host)], {
      req,
      context: getMCPRequestContext(req),
      executionContext: createTriggerExecutionContext(req),
    });
    if (writeConversation) {
      await saveTurnConversation(methods, {
        req,
        ctx: getConversationWriteContext(req),
        conversationId,
        endpoint: 'agents',
        context: 'gathered event project regression',
      });
    }
    return 'placed';
  } catch (error) {
    if (error instanceof RunRefusal) return error.refusal;
    throw error;
  }
}

const chat: AgentTriggerFetch = async (url, init) => {
  const token = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '{}';
  const request: Sent = {
    url: String(url),
    user: JSON.parse(token) as Sent['user'],
    body: JSON.parse(String(init?.body)) as Sent['body'],
  };
  sent.push(request);
  const refused = answer(request);
  if (refused) return refused;
  const conversationId =
    request.body.conversationId ?? request.body.newConversationId ?? randomUUID();
  placed.push(place(request, conversationId));
  return json(200, {
    status: 'started',
    streamId: randomUUID(),
    conversationId,
    generationCreatedAt: Date.now(),
  });
};

/** Starts the trigger service over the real store, with the chat route played by `chat`. */
async function run(overrides: Partial<AgentTriggerServiceDeps> = {}): Promise<AgentTriggerService> {
  const started = createAgentTriggerService({
    methods: methods as ReturnType<typeof createMethods> & AgentTriggerDeliveryPersistence,
    fetch: chat,
    // The route reads who a trigger acts for from the token the host minted for it.
    mintToken: (principal) =>
      JSON.stringify({
        id: principal.userId,
        ...(principal.tenantId != null && { tenantId: principal.tenantId }),
      }),
    // The held date gives the engine nothing to claim until a test moves it, and the engine backs
    // off while it finds nothing. Capping the backoff keeps a date moved on seen within 20 ms,
    // however long the host took before the test moved it.
    deliveryOptions: { concurrency: 4, tickMs: 5, maxIdleTickMs: 20, retryBaseMs: 5 },
    ...overrides,
  });
  await started.initialize({ address: { address: '127.0.0.1', family: 'IPv4', port: 3080 } });
  service = started;
  return started;
}

const route = (running: AgentTriggerService) =>
  createRoute({
    match: subscriptions.match,
    enqueue: (envelope, options) => running.enqueue(envelope, options),
    access: async () => 'write',
    watches: {
      following: watches.following,
      subscription: (id) => runAsSystem(() => subscriptions.get(id)),
    },
  } satisfies RouteDeps);

/** The router as ingress wires it for a subscription that groups: claims and the join-only enqueue. */
const grouping = (running: AgentTriggerService, join = true, log?: RouteDeps['log']) =>
  createRoute({
    match: subscriptions.match,
    enqueue: (envelope, options) => running.enqueue(envelope, options),
    ...(join && { join: (envelope, options) => running.join(envelope, options) }),
    ...(log && { log }),
    access: async () => 'write',
    watches: {
      following: watches.following,
      subscription: (id) => runAsSystem(() => subscriptions.get(id)),
      claim: watches.claim,
      publish: watches.publish,
      release: watches.release,
    },
  } satisfies RouteDeps);

async function rows(): Promise<Row[]> {
  return mongoose.models.AgentTriggerDelivery.find({}).sort({ _id: 1 }).lean<Row[]>();
}

const SETTLED = new Set(['succeeded', 'dead']);

/**
 * Waits until every delivery in the store has ended, and returns them. A root is settled in
 * one write and the events gathered under it in the next, so the root alone is not waited on.
 * The date is held, so the wait is bounded on the clock that keeps running.
 */
async function ended(): Promise<Row[]> {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    const all = await rows();
    if (all.length > 0 && all.every((row) => SETTLED.has(row.status))) {
      await Promise.all(placed);
      return all;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('the queued deliveries did not end (is every window closed?)');
}

/** Gives the engine time to run anything it still would, which should be nothing. */
const idle = () => new Promise((resolve) => setTimeout(resolve, 150));

/**
 * Closes the window a burst is gathered over: the held date moves on by its length, so the batch
 * is due and the engine's next poll claims it.
 */
const close = () => jest.advanceTimersByTime(WINDOW.defaultMs);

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

const subscribe = (connection: Connection, overrides: Partial<Subscription> = {}) =>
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

function read(event: string, body: Payload): Occurrence[] {
  const outcome = normalize('github', event, body);
  if (!outcome.ok) throw new Error(`fixture did not read: ${JSON.stringify(outcome.error)}`);
  return outcome.value;
}

const at = (second: number) => `2025-11-18T10:00:${String(second).padStart(2, '0')}Z`;

function review(second: number): Occurrence[] {
  const body = reviewSubmitted();
  set(body, 'review.submitted_at', at(second));
  set(body, 'review.body', `review at ${second}`);
  return read('pull_request_review', body);
}

function comment(second: number): Occurrence[] {
  const body = issueCommentCreated();
  set(body, 'comment.created_at', at(second));
  set(body, 'comment.body', `comment at ${second}`);
  return read('issue_comment', body);
}

function note(second: number): Occurrence[] {
  const body = reviewCommentCreated();
  set(body, 'comment.created_at', at(second));
  set(body, 'comment.body', `note at ${second}`);
  return read('pull_request_review_comment', body);
}

/** Routes a review and two comments, each its own signed delivery, inside one window. */
async function burst(
  running: AgentTriggerService,
  connection: Delivery['connection'],
  second: number,
): Promise<string[]> {
  const send = (occurrences: Occurrence[]) =>
    route(running)({
      verified: { digest: (++digests).toString(16).padStart(64, '0') },
      occurrences,
      connection,
      window: WINDOW,
    });
  // The review first, so it is the batch's root; the comments then join it in either order.
  await send(review(second));
  await Promise.all([send(comment(second + 1)), send(note(second + 2))]);
  return [`review at ${second}`, `comment at ${second + 1}`, `note at ${second + 2}`];
}

/** The text of every event a request carried, sorted. */
function carried(request: Sent): string[] {
  const detail = request.body.agentTrigger?.detail ?? request.body.agentEvent?.detail;
  return [detail?.text, ...(detail?.more ?? []).map((event) => event.text)].map(String).sort();
}

/** The subscription runs on record, oldest first. */
async function recorded(): Promise<Array<{ deliveryKey: string; status: string }>> {
  return mongoose.models.ScheduleRun.find({ kind: 'subscription' })
    .sort({ _id: 1 })
    .select('deliveryKey status -_id')
    .lean<Array<{ deliveryKey: string; status: string }>>();
}

async function hourly(id: string): Promise<number | undefined> {
  const stored = await mongoose.models.AgentEventSubscription.findOne({ id })
    .select('usage')
    .lean<{ usage?: { runs: number } }>();
  return stored?.usage?.runs;
}

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  createModels(mongoose);
  methods = createMethods(mongoose);
  await methods.ensureAgentTriggerDeliveryIndexes();
  // The run record as the release that lets a subscription's runs be recorded leaves it: its
  // own indexes, without the two that cover every row.
  const runs = mongoose.models.ScheduleRun;
  await runs.createIndexes();
  for (const name of ['scheduleId_1_scheduledFor_1', 'scheduleId_1']) {
    if (await runs.collection.indexExists(name)) await runs.collection.dropIndex(name);
  }
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  // Only the date is held still: the driver, the engine and the waits below keep their real
  // timers. It starts in the present hour, because the store dates a record's expiry from it and
  // the database expires records by its own clock, and early in it, because the bursts move the
  // date on and a new hour starts a new count for the cap.
  jest.useFakeTimers({
    now: new Date().setUTCMinutes(10, 0, 0),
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
  subscriptions = createSubscriptions(mongoose);
  connections = createConnections(mongoose);
  watches = createWatches(mongoose);
  await Promise.all(
    [
      'AgentEventWatch',
      'AgentEventSubscription',
      'AgentEventConnection',
      'AgentEventLog',
      'AgentTriggerDelivery',
      'AgentTriggerLaneSequence',
      'ScheduleRun',
      'Message',
      'Conversation',
      'ChatProject',
    ].map((name) => mongoose.models[name]?.deleteMany({})),
  );
  sent = [];
  placed = [];
  writeConversation = false;
  answer = () => undefined;
  const unused = async (): Promise<never> => {
    throw new Error('not read by a run that calls no tool');
  };
  host = createSubscriptionHost({
    storage: createSubscriptionGrantStorage(mongoose),
    getSubscription: subscriptions.get,
    getConnection: connections.get,
    findUser: async (id) => ({ id, role: 'USER' }) as IUser,
    getRoleByName: async () =>
      ({
        permissions: {
          [PermissionTypes.AGENT_EVENTS]: { [Permissions.USE]: true },
          [PermissionTypes.PROJECTS]: { [Permissions.USE]: true },
        },
      }) as IRole,
    access: async () => 'ok',
    projects: methods,
    runs: createTriggerRuns(mongoose),
    usage: subscriptions,
    jobs: { getJobStore: () => ({ getJob: async () => null }) },
    enrollment: {
      // Only the deployment's own settings are read for a run's bounds.
      getAppConfig: async (options?: { baseOnly?: boolean }) =>
        options?.baseOnly ? ({} as AppConfig) : unused(),
      resolveGraphAccess: unused,
      getNodes: unused,
      getModelsConfig: unused,
      ensureConfigServers: unused,
      getServers: unused,
    },
  });
});

afterEach(async () => {
  await service?.stop();
  service = undefined;
  jest.useRealTimers();
  __resetShutdownStateForTests();
});

describe('the hourly cap', () => {
  it('counts a gathered burst as one run, and refuses the burst over the cap as one', async () => {
    const running = await run();
    const connection = await bind();
    const subscription = await subscribe(connection, { cap: { perHour: 2 } });

    // Six events in two bursts are two runs: both fit a cap of two.
    const first = await burst(running, connection, 1);
    close();
    await ended();
    expect(sent).toHaveLength(1);
    expect(carried(sent[0])).toEqual([...first].sort());
    expect(await hourly(subscription.id)).toBe(1);

    await burst(running, connection, 11);
    close();
    await ended();
    expect(sent).toHaveLength(2);
    expect(await Promise.all(placed)).toEqual(['placed', 'placed']);
    expect(await hourly(subscription.id)).toBe(2);

    // The third burst is one run too many: it is refused once, as one run.
    const third = await burst(running, connection, 21);
    close();
    const all = await ended();
    expect(sent).toHaveLength(3);
    expect(carried(sent[2])).toEqual([...third].sort());
    expect(await Promise.all(placed)).toEqual(['placed', 'placed', 'capped']);
    expect(await hourly(subscription.id)).toBe(2);

    // One record for each batch, under its root's delivery key: two runs and one skip.
    const roots = all.filter((row) => row.batchRootId == null);
    expect(roots).toHaveLength(3);
    expect(await recorded()).toEqual([
      { deliveryKey: roots[0].deliveryKey, status: 'started' },
      { deliveryKey: roots[1].deliveryKey, status: 'started' },
      { deliveryKey: roots[2].deliveryKey, status: 'skipped_cap' },
    ]);
    expect(sent.map((request) => request.body.clientRequestId)).toEqual(
      roots.map((row) => row.deliveryKey),
    );

    // Every event of the refused burst is settled with its root: none is left to run alone
    // later, when it would start a run of its own and be counted again.
    expect(all).toHaveLength(9);
    expect(all.map((row) => row.status)).toEqual(Array(9).fill('succeeded'));
    const refused = all.filter((row) => String(row.batchRootId) === String(roots[2]._id));
    expect(refused).toHaveLength(2);
    await idle();
    expect(sent).toHaveLength(3);
    expect(await recorded()).toHaveLength(3);
  });
});

describe('the first burst of a grouped conversation', () => {
  /** A review that starts the conversation, then two more events about the same pull request. */
  async function first(running: AgentTriggerService, connection: Connection, join = true) {
    const send = (occurrences: Occurrence[]) =>
      grouping(
        running,
        join,
      )({
        verified: { digest: (++digests).toString(16).padStart(64, '0') },
        occurrences,
        connection,
        window: WINDOW,
        watch: { ttlMs: MINUTE * 60 },
      });
    await send(review(1));
    await Promise.all([send(comment(2)), send(note(3))]);
  }

  it('arrives as the one turn that starts the conversation', async () => {
    const running = await run();
    const connection = await bind();
    await subscribe(connection, { group: { by: 'item' } });

    await first(running, connection);
    close();
    const all = await ended();

    // One request, the start, carrying every event of the burst; the other two rode along.
    expect(sent).toHaveLength(1);
    expect(carried(sent[0])).toEqual(['comment at 2', 'note at 3', 'review at 1']);
    const roots = all.filter((row) => row.batchRootId == null);
    expect(roots).toHaveLength(1);
    expect(all.every((row) => row.envelope.mode === 'fire')).toBe(true);
    // The start runs into the conversation its claim reserved.
    const [claim] = await mongoose.models.AgentEventWatch.find({}).lean<Watch[]>();
    const [root] = roots;
    expect(root.envelope.mode === 'fire' && root.envelope.run?.conversationId).toBe(
      claim.conversationId,
    );
    await idle();
    expect(sent).toHaveLength(1);
  });

  it.each(['single', 'repository'] as const)(
    'runs three dev merges once when gathering by %s',
    async (by) => {
      const running = await run();
      const connection = await bind();
      const project = await mongoose.models.ChatProject.create({ user: OWNER, name: 'Dev syncs' });
      const chatProjectId = project._id.toString();
      writeConversation = true;
      const subscription = await subscribe(connection, {
        chatProjectId,
        events: ['github.pull_request.closed'],
        group: { by },
        window: { ms: WINDOW.defaultMs, scope: 'group' },
        prompt: 'Sync after PRs {{number}}.',
        when: {
          match: 'all',
          rules: [
            { field: 'base', op: 'is', value: 'dev' },
            { field: 'outcome', op: 'is', value: 'merged' },
          ],
        },
      });
      const send = grouping(running, true, createEventLogs(mongoose));
      const merge = (number: number) => {
        const body = set(pullRequestClosed(), 'pull_request.number', number);
        set(body, 'pull_request.base.ref', 'dev');
        set(body, 'pull_request.closed_at', at(number - 40));
        return send({
          verified: { digest: number.toString(16).padStart(64, '0') },
          occurrences: read('pull_request', body),
          connection,
          window: WINDOW,
          watch: { ttlMs: MINUTE * 60 },
        });
      };
      for (const number of [41, 42, 43]) {
        expect((await merge(number)).enqueued).toBe(1);
      }
      close();
      const all = await ended();
      expect(await merge(42)).toMatchObject({ enqueued: 0, duplicates: 1 });
      expect(all).toHaveLength(3);
      expect(all.filter((row) => row.batchRootId == null)).toHaveLength(1);
      expect(sent).toHaveLength(1);
      expect(await recorded()).toHaveLength(1);
      expect(await hourly(subscription.id)).toBe(1);
      expect(await Promise.all(placed)).toEqual(['placed']);
      expect(await methods.getConvo(OWNER, sent[0].body.newConversationId!)).toMatchObject({
        chatProjectId,
      });
      expect(sent[0].body.text).toBe('Sync after PRs 41, 42, 43.');
      const detail = toDetail(sent[0].body.agentTrigger?.detail);
      const block = describeEvent({
        event: { type: 'github.pull_request.closed', occurredAt: at(0) },
        detail,
      });
      expect(block).toContain('sent about several items');
      const data = JSON.parse(block!.split('Event data (JSON):\n')[1]);
      expect(
        data.events.map((event: { pull_request: number }) => event.pull_request).sort(),
      ).toEqual([41, 42, 43]);
      expect(data.events).toEqual(
        Array(3).fill(
          expect.objectContaining({
            repository: 'example-org/widgets',
            state: 'merged',
          }),
        ),
      );
    },
  );

  it('continues the conversation in a turn of its own where the join-only enqueue is absent', async () => {
    const running = await run();
    const connection = await bind();
    await subscribe(connection, { group: { by: 'item' } });

    await first(running, connection, false);
    close();
    await ended();

    // The start alone, then the two later events gathered into one turn that continues it. They
    // run on lanes of their own, and the resolver that holds a continuation until its
    // conversation has a reply is not wired here, so either request can reach the chat route
    // first: each is told by its kind, not by its place in `sent`.
    expect(sent).toHaveLength(2);
    const starts = sent.filter((request) => request.body.agentTrigger != null);
    const turns = sent.filter((request) => request.body.agentEvent != null);
    expect(starts.map(carried)).toEqual([['review at 1']]);
    expect(turns.map(carried)).toEqual([['comment at 2', 'note at 3']]);
    const [claim] = await mongoose.models.AgentEventWatch.find({}).lean<Watch[]>();
    expect(starts[0].body.newConversationId).toBe(claim.conversationId);
    expect(turns[0].body.conversationId).toBe(claim.conversationId);
  });
});

describe('a batch that continues a watching conversation', () => {
  const ITEM = itemKey({ provider: 'github', kind: 'pr', repo: REPOSITORY_ID, number: 42 });
  let reads: {
    watch: jest.Mock<ReturnType<Watches['get']>, Parameters<Watches['get']>>;
    subscription: jest.Mock<ReturnType<Subscriptions['get']>, Parameters<Subscriptions['get']>>;
    messages: jest.Mock;
  };

  /** How the conversation's generation reads when a turn asks whether it is still answering. */
  type Answering = NonNullable<
    Parameters<typeof createWatchContinueResolver>[0]['getGenerationJob']
  >;

  /** The service with the watch resolver wired as production wires it. */
  function watching(answering: Answering = async () => null): Promise<AgentTriggerService> {
    // Real reads; the mocks only count them.
    reads = {
      watch: jest.fn(watches.get),
      subscription: jest.fn(subscriptions.get),
      messages: jest.fn(methods.getMessages),
    };
    return run({
      prepareContinue: createAgentContinuationResolver({
        eventActor: async () => {
          throw new Error('a watched event is not a bound one');
        },
        internalSources: new Map(),
        sources: new Map([
          [
            SUBSCRIPTION_SOURCE,
            createWatchContinueResolver({
              watches: { get: reads.watch, remove: watches.remove },
              subscriptions: { get: reads.subscription },
              getMessages: reads.messages,
              getGenerationJob: answering,
              giveUp: async () => {},
            }),
          ],
        ]),
      }),
    });
  }

  async function follow(subscription: Subscription): Promise<Watch> {
    const added = await watches.add(
      OWNER,
      {
        conversationId: WATCHING,
        agentId: subscription.agentId,
        subscription: subscription.id,
        connection: subscription.connection,
        item: ITEM,
        label: 'example-org/widgets#42',
      },
      { max: 5, ttlMs: 24 * 60 * MINUTE },
    );
    if (!added.ok) throw new Error('watch was not added');
    return added.value;
  }

  const reply = (messageId: string, minute: number) =>
    mongoose.models.Message.create({
      messageId,
      conversationId: WATCHING,
      user: OWNER,
      isCreatedByUser: false,
      text: 'Done.',
      createdAt: new Date(Date.UTC(2025, 10, 18, 9, minute)),
    });

  it('runs as one turn below the latest reply, with one read of the watch and its subscription', async () => {
    const running = await watching();
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true });
    const watch = await follow(subscription);
    await reply('reply-1', 1);

    const events = await burst(running, connection, 1);
    // A reply written while the window is open: the parent is chosen when the turn runs.
    await reply('reply-2', 2);
    close();
    const all = await ended();

    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request.url).toContain('/api/agents/');
    expect(request.body).toMatchObject({
      text: subscription.prompt,
      agent_id: AGENT,
      conversationId: WATCHING,
      parentMessageId: 'reply-2',
    });
    expect(request.body.agentEvent?.detail).toMatchObject({
      watch: watch.id,
      subscriptionRevision: subscription.revision,
    });
    expect(carried(request)).toEqual([...events].sort());
    const [root] = all.filter((row) => row.batchRootId == null);
    expect(request.body.clientRequestId).toBe(root.deliveryKey);

    // Once for the batch, not once for each event in it.
    expect(reads.watch).toHaveBeenCalledTimes(1);
    expect(reads.watch).toHaveBeenCalledWith(watch.id, OWNER);
    expect(reads.subscription).toHaveBeenCalledTimes(1);
    expect(reads.subscription).toHaveBeenCalledWith(subscription.id, OWNER);
    expect(reads.messages).toHaveBeenCalledTimes(1);

    expect(all.map((row) => row.status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
    await idle();
    expect(sent).toHaveLength(1);
  });

  it('waits while the conversation is still answering, then runs once, whole', async () => {
    // The earlier turn is still being answered when the window closes, and for a while after.
    let busy = true;
    const answering = jest.fn<ReturnType<Answering>, Parameters<Answering>>(async () =>
      busy ? { status: 'running' } : null,
    );
    const running = await watching(answering);
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true });
    const watch = await follow(subscription);
    await reply('reply-1', 1);

    const events = await burst(running, connection, 1);
    // The window closes, the batch's turn is asked for, and it is put off.
    close();
    const deadline = performance.now() + 10_000;
    while (answering.mock.calls.length === 0 && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await idle();
    expect(answering).toHaveBeenCalledTimes(1);
    expect(answering).toHaveBeenCalledWith(WATCHING);

    // Put off whole: nothing was sent, no event ended or ran by itself, and no attempt is spent.
    expect(sent).toHaveLength(0);
    const waiting = await rows();
    expect(waiting).toHaveLength(3);
    const [held] = waiting.filter((row) => row.batchRootId == null);
    expect(waiting.filter((row) => row.batchRootId != null)).toHaveLength(2);
    expect(waiting.some((row) => SETTLED.has(row.status))).toBe(false);
    expect(held.attempts).toBe(0);
    expect(held.status).toBe('pending');
    // It is put off to a later date, which the date held here has not reached.
    expect(held.availableAt.getTime()).toBeGreaterThan(Date.now());

    // The earlier turn ends and its reply is written: once the date reaches the moment the
    // batch was put off until, it runs below that reply.
    await reply('reply-2', 2);
    busy = false;
    jest.setSystemTime(held.availableAt);
    const all = await ended();

    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request.body).toMatchObject({
      conversationId: WATCHING,
      parentMessageId: 'reply-2',
    });
    expect(request.body.agentEvent?.detail?.watch).toBe(watch.id);
    expect(carried(request)).toEqual([...events].sort());
    expect(request.body.clientRequestId).toBe(held.deliveryKey);
    expect(all.map((row) => row.status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
    // Asked again once it was due, and the turn it then ran cost the one attempt.
    expect(answering).toHaveBeenCalledTimes(2);
    expect(all.find((row) => row.batchRootId == null)?.attempts).toBe(1);
    await idle();
    expect(sent).toHaveLength(1);
  });

  /** How a gathered batch ends when its turn is refused for good while the window is open. */
  async function refusedBy(change: (subscription: Subscription, watch: Watch) => Promise<unknown>) {
    const running = await watching();
    const connection = await bind();
    const subscription = await subscribe(connection, { watch: true });
    const watch = await follow(subscription);
    await reply('reply-1', 1);
    await burst(running, connection, 1);
    await change(subscription, watch);
    close();
    const all = await ended();
    await idle();
    const [root, ...members] = await rows();
    expect(all).toHaveLength(3);
    return { root, members };
  }

  it.each([
    [
      'WATCH_GONE',
      'the watch was stopped',
      (_subscription: Subscription, watch: Watch) => watches.remove(watch.id, OWNER),
    ],
    [
      'WATCH_STALE',
      'the subscription prompt changed',
      (subscription: Subscription) =>
        subscriptions.update(subscription.id, OWNER, { prompt: 'New instructions.' }),
    ],
    [
      'WATCH_NOT_ALLOWED',
      'the subscription stopped allowing watches',
      (subscription: Subscription) =>
        subscriptions.update(subscription.id, OWNER, { watch: false }),
    ],
  ])(
    'ends as %s, root and gathered events together, when %s before it ran',
    async (code, _when, change) => {
      const { root, members } = await refusedBy(change);
      // Nothing reached the conversation, and nothing is tried again.
      expect(sent).toEqual([]);
      expect(root).toMatchObject({ status: 'dead', attempts: 1, lastError: { code } });
      expect(root.batchMemberIds).toHaveLength(2);
      // The gathered events end with their root: none stays behind to run as a turn of its own.
      expect(members.map((row) => row.status)).toEqual(['dead', 'dead']);
      expect(members.every((row) => String(row.batchRootId) === String(root._id))).toBe(true);
      // One dead letter stands for the batch.
      const letters = createDeadLetters({
        methods,
        requeue: (...args) => service!.requeue(...args),
      });
      const page = await letters.list(undefined, { limit: 10, offset: 0 });
      expect(page.letters.map((letter) => letter.id)).toEqual([String(root._id)]);
      expect(page.letters[0].code).toBe(code);
    },
  );
});

describe('a gathered batch that became a dead letter', () => {
  it('keeps its events with the root, and a requeue runs each of them once', async () => {
    const running = await run();
    const connection = await bind();
    const subscription = await subscribe(connection);
    const letters = createDeadLetters({
      methods,
      requeue: (...args) => running.requeue(...args),
    });

    // The chat route refuses the turn outright, before any run exists.
    answer = () => json(400, { error: { code: 'BAD_REQUEST', message: 'refused' } });
    const events = await burst(running, connection, 1);
    close();
    await ended();
    const [root, ...members] = await rows();
    expect(sent).toHaveLength(1);
    expect(carried(sent[0])).toEqual([...events].sort());
    expect(root).toMatchObject({ status: 'dead', attempts: 1 });
    expect(members.map((row) => [row.status, String(row.batchRootId)])).toEqual([
      ['dead', String(root._id)],
      ['dead', String(root._id)],
    ]);
    expect(await recorded()).toEqual([]);

    // One letter for the batch; its gathered events are not letters of their own.
    const page = await letters.list(undefined, { limit: 10, offset: 0 });
    expect(page.total).toBe(1);
    expect(page.letters[0]).toMatchObject({
      id: String(root._id),
      deliveryKey: root.deliveryKey,
      source: SUBSCRIPTION_SOURCE,
      requeueable: true,
    });
    // A gathered event cannot be revived apart from its root.
    await expect(letters.requeue(undefined, String(members[0]._id))).resolves.toEqual({
      ok: false,
      error: { code: 'conflict' },
    });

    answer = () => undefined;
    await expect(letters.requeue(undefined, String(root._id))).resolves.toEqual({ ok: true });
    const all = await ended();
    await idle();

    // One more request, for the whole batch again, under the same delivery key.
    expect(sent).toHaveLength(2);
    expect(carried(sent[1])).toEqual([...events].sort());
    expect(sent[1].body.clientRequestId).toBe(root.deliveryKey);
    expect(await Promise.all(placed)).toEqual(['placed']);
    expect(await recorded()).toEqual([{ deliveryKey: root.deliveryKey, status: 'started' }]);
    expect(await hourly(subscription.id)).toBe(1);
    expect(all.map((row) => row.status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
    expect((await letters.list(undefined, { limit: 10, offset: 0 })).total).toBe(0);
    // Nothing is left to revive, so nothing can run a second time.
    await expect(letters.requeue(undefined, String(root._id))).resolves.toEqual({
      ok: false,
      error: { code: 'conflict' },
    });
  });
});
