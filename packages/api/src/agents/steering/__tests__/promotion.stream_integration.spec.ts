import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { getPromotedSteerRequestId } from 'librechat-data-provider';
import { createModels, createMethods } from '@librechat/data-schemas';
import type { Redis, Cluster } from 'ioredis';
import type { InterruptedGeneration } from '~/stream/GenerationJobManager';
import type { SteerPromotionDeps } from '../promotion';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { completePromotedSteerHandoff, promoteInterruptedSteers } from '../promotion';
import { clearRedisTestPrefix } from '~/stream/__tests__/helpers/redis';
import { RedisJobStore } from '~/stream/implementations/RedisJobStore';
import { createAgentQueuedTurnLifecycle } from '~/agents/queuedTurns';
import { GenerationJobManager } from '~/stream/GenerationJobManager';
import { handleSteerRequest } from '../request';

jest.mock('../runtime', () => ({
  ...jest.requireActual('../runtime'),
  isSteeringSupported: jest.fn(() => true),
  isSteerPreemptSupported: jest.fn(() => true),
}));

jest.spyOn(console, 'log').mockImplementation();

/**
 * A run whose owner died is reaped by another replica's sweep; the steers it
 * accepted with `promoteLeftover` must reach durable queued turns from the
 * parked payload, without a second owner of their words.
 *
 * Run with: USE_REDIS=true npx jest promotion.stream_integration
 */
const agentId = 'agent_reaped_promotion';
const clientSteerId = 'client-steer-reaped';

let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let redis: Redis | Cluster | null = null;
let store: RedisJobStore;
let userId: string;
let conversationId: string;
let scheduled: number;
let reaped: InterruptedGeneration[];
let deps: SteerPromotionDeps & { steering: typeof GenerationJobManager.steering };
const originalEnv = { ...process.env };

beforeAll(async () => {
  process.env.USE_REDIS = process.env.USE_REDIS ?? 'true';
  process.env.USE_REDIS_CLUSTER = process.env.USE_REDIS_CLUSTER ?? 'false';
  process.env.REDIS_URI = process.env.REDIS_URI ?? 'redis://127.0.0.1:6379';
  process.env.REDIS_KEY_PREFIX = 'Steer-Promotion-Integration';
  process.env.REDIS_PING_INTERVAL = '0';
  const clients = await import('../../../cache/redisClients');
  redis = clients.ioredisClient;
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
  await redis?.quit().catch(() => undefined);
  process.env = originalEnv;
});

beforeEach(async () => {
  if (!redis) return;
  await Promise.all(
    ['AgentQueuedTurn', 'AgentQueuedTurnSequence', 'Conversation'].map((name) =>
      mongoose.models[name].deleteMany({}),
    ),
  );
  store = new RedisJobStore(redis, { runningTtl: 60 });
  await store.initialize();
  GenerationJobManager.configure({
    jobStore: store,
    eventTransport: new InMemoryEventTransport(),
    isRedis: false,
    cleanupOnComplete: false,
  });
  userId = new mongoose.Types.ObjectId().toString();
  conversationId = `reaped-${new mongoose.Types.ObjectId().toString()}`;
  await mongoose.models.Conversation.create({
    conversationId,
    user: userId,
    endpoint: 'agents',
    agent_id: agentId,
  });
  scheduled = 0;
  reaped = [];
  GenerationJobManager.setInterruptedGenerationHandler(async (target) => {
    reaped.push(target);
  });
  deps = {
    methods,
    lifecycle: createAgentQueuedTurnLifecycle({
      methods,
      getGenerationJob: async (id) => (await GenerationJobManager.getJob(id)) ?? null,
      completeSteerHandoff: (handoff) =>
        completePromotedSteerHandoff(GenerationJobManager.steering, handoff),
      getGenerationAdmissionEvidence: async () => null,
      enqueue: async () => {
        scheduled++;
        return { deliveryKey: `delivery-${scheduled}` };
      },
    }),
    steering: GenerationJobManager.steering,
    isShuttingDown: () => false,
  };
});

afterEach(async () => {
  if (!redis) return;
  GenerationJobManager.setInterruptedGenerationHandler(undefined);
  await GenerationJobManager.destroy();
  await clearRedisTestPrefix(redis, String(redis.options.keyPrefix ?? ''));
});

/** A running v2 generation whose owner stopped beating after accepting one steer;
 * this replica's sweep reaps it. */
async function reapAfterCrash() {
  const job = await GenerationJobManager.createJob(conversationId, userId, conversationId, {
    initialMetadata: {
      generationProtocolVersion: 2,
      agent_id: agentId,
      endpoint: 'agents',
      responseMessageId: 'response-lost',
    },
  });
  const accepted = await handleSteerRequest(
    { id: userId },
    {
      conversationId,
      generationCreatedAt: job.createdAt,
      clientSteerId,
      text: 'and rerun the migration',
      promoteLeftover: true,
    },
    { generationProtocolVersion: 2 },
  );
  expect(accepted.status).toBe(202);
  await redis!.hset(`stream:{${conversationId}}:job`, 'lastActiveAt', '1');
  await store.cleanup();
  expect(reaped).toEqual([
    {
      streamId: conversationId,
      createdAt: job.createdAt,
      conversationId,
      userId,
      responseMessageId: 'response-lost',
    },
  ]);
  return { target: reaped[0], steerId: accepted.body.steerId as string };
}

const liveRows = () =>
  methods.listActiveAgentQueuedTurns({
    user: new mongoose.Types.ObjectId(userId),
    conversationId,
  });

describe('promoting a reaped run’s steers', () => {
  it('turns the parked steer into one durable queued turn that owns its words', async () => {
    if (!redis) return;
    const { target, steerId } = await reapAfterCrash();

    await promoteInterruptedSteers(target, deps);
    /** A repeated hand-off for the same run finds nothing left to promote. */
    await promoteInterruptedSteers(target, deps);

    const rows = await liveRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      clientRequestId: getPromotedSteerRequestId(clientSteerId),
      parentMessageId: 'response-lost',
      steerSource: { steerId, clientSteerId, handoffAt: expect.any(Date) },
    });
    expect(scheduled).toBe(1);
    await expect(
      GenerationJobManager.steering.readParked(conversationId, { userId }),
    ).resolves.toEqual([]);
    await expect(
      GenerationJobManager.steering.getReceipt(conversationId, clientSteerId),
    ).resolves.toMatchObject({ state: 'recovered', promotedTurnId: rows[0].queuedTurnId });
    /** A client returning afterwards has nothing left to recover. */
    await expect(GenerationJobManager.steering.claim(conversationId, { userId })).resolves.toEqual(
      [],
    );
  });

  it('promotes a steer that a shutdown claim parked', async () => {
    if (!redis) return;
    const job = await GenerationJobManager.createJob(conversationId, userId, conversationId, {
      initialMetadata: {
        generationProtocolVersion: 2,
        agent_id: agentId,
        endpoint: 'agents',
        responseMessageId: 'response-lost',
      },
    });
    await handleSteerRequest(
      { id: userId },
      {
        conversationId,
        generationCreatedAt: job.createdAt,
        clientSteerId,
        text: 'and rerun the migration',
        promoteLeftover: true,
      },
      { generationProtocolVersion: 2 },
    );
    GenerationJobManager.setInterruptedGenerationHandler((target) =>
      promoteInterruptedSteers(target, deps),
    );

    await GenerationJobManager.destroy();

    const rows = await liveRows();
    expect(rows).toEqual([
      expect.objectContaining({ clientRequestId: getPromotedSteerRequestId(clientSteerId) }),
    ]);
    await expect(store.readParkedSteers(conversationId)).resolves.toBeUndefined();
  });

  it('promotes a model-only run’s steer under the run its job recorded', async () => {
    if (!redis) return;
    const run = {
      endpoint: 'openAI',
      settings: { model: 'gpt-5', temperature: 0.2 },
      ephemeralAgent: { web_search: true, mcp: ['docs'] },
      tools: ['web_search'],
    };
    await mongoose.models.Conversation.updateOne(
      { conversationId },
      { $set: { endpoint: 'openAI' }, $unset: { agent_id: 1 } },
    );
    const job = await GenerationJobManager.createJob(conversationId, userId, conversationId, {
      initialMetadata: {
        generationProtocolVersion: 2,
        endpoint: 'openAI',
        responseMessageId: 'response-lost',
        ephemeralRun: run,
      },
    });
    const accepted = await handleSteerRequest(
      { id: userId },
      {
        conversationId,
        generationCreatedAt: job.createdAt,
        clientSteerId,
        text: 'and rerun the migration',
        promoteLeftover: true,
      },
      { generationProtocolVersion: 2 },
    );
    expect(accepted.status).toBe(202);
    await redis!.hset(`stream:{${conversationId}}:job`, 'lastActiveAt', '1');
    await store.cleanup();
    /** The run survives the job hash, so another replica's sweep can promote it. */
    expect(reaped).toEqual([expect.objectContaining({ ephemeralRun: run })]);

    await promoteInterruptedSteers(reaped[0], deps);

    await expect(liveRows()).resolves.toHaveLength(1);
    await expect(
      methods.getAgentQueuedTurnByClientRequestId({
        user: new mongoose.Types.ObjectId(userId),
        conversationId,
        clientRequestId: getPromotedSteerRequestId(clientSteerId),
      }),
    ).resolves.toMatchObject({
      status: 'queued',
      parentMessageId: 'response-lost',
      ephemeralRun: run,
    });
    expect(scheduled).toBe(1);
  });

  it('leaves the steer to a client whose recovery claimed it first', async () => {
    if (!redis) return;
    const { target } = await reapAfterCrash();
    const recovered = await GenerationJobManager.steering.claimDetailed(
      conversationId,
      { userId },
      1,
    );
    expect(recovered.steers).toEqual([expect.objectContaining({ clientSteerId })]);

    await promoteInterruptedSteers(target, deps);

    await expect(liveRows()).resolves.toEqual([]);
  });
});
