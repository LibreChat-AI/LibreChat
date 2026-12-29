import mongoose from 'mongoose';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_RECEIPT_V2,
  AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_BATCH_V3,
  createMethods,
  createModels,
  getProtectedTelemetryScope,
  getTenantId,
  runAsSystem,
  tenantStorage,
} from '@librechat/data-schemas';
import type { AgentTriggerDeliveryPersistence, AgentTriggerService } from './service';
import type { PlaceFreedListener } from '~/middleware/concurrency';
import type { AgentTriggerFetch } from './host';
import { createBackgroundToolCompletionWakeupHandler } from '../backgroundCompletionWakeup';
import { __resetShutdownStateForTests } from '../../app/shutdown';
import { SUBSCRIPTION_SOURCE } from '../authority/context';
import { prepareAgentTriggerDelivery } from './delivery';
import { createAgentTriggerEnvelope } from './envelope';
import { createAgentTriggerService } from './service';
import { AgentTriggerQueueFullError } from './wait';

const DB_SETUP_TIMEOUT_MS = 60_000;
let mongoServer: MongoMemoryServer;
let service: AgentTriggerService | undefined;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri(), { autoIndex: false });
  createModels(mongoose);
}, DB_SETUP_TIMEOUT_MS);

afterEach(async () => {
  await service?.stop();
  service = undefined;
  __resetShutdownStateForTests();
  await mongoose.models.AgentTriggerDelivery.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
}, DB_SETUP_TIMEOUT_MS);

const envelope = () =>
  createAgentTriggerEnvelope({
    mode: 'fire',
    requestId: 'request-1',
    deliveryId: 'delivery-1',
    receivedAt: 20,
    principal: { id: new mongoose.Types.ObjectId().toString(), tenantId: 'tenant-1' },
    target: { agentId: 'agent-1' },
    event: {
      id: 'event-1',
      type: 'resource.ready',
      occurredAt: 10,
      source: { id: 'source-1', type: 'webhook' },
    },
    input: 'Handle the ready resource.',
  });

const boundEnvelope = (userId: string, index: number) =>
  createAgentTriggerEnvelope({
    mode: 'continue',
    requestId: `request-${index}`,
    deliveryId: `delivery-${index}`,
    receivedAt: Date.now(),
    principal: { id: userId, tenantId: 'tenant-1' },
    target: {
      agentId: 'commentator',
      conversationId: 'commentator-thread',
      parentMessageId: 'placeholder',
      bindingId: `evtbind_${'a'.repeat(48)}`,
      sourceKeyId: 'source-key',
    },
    event: {
      id: `game-${index}-started`,
      type: 'game.started',
      occurredAt: index,
      source: { id: 'source-key', type: 'remote_api_key' },
      payload: { gameId: `game-${index}` },
    },
    input: `Comment on game ${index}.`,
  });

async function eventuallySucceeded(deliveryKey: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const delivery = await service!.getDelivery(deliveryKey);
    if (delivery?.status === 'succeeded') {
      return delivery;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for the queued trigger to succeed');
}

describe('durable trigger delivery integration', () => {
  it('withholds telemetry when a fresh worker recovers a different process’s expired claim', async () => {
    const prepared = prepareAgentTriggerDelivery(envelope(), {
      orderingKey: 'expired-worker-claim',
      availableAt: new Date(Date.now() - 60_000),
    });
    const methods = createMethods(mongoose);
    await runAsSystem(() => methods.enqueueAgentTriggerDelivery(prepared));
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '-e',
        `const mongoose = require('mongoose');
       const { createMethods, createModels, runAsSystem } = require('@librechat/data-schemas');
       async function main() {
         await mongoose.connect(process.argv[1], { autoIndex: false });
         try {
           createModels(mongoose);
           const now = Date.now() - 30_000;
           const claim = await runAsSystem(() => createMethods(mongoose).claimNextAgentTriggerDelivery({
             workerId: 'exited-worker', claimToken: 'exited-claim',
             now: new Date(now), leaseUntil: new Date(now + 1_000),
           }));
           if (claim?.deliveryKey !== process.argv[2]) throw new Error('Fixture did not claim delivery');
           process.stdout.write(claim.claimToken);
         } finally {
           await mongoose.disconnect();
         }
       }
       main().catch(() => { process.exitCode = 1; });`,
        mongoServer.getUri(),
        prepared.deliveryKey,
      ],
      { timeout: 10_000 },
    );
    expect(stdout).toBe('exited-claim');

    const scopes: Array<{ protected: boolean; tenantId?: string }> = [];
    const fetcher: AgentTriggerFetch = async () => {
      scopes.push({ protected: getProtectedTelemetryScope() != null, tenantId: getTenantId() });
      return new Response(
        JSON.stringify({
          status: 'started',
          streamId: 'recovered',
          conversationId: 'recovered',
          generationCreatedAt: 25,
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    };
    const worker = createAgentTriggerService({
      methods: {
        ...methods,
        getAgentTriggerDeliveryBatch: ({ id, batchMemberIds }) =>
          methods.getAgentTriggerDeliveryBatch({
            id,
            batchMemberIds: batchMemberIds?.map((id) => new mongoose.Types.ObjectId(String(id))),
          }),
      },
      fetch: fetcher,
      mintToken: () => 'trigger-token',
      deliveryOptions: { concurrency: 1, tickMs: 5 },
    });
    service = worker;
    await tenantStorage.run({ tenantId: 'unrelated-waker' }, () =>
      worker.initialize({
        address: { address: '127.0.0.1', family: 'IPv4', port: 3080 },
      }),
    );
    const delivered = await eventuallySucceeded(prepared.deliveryKey);
    expect(delivered).toMatchObject({ tenantId: 'tenant-1', attempts: 1 });
    expect(scopes).toEqual([{ protected: true, tenantId: 'tenant-1' }]);
    expect(getProtectedTelemetryScope()).toBeUndefined();
  });

  it('turns an event away once as many runs wait as may, for its key and for its owner', async () => {
    const owner = new mongoose.Types.ObjectId().toString();
    const methods = createMethods(mongoose);
    service = createAgentTriggerService({
      methods: methods as typeof methods & AgentTriggerDeliveryPersistence,
      getEventRuns: async () => ({ maxWaiting: 2, maxWaitingPerUser: 3 }),
    });
    await service.initialize({ address: { address: '127.0.0.1', family: 'IPv4', port: 3080 } });
    const later = new Date(Date.now() + 600_000);
    const send = async (id: string, key: string, user = owner) => {
      const { event, target, input } = envelope();
      const queued = await service!.enqueue(
        createAgentTriggerEnvelope({
          mode: 'fire',
          requestId: id,
          deliveryId: id,
          receivedAt: 20,
          principal: { id: user, tenantId: 'tenant-1' },
          target: { agentId: target.agentId },
          event: { ...event, id, source: { id: key, type: 'remote_api_key' } },
          input,
        }),
        { availableAt: later },
      );
      return queued.replayed;
    };
    await send('one', 'key-1');
    await send('two', 'key-1');

    await expect(send('three', 'key-1')).rejects.toThrow(AgentTriggerQueueFullError);
    // A sender that repeats an event already queued is told so, not turned away.
    expect(await send('two', 'key-1')).toBe(true);
    expect(await send('three', 'key-2')).toBe(false);
    await expect(send('four', 'key-3')).rejects.toThrow(AgentTriggerQueueFullError);
    expect(await send('four', 'key-3', new mongoose.Types.ObjectId().toString())).toBe(false);
    expect(await mongoose.models.AgentTriggerDelivery.countDocuments({ user: owner })).toBe(3);
  });

  it('checks an event against its API key when its run starts', async () => {
    const methods = createMethods(mongoose);
    const sent: string[] = [];
    let refused: 'key' | 'access' | undefined;
    const asked: unknown[] = [];
    service = createAgentTriggerService({
      methods: methods as typeof methods & AgentTriggerDeliveryPersistence,
      authorizeKey: async (...args) => {
        asked.push(args);
        return refused ? { ok: false, reason: refused } : { ok: true, config: {} as never };
      },
      mintToken: () => 'trigger-token',
      fetch: async (_url, init) => {
        const { conversationId } = JSON.parse(String(init?.body)) as { conversationId?: string };
        sent.push('sent');
        return Response.json({
          status: 'started',
          streamId: 's',
          conversationId,
          generationCreatedAt: 25,
        });
      },
    });
    await service.initialize({ address: { address: '127.0.0.1', family: 'IPv4', port: 3080 } });
    const run = () => {
      const base = envelope();
      return service!.dispatch({
        ...base,
        event: { ...base.event, source: { id: 'key-1', type: 'remote_api_key' } },
      });
    };
    await run().catch(() => undefined);
    expect(sent).toHaveLength(1);
    refused = 'key';
    await expect(run()).rejects.toMatchObject({ code: 'API_KEY_GONE', retryable: false });
    refused = 'access';
    await expect(run()).rejects.toMatchObject({ code: 'API_KEY_NOT_ALLOWED', retryable: false });
    expect(sent).toHaveLength(1);
    expect(asked[0]).toEqual([
      { userId: expect.any(String), tenantId: 'tenant-1' },
      'agent-1',
      'key-1',
    ]);
  });

  it('holds up nothing behind an event that cannot be put on record, and ends it in time', async () => {
    const methods = createMethods(mongoose);
    const sent: string[] = [];
    service = createAgentTriggerService({
      methods: methods as typeof methods & AgentTriggerDeliveryPersistence,
      deliveryOptions: { concurrency: 1, tickMs: 5, maxIdleTickMs: 20 },
      settleGivenUp: async () => Promise.reject(new Error('The row could not be written')),
      mintToken: () => 'trigger-token',
      fetch: async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)).text);
        return Response.json({ code: 'REFUSED' }, { status: 403 });
      },
    });
    await service.initialize({ address: { address: '127.0.0.1', family: 'IPv4', port: 3080 } });
    const user = new mongoose.Types.ObjectId().toString();
    const enqueue = async (id: string) => {
      const base = envelope();
      const { deliveryKey } = await service!.enqueue(
        {
          ...base,
          deliveryId: id,
          principal: { userId: user },
          event: { ...base.event, id, source: { id: 'sub_1', type: SUBSCRIPTION_SOURCE } },
          input: id,
        },
        { orderingKey: 'one-conversation' },
      );
      return deliveryKey;
    };
    const until = async (met: () => Promise<boolean>) => {
      for (let i = 0; i < 300 && !(await met()); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    const first = await enqueue('first');
    await enqueue('second');
    await until(async () => (await service!.getDelivery(first))?.lastError != null);
    await until(async () => sent.length === 2);
    expect(sent).toEqual(['first', 'second']);
    expect(await service.getDelivery(first)).toMatchObject({ status: 'pending' });

    const now = new Date();
    const { AgentTriggerDelivery } = mongoose.models;
    await AgentTriggerDelivery.updateOne(
      { deliveryKey: first },
      { $set: { 'lastError.attemptedAt': new Date(now.getTime() - 16 * 60_000) } },
    );
    await until(async () => {
      await AgentTriggerDelivery.updateMany(
        { status: 'pending' },
        { $set: { availableAt: now, claimAvailableAt: now } },
      );
      return (await service!.getDelivery(first))?.status === 'dead';
    });
    expect(await service.getDelivery(first)).toMatchObject({
      status: 'dead',
      lastError: { code: 'REFUSED' },
    });
    expect(sent).toHaveLength(2);
  });

  it('wakes what waits for a place when one frees', async () => {
    const methods = createMethods(mongoose);
    let freed: PlaceFreedListener | undefined;
    const wake = jest.spyOn(methods, 'wakeParkedAgentTriggerDeliveries');
    const another = async () => false;
    service = createAgentTriggerService({
      methods: methods as typeof methods & AgentTriggerDeliveryPersistence,
      subscribePlaceFreed: (listener) => {
        freed = listener;
        return () => undefined;
      },
      mayStart: another,
    });
    await service.initialize({ address: { address: '127.0.0.1', family: 'IPv4', port: 3080 } });
    const owner = new mongoose.Types.ObjectId().toString();
    const mayStart = async () => true;
    freed?.(owner, mayStart);
    expect(wake).toHaveBeenLastCalledWith(expect.objectContaining({ user: owner, mayStart }));

    /** One that freed in another process, which can only say whether anyone may have it. */
    service.fillPlace({ placeOf: owner, open: true });
    expect(wake).toHaveBeenLastCalledWith(
      expect.objectContaining({ user: owner, mayStart: another }),
    );
    service.fillPlace({ placeOf: owner });
    expect(wake).toHaveBeenLastCalledWith(
      expect.objectContaining({ user: owner, mayStart: undefined }),
    );
  });

  describe('events that arrive as the line fills up', () => {
    const key = 'subscription-1';
    let owner: string;

    const send = (id: string, gather = false) => {
      const { event, target, input } = envelope();
      return service!.enqueue(
        createAgentTriggerEnvelope({
          mode: 'fire',
          requestId: id,
          deliveryId: id,
          receivedAt: 20,
          principal: { id: owner, tenantId: 'tenant-1' },
          target: { agentId: target.agentId },
          event: { ...event, id, source: { id: key, type: SUBSCRIPTION_SOURCE } },
          input,
        }),
        gather
          ? { orderingKey: 'item', window: { key: 'item', ms: 600_000 } }
          : { availableAt: new Date(Date.now() + 600_000) },
      );
    };

    let settings: { maxWaiting: number; startWithinMinutes?: number };
    const start = async (maxWaiting: number, limits = {}) => {
      settings = { maxWaiting, ...limits };
      owner = new mongoose.Types.ObjectId().toString();
      const methods = createMethods(mongoose);
      service = createAgentTriggerService({
        methods: methods as typeof methods & AgentTriggerDeliveryPersistence,
        getEventRuns: async () => settings,
      });
      await service.initialize({ address: { address: '127.0.0.1', family: 'IPv4', port: 3080 } });
    };

    it('goes by the limits as they are now, not as they were at the start', async () => {
      await start(1);
      await send('one');
      await expect(send('two')).rejects.toThrow(AgentTriggerQueueFullError);
      settings = { maxWaiting: 2, startWithinMinutes: 5 };
      await send('two');

      const [one, two] = await mongoose.models.AgentTriggerDelivery.find({ user: owner })
        .sort({ _id: 1 })
        .lean<Array<{ availableAt: Date; wait: { by: Date } }>>();
      expect(one.wait.by.getTime() - one.availableAt.getTime()).toBe(60 * 60_000);
      expect(two.wait.by.getTime() - two.availableAt.getTime()).toBe(5 * 60_000);
    });

    it('holds the limit for events that arrive at once', async () => {
      await start(3);
      const sent = await Promise.allSettled(Array.from({ length: 12 }, (_, n) => send(`at-${n}`)));

      expect(sent.filter(({ status }) => status === 'fulfilled')).toHaveLength(3);
      expect(await mongoose.models.AgentTriggerDelivery.countDocuments({ user: owner })).toBe(3);
    });

    it('turns none away where runs need no place', async () => {
      await start(1, { concurrentPerUser: 0, concurrent: 0 });

      await expect(Promise.all([send('one'), send('two')])).resolves.toHaveLength(2);
    });

    it('still gathers events into a run that already waits', async () => {
      await start(1);
      const first = await send('first', true);

      expect(await send('second', true)).toMatchObject({ replayed: false });
      expect(await send('second', true)).toMatchObject({ replayed: true });
      await expect(send('apart')).rejects.toThrow(AgentTriggerQueueFullError);
      const root = await mongoose.models.AgentTriggerDelivery.findById(first.id).lean<{
        batchMemberIds: unknown[];
      }>();
      expect(root?.batchMemberIds).toHaveLength(1);
      expect(await mongoose.models.AgentTriggerDelivery.countDocuments({ user: owner })).toBe(2);
    });
  });

  it('recovers an abandoned publication across two idle workers without a producer wake', async () => {
    const fetcher = jest.fn<ReturnType<AgentTriggerFetch>, Parameters<AgentTriggerFetch>>(
      async () =>
        new Response(
          JSON.stringify({
            status: 'started',
            streamId: 'cross-replica',
            conversationId: 'cross-replica',
            generationCreatedAt: 25,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const bundles = [createMethods(mongoose), createMethods(mongoose)];
    const scans = bundles.map((methods) =>
      jest.spyOn(methods, 'recoverAgentTriggerLanePublications'),
    );
    const workers = bundles.map((methods) =>
      createAgentTriggerService({
        methods: methods as typeof methods & AgentTriggerDeliveryPersistence,
        fetch: fetcher,
        mintToken: () => 'trigger-token',
        purgeRecoveryIntervalMs: 20,
        deliveryOptions: {
          concurrency: 1,
          tickMs: 5,
          maxIdleTickMs: 40,
        },
      }),
    );
    const until = async (condition: () => boolean | Promise<boolean>) => {
      const deadline = Date.now() + 5_000;
      while (!(await condition())) {
        if (Date.now() >= deadline) throw new Error('Timed out waiting for cross-replica recovery');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    try {
      for (const worker of workers)
        await worker.initialize({
          address: { address: '127.0.0.1', family: 'IPv4', port: 3080 },
          idlePolling: { maintenanceMaxIntervalMs: 80 },
        });
      await until(() => scans.every((scan) => scan.mock.calls.length >= 3));
      const prepared = prepareAgentTriggerDelivery(envelope(), { orderingKey: 'crashed-producer' });
      // A producer died after its staging write. Neither worker receives enqueue()
      // or wake(); both must discover and fence publication via their Mongo fallback.
      await mongoose.models.AgentTriggerDelivery.create({
        ...prepared,
        laneSequence: 0,
        status: 'staging',
        attempts: 0,
        requeueCount: 0,
        claimAvailableAt: prepared.availableAt,
        stagingRecoveryAt: new Date(),
      });
      await until(
        async () =>
          (await bundles[0].getAgentTriggerDelivery(prepared.deliveryKey))?.status === 'succeeded',
      );
      expect(fetcher).toHaveBeenCalledTimes(1);
      const delivered = await bundles[1].getAgentTriggerDelivery(prepared.deliveryKey);
      expect(delivered).toMatchObject({
        status: 'succeeded',
        attempts: 1,
        history: [{ outcome: 'succeeded' }],
      });
    } finally {
      await Promise.all(workers.map((worker) => worker.stop()));
      scans.forEach((scan) => scan.mockRestore());
    }
  });

  it.each([
    { maintenanceMaxIntervalMs: 640, idleCeilingMs: undefined },
    { maintenanceMaxIntervalMs: 80, idleCeilingMs: 640 },
  ])(
    'backs off across full empty conversation pages with maintenance cap $maintenanceMaxIntervalMs and deployment ceiling $idleCeilingMs',
    async ({ maintenanceMaxIntervalMs, idleCeilingMs }) => {
      const Conversation = mongoose.models.Conversation;
      const rows = await Conversation.insertMany(
        Array.from({ length: 20 }, () => ({
          conversationId: new mongoose.Types.ObjectId().toString(),
          user: 'sweep-user',
          endpoint: 'agents',
        })),
      );
      const methods = createMethods(mongoose);
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
      const timers = jest.spyOn(globalThis, 'setTimeout');
      const scan = methods.expireLegacyAgentEventActorReceipts;
      let passes = 0;
      let fifth!: () => void;
      const started = new Promise<void>((resolve) => {
        fifth = resolve;
      });
      jest.spyOn(methods, 'expireLegacyAgentEventActorReceipts').mockImplementation((...args) => {
        if (++passes === 5) fifth();
        return scan(...args);
      });
      service = createAgentTriggerService({
        methods: methods as typeof methods & AgentTriggerDeliveryPersistence,
        purgeRecoveryIntervalMs: 40,
        purgeRecoveryLimit: 2,
        deliveryOptions: { concurrency: 1, tickMs: 60_000 },
      });
      try {
        await service.initialize({
          address: { address: '127.0.0.1', family: 'IPv4', port: 3080 },
          idlePolling: { maintenanceMaxIntervalMs },
          idleCeilingMs,
        });
        await started;
        // Check requested delays, not the elapsed time between Mongo scans.
        const waits = [40, 80, 160, 320, 640];
        expect(
          timers.mock.calls
            .map(([, delay]) => delay)
            .filter((delay) => delay != null && waits.includes(delay)),
        ).toEqual([80, 160, 320, 640]);
      } finally {
        await service.stop();
        timers.mockRestore();
        clock.mockRestore();
        await Conversation.deleteMany({ _id: { $in: rows.map((row) => row._id) } });
      }
    },
  );

  it('lets the deployment-wide ceiling replace the delivery claim cap', async () => {
    const methods = createMethods(mongoose);
    const claim = methods.claimNextAgentTriggerDelivery.bind(methods);
    const polls: number[] = [];
    jest.spyOn(methods, 'claimNextAgentTriggerDelivery').mockImplementation((...args) => {
      polls.push(Date.now());
      return claim(...args);
    });
    service = createAgentTriggerService({
      methods: methods as typeof methods & AgentTriggerDeliveryPersistence,
      purgeRecoveryIntervalMs: 60_000,
      deliveryOptions: { concurrency: 1, tickMs: 20 },
    });
    await service.initialize({
      address: { address: '127.0.0.1', family: 'IPv4', port: 3080 },
      idlePolling: { deliveryMaxIntervalMs: 40 },
      idleCeilingMs: 320,
    });
    const deadline = Date.now() + 8_000;
    while (polls.length < 6) {
      if (Date.now() >= deadline) throw new Error('Timed out waiting for six claim passes');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const gaps = polls.slice(1, 6).map((at, index) => at - polls[index]);
    /** The 40 ms cap would hold every gap near 40 ms; the ceiling lets the claim polls double to 320 ms. */
    expect(gaps[4]).toBeGreaterThan(gaps[0] * 4);
  });

  it('moves a trusted envelope through Mongo, the lease worker, and host admission', async () => {
    const fetcher = jest.fn<ReturnType<AgentTriggerFetch>, Parameters<AgentTriggerFetch>>(
      async () =>
        new Response(
          JSON.stringify({
            status: 'started',
            streamId: 'conversation-1',
            conversationId: 'conversation-1',
            generationCreatedAt: 25,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    service = createAgentTriggerService({
      methods: createMethods(mongoose) as ReturnType<typeof createMethods> &
        AgentTriggerDeliveryPersistence,
      fetch: fetcher,
      mintToken: () => 'trigger-token',
      deliveryOptions: { concurrency: 2, tickMs: 5, retryBaseMs: 5 },
    });
    await service.initialize({
      address: { address: '127.0.0.1', family: 'IPv4', port: 3080 },
    });

    const receipt = await service.enqueue(envelope(), { orderingKey: 'resource-1' });
    const delivered = await eventuallySucceeded(receipt.deliveryKey);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(delivered).toMatchObject({
      id: receipt.id,
      status: 'succeeded',
      attempts: 1,
      result: {
        mode: 'fire',
        status: 'started',
        conversationId: 'conversation-1',
      },
      history: [{ attempt: 1, outcome: 'succeeded' }],
    });
  });

  it('delivers one structured child turn while preserving every burst receipt', async () => {
    const fetcher = jest.fn<ReturnType<AgentTriggerFetch>, Parameters<AgentTriggerFetch>>(
      async () =>
        new Response(
          JSON.stringify({
            status: 'started',
            streamId: 'stream-1',
            conversationId: 'commentator-thread',
            generationCreatedAt: 25,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    service = createAgentTriggerService({
      methods: createMethods(mongoose) as ReturnType<typeof createMethods> &
        AgentTriggerDeliveryPersistence,
      fetch: fetcher,
      mintToken: () => 'trigger-token',
      deliveryOptions: { concurrency: 4, tickMs: 5, retryBaseMs: 5 },
    });
    await service.initialize({
      address: { address: '127.0.0.1', family: 'IPv4', port: 3080 },
    });
    const userId = new mongoose.Types.ObjectId().toString();
    const receipts = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        service!.enqueue(boundEnvelope(userId, index + 1), {
          coalesce: { key: 'championship-commentary' },
        }),
      ),
    );

    const settled = await Promise.all(
      receipts.map(({ deliveryKey }) => eventuallySucceeded(deliveryKey)),
    );

    expect(fetcher).toHaveBeenCalledTimes(1);
    const request = fetcher.mock.calls[0][1];
    const body = JSON.parse(String(request?.body)) as { text: string };
    expect(JSON.parse(body.text)).toMatchObject({
      kind: 'librechat.agent_event_batch',
      count: 4,
      summary: { eventTypes: [{ type: 'game.started', count: 4 }] },
    });
    expect(settled.every((delivery) => delivery.status === 'succeeded')).toBe(true);
    expect(new Set(receipts.map(({ deliveryKey }) => deliveryKey)).size).toBe(4);
  });

  it.each([
    ['unset', undefined, AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_BATCH_V3],
    ['true', true, AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_BATCH_V3],
    ['false', false, AGENT_TRIGGER_WORKER_CAPABILITY_BACKGROUND_COMPLETION_RECEIPT_V2],
  ])(
    'admits background completions for receipt batching %s with the matching capability',
    async (_label, completionReceiptBatching, requiredWorkerCapability) => {
      const fetcher = jest.fn<ReturnType<AgentTriggerFetch>, Parameters<AgentTriggerFetch>>(
        async () => new Response('{}', { status: 503 }),
      );
      const active = createAgentTriggerService({
        methods: createMethods(mongoose) as ReturnType<typeof createMethods> &
          AgentTriggerDeliveryPersistence,
        fetch: fetcher,
        mintToken: () => 'trigger-token',
        deliveryOptions: { concurrency: 1, tickMs: 60_000 },
      });
      service = active;
      await active.initialize({
        address: { address: '127.0.0.1', family: 'IPv4', port: 3080 },
        ...(completionReceiptBatching != null && { completionReceiptBatching }),
      });
      const preregister = createBackgroundToolCompletionWakeupHandler(
        active.enqueue,
        active.retire,
        active.renewProducerLease,
        undefined,
        undefined,
        active.getBackgroundCompletionReceiptBatching,
      );

      const admission = await preregister({
        taskId: 'task-1',
        toolCallId: 'call-1',
        toolName: 'slow_tool',
        userId: new mongoose.Types.ObjectId().toString(),
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        parentMessageId: 'response-1',
        parentAgentId: 'agent_parent_1',
        createdAt: Date.now(),
      });

      expect(admission).not.toBe(false);
      const rows = await mongoose.models.AgentTriggerDelivery.find({
        'envelope.event.payload.taskId': 'task-1',
      })
        .select('requiredWorkerCapability')
        .lean<{ requiredWorkerCapability?: string }[]>();
      expect(rows).toEqual([expect.objectContaining({ requiredWorkerCapability })]);
    },
  );
});
