import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { Run, Constants } from '@librechat/agents';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  mcpToolItem,
  Permissions,
  PermissionTypes,
  Constants as ClientConstants,
  FileSources,
  AgentCapabilities,
  MAX_RUN_GRANT_ITEMS,
  DEFAULT_RUN_GRANT_LIFETIME_HOURS,
} from 'librechat-data-provider';
import {
  logger,
  runAsSystem,
  createModels,
  createMethods,
  tenantStorage,
  createTriggerRuns,
  createWatches,
  createEventStops,
  createEventLogs,
  createConnections,
  createSubscriptions,
  createSubscriptionGrantStorage,
} from '@librechat/data-schemas';
import type {
  AgentGraphAccessContext,
  SubscriptionGrantStorage,
  Subscriptions,
  Connections,
  AppConfig,
  IRole,
  IUser,
} from '@librechat/data-schemas';
import type {
  RunGrant,
  RunGrantView,
  Subscription,
  SubscriptionIdentity,
} from 'librechat-data-provider';
import type { AgentTriggerDeliveryPersistence } from '~/agents/triggers/service';
import type { ExecutionContext, SavedRun } from '~/agents/authority/context';
import type { SubscriptionHost, SubscriptionInput } from './subject';
import type { MCPToolsSnapshot } from '~/mcp/connection';
import type { AgentAccess } from '~/schedules/access';
import type { EventRow } from '~/agents/host/context';
import type { EventProjectRequest } from './project';
import type { EventSettings } from './settings';
import type { ReplyResult } from './provider';
import type { ReceiveDeps } from './receive';
import {
  restoreExecutionContext,
  createTriggerExecutionContext,
  SUBSCRIPTION_SOURCE,
  MANUAL_SUBSCRIPTION_EVENT,
  getSourceKey,
} from '~/agents/authority/context';
import {
  WORKSPACE,
  SECRET,
  ISSUE,
  COMMENT,
  issueCreated,
  agentSession,
  sessionCreated,
  sessionPrompted,
  signed as sign,
} from './linear/fixtures.helper';
import {
  createAgentTriggerEnvelope,
  getAgentTriggerIdempotencyKey,
  parseAgentTriggerEnvelope,
} from '~/agents/triggers/envelope';
import {
  awaitsReply,
  createAnswerReader,
  createReplySources,
  FAILED_REPLY,
  STOPPED_REPLY,
} from './reply';
import {
  AgentTriggerExecutionError,
  createAgentTriggerExecutionHost,
} from '~/agents/triggers/host';
import { createSubscriptionHost, subscriptionSubject, RunRefusal, runReason } from './subject';
import { logGenerationResumeFailure, logGenerationStartFailure } from '~/stream/admission';
import { createManualActivity, createManualCapSettlement, manualEnvelope } from './manual';
import { getConversationWriteContext, saveTurnConversation } from '~/conversations/save';
import { grantExecution, narrowGrantedTools } from '~/agents/authority/execution';
import { createAgentTriggerIngressHandlers } from '~/agents/triggers/ingress';
import { resolveConversationCodeEnvironmentDecision } from '~/code/decision';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { resolveRunPause, waitsUnattended } from '~/agents/authority/pause';
import { eventSettings, MAX_BODY_BYTES, WATCH_DEFAULTS } from './settings';
import { prepareAgentTriggerDelivery } from '~/agents/triggers/delivery';
import { exemptTriggerFromUserLimiter } from '~/agents/authority/limits';
import { createAgentTriggerService } from '~/agents/triggers/service';
import { scheduleSubject } from '~/schedules/authorization/subject';
import { createResumeSettler } from '~/agents/authority/settle';
import { RunGrantPolicyError } from '~/agents/authority/policy';
import { __resetShutdownStateForTests } from '~/app/shutdown';
import { createSkillLister } from '~/agents/authority/groups';
import { createRunPolicy } from '~/agents/authority/run';
import { createRunSecrets } from '~/agents/host/secret';
import { createSubscriptionHandlers } from './handlers';
import { readChatTurnState } from '~/agents/chat/state';
import { RUN_ANSWER_PATH } from '~/agents/host/answer';
import { withRunTicket } from '~/agents/host/context';
import { createWatchContinueResolver } from './watch';
import { getMCPRequestContext } from '~/mcp/request';
import { canPersistEventFireError } from './project';
import { placeRun } from '~/agents/authority/host';
import { asTurn } from '~/agents/chat/turn.helper';
import { keySubject } from '~/apiKeys/grants';
import { createProviders } from './providers';
import { createSafeUser } from '~/utils/env';
import { createReceive } from './receive';
import { createRun } from '~/agents/run';
import { createCancel } from './cancel';
import { LIMITS } from './occurrence';

// Use the real encrypted credential store with a fixture key.
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ||= 'c'.repeat(64);
  return jest.requireActual('@librechat/data-schemas');
});

const DB_SETUP_TIMEOUT_MS = 60_000;
const NOW = 1_800_000_000_000;
const OWNER = new mongoose.Types.ObjectId().toString();
const OTHER = new mongoose.Types.ObjectId().toString();
const AGENT = 'agent_root';
const TOOLS = ['web_search', 'execute_code', 'query_mcp_warehouse', Constants.SUBAGENT];

let server: MongoMemoryServer;
let subscriptions: Subscriptions;
let connections: Connections;
let storage: SubscriptionGrantStorage;
let host: SubscriptionHost;
let access: jest.Mock<Promise<AgentAccess>, [string, IUser]>;
let findUser: jest.Mock<Promise<IUser | null>, [string]>;
/** The generation job store, by conversation: each run's own generation, as the server creates it. */
let jobStore: Map<string, { status: string; createdAt: number }>;
let getAppConfig: jest.Mock<Promise<AppConfig | undefined>, [{ baseOnly?: boolean }?]>;
let connectionId: string;

const unused = async (): Promise<never> => {
  throw new Error('not read by a run that calls no tool');
};

type HostDeps = Parameters<typeof createSubscriptionHost>[0];

/** A role that may subscribe agents to events, and nothing more. */
const subscriber = { [PermissionTypes.AGENT_EVENTS]: { [Permissions.USE]: true } };

/** The host over the real stores, with nothing of the owner's configuration readable. */
const build = (overrides: Partial<HostDeps> = {}): SubscriptionHost =>
  createSubscriptionHost({
    storage,
    getSubscription: subscriptions.get,
    getConnection: connections.get,
    findUser,
    getRoleByName: async () => ({ permissions: subscriber }) as IRole,
    access,
    runs: createTriggerRuns(mongoose),
    usage: subscriptions,
    jobs: { getJobStore: () => ({ getJob: async (id: string) => jobStore.get(id) ?? null }) },
    enrollment: {
      getAppConfig,
      resolveGraphAccess: unused,
      getNodes: unused,
      getModelsConfig: unused,
      ensureConfigServers: unused,
      getServers: unused,
    },
    ...overrides,
  });

type TriggerRequest = NonNullable<Parameters<typeof createTriggerExecutionContext>[0]> & {
  user: { id: string; tenantId?: string };
};

/**
 * Holds the date until the test ends, for deliveries that have to fall in one clock hour: a new
 * hour starts a new count for the cap. Timers stay real, because the database needs them.
 */
function holdDate(): void {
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
}

afterEach(() => jest.useRealTimers());

/** The request the trigger host makes for a delivery a subscription matched. */
let deliveries = 0;

function delivery(
  subscriptionId: string | undefined,
  {
    user = { id: OWNER } as TriggerRequest['user'],
    agentId = AGENT as unknown,
    key = `trigger_delivery_${++deliveries}`,
  } = {},
): TriggerRequest {
  return {
    user,
    ...asTurn({ triggered: true }),
    body: {
      agent_id: agentId,
      clientRequestId: key,
      conversationId: `conversation-${key}`,
      agentTrigger: {
        version: 1,
        event: {
          id: 'gh-delivery-1',
          type: 'github.check_suite.completed',
          occurredAt: NOW,
          source: { type: SUBSCRIPTION_SOURCE, id: subscriptionId },
        },
      },
    },
  };
}

function inputFor(
  req: TriggerRequest,
  executionContext = createTriggerExecutionContext(req),
  overrides: Partial<SubscriptionInput> = {},
): SubscriptionInput {
  return { req, context: getMCPRequestContext(req), executionContext, ...overrides };
}

const place = (input: SubscriptionInput): Promise<void> =>
  placeRun([subscriptionSubject(() => host)], input);

/** The reason a refused run was refused with, or `placed`. */
async function outcome(input: SubscriptionInput): Promise<string> {
  try {
    await place(input);
    return 'placed';
  } catch (error) {
    if (error instanceof RunGrantPolicyError) return error.failure.reason;
    throw error;
  }
}

const draft = {
  agentId: AGENT,
  events: ['github.check_suite.completed'],
  target: 'new' as const,
  prompt: 'Read the result.',
  actors: 'write' as const,
  bots: false,
  enabled: true,
};

const made = (owner = OWNER, overrides: Partial<Subscription> = {}): Promise<Subscription> =>
  subscriptions.create(owner, { ...draft, connection: connectionId, ...overrides });

const identityOf = (subscription: Subscription): SubscriptionIdentity => ({
  subscriptionId: subscription.id,
  ownerId: subscription.user,
  tenantId: subscription.tenantId ?? null,
  agentId: subscription.agentId,
  invocationMode: 'delegated',
});

async function grant(
  subscription: Subscription,
  what: Pick<RunGrant<SubscriptionIdentity>, 'everything' | 'tools'>,
): Promise<void> {
  const committed = await storage.confirmRunGrant({
    identity: identityOf(subscription),
    expectedConfigRevision: subscription.revision,
    expectedRevision: null,
    enrollment: {
      version: 1,
      scheduleRevision: subscription.revision,
      revision: 'grant-1',
      consents: [],
      grantedAtMs: NOW - 1000,
      absoluteExpiresAtMs: Date.now() + 3_600_000,
      ...what,
    },
  });
  if (!committed) throw new Error('grant was not stored');
}

beforeAll(async () => {
  server = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  // The indexes the schema declares: neither of the two earlier releases held every row by, so
  // a subscription's runs can be put on record. The tests of a collection that has them build them.
  await mongoose.models.ScheduleRun.createIndexes();
}, DB_SETUP_TIMEOUT_MS);

describe('signed Linear Stop before run admission', () => {
  const stamp = Date.now();
  const time = (minutes = 0) => new Date(stamp + minutes * 60_000).toISOString();
  const at = time();
  const signed = (payload: ReturnType<typeof sessionCreated>) =>
    sign({ ...payload, webhookTimestamp: stamp });
  const created = () => sessionCreated({ createdAt: time(-10) });
  const settings: EventSettings = {
    limits: LIMITS,
    maxBodyBytes: MAX_BODY_BYTES,
    linear: { secret: SECRET, toleranceMs: 60_000, timeoutMs: 1000, paused: 1, accessTtlMs: 1000 },
    github: null,
    webhook: null,
    watch: WATCH_DEFAULTS,
    window: { defaultMs: 500, maxMs: 1000 },
    keepMs: 24 * 60 * 60_000,
  };

  async function setup(by?: 'item' | 'single' | 'repository') {
    const connection = await connections.bind({
      provider: 'linear',
      installation: WORKSPACE,
      account: { id: WORKSPACE, name: 'Example' },
      createdBy: OWNER,
    });
    if (!connection.ok) throw new Error('Connection was not bound');
    const subscription = await made(OWNER, {
      connection: connection.value.id,
      actors: 'any',
      events: ['linear.agent_session.created', 'linear.agent_session.prompted'],
      ...(by && { group: { by }, ...(by !== 'item' && { window: { scope: 'group', ms: 500 } }) }),
    });
    const methods = createMethods(mongoose);
    const receipts = createEventStops(mongoose);
    const watches = createWatches(mongoose);
    const now = Date.now();
    const runs = createTriggerRuns(mongoose);
    const cancel = createCancel({
      receipts,
      subjects: subscriptions.stopSubjects,
      runs,
      queued: methods.listAgentEventItemDeliveries,
      jobs: { getJob: unused, abortJob: unused },
      stop: {} as never,
      getAppConfig: unused,
    });
    const enqueue = jest.fn<ReturnType<ReceiveDeps['enqueue']>, Parameters<ReceiveDeps['enqueue']>>(
      async (envelope, options) => {
        const { delivery, replayed } = await methods.enqueueAgentTriggerDelivery(
          prepareAgentTriggerDelivery(envelope, options),
        );
        return { ...delivery, status: 'pending', replayed };
      },
    );
    const options: ReceiveDeps = {
      connections,
      providers: createProviders({ fetch: unused, now: () => stamp }),
      now: () => now,
      match: subscriptions.match,
      enqueue,
      cancel,
      stops: receipts,
      ...(by && { watches: { ...watches, subscription: subscriptions.get } }),
    };
    const receive = createReceive(options);
    const replica = createReceive({ ...options, stops: createEventStops(mongoose) });
    const take = jest.spyOn(subscriptions, 'take');
    host = build({ stops: createEventStops(mongoose), runs });

    async function claim(workerId: string) {
      const at = new Date();
      const lease = await methods.claimNextAgentTriggerDelivery({
        workerId,
        claimToken: `${workerId}-claim`,
        now: at,
        leaseUntil: new Date(at.getTime() + 60_000),
      });
      if (lease == null) throw new Error('Expected a queued delivery');
      return lease;
    }

    async function admit(workerId: string) {
      const lease = await claim(workerId);
      const envelope = parseAgentTriggerEnvelope(lease.envelope);
      const req = delivery(subscription.id, { key: lease.deliveryKey });
      if (req.body == null) throw new Error('Expected a trigger request body');
      if (envelope.mode === 'fire' && envelope.run?.conversationId != null)
        req.body.conversationId = envelope.run.conversationId;
      req.body.agentTrigger = {
        version: 1,
        event: envelope.event,
        detail: envelope.event.payload,
      };
      jobStore.set(String(req.body.conversationId), { status: 'running', createdAt: Date.now() });
      const result = place(inputFor(req));
      const read = () =>
        runs.get(
          {
            subject: { kind: 'subscription', id: subscription.id },
            delivery: { key: lease.deliveryKey, event: envelope.event },
          },
          ['status', 'error', 'conversationId'],
        );
      const release = () =>
        methods.releaseAgentTriggerDelivery({
          id: lease.id,
          workerId,
          claimToken: lease.claimToken,
          availableAt: new Date(),
        });
      return { result, read, release };
    }

    return { receive, replica, enqueue, take, admit, claim, methods, runs, receipts, watches };
  }

  it('acknowledges late deliveries and redeliveries without queueing them or extending the cutoff', async () => {
    const { receive, replica, enqueue, admit } = await setup();
    const stop = signed(sessionPrompted({ signal: 'stop', createdAt: at }));
    const older = signed(created());
    await expect(receive(settings, 'linear', stop)).resolves.toMatchObject({
      body: { code: 'stopped' },
    });
    await expect(replica(settings, 'linear', older)).resolves.toMatchObject({
      body: { code: 'stopped' },
    });
    await expect(receive(settings, 'linear', older)).resolves.toMatchObject({
      body: { code: 'stopped' },
    });
    expect(enqueue).not.toHaveBeenCalled();

    await expect(
      replica(
        settings,
        'linear',
        signed(
          sessionPrompted({
            signal: 'stop',
            createdAt: time(2),
          }),
        ),
      ),
    ).resolves.toMatchObject({ body: { code: 'stopped' } });
    const newer = signed(
      sessionPrompted({
        id: 'e3a1b2c4-5d6f-4a7b-8c9d-0e1f2a3b4c5e',
        createdAt: time(1),
      }),
    );
    await expect(replica(settings, 'linear', newer)).resolves.toMatchObject({
      body: { enqueued: 1 },
    });
    expect(enqueue.mock.calls[0][1]).not.toHaveProperty('window');
    const run = await admit('first-worker');
    await expect(run.result).resolves.toBeUndefined();
    await expect(run.read()).resolves.toMatchObject({ status: 'started' });
  });

  it.each([
    ['edited', { prompt: 'Do more.' }, 'changed', 'started'],
    ['edited', { prompt: 'Do more.' }, 'changed', 'followed'],
    ['switched off', { enabled: false }, 'binding_mismatch', 'started'],
  ] as const)(
    'puts a session event on record and answers it when its trigger was %s while it was queued',
    async (_what, patch, reason, turn) => {
      const { receive, enqueue, runs, receipts, methods } = await setup();
      await receive(settings, 'linear', signed(created()));
      const envelope = enqueue.mock.calls[0][0];
      if (envelope.mode !== 'fire') throw new Error('Expected a fire');
      const post = jest.fn(async () => ({ ok: true }) as const);
      host = build({
        stops: receipts,
        runs,
        generation: {
          getEpoch: async () => 0,
          getJob: async () => undefined,
          getConvo: methods.getConvo,
        },
        reply: {
          answer: async () => '',
          source: async () => ({ admit: () => null, reply: { awaits: () => true, post } }) as never,
          awaits: () => true,
        },
      });
      const id = envelope.event.source.id;
      expect((await subscriptions.update(id, OWNER, patch)).ok).toBe(true);
      const key = getAgentTriggerIdempotencyKey(envelope);
      const req = delivery(id, { key });
      req.body!.agentTrigger = {
        event: envelope.event,
        detail: envelope.event.payload,
        metadata: envelope.run?.metadata,
      };
      if (turn === 'followed') {
        const detail = envelope.event.payload;
        req.body!.agentEvent = { ...envelope.event, detail } as never;
        req.body!.agentTrigger = undefined;
      }
      const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse(at));
      try {
        await expect(
          host.fenceGeneration(req, createTriggerExecutionContext(req), 'chat'),
        ).rejects.toMatchObject({ refusal: reason });
      } finally {
        now.mockRestore();
      }
      expect(await mongoose.models.ScheduleRun.findOne({ deliveryKey: key }).lean()).toMatchObject({
        status: 'refused',
        error: reason,
      });
      for (let i = 0; i < 100 && post.mock.calls.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(post).toHaveBeenCalledTimes(1);
    },
  );

  it('refuses a delivery written after Stop swept the queue, including a redelivered claim', async () => {
    const { receive, replica, enqueue, take, admit } = await setup();
    const write = enqueue.getMockImplementation()!;
    const stop = signed(sessionPrompted({ signal: 'stop', createdAt: at }));
    enqueue.mockImplementationOnce(async (...args) => {
      await expect(replica(settings, 'linear', stop)).resolves.toMatchObject({
        body: { code: 'stopped' },
      });
      return write(...args);
    });
    await expect(receive(settings, 'linear', signed(created()))).resolves.toMatchObject({
      body: { enqueued: 1 },
    });
    const first = await admit('first-worker');
    await expect(first.result).rejects.toMatchObject({ refusal: 'stopped' });
    await expect(first.read()).resolves.toMatchObject({ status: 'refused', error: 'stopped' });
    await expect(first.release()).resolves.toBe(true);
    const retry = await admit('another-worker');
    await expect(retry.result).rejects.toMatchObject({ refusal: 'duplicate' });
    expect(take).not.toHaveBeenCalled();
    await expect(
      replica(settings, 'linear', signed(created())).then((result) => result.body.code),
    ).resolves.toBe('stopped');
  });

  it.each(['item', 'single', 'repository'] as const)(
    'recovers a %s grouped chat behind a stale signed continuation',
    async (by) => {
      const { receive, replica, enqueue, take, admit, claim, methods, runs, receipts, watches } =
        await setup(by);
      const write = enqueue.getMockImplementation()!;
      const send = (body: ReturnType<typeof sessionPrompted>) =>
        replica(settings, 'linear', signed(body));
      const older = sessionPrompted({
        id: 'e3a1b2c4-5d6f-4a7b-8c9d-0e1f2a3b4c5e',
        createdAt: time(-1),
      });
      const newer = sessionPrompted(
        { id: 'e3a1b2c4-5d6f-4a7b-8c9d-0e1f2a3b4c5f', createdAt: time(1) },
        by === 'item'
          ? {}
          : { agentSession: agentSession({ id: '9460cc6e-d726-4200-a600-5532f9cbf03a' }) },
      );
      enqueue.mockImplementationOnce(async (...args) => {
        enqueue.mockImplementationOnce(async (...continuation) => {
          expect((await send(sessionPrompted({ signal: 'stop', createdAt: at }))).body.code).toBe(
            'stopped',
          );
          return write(...continuation);
        });
        expect((await send(older)).body.enqueued).toBe(1);
        expect((await send(newer)).body.enqueued).toBe(1);
        return write(...args);
      });
      expect((await receive(settings, 'linear', signed(created()))).body.enqueued).toBe(1);
      const [watch] = await mongoose.models.AgentEventWatch.find({}).lean();
      expect(watch).toMatchObject({
        origin: expect.any(String),
        conversationId: expect.any(String),
      });
      const conversation = () => methods.getConvo(OWNER, watch.conversationId);
      expect(await conversation()).toBeNull();

      host = build({
        stops: receipts,
        runs,
        generation: {
          getEpoch: async (id) => jobStore.get(id)?.createdAt ?? 0,
          getJob: async (id) => jobStore.get(id),
          getConvo: methods.getConvo,
        },
      });
      const fetch = jest.fn(async (_url: string | URL, options?: RequestInit) => {
        const body = JSON.parse(String(options?.body));
        const req = delivery(undefined);
        expect(body).toMatchObject({
          newConversationId: watch.conversationId,
          agentTrigger: { event: { occurredAt: Date.parse(time(1)) } },
        });
        expect(body).not.toHaveProperty('conversationId');
        req.body = { ...body, conversationId: watch.conversationId };
        await expect(
          host.fenceGeneration(req, createTriggerExecutionContext(req), watch.conversationId),
        ).resolves.toMatchObject({
          expectedPredecessorCreatedAt: 0,
          rejectActivePredecessor: true,
        });
        jobStore.set(watch.conversationId, { status: 'running', createdAt: Date.now() });
        await place(inputFor(req));
        await mongoose.models.Conversation.create({
          conversationId: watch.conversationId,
          user: OWNER,
          endpoint: body.endpoint,
        });
        return Response.json({
          status: 'started',
          streamId: watch.conversationId,
          conversationId: watch.conversationId,
        });
      });
      const dispatch = createAgentTriggerExecutionHost({
        getBaseUrl: () => 'http://127.0.0.1:3080',
        mintToken: () => 'test-token',
        fetch,
        prepareContinue: createWatchContinueResolver({
          watches,
          subscriptions,
          getMessages: methods.getMessages,
          getGenerationJob: async (id) => jobStore.get(id),
          giveUp: (...args) => host.giveUp(...args),
          recovery: {
            runs,
            getDelivery: methods.getAgentTriggerDelivery,
            stops: receipts,
            getConvo: methods.getConvo,
            getEpoch: async (id) => jobStore.get(id)?.createdAt ?? 0,
          },
        }),
      }).dispatch;
      const stale = await claim('stale');
      expect(stale.envelope).toMatchObject({
        mode: 'continue',
        target: { conversationId: watch.conversationId },
      });
      const discarded = await dispatch(stale.envelope);
      expect(discarded).toMatchObject({ status: 'settled' });
      expect(fetch).not.toHaveBeenCalled();
      const attempt = await methods.beginAgentTriggerDeliveryAttempt({
        id: stale.id,
        workerId: 'stale',
        claimToken: stale.claimToken,
        now: new Date(),
      });
      if (attempt == null) throw new Error('Expected a delivery attempt');
      await expect(
        methods.completeAgentTriggerDelivery({
          id: stale.id,
          workerId: 'stale',
          claimToken: stale.claimToken,
          attempt,
          result: discarded,
          settledAt: new Date(),
        }),
      ).resolves.toBe(true);

      const prompt = await claim('newer');
      const first = await admit('first');
      await expect(first.result).rejects.toMatchObject({ refusal: 'stopped' });
      await expect(first.read()).resolves.toMatchObject({ status: 'refused', error: 'stopped' });
      expect(await conversation()).toBeNull();
      expect(take).not.toHaveBeenCalled();
      const stoppedFilter = { error: 'stopped', deliveryKey: { $ne: stale.deliveryKey } };
      const stopped = await mongoose.models.ScheduleRun.findOne(stoppedFilter).lean();
      expect(stopped).toMatchObject({ stopItem: expect.stringMatching(/^linear:session:/) });
      expect(stopped).not.toHaveProperty('reply');
      // A rolling upgrade can leave the old run without stopItem. For broad
      // groups only the exact retained origin delivery can supply that identity.
      if (by === 'repository') {
        await mongoose.models.ScheduleRun.updateOne(stoppedFilter, { $unset: { stopItem: 1 } });
      }
      jobStore.delete(watch.conversationId);
      await expect(dispatch(prompt.envelope)).resolves.toMatchObject({
        mode: 'continue',
        status: 'started',
        conversationId: watch.conversationId,
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(take).toHaveBeenCalledTimes(1);
      expect(await conversation()).toMatchObject({ conversationId: watch.conversationId });
      expect(await watches.get(watch.id, OWNER)).toMatchObject({
        conversationId: watch.conversationId,
      });
      // What the Stop covered is on record, so it is not listed as waiting, and answers nobody.
      const dropped = await mongoose.models.ScheduleRun.findOne({
        deliveryKey: stale.deliveryKey,
      }).lean();
      expect(dropped).toMatchObject({ status: 'refused', error: 'stopped' });
      expect(dropped).not.toHaveProperty('reply');
    },
  );

  it('keeps a newer generation when the original signed fire is delayed or requeued after TTL', async () => {
    const { receive, replica, enqueue, methods, runs, receipts } = await setup('single');
    const write = enqueue.getMockImplementation()!;
    enqueue.mockImplementationOnce(async (...args) => {
      await replica(settings, 'linear', signed(sessionPrompted({ signal: 'stop', createdAt: at })));
      return write(...args);
    });
    await receive(settings, 'linear', signed(created()));
    const old = enqueue.mock.calls[0][0];
    if (old.mode !== 'fire' || old.run?.conversationId == null)
      throw new Error('Expected reserved fire');
    const id = old.run.conversationId;
    const store = new InMemoryJobStore();
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse(at));
    try {
      host = build({
        stops: receipts,
        runs,
        generation: {
          getEpoch: (id) => store.getGenerationEpoch(id),
          getJob: async (id) => {
            const job = await store.getJob(id);
            return job == null
              ? null
              : {
                  ...job,
                  metadata: { idempotencyClientRequestId: job.idempotencyClientRequestId },
                };
          },
          getConvo: methods.getConvo,
        },
      });
      const req = delivery(old.event.source.id, { key: getAgentTriggerIdempotencyKey(old) });
      req.body!.agentTrigger = {
        event: old.event,
        detail: old.event.payload,
        metadata: old.run.metadata,
      };
      const fence = () => host.fenceGeneration(req, createTriggerExecutionContext(req), id);
      await expect(fence()).rejects.toMatchObject({ refusal: 'stopped' });
      const newer = await store.createJob(id, OWNER, id);
      await expect(fence()).rejects.toMatchObject({ refusal: 'duplicate' });
      // A missing historical run is not permission to replace current work.
      await mongoose.models.ScheduleRun.deleteMany({});
      await expect(fence()).rejects.toMatchObject({ refusal: 'stopped' });
      expect((await store.getJob(id))?.createdAt).toBe(newer.createdAt);

      await mongoose.models.ScheduleRun.deleteMany({});
      await mongoose.models.AgentEventStop.deleteMany({});
      now.mockReturnValue(Date.parse(at) + 26 * 60 * 60_000);
      await expect(fence()).rejects.toMatchObject({ code: 'GENERATION_ADMISSION_EXPIRED' });
      expect((await store.getJob(id))?.createdAt).toBe(newer.createdAt);
    } finally {
      now.mockRestore();
      await store.destroy();
    }
  });
});

const LEGACY = [
  { key: { scheduleId: 1, scheduledFor: 1 }, name: 'scheduleId_1_scheduledFor_1', unique: true },
  {
    key: { scheduleId: 1 },
    name: 'scheduleId_1',
    unique: true,
    partialFilterExpression: { status: 'started' },
  },
] as const;

async function legacy(present: boolean): Promise<void> {
  const collection = mongoose.models.ScheduleRun.collection;
  const names = new Set((await collection.indexes()).map((index) => index.name));
  for (const { key, ...options } of LEGACY) {
    if (present && !names.has(options.name)) await collection.createIndex(key, options);
    if (!present && names.has(options.name)) await collection.dropIndex(options.name);
  }
}

/**
 * Leaves the record able to hold a subscription's row, or not: a subscription's write waits for
 * the schedule-only index `active`, and drops nothing while it is unbuilt.
 */
async function ready(yes: boolean): Promise<void> {
  const ScheduleRun = mongoose.models.ScheduleRun;
  if (yes) await ScheduleRun.createIndexes();
  else await ScheduleRun.collection.dropIndex('active');
}

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  subscriptions = createSubscriptions(mongoose);
  connections = createConnections(mongoose);
  storage = createSubscriptionGrantStorage(mongoose);
  await mongoose.models.AgentEventSubscription.deleteMany({});
  await mongoose.models.AgentEventConnection.deleteMany({});
  await mongoose.models.ScheduleRun.deleteMany({});
  await mongoose.models.AgentEventStop?.deleteMany({});
  await mongoose.models.AgentEventWatch?.deleteMany({});
  await mongoose.models.AgentTriggerDelivery.deleteMany({});
  const bound = await connections.bind({
    provider: 'github',
    installation: '4242',
    account: { id: '99', name: 'acme' },
    createdBy: OWNER,
  });
  if (!bound.ok) throw new Error('connection was not bound');
  connectionId = bound.value.id;
  access = jest.fn<Promise<AgentAccess>, [string, IUser]>(async () => 'ok');
  findUser = jest.fn(async (id: string) => ({ id, role: 'USER' }) as IUser);
  // The deployment's own settings are read for a run's bounds; nothing of the owner's is.
  jobStore = new Map();
  getAppConfig = jest.fn(async (options?: { baseOnly?: boolean }) =>
    options?.baseOnly ? ({} as AppConfig) : unused(),
  );
  host = build();
});

describe('manual subscription intent', () => {
  const config = (): AppConfig => ({
    config: {},
    fileStrategy: FileSources.local,
    imageOutputType: 'png',
    endpoints: { agents: { events: { enabled: true, manualRuns: true, maxPerUser: 0 } } },
  });

  beforeEach(() => {
    getAppConfig.mockImplementation(async () => config());
  });

  const fire = (subscription: Subscription, revision = subscription.revision, key?: string) => {
    const req = delivery(subscription.id, { key });
    const trigger = req.body?.agentTrigger as { event: { type: string }; metadata?: object };
    trigger.event.type = MANUAL_SUBSCRIPTION_EVENT;
    trigger.metadata = { revision };
    const conversation = String(req.body?.conversationId);
    jobStore.set(conversation, { status: 'running', createdAt: Date.now() });
    return req;
  };

  const usage = async (subscription: Subscription) => {
    const row = await mongoose.models.AgentEventSubscription.collection.findOne({
      id: subscription.id,
    });
    return row?.usage?.runs;
  };

  it('accepts only the owner’s live, context-free revision; queues no provider payload despite a zero creation cap', async () => {
    const subscription = await made();
    const methods = createMethods(mongoose);
    await runAsSystem(() => methods.ensureAgentTriggerDeliveryIndexes());
    const handlers = createSubscriptionHandlers({
      subscriptions,
      connections,
      access,
      getAppConfig,
      visible: async () => new Set(),
      grants: () => host.service,
      grantStates: host.grantStates,
      manual: {
        checkManualGrant: host.checkManualGrant,
        enqueue: async (envelope, options) => {
          const draft = prepareAgentTriggerDelivery(envelope, options);
          const { delivery, replayed } = await runAsSystem(() =>
            methods.enqueueAgentTriggerDelivery(draft),
          );
          return {
            id: delivery.id,
            deliveryKey: delivery.deliveryKey,
            availableAt: delivery.availableAt,
            replayed,
            status: 'pending',
          };
        },
      },
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, {
        user: { id: req.get('x-owner') ?? OWNER, tenantId: req.get('x-tenant') },
      });
      next();
    });
    app.post('/:id/run', handlers.run as express.RequestHandler);
    const post = (id = subscription.id) => request(app).post(`/${id}/run`);
    const body = { expectedRevision: subscription.revision };
    await post().set('x-owner', OTHER).send(body).expect(404);
    await post().set('x-tenant', 'other-tenant').send(body).expect(404);
    await post()
      .send({ ...body, payload: {} })
      .expect(400);
    await post()
      .send({ expectedRevision: subscription.revision + 1 })
      .expect(409);
    await post().send(body).expect(403, { code: 'subscription_grant_required' });
    await grant(subscription, { everything: true });
    access.mockResolvedValueOnce('forbidden');
    await post().send(body).expect(403, { code: 'agent_unavailable' });
    const ineligible = await made(OWNER, { prompt: 'Review {{repo}}' });
    await post(ineligible.id).send({ expectedRevision: ineligible.revision }).expect(409);
    const count: string[] = [];
    const now = performance.now();
    mongoose.set('debug', (collection: string, operation: string) =>
      count.push(`${collection}.${operation}`),
    );
    let accepted;
    try {
      accepted = await post().send(body).expect(202);
    } finally {
      mongoose.set('debug', false);
    }
    if (process.env.MEASURE_MANUAL_EVENT === '1')
      process.stdout.write(
        `manual ingress: ${(performance.now() - now).toFixed(1)}ms; ${count.join(', ')}\n`,
      );
    const saved = await methods.getAgentTriggerDelivery(accepted.body.key);
    expect(saved?.requiredWorkerCapability).toBe('subscription_manual_v2');
    expect(saved?.envelope).toMatchObject({
      mode: 'fire',
      input: subscription.prompt,
      event: { type: MANUAL_SUBSCRIPTION_EVENT },
      run: { metadata: { revision: subscription.revision } },
    });
    expect(parseAgentTriggerEnvelope(saved?.envelope).event).not.toHaveProperty('payload');
    const claim = {
      workerId: 'worker',
      claimToken: 'claim',
      now: new Date(),
      leaseUntil: new Date(Date.now() + 60_000),
    };
    expect(await methods.claimNextAgentTriggerDelivery(claim)).toBeNull();
    expect(
      await methods.claimNextAgentTriggerDelivery({
        ...claim,
        workerCapabilities: ['subscription_manual_v1'],
      }),
    ).toBeNull();
    expect(
      await methods.claimNextAgentTriggerDelivery({
        ...claim,
        workerCapabilities: ['subscription_manual_v2'],
      }),
    ).toMatchObject({ deliveryKey: accepted.body.key });
    expect(await usage(subscription)).toBeUndefined();
  });

  it('attaches the current grant before reserving and debits a replay only once; records a capped delivery', async () => {
    holdDate();
    const subscription = await made(OWNER, { cap: { perHour: 1 } });
    const req = fire(subscription);
    expect(exemptTriggerFromUserLimiter(req)).toBe(false);
    expect(
      createTriggerExecutionContext({ ...req, ...asTurn({ triggered: false }, req) }),
    ).toBeUndefined();
    await expect(place(inputFor(req))).rejects.toMatchObject({ refusal: 'consent_missing' });
    expect(await usage(subscription)).toBeUndefined();
    await grant(subscription, { everything: true });
    const count: string[] = [];
    const now = performance.now();
    mongoose.set('debug', (collection: string, operation: string) =>
      count.push(`${collection}.${operation}`),
    );
    try {
      await place(inputFor(req));
    } finally {
      mongoose.set('debug', false);
    }
    if (process.env.MEASURE_MANUAL_EVENT === '1')
      process.stdout.write(
        `manual admission: ${(performance.now() - now).toFixed(1)}ms; ${count.join(', ')}\n`,
      );
    const next = fire(subscription);
    await expect(place(inputFor(req))).rejects.toMatchObject({ refusal: 'duplicate' });
    await expect(place(inputFor(next))).rejects.toMatchObject({ refusal: 'capped' });
    expect(await usage(subscription)).toBe(1);
    const runs = await createTriggerRuns(mongoose).recent(
      { subject: { kind: 'subscription', id: subscription.id }, owner: OWNER, tenantId: null },
      10,
    );
    expect(runs.map((row) => row.status).sort()).toEqual(['skipped_cap', 'started']);
    expect(runs.every((row) => row.reply == null)).toBe(true);
    // A host without the settlement dependency cannot mark the cap as projected.
    expect(
      await mongoose.models.ScheduleRun.exists({
        deliveryKey: next.body?.clientRequestId,
        status: 'skipped_cap',
        bookkept: false,
      }),
    ).not.toBeNull();
  });

  it.each([
    { capped: true, first: true, status: 'started', interleave: false },
    { capped: true, first: false, status: 'started', interleave: false },
    { capped: true, first: true, status: 'resumed', interleave: false },
    { capped: true, first: false, status: 'resumed', interleave: false },
    { capped: true, first: true, status: 'settled', interleave: false },
    { capped: true, first: false, status: 'settled', interleave: false },
    { capped: true, first: false, status: 'settled', interleave: true },
    { capped: true, first: true, status: 'skipped_balance', interleave: false },
    { capped: false, first: true, status: 'resumed', interleave: false },
  ])(
    'records manual delivery and log ($status, capped: $capped, transport first: $first, interleaved: $interleave)',
    async ({ capped, first, status, interleave }) => {
      holdDate();
      const subscription = await made(OWNER, { cap: { perHour: 1 } });
      await grant(subscription, { everything: true });
      if (capped) await place(inputFor(fire(subscription)));
      const methods = createMethods(mongoose);
      await runAsSystem(() => methods.ensureAgentTriggerDeliveryIndexes());
      const envelope = manualEnvelope(subscription);
      const draft = prepareAgentTriggerDelivery(envelope, {
        requiredWorkerCapability: 'subscription_manual_v2',
      });
      const log = createEventLogs(mongoose);
      const record = createManualActivity({
        getSubscription: subscriptions.get,
        getAppConfig,
        record: log.recordManual,
      });
      host = build({
        settleManualCap: createManualCapSettlement({
          delivery: methods.settleManualSubscriptionCap,
          log: log.settle,
        }),
      });
      const { delivery } = await methods.enqueueAgentTriggerDelivery(draft);
      await record(envelope);
      const req = fire(subscription, subscription.revision, draft.deliveryKey);
      const now = new Date();
      const fence = { workerId: 'worker', claimToken: 'capped' };
      expect(
        await methods.claimNextAgentTriggerDelivery({
          ...fence,
          now,
          leaseUntil: new Date(+now + 60_000),
          workerCapabilities: ['subscription_manual_v2'],
        }),
      ).toMatchObject({ deliveryKey: draft.deliveryKey });
      const attempt = await methods.beginAgentTriggerDeliveryAttempt({
        ...fence,
        id: delivery.id,
        now,
      });
      if (attempt == null) throw new Error('Delivery attempt was not started');
      const conversationId = req.body?.conversationId;
      const result = {
        mode: 'fire',
        status,
        ...(status !== 'skipped_balance' && { conversationId }),
        ...((status === 'started' || status === 'resumed') && { streamId: conversationId }),
      };
      const run = { deliveryKey: draft.deliveryKey };
      const bookkept = () => mongoose.models.ScheduleRun.exists({ ...run, bookkept: true });
      const complete = () =>
        methods.completeAgentTriggerDelivery({
          ...fence,
          id: delivery.id,
          attempt,
          result,
          settledAt: now,
        });
      if (first) await expect(complete()).resolves.toBe(true);
      if (interleave) {
        // Complete after the cap update misses, before its fallback read sees the row.
        const collection = mongoose.models.AgentTriggerDelivery.collection;
        const update = collection.updateOne.bind(collection);
        jest.spyOn(collection, 'updateOne').mockImplementationOnce(async (...args) => {
          const result = await update(...args);
          await complete();
          return result;
        });
      }
      const handlers = createSubscriptionHandlers({
        subscriptions,
        connections,
        access,
        grants: () => host.service,
        grantStates: host.grantStates,
        receipts: methods.getManualSubscriptionReceipts,
        visible: async () => new Set(),
      });
      const app = express();
      app.use((req, _res, next) => {
        Object.assign(req, { user: { id: OWNER } });
        next();
      });
      app.get('/:id/runs/:key', handlers.receipt as express.RequestHandler);
      const read = () => request(app).get(`/${subscription.id}/runs/${draft.deliveryKey}`);
      await read().expect(200, { status: status === 'skipped_balance' ? status : 'pending' });
      if (capped) {
        await expect(place(inputFor(req))).rejects.toMatchObject({ refusal: 'capped' });
        await read().expect(200, { status: 'skipped_cap' });
        await expect(methods.getConvo(OWNER, String(conversationId))).resolves.toBeNull();
        expect((await bookkept()) != null).toBe(first);
        if (interleave) {
          expect(await methods.getAgentTriggerDelivery(draft.deliveryKey)).toMatchObject({
            status: 'succeeded',
            result,
          });
        }
      } else {
        await place(inputFor(req));
        await mongoose.models.Conversation.create({
          conversationId,
          user: OWNER,
          endpoint: 'agents',
        });
        await read().expect(200, { status: 'admitted', conversationId });
      }
      if (!first) {
        if (!interleave) await expect(complete()).resolves.toBe(true);
        await mongoose.models.ScheduleRun.updateOne(run, {
          $set: { settledAt: new Date(Date.now() - 31 * 60_000) },
        });
        await expect(runAsSystem(() => host.reconcile())).resolves.toBe(1);
        expect(await bookkept()).not.toBeNull();
        await expect(runAsSystem(() => host.reconcile())).resolves.toBe(0);
      }
      await expect(place(inputFor(req))).rejects.toMatchObject({ refusal: 'duplicate' });
      await record(envelope);
      expect(await usage(subscription)).toBe(1);
      const saved = await methods.getAgentTriggerDelivery(draft.deliveryKey);
      expect(saved).toMatchObject({ status: 'succeeded', attempts: 1 });
      expect(saved?.result).toEqual(
        capped && status !== 'skipped_balance' ? { mode: 'fire', status: 'skipped_cap' } : result,
      );
      expect(await log.list({ subscription: subscription.id }, { limit: 10 })).toMatchObject([
        {
          outcome: capped ? 'skipped' : 'queued',
          delivery: draft.deliveryKey,
          type: MANUAL_SUBSCRIPTION_EVENT,
        },
      ]);
    },
  );

  it('shares the webhook hourly allowance and does not overspend under concurrent manual admissions', async () => {
    holdDate();
    const subscription = await made(OWNER, { cap: { perHour: 2 } });
    await grant(subscription, { everything: true });
    const webhook = delivery(subscription.id);
    const before = performance.now();
    await place(inputFor(webhook));
    const ordinaryMs = performance.now() - before;
    const start = performance.now();
    const attempts = await Promise.all([0, 1, 2].map(() => outcome(inputFor(fire(subscription)))));
    if (process.env.MEASURE_MANUAL_EVENT === '1')
      process.stdout.write(
        `webhook admission: ${ordinaryMs.toFixed(1)}ms; three concurrent manual admissions: ${(performance.now() - start).toFixed(1)}ms\n`,
      );
    expect(attempts.sort()).toEqual(['binding_mismatch', 'binding_mismatch', 'placed']);
    expect(await usage(subscription)).toBe(2);
  });

  it('rejects an expired grant before writing a run', async () => {
    const subscription = await made();
    await grant(subscription, { everything: true });
    await mongoose.models.AgentEventSubscription.collection.updateOne(
      { id: subscription.id },
      { $set: { 'grant.absoluteExpiresAtMs': Date.now() - 1 } },
    );
    await expect(place(inputFor(fire(subscription)))).rejects.toMatchObject({
      refusal: 'consent_expired',
    });
    expect(await usage(subscription)).toBeUndefined();
    expect(await mongoose.models.ScheduleRun.countDocuments()).toBe(0);
  });

  it('does not debit when revoked between the grant read and the quota write', async () => {
    const subscription = await made();
    await grant(subscription, { everything: true });
    const runs = createTriggerRuns(mongoose);
    const reserve = runs.reserve;
    jest.spyOn(runs, 'reserve').mockImplementation(async (...args) => {
      await storage.revokeRunGrant(identityOf(subscription), 'grant-1');
      return reserve(...args);
    });
    host = build({ runs });
    await expect(place(inputFor(fire(subscription)))).rejects.toMatchObject({
      refusal: 'binding_mismatch',
    });
    expect(await usage(subscription)).toBeUndefined();
  });

  it('refuses edited and disabled revisions and records an out-of-balance skip without debit', async () => {
    const subscription = await made();
    await grant(subscription, { everything: true });
    host = build({ isOutOfBalance: async () => true });
    const envelope = manualEnvelope(subscription);
    if (envelope.mode !== 'fire') throw new Error('Expected manual fire');
    const skip = { idempotencyKey: 'manual_balance' };
    expect(await host.skipForBalance(envelope, skip)).toBe(true);
    expect(await usage(subscription)).toBeUndefined();
    await subscriptions.update(subscription.id, OWNER, { enabled: false });
    expect(await host.skipForBalance(envelope, { idempotencyKey: 'manual_disabled' })).toBe(false);
    await expect(place(inputFor(fire(subscription)))).rejects.toMatchObject({
      refusal: 'binding_mismatch',
    });
    await subscriptions.update(subscription.id, OWNER, { enabled: true });
    await expect(place(inputFor(fire(subscription)))).rejects.toMatchObject({
      refusal: 'binding_mismatch',
    });
    expect(await usage(subscription)).toBeUndefined();
  });
});

describe('project admission for event chats', () => {
  type Fire = TriggerRequest & EventProjectRequest;
  const versioned = (subscription: Subscription, revision?: number): Fire => {
    const req = delivery(subscription.id);
    if (revision !== undefined)
      Object.assign(req.body?.agentTrigger as object, { metadata: { revision } });
    return req;
  };
  const methods = () => createMethods(mongoose);
  const setup = async () => {
    const deps = methods();
    const project = await mongoose.models.ChatProject.create({
      user: OWNER,
      name: 'Event project',
    });
    host = build({ projects: deps });
    const subscription = await made(OWNER, { chatProjectId: project._id.toString() });
    return { subscription, project, deps };
  };

  const write = (req: Fire, deps: ReturnType<typeof methods>) =>
    saveTurnConversation(deps, {
      req,
      ctx: getConversationWriteContext(req),
      conversationId: req.body?.conversationId as string,
      endpoint: 'agents',
      // A fallback without parsed endpoint options must also preserve membership.
      context: 'event project regression',
    });

  it('files the first real conversation at the admitted project and rechecks deletion at insert', async () => {
    const { subscription, project, deps } = await setup();
    const first = versioned(subscription, subscription.revision);
    const second = versioned(subscription, subscription.revision);
    await place(inputFor(first));
    await place(inputFor(second));
    expect((await write(first, deps)).conversation).toMatchObject({
      chatProjectId: project._id.toString(),
    });
    await deps.deleteChatProject(OWNER, project._id.toString());
    await expect(write(second, deps)).rejects.toThrow('Project context unavailable');
    expect(await deps.getConvo(OWNER, second.body?.conversationId as string)).toBeNull();
  });

  it('does not persist a new chat if the automation is edited after admission', async () => {
    const { subscription, deps } = await setup();
    const req = versioned(subscription, subscription.revision);
    await place(inputFor(req));
    expect((await subscriptions.update(subscription.id, OWNER, { chatProjectId: null })).ok).toBe(
      true,
    );
    await expect(write(req, deps)).rejects.toThrow('Project context unavailable');
    expect(await deps.getConvo(OWNER, req.body?.conversationId as string)).toBeNull();
  });

  it('does not file an unscoped fire if a project is selected after admission', async () => {
    const { project, deps } = await setup();
    const subscription = await made();
    const req = versioned(subscription, subscription.revision);
    await place(inputFor(req));
    expect(
      (
        await subscriptions.update(subscription.id, OWNER, {
          chatProjectId: project._id.toString(),
        })
      ).ok,
    ).toBe(true);
    await expect(write(req, deps)).rejects.toThrow('Event automation changed');
    expect(await deps.getConvo(OWNER, req.body?.conversationId as string)).toBeNull();
  });

  it('does not persist a new chat if its owner changes tenant after admission', async () => {
    const { subscription, deps } = await setup();
    const req = versioned(subscription, subscription.revision);
    await place(inputFor(req));
    findUser.mockResolvedValueOnce({ id: OWNER, role: 'USER', tenantId: 'other' } as IUser);
    await expect(write(req, deps)).rejects.toThrow('Project context unavailable');
    expect(await deps.getConvo(OWNER, req.body?.conversationId as string)).toBeNull();
  });

  it('refuses a deleted project before the turn runs', async () => {
    const { subscription, project, deps } = await setup();
    await deps.deleteChatProject(OWNER, project._id.toString());
    const req = versioned(subscription, subscription.revision);
    await expect(place(inputFor(req))).rejects.toMatchObject({ refusal: 'project_unavailable' });
    expect(readChatTurnState(req).project).toBeUndefined();
    expect(canPersistEventFireError(req)).toBe(false);
    expect(canPersistEventFireError({ ...req, ...asTurn({ triggered: false }, req) })).toBe(true);
  });

  it('refuses a stale fire after clearing the project and preserves legacy unscoped fires', async () => {
    const { subscription } = await setup();
    await expect(place(inputFor(versioned(subscription)))).rejects.toMatchObject({
      refusal: 'binding_mismatch',
    });
    const cleared = await subscriptions.update(subscription.id, OWNER, { chatProjectId: null });
    expect(cleared.ok).toBe(true);
    await expect(
      place(inputFor(versioned(subscription, subscription.revision))),
    ).rejects.toMatchObject({ refusal: 'changed' });
    const legacy = versioned(subscription);
    await expect(place(inputFor(legacy))).resolves.toBeUndefined();
    expect(readChatTurnState(legacy).project?.id).toBeNull();
  });

  it('does not redirect an existing group chat or a followed conversation', async () => {
    const { subscription, project, deps } = await setup();
    const req = versioned(subscription, subscription.revision - 1);
    await deps.saveConvo(
      { userId: OWNER },
      {
        conversationId: req.body?.conversationId as string,
        codeEnvironmentMode: 'without_attached',
      },
    );
    await deps.deleteChatProject(OWNER, project._id.toString());
    await expect(place(inputFor(req))).resolves.toBeUndefined();
    expect(req.resolvedConversation).toMatchObject({ codeEnvironmentMode: 'without_attached' });
    expect(req.chatProjectContext).toBeNull();
    expect(readChatTurnState(req).project).toBeUndefined();
    const follow = versioned(subscription);
    const trigger = follow.body?.agentTrigger as { event: object };
    Object.assign(follow.body ?? {}, { agentEvent: { ...trigger.event }, agentTrigger: undefined });
    await expect(place(inputFor(follow))).resolves.toBeUndefined();
    expect(readChatTurnState(follow).project).toBeUndefined();
  });
});

describe('the context of a delivery a subscription matched', () => {
  it('names the subscription as the subject and is never attended', () => {
    const context = createTriggerExecutionContext(delivery('sub_1'));
    expect(context).toEqual({
      principal: { userId: OWNER },
      agentId: AGENT,
      source: {
        type: 'trigger',
        subject: { kind: 'subscription', id: 'sub_1' },
        delivery: {
          key: expect.stringMatching(/^trigger_delivery_/),
          event: { id: 'gh-delivery-1', type: 'github.check_suite.completed', occurredAt: NOW },
        },
        manual: false,
        resumed: false,
      },
      unattended: true,
    });
    expect(getSourceKey(context)).toBeUndefined();
  });

  it.each([undefined, '', '   ', 7])('refuses one that does not say which (%p)', (id) => {
    expect(() => createTriggerExecutionContext(delivery(id as string | undefined))).toThrow(
      'names a subscription as its source without identifying it',
    );
  });

  it('refuses one with no event to identify the delivery by', () => {
    const req = delivery('sub_1');
    Object.assign((req.body?.agentTrigger as { event: object }).event, { id: undefined });
    expect(() => createTriggerExecutionContext(req)).toThrow('without identifying it');
  });

  it('is not attended on a resume or on the turn that reports its background work', () => {
    const saved: SavedRun = {
      userId: OWNER,
      agent_id: AGENT,
      trigger: createTriggerExecutionContext(delivery('sub_1'))!.source as SavedRun['trigger'],
    };
    const resumed = restoreExecutionContext({ user: { id: OWNER } }, saved);
    expect(resumed).toMatchObject({
      source: { subject: { kind: 'subscription', id: 'sub_1' }, resumed: true },
      unattended: true,
    });
    const reporting = createTriggerExecutionContext({
      user: { id: OWNER },
      ...asTurn({ triggered: true }),
      body: {
        agent_id: 'descendant',
        conversationId: 'conversation',
        clientRequestId: 'trigger_wakeup',
        agentEvent: { id: 'wake-1', type: 'task.completed', occurredAt: NOW },
        agentCompletion: {
          version: 1,
          sourceId: 'subagent-completion',
          trigger: {
            subject: { kind: 'subscription', id: 'sub_1' },
            origin: { agentId: AGENT },
          },
        },
      },
    });
    expect(reporting).toMatchObject({
      agentId: AGENT,
      source: { subject: { kind: 'subscription', id: 'sub_1' }, origin: { agentId: AGENT } },
      unattended: true,
    });
  });

  it('shares that with a run an API key posted, not with one the server made for itself', () => {
    const key = delivery('key_1');
    Object.assign((key.body?.agentTrigger as { event: { source: object } }).event.source, {
      type: 'remote_api_key',
    });
    expect(createTriggerExecutionContext(key)).toMatchObject({
      source: { subject: { kind: 'key', id: 'key_1' } },
      unattended: true,
    });
    const own = delivery('queued');
    Object.assign((own.body?.agentTrigger as { event: { source: object } }).event.source, {
      type: 'internal',
    });
    const context = createTriggerExecutionContext(own);
    expect(context?.unattended).toBe(false);
    expect(context?.source).not.toHaveProperty('subject');
  });
});

describe('who may say a delivery is a subscription', () => {
  it('is not a caller of the public event route, which stamps the key on every delivery', async () => {
    const enqueue = jest.fn(async () => ({
      id: 'stored',
      deliveryKey: `trigger_${'a'.repeat(64)}`,
      status: 'pending' as const,
      availableAt: new Date(NOW),
      replayed: false,
    }));
    const handlers = createAgentTriggerIngressHandlers({
      enqueue,
      getDeliveryStatus: jest.fn(async () => null),
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { user: { id: OWNER }, apiKeyId: 'key_caller' });
      next();
    });
    app.post('/events', handlers.enqueueEvent);
    const response = await request(app)
      .post('/events')
      .set('Idempotency-Key', 'delivery-1')
      .send({
        mode: 'fire',
        event: {
          id: 'event-1',
          type: 'github.check_suite.completed',
          occurredAt: NOW,
          source: { id: 'sub_victim', type: SUBSCRIPTION_SOURCE },
        },
        target: { agentId: AGENT },
        input: 'Run as the subscription.',
      });
    expect(response.status).toBe(202);
    const [[envelope]] = enqueue.mock.calls as unknown as [[{ event: { source: unknown } }]];
    expect(envelope.event.source).toEqual({ id: 'key_caller', type: 'remote_api_key' });
    // And what the trigger host then requests runs for the key, not for a subscription.
    const req = delivery('sub_victim');
    Object.assign((req.body?.agentTrigger as { event: object }).event, {
      source: envelope.event.source,
    });
    expect(createTriggerExecutionContext(req)?.source).toMatchObject({
      subject: { kind: 'key', id: 'key_caller' },
    });
  });

  it('is claimed by the subscription adapter alone', () => {
    const input = inputFor(delivery('sub_1'));
    const none = () => {
      throw new Error('not built for a request it does not claim');
    };
    expect(subscriptionSubject(none).claims(input)).toBe(true);
    expect(keySubject(none).claims(input)).toBe(false);
    expect(scheduleSubject(none).claims(input as never)).toBe(false);
  });

  it.each([
    ['a schedule', 'schedule'],
    ['an API key', 'key'],
  ] as const)('does not claim a run that acts for %s', (_name, kind) => {
    const context = createTriggerExecutionContext(delivery('sub_1'))!;
    const executionContext = {
      ...context,
      source: { ...context.source, subject: { kind, id: 'sub_1' } },
    } as ExecutionContext;
    const none = () => {
      throw new Error('not built for a request it does not claim');
    };
    expect(subscriptionSubject(none).claims(inputFor(delivery('sub_1'), executionContext))).toBe(
      false,
    );
  });

  it('does not claim an interactive request or a remote API run', () => {
    const none = () => {
      throw new Error('not built for a request it does not claim');
    };
    const adapter = subscriptionSubject(none);
    expect(adapter.claims({ req: {} })).toBe(false);
    expect(
      adapter.claims({
        req: {},
        executionContext: {
          principal: { userId: OWNER },
          source: { type: 'remote_api', protocol: 'responses', background: false },
          unattended: true,
        } as ExecutionContext,
      }),
    ).toBe(false);
  });
});

describe('a subscription with no grant', () => {
  it('starts the run under the subscription and loads nothing a grant could list', async () => {
    const subscription = await made();
    const input = inputFor(delivery(subscription.id));
    await place(input);
    const execution = grantExecution(input.context);
    expect(execution).toMatchObject({
      identity: identityOf(subscription),
      stage: 'invoke',
      enrolled: false,
      coversTools: true,
      detaches: true,
      completion: false,
    });
    // Only the SDK's own control is left: no MCP tool, and none of the agent's other tools.
    expect(execution!.narrow(AGENT, TOOLS)).toEqual([Constants.SUBAGENT]);
    expect(narrowGrantedTools(input.req, AGENT, TOOLS)).toEqual([Constants.SUBAGENT]);
    expect(await execution!.needsGrant()).toBe(true);
  });

  it('refuses every tool call that reaches it anyway, MCP or not', async () => {
    const subscription = await made();
    const input = inputFor(delivery(subscription.id));
    await place(input);
    const execution = grantExecution(input.context)!;
    const policy = createRunPolicy(execution, [
      {
        id: AGENT,
        toolRegistry: new Map([
          [
            'query_mcp_warehouse',
            { name: 'query_mcp_warehouse', toolType: 'mcp', serverName: 'warehouse' },
          ],
        ]),
      },
    ]);
    const call = (toolName: string) =>
      policy.hook(
        {
          hook_event_name: 'PreToolUse',
          runId: 'run',
          executingAgentId: AGENT,
          toolName,
          toolUseId: 'call',
          toolInput: {},
        },
        new AbortController().signal,
      );
    for (const name of ['web_search', 'execute_code'])
      expect(await call(name)).toEqual({
        decision: 'deny',
        reason: expect.stringContaining('consent_missing'),
      });
    // An MCP call is refused where it is made.
    await expect(
      execution.bind(AGENT, 'query').authorize({
        user: { id: OWNER },
        serverName: 'warehouse',
        serverConfig: { type: 'streamable-http', url: 'https://warehouse.example/mcp' },
        toolName: 'query',
        loadTools: unused,
      }),
    ).rejects.toMatchObject({ failure: { reason: 'consent_missing' } });
  });

  describe('an MCP call under a grant of the whole agent', () => {
    const mcp = { [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true } };
    /** A run put under a grant of everything, ready to make one call on an undeclared server. */
    async function call(permissions: object = { ...subscriber, ...mcp }) {
      host = build({ getRoleByName: async () => ({ permissions }) as IRole });
      const subscription = await made();
      await grant(subscription, { everything: true });
      const input = inputFor(delivery(subscription.id));
      await place(input);
      return () =>
        grantExecution(input.context)!
          .bind(AGENT, 'query')
          .authorize({
            user: { id: OWNER },
            serverName: 'warehouse',
            serverConfig: { type: 'streamable-http', url: 'https://warehouse.example/mcp' },
            toolName: 'query',
            loadTools: unused,
          });
    }

    it("goes ahead for a tenant's subscription, called for the user the run carries", async () => {
      getAppConfig.mockResolvedValue({} as never);
      host = build({
        getRoleByName: async () => ({ permissions: { ...subscriber, ...mcp } }) as IRole,
      });
      const owner = { id: OWNER, role: 'USER', tenantId: 'tenant-a' } as IUser;
      findUser.mockResolvedValue(owner);
      const within = <T>(fn: () => Promise<T>) => tenantStorage.run({ tenantId: 'tenant-a' }, fn);
      // The tenant's own install of the provider, and a subscription on it.
      const bound = await within(() =>
        connections.bind({
          provider: 'github',
          installation: '4343',
          account: { id: '100', name: 'tenant-a-org' },
          createdBy: OWNER,
        }),
      );
      if (!bound.ok) throw new Error('connection was not bound');
      const subscription = await within(() =>
        subscriptions.create(OWNER, { ...draft, connection: bound.value.id }),
      );
      expect(subscription.tenantId).toBe('tenant-a');
      await within(() => grant(subscription, { everything: true }));
      const req = delivery(subscription.id, { user: { id: OWNER, tenantId: 'tenant-a' } });
      const input = inputFor(req);
      await within(() => place(input));
      // What the run's config carries for the owner: an id, and no tenant.
      const caller = createSafeUser(owner);
      expect(caller).toMatchObject({ id: OWNER });
      expect(caller).not.toHaveProperty('tenantId');
      const authorize = (user: { id: string }) =>
        within(() =>
          grantExecution(input.context)!
            .bind(AGENT, 'query')
            .authorize({
              user,
              serverName: 'warehouse',
              serverConfig: { type: 'streamable-http', url: 'https://warehouse.example/mcp' },
              toolName: 'query',
              loadTools: unused,
            }),
        );
      await expect(authorize({ id: OWNER })).resolves.toBeUndefined();
      await expect(authorize({ id: OTHER })).rejects.toMatchObject({
        failure: { reason: 'binding_mismatch' },
      });
    });

    it('goes ahead, reading the owner and their configuration fail-closed', async () => {
      getAppConfig.mockResolvedValue({} as never);
      const authorize = await call();
      findUser.mockClear();
      await expect(authorize()).resolves.toBeUndefined();
      expect(findUser).toHaveBeenCalledWith(OWNER);
      expect(getAppConfig).toHaveBeenCalledWith(expect.objectContaining({ failClosed: true }));
    });

    it("is refused when the owner's role no longer allows MCP servers", async () => {
      getAppConfig.mockResolvedValue({} as never);
      const authorize = await call(subscriber);
      await expect(authorize()).rejects.toMatchObject({ failure: { reason: 'rbac_denied' } });
    });

    it('is refused when the owner is gone by the time of the call', async () => {
      getAppConfig.mockResolvedValue({} as never);
      const authorize = await call();
      findUser.mockResolvedValue(null);
      await expect(authorize()).rejects.toMatchObject({ failure: { reason: 'rbac_denied' } });
      expect(getAppConfig).not.toHaveBeenCalledWith(expect.objectContaining({ failClosed: true }));
    });

    it("is refused when the owner's configuration cannot be read", async () => {
      getAppConfig.mockImplementation(async (options) => {
        if (options?.baseOnly) return {} as AppConfig;
        throw new Error('config store down');
      });
      const authorize = await call();
      await expect(authorize()).rejects.toMatchObject({
        failure: { reason: 'dependency_unavailable' },
      });
    });
  });

  it('is not lifted by anything the deployment sets for schedules', async () => {
    const subscription = await made();
    const input = inputFor(delivery(subscription.id));
    await place(input);
    expect(await grantExecution(input.context)!.needsGrant()).toBe(true);
    // No setting of the owner's was read to decide it: there is none that could say otherwise.
    // Only the deployment's own bounds on the run were read.
    expect(getAppConfig.mock.calls.every(([options]) => options?.baseOnly === true)).toBe(true);
  });
});

describe('a subscription with a grant', () => {
  it('attaches the saved workspaces only after the owner grants code execution', async () => {
    const codeWorkspaces = [
      { environmentId: 'byom', workspaceId: 'librechat', additionalWorkspaceIds: ['agents'] },
    ];
    const subscription = await subscriptions.create(OWNER, {
      ...draft,
      connection: connectionId,
      codeWorkspaces,
    });
    const admit = async () => {
      const input = inputFor(delivery(subscription.id));
      await place(input);
      return resolveConversationCodeEnvironmentDecision({
        conversationId: String(input.req.body?.conversationId),
        defaultSelections: grantExecution(input.context)?.codeWorkspaces,
      });
    };
    expect(await admit()).toEqual({ mode: 'without_attached' });
    await grant(subscription, { tools: [{ agentId: AGENT, tools: ['web_search'] }] });
    expect(await admit()).toEqual({ mode: 'without_attached' });
    const coding = await subscriptions.create(OWNER, {
      ...draft,
      connection: connectionId,
      codeWorkspaces,
    });
    await grant(coding, { tools: [{ agentId: AGENT, tools: ['execute_code'] }] });
    const input = inputFor(delivery(coding.id));
    await place(input);
    expect(
      resolveConversationCodeEnvironmentDecision({
        conversationId: String(input.req.body?.conversationId),
        defaultSelections: grantExecution(input.context)?.codeWorkspaces,
      }),
    ).toEqual({ mode: 'attached', codeWorkspaces });
  });

  it('refuses a stale workspace choice when the grant belongs to a newer subscription revision', async () => {
    const stale = await subscriptions.create(OWNER, {
      ...draft,
      connection: connectionId,
      codeWorkspaces: [{ environmentId: 'byom', workspaceId: 'old' }],
    });
    const updated = await subscriptions.update(stale.id, OWNER, {
      codeWorkspaces: [{ environmentId: 'byom', workspaceId: 'new' }],
    });
    if (!updated.ok) throw new Error('Expected the workspace edit to succeed');
    await grant(updated.value, { everything: true });
    host = build({ getSubscription: async () => stale });

    const input = inputFor(delivery(stale.id));
    expect(await outcome(input)).toBe('binding_mismatch');
    expect(grantExecution(input.context)).toBeUndefined();
  });

  it('loads everything under a grant of the whole agent', async () => {
    const subscription = await made();
    await grant(subscription, { everything: true });
    const input = inputFor(delivery(subscription.id));
    await place(input);
    const execution = grantExecution(input.context)!;
    expect(execution.enrolled).toBe(true);
    expect(execution.narrow(AGENT, TOOLS)).toEqual(TOOLS);
    expect(await execution.needsGrant()).toBe(false);
    expect(execution.wording).toEqual({
      leftOut:
        'The owner of this event subscription has not allowed this tool. Continue without it.',
      ask: 'subscription_owner_approval',
    });
  });

  it('loads only what a grant lists', async () => {
    const subscription = await made();
    await grant(subscription, { tools: [{ agentId: AGENT, tools: ['web_search'] }] });
    const input = inputFor(delivery(subscription.id));
    await place(input);
    expect(grantExecution(input.context)!.narrow(AGENT, TOOLS)).toEqual([
      'web_search',
      Constants.SUBAGENT,
    ]);
  });

  it('runs with none of the tools once the subscription was edited after the grant was made', async () => {
    const subscription = await made();
    await grant(subscription, { everything: true });
    await subscriptions.update(subscription.id, OWNER, { prompt: 'Do something else.' });
    const input = inputFor(delivery(subscription.id));
    expect(await outcome(input)).toBe('placed');
    const execution = grantExecution(input.context)!;
    expect(execution.enrolled).toBe(false);
    expect(execution.narrow(AGENT, TOOLS)).toEqual([Constants.SUBAGENT]);
    expect(execution.grantsTool(AGENT, 'web_search')).toBe(false);
    expect(await execution.needsGrant()).toBe(true);
  });

  it('refuses an event queued before an edit, also once the grant was renewed for the edited one', async () => {
    const subscription = await made();
    const edited = await subscriptions.update(subscription.id, OWNER, { prompt: 'Do more.' });
    if (!edited.ok) throw new Error('The subscription was not edited');
    await grant(edited.value, { everything: true });
    const queuedAt = (revision: number) => {
      const req = delivery(subscription.id);
      Object.assign(req.body?.agentTrigger as object, { metadata: { revision } });
      return req;
    };

    await expect(place(inputFor(queuedAt(subscription.revision)))).rejects.toMatchObject({
      refusal: 'changed',
    });
    expect(await outcome(inputFor(queuedAt(edited.value.revision)))).toBe('placed');
  });

  it('still stands after the subscription was turned off and on again', async () => {
    const subscription = await made();
    await grant(subscription, { everything: true });
    await subscriptions.update(subscription.id, OWNER, { enabled: false });
    await subscriptions.update(subscription.id, OWNER, { enabled: true });
    const input = inputFor(delivery(subscription.id));
    expect(await outcome(input)).toBe('placed');
    expect(grantExecution(input.context)!.enrolled).toBe(true);
  });

  it('refuses a stored grant it cannot read', async () => {
    const subscription = await made();
    await mongoose.models.AgentEventSubscription.collection.updateOne(
      { id: subscription.id },
      { $set: { grant: { version: 2 } } },
    );
    expect(await outcome(inputFor(delivery(subscription.id)))).toBe('binding_mismatch');
  });
});

describe('an event that was queued and never gets a run', () => {
  const queued = (subscription: Subscription, id: string) =>
    createAgentTriggerEnvelope({
      mode: 'fire',
      requestId: 'request-1',
      deliveryId: id,
      receivedAt: NOW,
      principal: { id: OWNER },
      target: { agentId: AGENT },
      event: {
        id,
        type: 'github.check_suite.completed',
        occurredAt: NOW,
        source: { type: SUBSCRIPTION_SOURCE, id: subscription.id },
      },
      input: 'Read the result.',
      run: { conversationId: `chat-${id}`, metadata: { revision: subscription.revision } },
    });
  const runOf = (subscription: Subscription, envelope: ReturnType<typeof queued>) =>
    createTriggerRuns(mongoose).get(
      {
        subject: { kind: 'subscription', id: subscription.id },
        delivery: { key: getAgentTriggerIdempotencyKey(envelope), event: { occurredAt: NOW } },
      },
      ['status', 'error'],
    );

  /** The queue reads its rows by its own clock, so what waits is made due in the store. */
  const due = (deliveryKey: string) =>
    mongoose.models.AgentTriggerDelivery.updateOne(
      { deliveryKey, status: 'pending' },
      { $set: { availableAt: new Date(), claimAvailableAt: new Date() } },
    );
  const answers = (status: number, body: object) => ({
    http: () => Response.json(body, { status }),
  });
  const follow = (code: string) => ({ code });
  const hang = ({ signal }: { signal?: AbortSignal | null } = {}) =>
    new Promise<Response>((_resolve, reject) =>
      signal?.addEventListener('abort', () => reject(new Error('Gone'))),
    );

  it.each([
    ['its conversation was never started', follow('WATCH_GONE'), 'binding_mismatch'],
    ['its trigger was edited', follow('WATCH_STALE'), 'changed'],
    ['its trigger follows nothing any more', follow('WATCH_NOT_ALLOWED'), 'binding_mismatch'],
    ['its agent was deleted', answers(404, { error: 'Not Found' }), 'rbac_denied'],
    ['its owner lost the agent', answers(403, { error: 'Forbidden' }), 'rbac_denied'],
    ['its text was refused', answers(403, { code: 'moderation' }), 'not_started'],
    ['its chat was deleted', answers(409, { code: 'PARENT_MISSING' }), 'not_started'],
    ['its conversation cannot be read', follow('WATCH_UNAVAILABLE'), undefined],
    ['its run may have started', { http: () => new Response('data: {}') }, undefined],
    ['it ran out of attempts in an outage', answers(503, { error: 'Unavailable' }), undefined],
    ['its server went away during the last attempt', { http: hang }, undefined],
    [
      'another turn kept coming first',
      answers(409, { code: 'GENERATION_PREDECESSOR_MISMATCH' }),
      undefined,
    ],
    ['its start took too long', answers(409, { code: 'GENERATION_ADMISSION_EXPIRED' }), undefined],
    ["its project's files moved", answers(409, { code: 'PROJECT_RESOURCES_CHANGED' }), undefined],
  ])('is tried once and answered once when %s', async (_when, failure, error) => {
    const subscription = await made();
    const post = jest.fn(async () => ({ ok: true }) as const);
    const record = createTriggerRuns(mongoose);
    jest.spyOn(record, 'skip').mockRejectedValueOnce(new Error('The row was not written'));
    host = build({
      runs: record,
      reply: {
        answer: async () => '',
        source: async () => ({ admit: () => null, reply: { awaits: () => true, post } }) as never,
        awaits: () => true,
      },
    });
    let tried = 0;
    const methods = createMethods(mongoose);
    const service = createAgentTriggerService({
      methods: methods as typeof methods & AgentTriggerDeliveryPersistence,
      // What is not final is tried again, so it has one attempt here.
      deliveryOptions: { tickMs: 5, maxIdleTickMs: 20, maxAttempts: error == null ? 1 : 3 },
      settleGivenUp: (...args) => host.giveUp(...args),
      mintToken: () => 'trigger-token',
      authorizeSource: async () => {
        tried += 1;
        if (!('code' in failure)) return;
        throw new AgentTriggerExecutionError('Refused', {
          mode: 'continue',
          certainty: 'definite',
          retryable: error == null,
          code: failure.code,
        });
      },
      fetch: async (_url, init) => ('http' in failure ? failure.http(init) : Response.json({})),
    });
    const envelope = queued(subscription, `ends-${++deliveries}`);
    envelope.event.payload = { item: { key: 'linear:session:1' } };
    const key = getAgentTriggerIdempotencyKey(envelope);
    const until = async (met: () => Promise<boolean> | boolean) => {
      for (let i = 0; i < 300 && !(await met()); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    const ended = async () => (await service.getDelivery(key))?.status === 'dead';
    try {
      await service.initialize({ address: { address: '127.0.0.1', family: 'IPv4', port: 3080 } });
      await service.enqueue(envelope);
      if (error != null) {
        await until(async () => (await service.getDelivery(key))?.lastError != null);
        expect(await service.getDelivery(key)).toMatchObject({ status: 'pending' });
        await due(key);
      }
      if ('http' in failure && failure.http === hang) {
        await until(() => tried === 1);
        await mongoose.models.AgentTriggerDelivery.updateOne(
          { deliveryKey: key, status: 'leased' },
          { $set: { leaseUntil: new Date(0) } },
        );
        // Sent again, the event only wakes the queue, which else looks for lost leases later.
        await service.enqueue(envelope);
      }
      await until(ended);
      await until(() => error == null || post.mock.calls.length > 0);
      expect(await ended()).toBe(true);
      expect(tried).toBe(1);
      expect(post).toHaveBeenCalledTimes(error == null ? 0 : 1);
      const row = await runOf(subscription, envelope);
      expect((await record.onRecord([key])).has(key)).toBe(error != null);
      if (error != null) {
        expect(row).toMatchObject({ status: 'refused', error });
        return;
      }
      expect(row).toBeNull();
      const { _id } = await mongoose.models.AgentTriggerDelivery.findOne({ deliveryKey: key });
      await service.requeue(String(_id));
      await until(() => tried === 2);
      expect(tried).toBe(2);
    } finally {
      await service.stop();
      __resetShutdownStateForTests();
    }
  });

  it.each([
    ['START_NO_CAPACITY', 'no_capacity'],
    ['START_EXPIRED', 'not_started'],
  ])('is on record once as missed, with why (%s)', async (code, error) => {
    const subscription = await made();
    const envelope = queued(subscription, `missed-${error}`);
    await host.giveUp(envelope, { code });
    await host.giveUp(envelope, { code });

    expect(await runOf(subscription, envelope)).toMatchObject({ status: 'missed', error });
  });

  it.each([
    ['WATCH_ACCESS_LOST', 'access_lost'],
    ['WATCH_ACCOUNT_UNLINKED', 'account_unlinked'],
    ['WATCH_ACCOUNT_UNSET', 'account_unset'],
    ['WATCH_STOPPED', 'stopped'],
  ])('is on record with why its chat got no turn (%s)', async (code, error) => {
    const subscription = await made();
    const envelope = queued(subscription, `held-${error}`);
    await host.giveUp(envelope, { code, status: 403 });

    expect(await runOf(subscription, envelope)).toMatchObject({ status: 'refused', error });
  });

  it.each([
    ['START_CHANGED', 'changed'],
    ['START_OFF', 'binding_mismatch'],
    ['START_DENIED', 'rbac_denied'],
  ])('is on record as refused when what it waited under changed (%s)', async (code, error) => {
    const subscription = await made();
    const envelope = queued(subscription, `ended-${error}`);
    await host.giveUp(envelope, { code });

    expect(await runOf(subscription, envelope)).toMatchObject({ status: 'refused', error });
  });

  it('still owes a waiting item its answer when the post could not be claimed', async () => {
    const subscription = await made();
    const post = jest.fn(async () => ({ ok: true }) as const);
    const record = createTriggerRuns(mongoose);
    jest.spyOn(record, 'answering').mockRejectedValueOnce(new Error('Lost before the claim'));
    host = build({
      runs: record,
      reply: {
        answer: async () => '',
        source: async () => ({ admit: () => null, reply: { awaits: () => true, post } }) as never,
        awaits: () => true,
      },
    });
    const envelope = queued(subscription, 'awaiting');
    envelope.event.payload = { item: { key: 'linear:session:1' } };
    await expect(host.giveUp(envelope, { code: 'WATCH_GONE' })).rejects.toThrow(
      'Lost before the claim',
    );
    expect(post).not.toHaveBeenCalled();

    await mongoose.models.ScheduleRun.updateOne(
      { subject: subscription.id, deliveryKey: getAgentTriggerIdempotencyKey(envelope) },
      { $set: { settledAt: new Date(Date.now() - 3 * 3_600_000) } },
    );
    await expect(host.reconcile()).resolves.toBe(1);
    await expect(host.reconcile()).resolves.toBe(0);
    for (let i = 0; i < 100 && post.mock.calls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('gives up the conversation it was to start for a group, and no other', async () => {
    const subscription = await made(OWNER, { group: { by: 'item' } });
    const watches = createWatches(mongoose);
    host = build({ watches });
    const claim = (id: string) =>
      watches.claim(
        {
          user: OWNER,
          conversationId: `chat-${id}`,
          agentId: AGENT,
          subscription: subscription.id,
          connection: connectionId,
          item: `github:pr:1#${id}`,
          label: id,
          origin: id,
        },
        60_000,
      );
    const [mine, other] = [await claim('missed-group'), await claim('other-group')];
    await host.giveUp(queued(subscription, 'missed-group'), { code: 'START_NO_CAPACITY' });

    expect(await watches.get(mine.value.id, OWNER)).toBeNull();
    expect(await watches.get(other.value.id, OWNER)).not.toBeNull();

    // An event that did start its conversation keeps it, however its delivery ended.
    const started = queued(subscription, 'other-group');
    await mongoose.models.ScheduleRun.create({
      kind: 'subscription',
      subject: subscription.id,
      deliveryKey: getAgentTriggerIdempotencyKey(started),
      user: OWNER,
      status: 'started',
      scheduledFor: new Date(NOW),
      firedAt: new Date(),
    });
    await host.giveUp(started, { code: 'FIRE_REJECTED' });
    expect(await watches.get(other.value.id, OWNER)).not.toBeNull();

    // One over the hourly limit has its row from the start, which says that nothing ran.
    await mongoose.models.ScheduleRun.updateOne(
      { deliveryKey: getAgentTriggerIdempotencyKey(started) },
      { $set: { status: 'skipped_cap' } },
    );
    await host.giveUp(started, { code: 'subscription_run_refused' });
    expect(await watches.get(other.value.id, OWNER)).toBeNull();
    expect(await runOf(subscription, started)).toMatchObject({ status: 'skipped_cap' });
  });
});

describe('a subscription that is not live', () => {
  it('refuses a subscription that does not exist', async () => {
    const input = inputFor(delivery('sub_missing'));
    expect(await outcome(input)).toBe('binding_mismatch');
    expect(grantExecution(input.context)).toBeUndefined();
  });

  it("refuses another owner's subscription", async () => {
    const subscription = await made(OTHER);
    expect(await outcome(inputFor(delivery(subscription.id)))).toBe('binding_mismatch');
  });

  it('refuses one that was turned off', async () => {
    const subscription = await made(OWNER, { enabled: false });
    await grant(subscription, { everything: true });
    const input = inputFor(delivery(subscription.id));
    expect(await outcome(input)).toBe('binding_mismatch');
    expect(grantExecution(input.context)).toBeUndefined();
  });

  it('refuses a delivery for another agent than the subscription is for', async () => {
    const subscription = await made();
    expect(await outcome(inputFor(delivery(subscription.id, { agentId: 'agent_other' })))).toBe(
      'binding_mismatch',
    );
  });

  it('refuses a delivery that names no agent', async () => {
    const subscription = await made();
    expect(await outcome(inputFor(delivery(subscription.id, { agentId: null })))).toBe(
      'binding_mismatch',
    );
  });

  it('refuses when its owner is gone or belongs to another tenant now', async () => {
    const subscription = await made();
    findUser.mockResolvedValueOnce(null);
    expect(await outcome(inputFor(delivery(subscription.id)))).toBe('binding_mismatch');
    findUser.mockResolvedValueOnce({ id: OWNER, tenantId: 'tenant-b' } as IUser);
    expect(await outcome(inputFor(delivery(subscription.id)))).toBe('binding_mismatch');
  });

  it('refuses when its connection is suspended or gone', async () => {
    const subscription = await made();
    await connections.mark(connectionId, 'suspended');
    expect(await outcome(inputFor(delivery(subscription.id)))).toBe('provider_missing');
    await connections.mark(connectionId, 'active');
    expect(await outcome(inputFor(delivery(subscription.id)))).toBe('placed');
    await connections.remove(connectionId);
    expect(await outcome(inputFor(delivery(subscription.id)))).toBe('provider_missing');
  });

  it.each<AgentAccess>(['forbidden', 'missing'])(
    'refuses when the owner may no longer run the agent (%s)',
    async (answer) => {
      const subscription = await made();
      await grant(subscription, { everything: true });
      access.mockResolvedValue(answer);
      const input = inputFor(delivery(subscription.id));
      expect(await outcome(input)).toBe('rbac_denied');
      expect(access).toHaveBeenCalledWith(AGENT, expect.objectContaining({ id: OWNER }));
      expect(grantExecution(input.context)).toBeUndefined();
    },
  );

  it('refuses when the connection is no longer shared with the owner', async () => {
    const subscription = await made();
    await grant(subscription, { everything: true });
    const usable = jest.fn(async () => false);
    host = build({ usable });
    const input = inputFor(delivery(subscription.id));
    expect(await outcome(input)).toBe('rbac_denied');
    expect(usable).toHaveBeenCalledWith(
      expect.objectContaining({ id: connectionId, resourceId: expect.any(String) }),
      expect.objectContaining({ id: OWNER }),
    );
    expect(grantExecution(input.context)).toBeUndefined();
    usable.mockResolvedValue(true);
    expect(await outcome(inputFor(delivery(subscription.id)))).toBe('placed');
  });

  it("refuses when the owner's role no longer allows event subscriptions", async () => {
    const subscription = await made();
    await grant(subscription, { everything: true });
    host = build({ getRoleByName: async () => ({ permissions: {} }) as IRole });
    const input = inputFor(delivery(subscription.id));
    expect(await outcome(input)).toBe('rbac_denied');
    expect(grantExecution(input.context)).toBeUndefined();
  });

  it('refuses a request that has nowhere to hold the check, or no owner', async () => {
    const subscription = await made();
    const req = delivery(subscription.id);
    expect(await outcome({ req, executionContext: createTriggerExecutionContext(req) })).toBe(
      'binding_mismatch',
    );
    const executionContext = createTriggerExecutionContext(req);
    const anonymous = { ...req, user: undefined } as unknown as TriggerRequest;
    expect(await outcome(inputFor(anonymous, executionContext))).toBe('binding_mismatch');
  });

  it('never reads a subscription of another tenant', async () => {
    const subscription = await tenantStorage.run({ tenantId: 'tenant-a' }, async () => made());
    const stranger = { id: OWNER, tenantId: 'tenant-b' };
    findUser.mockResolvedValue({ id: OWNER, role: 'USER', tenantId: 'tenant-b' } as IUser);
    const req = delivery(subscription.id, { user: stranger });
    expect(
      await tenantStorage.run({ tenantId: 'tenant-b' }, async () => outcome(inputFor(req))),
    ).toBe('binding_mismatch');
  });

  it('refuses a subscription of another tenant even where the store hands it over', async () => {
    const subscription = await tenantStorage.run({ tenantId: 'tenant-a' }, async () => made());
    findUser.mockResolvedValue({ id: OWNER, role: 'USER', tenantId: 'tenant-b' } as IUser);
    // No tenant is in scope here, so the read is not narrowed for the caller.
    const req = delivery(subscription.id, { user: { id: OWNER, tenantId: 'tenant-b' } });
    expect(await subscriptions.get(subscription.id, OWNER)).not.toBeNull();
    expect(await outcome(inputFor(req))).toBe('binding_mismatch');
  });

  it("refuses another owner's subscription even where the lookup ignores the owner", async () => {
    const subscription = await made(OTHER);
    host = build({ getSubscription: (id) => subscriptions.get(id) });
    expect(await outcome(inputFor(delivery(subscription.id)))).toBe('binding_mismatch');
  });

  it('refuses when the subscription is deleted before the run is put under it', async () => {
    const subscription = await made();
    host = build({ storage: { ...storage, readRunGrant: async () => null } });
    const input = inputFor(delivery(subscription.id));
    expect(await outcome(input)).toBe('binding_mismatch');
    expect(grantExecution(input.context)).toBeUndefined();
  });

  it('lets an unexpected failure reach the caller as it is', async () => {
    const subscription = await made();
    access.mockRejectedValueOnce(new Error('acl store down'));
    await expect(place(inputFor(delivery(subscription.id)))).rejects.toThrow('acl store down');
  });
});

describe("the owner's grant, made through the consent service", () => {
  /** A deployment with one MCP server, which nothing declares for subscriptions. */
  const served = (overrides: Partial<HostDeps> = {}): SubscriptionHost =>
    build({
      getRoleByName: async () =>
        ({
          permissions: {
            ...subscriber,
            [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true },
          },
        }) as IRole,
      enrollment: enrollment(),
      ...overrides,
    });
  /** The owner's configuration in this deployment, and the agent graph it walks. */
  const enrollment = (getNodes?: HostDeps['enrollment']['getNodes']): HostDeps['enrollment'] => ({
    getAppConfig: async () =>
      ({
        // What schedules may be granted says nothing about subscriptions.
        interfaceConfig: {
          schedules: {
            mcpConsent: {
              enabled: false,
              resources: {
                warehouse: {
                  url: 'https://warehouse.example/mcp',
                  credentialMode: 'anonymous',
                  issuer: null,
                  audience: null,
                  scopes: [],
                },
              },
            },
          },
        },
        endpoints: { agents: { capabilities: [AgentCapabilities.tools] } },
        mcpConfig: {
          warehouse: { type: 'streamable-http', url: 'https://warehouse.example/mcp' },
        },
      }) as unknown as AppConfig,
    getModelsConfig: async () => ({ test: ['test'] }),
    ensureConfigServers: async () => ({}),
    getServers: async () => ({
      warehouse: { type: 'streamable-http' as const, url: 'https://warehouse.example/mcp' },
    }),
    getNodes: async (ids: string[]) =>
      ids.map((id) => ({
        id,
        provider: 'test',
        model: 'test',
        tools: ['web_search', 'query_mcp_warehouse'],
        agent_ids: [],
      })),
    resolveGraphAccess: async () => ({}) as AgentGraphAccessContext,
    ...(getNodes && { getNodes }),
  });

  it('offers the tools one by one, never the whole agent, and says the grant is required', async () => {
    host = served();
    const subscription = await made();
    const view = await host.service.view(identityOf(subscription));
    expect(view).toMatchObject({
      state: 'missing',
      required: true,
      requireAfterMs: null,
      // No server is declared for subscriptions, so none is offered as a recipient.
      targets: [],
      tools: { offered: ['query_mcp_warehouse', 'web_search'], allowed: [] },
      offer: { maxLifetimeHours: DEFAULT_RUN_GRANT_LIFETIME_HOURS },
    });
    expect(view.offer).not.toHaveProperty('everything');
    await expect(
      host.service.confirm(identityOf(subscription), {
        offerDigest: view.offer!.digest,
        expectedRevision: null,
        lifetimeHours: 1,
        allow: {},
        everything: true,
      }),
    ).rejects.toThrow('consent_invalid');
    expect((await host.service.view(identityOf(subscription))).state).toBe('missing');
  });

  it('offers a tool to ask about only where the deployment can hold a pause', async () => {
    const subscription = await made();
    const identity = identityOf(subscription);
    await expect(served().service.view(identity)).resolves.toMatchObject({ approval: false });
    const canPauseRuns = jest.fn(async (user: IUser) => user.id === OWNER);
    await expect(served({ canPauseRuns }).service.view(identity)).resolves.toMatchObject({
      approval: true,
    });
    expect(canPauseRuns).toHaveBeenCalledWith(expect.objectContaining({ id: OWNER }));
    // An owner who is gone holds no pause, whatever the deployment can.
    findUser.mockResolvedValue(null);
    await expect(
      served({ canPauseRuns: async () => true }).service.view(identity),
    ).resolves.toMatchObject({ approval: false });
  });

  it('stores what the owner confirms, and the next delivery runs under it', async () => {
    host = served();
    const subscription = await made();
    const identity = identityOf(subscription);
    const offered = await host.service.view(identity);
    const confirmed = await host.service.confirm(identity, {
      offerDigest: offered.offer!.digest,
      expectedRevision: offered.revision,
      lifetimeHours: 1,
      allow: {},
      tools: ['web_search'],
    });
    expect(confirmed).toMatchObject({
      state: 'active',
      required: false,
      tools: { allowed: ['web_search'] },
    });
    const input = inputFor(delivery(subscription.id));
    await place(input);
    expect(grantExecution(input.context)!.narrow(AGENT, TOOLS)).toEqual([
      'web_search',
      Constants.SUBAGENT,
    ]);
    // Withdrawn, the grant allows nothing again.
    await host.service.revoke(identity, confirmed.revision!);
    const after = inputFor(delivery(subscription.id));
    await place(after);
    expect(grantExecution(after.context)!.grantsTool(AGENT, 'web_search')).toBe(false);
  });

  it('reports a grant the subscription was edited after as changed', async () => {
    host = served();
    const subscription = await made();
    const identity = identityOf(subscription);
    const offered = await host.service.view(identity);
    await host.service.confirm(identity, {
      offerDigest: offered.offer!.digest,
      expectedRevision: offered.revision,
      lifetimeHours: 1,
      allow: {},
      tools: ['web_search'],
    });
    await subscriptions.update(subscription.id, OWNER, { prompt: 'Do something else.' });
    expect(await host.service.view(identity)).toMatchObject({ state: 'changed' });
  });

  it('bounds the lifetime by what the deployment sets, and by the default without it', async () => {
    const getMaxLifetimeHours = jest.fn(async () => 2);
    host = served({ getMaxLifetimeHours });
    const subscription = await made();
    const identity = identityOf(subscription);
    const offered = await host.service.view(identity);
    expect(offered.offer).toMatchObject({ maxLifetimeHours: 2 });
    expect(offered.required).toBe(true);
    expect(getMaxLifetimeHours).toHaveBeenCalledWith(expect.objectContaining({ id: OWNER }));
    const choice = {
      offerDigest: offered.offer!.digest,
      expectedRevision: offered.revision,
      allow: {},
      tools: ['web_search'],
    };
    await expect(host.service.confirm(identity, { ...choice, lifetimeHours: 3 })).rejects.toThrow(
      'consent_invalid',
    );
    await expect(
      host.service.confirm(identity, { ...choice, lifetimeHours: 2 }),
    ).resolves.toMatchObject({ state: 'active' });
    // An owner who is gone has no setting to read: the default bounds what is shown.
    findUser.mockResolvedValue(null);
    await expect(host.service.view(identity)).resolves.toMatchObject({ offer: null });
  });

  it("reads every grant of the owner's at once, each as its own view reads it", async () => {
    const getNodes = jest.fn(async (ids: string[]) =>
      ids.map((id) => ({
        id,
        provider: 'test',
        model: 'test',
        tools: ['web_search', 'query_mcp_warehouse'],
        agent_ids: [],
      })),
    );
    host = served();
    const confirm = async (subscription: Subscription) => {
      const identity = identityOf(subscription);
      const offered = await host.service.view(identity);
      return host.service.confirm(identity, {
        offerDigest: offered.offer!.digest,
        expectedRevision: offered.revision,
        lifetimeHours: 1,
        allow: {},
        tools: ['web_search'],
      });
    };
    const missing = await made();
    const active = await made();
    await confirm(active);
    const changed = await made();
    await confirm(changed);
    await subscriptions.update(changed.id, OWNER, { prompt: 'Do something else.' });
    const revoked = await made(OWNER, { agentId: 'agent_other' });
    await host.service.revoke(identityOf(revoked), (await confirm(revoked)).revision!);
    const theirs = await made(OTHER);
    await confirm(theirs);

    const readRunGrant = jest.fn(storage.readRunGrant);
    const readOwnedRunGrants = jest.fn(storage.readOwnedRunGrants);
    host = served({
      storage: { ...storage, readRunGrant, readOwnedRunGrants },
      enrollment: enrollment(getNodes),
    });
    access.mockClear();
    findUser.mockClear();
    const reads: string[] = [];
    mongoose.set('debug', (collection: string, method: string) => {
      reads.push(`${collection}.${method}`);
    });
    let grants: Awaited<ReturnType<SubscriptionHost['grantStates']>>;
    try {
      grants = await host.grantStates({ ownerId: OWNER, tenantId: null });
    } finally {
      mongoose.set('debug', false);
    }

    const { states, ends, given } = grants;
    // Only a grant in force has an end to tell of.
    expect(Object.keys(ends ?? {})).toEqual([active.id]);
    expect(Object.keys(given ?? {})).toEqual([active.id]);
    expect(given![active.id]).toBeLessThan(ends![active.id]);
    expect(states).toEqual({
      [missing.id]: 'missing',
      [active.id]: 'active',
      [changed.id]: 'changed',
      [revoked.id]: 'revoked',
    });
    // One read of the grants, none one by one, and no other read of the database.
    expect(reads).toEqual(['agenteventsubscriptions.find']);
    expect(readOwnedRunGrants).toHaveBeenCalledTimes(1);
    expect(readRunGrant).not.toHaveBeenCalled();
    // The owner once, and each agent's access and offer once for all of its subscriptions.
    expect(findUser).toHaveBeenCalledTimes(1);
    expect(access.mock.calls.map(([agentId]) => agentId).sort()).toEqual(['agent_other', AGENT]);
    expect(getNodes).toHaveBeenCalledTimes(2);
    for (const subscription of [missing, active, changed, revoked]) {
      const view = await host.service.view(identityOf(subscription));
      expect(states[subscription.id]).toBe(view.state);
    }
  });

  it('answers nothing for an owner with no subscription in their tenant, whoever else has one', async () => {
    host = served();
    await made(OTHER);
    const none = { states: {}, ends: {}, given: {} };
    await expect(host.grantStates({ ownerId: OWNER, tenantId: null })).resolves.toEqual(none);
    await expect(host.grantStates({ ownerId: OTHER, tenantId: 'another-tenant' })).resolves.toEqual(
      none,
    );
  });

  describe('when the owner signs in', () => {
    const DAY = 86_400_000;
    const signedIn = { ownerId: OWNER, tenantId: null };
    const bounds = { signal: new AbortController().signal, concurrency: 4 };
    const allow = async (subscription: Subscription, lifetimeHours = 168) => {
      const identity = identityOf(subscription);
      const offered = await host.service.view(identity);
      await host.service.confirm(identity, {
        offerDigest: offered.offer!.digest,
        expectedRevision: offered.revision,
        lifetimeHours,
        allow: {},
        tools: offered.tools.offered,
      });
    };
    /** Moves a grant back in time, as if it had been made that long ago. */
    const age = async ({ id }: Subscription, ms: number) => {
      const inc = { 'grant.grantedAtMs': -ms, 'grant.absoluteExpiresAtMs': -ms };
      await mongoose.models.AgentEventSubscription.updateOne({ id }, { $inc: inc });
    };
    const stored = async ({ id }: Subscription) =>
      mongoose.models.AgentEventSubscription.findOne({ id }).lean();

    it('renews every grant that would still be in force, run out or not, and no other', async () => {
      host = served();
      const [ending, ended, paused, brief, edited, whole, theirs] = [
        await made(),
        await made(),
        await made(),
        await made(),
        await made(),
        await made(),
        await made(OTHER),
      ];
      for (const subscription of [ending, ended, paused, edited, whole, theirs])
        await allow(subscription);
      await allow(brief, 24);
      await subscriptions.update(paused.id, OWNER, { enabled: false });
      await subscriptions.update(edited.id, OWNER, { prompt: 'Do something else.' });
      // As stored before a grant had to name its tools.
      await mongoose.models.AgentEventSubscription.updateOne(
        { id: whole.id },
        { $set: { 'grant.everything': true }, $unset: { 'grant.tools': 1 } },
      );
      for (const subscription of [ending, paused, edited, whole, theirs, brief])
        await age(subscription, 6 * DAY);
      await age(ended, 60 * DAY);
      const others = [paused, brief, edited, whole, theirs];
      const before = await Promise.all(others.map(stored));

      await host.renewGrants(signedIn, bounds);

      expect(await Promise.all(others.map(stored))).toEqual(before);
      for (const subscription of [ending, ended]) {
        const view = await host.service.view(identityOf(subscription));
        expect(view).toMatchObject({ state: 'active', renewsOnSignIn: true });
        expect(view.expiresAtMs! - Date.now()).toBeGreaterThan(6.9 * DAY);
      }
    });

    it('keeps the tools the owner chose, whatever the agent has gained, until they choose again', async () => {
      const tools = ['web_search', 'query_mcp_warehouse'];
      const getNodes = async (ids: string[]) =>
        ids.map((id) => ({
          id,
          provider: 'test',
          model: 'test',
          tools: [...tools],
          agent_ids: [],
        }));
      host = served({ enrollment: enrollment(getNodes) });
      const subscription = await made();
      const identity = identityOf(subscription);
      const choose = async (chosen: string[]) => {
        const offered = await host.service.view(identity);
        await host.service.confirm(identity, {
          offerDigest: offered.offer!.digest,
          expectedRevision: offered.revision,
          lifetimeHours: 168,
          allow: {},
          tools: chosen,
        });
      };
      await choose(['web_search']);
      await age(subscription, 6 * DAY);
      const before = await stored(subscription);
      tools.push('list_mcp_warehouse');

      await host.renewGrants(signedIn, bounds);

      const after = await stored(subscription);
      const { grantedAtMs, absoluteExpiresAtMs } = after!.grant!;
      expect(absoluteExpiresAtMs).toBeGreaterThan(before!.grant!.absoluteExpiresAtMs!);
      expect(after!.grant).toEqual({ ...before!.grant, grantedAtMs, absoluteExpiresAtMs });
      expect(after!.grant!.tools).toEqual([{ agentId: AGENT, tools: ['web_search'] }]);
      const { tools: shown } = await host.service.view(identity);
      expect(shown.offered).toEqual(expect.arrayContaining(tools));
      expect(shown.allowed).toEqual(['web_search']);

      await choose(['web_search', 'list_mcp_warehouse']);
      expect((await host.service.view(identity)).tools.allowed.sort()).toEqual([
        'list_mcp_warehouse',
        'web_search',
      ]);
    });

    it('renews nothing where the operator turned it off, or another tenant is named', async () => {
      host = served();
      const subscription = await made();
      await allow(subscription);
      await age(subscription, 6 * DAY);
      const before = await stored(subscription);
      await host.renewGrants({ ...signedIn, tenantId: 'another-tenant' }, bounds);
      const off = enrollment();
      host = served({
        enrollment: {
          ...off,
          getAppConfig: async (options) => {
            const config = await off.getAppConfig(options);
            const agents = config?.endpoints?.agents;
            return {
              ...config,
              endpoints: { agents: { ...agents, events: { renewGrantsOnSignIn: false } } },
            } as AppConfig;
          },
        },
      });
      await host.renewGrants(signedIn, bounds);
      expect(await stored(subscription)).toEqual(before);
    });

    it('renews what a subscription the server stopped may use, and leaves it stopped', async () => {
      host = served();
      const stopped = await made();
      await allow(stopped);
      await age(stopped, 6 * DAY);
      await subscriptions.tally(stopped.id, OWNER, { key: 'run-1', failed: true }, 1);
      expect(await stored(stopped)).toMatchObject({ enabled: false, suspended: { failures: 1 } });
      await host.renewGrants(signedIn, bounds);
      const view = await host.service.view(identityOf(stopped));
      expect(view.expiresAtMs! - Date.now()).toBeGreaterThan(6.9 * DAY);
      expect(await stored(stopped)).toMatchObject({ enabled: false, suspended: { failures: 1 } });
    });

    it('looks nobody up when there is nothing to renew', async () => {
      host = served();
      await made();
      findUser.mockClear();
      await host.renewGrants(signedIn, bounds);
      expect(findUser).not.toHaveBeenCalled();
    });

    it('goes on with the others when one cannot be judged', async () => {
      host = served();
      const [failing, fine] = [await made(OWNER, { agentId: 'agent_other' }), await made()];
      for (const subscription of [failing, fine]) {
        await allow(subscription);
        await age(subscription, 6 * DAY);
      }
      access.mockImplementation(async (agentId) => {
        if (agentId === 'agent_other') throw new Error('acl store down');
        return 'ok';
      });
      await host.renewGrants(signedIn, bounds);
      expect((await host.service.view(identityOf(fine))).expiresAtMs).toBeGreaterThan(
        Date.now() + 6.9 * DAY,
      );
    });
  });

  it('lets an unexpected failure of one grant reach the caller as it is', async () => {
    host = served();
    await made();
    access.mockRejectedValueOnce(new Error('acl store down'));
    await expect(host.grantStates({ ownerId: OWNER, tenantId: null })).rejects.toThrow(
      'acl store down',
    );
  });
});

describe('saving a subscription, and the tool access it renews', () => {
  const HOUR = 3_600_000;
  const WHOLE = `${ClientConstants.mcp_all}${ClientConstants.mcp_delimiter}orders`;
  let nodes: Record<
    string,
    { tools: string[]; agent_ids?: string[]; skills?: string[]; skills_enabled?: boolean }
  >;
  let app: express.Express;
  /** What the MCP server answers when asked for its tools, and the owner's skills by id. */
  let serverTools: string[] | Error | Promise<never>;
  /** The names of the servers the owner can reach. */
  let reachable: string[] | Error | Promise<never>;
  let skills: Map<string, string>;

  beforeEach(() => {
    nodes = { [AGENT]: { tools: ['web_search', 'file_search'] } };
    serverTools = ['read_mcp_orders', 'write_mcp_orders'];
    reachable = ['orders'];
    skills = new Map();
    host = build({
      groups: {
        listTools: async () => {
          if (serverTools instanceof Error) throw serverTools;
          return Object.fromEntries((await serverTools).map((key) => [key, {}]));
        },
        listSkills: createSkillLister<string>({
          getRoleByName: async () =>
            ({ permissions: { [PermissionTypes.SKILLS]: { [Permissions.USE]: true } } }) as IRole,
          findAccessibleResources: async () => [...skills.keys()],
          findPluginSkillIds: async () => [],
          withDeploymentSkillIds: (ids) => ids,
          listSkillsByAccess: async ({ accessibleIds }) => ({
            skills: accessibleIds.map((_id) => ({
              _id,
              name: skills.get(_id)!,
              authorName: 'Ada',
            })),
            after: null,
          }),
        }),
      },
      getRoleByName: async () =>
        ({
          permissions: {
            ...subscriber,
            [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true },
          },
        }) as IRole,
      enrollment: {
        getAppConfig: async () =>
          ({
            endpoints: {
              agents: { capabilities: [AgentCapabilities.tools, AgentCapabilities.skills] },
            },
          }) as unknown as AppConfig,
        getModelsConfig: async () => ({ test: ['test'] }),
        ensureConfigServers: async () => ({}),
        getServers: async () => {
          if (reachable instanceof Error) throw reachable;
          return Object.fromEntries(
            (await reachable).map((name) => [
              name,
              { type: 'streamable-http', url: 'https://orders.example.com/mcp' } as const,
            ]),
          );
        },
        getNodes: async (ids: string[]) =>
          ids.map((id) => ({ id, provider: 'test', model: 'test', agent_ids: [], ...nodes[id] })),
        resolveGraphAccess: async () => ({}) as AgentGraphAccessContext,
      },
    });
    const handlers = createSubscriptionHandlers({
      subscriptions,
      connections,
      access,
      getAppConfig,
      runs: createTriggerRuns(mongoose),
      visible: async () => new Set(),
      grants: () => host.service,
      grantStates: host.grantStates,
    });
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { user: { id: req.get('x-user') ?? OWNER, role: 'USER' } });
      next();
    });
    app.post('/', handlers.create as express.RequestHandler);
    app.post('/offer', handlers.offer as express.RequestHandler);
    app.patch('/:id', handlers.update as express.RequestHandler);
    app.get('/:id/grant', handlers.grant.get as express.RequestHandler);
    app.post('/:id/grant', handlers.grant.confirm as express.RequestHandler);
    app.get('/:id/runs', handlers.runs as express.RequestHandler);
  });

  const held = async ({ id }: Subscription) =>
    (await mongoose.models.AgentEventSubscription.collection.findOne({ id }))?.grant;

  /** The owner allows some tools for a while in the Tool access dialog. */
  async function allowed(tools = ['web_search'], lifetimeHours = 24) {
    const subscription = await made();
    const { offer, revision } = await host.service.view(identityOf(subscription));
    await host.service.confirm(identityOf(subscription), {
      offerDigest: offer!.digest,
      expectedRevision: revision,
      lifetimeHours,
      allow: {},
      tools,
    });
    return subscription;
  }

  /** Moves a stored grant back in time, so that it has already ended. */
  const expire = async ({ id }: Subscription, hours = 24) =>
    mongoose.models.AgentEventSubscription.collection.updateOne(
      { id },
      {
        $set: {
          'grant.grantedAtMs': Date.now() - (hours + 1) * HOUR,
          'grant.absoluteExpiresAtMs': Date.now() - HOUR,
        },
      },
    );

  const view = async ({ id }: Subscription) =>
    (await request(app).get(`/${id}/grant`).expect(200)).body as RunGrantView;

  /** The form's Save, with the access it showed. */
  const save = (
    subscription: Subscription,
    shown: RunGrantView,
    patch: object = { prompt: 'Do something else.' },
    user = OWNER,
  ) =>
    request(app)
      .patch(`/${subscription.id}`)
      .set('x-user', user)
      .send({
        ...patch,
        expectedRevision: subscription.revision,
        authorization: { offerDigest: shown.offer!.digest, expectedRevision: shown.revision },
      });

  /** Starts the run of one delivery and loads the agent's tools, as its initialization does. */
  async function run(subscription: Subscription, tools = nodes[AGENT].tools, signal?: AbortSignal) {
    const input = { ...inputFor(delivery(subscription.id)), signal };
    await place(input);
    const loaded = narrowGrantedTools(input.req, AGENT, tools);
    return { input, loaded };
  }

  const latest = async ({ id }: Subscription) =>
    (await request(app).get(`/${id}/runs`).expect(200)).body.runs[0];

  it('allows the same tools again for as long as the owner chose, in the write that edits', async () => {
    const subscription = await allowed();
    await expire(subscription);
    const shown = await view(subscription);
    expect(shown).toMatchObject({
      state: 'expired',
      renewal: { lifetimeHours: 24, tools: ['web_search'] },
    });
    const before = Date.now();
    const { body } = await save(subscription, shown).expect(200);
    expect(body).toMatchObject({ prompt: 'Do something else.', revision: 1 });
    const grant = await held(subscription);
    expect(grant).toMatchObject({
      scheduleRevision: 1,
      tools: [{ agentId: AGENT, tools: ['web_search'] }],
    });
    expect(grant.absoluteExpiresAtMs - grant.grantedAtMs).toBe(24 * HOUR);
    expect(grant.grantedAtMs).toBeGreaterThanOrEqual(before);
    expect((await run(subscription)).loaded).toEqual(['web_search']);
  });

  it.each([
    ['turns it on', { enabled: true }],
    ['edits nothing', {}],
  ])('renews with a save that %s', async (_what, patch) => {
    const subscription = await allowed();
    await expire(subscription);
    await save(subscription, await view(subscription), patch).expect(200);
    expect(await held(subscription)).toMatchObject({
      scheduleRevision: 1,
      tools: [{ agentId: AGENT, tools: ['web_search'] }],
    });
    expect((await view(subscription)).state).toBe('active');
  });

  it('turns access to the whole agent into the tools it has at that moment, by name', async () => {
    const subscription = await made();
    await grant(subscription, { everything: true });
    const shown = await view(subscription);
    expect(shown).toMatchObject({
      state: 'active',
      renewal: { tools: ['file_search', 'web_search'] },
    });
    await save(subscription, shown).expect(200);
    const stored = await held(subscription);
    expect(stored).not.toHaveProperty('everything');
    expect(stored.tools).toEqual([{ agentId: AGENT, tools: ['file_search', 'web_search'] }]);
    nodes[AGENT].tools.push('execute_code');
    expect((await run(subscription)).loaded).toEqual(['web_search', 'file_search']);
  });

  describe('a whole server and all skills of an agent', () => {
    const [ONE, TWO] = ['a'.repeat(24), 'b'.repeat(24)];
    const singles = ['read_mcp_orders', 'write_mcp_orders'];

    /** A grant made before each tool was named, which holds the groups as they are. */
    async function heldWhole(...tools: string[]) {
      const subscription = await made();
      await grant(subscription, { tools: [{ agentId: AGENT, tools }] });
      return subscription;
    }

    it('are offered and allowed one by one, without what is added later', async () => {
      nodes[AGENT] = { tools: [WHOLE], skills_enabled: true };
      skills.set(ONE, 'Release notes');
      const subscription = await allowed(['read_mcp_orders', `skills:${ONE}`]);
      const shown = await view(subscription);
      expect(shown.tools).toMatchObject({
        offered: ['read_mcp_orders', `skills:${ONE}`, 'write_mcp_orders'],
        allowed: ['read_mcp_orders', `skills:${ONE}`],
        labels: { [`skills:${ONE}`]: 'Release notes' },
      });
      serverTools = [...singles, 'remove_mcp_orders'];
      skills.set(TWO, 'Later');
      const { loaded, input } = await run(subscription, [
        WHOLE,
        'skills',
        `skills:${ONE}`,
        `skills:${TWO}`,
      ]);
      expect(loaded).toEqual(['read_mcp_orders', `skills:${ONE}`]);
      const execution = grantExecution(input.context)!;
      expect(execution.grants(AGENT, 'orders', 'read')).toBe(true);
      expect(execution.grants(AGENT, 'orders', 'write')).toBe(false);
      // The server is made ready for the run, and the agent may use the skill it was given.
      expect(execution.grants(AGENT, 'orders', ClientConstants.mcp_all)).toBe(true);
      expect(execution.grantsTool(AGENT, 'skills')).toBe(true);
      const later = await view(subscription);
      expect(later.tools.offered).toEqual(
        expect.arrayContaining(['remove_mcp_orders', `skills:${TWO}`]),
      );
      await save(subscription, later).expect(200);
      expect((await held(subscription)).tools).toEqual([
        { agentId: AGENT, tools: ['read_mcp_orders', `skills:${ONE}`] },
      ]);
    });

    it('become single items with the next save, where a grant holds them whole', async () => {
      nodes[AGENT] = { tools: [WHOLE], skills_enabled: true };
      skills.set(ONE, 'Release notes');
      const subscription = await heldWhole(WHOLE, 'skills');
      expect((await run(subscription, [WHOLE, 'skills'])).loaded).toEqual([WHOLE, 'skills']);
      const shown = await view(subscription);
      expect(shown.renewal?.tools).toEqual([
        'read_mcp_orders',
        `skills:${ONE}`,
        'write_mcp_orders',
      ]);
      await save(subscription, shown).expect(200);
      expect((await held(subscription)).tools).toEqual([
        { agentId: AGENT, tools: ['read_mcp_orders', `skills:${ONE}`, 'write_mcp_orders'] },
      ]);
    });

    it('keep what was allowed, and gain nothing, while the server does not answer', async () => {
      nodes[AGENT] = { tools: [WHOLE, 'web_search'] };
      const subscription = await allowed(['read_mcp_orders', 'web_search']);
      serverTools = new Error('unreachable');
      const shown = await view(subscription);
      expect(shown.tools).toMatchObject({
        offered: ['read_mcp_orders', 'web_search'],
        unread: [WHOLE],
      });
      await save(subscription, shown).expect(200);
      expect((await held(subscription)).tools).toEqual([
        { agentId: AGENT, tools: ['read_mcp_orders', 'web_search'] },
      ]);
      const never = await made();
      expect((await view(never)).tools).toMatchObject({ offered: ['web_search'], unread: [WHOLE] });
    });

    it('stay whole only for a grant that held them so, until the server answers a save', async () => {
      nodes[AGENT] = { tools: [WHOLE] };
      const subscription = await heldWhole(WHOLE);
      serverTools = new Error('unreachable');
      const { absoluteExpiresAtMs } = await held(subscription);
      const shown = await view(subscription);
      expect(shown.renewal?.expiresAtMs).toBe(absoluteExpiresAtMs);
      await save(subscription, shown).expect(200);
      // For no longer than it had: what the server gains meanwhile was not seen by its owner.
      expect(await held(subscription)).toMatchObject({
        absoluteExpiresAtMs,
        tools: [{ agentId: AGENT, tools: [WHOLE] }],
      });
      serverTools = singles;
      const next = await subscriptions.get(subscription.id);
      await save(next!, await view(subscription)).expect(200);
      expect((await held(subscription)).tools).toEqual([{ agentId: AGENT, tools: singles }]);
    });

    it('are not brought back whole once the grant has ended', async () => {
      nodes[AGENT] = { tools: [WHOLE] };
      const subscription = await heldWhole(WHOLE);
      await expire(subscription);
      serverTools = new Error('unreachable');
      const shown = await view(subscription);
      expect(shown.tools).toMatchObject({ offered: [], unread: [WHOLE] });
      expect(shown).not.toHaveProperty('renewal');
    });

    it('do not take a tool for a skill because of how it is named', async () => {
      const lookalike = 'skills:delete_mcp_orders';
      nodes[AGENT] = { tools: [WHOLE], skills_enabled: true };
      serverTools = [lookalike];
      skills.set(ONE, 'Release notes');
      const subscription = await heldWhole('skills');
      const shown = await view(subscription);
      expect(shown.tools).toMatchObject({
        offered: [`skills:${ONE}`, lookalike],
        kept: [`skills:${ONE}`],
      });
      expect(shown.renewal?.tools).toEqual([`skills:${ONE}`]);
      // Nor does the tool, once allowed, let the agent use its skills.
      const only = await heldWhole(lookalike);
      const { input, loaded } = await run(only, [WHOLE]);
      expect(loaded).toEqual([lookalike]);
      expect(grantExecution(input.context)!.grantsTool(AGENT, 'skills')).toBe(false);
    });

    describe('of a server with the delimiter in its name', () => {
      const github = 'github_mcp_server';
      const [key, group] = [`read_mcp_${github}`, `${ClientConstants.mcp_all}_mcp_${github}`];
      const item = mcpToolItem(github, 'read')!;

      beforeEach(() => {
        nodes[AGENT] = { tools: [group] };
        serverTools = [key];
        reachable = [github];
      });

      it.each([
        ['alone', [github], true],
        ['beside a server its name ends with', ['server', github], true],
        ['after it was removed', ['orders'], false],
        ['after it was replaced by a server its name ends with', ['server'], false],
      ])('are offered, stored and used: %s', async (_when, names, used) => {
        const subscription = await allowed([item]);
        expect((await held(subscription)).tools).toEqual([{ agentId: AGENT, tools: [item] }]);
        reachable = names;
        const { input, loaded } = await run(subscription, [group, key]);
        expect(loaded).toEqual(used ? [key] : []);
        const execution = grantExecution(input.context)!;
        // A call names the server it goes to, whatever the key was read as.
        expect(execution.grants(AGENT, github, 'read')).toBe(true);
        expect(execution.grants(AGENT, 'server', 'read_mcp_github')).toBe(false);
        if (!used) return;
        const shown = await view(subscription);
        expect(shown.tools).toMatchObject({ offered: [item], kept: [item] });
        await save(subscription, shown).expect(200);
        expect((await held(subscription)).tools).toEqual([{ agentId: AGENT, tools: [item] }]);
      });

      it('are left out alone where the servers cannot be read, and an abort still ends the run', async () => {
        nodes[AGENT] = { tools: [group, 'web_search'] };
        const subscription = await allowed([item, 'web_search']);
        const warn = jest.spyOn(logger, 'warn');
        for (const failing of [new Error('unreachable'), new Promise<never>(() => undefined)]) {
          warn.mockClear();
          reachable = failing;
          expect((await run(subscription)).loaded).toEqual(['web_search']);
          expect(warn).toHaveBeenCalledTimes(1);
        }
        warn.mockRestore();
        const stop = new AbortController();
        const started = run(subscription, undefined, stop.signal);
        stop.abort(new Error('stopped'));
        await expect(started).rejects.toThrow('stopped');
      });

      it('are not used once their own server is gone, also when the key still reads the same', async () => {
        nodes[AGENT] = { tools: [`${ClientConstants.mcp_all}_mcp_server`] };
        reachable = ['server'];
        const subscription = await allowed([mcpToolItem('server', 'read_mcp_github')!]);
        reachable = ['orders'];
        expect((await run(subscription, [key])).loaded).toEqual([]);
      });

      it("are not an agent's own entry that has the text of the stored form", async () => {
        const subscription = await allowed([item]);
        expect((await run(subscription, [item, key])).loaded).toEqual([key]);
      });

      it('are not used as the longer name once a server of that name appears', async () => {
        nodes[AGENT] = { tools: [`${ClientConstants.mcp_all}_mcp_server`] };
        reachable = ['server'];
        const subscription = await allowed([mcpToolItem('server', 'read_mcp_github')!]);
        expect((await run(subscription)).loaded).toEqual([key]);
        reachable = ['server', github];
        const { input, loaded } = await run(subscription);
        expect(loaded).toEqual([]);
        expect(grantExecution(input.context)!.grants(AGENT, github, 'read')).toBe(false);
        expect((await view(subscription)).tools).toMatchObject({ offered: [], unclear: [key] });
      });

      it('are not used by a stored key, and start unticked for it', async () => {
        const subscription = await heldWhole(key);
        for (const names of [[github], ['server'], ['server', github]]) {
          reachable = names;
          const { input, loaded } = await run(subscription, [group, key]);
          expect(loaded).toEqual([]);
          const execution = grantExecution(input.context)!;
          expect(execution.grants(AGENT, github, 'read')).toBe(false);
          expect(execution.grants(AGENT, 'server', 'read_mcp_github')).toBe(false);
        }
        expect((await view(subscription)).tools).toMatchObject({
          offered: [item],
          allowed: [],
          kept: [],
        });
      });

      it('come from access to the whole server with the next save', async () => {
        const subscription = await heldWhole(group);
        expect((await run(subscription)).loaded).toEqual([group]);
        const shown = await view(subscription);
        expect(shown.renewal?.tools).toEqual([item]);
        await save(subscription, shown).expect(200);
        expect((await held(subscription)).tools).toEqual([{ agentId: AGENT, tools: [item] }]);
        expect((await run(subscription)).loaded).toEqual([key]);
      });
    });

    it('are not brought back tool by tool once the owner revoked them', async () => {
      nodes[AGENT] = { tools: [WHOLE, 'web_search'], skills_enabled: true };
      skills.set(ONE, 'Release notes');
      const subscription = await heldWhole(WHOLE, 'skills', 'web_search');
      const { revision } = await view(subscription);
      await host.service.revoke(identityOf(subscription), revision!);
      const shown = await view(subscription);
      expect(shown.state).toBe('revoked');
      expect(shown.tools.offered).toEqual([...singles, `skills:${ONE}`, 'web_search'].sort());
      expect(shown.tools.kept).toEqual(['web_search']);
      // Nor by a confirmation that does not say which tools.
      await host.service.confirm(identityOf(subscription), {
        offerDigest: shown.offer!.digest,
        expectedRevision: shown.revision,
        lifetimeHours: 1,
        allow: {},
      });
      expect((await held(subscription)).tools).toEqual([{ agentId: AGENT, tools: ['web_search'] }]);
    });

    it('are each named above the button for access that has ended', async () => {
      nodes[AGENT] = { tools: [WHOLE], skills_enabled: true };
      skills.set(ONE, 'Release notes');
      const subscription = await heldWhole(WHOLE, 'skills');
      await expire(subscription);
      const shown = await view(subscription);
      const all = [...singles, `skills:${ONE}`].sort();
      expect(shown).toMatchObject({ state: 'expired', renewal: { tools: all } });
      await save(subscription, shown).expect(200);
      expect((await held(subscription)).tools).toEqual([{ agentId: AGENT, tools: all }]);
    });

    it.each([
      ['a tool', ['My orders'], 'read_mcp_My orders', 'read_mcp_My_orders'],
      [
        'a tool held apart from its server',
        ['a_mcp_My orders'],
        'read_mcp_a_mcp_My orders',
        'read_mcp_a_mcp_My_orders',
      ],
    ])(
      "keep %s its agent has by the server's own name, also once the agent is set up",
      async (_what, names, raw, healed) => {
        nodes[AGENT] = { tools: [raw] };
        reachable = names;
        const { offered } = (await view(await made())).tools;
        const { loaded } = await run(await allowed(offered), [raw, healed]);
        expect(loaded).toEqual([raw, healed]);
      },
    );

    it("keep the marker of a server under either spelling of the server's name", async () => {
      const marker = (name: string) => `${ClientConstants.mcp_server}_mcp_${name}`;
      nodes[AGENT] = { tools: [] };
      const subscription = await heldWhole('read_mcp_My_orders');
      const spellings = [marker('My orders'), marker('My_orders')];
      const { loaded } = await run(subscription, [...spellings, marker('orders')]);
      expect(loaded).toEqual(spellings);
    });

    it('tell a skill on offer from one of its name that was allowed before', async () => {
      nodes[AGENT] = { tools: [], skills: [ONE], skills_enabled: true };
      skills.set(ONE, 'Release notes').set(TWO, 'Release notes');
      const subscription = await heldWhole(`skills:${TWO}`);
      const { labels } = (await view(subscription)).tools;
      expect(labels![`skills:${ONE}`]).toBe('Release notes (Ada)');
    });

    it('say that the skills could not be listed, and name the ones allowed before', async () => {
      nodes[AGENT] = { tools: [], skills_enabled: true };
      skills.set(ONE, 'Release notes');
      const subscription = await allowed([`skills:${ONE}`]);
      const never = await made();
      for (let i = 0; i < MAX_RUN_GRANT_ITEMS; i++)
        skills.set(i.toString(16).padStart(24, '0'), `skill ${i}`);
      expect((await view(subscription)).tools).toMatchObject({
        offered: [`skills:${ONE}`],
        unread: ['skills'],
        labels: { [`skills:${ONE}`]: 'Release notes' },
      });
      expect(await view(never)).toMatchObject({
        state: 'missing',
        tools: { offered: [], unread: ['skills'] },
      });
      const { states } = await host.grantStates({ ownerId: OWNER, tenantId: null });
      expect(states[never.id]).toBe('missing');
    });

    it('are said to be unread to an owner who creates a trigger', async () => {
      nodes[AGENT] = { tools: [WHOLE] };
      serverTools = new Error('unreachable');
      const { body } = await request(app)
        .post('/offer')
        .set('x-user', OWNER)
        .send({ agentId: AGENT })
        .expect(200);
      expect(body).toMatchObject({ state: 'missing', tools: { offered: [], unread: [WHOLE] } });
    });

    describe('when the owner signs in', () => {
      const signIn = () =>
        host.renewGrants(
          { ownerId: OWNER, tenantId: null },
          { signal: new AbortController().signal, concurrency: 4 },
        );

      it('are renewed as stored, by name, and one held whole is left to end', async () => {
        nodes[AGENT] = { tools: [WHOLE, 'web_search'], skills_enabled: true };
        skills.set(ONE, 'Release notes');
        const items = [...singles, `skills:${ONE}`, 'web_search'].sort();
        const named = await allowed(items, 168);
        const older = await Promise.all([heldWhole(WHOLE), heldWhole('skills')]);
        for (const subscription of [named, ...older]) await expire(subscription, 168);
        const before = await held(named);
        const ended = await Promise.all(older.map(held));
        serverTools = [...singles, 'remove_mcp_orders'];
        skills.set(TWO, 'Later');
        nodes[AGENT].tools.push('file_search');
        nodes[AGENT].agent_ids = ['agent_later'];
        nodes.agent_later = { tools: [WHOLE, 'web_search'] };

        await signIn();

        const after = await held(named);
        const { grantedAtMs, absoluteExpiresAtMs } = after;
        expect(absoluteExpiresAtMs).toBeGreaterThan(Date.now() + 167 * HOUR);
        expect(after).toEqual({ ...before, grantedAtMs, absoluteExpiresAtMs });
        expect(after.tools).toEqual([{ agentId: AGENT, tools: items }]);
        expect(await Promise.all(older.map(held))).toEqual(ended);
        // Which its owner then allows by name.
        expect((await view(older[0])).renewal?.tools).toEqual(
          expect.arrayContaining(['read_mcp_orders', 'remove_mcp_orders']),
        );
      });

      it('are renewed as stored while they cannot be listed, without waiting for it', async () => {
        nodes[AGENT] = { tools: [WHOLE], skills_enabled: true };
        skills.set(ONE, 'Release notes');
        const items = ['read_mcp_orders', `skills:${ONE}`];
        const subscription = await allowed(items, 168);
        for (let i = 0; i < MAX_RUN_GRANT_ITEMS; i++)
          skills.set(i.toString(16).padStart(24, '0'), `skill ${i}`);
        const many = Array.from({ length: MAX_RUN_GRANT_ITEMS + 1 }, (_, i) => `t${i}_mcp_orders`);
        for (const answer of [
          new Error('unreachable'),
          new Promise<never>(() => undefined),
          many,
          [],
        ]) {
          await expire(subscription, 168);
          serverTools = answer;
          await signIn();
          const grant = await held(subscription);
          expect(grant.absoluteExpiresAtMs).toBeGreaterThan(Date.now() + 167 * HOUR);
          expect(grant.tools).toEqual([{ agentId: AGENT, tools: items }]);
        }
        expect(await view(subscription)).toMatchObject({ state: 'active', renewsOnSignIn: true });
      });
    });

    it('are not asked of a server for the list of triggers', async () => {
      nodes[AGENT] = { tools: [WHOLE] };
      const subscription = await allowed(singles);
      serverTools = new Error('asked');
      expect(await host.grantStates({ ownerId: OWNER, tenantId: null })).toMatchObject({
        states: { [subscription.id]: 'active' },
      });
    });
  });

  describe('allowed as the trigger is created', () => {
    const offered = async (user = OWNER) =>
      (await request(app).post('/offer').set('x-user', user).send({ agentId: AGENT }).expect(200))
        .body as RunGrantView;
    const create = (authorization?: object, extra: object = {}, user = OWNER) =>
      request(app)
        .post('/')
        .set('x-user', user)
        .send({
          ...draft,
          connection: connectionId,
          filters: { repositories: ['acme/widgets'] },
          ...extra,
          authorization,
        });
    const choice = (shown: RunGrantView, tools: string[]) => ({
      offerDigest: shown.offer!.digest,
      lifetimeHours: shown.offer!.maxLifetimeHours,
      allow: {},
      tools,
    });
    const stored = () => mongoose.models.AgentEventSubscription.countDocuments({});

    it('gives its runs exactly the tools its owner chose, and none added later', async () => {
      const shown = await offered();
      expect(shown.tools.offered).toEqual(['file_search', 'web_search']);
      const { body } = await create(choice(shown, ['web_search'])).expect(201);
      expect(body).not.toHaveProperty('grant');
      expect(await held(body)).toMatchObject({
        scheduleRevision: 0,
        tools: [{ agentId: AGENT, tools: ['web_search'] }],
      });
      nodes[AGENT].tools.push('execute_code');
      expect((await run(body)).loaded).toEqual(['web_search']);
    });

    it('gives none without a choice, as before', async () => {
      const { body } = await create().expect(201);
      expect(await held(body)).toBeUndefined();
      expect((await run(body)).loaded).toEqual([]);
    });

    it.each([
      ['asks for the whole agent', 409, { everything: true, tools: undefined }, {}],
      ['names a tool that was not on offer', 409, { tools: ['execute_code'] }, {}],
      ['asks for longer than the maximum', 409, { lifetimeHours: 169 }, {}],
      [
        'brings workspaces nobody named beside the tools',
        400,
        {},
        { codeWorkspaces: [{ environmentId: 'byom', workspaceId: 'new' }] },
      ],
    ])('stores no trigger when the request %s', async (_what, status, change, extra) => {
      const before = await stored();
      const authorization = { ...choice(await offered(), ['web_search']), ...change };
      await create(authorization, extra).expect(status);
      expect(await stored()).toBe(before);
    });

    it('stores no trigger when the tools changed since, or the choice was made by another user', async () => {
      const before = await stored();
      const shown = await offered();
      await create(choice(shown, ['web_search']), {}, OTHER).expect(409);
      nodes[AGENT].tools.push('execute_code');
      await create(choice(shown, ['web_search'])).expect(409, {
        code: 'subscription_grant_changed',
      });
      expect(await stored()).toBe(before);
    });

    it('offers nothing of an agent the user may not use', async () => {
      access.mockResolvedValue('forbidden');
      const { body } = await request(app).post('/offer').send({ agentId: AGENT }).expect(403);
      expect(body).toEqual({ code: 'consent_forbidden' });
    });
  });

  it('never lasts longer than the maximum now', async () => {
    const subscription = await allowed(['web_search'], 168);
    await mongoose.models.AgentEventSubscription.collection.updateOne(
      { id: subscription.id },
      { $set: { 'grant.grantedAtMs': Date.now() - 1000 * HOUR } },
    );
    expect((await view(subscription)).renewal?.lifetimeHours).toBe(
      DEFAULT_RUN_GRANT_LIFETIME_HOURS,
    );
  });

  it('is not renewed by an event, by its retry, or by another user, one who may use the agent too', async () => {
    const subscription = await allowed();
    await expire(subscription);
    const before = await held(subscription);
    const shown = await view(subscription);
    const { input } = await run(subscription);
    await expect(place(inputFor(input.req as TriggerRequest))).rejects.toMatchObject({
      refusal: 'duplicate',
    });
    await save(subscription, shown, undefined, OTHER).expect(404, {
      code: 'subscription_not_found',
    });
    // Nor by an edit of the owner's that does not ask for it.
    await request(app).patch(`/${subscription.id}`).send({ enabled: false }).expect(200);
    expect(await held(subscription)).toEqual({ ...before, scheduleRevision: 1 });
  });

  it('saves nothing when the tools changed since the owner was shown them', async () => {
    const subscription = await allowed();
    const before = await held(subscription);
    const shown = await view(subscription);
    nodes[AGENT].tools.push('execute_code');
    await save(subscription, shown).expect(409, { code: 'subscription_grant_changed' });
    expect(await subscriptions.get(subscription.id)).toMatchObject({
      prompt: draft.prompt,
      revision: 0,
    });
    expect(await held(subscription)).toEqual(before);
    // Shown again, the new tool is on offer and not among what the save allows.
    expect(await view(subscription)).toMatchObject({
      tools: { offered: expect.arrayContaining(['execute_code']) },
      renewal: { tools: ['web_search'] },
    });
  });

  it('gives a tool only to the agent it was allowed for', async () => {
    nodes[AGENT].tools.push('lookup_mcp_orders');
    const subscription = await allowed(['lookup_mcp_orders']);
    nodes[AGENT].agent_ids = ['agent_helper'];
    nodes.agent_helper = { tools: ['lookup_mcp_orders'] };
    const shown = await view(subscription);
    await save(subscription, shown).expect(200);
    const only = { tools: [{ agentId: AGENT, tools: ['lookup_mcp_orders'] }] };
    expect(await held(subscription)).toMatchObject(only);
    // Tool access chooses by name, so it must not tick what would allow the helper too.
    const { offer, revision, tools } = await view(subscription);
    expect(tools).toMatchObject({
      offered: expect.arrayContaining(['lookup_mcp_orders']),
      kept: [],
    });
    // Nor is the helper allowed by a confirmation that chooses no tools.
    await host.service.confirm(identityOf(subscription), {
      offerDigest: offer!.digest,
      expectedRevision: revision,
      lifetimeHours: 24,
      allow: {},
    });
    expect(await held(subscription)).toMatchObject(only);
  });

  it('takes as many tools as a grant can hold, and says when one agent has more', async () => {
    const many = (count: number, prefix = 'a') =>
      Array.from({ length: count }, (_, i) => `${prefix}${i}_mcp_orders`);
    const confirm = (id: string, { offer, revision }: RunGrantView, tools: string[]) =>
      request(app).post(`/${id}/grant`).send({
        offerDigest: offer!.digest,
        expectedRevision: revision,
        lifetimeHours: 24,
        allow: {},
        tools,
      });
    nodes[AGENT] = { tools: many(MAX_RUN_GRANT_ITEMS), agent_ids: ['agent_helper'] };
    nodes.agent_helper = { tools: many(10, 'b') };
    const subscription = await made();
    const full = await view(subscription);
    expect(full.tools.offered).toHaveLength(MAX_RUN_GRANT_ITEMS + 10);
    await confirm(subscription.id, full, full.tools.offered).expect(200);

    nodes[AGENT].tools = many(MAX_RUN_GRANT_ITEMS + 1);
    const over = await view(subscription);
    await confirm(subscription.id, over, over.tools.offered).expect(400, { code: 'consent_limit' });
    const { body: offer } = await request(app).post('/offer').send({ agentId: AGENT }).expect(200);
    const authorization = {
      offerDigest: offer.offer.digest,
      lifetimeHours: 24,
      allow: {},
      tools: offer.tools.offered,
    };
    await request(app)
      .post('/')
      .send({
        ...draft,
        connection: connectionId,
        filters: { repositories: ['acme/widgets'] },
        authorization,
      })
      .expect(400, { code: 'subscription_grant_limit' });
    // One stored for the whole agent has no list of its own until a save names the tools.
    const whole = await made();
    await grant(whole, { everything: true });
    const before = await held(whole);
    await save(whole, await view(whole)).expect(400, { code: 'subscription_grant_limit' });
    expect(await held(whole)).toEqual(before);
  });

  it('brings back no access that was revoked or never given', async () => {
    const revoked = await allowed();
    const shown = await view(revoked);
    await host.service.revoke(identityOf(revoked), shown.revision!);
    await save(revoked, shown).expect(409);
    const now = await view(revoked);
    expect(now.renewal).toBeUndefined();
    await save(revoked, now).expect(409, { code: 'subscription_grant_changed' });
    const never = await made();
    await save(never, await view(never)).expect(400);
    expect(await held(never)).toBeUndefined();
  });

  it('keeps a revocation that lands while the save is being written', async () => {
    const subscription = await allowed();
    const shown = await view(subscription);
    const update = subscriptions.update;
    jest.spyOn(subscriptions, 'update').mockImplementationOnce(async (...args) => {
      await host.service.revoke(identityOf(subscription), shown.revision!);
      return update(...args);
    });
    await save(subscription, shown).expect(409);
    expect((await view(subscription)).state).toBe('revoked');
  });

  it('leaves new workspaces for the owner to allow where they are named', async () => {
    const subscription = await allowed();
    const codeWorkspaces = [{ environmentId: 'byom', workspaceId: 'new' }];
    await save(subscription, await view(subscription), { codeWorkspaces }).expect(400);
    const edited = await subscriptions.update(subscription.id, OWNER, { codeWorkspaces });
    if (!edited.ok) throw new Error('Expected the edit to be stored');
    const shown = await view(edited.value);
    expect(shown.renewal).toBeUndefined();
    await save(edited.value, shown).expect(409);
  });

  /** Pauses a run, changes the subscription, and answers what resuming the run comes to. */
  async function resumedAfter(
    subscription: Subscription,
    change: () => Promise<unknown>,
  ): Promise<string> {
    const first = delivery(subscription.id);
    const conversationId = String(first.body?.conversationId);
    jobStore.set(conversationId, { status: 'running', createdAt: NOW });
    const turn = inputFor(first);
    await place(turn);
    await host.settle({
      executionContext: turn.executionContext,
      jobCreatedAt: NOW,
      status: 'requires_action',
    });
    await change();
    const req = { user: { id: OWNER }, body: { agent_id: AGENT, conversationId } };
    const trigger = turn.executionContext!.source as SavedRun['trigger'];
    return outcome(
      inputFor(req, restoreExecutionContext(req, { userId: OWNER, agent_id: AGENT, trigger })),
    );
  }

  it('does not carry a run that paused before the edit on under the renewed access', async () => {
    const subscription = await allowed();
    const change = async () => save(subscription, await view(subscription)).expect(200);
    expect(await resumedAfter(subscription, change)).toBe('binding_mismatch');
    expect(await latest(subscription)).toMatchObject({ status: 'interrupted' });
  });

  it.each([
    ['carries on a run its owner allowed long before', 10 * 60_000, 'placed'],
    ['takes access given as the run began for a save it missed', 1000, 'binding_mismatch'],
  ])('%s, once turned off and on', async (_what, age, result) => {
    const subscription = await allowed();
    await mongoose.models.AgentEventSubscription.collection.updateOne(
      { id: subscription.id },
      { $set: { 'grant.grantedAtMs': Date.now() - age } },
    );
    const toggle = async () => {
      await subscriptions.update(subscription.id, OWNER, { enabled: false });
      await subscriptions.update(subscription.id, OWNER, { enabled: true });
    };
    expect(await resumedAfter(subscription, toggle)).toBe(result);
  });

  describe('an item its person chose no tools for', () => {
    const ITEM = 'github:pr:1#42';
    async function follow(item: string, tools?: boolean) {
      const made = await subscriptions.create(OWNER, {
        ...draft,
        connection: connectionId,
        madeBy: 'agent',
      });
      await grant(made, { tools: [{ agentId: AGENT, tools: ['web_search'] }] });
      const req = delivery(made.id);
      const watches = createWatches(mongoose);
      await watches.add(
        OWNER,
        {
          item,
          tools,
          label: item,
          madeBy: 'agent',
          agentId: AGENT,
          subscription: made.id,
          connection: connectionId,
          conversationId: String(req.body?.conversationId),
        },
        { max: 5, ttlMs: HOUR },
      );
      host = build({ watches });
      return req;
    }
    const loads = async (req: ReturnType<typeof delivery>, detail?: object) => {
      if (detail) Object.assign(req.body?.agentTrigger as object, { detail });
      const input = inputFor(req);
      await place(input);
      return grantExecution(input.context)!.narrow(AGENT, ['web_search']);
    };

    it('runs its turns without the tools the trigger allows', async () => {
      expect(await loads(await follow(ITEM, false), { item: { key: ITEM } })).toEqual([]);
    });

    it('runs the turns of another item in the same chat with them', async () => {
      const req = await follow('github:pr:1#43', false);
      expect(await loads(req, { item: { key: ITEM } })).toEqual(['web_search']);
    });

    it('goes without where the turn does not say which item it is about', async () => {
      expect(await loads(await follow(ITEM, false))).toEqual([]);
    });

    it('uses them where nothing was said against it', async () => {
      expect(await loads(await follow(ITEM), { item: { key: ITEM } })).toEqual(['web_search']);
    });
  });

  describe('what a run that went without its tools leaves on record', () => {
    const finish = async (subscription: Subscription, tools?: string[]) => {
      const { input, loaded } = await run(subscription, tools);
      await new Promise(setImmediate);
      return { loaded, input };
    };
    const reason = async (subscription: Subscription) => {
      // Written beside the run, not awaited by it.
      for (let attempt = 0; attempt < 50; attempt++) {
        const { withheld } = await latest(subscription);
        if (withheld) return withheld;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return undefined;
    };

    it.each([
      ['had ended', 'consent_expired', async (s: Subscription) => void (await expire(s))],
      [
        'was revoked',
        'consent_revoked',
        async (s: Subscription) => host.service.revoke(identityOf(s), (await view(s)).revision!),
      ],
      [
        'was left behind by an edit',
        'binding_mismatch',
        async (s: Subscription) =>
          void (await subscriptions.update(s.id, OWNER, { prompt: 'Do something else.' })),
      ],
    ])('says why, when access %s', async (_when, code, end) => {
      const subscription = await allowed();
      await end(subscription);
      expect((await finish(subscription)).loaded).toEqual([]);
      expect(await reason(subscription)).toBe(code);
    });

    it('says so when access ends between loading a tool and calling it', async () => {
      const subscription = await allowed();
      const endsAt = Date.now() + 1500;
      await mongoose.models.AgentEventSubscription.collection.updateOne(
        { id: subscription.id },
        { $set: { 'grant.absoluteExpiresAtMs': endsAt } },
      );
      const { input } = await finish(subscription);
      await new Promise((resolve) => setTimeout(resolve, endsAt - Date.now() + 5));
      expect(grantExecution(input.context)!.grantsTool(AGENT, 'web_search')).toBe(false);
      expect(await reason(subscription)).toBe('consent_expired');
    });

    it('says nothing for a tool the owner left out, or an agent with no tools', async () => {
      const chosen = await allowed();
      await finish(chosen);
      const bare = await made();
      nodes[AGENT].tools = [];
      await finish(bare);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await latest(chosen)).not.toHaveProperty('withheld');
      expect(await latest(bare)).not.toHaveProperty('withheld');
      // Which is also nothing for its owner to look into.
      expect(await host.grantStates({ ownerId: OWNER, tenantId: null })).toMatchObject({
        states: { [bare.id]: 'unsupported' },
      });
    });
  });
});

describe('the later turns of a run a subscription started', () => {
  const saved = (subscription: Subscription): SavedRun => ({
    userId: OWNER,
    agent_id: AGENT,
    trigger: createTriggerExecutionContext(delivery(subscription.id))!
      .source as SavedRun['trigger'],
  });

  it('puts a resumed run under the grant again, with the approvals its owner gave', async () => {
    const subscription = await made();
    await grant(subscription, { everything: true });
    const first = delivery(subscription.id);
    const conversationId = String(first.body?.conversationId);
    jobStore.set(conversationId, { status: 'running', createdAt: NOW });
    const turn = inputFor(first);
    await place(turn);
    await host.settle({
      executionContext: turn.executionContext,
      jobCreatedAt: NOW,
      status: 'requires_action',
    });
    // The owner's own request to resume: the saved job names the trigger, not the request.
    const req = { user: { id: OWNER }, body: { agent_id: AGENT, conversationId } };
    const executionContext = restoreExecutionContext(req, {
      userId: OWNER,
      agent_id: AGENT,
      trigger: turn.executionContext!.source as SavedRun['trigger'],
    });
    const input = inputFor(req, executionContext, { approvedToolCalls: ['call_1'] });
    const attach = jest.spyOn(host.execution, 'attach');
    await place(input);
    expect(grantExecution(input.context)).toMatchObject({ stage: 'resume', enrolled: true });
    expect(attach).toHaveBeenCalledWith(input.context, identityOf(subscription), 'resume', false, {
      approvedToolCalls: ['call_1'],
      principal: { userId: OWNER },
      withheld: expect.any(Function),
    });
  });

  it('carries no approval into a fresh delivery, whatever the request says', async () => {
    const subscription = await made();
    const input = inputFor(delivery(subscription.id), undefined, { approvedToolCalls: ['call_1'] });
    const attach = jest.spyOn(host.execution, 'attach');
    await place(input);
    expect(attach).toHaveBeenCalledWith(input.context, identityOf(subscription), 'invoke', false, {
      principal: { userId: OWNER },
      withheld: expect.any(Function),
    });
  });

  it('asks whether the subscription is live again when the run resumes', async () => {
    const subscription = await made();
    await grant(subscription, { everything: true });
    const job = saved(subscription);
    await subscriptions.update(subscription.id, OWNER, { enabled: false });
    const executionContext = restoreExecutionContext({ user: { id: OWNER } }, job);
    expect(await outcome(inputFor(delivery(subscription.id), executionContext))).toBe(
      'binding_mismatch',
    );
  });

  it('puts the turn that reports background work under the subscription, as a completion', async () => {
    const subscription = await made();
    await grant(subscription, { everything: true });
    const req: TriggerRequest = {
      user: { id: OWNER },
      ...asTurn({ triggered: true }),
      body: {
        agent_id: 'descendant',
        conversationId: 'conversation',
        clientRequestId: 'trigger_wakeup',
        agentEvent: { id: 'wake-1', type: 'task.completed', occurredAt: NOW },
        agentCompletion: {
          version: 1,
          sourceId: 'subagent-completion',
          trigger: {
            subject: { kind: 'subscription', id: subscription.id },
            origin: { agentId: AGENT },
          },
        },
      },
    };
    const input = inputFor(req);
    await place(input);
    expect(grantExecution(input.context)).toMatchObject({
      identity: identityOf(subscription),
      stage: 'invoke',
      completion: true,
    });
  });
});

describe("the subscription's readiness check", () => {
  const warehouse = { type: 'streamable-http' as const, url: 'https://warehouse.example/mcp' };
  const config = {
    interfaceConfig: {},
    endpoints: { agents: { capabilities: [AgentCapabilities.tools] } },
    mcpConfig: { warehouse },
  } as unknown as AppConfig;
  const mcp = { [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true } };
  let connect: jest.Mock;
  /** The listing the warehouse answers with; it may say the owner's sign-in was refused. */
  let listing: () => MCPToolsSnapshot;

  const readiness = (): NonNullable<HostDeps['readiness']> => ({
    resolveAgentGraphAccess: async () => ({}) as AgentGraphAccessContext,
    getAgentGraphNodes: async (ids: string[]) =>
      ids.map((id) => ({
        id,
        provider: 'test',
        model: 'test',
        tools: ['query_mcp_warehouse'],
        agent_ids: [],
      })),
    getModelsConfig: async () => ({ test: ['test'] }),
    getRoleByName: async () => ({ permissions: { ...subscriber, ...mcp } }) as IRole,
    getUser: async (id: string) => ({ id, role: 'USER' }) as IUser,
    getAppConfig: async () => config,
    ensureConfigServers: async () => ({}),
    getServerConfigs: async () => ({ warehouse: { ...warehouse } }),
    findPluginAuthsByKeys: async () => [],
    connect,
  });

  beforeEach(() => {
    listing = () => ({
      tools: [{ name: 'query', inputSchema: { type: 'object' as const, properties: {} } }],
      complete: true,
    });
    connect = jest.fn(async () => ({ fetchToolsSnapshot: async () => listing() }));
    getAppConfig.mockResolvedValue(config as never);
  });
  afterEach(() => jest.restoreAllMocks());

  /** A subscription granted the whole agent, and a check of its servers for one delivery. */
  async function subscribed(overrides: Partial<HostDeps> = {}) {
    host = build({
      getRoleByName: async () => ({ permissions: { ...subscriber, ...mcp } }) as IRole,
      readiness: readiness(),
      ...overrides,
    });
    const subscription = await made();
    await grant(subscription, { everything: true });
    const check = () =>
      host.preflight!(AGENT, { id: OWNER }, { subscriptionId: subscription.id, concurrency: 2 });
    return { subscription, check };
  }

  it('is offered only to a host given what it reads', () => {
    expect(build().preflight).toBeUndefined();
    expect(build({ readiness: readiness() }).preflight).toEqual(expect.any(Function));
  });

  it('reuses a server found ready for five minutes when nothing sets how long', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
    const { check } = await subscribed();
    await expect(check()).resolves.toEqual([{ server: 'warehouse', status: 'ready' }]);
    clock.mockReturnValue(NOW + 300_000 - 1);
    await check();
    expect(connect).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(NOW + 300_000);
    await check();
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('reuses for as long as the deployment sets, and checks every delivery at 0', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
    const lasting = (readyTtlSeconds: number) =>
      getAppConfig.mockResolvedValue({
        ...config,
        endpoints: {
          agents: { capabilities: [AgentCapabilities.tools], events: { readyTtlSeconds } },
        },
      } as never);
    lasting(600);
    const longer = await subscribed();
    await longer.check();
    clock.mockReturnValue(NOW + 599_000);
    await longer.check();
    expect(connect).toHaveBeenCalledTimes(1);
    // Read from librechat.yaml alone: the base configuration, never one resolved for a user.
    expect(getAppConfig).toHaveBeenCalledWith({ baseOnly: true });
    connect.mockClear();
    lasting(0);
    const never = await subscribed();
    await never.check();
    await never.check();
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("checks a server again once one of the run's calls finds the owner's sign-in refused", async () => {
    const { subscription, check } = await subscribed();
    await check();
    const input = inputFor(delivery(subscription.id));
    await place(input);
    // What the MCP call path says when the server rejects or asks for the owner's sign-in.
    grantExecution(input.context)!.bind(AGENT, 'query').rejected!('warehouse');
    await check();
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('keeps reusing a server another call was refused by, or another owner was', async () => {
    const { subscription, check } = await subscribed();
    await check();
    const input = inputFor(delivery(subscription.id));
    await place(input);
    grantExecution(input.context)!.bind(AGENT, 'query').rejected!('docs');
    await check();
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('is told of a refused sign-in only by a call, never by its own check', async () => {
    const { check } = await subscribed();
    listing = () => ({ tools: [], complete: false, authenticationError: new Error('401') });
    await expect(check()).rejects.toMatchObject({ code: 'mcp_reauth_required' });
    listing = () => ({
      tools: [{ name: 'query', inputSchema: { type: 'object' as const, properties: {} } }],
      complete: true,
    });
    await check();
    await check();
    expect(connect).toHaveBeenCalledTimes(2);
  });
});

describe("a subscription's runs on record", () => {
  const runs = () => createTriggerRuns(mongoose);
  const refOf = (subscription: Subscription, req: TriggerRequest) => ({
    subject: { kind: 'subscription', id: subscription.id },
    delivery: { key: String(req.body?.clientRequestId), event: { occurredAt: NOW } },
  });
  const fields = [
    'status',
    'revision',
    'owner',
    'error',
    'conversationId',
    'jobCreatedAt',
  ] as const;
  const row = (subscription: Subscription, req: TriggerRequest) =>
    runs().get(refOf(subscription, req), [...fields]);
  const stored = (id: string) =>
    mongoose.models.AgentEventSubscription.findOne({ id }).lean<Record<string, unknown>>();
  const bounds = (settings: Record<string, number>) =>
    getAppConfig.mockImplementation(async (options) =>
      options?.baseOnly
        ? ({ endpoints: { agents: { events: { runs: settings } } } } as unknown as AppConfig)
        : unused(),
    );

  /** Why a run was not started: the record's own reason, or the grant check's. */
  async function refusal(input: SubscriptionInput): Promise<string> {
    try {
      await place(input);
      return 'placed';
    } catch (error) {
      if (error instanceof RunRefusal) return error.refusal;
      if (error instanceof RunGrantPolicyError) return error.failure.reason;
      throw error;
    }
  }

  /** When the generation a request runs in was created: what the chat route settles with. */
  const createdAt = (req: SubscriptionInput['req']) =>
    jobStore.get(String(req.body?.conversationId))?.createdAt;

  async function started(subscription: Subscription) {
    const req = delivery(subscription.id);
    // The chat route creates the run's generation before the run is initialized.
    jobStore.set(String(req.body?.conversationId), { status: 'running', createdAt: Date.now() });
    const input = inputFor(req);
    await place(input);
    return { req, input };
  }

  it('puts the first turn of a delivery on record, under the revision it starts with', async () => {
    const subscription = await made();
    const { req } = await started(subscription);
    expect(await row(subscription, req)).toEqual({
      status: 'started',
      revision: 0,
      owner: OWNER,
      // The generation's key and when it was created: together they name this generation.
      conversationId: req.body?.conversationId,
      jobCreatedAt: new Date(jobStore.get(String(req.body?.conversationId))!.createdAt),
    });
  });

  it('refuses a delivery that already has a run', async () => {
    const subscription = await made();
    const { req } = await started(subscription);
    expect(await refusal(inputFor(req))).toBe('duplicate');
  });

  it('refuses every run while the record cannot hold its row, and writes nothing', async () => {
    await ready(false);
    try {
      const subscription = await made();
      const req = delivery(subscription.id);
      expect(await refusal(inputFor(req))).toBe('blocked');
      expect(await row(subscription, req)).toBeNull();
      expect(await stored(subscription.id)).not.toHaveProperty('usage');
    } finally {
      await ready(true);
    }
  });

  it('runs a delivery on a collection an earlier release built, dropping the indexes it left', async () => {
    const ScheduleRun = mongoose.models.ScheduleRun;
    await ScheduleRun.collection.dropIndexes();
    await legacy(true);
    try {
      // What the server does before its scheduler starts: the earlier pair is left standing.
      await createMethods(mongoose).ensureScheduleIndexes();
      host = build();
      const subscription = await made();
      const { req } = await started(subscription);
      expect(await row(subscription, req)).toMatchObject({ status: 'started' });
      expect(await ScheduleRun.countDocuments({ kind: 'subscription' })).toBe(1);
      const names = (await ScheduleRun.collection.indexes()).map((index) => index.name);
      for (const { name } of LEGACY) expect(names).not.toContain(name);
    } finally {
      await legacy(false);
    }
  });

  describe("posting a run's answer back", () => {
    const TARGET = { item: 'github:pr:7001#42', thread: '3200' };

    /** The host with a source that records each post, and the answer a run leaves. */
    function replying(
      post: jest.Mock<Promise<ReplyResult>, unknown[]> = jest.fn(
        async (): Promise<ReplyResult> => ({ ok: true }),
      ),
      awaits = false,
      overrides: Partial<HostDeps> = {},
    ) {
      let done!: () => void;
      const sent = new Promise<void>((resolve) => (done = resolve));
      const answer = jest.fn(async () => 'The checks are green.');
      host = build({
        ...overrides,
        reply: {
          answer,
          awaits: () => awaits,
          source: async () =>
            ({
              admit: () => null,
              reply: {
                post: async (...args: unknown[]) => {
                  const result = await post(...args);
                  done();
                  return result;
                },
              },
            }) as never,
        },
      });
      return { post, answer, sent };
    }

    /** A delivery about a pull request's review comment, started and on record. */
    async function delivered(
      subscription: Subscription,
      target: { item: string; thread?: string } = TARGET,
      groupWindow = false,
    ) {
      const req = delivery(subscription.id);
      Object.assign(req.body?.agentTrigger as object, {
        detail: {
          item: { key: target.item },
          thread: target.thread,
          title: 'Untrusted title',
          ...(groupWindow && { groupWindow: true }),
        },
      });
      jobStore.set(String(req.body?.conversationId), { status: 'running', createdAt: Date.now() });
      const input = inputFor(req);
      await place(input);
      return { req, input };
    }

    const reply = (subscription: Subscription, req: TriggerRequest) =>
      mongoose.models.ScheduleRun.findOne({
        subject: subscription.id,
        deliveryKey: String(req.body?.clientRequestId),
      }).lean<{ reply?: Record<string, unknown> }>();

    const settled = (input: SubscriptionInput, status: 'success' | 'error' = 'success') =>
      host.settle({
        request: input.req,
        executionContext: input.executionContext,
        jobCreatedAt: createdAt(input.req),
        conversationId: String(input.req.body?.conversationId),
        status,
      });

    it("keeps where the answer goes on the run's row, and posts it once when the run ends", async () => {
      const { post, answer, sent } = replying();
      const subscription = await subscriptions.create(OWNER, {
        ...draft,
        connection: connectionId,
        after: [{ kind: 'reply' }],
      });
      const { req, input } = await delivered(subscription);
      expect((await reply(subscription, req))?.reply).toEqual(TARGET);
      const grant = grantExecution(input.context);
      expect(grant?.instructions).toContain('a reply in the GitHub pull request review thread');
      expect(grant?.instructions).not.toContain('Untrusted title');

      const create = jest.spyOn(Run, 'create');
      jest.replaceProperty(process, 'env', { ...process.env, OPENAI_API_KEY: 'fixture-key' });
      await createRun({
        signal: new AbortController().signal,
        grantExecution: grant,
        agents: [
          {
            id: AGENT,
            name: 'Triage',
            description: null,
            created_at: 0,
            avatar: null,
            provider: 'openAI',
            model: 'gpt-4o',
            model_parameters: {
              model: 'gpt-4o',
              temperature: null,
              maxContextTokens: null,
              max_context_tokens: null,
              max_output_tokens: null,
              top_p: null,
              frequency_penalty: null,
              presence_penalty: null,
            },
            instructions: 'Keep the answer concise.',
          },
        ],
      });
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          graphConfig: expect.objectContaining({
            agents: [
              expect.objectContaining({
                instructions: expect.stringContaining(
                  'Keep the answer concise.\nLibreChat will post your final answer as a reply in the GitHub',
                ),
              }),
            ],
          }),
        }),
      );
      await settled(input);
      await sent;
      expect(post).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledWith(
        expect.objectContaining({ id: connectionId, installation: '4242' }),
        TARGET,
        'The checks are green.',
        String(req.body?.clientRequestId),
        'answer',
      );
      expect(answer).toHaveBeenCalledWith(
        String(req.body?.conversationId),
        OWNER,
        expect.objectContaining({ from: expect.any(Date), to: expect.any(Date) }),
      );
      // A replayed settle posts nothing more.
      await settled(input);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(post).toHaveBeenCalledTimes(1);
      expect((await reply(subscription, req))?.reply).toMatchObject({ state: 'sent' });
    });

    describe('of a run that was handed over', () => {
      /** A started run, and how its end is settled in a process that has the web process post. */
      async function handedOver() {
        const { post, sent } = replying();
        const subscription = await subscriptions.create(OWNER, {
          ...draft,
          connection: connectionId,
          after: [{ kind: 'reply' }],
        });
        const { req, input } = await delivered(subscription);
        const ask = jest.fn(async (_path: string, _question: object): Promise<unknown> => ({}));
        const settle = () =>
          withRunTicket('ticket', () => settled(input), { secrets: createRunSecrets(ask) });
        const isMarked = async () => {
          const deliveryKey = String(req.body?.clientRequestId);
          const own = { subject: subscription.id, deliveryKey };
          const found = await mongoose.models.ScheduleRun.findOne(own).lean<{
            bookkept?: boolean;
          }>();
          return found?.bookkept;
        };
        return { post, sent, req, subscription, ask, settle, isMarked };
      }

      it('is posted once, by the web process, which the row then waits for', async () => {
        const { post, sent, req, subscription, ask, settle, isMarked } = await handedOver();
        const row = {
          subscription: subscription.id,
          key: String(req.body?.clientRequestId),
          occurredAt: expect.any(Number),
        };
        ask.mockImplementation(async (_path, question) => {
          expect(await isMarked()).toBe(false);
          await host.takeAnswer((question as { row: EventRow }).row, OWNER);
          return {};
        });
        await settle();
        await sent;
        expect(ask).toHaveBeenCalledWith(RUN_ANSWER_PATH, { row });
        expect(await isMarked()).toBe(true);
        await settle();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(post).toHaveBeenCalledTimes(1);
      });

      it('is posted by the sweep when the web process could not be asked', async () => {
        const { post, sent, req, subscription, ask, settle, isMarked } = await handedOver();
        ask.mockRejectedValue(new Error('unavailable'));
        await expect(settle()).rejects.toThrow('unavailable');
        expect(await isMarked()).toBe(false);
        expect(post).not.toHaveBeenCalled();
        await mongoose.models.ScheduleRun.updateOne(
          { subject: subscription.id, deliveryKey: String(req.body?.clientRequestId) },
          { $set: { settledAt: new Date(Date.now() - 3 * 3_600_000) } },
        );
        await expect(host.reconcile()).resolves.toBe(1);
        await sent;
        expect(post).toHaveBeenCalledTimes(1);
        expect(await isMarked()).toBe(true);
      });

      it('fails to be taken on when the claim cannot be written', async () => {
        const { post, req, subscription } = await handedOver();
        jest.spyOn(mongoose.models.ScheduleRun, 'findOneAndUpdate').mockImplementationOnce(() => {
          throw new Error('database');
        });
        const key = String(req.body?.clientRequestId);
        const row = { subscription: subscription.id, key, occurredAt: NOW };
        await expect(host.takeAnswer(row, OWNER)).rejects.toThrow('database');
        expect(post).not.toHaveBeenCalled();
      });
    });

    it.each(['refresh', 'replacement'] as const)(
      'keeps a signed Linear reply bound to its original install after a %s',
      async (change) => {
        const tenantId = 'tenant-a';
        const within = <T>(fn: () => Promise<T>) => tenantStorage.run({ tenantId }, fn);
        const owner = { id: OWNER, role: 'USER', tenantId } as IUser;
        findUser.mockResolvedValue(owner);
        const bind = (createdBy: string, access: string) =>
          connections.bind({
            provider: 'linear',
            installation: WORKSPACE,
            account: { id: WORKSPACE, name: 'Example workspace' },
            createdBy,
            credentials: {
              access,
              refresh: `refresh-${access}`,
              expiresAt: new Date(Date.now() + 60_000),
              scopes: ['write'],
            },
          });
        const original = await within(() => bind(OWNER, 'original-token'));
        if (!original.ok) throw new Error('Expected original Linear connection');
        const subscription = await within(() =>
          made(OWNER, {
            connection: original.value.id,
            events: ['linear.issue.create'],
            actors: 'any',
            after: [{ kind: 'reply' }],
          }),
        );
        const config = {
          enabled: true,
          linear: {
            webhookSecret: '${LINEAR_WEBHOOK}',
            clientId: '${LINEAR_ID}',
            clientSecret: '${LINEAR_CLIENT}',
          },
        };
        const env = {
          LINEAR_WEBHOOK: SECRET,
          LINEAR_ID: 'linear-client',
          LINEAR_CLIENT: 'linear-client-secret',
        };
        const settings = eventSettings(config, env);
        if (!settings) throw new Error('Expected Linear settings');
        const stamp = Date.now();
        const fetch = jest.fn(async (_url: string, _init?: RequestInit) =>
          Response.json({ data: { commentCreate: { success: true, comment: { id: COMMENT } } } }),
        );
        const providers = createProviders({ fetch, credentials: connections, now: () => stamp });
        const methods = createMethods(mongoose);
        await runAsSystem(() => methods.ensureAgentTriggerDeliveryIndexes());
        const receive = createReceive({
          connections,
          providers,
          match: subscriptions.match,
          enqueue: async (envelope, options) => {
            const { delivery, replayed } = await methods.enqueueAgentTriggerDelivery(
              prepareAgentTriggerDelivery(envelope, options),
            );
            return { ...delivery, status: 'pending', replayed };
          },
        });
        const signed = sign(issueCreated({}, { webhookTimestamp: stamp }));
        await expect(receive(settings, 'linear', signed)).resolves.toMatchObject({
          body: { enqueued: 1 },
        });
        await expect(receive(settings, 'linear', signed)).resolves.toMatchObject({
          body: { enqueued: 0, duplicates: 1 },
        });
        const lease = await runAsSystem(() =>
          methods.claimNextAgentTriggerDelivery({
            workerId: 'reply-worker',
            claimToken: 'reply-claim',
            now: new Date(),
            leaseUntil: new Date(Date.now() + 60_000),
          }),
        );
        if (!lease) throw new Error('Expected queued Linear delivery');
        const envelope = parseAgentTriggerEnvelope(lease.envelope);
        const req = delivery(subscription.id, { user: owner, key: lease.deliveryKey });
        req.body!.agentTrigger = { event: envelope.event, detail: envelope.event.payload };
        const conversationId = String(req.body?.conversationId);
        jobStore.set(conversationId, { status: 'running', createdAt: Date.now() });
        const runs = createTriggerRuns(mongoose);
        const readAnswer = createAnswerReader(methods.getRunAnswer);
        const done = Promise.withResolvers<void>();
        let changed = false;
        const answered = runs.answered.bind(runs);
        jest.spyOn(runs, 'answered').mockImplementation(async (...args) => {
          await answered(...args);
          done.resolve();
        });
        host = build({
          runs,
          reply: {
            source: createReplySources({
              getAppConfig: async () => ({ endpoints: { agents: { events: config } } }),
              env,
              providers,
            }),
            awaits: awaitsReply,
            answer: async (...args) => {
              const answer = await readAnswer(...args);
              // Change the binding after the claim and connection read, before the post.
              if (change === 'refresh') {
                const refreshed = await bind(OWNER, 'refreshed-token');
                if (!refreshed.ok || refreshed.value.id !== original.value.id) {
                  throw new Error('Expected a refresh of the original connection');
                }
              } else {
                if (!(await connections.remove(original.value.id))) {
                  throw new Error('Expected the original connection to be removed');
                }
                const replacement = await tenantStorage.run({ tenantId: 'tenant-b' }, () =>
                  bind(OTHER, 'replacement-token'),
                );
                if (!replacement.ok || replacement.value.id === original.value.id) {
                  throw new Error('Expected a new connection in another tenant');
                }
              }
              changed = true;
              return answer;
            },
          },
        });
        const input = inputFor(req);
        await within(() => place(input));
        const target = { item: `linear:issue:${ISSUE}` };
        expect((await within(() => reply(subscription, req)))?.reply).toEqual(target);
        await within(() =>
          mongoose.models.Message.create({
            messageId: conversationId,
            conversationId,
            user: OWNER,
            text: 'The checks are green.',
          }),
        );
        await within(() => settled(input));
        await done.promise;
        await within(() => settled(input));
        expect(changed).toBe(true);
        expect(runs.answered).toHaveBeenCalledTimes(1);
        const stored = (await within(() => reply(subscription, req)))?.reply;
        if (change === 'refresh') {
          expect(fetch).toHaveBeenCalledTimes(1);
          const init = fetch.mock.calls[0][1];
          expect(new Headers(init?.headers).get('authorization')).toBe('Bearer refreshed-token');
          expect(JSON.parse(String(init?.body))).toMatchObject({
            query: expect.stringContaining('commentCreate'),
            variables: { input: { issueId: ISSUE, body: 'The checks are green.' } },
          });
          expect(stored).toMatchObject({ ...target, state: 'sent' });
        } else {
          expect(
            fetch.mock.calls.map(([, init]) => ({
              authorization: new Headers(init?.headers).get('authorization'),
              body: JSON.parse(String(init?.body)),
            })),
          ).toEqual([]);
          expect(stored).toMatchObject({ ...target, state: 'failed' });
        }
      },
    );

    it('keeps nothing and posts nothing for a subscription that does not reply', async () => {
      const { post } = replying();
      const subscription = await made();
      const { req, input } = await delivered(subscription);
      expect((await reply(subscription, req))?.reply).toBeUndefined();
      expect(grantExecution(input.context)?.instructions).toBeUndefined();
      await settled(input);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(post).not.toHaveBeenCalled();
    });

    it('does not give a queued group-window delivery a reply target after replies are enabled', async () => {
      replying();
      const subscription = await subscriptions.create(OWNER, {
        ...draft,
        connection: connectionId,
        group: { by: 'single' },
        window: { ms: 5000, scope: 'group' },
      });
      const edit = await subscriptions.update(subscription.id, OWNER, {
        window: null,
        after: [{ kind: 'reply' }],
      });
      expect(edit.ok).toBe(true);

      const { req, input } = await delivered(subscription, TARGET, true);
      const row = await reply(subscription, req);
      expect(row).not.toBeNull();
      expect(row?.reply).toBeUndefined();
      expect(grantExecution(input.context)?.instructions).toBeUndefined();
    });

    it.each([
      ['github', 'github:pr:7001#42', true, 'a comment on the GitHub pull request'],
      ['github', 'github:issue:7001#57', true, 'a comment on the GitHub issue'],
      [
        'linear',
        'linear:issue:00000000-0000-4000-8000-000000000001',
        true,
        'a comment on the Linear issue',
      ],
      [
        'linear',
        'linear:session:00000000-0000-4000-8000-000000000001',
        false,
        'a response in the Linear agent session',
      ],
    ] as const)(
      'describes the destination saved for %s %s',
      async (provider, item, explicit, destination) => {
        replying(undefined, !explicit);
        let connection = connectionId;
        if (provider === 'linear') {
          const bound = await connections.bind({
            provider,
            installation: '00000000-0000-4000-8000-000000000002',
            account: { id: 'example-workspace', name: 'Example' },
            createdBy: OWNER,
          });
          if (!bound.ok) throw new Error('Linear connection was not bound');
          connection = bound.value.id;
        }
        const subscription = await subscriptions.create(OWNER, {
          ...draft,
          connection,
          events:
            provider === 'github'
              ? draft.events
              : ['linear.agent_session.created', 'linear.issue.create'],
          ...(explicit && { after: [{ kind: 'reply' }] }),
        });
        const { input } = await delivered(subscription, { item });
        expect(grantExecution(input.context)?.instructions).toContain(destination);
      },
    );

    it('uses the original reply destination when resuming without the original request payload', async () => {
      replying();
      const subscription = await subscriptions.create(OWNER, {
        ...draft,
        connection: connectionId,
        after: [{ kind: 'reply' }],
      });
      const { req, input } = await delivered(subscription);
      const conversationId = String(req.body?.conversationId);
      await host.settle({
        executionContext: input.executionContext,
        jobCreatedAt: createdAt(req),
        status: 'requires_action',
      });
      await subscriptions.update(subscription.id, OWNER, { after: [] });
      const resumed = { user: { id: OWNER }, body: { agent_id: AGENT, conversationId } };
      const next = inputFor(
        resumed,
        restoreExecutionContext(resumed, {
          userId: OWNER,
          agent_id: AGENT,
          trigger: input.executionContext!.source as SavedRun['trigger'],
        }),
      );
      await place(next);
      expect(grantExecution(next.context)?.instructions).toBe(
        grantExecution(input.context)?.instructions,
      );
      expect(grantExecution(next.context)?.instructions).toContain(
        'a reply in the GitHub pull request review thread',
      );
    });

    it('tells an item that waits on an answer that a delivery over the cap will not run', async () => {
      holdDate();
      const { post, sent } = replying(undefined, true);
      const subscription = await subscriptions.create(OWNER, {
        ...draft,
        connection: connectionId,
        cap: { perHour: 1 },
      });
      await delivered(subscription);
      const req = delivery(subscription.id);
      Object.assign(req.body?.agentTrigger as object, { detail: { item: { key: TARGET.item } } });
      await expect(place(inputFor(req))).rejects.toThrow();
      await sent;
      expect(post).toHaveBeenCalledWith(
        expect.objectContaining({ id: connectionId, installation: '4242' }),
        { item: TARGET.item },
        expect.any(String),
        String(req.body?.clientRequestId),
        'error',
      );
    });

    it('tells an item that waits on an answer that its first turn was refused, and nothing else', async () => {
      const { post, sent } = replying(undefined, true);
      const subscription = await made();
      await subscriptions.update(subscription.id, OWNER, { enabled: false });
      const req = delivery(subscription.id);
      Object.assign(req.body?.agentTrigger as object, { detail: { item: { key: TARGET.item } } });
      await expect(place(inputFor(req))).rejects.toThrow();
      await sent;
      expect(post).toHaveBeenCalledWith(
        expect.objectContaining({ id: connectionId, installation: '4242' }),
        { item: TARGET.item },
        expect.any(String),
        String(req.body?.clientRequestId),
        'error',
      );
      // An item that waits on no answer keeps nothing on a refused row and is posted nothing.
      const plain = replying(undefined, false);
      const other = delivery(subscription.id);
      Object.assign(other.body?.agentTrigger as object, { detail: { item: { key: TARGET.item } } });
      await expect(place(inputFor(other))).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(plain.post).not.toHaveBeenCalled();
      expect((await reply(subscription, other))?.reply).toBeUndefined();
    });

    it.each(['immediate', 'reconciled', 'stopped', 'optional', 'absent'] as const)(
      'refuses stale admission after reservation (%s)',
      async (mode) => {
        const waiting = mode !== 'optional' && mode !== 'absent';
        const target = waiting
          ? { item: 'linear:session:00000000-0000-4000-8000-000000000001' }
          : TARGET;
        const subscription = await subscriptions.create(OWNER, {
          ...draft,
          connection: connectionId,
          ...(mode === 'optional' && { after: [{ kind: 'reply' }] }),
        });
        const req = delivery(subscription.id);
        if (mode !== 'absent') {
          Object.assign(req.body?.agentTrigger as object, {
            detail: { item: { key: target.item } },
          });
        }
        jobStore.set(String(req.body?.conversationId), { status: 'running', createdAt: NOW });
        const record = runs();
        const claim = jest.spyOn(record, 'answering');
        if (mode === 'reconciled') claim.mockRejectedValueOnce(new Error('Lost before claim'));
        const take = jest.fn<ReturnType<Subscriptions['take']>, Parameters<Subscriptions['take']>>(
          async (...args) => {
            if (mode === 'stopped') {
              await expect(
                record.requestStop({ item: target.item, subjects: [subscription.id], cutoff: NOW }),
              ).resolves.toMatchObject({ running: [expect.anything()] });
            }
            await subscriptions.update(subscription.id, OWNER, { prompt: 'Changed.' });
            return subscriptions.take(...args);
          },
        );
        const { post, answer, sent } = replying(undefined, waiting, {
          runs: record,
          usage: { ...subscriptions, take },
        });
        const input = inputFor(req);
        expect(await refusal(input)).toBe('binding_mismatch');
        expect(grantExecution(input.context)).toBeUndefined();
        expect(await row(subscription, req)).toMatchObject({
          status: 'refused',
          error: 'binding_mismatch',
        });
        expect(
          await refusal(
            inputFor(delivery(subscription.id, { key: String(req.body?.clientRequestId) })),
          ),
        ).toBe('duplicate');
        expect(take).toHaveBeenCalledTimes(1);
        expect(await stored(subscription.id)).not.toHaveProperty('usage');

        if (mode === 'reconciled') {
          expect(post).not.toHaveBeenCalled();
          expect((await reply(subscription, req))?.reply).toEqual(target);
        }
        if (waiting && mode !== 'reconciled') await sent;
        await mongoose.models.ScheduleRun.updateOne(
          { subject: subscription.id, deliveryKey: req.body?.clientRequestId },
          { $set: { settledAt: new Date(Date.now() - 3 * 3_600_000) } },
        );
        await expect(host.reconcile()).resolves.toBe(1);
        if (waiting) {
          await sent;
          expect(post).toHaveBeenCalledTimes(1);
          expect(post).toHaveBeenCalledWith(
            expect.objectContaining({ id: connectionId, installation: '4242' }),
            target,
            mode === 'stopped' ? STOPPED_REPLY : FAILED_REPLY,
            req.body?.clientRequestId,
            mode === 'stopped' ? 'answer' : 'error',
          );
        } else {
          expect(post).not.toHaveBeenCalled();
          expect((await reply(subscription, req))?.reply).toBeUndefined();
        }
        expect(answer).not.toHaveBeenCalled();
        expect(await stored(subscription.id)).not.toHaveProperty('failures');
      },
    );

    describe('a person asking the item to stop', () => {
      const stopped = (subscription: Subscription) =>
        createTriggerRuns(mongoose).requestStop({
          item: TARGET.item,
          subjects: [subscription.id],
          tenantId: subscription.tenantId,
          cutoff: NOW,
        });

      it('tells the item it stopped, once, when the stopped run ends', async () => {
        const { post, sent } = replying(undefined, true);
        const subscription = await made();
        const { input } = await delivered(subscription);
        await expect(stopped(subscription)).resolves.toMatchObject({
          running: [expect.anything()],
        });
        // What stopGeneration leaves: the run ends interrupted, with its partial answer saved.
        await settled(input, 'error');
        await sent;
        await settled(input, 'error');
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(post).toHaveBeenCalledTimes(1);
        expect(post).toHaveBeenCalledWith(
          expect.objectContaining({ id: connectionId, installation: '4242' }),
          TARGET,
          'Stopped.',
          expect.any(String),
          'answer',
        );
      });

      it('still tells it so when the stop could not end the run, and the run finished', async () => {
        const { post, sent } = replying(undefined, true);
        const subscription = await made();
        const { input } = await delivered(subscription);
        await stopped(subscription);
        await settled(input, 'success');
        await sent;
        expect(post).toHaveBeenCalledWith(
          expect.objectContaining({ id: connectionId, installation: '4242' }),
          TARGET,
          'Stopped.',
          expect.any(String),
          'answer',
        );
      });

      it("tells it so through the sweep when the process died before the run's end", async () => {
        const { post, sent } = replying(undefined, true);
        const subscription = await made();
        const { req } = await delivered(subscription);
        await stopped(subscription);
        await mongoose.models.ScheduleRun.updateOne(
          {
            kind: 'subscription',
            subject: subscription.id,
            deliveryKey: req.body?.clientRequestId,
          },
          { $set: { firedAt: new Date(Date.now() - 3 * 3_600_000) } },
        );
        jobStore.delete(String(req.body?.conversationId));
        await expect(host.reconcile()).resolves.toBe(1);
        await sent;
        expect(post).toHaveBeenCalledTimes(1);
        expect(post).toHaveBeenCalledWith(
          expect.objectContaining({ id: connectionId, installation: '4242' }),
          TARGET,
          'Stopped.',
          expect.any(String),
          'answer',
        );
      });
    });

    it('tells an item that waits on an answer that its paused run was halted', async () => {
      const { post, sent } = replying(undefined, true);
      const subscription = await made();
      const { req, input } = await delivered(subscription);
      await host.settle({
        executionContext: input.executionContext,
        jobCreatedAt: createdAt(req),
        status: 'requires_action',
      });
      await subscriptions.update(subscription.id, OWNER, { enabled: false });
      const conversationId = String(req.body?.conversationId);
      const resume = { user: { id: OWNER }, body: { agent_id: AGENT, conversationId } };
      const resumed = inputFor(
        resume,
        restoreExecutionContext(resume, {
          userId: OWNER,
          agent_id: AGENT,
          trigger: input.executionContext!.source as SavedRun['trigger'],
        }),
      );
      await expect(place(resumed)).rejects.toThrow();
      await sent;
      expect(post).toHaveBeenCalledWith(
        expect.objectContaining({ id: connectionId, installation: '4242' }),
        TARGET,
        expect.any(String),
        String(req.body?.clientRequestId),
        'error',
      );
    });

    it("reads the answer from the run's own generation, not a later turn's", async () => {
      const { answer, sent } = replying();
      const subscription = await subscriptions.create(OWNER, {
        ...draft,
        connection: connectionId,
        after: [{ kind: 'reply' }],
      });
      const { input } = await delivered(subscription);
      await settled(input);
      await sent;
      const [, , window] = answer.mock.calls[0] as unknown as [
        string,
        string,
        { from?: Date; to?: Date },
      ];
      expect(window.from).toEqual(new Date(createdAt(input.req)!));
      expect(window.to).toBeInstanceOf(Date);
    });

    it("records a provider's refusal on the run, and the run's own outcome stays", async () => {
      const { sent } = replying(
        jest.fn(async () => ({ ok: false as const, code: 'forbidden' as const })),
      );
      const subscription = await subscriptions.create(OWNER, {
        ...draft,
        connection: connectionId,
        after: [{ kind: 'reply' }],
      });
      const { req, input } = await delivered(subscription);
      await settled(input);
      await sent;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await row(subscription, req)).toMatchObject({ status: 'success' });
      expect((await reply(subscription, req))?.reply).toMatchObject({
        state: 'failed',
        code: 'reply_forbidden',
      });
    });
  });

  it("does not count a run older than the owner's turning it back on", async () => {
    bounds({ failures: 1 });
    const subscription = await made();
    const { input } = await started(subscription);
    // While the run is under way the owner turns it off and on again: a new streak.
    await subscriptions.update(subscription.id, OWNER, { enabled: false });
    await subscriptions.update(subscription.id, OWNER, { enabled: true });
    await host.settle({
      request: input.req,
      executionContext: input.executionContext,
      jobCreatedAt: createdAt(input.req),
      status: 'error',
    });
    expect(await stored(subscription.id)).toMatchObject({ enabled: true });
    expect((await stored(subscription.id))?.failures).toBeUndefined();
  });

  it("keeps only a stable reason on the row, never an error's own text", async () => {
    const subscription = await made();
    const { req, input } = await started(subscription);
    await host.settle({
      request: input.req,
      executionContext: input.executionContext,
      jobCreatedAt: createdAt(input.req),
      status: 'error',
      error: 'connect ECONNREFUSED SECRET-MARKER-7f3 token=abc',
    });
    const stored = await row(subscription, req);
    expect(stored).toMatchObject({ status: 'error', error: 'run_failed' });
    expect(JSON.stringify(stored)).not.toContain('SECRET-MARKER');
  });

  it('counts a replayed run once, however many runs were counted since', async () => {
    bounds({ failures: 0 });
    const subscription = await made();
    const { req, input } = await started(subscription);
    await host.settle({
      request: input.req,
      executionContext: input.executionContext,
      jobCreatedAt: createdAt(input.req),
      status: 'error',
    });
    // Sixty newer failures push this run's key out of the subscription's remembered keys.
    for (let i = 0; i < 60; i++) {
      await subscriptions.tally(subscription.id, OWNER, { key: `newer-${i}`, failed: true }, 0);
    }
    expect(await stored(subscription.id)).toMatchObject({ failures: 61 });
    // Its subscription step is replayed, as a sweep does for a row whose mark never landed.
    await mongoose.models.ScheduleRun.updateOne(
      { kind: 'subscription', deliveryKey: req.body?.clientRequestId },
      { $set: { bookkept: false, settledAt: new Date(Date.now() - 3 * 3_600_000) } },
    );
    await expect(host.reconcile()).resolves.toBe(1);
    expect(await stored(subscription.id)).toMatchObject({ failures: 61 });
  });

  it('records a delivery over the hourly cap as skipped, and does not run it', async () => {
    holdDate();
    const subscription = await subscriptions.create(OWNER, {
      ...draft,
      connection: connectionId,
      cap: { perHour: 1 },
    });
    await started(subscription);
    const req = delivery(subscription.id);
    expect(await refusal(inputFor(req))).toBe('capped');
    expect(await row(subscription, req)).toMatchObject({ status: 'skipped_cap' });
  });

  it("holds an owner's cap to the deployment's ceiling", async () => {
    holdDate();
    bounds({ maxPerHour: 1 });
    const subscription = await subscriptions.create(OWNER, {
      ...draft,
      connection: connectionId,
      cap: { perHour: 50 },
    });
    await started(subscription);
    expect(await refusal(inputFor(delivery(subscription.id)))).toBe('capped');
  });

  it("holds only what an agent set up to the operator's present limit for that", async () => {
    holdDate();
    getAppConfig.mockImplementation(async (options) =>
      options?.baseOnly
        ? ({ endpoints: { agents: { subscribe: { maxPerHour: 1 } } } } as unknown as AppConfig)
        : unused(),
    );
    const cap = { perHour: 50 };
    const wanted = { ...draft, connection: connectionId, cap };
    const made = await subscriptions.create(OWNER, { ...wanted, madeBy: 'agent' });
    await started(made);
    expect(await refusal(inputFor(delivery(made.id)))).toBe('capped');
    const own = await subscriptions.create(OWNER, wanted);
    await started(own);
    expect(await refusal(inputFor(delivery(own.id)))).toBe('placed');
  });

  it('debits a delivery once across concurrent admission and replay', async () => {
    bounds({ perHour: 2 });
    const subscription = await made();
    const key = 'trigger_shared';
    const results = await Promise.all(
      Array.from({ length: 8 }, () => refusal(inputFor(delivery(subscription.id, { key })))),
    );
    expect(results.filter((result) => result === 'placed')).toHaveLength(1);
    expect(results.filter((result) => result === 'duplicate')).toHaveLength(7);
    expect(await stored(subscription.id)).toMatchObject({ usage: { runs: 1 } });
    await started(subscription);
    expect(await refusal(inputFor(delivery(subscription.id, { key })))).toBe('duplicate');
  });

  it('does not debit again after the hourly write committed but its response was lost', async () => {
    const subscription = await made();
    host = build({
      usage: {
        ...subscriptions,
        take: async (...args) => {
          await subscriptions.take(...args);
          throw new Error('lost debit response');
        },
      },
    });
    const req = delivery(subscription.id);
    await expect(place(inputFor(req))).rejects.toThrow('lost debit response');
    host = build();
    expect(await refusal(inputFor(req))).toBe('duplicate');
    expect(await stored(subscription.id)).toMatchObject({ usage: { runs: 1 } });
  });

  it('does not debit when the subscription changes between admission and the debit', async () => {
    const subscription = await made();
    host = build({
      usage: {
        ...subscriptions,
        take: async (...args) => {
          await subscriptions.update(subscription.id, OWNER, { prompt: 'Changed.' });
          return subscriptions.take(...args);
        },
      },
    });
    const req = delivery(subscription.id);
    expect(await refusal(inputFor(req))).toBe('binding_mismatch');
    expect(await row(subscription, req)).toMatchObject({ status: 'refused' });
    expect(await stored(subscription.id)).not.toHaveProperty('usage');
  });

  it.each(['followed', 'recovered'] as const)(
    'refuses a %s turn whose revision changed before chat admission, and says so',
    async (turn) => {
      const subscription = await made();
      const { revision } = subscription;
      const req = delivery(subscription.id);
      const fire = req.body?.agentTrigger as { event: object };
      Object.assign(
        req.body ?? {},
        turn === 'followed'
          ? {
              agentEvent: { ...fire.event, detail: { subscriptionRevision: revision } },
              agentTrigger: undefined,
            }
          : { agentTrigger: { ...fire, metadata: { revision, watchRecovery: true } } },
      );
      await subscriptions.update(subscription.id, OWNER, { prompt: 'Changed.' });
      expect(await refusal(inputFor(req))).toBe('changed');
      expect(await row(subscription, req)).toMatchObject({
        status: 'refused',
        error: 'changed',
      });
      expect(await stored(subscription.id)).not.toHaveProperty('usage');
    },
  );

  it('leaves an event queued before an edit to its refusal, also when the balance is out', async () => {
    const subscription = await made();
    host = build({ isOutOfBalance: async () => true });
    const queued = (id: string, revision: number) => {
      const envelope = createAgentTriggerEnvelope({
        mode: 'fire',
        requestId: id,
        deliveryId: id,
        receivedAt: NOW,
        principal: { id: OWNER },
        target: { agentId: AGENT },
        event: {
          id,
          type: draft.events[0],
          occurredAt: NOW,
          source: { type: SUBSCRIPTION_SOURCE, id: subscription.id },
        },
        input: subscription.prompt,
        run: { metadata: { revision } },
      });
      if (envelope.mode !== 'fire') throw new Error('expected fire');
      return host.skipForBalance(envelope, { idempotencyKey: `trigger_${id}` });
    };
    expect(await queued('current', subscription.revision)).toBe(true);
    await subscriptions.update(subscription.id, OWNER, { prompt: 'Changed.' });
    expect(await queued('stale', subscription.revision)).toBe(false);
    expect(await mongoose.models.ScheduleRun.countDocuments({})).toBe(1);
  });

  it('does not add a subscription read or run write to a funded ordinary webhook balance check', async () => {
    const subscription = await made();
    const runs = createTriggerRuns(mongoose);
    const get = jest.spyOn(runs, 'get');
    const skip = jest.spyOn(runs, 'skip');
    const getSubscription = jest.fn(subscriptions.get);
    const check = jest.fn(async () => false);
    host = build({ runs, getSubscription, isOutOfBalance: check });
    const envelope = createAgentTriggerEnvelope({
      mode: 'fire',
      requestId: 'request',
      deliveryId: 'delivery',
      receivedAt: NOW,
      principal: { id: OWNER },
      target: { agentId: AGENT },
      event: {
        id: 'event',
        type: draft.events[0],
        occurredAt: NOW,
        source: { type: SUBSCRIPTION_SOURCE, id: subscription.id },
      },
      input: subscription.prompt,
    });
    if (envelope.mode !== 'fire') throw new Error('expected fire');
    await expect(host.skipForBalance(envelope, { idempotencyKey: 'trigger_funded' })).resolves.toBe(
      false,
    );
    expect(get).toHaveBeenCalledTimes(1);
    expect(getSubscription).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(1);
    expect(skip).not.toHaveBeenCalled();
  });

  it('refuses a stale watched turn before the balance check or replay bookkeeping', async () => {
    const subscription = await made();
    const check = jest.fn(async () => true);
    host = build({ isOutOfBalance: check });
    const envelope = createAgentTriggerEnvelope({
      mode: 'continue',
      requestId: 'request',
      deliveryId: 'delivery',
      receivedAt: NOW,
      principal: { id: OWNER },
      target: { agentId: AGENT, conversationId: 'watching', parentMessageId: 'parent' },
      event: {
        id: 'event',
        type: draft.events[0],
        occurredAt: NOW,
        source: { type: SUBSCRIPTION_SOURCE, id: subscription.id },
        payload: { subscriptionRevision: subscription.revision },
      },
      input: subscription.prompt,
    });
    if (envelope.mode !== 'continue') throw new Error('expected continuation');
    const context = { idempotencyKey: 'trigger_balance' };
    await expect(host.skipForBalance(envelope, context)).resolves.toBe(true);
    expect(check).toHaveBeenCalledTimes(1);
    await subscriptions.update(subscription.id, OWNER, { enabled: true });
    for (const key of [context.idempotencyKey, 'trigger_fresh']) {
      await expect(host.skipForBalance(envelope, { idempotencyKey: key })).rejects.toMatchObject({
        code: 'WATCH_STALE',
        retryable: false,
      });
    }
    expect(check).toHaveBeenCalledTimes(1);
    expect(await mongoose.models.ScheduleRun.countDocuments({})).toBe(1);
    expect(await stored(subscription.id)).not.toHaveProperty('failures');

    envelope.event.payload = { subscriptionRevision: subscription.revision + 1 };
    check.mockImplementationOnce(async () => {
      await subscriptions.update(subscription.id, OWNER, {
        prompt: 'Changed during balance check.',
      });
      return true;
    });
    await expect(
      host.skipForBalance(envelope, { idempotencyKey: 'trigger_race' }),
    ).rejects.toMatchObject({
      code: 'WATCH_STALE',
      retryable: false,
    });
    expect(await mongoose.models.ScheduleRun.countDocuments({})).toBe(1);
  });

  it('lets no more than the cap through a burst of concurrent deliveries', async () => {
    holdDate();
    bounds({ perHour: 3 });
    const subscription = await made();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => refusal(inputFor(delivery(subscription.id)))),
    );
    expect(results.filter((result) => result === 'placed')).toHaveLength(3);
    expect(results.filter((result) => result === 'capped')).toHaveLength(5);
  });

  it('records how a run ended and starts its failure streak over on a success', async () => {
    const subscription = await made();
    const { req, input } = await started(subscription);
    await expect(
      host.settle({
        request: input.req,
        executionContext: input.executionContext,
        jobCreatedAt: createdAt(input.req),
        status: 'success',
        conversationId: String(req.body?.conversationId),
      }),
    ).resolves.toBe(true);
    expect(await row(subscription, req)).toMatchObject({
      status: 'success',
      conversationId: req.body?.conversationId,
    });
    expect(await stored(subscription.id)).toMatchObject({ counted: [req.body?.clientRequestId] });
  });

  it('turns the subscription off after enough runs in a row fail', async () => {
    bounds({ failures: 2 });
    const subscription = await made();
    for (let i = 0; i < 2; i++) {
      const { input } = await started(subscription);
      await host.settle({
        request: input.req,
        executionContext: input.executionContext,
        jobCreatedAt: createdAt(input.req),
        status: 'error',
        error: 'x',
      });
    }
    const after = await subscriptions.get(subscription.id, OWNER);
    expect(after).toMatchObject({ enabled: false, suspended: { reason: 'failures', failures: 2 } });
    // Turned off, its next delivery is refused before anything is recorded.
    expect(await refusal(inputFor(delivery(subscription.id)))).toBe('binding_mismatch');
  });

  it('counts a balance skip but does not count a pause into the streak', async () => {
    bounds({ failures: 2 });
    const subscription = await made();
    const first = await started(subscription);
    await host.settle({
      request: first.input.req,
      executionContext: first.input.executionContext,
      jobCreatedAt: createdAt(first.input.req),
      status: 'skipped_balance',
    });
    const second = await started(subscription);
    await expect(
      host.settle({
        request: second.input.req,
        executionContext: second.input.executionContext,
        jobCreatedAt: createdAt(second.input.req),
        status: 'requires_action',
      }),
    ).resolves.toBe(true);
    expect(await row(subscription, second.req)).toMatchObject({ status: 'requires_action' });
    expect(await stored(subscription.id)).toMatchObject({ enabled: true, failures: 1 });
  });

  it('settles nothing for a turn that reports earlier work', async () => {
    const subscription = await made();
    const { req, input } = await started(subscription);
    const source = input.executionContext!.source as Record<string, unknown>;
    const reporting = {
      ...input.executionContext!,
      source: { ...source, origin: { agentId: AGENT } },
    } as ExecutionContext;
    await expect(
      host.settle({ request: input.req, executionContext: reporting, status: 'error' }),
    ).resolves.toBe(true);
    expect(await row(subscription, req)).toMatchObject({ status: 'started' });
  });

  it('answers false when the run it started is no longer active on record', async () => {
    const subscription = await made();
    const { req, input } = await started(subscription);
    await runs().finish(refOf(subscription, req), { status: 'success' });
    await expect(
      host.settle({
        request: input.req,
        executionContext: input.executionContext,
        jobCreatedAt: createdAt(input.req),
        status: 'error',
      }),
    ).resolves.toBe(false);
  });

  it('never settles the run of another request that holds the same delivery', async () => {
    bounds({ failures: 1 });
    const subscription = await made();
    const { req } = await started(subscription);
    // The same delivery again, in a generation of its own, refused as a duplicate while the
    // first request runs it; its initialization failure is then settled on the way out.
    const again = inputFor({ ...req });
    expect(await refusal(again)).toBe('duplicate');
    await expect(
      host.settle({
        request: again.req,
        executionContext: again.executionContext,
        jobCreatedAt: createdAt(req)! + 60_000,
        status: 'error',
      }),
    ).resolves.toBe(true);
    expect(await row(subscription, req)).toMatchObject({ status: 'started' });
    expect(await stored(subscription.id)).toMatchObject({ enabled: true });
  });

  it('settles nothing for a turn that created no generation', async () => {
    const subscription = await made();
    const { req } = await started(subscription);
    const stranger = inputFor({ ...req });
    await expect(
      host.settle({
        request: {},
        executionContext: stranger.executionContext,
        status: 'success',
      }),
    ).resolves.toBe(true);
    expect(await row(subscription, req)).toMatchObject({ status: 'started' });
  });

  it('settles a run from a host that never saw it start, by the generation on its row', async () => {
    bounds({ failures: 1 });
    const subscription = await made();
    const { req, input } = await started(subscription);
    // Another replica, or this one after a restart: nothing of the first request is in memory.
    const elsewhere = build();
    await expect(
      elsewhere.settle({
        executionContext: input.executionContext,
        jobCreatedAt: createdAt(req),
        conversationId: String(req.body?.conversationId),
        status: 'error',
      }),
    ).resolves.toBe(true);
    expect(await row(subscription, req)).toMatchObject({ status: 'error' });
    expect(await stored(subscription.id)).toMatchObject({ enabled: false });
  });

  describe('a delivery refused before its run begins', () => {
    const refused = (subscription: Subscription, req: TriggerRequest) =>
      runs().get(refOf(subscription, req), ['status', 'error', 'owner', 'revision', 'settledAt']);
    const unsettled = () => mongoose.models.ScheduleRun.countDocuments({ bookkept: false });

    it('leaves a row that says the subscription was off, uncounted and owed nothing', async () => {
      bounds({ failures: 1 });
      const subscription = await made();
      await subscriptions.update(subscription.id, OWNER, { enabled: false });
      const req = delivery(subscription.id);
      expect(await refusal(inputFor(req))).toBe('binding_mismatch');
      expect(await refused(subscription, req)).toMatchObject({
        status: 'refused',
        error: 'binding_mismatch',
        owner: OWNER,
        settledAt: expect.any(Date),
      });
      // No run started: nothing counts into the streak and no sweep has to come back for it.
      expect((await stored(subscription.id))?.failures).toBeUndefined();
      expect(await unsettled()).toBe(0);
      await expect(host.reconcile()).resolves.toBe(0);
    });

    it('says a connection that is not active, and an owner who lost the agent', async () => {
      const subscription = await made();
      await mongoose.models.AgentEventConnection.updateOne(
        { id: connectionId },
        { $set: { status: 'suspended' } },
      );
      const first = delivery(subscription.id);
      expect(await refusal(inputFor(first))).toBe('provider_missing');
      expect(await refused(subscription, first)).toMatchObject({
        status: 'refused',
        error: 'provider_missing',
      });
      await mongoose.models.AgentEventConnection.updateOne(
        { id: connectionId },
        { $set: { status: 'active' } },
      );
      access.mockResolvedValue('forbidden');
      const second = delivery(subscription.id);
      expect(await refusal(inputFor(second))).toBe('rbac_denied');
      expect(await refused(subscription, second)).toMatchObject({
        status: 'refused',
        error: 'rbac_denied',
      });
    });

    it('records a delivery for another agent than the subscription is for', async () => {
      const subscription = await made();
      const req = delivery(subscription.id, { agentId: 'agent_other' });
      expect(await refusal(inputFor(req))).toBe('binding_mismatch');
      expect(await refused(subscription, req)).toMatchObject({ status: 'refused' });
    });

    it('records a continuation bound to its conversation as it does a first delivery', async () => {
      const subscription = await made();
      await subscriptions.update(subscription.id, OWNER, { enabled: false });
      // A later event delivered into the conversation an earlier one started: the delivery is
      // named beside the event, and the subscription is still the event's source.
      const req: TriggerRequest = {
        user: { id: OWNER },
        ...asTurn({ triggered: true }),
        body: {
          agent_id: AGENT,
          conversationId: 'conversation-watched',
          clientRequestId: 'trigger_continuation_1',
          agentEventDelivery: {
            deliveryKey: 'trigger_continuation_1',
            event: {
              id: 'gh-delivery-2',
              type: 'github.check_suite.completed',
              occurredAt: NOW,
              source: { type: SUBSCRIPTION_SOURCE, id: subscription.id },
            },
          },
        },
      };
      expect(await refusal(inputFor(req))).toBe('binding_mismatch');
      expect(await refused(subscription, req)).toMatchObject({
        status: 'refused',
        error: 'binding_mismatch',
      });
    });

    it('writes nothing where there is no subscription of this owner to file it under', async () => {
      const subscription = await made();
      const gone = delivery('sub_gone');
      expect(await refusal(inputFor(gone))).toBe('binding_mismatch');
      const theirs = delivery(subscription.id, { user: { id: OTHER } });
      expect(await refusal(inputFor(theirs))).toBe('binding_mismatch');
      findUser.mockResolvedValue(null);
      const ownerless = delivery(subscription.id);
      expect(await refusal(inputFor(ownerless))).toBe('binding_mismatch');
      expect(await mongoose.models.ScheduleRun.countDocuments({})).toBe(0);
    });

    it('writes nothing while the record cannot hold a row, and refuses the same', async () => {
      await ready(false);
      try {
        host = build();
        const subscription = await made();
        await subscriptions.update(subscription.id, OWNER, { enabled: false });
        expect(await refusal(inputFor(delivery(subscription.id)))).toBe('binding_mismatch');
        expect(await mongoose.models.ScheduleRun.countDocuments({})).toBe(0);
      } finally {
        await ready(true);
      }
    });

    it('still refuses when the row cannot be written at all', async () => {
      const subscription = await made();
      await subscriptions.update(subscription.id, OWNER, { enabled: false });
      const record = runs();
      host = build({
        runs: {
          ...record,
          skip: async () => {
            throw new Error('write failed SECRET-MARKER');
          },
        },
      });
      expect(await refusal(inputFor(delivery(subscription.id)))).toBe('binding_mismatch');
    });

    it('never turns a run already on record into a refusal', async () => {
      const subscription = await made();
      const { req } = await started(subscription);
      await subscriptions.update(subscription.id, OWNER, { enabled: false });
      expect(await refusal(inputFor({ ...req }))).toBe('binding_mismatch');
      expect(await row(subscription, req)).toMatchObject({ status: 'started' });
    });

    it('keeps the reason a run was refused where it was put under its grant', async () => {
      const subscription = await made();
      await grant(subscription, { everything: true });
      // Gone once the run is reserved, so it is refused where it would be put under its grant.
      host = build({ storage: { ...storage, readRunGrant: async () => null } });
      const req = delivery(subscription.id);
      jobStore.set(String(req.body?.conversationId), { status: 'running', createdAt: NOW });
      const input = inputFor(req);
      let thrown: unknown;
      await place(input).catch((error: unknown) => (thrown = error));
      expect(thrown).toBeInstanceOf(RunGrantPolicyError);
      // The chat route settles the failed turn with the error's own message.
      await host.settle({
        executionContext: input.executionContext,
        jobCreatedAt: NOW,
        status: 'error',
        error: (thrown as Error).message,
      });
      expect(await row(subscription, req)).toMatchObject({
        status: 'error',
        error: 'binding_mismatch',
      });
    });

    it('names a refusal by the record in its own words, not as an MCP outage', async () => {
      await ready(false);
      try {
        host = build();
        const subscription = await made();
        let thrown: unknown;
        await place(inputFor(delivery(subscription.id))).catch(
          (error: unknown) => (thrown = error),
        );
        expect(thrown).toBeInstanceOf(RunRefusal);
        expect(String(thrown)).toBe('RunRefusal: subscription_run_refused: blocked');
        expect(String(thrown)).not.toContain('mcp_');
        // Stored, it is the same code and nothing else.
        expect(runReason((thrown as Error).message)).toBe('blocked');
      } finally {
        await ready(true);
      }
    });
  });

  describe('what a refused turn writes to the log', () => {
    let warn: jest.SpyInstance;
    let error: jest.SpyInstance;
    let debug: jest.SpyInstance;

    beforeEach(() => {
      warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      error = jest.spyOn(logger, 'error').mockImplementation(() => logger);
      debug = jest.spyOn(logger, 'debug').mockImplementation(() => logger);
    });
    afterEach(() => {
      warn.mockRestore();
      error.mockRestore();
      debug.mockRestore();
    });

    /** The turn as the chat route runs it: put under its subscription, its failure logged. */
    async function turned(input: SubscriptionInput): Promise<RunRefusal> {
      let thrown: unknown;
      await place(input).catch((failure: unknown) => (thrown = failure));
      logGenerationStartFailure(thrown, {
        streamId: String(input.req.body?.conversationId),
        conversationId: String(input.req.body?.conversationId),
        continuation: false,
      });
      return thrown as RunRefusal;
    }

    /** Said once, as a warning, by the host alone, and never as an MCP failure. */
    function saidOnce(thrown: RunRefusal, line: string, code: string) {
      expect(thrown).toBeInstanceOf(RunRefusal);
      expect(thrown.refusal).toBe(code);
      expect(error).not.toHaveBeenCalled();
      expect(warn.mock.calls).toEqual([[line]]);
      const logged = JSON.stringify([warn.mock.calls, debug.mock.calls]);
      const carried = `${thrown.name}: ${thrown.message} ${thrown.stack}`;
      for (const text of [logged, carried]) {
        expect(text).not.toMatch(/mcp_|"server"|RunGrantPolicyError/);
        expect(text).not.toMatch(/\n\s+at /);
      }
    }

    it.each(['binding_mismatch', 'provider_missing', 'rbac_denied'] as const)(
      'says a delivery refused as %s once, as a warning, with no stack and no MCP label',
      async (reason) => {
        const subscription = await made();
        if (reason === 'binding_mismatch')
          await subscriptions.update(subscription.id, OWNER, { enabled: false });
        if (reason === 'provider_missing')
          await mongoose.models.AgentEventConnection.updateOne(
            { id: connectionId },
            { $set: { status: 'suspended' } },
          );
        if (reason === 'rbac_denied') access.mockResolvedValue('forbidden');
        const req = delivery(subscription.id);
        const thrown = await turned(inputFor(req));
        saidOnce(
          thrown,
          `[events] subscription ${subscription.id}: delivery refused (${reason})`,
          reason,
        );
        // The run host still reads it as the grant refusal it is, and the row keeps the reason.
        expect(thrown.failure.reason).toBe(reason);
        expect(await row(subscription, req)).toMatchObject({ status: 'refused', error: reason });
      },
    );

    it('says a run refused under its grant once, after its row was reserved', async () => {
      const subscription = await made();
      await grant(subscription, { everything: true });
      host = build({ storage: { ...storage, readRunGrant: async () => null } });
      const req = delivery(subscription.id);
      jobStore.set(String(req.body?.conversationId), { status: 'running', createdAt: NOW });
      const input = inputFor(req);
      const thrown = await turned(input);
      saidOnce(
        thrown,
        `[events] subscription ${subscription.id}: run refused (binding_mismatch)`,
        'binding_mismatch',
      );
      await host.settle({
        executionContext: input.executionContext,
        jobCreatedAt: NOW,
        status: 'error',
        error: thrown.message,
      });
      expect(await row(subscription, req)).toMatchObject({
        status: 'error',
        error: 'binding_mismatch',
      });
    });

    it('says a delivery the run record refused once: over its cap, then a second time', async () => {
      holdDate();
      const subscription = await subscriptions.create(OWNER, {
        ...draft,
        connection: connectionId,
        cap: { perHour: 2 },
      });
      const { req } = await started(subscription);
      warn.mockClear();
      saidOnce(
        await turned(inputFor({ ...req })),
        `[events] subscription ${subscription.id}: run refused (duplicate)`,
        'duplicate',
      );
      await started(subscription);
      warn.mockClear();
      saidOnce(
        await turned(inputFor(delivery(subscription.id))),
        `[events] subscription ${subscription.id}: run refused (capped)`,
        'capped',
      );
      expect(error).not.toHaveBeenCalled();
    });

    it('says a delivery refused while the record cannot hold a row once', async () => {
      await ready(false);
      try {
        host = build();
        const subscription = await made();
        saidOnce(
          await turned(inputFor(delivery(subscription.id))),
          `[events] subscription ${subscription.id}: run refused (blocked)`,
          'blocked',
        );
        expect(error).not.toHaveBeenCalled();
      } finally {
        await ready(true);
      }
    });

    it('says a delivery for a subscription that is gone once, though it leaves no row', async () => {
      saidOnce(
        await turned(inputFor(delivery('sub_gone'))),
        '[events] subscription sub_gone: delivery refused (binding_mismatch)',
        'binding_mismatch',
      );
      expect(await mongoose.models.ScheduleRun.countDocuments({})).toBe(0);
    });

    it('says the resume of a run whose subscription was turned off once, as the resume route logs it', async () => {
      const subscription = await made();
      const { req, input } = await started(subscription);
      await host.settle({
        executionContext: input.executionContext,
        jobCreatedAt: createdAt(req),
        status: 'requires_action',
      });
      await subscriptions.update(subscription.id, OWNER, { enabled: false });
      const conversationId = String(req.body?.conversationId);
      const resume = { user: { id: OWNER }, body: { agent_id: AGENT, conversationId } };
      const resumed = inputFor(
        resume,
        restoreExecutionContext(resume, {
          userId: OWNER,
          agent_id: AGENT,
          trigger: input.executionContext!.source as SavedRun['trigger'],
        }),
      );
      warn.mockClear();
      let thrown: unknown;
      await place(resumed).catch((failure: unknown) => (thrown = failure));
      logGenerationResumeFailure(thrown, conversationId);
      saidOnce(
        thrown as RunRefusal,
        `[events] subscription ${subscription.id}: resume refused (binding_mismatch)`,
        'binding_mismatch',
      );
      expect(await row(subscription, req)).toMatchObject({
        status: 'interrupted',
        error: 'binding_mismatch',
      });
    });

    it('lets a failure nobody expected reach the log as the error it is', async () => {
      const subscription = await made();
      host = build({
        getConnection: async () => {
          throw new Error('connection store is down');
        },
      });
      let thrown: unknown;
      await place(inputFor(delivery(subscription.id))).catch(
        (failure: unknown) => (thrown = failure),
      );
      logGenerationStartFailure(thrown, {
        streamId: 'conversation',
        conversationId: 'conversation',
        continuation: false,
      });
      expect(thrown).not.toBeInstanceOf(RunRefusal);
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0][0])).toContain('connection store is down');
    });
  });

  describe('a pause for the owner, and the resume that answers it', () => {
    /** The owner's own request to resume, and the saved job it continues. */
    function resumption(req: TriggerRequest, executionContext?: ExecutionContext) {
      const conversationId = String(req.body?.conversationId);
      const job = {
        createdAt: createdAt(req)!,
        metadata: {
          userId: OWNER,
          agent_id: AGENT,
          trigger: executionContext!.source as SavedRun['trigger'],
        },
      };
      const resume = { user: { id: OWNER }, body: { agent_id: AGENT, conversationId } };
      const input = inputFor(resume, restoreExecutionContext(resume, job.metadata));
      return { conversationId, job, resume, input };
    }

    /** A run that paused for its owner, as the chat route settles the turn that asked. */
    async function paused(subscription: Subscription) {
      const run = await started(subscription);
      await host.settle({
        request: run.req,
        executionContext: run.input.executionContext,
        jobCreatedAt: createdAt(run.req),
        conversationId: String(run.req.body?.conversationId),
        checkpointNamespace: 'generation-1',
        status: 'requires_action',
      });
      jobStore.get(String(run.req.body?.conversationId))!.status = 'requires_action';
      return run;
    }

    /** The settle seam of another replica, or of this one after a restart. */
    const elsewhere = () => {
      const other = build();
      return { other, settle: createResumeSettler([subscriptionSubject(() => other)]) };
    };

    it('pauses the row and ends it with what the resumed turn did, on another replica', async () => {
      bounds({ failures: 1 });
      const subscription = await made();
      const { req, input } = await paused(subscription);
      expect(await row(subscription, req)).toMatchObject({ status: 'requires_action' });
      const { other, settle } = elsewhere();
      const {
        conversationId,
        job,
        resume,
        input: resumed,
      } = resumption(req, input.executionContext);
      // The approval was claimed: the generation runs again, and the run is put under the grant.
      jobStore.get(conversationId)!.status = 'running';
      await placeRun([subscriptionSubject(() => other)], resumed);
      expect(await row(subscription, req)).toMatchObject({ status: 'started' });
      await expect(
        settle(resume, job, {
          conversationId,
          status: 'error',
          error: 'Scheduled run ended with an error response',
        }),
      ).resolves.toBe(true);
      expect(await row(subscription, req)).toMatchObject({
        status: 'error',
        error: 'error_response',
      });
      // The real outcome counts into the streak, as a first turn's does.
      expect(await stored(subscription.id)).toMatchObject({ enabled: false });
    });

    it.each([
      ['requires_action', { status: 'requires_action' }],
      ['error', { status: 'error', error: 'run_failed' }],
      ['aborted', { status: 'interrupted', error: 'stopped' }],
      ['complete', { status: 'started' }],
      ['running', { status: 'started' }],
    ])('records a resumed turn that left its generation %s', async (left, expected) => {
      const subscription = await made();
      const { req, input } = await paused(subscription);
      const { other, settle } = elsewhere();
      const {
        conversationId,
        job,
        resume,
        input: resumed,
      } = resumption(req, input.executionContext);
      jobStore.get(conversationId)!.status = 'running';
      await placeRun([subscriptionSubject(() => other)], resumed);
      jobStore.get(conversationId)!.status = left;
      await expect(settle(resume, job, { conversationId })).resolves.toBe(true);
      expect(await row(subscription, req)).toMatchObject(expected);
    });

    it('leaves the run to the sweep when a later generation took the conversation', async () => {
      const subscription = await made();
      const { req, input } = await paused(subscription);
      const { conversationId, job, resume } = resumption(req, input.executionContext);
      jobStore.set(conversationId, { status: 'error', createdAt: job.createdAt + 60_000 });
      await expect(elsewhere().settle(resume, job, { conversationId })).resolves.toBe(true);
      expect(await row(subscription, req)).toMatchObject({ status: 'requires_action' });
    });

    it('refuses a resume of a run that is no longer active on record', async () => {
      const subscription = await made();
      const { req, input } = await paused(subscription);
      await runs().finish(refOf(subscription, req), { status: 'interrupted' });
      const { input: resumed } = resumption(req, input.executionContext);
      expect(await refusal(resumed)).toBe('ended');
      expect(await row(subscription, req)).toMatchObject({ status: 'interrupted' });
    });

    it('refuses a resume in a generation the run was not put on record with', async () => {
      const subscription = await made();
      const { req, input } = await paused(subscription);
      const { conversationId, input: resumed } = resumption(req, input.executionContext);
      jobStore.set(conversationId, { status: 'running', createdAt: createdAt(req)! + 60_000 });
      expect(await refusal(resumed)).toBe('ended');
      expect(await row(subscription, req)).toMatchObject({ status: 'requires_action' });
    });

    it('ends the paused run, uncounted, when the subscription is no longer live at the resume', async () => {
      bounds({ failures: 1 });
      const subscription = await made();
      const { req, input } = await paused(subscription);
      await subscriptions.update(subscription.id, OWNER, { enabled: false });
      const { conversationId, input: resumed } = resumption(req, input.executionContext);
      jobStore.get(conversationId)!.status = 'running';
      expect(await refusal(resumed)).toBe('binding_mismatch');
      expect(await row(subscription, req)).toMatchObject({
        status: 'interrupted',
        error: 'binding_mismatch',
      });
      expect((await stored(subscription.id))?.failures).toBeUndefined();
    });

    it('settles nothing for a saved job no subscription started, or another owner holds', async () => {
      const subscription = await made();
      const { req, input } = await paused(subscription);
      const { conversationId, job, resume } = resumption(req, input.executionContext);
      const { settle } = elsewhere();
      await expect(
        settle(resume, { createdAt: job.createdAt }, { conversationId, status: 'success' }),
      ).resolves.toBe(true);
      // A job that belongs to someone else is refused where its context is rebuilt.
      await expect(
        settle({ ...resume, user: { id: OTHER } }, job, { conversationId, status: 'success' }),
      ).resolves.toBe(false);
      expect(await row(subscription, req)).toMatchObject({ status: 'requires_action' });
    });

    describe('where the deployment can hold it', () => {
      const ask = { canPause: true, getCheckpointer: async () => ({}) };

      it('asks a delivery as a schedule is asked: a shared store and a durable checkpointer', async () => {
        const subscription = await made();
        const { req } = await started(subscription);
        await expect(resolveRunPause({ ...ask, sharedStore: true, req })).resolves.toEqual({
          capable: true,
          prunes: true,
        });
        await expect(resolveRunPause({ ...ask, sharedStore: false, req })).resolves.toEqual({
          capable: false,
          prunes: true,
          missing: 'shared_store',
        });
        await expect(
          resolveRunPause({ ...ask, sharedStore: true, getCheckpointer: async () => null, req }),
        ).resolves.toEqual({ capable: false, prunes: false, missing: 'durable_checkpointer' });
        expect(waitsUnattended(req)).toBe(true);
      });

      it('asks a resume the same, from the grant its run was put under again', async () => {
        const subscription = await made();
        const { req, input } = await paused(subscription);
        const { conversationId, resume, input: resumed } = resumption(req, input.executionContext);
        jobStore.get(conversationId)!.status = 'running';
        // Before the run is put under its subscription, the request is anyone's.
        expect(waitsUnattended(resume)).toBe(false);
        await place(resumed);
        expect(waitsUnattended(resume)).toBe(true);
        await expect(
          resolveRunPause({ ...ask, sharedStore: false, req: resume }),
        ).resolves.toMatchObject({ capable: false, missing: 'shared_store' });
        // Nobody follows a resumed run's sign-in prompt either.
        expect(resumed.executionContext).toMatchObject({ unattended: true });
      });

      it('never lets the turn that reports its background work pause', async () => {
        const subscription = await made();
        await grant(subscription, { everything: true });
        const req: TriggerRequest = {
          user: { id: OWNER },
          ...asTurn({ triggered: true }),
          body: {
            agent_id: 'descendant',
            conversationId: 'conversation',
            clientRequestId: 'trigger_wakeup',
            agentEvent: { id: 'wake-1', type: 'task.completed', occurredAt: NOW },
            agentCompletion: {
              version: 1,
              sourceId: 'subagent-completion',
              trigger: {
                subject: { kind: 'subscription', id: subscription.id },
                origin: { agentId: AGENT },
              },
            },
          },
        };
        await expect(resolveRunPause({ ...ask, sharedStore: true, req })).resolves.toEqual({
          capable: false,
          prunes: true,
          missing: 'unattended',
        });
        expect(waitsUnattended(req)).toBe(false);
      });
    });
  });

  describe('reconcile', () => {
    const aged = (subscription: Subscription, req: TriggerRequest, field: string) =>
      mongoose.models.ScheduleRun.updateOne(
        { kind: 'subscription', subject: subscription.id, deliveryKey: req.body?.clientRequestId },
        { $set: { [field]: new Date(Date.now() - 3 * 3_600_000) } },
      );
    const generationOf = (req: TriggerRequest) => jobStore.get(String(req.body?.conversationId))!;

    it('ends a stale run whose generation is gone as interrupted, without counting it', async () => {
      bounds({ failures: 1 });
      const subscription = await made();
      const { req } = await started(subscription);
      await aged(subscription, req, 'firedAt');
      jobStore.delete(String(req.body?.conversationId));
      await expect(host.reconcile()).resolves.toBe(1);
      expect(await row(subscription, req)).toMatchObject({ status: 'interrupted' });
      expect(await stored(subscription.id)).toMatchObject({ enabled: true });
    });

    it('leaves a stale run whose own generation is still running', async () => {
      const subscription = await made();
      const { req } = await started(subscription);
      await aged(subscription, req, 'firedAt');
      await expect(host.reconcile()).resolves.toBe(0);
      expect(await row(subscription, req)).toMatchObject({ status: 'started' });
    });

    it('leaves a paused run alone for as long as its generation waits', async () => {
      const subscription = await made();
      const { req, input } = await started(subscription);
      await host.settle({
        executionContext: input.executionContext,
        jobCreatedAt: createdAt(req),
        status: 'requires_action',
      });
      generationOf(req).status = 'requires_action';
      await aged(subscription, req, 'firedAt');
      await expect(host.reconcile()).resolves.toBe(0);
      await expect(host.reconcile()).resolves.toBe(0);
      expect(await row(subscription, req)).toMatchObject({ status: 'requires_action' });
    });

    it('puts a pause on the row when the turn that paused never did', async () => {
      const subscription = await made();
      const { req } = await started(subscription);
      await aged(subscription, req, 'firedAt');
      generationOf(req).status = 'requires_action';
      await expect(host.reconcile()).resolves.toBe(0);
      expect(await row(subscription, req)).toMatchObject({ status: 'requires_action' });
    });

    it('ends a paused run whose generation is gone as interrupted: its approval expired', async () => {
      bounds({ failures: 1 });
      const subscription = await made();
      const { req, input } = await started(subscription);
      await host.settle({
        executionContext: input.executionContext,
        jobCreatedAt: createdAt(req),
        status: 'requires_action',
      });
      await aged(subscription, req, 'firedAt');
      // The job store let the paused generation go: nobody answered while it was kept.
      jobStore.delete(String(req.body?.conversationId));
      await expect(host.reconcile()).resolves.toBe(1);
      expect(await row(subscription, req)).toMatchObject({
        status: 'interrupted',
        error: 'approval_expired',
      });
      // Neither a failure nor the end of a streak, as a schedule's abandoned pause is not.
      expect(await stored(subscription.id)).toMatchObject({ enabled: true });
      expect((await stored(subscription.id))?.failures).toBeUndefined();
    });

    it('treats a run as lost when a later generation runs in its conversation', async () => {
      const subscription = await made();
      const { req } = await started(subscription);
      await aged(subscription, req, 'firedAt');
      // A later turn of the same conversation: the same key, another generation.
      jobStore.set(String(req.body?.conversationId), {
        status: 'running',
        createdAt: generationOf(req).createdAt + 60_000,
      });
      await expect(host.reconcile()).resolves.toBe(1);
      expect(await row(subscription, req)).toMatchObject({ status: 'interrupted' });
    });

    it('never reads an outcome from a generation that completed: a lost settle is interrupted', async () => {
      bounds({ failures: 2 });
      const subscription = await made();
      const first = await started(subscription);
      await host.settle({
        request: first.input.req,
        executionContext: first.input.executionContext,
        jobCreatedAt: createdAt(first.input.req),
        status: 'error',
      });
      // The next run's turn ended in an error part, which a generation still marks complete,
      // and its settle never landed.
      const { req } = await started(subscription);
      await aged(subscription, req, 'firedAt');
      generationOf(req).status = 'complete';
      await expect(host.reconcile()).resolves.toBe(1);
      expect(await row(subscription, req)).toMatchObject({ status: 'interrupted' });
      expect(await stored(subscription.id)).toMatchObject({ enabled: true, failures: 1 });
    });

    it('reaches a lost run behind more live runs than one pass reads', async () => {
      const subscription = await made();
      const old = new Date(Date.now() - 3 * 3_600_000);
      const createdAt = Date.now();
      for (let i = 0; i < 60; i++) {
        const ref = {
          subject: { kind: 'subscription', id: subscription.id },
          delivery: { key: `live-${i}`, event: { occurredAt: NOW } },
        };
        await runs().reserve(ref, {
          user: OWNER as never,
          firedAt: new Date(old.getTime() - (60 - i) * 1000),
          conversationId: `live-${i}`,
          jobCreatedAt: new Date(createdAt),
          configRevision: 0,
        });
        jobStore.set(`live-${i}`, { status: 'running', createdAt });
      }
      const { req } = await started(subscription);
      await aged(subscription, req, 'firedAt');
      jobStore.delete(String(req.body?.conversationId));
      await expect(host.reconcile()).resolves.toBe(0);
      await expect(host.reconcile()).resolves.toBe(1);
      expect(await row(subscription, req)).toMatchObject({ status: 'interrupted' });
    });

    it("finishes the subscription's step a crash left undone after the row was written", async () => {
      bounds({ failures: 1 });
      const subscription = await made();
      const { req } = await started(subscription);
      // The row was written, then the process stopped before the subscription's own step.
      await runs().finish(refOf(subscription, req), { status: 'error' });
      await aged(subscription, req, 'settledAt');
      await expect(host.reconcile()).resolves.toBe(1);
      expect(await stored(subscription.id)).toMatchObject({ enabled: false });
      await expect(host.reconcile()).resolves.toBe(0);
    });

    it('leaves a recent run alone', async () => {
      const subscription = await made();
      const { req } = await started(subscription);
      jobStore.delete(String(req.body?.conversationId));
      await expect(host.reconcile()).resolves.toBe(0);
    });
  });
});
