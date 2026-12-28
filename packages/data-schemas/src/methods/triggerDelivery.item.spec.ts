import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Model } from 'mongoose';
import type { IAgentTriggerDeliveryDocument } from '~/types/triggerDelivery';
import type { AgentTriggerDeliveryMethods } from './triggerDelivery';
import type { IScheduleRunDocument } from '~/types/schedule';
import type { TriggerRuns } from './triggerRun';
import { createAgentTriggerDeliveryMethods } from './triggerDelivery';
import { createTriggerRuns } from './triggerRun';
import { createEventStops } from './eventStop';
import { createModels } from '../models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('~/models/plugins/mongoMeili', () => jest.fn());

const ITEM = 'linear:session:8c2f7d7e-1a4b-4d6f-9c33-5e1b0a7f4d90';
const STOP = 1_700_000_000_000;
const scope = { item: ITEM, cutoff: STOP, tenantId: 'tenant-1', subjects: ['sub_1'] };

let server: MongoMemoryServer;
let Delivery: Model<IAgentTriggerDeliveryDocument>;
let ScheduleRun: Model<IScheduleRunDocument>;
let deliveries: AgentTriggerDeliveryMethods;
let runs: TriggerRuns;
let counter = 0;

beforeAll(async () => {
  server = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  Delivery = mongoose.models.AgentTriggerDelivery as Model<IAgentTriggerDeliveryDocument>;
  ScheduleRun = mongoose.models.ScheduleRun as Model<IScheduleRunDocument>;
  await Promise.all([Delivery.createIndexes(), ScheduleRun.createIndexes()]);
  await ScheduleRun.collection.dropIndex('scheduleId_1').catch(() => undefined);
  await ScheduleRun.collection.dropIndex('scheduleId_1_scheduledFor_1').catch(() => undefined);
  deliveries = createAgentTriggerDeliveryMethods(mongoose);
  runs = createTriggerRuns(mongoose);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

afterEach(async () => {
  await Promise.all([Delivery.deleteMany({}), ScheduleRun.deleteMany({})]);
});

const owner = new mongoose.Types.ObjectId();

/** A subscription's delivery about an item, queued on its own lane. */
function queued(item: string, occurredAt: number, until?: Date) {
  counter += 1;
  return {
    deliveryKey: `delivery_${counter}`,
    fingerprint: `fingerprint_${counter}`,
    orderingKey: until != null ? 'start-lane' : `lane_${counter}`,
    envelope: {
      event: {
        id: `event_${counter}`,
        occurredAt,
        source: { type: 'subscription', id: 'sub_1' },
        payload: { item: { key: item } },
      },
      run: { metadata: { revision: 3 } },
    },
    user: owner,
    tenantId: 'tenant-1',
    envelopeBytes: 64,
    availableAt: until ?? new Date(),
    ...(until != null && {
      coalesceKey: 'burst',
      coalesceFrom: new Date(until.getTime() - 4_000),
      coalesceUntil: until,
    }),
  };
}

describe("an item's deliveries that have not begun a run", () => {
  it('lists those from before the stop, and none gathered into a turn, begun or about another item', async () => {
    const until = new Date(Date.now() + 60_000);
    const start = await deliveries.enqueueAgentTriggerDelivery(queued(ITEM, STOP - 3, until));
    // Gathered into the start's turn: it rides in that run and is stopped with it.
    await deliveries.joinAgentTriggerBatch(queued(ITEM, STOP - 2, until));
    const claimed = await deliveries.enqueueAgentTriggerDelivery(queued(ITEM, STOP - 1));
    await Delivery.updateOne({ _id: claimed.delivery.id }, { $set: { status: 'leased' } });
    const ran = await deliveries.enqueueAgentTriggerDelivery(queued(ITEM, STOP - 1));
    await Delivery.updateOne({ _id: ran.delivery.id }, { $set: { status: 'succeeded' } });
    await deliveries.enqueueAgentTriggerDelivery(queued(ITEM, STOP + 1));
    await deliveries.enqueueAgentTriggerDelivery(queued('linear:session:other', STOP - 1));

    await deliveries.enqueueAgentTriggerDelivery({
      ...queued(ITEM, STOP - 2),
      tenantId: 'tenant-2',
    });
    const foreign = queued(ITEM, STOP - 2);
    foreign.envelope.event.source.id = 'sub_2';
    await deliveries.enqueueAgentTriggerDelivery(foreign);

    const listed = await deliveries.listAgentEventItemDeliveries(scope);

    expect(listed).toEqual([
      {
        deliveryKey: start.delivery.deliveryKey,
        subscription: 'sub_1',
        occurredAt: STOP - 3,
        user: String(owner),
        tenantId: 'tenant-1',
        revision: 3,
      },
      expect.objectContaining({ deliveryKey: claimed.delivery.deliveryKey }),
    ]);
  });

  it('keeps a delivery whose row is written stopped from ever starting its run', async () => {
    const created = await deliveries.enqueueAgentTriggerDelivery(queued(ITEM, STOP - 1));
    const [delivery] = await deliveries.listAgentEventItemDeliveries(scope);
    const ref = {
      subject: { kind: 'subscription' as const, id: delivery.subscription },
      delivery: { key: delivery.deliveryKey, event: { occurredAt: delivery.occurredAt } },
    };
    expect(delivery.deliveryKey).toBe(created.delivery.deliveryKey);

    const written = await runs.skip(ref, {
      user: owner,
      tenantId: 'tenant-1',
      configRevision: 3,
      status: 'refused',
      error: 'stopped',
    });
    expect(written).toMatchObject({ revision: 3 });

    // The worker that comes to begin it finds the run already on record.
    expect(await runs.reserve(ref, { user: owner, firedAt: new Date() })).toMatchObject({
      conflict: 'duplicate',
      existingStatus: 'refused',
    });
  });
});

describe('durable event Stop', () => {
  it('retains the first cutoff across concurrent retries and store recreation', async () => {
    const store = createEventStops(mongoose);
    const connection = { id: 'conn_1' };
    const expiresAt = new Date(Date.now() + 60_000);
    await expect(store.record(connection, 'stop-1', ITEM, STOP, expiresAt)).resolves.toEqual({
      cutoff: STOP,
      applied: false,
    });
    const retry = createEventStops(mongoose);
    const attempts = await Promise.all([
      retry.record(connection, 'stop-1', ITEM, STOP + 100, expiresAt),
      store.record(connection, 'stop-1', ITEM, STOP + 200, expiresAt),
    ]);
    expect(attempts).toEqual(Array(2).fill({ cutoff: STOP, applied: false }));
    await expect(retry.covers(connection, ITEM, STOP)).resolves.toBe(true);
    await expect(retry.covers(connection, ITEM, STOP + 1)).resolves.toBe(false);
    await expect(retry.covers({ id: 'conn_2' }, ITEM, STOP)).resolves.toBe(false);
    await expect(retry.covers({ ...connection, tenantId: 'other' }, ITEM, STOP)).resolves.toBe(
      false,
    );
    await expect(retry.covers(connection, 'linear:session:other', STOP)).resolves.toBe(false);
    await store.applied(connection, 'stop-1');
    await expect(retry.record(connection, 'stop-1', ITEM, STOP + 500, expiresAt)).resolves.toEqual({
      cutoff: STOP,
      applied: true,
    });
    await expect(retry.covers(connection, ITEM, STOP)).resolves.toBe(true);
    await expect(retry.applied({ ...connection, tenantId: 'other' }, 'stop-1')).rejects.toThrow();
  });

  it('matches only the receipt tenant and ignores expired receipts before TTL cleanup', async () => {
    const store = createEventStops(mongoose);
    const connection = { id: 'conn_expiry', tenantId: 'tenant-1' };
    const expired = new Date(Date.now() - 1);
    await store.record(connection, 'expired', ITEM, STOP + 10, expired);
    await store.record(connection, 'live', ITEM, STOP, new Date(Date.now() + 10_000));
    await expect(store.covers(connection, ITEM, STOP)).resolves.toBe(true);
    await expect(store.cutoff(connection, ITEM, STOP)).resolves.toBe(STOP);
    await expect(store.cutoff({ id: connection.id }, ITEM, STOP)).resolves.toBeUndefined();
    await expect(store.covers(connection, ITEM, STOP + 1)).resolves.toBe(false);
    await expect(store.covers({ id: connection.id }, ITEM, STOP)).resolves.toBe(false);
  });

  it('stops grouped runs without a reply destination, by their concrete item', async () => {
    const make = (key: string, stopItem: string) =>
      ScheduleRun.create({
        kind: 'subscription',
        subject: 'sub_1',
        deliveryKey: key,
        tenantId: 'tenant-1',
        user: owner,
        firedAt: new Date(STOP),
        scheduledFor: new Date(STOP),
        status: 'started',
        stopItem,
      });
    await make('concrete', ITEM);
    await make('group-key', 'linear:team:group');
    await make('other-session', 'linear:session:other');
    expect((await runs.requestStop(scope)).running.map((row) => row.ref.delivery.key)).toEqual([
      'concrete',
    ]);
  });

  it('marks only eligible legacy run rows, and fences the answered lookup too', async () => {
    const seed = (key: string, subject: string, tenantId: string | undefined, at: number) =>
      ScheduleRun.create({
        kind: 'subscription',
        subject,
        deliveryKey: key,
        tenantId,
        user: owner,
        firedAt: new Date(at),
        scheduledFor: new Date(at),
        status: 'started',
        reply: { item: ITEM },
      });
    const old = await seed('old', 'sub_1', 'tenant-1', STOP);
    await seed('later', 'sub_1', 'tenant-1', STOP + 1);
    await seed('foreign', 'sub_2', 'tenant-1', STOP - 1);
    await seed('other-tenant', 'sub_1', 'tenant-2', STOP - 1);
    await seed('tenantless', 'sub_1', undefined, STOP - 1);
    const first = await runs.requestStop(scope);
    expect(first.running.map((row) => row.ref.delivery.key)).toEqual(['old']);
    expect(await runs.requestStop(scope)).toEqual(first);
    expect(await ScheduleRun.distinct('deliveryKey', { stopRequested: true })).toEqual(['old']);
    await ScheduleRun.updateMany({}, { $set: { status: 'interrupted', 'reply.state': 'sent' } });
    await ScheduleRun.updateOne({ _id: old._id }, { $unset: { 'reply.state': 1 } });
    expect(await runs.requestStop(scope)).toEqual({ running: [], answered: false });
  });
});
