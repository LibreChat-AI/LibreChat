import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Model } from 'mongoose';
import type { AgentTriggerRunState, IAgentTriggerDeliveryDocument } from '~/types/triggerDelivery';
import {
  createAgentTriggerDeliveryMethods,
  type AgentTriggerDeliveryMethods,
} from './triggerDelivery';
import { createAgentTriggerLaneSequenceModel } from '../models/triggerLaneSequence';
import { createAgentTriggerUserPurgeModel } from '../models/triggerUserPurge';
import { createAgentTriggerDeliveryModel } from '../models/triggerDelivery';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const DB_SETUP_TIMEOUT_MS = 60_000;
const START = new Date('2026-08-17T12:00:00.000Z');
const SOURCE = { id: 'source-key-1', type: 'remote_api_key' };
let mongoServer: MongoMemoryServer;
let Delivery: Model<IAgentTriggerDeliveryDocument>;
let methods: AgentTriggerDeliveryMethods;
let counter = 0;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  Delivery = createAgentTriggerDeliveryModel(mongoose);
  createAgentTriggerLaneSequenceModel(mongoose);
  createAgentTriggerUserPurgeModel(mongoose);
  await Delivery.createIndexes();
  methods = createAgentTriggerDeliveryMethods(mongoose);
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  await Delivery.deleteMany({});
});

const user = new mongoose.Types.ObjectId();

/** Enqueues a key's delivery, claims it and completes it, with the run its admission reports. */
async function admitted(
  run?: AgentTriggerRunState,
  /** What happens between dispatch and the worker recording the admission. */
  between?: (deliveryKey: string) => Promise<void>,
): Promise<string> {
  counter += 1;
  const deliveryKey = `run_delivery_${counter}`;
  const queued = await methods.enqueueAgentTriggerDelivery({
    deliveryKey,
    fingerprint: `fingerprint_${counter}`,
    orderingKey: `ordering-${counter}`,
    envelope: { event: { source: SOURCE } },
    user,
    tenantId: 'tenant-1',
    availableAt: START,
  });
  const claimToken = `claim-${counter}`;
  const claim = await methods.claimNextAgentTriggerDelivery({
    workerId: 'worker-1',
    claimToken,
    now: START,
    leaseUntil: new Date(START.getTime() + 60_000),
  });
  expect(claim?.id).toBe(queued.delivery.id);
  const attempt = await methods.beginAgentTriggerDeliveryAttempt({
    id: queued.delivery.id,
    workerId: 'worker-1',
    claimToken,
    now: START,
  });
  await between?.(deliveryKey);
  await expect(
    methods.completeAgentTriggerDelivery({
      id: queued.delivery.id,
      workerId: 'worker-1',
      claimToken,
      attempt: attempt!,
      result: { mode: 'fire', status: 'started', conversationId: 'convo-1' },
      settledAt: START,
      ...(run != null && { run }),
    }),
  ).resolves.toBe(true);
  return deliveryKey;
}

const started: AgentTriggerRunState = {
  status: 'running',
  conversationId: 'convo-1',
  generationCreatedAt: START.getTime(),
  startedAt: START,
};

const read = (deliveryKey: string) =>
  methods.getAgentTriggerDeliveryStatus(deliveryKey, user, SOURCE.id, 'tenant-1');

const at = (minutes: number) => new Date(START.getTime() + minutes * 60_000);

describe('the run a delivery started', () => {
  it('is reported from admission through a pause and a resume to how it ended', async () => {
    const key = await admitted(started);
    await expect(read(key)).resolves.toMatchObject({ status: 'succeeded', run: started });

    await expect(
      methods.recordAgentTriggerRun({ deliveryKey: key, status: 'paused', at: at(1) }),
    ).resolves.toBe(true);
    expect((await read(key))?.run?.status).toBe('paused');
    await expect(
      methods.recordAgentTriggerRun({ deliveryKey: key, status: 'running', at: at(2) }),
    ).resolves.toBe(true);
    await expect(
      methods.recordAgentTriggerRun({ deliveryKey: key, status: 'succeeded', at: at(3) }),
    ).resolves.toBe(true);

    const run = (await read(key))?.run;
    expect(run).toEqual({ ...started, status: 'succeeded', endedAt: at(3) });
    expect(run).not.toHaveProperty('reason');
  });

  it('keeps a failure reason and drops it when the run is not failed', async () => {
    const key = await admitted(started);
    await methods.recordAgentTriggerRun({
      deliveryKey: key,
      status: 'failed',
      reason: 'insufficient_quota',
      at: at(1),
    });
    expect((await read(key))?.run).toMatchObject({
      status: 'failed',
      reason: 'insufficient_quota',
    });

    const paused = await admitted(started);
    await methods.recordAgentTriggerRun({
      deliveryKey: paused,
      status: 'paused',
      reason: 'ignored_while_open',
      at: at(1),
    });
    expect((await read(paused))?.run).not.toHaveProperty('reason');
  });

  it('keeps the MCP servers its last reporting turn went without, in the one write', async () => {
    const skipped = [
      {
        server: 'warehouse',
        agentId: 'agent_a',
        status: 'mcp_unavailable' as const,
        skipped: true as const,
      },
    ];
    const key = await admitted(started);
    const writes = jest.spyOn(Delivery, 'updateOne');
    await methods.recordAgentTriggerRun({
      deliveryKey: key,
      status: 'paused',
      at: at(1),
      mcp: skipped,
    });
    // One conditional update records the status and the servers together.
    expect(writes).toHaveBeenCalledTimes(1);
    writes.mockRestore();
    expect((await read(key))?.run?.mcp).toEqual(skipped);

    // The sweep does not know a turn's servers, so it leaves them.
    await methods.recordAgentTriggerRun({ deliveryKey: key, status: 'running', at: at(2) });
    expect((await read(key))?.run?.mcp).toEqual(skipped);

    // A later turn that loaded every server clears the list: absent, never empty.
    await methods.recordAgentTriggerRun({
      deliveryKey: key,
      status: 'succeeded',
      at: at(3),
      mcp: [],
    });
    const run = (await read(key))?.run;
    expect(run?.status).toBe('succeeded');
    expect(run).not.toHaveProperty('mcp');

    // A run whose report starts its record keeps the servers it was refused for.
    const refused = [
      { server: 'warehouse', agentId: 'agent_a', status: 'mcp_reauth_required' as const },
    ];
    const early = await admitted(started, async (deliveryKey) => {
      await methods.recordAgentTriggerRun({
        deliveryKey,
        status: 'failed',
        reason: 'mcp_reauth_required',
        conversationId: 'convo-1',
        at: at(1),
        mcp: refused,
      });
    });
    expect((await read(early))?.run).toMatchObject({ reason: 'mcp_reauth_required', mcp: refused });
  });

  it('never changes a run that ended, and answers a replay of its end as written', async () => {
    const key = await admitted(started);
    await methods.recordAgentTriggerRun({ deliveryKey: key, status: 'cancelled', at: at(1) });

    await expect(
      methods.recordAgentTriggerRun({ deliveryKey: key, status: 'cancelled', at: at(2) }),
    ).resolves.toBe(true);
    await expect(
      methods.recordAgentTriggerRun({ deliveryKey: key, status: 'succeeded', at: at(2) }),
    ).resolves.toBe(false);
    await expect(
      methods.recordAgentTriggerRun({ deliveryKey: key, status: 'running', at: at(2) }),
    ).resolves.toBe(false);
    expect((await read(key))?.run).toMatchObject({ status: 'cancelled', endedAt: at(1) });
  });

  it('keeps the end a run reported before the queue recorded its admission', async () => {
    const key = await admitted(started, async (deliveryKey) => {
      await expect(
        methods.recordAgentTriggerRun({
          deliveryKey,
          status: 'failed',
          reason: 'initialization_failed',
          conversationId: 'convo-1',
          generationCreatedAt: START.getTime(),
          at: at(1),
        }),
      ).resolves.toBe(true);
    });

    expect((await read(key))?.run).toEqual({
      status: 'failed',
      reason: 'initialization_failed',
      conversationId: 'convo-1',
      generationCreatedAt: START.getTime(),
      startedAt: at(1),
      endedAt: at(1),
    });
  });

  it('keeps the end a run reported while the queue recorded its admission', async () => {
    const key = await admitted(started, async (deliveryKey) => {
      // The admission lands after the report found no run to advance, before it starts one.
      const updateOne = Delivery.updateOne.bind(Delivery);
      const spy = jest.spyOn(Delivery, 'updateOne');
      let calls = 0;
      spy.mockImplementation(((...args: Parameters<typeof Delivery.updateOne>) => {
        calls += 1;
        if (calls === 2) {
          spy.mockRestore();
          return Delivery.updateOne({ deliveryKey }, { $set: { run: started } }).then(() =>
            updateOne(...args),
          );
        }
        return updateOne(...args);
      }) as typeof Delivery.updateOne);
      try {
        await expect(
          methods.recordAgentTriggerRun({
            deliveryKey,
            status: 'succeeded',
            conversationId: 'convo-1',
            at: at(1),
          }),
        ).resolves.toBe(true);
      } finally {
        spy.mockRestore();
      }
    });

    expect((await read(key))?.run).toEqual({ ...started, status: 'succeeded', endedAt: at(1) });
  });

  it('writes a pause only on the turn that paused', async () => {
    const key = await admitted(started);
    await methods.recordAgentTriggerRun({ deliveryKey: key, status: 'paused', turn: 0, at: at(1) });
    await expect(methods.resumeAgentTriggerRun(key)).resolves.toBe(1);
    await expect(read(key)).resolves.toMatchObject({ run: { status: 'running', turn: 1 } });

    // The first turn's pause, reported late, does not move the resumed run back.
    await expect(
      methods.recordAgentTriggerRun({ deliveryKey: key, status: 'paused', turn: 0, at: at(2) }),
    ).resolves.toBe(false);
    await expect(read(key)).resolves.toMatchObject({ run: { status: 'running' } });

    await methods.recordAgentTriggerRun({ deliveryKey: key, status: 'paused', turn: 1, at: at(3) });
    await expect(read(key)).resolves.toMatchObject({ run: { status: 'paused' } });
    await methods.recordAgentTriggerRun({ deliveryKey: key, status: 'succeeded', at: at(4) });
    await expect(methods.resumeAgentTriggerRun(key)).resolves.toBeUndefined();
  });

  it('fences onlyStarted terminal reports by turn as well as generationCreatedAt', async () => {
    const key = await admitted(started);
    await methods.recordAgentTriggerRun({ deliveryKey: key, status: 'paused', turn: 0, at: at(1) });
    await expect(methods.resumeAgentTriggerRun(key)).resolves.toBe(1);
    await expect(read(key)).resolves.toMatchObject({ run: { status: 'running', turn: 1 } });

    // A stale lost-job report from turn 0 must not cancel the newer resumed turn 1 on the same generation.
    await expect(
      methods.recordAgentTriggerRun({
        deliveryKey: key,
        status: 'cancelled',
        generationCreatedAt: started.generationCreatedAt,
        turn: 0,
        onlyStarted: true,
        at: at(2),
      }),
    ).resolves.toBe(false);
    await expect(read(key)).resolves.toMatchObject({ run: { status: 'running', turn: 1 } });

    // A lost-job report for the current turn 1 settles the running row.
    await expect(
      methods.recordAgentTriggerRun({
        deliveryKey: key,
        status: 'cancelled',
        generationCreatedAt: started.generationCreatedAt,
        turn: 1,
        onlyStarted: true,
        at: at(3),
      }),
    ).resolves.toBe(true);
    await expect(read(key)).resolves.toMatchObject({ run: { status: 'cancelled', turn: 1 } });
  });

  it('starts no record from a report on a delivery no key posted', async () => {
    const key = await admitted();
    await Delivery.updateOne(
      { deliveryKey: key },
      { $set: { 'envelope.event.source.type': 'schedule' } },
    );
    await expect(
      methods.recordAgentTriggerRun({
        deliveryKey: key,
        status: 'succeeded',
        conversationId: 'convo-1',
        at: at(1),
      }),
    ).resolves.toBe(false);
    expect((await Delivery.findOne({ deliveryKey: key }).lean())?.run).toBeUndefined();
  });

  it('reports the run of its batch on an event folded into it, after the batch settled', async () => {
    const key = await admitted(started);
    const root = await Delivery.findOne({ deliveryKey: key }).lean();
    const member = await Delivery.create({
      deliveryKey: 'run_delivery_member',
      fingerprint: 'fingerprint_member',
      orderingKey: root!.orderingKey,
      laneSequence: root!.laneSequence + 1,
      envelope: { event: { source: SOURCE } },
      user,
      tenantId: 'tenant-1',
      status: 'succeeded',
      availableAt: START,
      settledAt: START,
      batchRootId: root!._id,
    });
    await expect(read(member.deliveryKey)).resolves.toMatchObject({
      status: 'succeeded',
      run: started,
    });

    await methods.recordAgentTriggerRun({
      deliveryKey: key,
      status: 'failed',
      reason: 'run_failed',
      at: at(1),
    });
    await expect(read(member.deliveryKey)).resolves.toMatchObject({
      status: 'succeeded',
      run: { status: 'failed', reason: 'run_failed', endedAt: at(1) },
    });
    expect(await read(member.deliveryKey)).not.toHaveProperty('batchRootId');
  });

  it('records nothing on a delivery that started no run', async () => {
    const key = await admitted();
    await expect(
      methods.recordAgentTriggerRun({ deliveryKey: key, status: 'succeeded', at: at(1) }),
    ).resolves.toBe(false);
    await expect(read(key)).resolves.not.toHaveProperty('run');
  });

  it('lists open runs least recently looked at first, and a look moves one behind', async () => {
    const first = await admitted(started);
    const second = await admitted(started);
    const ended = await admitted(started);
    await methods.recordAgentTriggerRun({ deliveryKey: ended, status: 'succeeded', at: at(1) });
    await methods.recordAgentTriggerRun({ deliveryKey: second, status: 'paused', at: at(1) });
    const future = new Date(Date.now() + 60_000);

    const open = await methods.listOpenAgentTriggerRuns(future, 10);
    expect(open.map((item) => item.deliveryKey)).toEqual([first, second]);
    expect(open[1].run.status).toBe('paused');

    await methods.touchAgentTriggerRun(first, at(2));
    const after = await methods.listOpenAgentTriggerRuns(future, 10);
    expect(after.map((item) => item.deliveryKey)).toEqual([second, first]);
    await expect(methods.listOpenAgentTriggerRuns(future, 1)).resolves.toHaveLength(1);
    await expect(methods.listOpenAgentTriggerRuns(at(-1), 10)).resolves.toEqual([]);
  });
});
