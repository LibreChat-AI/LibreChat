import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Model } from 'mongoose';
import type { IAgentTriggerDeliveryDocument } from '~/types/triggerDelivery';
import type { AgentTriggerDeliveryMethods } from './triggerDelivery';
import type { IScheduleRunDocument } from '~/types/schedule';
import type { TriggerRuns } from './triggerRun';
import { createAgentTriggerDeliveryMethods } from './triggerDelivery';
import { createTriggerRuns } from './triggerRun';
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

let server: MongoMemoryServer;
let Delivery: Model<IAgentTriggerDeliveryDocument>;
let ScheduleRun: Model<IScheduleRunDocument>;
let deliveries: AgentTriggerDeliveryMethods;
let runs: TriggerRuns;
let counter = 0;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  Delivery = mongoose.models.AgentTriggerDelivery as Model<IAgentTriggerDeliveryDocument>;
  ScheduleRun = mongoose.models.ScheduleRun as Model<IScheduleRunDocument>;
  await Promise.all([Delivery.init(), ScheduleRun.init()]);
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

    const listed = await deliveries.listAgentEventItemDeliveries(ITEM, STOP);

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
    const [delivery] = await deliveries.listAgentEventItemDeliveries(ITEM, STOP);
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
