import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Model } from 'mongoose';
import type {
  IAgentTriggerDeliveryDocument,
  IAgentTriggerLaneSequenceDocument,
} from '~/types/triggerDelivery';
import type { AgentTriggerDeliveryMethods } from './triggerDelivery';
import {
  AgentTriggerDeliveryConflictError,
  createAgentTriggerDeliveryMethods,
} from './triggerDelivery';
import { createAgentTriggerLaneSequenceModel } from '../models/triggerLaneSequence';
import { createAgentTriggerUserPurgeModel } from '../models/triggerUserPurge';
import { createAgentTriggerDeliveryModel } from '../models/triggerDelivery';
import { createConversationModel } from '../models/convo';
import { createMessageModel } from '../models/message';
import { createUserModel } from '../models/user';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('~/models/plugins/mongoMeili', () => jest.fn());

let mongoServer: MongoMemoryServer;
let Delivery: Model<IAgentTriggerDeliveryDocument>;
let LaneSequence: Model<IAgentTriggerLaneSequenceDocument>;
let methods: AgentTriggerDeliveryMethods;
let counter = 0;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  Delivery = createAgentTriggerDeliveryModel(mongoose);
  LaneSequence = createAgentTriggerLaneSequenceModel(mongoose);
  const UserPurge = createAgentTriggerUserPurgeModel(mongoose);
  createUserModel(mongoose);
  createConversationModel(mongoose);
  createMessageModel(mongoose);
  await Promise.all([
    Delivery.createIndexes(),
    LaneSequence.createIndexes(),
    UserPurge.createIndexes(),
  ]);
  methods = createAgentTriggerDeliveryMethods(mongoose);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

afterEach(async () => {
  await Promise.all([Delivery.deleteMany({}), LaneSequence.deleteMany({})]);
});

/** A windowed delivery on one lane: the start of a group, or an event joining its burst. */
function windowed(user: mongoose.Types.ObjectId, lane: string, until: Date, key = 'burst') {
  counter += 1;
  return {
    deliveryKey: `delivery_${counter}`,
    fingerprint: `fingerprint_${counter}`,
    orderingKey: lane,
    envelope: { delivery: counter },
    user,
    tenantId: 'tenant-1',
    availableAt: until,
    envelopeBytes: 64,
    coalesceKey: key,
    coalesceFrom: new Date(until.getTime() - 4_000),
    coalesceUntil: until,
  };
}

const lease = (now: Date) => ({
  workerId: 'worker',
  claimToken: `claim_${counter}`,
  now,
  leaseUntil: new Date(now.getTime() + 60_000),
});

describe('joinAgentTriggerBatch', () => {
  it('puts a delivery into the open batch at the tail of its lane', async () => {
    const user = new mongoose.Types.ObjectId();
    const until = new Date(Date.now() + 60_000);
    const start = await methods.enqueueAgentTriggerDelivery(windowed(user, 'start-1', until));

    const joined = await methods.joinAgentTriggerBatch(windowed(user, 'start-1', until));

    expect(joined).toMatchObject({ joined: true, replayed: false });
    const root = await Delivery.findById(start.delivery.id).lean();
    expect(root).toMatchObject({ status: 'pending', batchSize: 2 });
    expect(root?.batchMemberIds).toHaveLength(1);
    expect(await Delivery.countDocuments({ orderingKey: 'start-1', status: 'batched' })).toBe(1);
  });

  it('answers the same delivery again as joined, without a second member', async () => {
    const user = new mongoose.Types.ObjectId();
    const until = new Date(Date.now() + 60_000);
    await methods.enqueueAgentTriggerDelivery(windowed(user, 'start-2', until));
    const input = windowed(user, 'start-2', until);

    await methods.joinAgentTriggerBatch(input);
    const again = await methods.joinAgentTriggerBatch(input);

    expect(again).toMatchObject({ joined: true, replayed: true });
    expect(await Delivery.countDocuments({ orderingKey: 'start-2' })).toBe(2);
  });

  it('answers the same delivery as joined once its batch has run and settled it', async () => {
    const user = new mongoose.Types.ObjectId();
    const until = new Date(Date.now() + 60_000);
    await methods.enqueueAgentTriggerDelivery(windowed(user, 'start-9', until));
    const input = windowed(user, 'start-9', until);
    await methods.joinAgentTriggerBatch(input);
    // The batch ran: its root and the member it gathered are settled, as the engine leaves them.
    await Delivery.updateMany({ orderingKey: 'start-9' }, { $set: { status: 'succeeded' } });

    const again = await methods.joinAgentTriggerBatch(input);

    expect(again).toMatchObject({ joined: true, replayed: true });
    expect(await Delivery.countDocuments({ orderingKey: 'start-9' })).toBe(2);
  });

  it('drops the delivery and hands its sequence back when the batch has fired', async () => {
    const user = new mongoose.Types.ObjectId();
    const until = new Date(Date.now() + 60_000);
    await methods.enqueueAgentTriggerDelivery(windowed(user, 'start-3', until));
    const claimed = await methods.claimNextAgentTriggerDelivery(lease(until));
    expect(claimed).not.toBeNull();
    const before = await LaneSequence.findById('start-3').lean();

    const joined = await methods.joinAgentTriggerBatch(windowed(user, 'start-3', until));

    expect(joined).toEqual({ joined: false });
    expect(await Delivery.countDocuments({ orderingKey: 'start-3' })).toBe(1);
    const after = await LaneSequence.findById('start-3').lean();
    expect(after?.value).toBe(before?.value);
    expect(after?.publisherDeliveryId).toBeUndefined();
  });

  it('never joins a batch whose window has closed, or one gathered under another key', async () => {
    const user = new mongoose.Types.ObjectId();
    const closed = new Date(Date.now() - 1_000);
    await methods.enqueueAgentTriggerDelivery(windowed(user, 'start-4', closed));
    const open = new Date(Date.now() + 60_000);
    await methods.enqueueAgentTriggerDelivery(windowed(user, 'start-5', open, 'one'));

    await expect(methods.joinAgentTriggerBatch(windowed(user, 'start-4', open))).resolves.toEqual({
      joined: false,
    });
    await expect(
      methods.joinAgentTriggerBatch(windowed(user, 'start-5', open, 'another')),
    ).resolves.toEqual({ joined: false });
    expect(await Delivery.countDocuments({ status: 'batched' })).toBe(0);
    expect(await Delivery.countDocuments({ orderingKey: { $in: ['start-4', 'start-5'] } })).toBe(2);
  });

  it('drops the delivery on a lane with nothing queued, rather than starting a turn', async () => {
    const user = new mongoose.Types.ObjectId();
    const until = new Date(Date.now() + 60_000);

    const joined = await methods.joinAgentTriggerBatch(windowed(user, 'start-6', until));

    expect(joined).toEqual({ joined: false });
    expect(await Delivery.countDocuments({ orderingKey: 'start-6' })).toBe(0);
    expect(await LaneSequence.countDocuments({ _id: 'start-6' })).toBe(0);
  });

  it('joins every one of a concurrent burst into the one batch', async () => {
    const user = new mongoose.Types.ObjectId();
    const until = new Date(Date.now() + 60_000);
    const start = await methods.enqueueAgentTriggerDelivery(windowed(user, 'start-7', until));
    const replicas = [
      createAgentTriggerDeliveryMethods(mongoose),
      createAgentTriggerDeliveryMethods(mongoose),
    ];

    const results = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        replicas[index % 2].joinAgentTriggerBatch(windowed(user, 'start-7', until)),
      ),
    );

    expect(results.every((result) => result.joined)).toBe(true);
    const root = await Delivery.findById(start.delivery.id).lean();
    expect(root).toMatchObject({ status: 'pending', batchSize: 5 });
    expect(await Delivery.countDocuments({ orderingKey: 'start-7', status: 'pending' })).toBe(1);
  });

  it('stages a join where an older publisher cannot see it, and drops it on recovery once the window closed', async () => {
    const user = new mongoose.Types.ObjectId();
    const closing = new Date(Date.now() + 1_000);
    await methods.enqueueAgentTriggerDelivery(windowed(user, 'start-11', closing));
    // The writer stops after staging the row, before it reserves the lane.
    const reserve = jest.spyOn(LaneSequence, 'findOneAndUpdate').mockImplementationOnce(() => {
      throw new Error('replica stopped');
    });
    await expect(
      methods.joinAgentTriggerBatch(windowed(user, 'start-11', closing)),
    ).rejects.toThrow('replica stopped');
    reserve.mockRestore();

    // The selector every publisher before join-only admission uses finds nothing to publish.
    const before = {
      orderingKey: 'start-11',
      status: { $in: ['staging', 'capability_staging'] as const },
    };
    expect(await Delivery.countDocuments(before)).toBe(0);
    expect(await Delivery.countDocuments({ orderingKey: 'start-11', status: 'joining' })).toBe(1);

    // The window closes; this release's recovery drops the row instead of starting a turn.
    await Delivery.updateMany(
      { orderingKey: 'start-11' },
      { $set: { coalesceUntil: new Date(Date.now() - 1_000) } },
    );
    await methods.recoverAgentTriggerLanePublications();

    const rows = await Delivery.find({ orderingKey: 'start-11' }).lean();
    expect(rows.map((row) => row.status)).toEqual(['pending']);
  });

  describe('a join interrupted after staging, then delivered again with other content', () => {
    /** Stages a join of `input` and stops the writer before it reserves the lane. */
    async function interrupt(input: ReturnType<typeof windowed>) {
      const reserve = jest.spyOn(LaneSequence, 'findOneAndUpdate').mockImplementationOnce(() => {
        throw new Error('replica stopped');
      });
      await expect(methods.joinAgentTriggerBatch(input)).rejects.toThrow('replica stopped');
      reserve.mockRestore();
    }

    it('finishes the staged join first, and answers joined when it joined', async () => {
      const user = new mongoose.Types.ObjectId();
      const until = new Date(Date.now() + 60_000);
      await methods.enqueueAgentTriggerDelivery(windowed(user, 'start-12', until));
      const first = windowed(user, 'start-12', until);
      await interrupt(first);

      // An edit changed what the same delivery carries.
      const again = await methods.joinAgentTriggerBatch({ ...first, fingerprint: 'edited' });

      expect(again).toMatchObject({ joined: true, replayed: true });
      const rows = await Delivery.find({ orderingKey: 'start-12' }).lean();
      expect(rows.map((row) => row.status).sort()).toEqual(['batched', 'pending']);
    });

    it('answers not joined when the staged join can no longer join, so the event goes on', async () => {
      const user = new mongoose.Types.ObjectId();
      const closing = new Date(Date.now() + 60_000);
      await methods.enqueueAgentTriggerDelivery(windowed(user, 'start-13', closing));
      const first = windowed(user, 'start-13', closing);
      await interrupt(first);
      // The start's window closes before the event is delivered again.
      await Delivery.updateMany(
        { orderingKey: 'start-13' },
        { $set: { coalesceUntil: new Date(Date.now() - 1_000) } },
      );

      const again = await methods.joinAgentTriggerBatch({ ...first, fingerprint: 'edited' });

      expect(again).toEqual({ joined: false });
      const rows = await Delivery.find({ orderingKey: 'start-13' }).lean();
      expect(rows.map((row) => row.status)).toEqual(['pending']);
    });

    it('still refuses a key held by a delivery that is not a join', async () => {
      const user = new mongoose.Types.ObjectId();
      const until = new Date(Date.now() + 60_000);
      const plain = windowed(user, 'start-14', until);
      await methods.enqueueAgentTriggerDelivery(plain);

      await expect(
        methods.joinAgentTriggerBatch({ ...plain, fingerprint: 'other' }),
      ).rejects.toThrow(AgentTriggerDeliveryConflictError);
    });
  });

  it('refuses a delivery with no window, and keeps the plain enqueue for its own deliveries', async () => {
    const user = new mongoose.Types.ObjectId();
    const until = new Date(Date.now() + 60_000);
    const { coalesceKey: _key, ...plain } = windowed(user, 'start-8', until);

    await expect(methods.joinAgentTriggerBatch(plain)).rejects.toThrow(TypeError);
    await expect(
      methods.enqueueAgentTriggerDelivery({ ...windowed(user, 'start-8', until), joinOnly: true }),
    ).rejects.toThrow(TypeError);
  });
});
