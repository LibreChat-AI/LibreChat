import Redis from 'ioredis';
import mongoose from 'mongoose';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { codeEnvironmentAdmissionSchema } from 'librechat-data-provider';
import {
  createModels,
  createMethods,
  withGenerationWrites,
  createGenerationFenceStorage,
} from '@librechat/data-schemas';
import {
  getWorkspaceDispatchLease,
  withDetachedWorkspaceDispatch,
} from '../internal/providerLease';
import { startRedis, sleep, waitUntil } from '~/cache/__tests__/outage.helper';
import { RedisEventTransport } from '../implementations/RedisEventTransport';
import { GenerationJobManagerClass } from '../GenerationJobManager';
import { RedisJobStore } from '../implementations/RedisJobStore';
import { LOST_JOB_ERROR } from '../interfaces/IJobStore';
import { executeWorkspaceTool } from '~/code/workspace';

let redis: Awaited<ReturnType<typeof startRedis>>;
let mongo: MongoMemoryServer;
const db = new mongoose.Mongoose();
const fence = createGenerationFenceStorage(db);
const policy = { ttlMs: 900, graceMs: 100 };
const replicas: Array<{ manager: GenerationJobManagerClass; client: Redis; subscriber: Redis }> =
  [];

beforeAll(async () => {
  redis = await startRedis(false);
  mongo = await MongoMemoryServer.create({
    instance: { args: process.platform === 'win32' ? [] : ['--nounixsocket'] },
  });
  createModels(db);
  await db.connect(mongo.getUri());
  await db.models.Message.init();
});

afterEach(async () => {
  redis.restore();
  for (const { manager, client, subscriber } of replicas.splice(0)) {
    await manager.destroy({ settlementBudgetMs: 0 }).catch(() => undefined);
    client.disconnect();
    subscriber.disconnect();
  }
});

afterAll(async () => {
  await db.disconnect();
  await mongo?.stop();
  await redis?.close();
});

async function replica(
  url = redis.url,
  providerLease?: Parameters<GenerationJobManagerClass['configure']>[0]['providerLease'],
) {
  const client = new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    retryStrategy: () => 20,
  });
  const subscriber = client.duplicate();
  for (const connection of [client, subscriber]) connection.on('error', () => undefined);
  const store = new RedisJobStore(client);
  const manager = new GenerationJobManagerClass();
  manager.configure({
    jobStore: store,
    eventTransport: new RedisEventTransport(client, subscriber),
    isRedis: true,
    cleanupOnComplete: false,
    generationFence: fence,
    providerLease,
  });
  replicas.push({ manager, client, subscriber });
  await waitUntil(() => client.status === 'ready' && subscriber.status === 'ready');
  manager.initialize();
  return { manager, client, store, subscriber };
}

const owner = 'test-user';
const options = { initialMetadata: { generationProtocolVersion: 2 as const } };

function directUrl(): string {
  return `redis://127.0.0.1:${redis.admin.options.port}`;
}

/** Waits by the clock of Redis, which need not run at the speed of this process's timers. */
async function waitForRedisTime(end: number): Promise<void> {
  for (;;) {
    const [seconds, microseconds] = await redis.admin.time();
    const left = end - (Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000));
    if (left < 0) return;
    await sleep(left + 20);
  }
}

async function waitForLease(stream: string): Promise<void> {
  const key = `stream:{${stream}}:job`;
  const [expiry, grace] = await redis.admin.hmget(
    key,
    'providerLeaseExpiresAt',
    'providerLeaseGraceMs',
  );
  expect(Number(expiry)).toBeGreaterThan(0);
  await waitForRedisTime(Number(expiry) + Number(grace));
}

test('admits a successor after SIGKILL without waiting for the running job TTL', async () => {
  const stream = randomUUID();
  const worker = spawn(
    process.execPath,
    [
      '-e',
      `
    const Redis = require('ioredis');
    const { createGenerationFenceStorage, withGenerationWrites } = require('@librechat/data-schemas');
    const { GenerationJobManagerClass, RedisJobStore, RedisEventTransport } = require('./dist/index.cjs');
    const mongoose = require('mongoose');
    const [url, mongo, id, owner] = process.argv.slice(1);
    const r = new Redis(url);
    const manager = new GenerationJobManagerClass();
    manager.configure({jobStore:new RedisJobStore(r),eventTransport:new RedisEventTransport(r,r.duplicate()),isRedis:true,generationFence:createGenerationFenceStorage(mongoose)});
    withGenerationWrites(async () => {
      await mongoose.connect(mongo);
      const job = await manager.createJob(id,owner,id,{initialMetadata:{generationProtocolVersion:2}});
      if (!await manager.beginFencedChatProvider(id,job.createdAt,job.metadata.providerExecutionId,undefined,{ttlMs:900,graceMs:100})) process.exit(2);
      process.send(job.createdAt);
    }).catch(e => {console.error(e); process.exit(1);});
  `,
      redis.url,
      mongo.getUri(),
      stream,
      owner,
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { ...process.env, USE_REDIS: 'false' } },
  );
  const exited = once(worker, 'exit');
  try {
    const [epoch] = await Promise.race([
      once(worker, 'message'),
      exited.then(() => {
        throw new Error('Owner exited before starting its provider');
      }),
    ]);
    expect(worker.kill('SIGKILL')).toBe(true);
    await expect(exited).resolves.toEqual([null, 'SIGKILL']);
    const { manager, store } = await replica(directUrl());
    expect(await store.getJob(stream)).toMatchObject({
      createdAt: epoch,
      status: 'running',
      providerDrained: false,
    });
    await waitForLease(stream);
    const replacement = await manager.createJob(stream, owner, stream, options);
    expect(replacement.createdAt).toBeGreaterThan(Number(epoch));
    expect(await redis.admin.ttl(`stream:{${stream}}:job`)).toBeGreaterThan(30);
  } finally {
    worker.kill('SIGKILL');
    await exited;
  }
});

test('recovers after an outage outlasts shutdown and rejects the late predecessor save', async () => {
  const stream = randomUUID();
  const predecessor = await replica();
  const successor = await replica(directUrl());
  const store = createMethods(db);
  await withGenerationWrites(async () => {
    const job = await predecessor.manager.createJob(stream, owner, stream, options);
    const provider = job.metadata.providerExecutionId!;
    expect(
      await predecessor.manager.beginFencedChatProvider(
        stream,
        job.createdAt,
        provider,
        undefined,
        policy,
      ),
    ).toBe(true);
    const message = {
      messageId: randomUUID(),
      conversationId: stream,
      text: 'first',
      isCreatedByUser: false,
    };
    expect(await store.saveMessage({ userId: owner }, message)).toMatchObject({
      text: 'first',
      createdAt: expect.any(Date),
    });
    await expect(
      store.saveMessage({ userId: owner }, { ...message, text: 'unchanged' }, { insertOnly: true }),
    ).resolves.toMatchObject({ text: 'first' });
    await expect(
      store.saveConvo(
        { userId: owner },
        { conversationId: stream, title: 'first' },
        { appendMessageIds: [], initialAgentId: 'agent' },
      ),
    ).resolves.toMatchObject({
      conversationId: stream,
      title: 'first',
      createdAt: expect.any(Date),
    });
    await expect(
      db.models.Conversation.findOne({ conversationId: stream }).select('+initial_agent_id').lean(),
    ).resolves.toMatchObject({ initial_agent_id: 'agent' });
    const summaryId = randomUUID();
    await expect(
      store.saveMessage(
        { userId: owner },
        { ...message, messageId: summaryId, summary: 'prior context' },
      ),
    ).resolves.toMatchObject({
      messageId: summaryId,
      summary: 'prior context',
      createdAt: expect.any(Date),
    });
    await expect(
      db.models.Message.collection.findOne({ messageId: summaryId }),
    ).resolves.not.toHaveProperty('tenantId');
    const collection = db.models.Message.collection;
    const findOneAndUpdate = collection.findOneAndUpdate.bind(collection);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const intercept = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementationOnce(async (...args) => {
        enter();
        await held;
        return findOneAndUpdate(...args);
      });
    const late = store.saveMessage({ userId: owner }, { ...message, text: 'late-in-flight' });
    try {
      await entered;
      redis.block();
      await waitUntil(() => predecessor.client.status !== 'ready');
      predecessor.manager.prepareForShutdown();
      await predecessor.manager.destroy({ settlementBudgetMs: 100 });
      expect(await successor.store.getJob(stream)).toMatchObject({
        status: 'running',
        providerDrained: false,
      });
      await waitForLease(stream);
      const replacement = await successor.manager.createJob(stream, owner, stream, options);
      expect(replacement.createdAt).toBeGreaterThan(job.createdAt);
      release();
      await expect(late).resolves.toBeNull();
      await expect(
        store.saveMessage({ userId: owner }, { ...message, text: 'late' }),
      ).resolves.toBeNull();
      expect(
        await db.models.Message.findOne({ messageId: message.messageId }).lean(),
      ).toMatchObject({
        text: 'first',
      });
      await expect(
        store.saveConvo({ userId: owner }, { conversationId: stream, title: 'late' }),
      ).resolves.toBeNull();
    } finally {
      release();
      intercept.mockRestore();
      await late.catch(() => undefined);
    }
  });
});

test('a live owner renews through an original lease window and cannot be replaced or start twice', async () => {
  const stream = randomUUID();
  const first = await replica();
  const rival = await replica();
  await withGenerationWrites(async () => {
    const job = await first.manager.createJob(stream, owner, stream, options);
    const provider = job.metadata.providerExecutionId!;
    expect(
      await first.manager.beginFencedChatProvider(
        stream,
        job.createdAt,
        provider,
        undefined,
        policy,
      ),
    ).toBe(true);
    await sleep(policy.ttlMs + policy.graceMs);
    await expect(rival.manager.createJob(stream, owner, stream, options)).rejects.toMatchObject({
      code: 'GENERATION_PREDECESSOR_MISMATCH',
    });
    expect(await rival.store.beginProviderExecution(stream, job.createdAt, provider)).toBe(false);
    expect(job.abortController.signal.aborted).toBe(false);
    expect(await rival.store.getJob(stream)).toMatchObject({
      createdAt: job.createdAt,
      status: 'running',
      providerDrained: false,
    });
  });
});

test('default-on provider starts write a lease, while an explicit opt-out does not', async () => {
  const { manager } = await replica();
  await withGenerationWrites(async () => {
    for (const setting of [undefined, false] as const) {
      const stream = randomUUID();
      const job = await manager.createJob(stream, owner, stream, options);
      expect(
        await manager.beginFencedChatProvider(
          stream,
          job.createdAt,
          job.metadata.providerExecutionId!,
          undefined,
          setting,
        ),
      ).toBe(true);
      const key = `stream:{${stream}}:job`;
      expect(await redis.admin.hget(key, 'providerLeaseTtlMs')).toBe(
        setting === false ? null : '10000',
      );
    }
  });
});

describe('a run that shares its conversation', () => {
  const lease = (stream: string) =>
    redis.admin.hmget(`stream:{${stream}}:job`, 'providerLeaseExpiresAt', 'providerLeaseToken');

  async function start(kind: 'api' | 'compaction', providerLease?: false) {
    const { manager, store } = await replica(redis.url, providerLease ?? policy);
    const conversation = randomUUID();
    const stream = kind === 'api' ? randomUUID() : conversation;
    const job = await manager.createJob(stream, owner, conversation, options);
    const provider = job.metadata.providerExecutionId!;
    if (kind === 'compaction') {
      await redis.admin.hset(`stream:{${stream}}:job`, 'compact', '1');
      const setting = providerLease ?? policy;
      expect(
        await manager.beginFencedChatProvider(stream, job.createdAt, provider, undefined, setting),
      ).toBe(true);
    } else {
      expect(await manager.beginProviderExecution(stream, job.createdAt, provider)).toBe(true);
    }
    return { manager, store, stream, job, provider };
  }

  test.each(['api', 'compaction'] as const)(
    'shows that its %s run is alive, and stops showing it once it drained',
    async (kind) => {
      const { manager, stream, job, provider } = await start(kind);
      const [first, token] = await lease(stream);
      expect(Number(first)).toBeGreaterThan(0);
      expect(token).toBeNull();
      await sleep(policy.ttlMs + policy.graceMs);
      const [renewed] = await lease(stream);
      expect(Number(renewed)).toBeGreaterThan(Number(first));
      expect(job.abortController.signal.aborted).toBe(false);

      expect(await manager.markProviderExecutionDrained(stream, job.createdAt, provider)).toBe(
        true,
      );
      const [drained] = await lease(stream);
      await sleep(policy.ttlMs);
      expect((await lease(stream))[0]).toBe(drained);
      expect(job.abortController.signal.aborted).toBe(false);
    },
  );

  test('is not replaced by another run because its deadline passed', async () => {
    const { stream } = await start('compaction');
    const rival = await replica();
    replicas[0].client.disconnect();
    await sleep(policy.ttlMs * 2);
    await expect(rival.manager.createJob(stream, owner, stream, options)).rejects.toThrow(
      'Generation predecessor handoff could not be confirmed',
    );
  });

  test('leaves the writes of another API run in the conversation alone', async () => {
    const { manager } = await replica();
    const conversation = randomUUID();
    const runs = [randomUUID(), randomUUID()];
    for (const run of runs) {
      const job = await manager.createJob(run, owner, conversation, options);
      expect(
        await manager.beginProviderExecution(run, job.createdAt, job.metadata.providerExecutionId!),
      ).toBe(true);
    }
    expect(
      await db.connection
        .collection('generationWriteFences')
        .countDocuments({ conversationId: conversation }),
    ).toBe(0);
  });

  test.each(['api', 'compaction'] as const)(
    'starts its %s run without a deadline when leases are switched off',
    async (kind) => {
      const { stream } = await start(kind, false);
      expect(await lease(stream)).toEqual([null, null]);
    },
  );
});

describe('a run whose process is gone', () => {
  const recovery = { ...policy, recoverAfterMs: 500 };
  const field = (stream: string, name: string) => redis.admin.hget(`stream:{${stream}}:job`, name);
  /** The look for lost runs counts in whole seconds. */
  const gone = async (stream: string) =>
    waitForRedisTime(
      Number(await field(stream, 'providerLeaseExpiresAt')) + recovery.recoverAfterMs + 1_000,
    );

  /** Looks now, whichever server looked last. */
  async function look(server: Awaited<ReturnType<typeof replica>>) {
    await redis.admin.del('stream:lost_provider_sweep');
    await server.manager.endLostRuns();
  }

  /** The owner reaches Redis through the proxy, the servers that outlive it do not. */
  async function start(kind: 'chat' | 'api') {
    const dead = await replica(redis.url, recovery);
    const servers = [
      await replica(directUrl(), recovery),
      await replica(directUrl(), recovery),
    ] as const;
    const conversation = randomUUID();
    const stream = kind === 'api' ? randomUUID() : conversation;
    const job = await dead.manager.createJob(stream, owner, conversation, options);
    const provider = job.metadata.providerExecutionId!;
    expect(
      kind === 'api'
        ? await dead.manager.beginProviderExecution(stream, job.createdAt, provider)
        : await dead.manager.beginFencedChatProvider(
            stream,
            job.createdAt,
            provider,
            undefined,
            policy,
          ),
    ).toBe(true);
    return { dead, servers, stream, conversation, job, provider };
  }

  test.each(['chat', 'api'] as const)('ends once as failed (%s)', async (kind) => {
    await withGenerationWrites(async () => {
      const { servers, stream, conversation, job } = await start(kind);
      const ended: string[] = [];
      for (const { manager } of servers) {
        const complete = manager.completeJob.bind(manager);
        jest.spyOn(manager, 'completeJob').mockImplementation(async (...args) => {
          ended.push(args[0]);
          return complete(...args);
        });
      }
      redis.block();
      await gone(stream);
      await Promise.all(
        servers.map(async ({ manager, store }) => {
          const claims = await store.findLostProviders(recovery.recoverAfterMs, 1);
          expect(claims.length).toBeLessThanOrEqual(1);
          await redis.admin.del('stream:lost_provider_sweep');
          await manager.endLostRuns();
        }),
      );
      await look(servers[1]);
      expect(ended).toEqual([stream]);
      expect(await servers[0].store.getJob(stream)).toMatchObject({
        status: 'error',
        error: LOST_JOB_ERROR,
        providerDrained: true,
      });
      const next = await servers[1].manager.createJob(
        kind === 'api' ? randomUUID() : stream,
        owner,
        conversation,
        options,
      );
      expect(next.status).toBe('running');
      expect(job.abortController.signal.aborted).toBe(false);
    });
  });

  test('is left alone while its process renews, also after a short outage', async () => {
    const { servers, stream, job } = await start('api');
    await sleep(policy.ttlMs * 3);
    await look(servers[0]);
    redis.block();
    await sleep(policy.ttlMs);
    await look(servers[0]);
    redis.restore();
    await sleep(policy.ttlMs * 3);
    await look(servers[0]);
    expect((await servers[0].store.getJob(stream))?.status).toBe('running');
    expect(job.abortController.signal.aborted).toBe(false);
  });

  test('saves nothing more and stops when its process comes back', async () => {
    const { dead, servers, stream, job, provider } = await withGenerationWrites(async () => {
      const run = await start('chat');
      const { saveMessage } = createMethods(db);
      const message = {
        messageId: randomUUID(),
        conversationId: run.stream,
        text: 'partial',
        isCreatedByUser: false,
      };
      expect(await saveMessage({ userId: owner }, message)).toMatchObject({ text: 'partial' });
      redis.block();
      await gone(run.stream);
      await look(run.servers[0]);
      await expect(
        saveMessage({ userId: owner }, { ...message, text: 'late' }),
      ).resolves.toBeNull();
      expect(
        await db.models.Message.findOne({ messageId: message.messageId }).lean(),
      ).toMatchObject({ text: 'partial' });
      return run;
    });
    redis.restore();
    await waitUntil(() => job.abortController.signal.aborted);
    expect(await dead.manager.completeJob(stream, undefined, job.createdAt)).toBe(false);
    expect(await field(stream, 'providerExecutionId')).toBe(provider);
    expect((await servers[0].store.getJob(stream))?.status).toBe('error');
  });

  describe('and whose process lives, but could not reach Redis as its turn ended', () => {
    /** Its last step fails, so its job still says that it runs. */
    async function endUnreachable() {
      const run = await start('api');
      const { dead, servers, stream, job, provider } = run;
      const end = jest.fn(async () => {
        await servers[0].manager.completeJob(stream, LOST_JOB_ERROR, job.createdAt, {
          expectedProviderExecutionId: provider,
        });
      });
      servers[0].manager.setLostRunHandler(end);
      redis.block();
      await waitUntil(() => dead.client.status !== 'ready');
      await expect(
        dead.manager.markProviderExecutionDrained(stream, job.createdAt, provider),
      ).rejects.toThrow();
      const comeBack = async () => {
        redis.restore();
        await waitUntil(() => dead.client.status === 'ready');
        await dead.manager['retryFixedDrains']();
      };
      return { ...run, end, comeBack };
    }

    test('is ended by the server that took it over', async () => {
      const { servers, stream, end, comeBack } = await endUnreachable();
      const finish = end.getMockImplementation()!;
      end.mockImplementation(async () => {
        await comeBack();
        expect((await servers[1].store.getJob(stream))?.status).toBe('running');
        await finish();
      });
      await gone(stream);
      await look(servers[0]);
      expect(end).toHaveBeenCalledTimes(1);
      expect(await servers[1].store.getJob(stream)).toMatchObject({
        status: 'error',
        error: LOST_JOB_ERROR,
      });
    });

    test('is ended by its own process when that comes back first', async () => {
      const { servers, stream, end, comeBack } = await endUnreachable();
      await comeBack();
      await gone(stream);
      await look(servers[0]);
      expect(end).not.toHaveBeenCalled();
      expect(await servers[1].store.getJob(stream)).toMatchObject({
        status: 'error',
        error: 'Generation interrupted',
        providerDrained: true,
      });
    });
  });

  test('is taken over again when the server that was ending it dies too', async () => {
    const { servers, stream } = await start('api');
    redis.block();
    await gone(stream);
    const failing = jest.fn().mockRejectedValue(new Error('gone as well'));
    servers[0].manager.setLostRunHandler(failing);
    await look(servers[0]);
    expect(failing).toHaveBeenCalledTimes(1);
    await look(servers[1]);
    expect((await servers[1].store.getJob(stream))?.status).toBe('running');
    await redis.admin.hset(`stream:{${stream}}:job`, 'providerLossClaimedUntil', '1');
    await look(servers[1]);
    expect((await servers[1].store.getJob(stream))?.status).toBe('error');
  });
});

describe('a run whose process is gone before it started', () => {
  const recovery = { ...policy, recoverAfterMs: 500, startWithinMs: 1_500 };
  const jobKey = (stream: string) => `stream:{${stream}}:job`;

  async function create(lease: Parameters<typeof replica>[1] = recovery) {
    const dead = await replica(redis.url, lease);
    const server = await replica(directUrl(), lease);
    const stream = randomUUID();
    const job = await dead.manager.createJob(stream, owner, stream, options);
    return { dead, server, stream, job, provider: job.metadata.providerExecutionId! };
  }

  /** Looks once the run has been without a start for too long. */
  async function lookLate({
    stream,
    server,
  }: Pick<Awaited<ReturnType<typeof create>>, 'stream' | 'server'>) {
    const [createdAt, activeAt] = await redis.admin.hmget(
      jobKey(stream),
      'createdAt',
      'lastActiveAt',
    );
    await waitForRedisTime(Number(activeAt ?? createdAt) + recovery.startWithinMs + 1_000);
    await redis.admin.del('stream:lost_provider_sweep');
    await server.manager.endLostRuns();
    return (await server.store.getJob(stream))?.status;
  }

  test('ends as failed, and is not marked as started', async () => {
    const run = await create();
    await redis.admin.del('stream:lost_provider_sweep');
    await run.server.manager.endLostRuns();
    expect((await run.server.store.getJob(run.stream))?.status).toBe('running');
    expect(await lookLate(run)).toBe('error');
    const ended = await run.server.store.getJob(run.stream);
    expect(ended).toMatchObject({ error: LOST_JOB_ERROR, providerDrained: true });
    expect(ended?.providerExecutionStartedId).toBeUndefined();
  });

  test.each(['chat', 'api'] as const)(
    'can no longer be started by its own server once it was taken over (%s)',
    async (kind) => {
      await withGenerationWrites(async () => {
        const run = await create();
        const { dead, server, stream, job, provider } = run;
        const starts: boolean[] = [];
        const start = async () =>
          starts.push(
            kind === 'api'
              ? await dead.manager.beginProviderExecution(stream, job.createdAt, provider)
              : await dead.manager.beginFencedChatProvider(
                  stream,
                  job.createdAt,
                  provider,
                  undefined,
                  policy,
                ),
          );
        const release = server.store.releaseLostProvider.bind(server.store);
        jest.spyOn(server.store, 'releaseLostProvider').mockImplementation(async (...args) => {
          await start();
          const released = await release(...args);
          await start();
          return released;
        });
        expect(await lookLate(run)).toBe('error');
        await start();
        expect(starts).toEqual([false, false, false]);
      });
    },
  );

  test('is taken over again when the server that was ending it dies too', async () => {
    const run = await create();
    const failing = jest.fn().mockRejectedValue(new Error('gone as well'));
    run.server.manager.setLostRunHandler(failing);
    expect(await lookLate(run)).toBe('running');
    expect(await lookLate(run)).toBe('running');
    expect(failing).toHaveBeenCalledTimes(1);
    run.server.manager.setLostRunHandler(undefined);
    await redis.admin.hset(jobKey(run.stream), 'providerLossClaimedUntil', '1');
    expect(await lookLate(run)).toBe('error');
  });

  const resumed = { preResumeProvenance: '{}' };
  test.each([
    ['has started', { providerExecutionStartedId: 'started', providerDrained: '0' }],
    ['waits for a decision', { status: 'requires_action' }],
    ['is the stream of a subagent', { subagentTaskId: 'task' }],
    ['is a resumed event agent', { ...resumed, agentEventDeliveryKey: 'delivery' }],
    [
      'is a resumed event agent of an earlier call',
      { ...resumed, agentEventInvocationKey: 'call' },
    ],
    ['is a resumed background response', { ...resumed, terminalPersistenceOwner: 'external' }],
  ])('is left alone when it %s', async (_name, fields) => {
    const run = await create();
    const before = String(fields['status' as keyof typeof fields] ?? 'running');
    await redis.admin.hset(jobKey(run.stream), fields);
    expect(await lookLate(run)).toBe(before);
    expect(await redis.admin.hexists(jobKey(run.stream), 'providerLeaseRevoked')).toBe(0);
  });

  test.each([
    ['a new event agent', { agentEventDeliveryKey: 'delivery' }],
    ['a new background response', { terminalPersistenceOwner: 'external' }],
    ['a resumed chat', resumed],
  ])('is ended when it is %s', async (_name, fields) => {
    const run = await create();
    const ended: string[] = [];
    run.server.manager.setLostRunHandler(async ({ streamId }) => void ended.push(streamId));
    await redis.admin.hset(jobKey(run.stream), fields);
    await lookLate(run);
    expect(ended).toEqual([run.stream]);
  });

  test('counts from the last approval', async () => {
    const run = await create();
    await sleep(recovery.startWithinMs);
    await redis.admin.hset(jobKey(run.stream), 'lastActiveAt', String(Date.now()));
    await redis.admin.del('stream:lost_provider_sweep');
    await run.server.manager.endLostRuns();
    expect((await run.server.store.getJob(run.stream))?.status).toBe('running');
    expect(await lookLate(run)).toBe('error');
  });

  test('is left alone when leases are switched off', async () => {
    expect(await lookLate(await create(false))).toBe('running');
  });
});

test('a newer replica cannot take over an undrained legacy owner without a lease', async () => {
  const stream = randomUUID();
  const legacy = await replica();
  const newer = await replica(directUrl());
  const job = await legacy.manager.createJob(stream, owner, stream, options);
  const provider = job.metadata.providerExecutionId!;
  expect(await legacy.manager.beginProviderExecution(stream, job.createdAt, provider)).toBe(true);
  const key = `stream:{${stream}}:job`;
  expect(await redis.admin.hget(key, 'providerLeaseToken')).toBeNull();
  // Lose its abort channel but keep the legacy provider running. Redis's
  // legacy abort timeout is not proof of termination or lease expiration.
  legacy.subscriber.disconnect();
  const revoke = jest.spyOn(fence, 'advance');
  await expect(newer.manager.createJob(stream, owner, stream, options)).rejects.toThrow(
    'predecessor handoff could not be confirmed',
  );
  expect(job.abortController.signal.aborted).toBe(false);
  expect(revoke).not.toHaveBeenCalled();
});

test.each(['same', 'other'] as const)(
  'revokes an expired paused segment and restores preempt on the %s replica',
  async (placement) => {
    const stream = randomUUID();
    const first = await replica();
    const router = await replica(directUrl());
    const next = placement === 'same' ? first : router;
    const dbMethods = createMethods(db);
    const message = {
      messageId: randomUUID(),
      conversationId: stream,
      text: 'paused',
      isCreatedByUser: false,
    };
    await withGenerationWrites(async () => {
      const job = await first.manager.createJob(stream, owner, stream, options);
      const provider = job.metadata.providerExecutionId!;
      expect(
        await first.manager.beginFencedChatProvider(
          stream,
          job.createdAt,
          provider,
          undefined,
          policy,
        ),
      ).toBe(true);
      await expect(dbMethods.saveMessage({ userId: owner }, message)).resolves.toMatchObject({
        text: 'paused',
      });
      const action = {
        actionId: randomUUID(),
        streamId: stream,
        conversationId: stream,
        createdAt: Date.now(),
        payload: { type: 'ask_user_question' as const, question: { question: 'Continue?' } },
      };
      expect(
        await first.manager.approvals.pause(stream, action, {
          expectedCreatedAt: job.createdAt,
          expectedProviderExecutionId: provider,
        }),
      ).toBe(true);
      const resumed = randomUUID();
      const resolve = () =>
        next.manager.approvals.resolve(
          stream,
          action.actionId,
          { providerExecutionId: resumed, providerDrained: true, preemptCapable: true },
          job.createdAt,
        );
      expect(await resolve()).toBe(false);
      redis.block();
      await waitForLease(stream);
      // An unreachable owner keeps running; nothing has acted on its lease yet.
      expect(job.abortController.signal.aborted).toBe(false);
      if (placement === 'same') {
        // The owner survived the outage, so it drains instead of having its lease revoked.
        redis.restore();
        await waitUntil(() => first.client.status === 'ready');
        expect(
          await first.manager.markProviderExecutionDrained(stream, job.createdAt, provider),
        ).toBe(true);
      }
      const facade = await next.manager.getJob(stream);
      expect(facade?.createdAt).toBe(job.createdAt);
      expect(await resolve()).toBe(true);
      expect((await next.manager.getJob(stream))?.abortController.signal.aborted).toBe(false);
      expect(await resolve()).toBe(false);
      await expect(
        dbMethods.saveMessage({ userId: owner }, { ...message, text: 'old' }),
      ).resolves.toBeNull();
      await withGenerationWrites(async () => {
        expect(
          await next.manager.beginFencedChatProvider(
            stream,
            job.createdAt,
            resumed,
            undefined,
            policy,
          ),
        ).toBe(true);
        await expect(
          dbMethods.saveMessage({ userId: owner }, { ...message, text: 'resumed' }),
        ).resolves.toMatchObject({ text: 'resumed' });
        const steerId = randomUUID();
        const enqueued = await router.manager.steering.enqueueVersioned(
          stream,
          { steerId, text: 'interrupt', userId: owner, createdAt: Date.now() },
          true,
          job.createdAt,
        );
        if (typeof enqueued === 'number')
          throw new Error(`Unexpected enqueue rejection: ${enqueued}`);
        await router.manager.requestPreempt(
          stream,
          steerId,
          job.createdAt,
          enqueued.item.preemptRevision ?? 0,
        );
        await waitUntil(() => next.manager.isPreemptRequested(stream));
        expect(next.manager.getArmedPreemptIds(stream)).toContain(steerId);
      });
    });
  },
);

/** A paused run whose review can be answered while its owner still has to record its drain. */
async function answerable() {
  const stream = randomUUID();
  const first = await replica();
  const other = await replica(directUrl());
  const job = await first.manager.createJob(stream, owner, stream, options);
  const provider = job.metadata.providerExecutionId!;
  expect(
    await first.manager.beginFencedChatProvider(stream, job.createdAt, provider, undefined, policy),
  ).toBe(true);
  const action = {
    actionId: randomUUID(),
    streamId: stream,
    conversationId: stream,
    createdAt: Date.now(),
    payload: { type: 'ask_user_question' as const, question: { question: 'Continue?' } },
  };
  expect(
    await first.manager.approvals.pause(stream, action, {
      expectedCreatedAt: job.createdAt,
      expectedProviderExecutionId: provider,
      persistencePending: true,
    }),
  ).toBe(true);
  expect(
    await first.manager.approvals.finishPausePersistence(stream, action.actionId, job.createdAt),
  ).toBe(true);
  const answer = (replica: typeof first, actionId = action.actionId) =>
    replica.manager.approvals.resolve(
      stream,
      actionId,
      { providerExecutionId: randomUUID(), providerDrained: true },
      job.createdAt,
    );
  const drain = () => first.manager.markProviderExecutionDrained(stream, job.createdAt, provider);
  return { stream, job, first, other, answer, drain };
}

test.each(['first', 'other'] as const)(
  'an answer on the %s replica waits for the pausing owner to drain, and only one wins',
  async (placement) => {
    await withGenerationWrites(async () => {
      const paused = await answerable();
      const reads = jest.spyOn(paused[placement].store, 'getJob');
      const answers = Promise.all([
        paused.answer(paused[placement]),
        paused.answer(paused[placement]),
      ]);
      await waitUntil(() => reads.mock.calls.length >= 4);
      expect(await paused.drain()).toBe(true);
      expect((await answers).sort()).toEqual([false, true]);
      expect(await paused.answer(paused[placement])).toBe(false);
    });
  },
);

test('an answer to another action does not wait for the owner', async () => {
  await withGenerationWrites(async () => {
    const paused = await answerable();
    const reads = jest.spyOn(paused.other.store, 'getJob');
    expect(await paused.answer(paused.other, randomUUID())).toBe(false);
    expect(reads).toHaveBeenCalledTimes(1);
  });
});

test('an answer to a drained pause reads the job once', async () => {
  await withGenerationWrites(async () => {
    const paused = await answerable();
    expect(await paused.drain()).toBe(true);
    const reads = jest.spyOn(paused.other.store, 'getJob');
    expect(await paused.answer(paused.other)).toBe(true);
    expect(reads).toHaveBeenCalledTimes(1);
  });
});

test('a waiting answer is refused once the run is stopped', async () => {
  await withGenerationWrites(async () => {
    const paused = await answerable();
    const reads = jest.spyOn(paused.other.store, 'getJob');
    const answer = paused.answer(paused.other);
    await waitUntil(() => reads.mock.calls.length >= 2);
    await paused.first.manager.abortJob(paused.stream);
    expect(await answer).toBe(false);
  });
});

test('a waiting answer takes over from an owner that dies before it drains', async () => {
  await withGenerationWrites(async () => {
    const paused = await answerable();
    const answer = paused.answer(paused.other);
    redis.block();
    expect(await answer).toBe(true);
  });
});

test('a Redis outage longer than the lease keeps a live owner running when no successor exists', async () => {
  const stream = randomUUID();
  const owner_ = await replica();
  const rival = await replica(directUrl());
  const store = createMethods(db);
  await withGenerationWrites(async () => {
    const job = await owner_.manager.createJob(stream, owner, stream, options);
    expect(
      await owner_.manager.beginFencedChatProvider(
        stream,
        job.createdAt,
        job.metadata.providerExecutionId!,
        undefined,
        policy,
      ),
    ).toBe(true);
    const message = {
      messageId: randomUUID(),
      conversationId: stream,
      text: 'before',
      isCreatedByUser: false,
    };
    await expect(store.saveMessage({ userId: owner }, message)).resolves.toMatchObject({
      text: 'before',
    });
    redis.block();
    await waitUntil(() => owner_.client.status !== 'ready');
    await waitForLease(stream);
    expect(job.abortController.signal.aborted).toBe(false);
    redis.restore();
    await waitUntil(() => owner_.client.status === 'ready');
    const key = `stream:{${stream}}:job`;
    const now = async () => {
      const [seconds, microseconds] = await redis.admin.time();
      return Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000);
    };
    // The next renewal reclaims the expired lease because nothing replaced the job.
    const renewed = Date.now() + 5000;
    while (Number(await redis.admin.hget(key, 'providerLeaseExpiresAt')) <= (await now())) {
      if (Date.now() > renewed) throw new Error('The owner did not renew its lease');
      await sleep(20);
    }
    expect(job.abortController.signal.aborted).toBe(false);
    await expect(rival.manager.createJob(stream, owner, stream, options)).rejects.toMatchObject({
      code: 'GENERATION_PREDECESSOR_MISMATCH',
    });
    await expect(
      store.saveMessage({ userId: owner }, { ...message, text: 'after' }),
    ).resolves.toMatchObject({ text: 'after' });
  });
});

test.each(['exact', 'replaced', 'revoked'] as const)(
  'a late drain allows detached dispatch only for the exact owner (%s)',
  async (ownerState) => {
    const stream = randomUUID();
    const { manager, store } = await replica();
    const successor = await replica(directUrl());
    await withGenerationWrites(async () => {
      const job = await manager.createJob(stream, owner, stream, options);
      const provider = job.metadata.providerExecutionId!;
      expect(
        await manager.beginFencedChatProvider(stream, job.createdAt, provider, undefined, policy),
      ).toBe(true);
      const dispatch = getWorkspaceDispatchLease();
      expect(dispatch?.canDispatchDetached()).toBe(true);
      if (ownerState === 'revoked') {
        const action = {
          actionId: randomUUID(),
          streamId: stream,
          conversationId: stream,
          createdAt: Date.now(),
          payload: { type: 'ask_user_question' as const, question: { question: 'Continue?' } },
        };
        expect(
          await manager.approvals.pause(stream, action, {
            expectedCreatedAt: job.createdAt,
            expectedProviderExecutionId: provider,
          }),
        ).toBe(true);
      }
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const mark = store.markProviderExecutionDrained.bind(store);
      jest.spyOn(store, 'markProviderExecutionDrained').mockImplementationOnce(async (...args) => {
        entered.resolve();
        await resume.promise;
        return mark(...args);
      });
      const draining = manager.markProviderExecutionDrained(stream, job.createdAt, provider);
      try {
        await entered.promise;
        await waitForLease(stream);
        expect(dispatch?.canDispatch()).toBe(false);
        expect(dispatch?.canDispatchDetached()).toBe(false);
        if (ownerState === 'replaced') {
          const replacement = await successor.manager.createJob(stream, owner, stream, options);
          expect(replacement.createdAt).toBeGreaterThan(job.createdAt);
        } else if (ownerState === 'revoked') {
          expect(
            await successor.store.revokeExpiredPausedLease(stream, job.createdAt, provider),
          ).toBe(true);
        }
      } finally {
        resume.resolve();
      }
      const exact = ownerState === 'exact';
      await expect(draining).resolves.toBe(exact);
      expect(dispatch?.canDispatch()).toBe(false);
      expect(dispatch?.canDispatchDetached()).toBe(exact);
    });
  },
);

test('a child can dispatch after successful terminal cleanup and provider drain', async () => {
  const stream = randomUUID();
  const { manager } = await replica();
  await withGenerationWrites(async () => {
    const job = await manager.createJob(stream, owner, stream, options);
    const provider = job.metadata.providerExecutionId!;
    expect(
      await manager.beginFencedChatProvider(stream, job.createdAt, provider, undefined, policy),
    ).toBe(true);
    const dispatch = getWorkspaceDispatchLease();
    if (dispatch == null) throw new Error('Expected a fenced provider dispatch lease');
    expect(dispatch.canDispatch()).toBe(true);
    expect(
      await manager.completeJob(stream, undefined, job.createdAt, {
        expectedProviderExecutionId: provider,
      }),
    ).toBe(true);
    expect(job.abortController.signal.aborted).toBe(true);
    expect(dispatch?.canDispatch()).toBe(false);
    expect(await manager.markProviderExecutionDrained(stream, job.createdAt, provider)).toBe(true);
    expect(dispatch?.canDispatch()).toBe(false);
    await expect(
      withDetachedWorkspaceDispatch(
        {
          canDispatch: dispatch.canDispatchDetached,
          canDispatchDetached: dispatch.canDispatchDetached,
        },
        () =>
          executeWorkspaceTool({
            baseURL: 'https://code.example.test',
            authHeaders: {},
            request: {
              protocolVersion: 1,
              operation: 'read_file',
              workspaceId: 'primary',
              path: 'note.txt',
            },
            fetchImpl: async () =>
              Response.json({
                protocolVersion: 1,
                operation: 'read_file',
                workspaceId: 'primary',
                path: 'note.txt',
                content: 'ready',
                startLine: 1,
                endLine: 1,
                truncated: false,
              }),
          }),
      ),
    ).resolves.toMatchObject({ content: 'ready' });
  });
});

test('an owner cut off from Redis while a successor takes over is fenced, then stops', async () => {
  const stream = randomUUID();
  const predecessor = await replica();
  const successor = await replica(directUrl());
  const store = createMethods(db);
  await withGenerationWrites(async () => {
    const job = await predecessor.manager.createJob(stream, owner, stream, options);
    expect(
      await predecessor.manager.beginFencedChatProvider(
        stream,
        job.createdAt,
        job.metadata.providerExecutionId!,
        undefined,
        policy,
      ),
    ).toBe(true);
    const dispatch = getWorkspaceDispatchLease();
    expect(dispatch?.canDispatchDetached()).toBe(true);
    const message = {
      messageId: randomUUID(),
      conversationId: stream,
      text: 'first',
      isCreatedByUser: false,
    };
    await expect(store.saveMessage({ userId: owner }, message)).resolves.toMatchObject({
      text: 'first',
    });
    redis.block();
    await waitUntil(() => predecessor.client.status !== 'ready');
    await waitForLease(stream);
    const replacement = await successor.manager.createJob(stream, owner, stream, options);
    expect(replacement.createdAt).toBeGreaterThan(job.createdAt);
    expect(job.abortController.signal.aborted).toBe(false);
    // The successor advanced the write epoch, so the cached reservation writes nothing.
    await expect(
      store.saveMessage({ userId: owner }, { ...message, text: 'late' }),
    ).resolves.toBeNull();
    expect(await db.models.Message.findOne({ messageId: message.messageId }).lean()).toMatchObject({
      text: 'first',
    });
    redis.restore();
    await waitUntil(() => job.abortController.signal.aborted);
    expect(dispatch?.canDispatchDetached()).toBe(false);
  });
});

test.each([false, true])(
  'blocks stale workspace POST retries after a Redis partition (durable=%s)',
  async (durableRequests) => {
    const stream = randomUUID();
    const predecessor = await replica();
    const successor = await replica(directUrl());
    await withGenerationWrites(async () => {
      const job = await predecessor.manager.createJob(stream, owner, stream, options);
      expect(
        await predecessor.manager.beginFencedChatProvider(
          stream,
          job.createdAt,
          job.metadata.providerExecutionId!,
          undefined,
          policy,
        ),
      ).toBe(true);
      let posts = 0;
      const fetchImpl = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith('/capabilities')) {
          return Response.json({ durableWorkspaceRequests: 1 });
        }
        if (init?.method === 'GET') return new Response(null, { status: 404 });
        if (init?.method !== 'POST') return new Response(null, { status: 204 });
        posts++;
        if (posts > 1) {
          return Response.json({
            protocolVersion: 1,
            operation: 'execute_command',
            workspaceId: 'primary',
            stdout: '',
            stderr: '',
            exitCode: 0,
          });
        }
        redis.block();
        await waitUntil(() => predecessor.client.status !== 'ready');
        await waitForLease(stream);
        const replacement = await successor.manager.createJob(stream, owner, stream, options);
        expect(replacement.createdAt).toBeGreaterThan(job.createdAt);
        expect(job.abortController.signal.aborted).toBe(false);
        return Response.json(
          { error: 'rate_limited', retry_after_seconds: 1 },
          { status: 429, headers: { 'Retry-After': '1' } },
        );
      });
      const result = executeWorkspaceTool({
        baseURL: 'https://code.example.test',
        authHeaders: {},
        request: {
          protocolVersion: 1,
          operation: 'execute_command',
          workspaceId: 'primary',
          command: 'echo test',
        },
        signal: job.abortController.signal,
        fetchImpl,
        admission: codeEnvironmentAdmissionSchema.parse({ durableRequests }),
      }).catch((error: unknown) => error);
      const failure = await result;
      expect(posts).toBe(1);
      expect(failure).toMatchObject({ reason: 'generation_lease_unavailable' });
    });
  },
);
