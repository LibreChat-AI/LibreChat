import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { ScheduleMCPOutcome } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { RecordedRunRef, TriggerRunOrigin, TriggerRunRef } from '~/types/triggerRun';
import type { IScheduleRun, IScheduleRunDocument } from '~/types/schedule';
import type { ScheduleMethods } from './schedule';
import type { TriggerRuns } from './triggerRun';
import { createScheduleMethods } from './schedule';
import { createTriggerRuns } from './triggerRun';
import { createModels } from '../models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const DB_SETUP_TIMEOUT_MS = 60_000;

let mongoServer: MongoMemoryServer;
let ScheduleRun: Model<IScheduleRunDocument>;
let runs: TriggerRuns;

type Query = { method: string; args: unknown[] };
let queries: Query[] = [];

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  ScheduleRun = mongoose.models.ScheduleRun as Model<IScheduleRunDocument>;
  // The indexes the schema declares: neither of the two earlier releases held every row by.
  // The tests of a collection that still has them build them.
  await ScheduleRun.init();
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  mongoose.set('debug', false);
  await mongoose.disconnect();
  await mongoServer?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  mongoose.set('debug', false);
  await ScheduleRun.deleteMany({});
  queries = [];
  // Built for each test, so the test that reads through it also covers how it is put together.
  runs = createTriggerRuns(mongoose);
});

/** The two indexes that cover every row, which earlier releases declared and a start drops. */
const LEGACY: Array<{
  key: Record<string, 1>;
  name: string;
  unique: true;
  partialFilterExpression?: Record<string, string>;
}> = [
  { key: { scheduleId: 1, scheduledFor: 1 }, name: 'scheduleId_1_scheduledFor_1', unique: true },
  {
    key: { scheduleId: 1 },
    name: 'scheduleId_1',
    unique: true,
    partialFilterExpression: { status: 'started' },
  },
];

async function legacy(present: boolean): Promise<void> {
  const names = new Set((await ScheduleRun.collection.indexes()).map((index) => index.name));
  for (const { key, ...options } of LEGACY) {
    if (present && !names.has(options.name)) await ScheduleRun.collection.createIndex(key, options);
    if (!present && names.has(options.name)) await ScheduleRun.collection.dropIndex(options.name);
  }
}

function record(): void {
  queries = [];
  mongoose.set('debug', (collection: string, method: string, ...args: unknown[]) => {
    if (collection === ScheduleRun.collection.name) queries.push({ method, args });
  });
}

const owner = new mongoose.Types.ObjectId();
const at = new Date('2026-11-23T08:00:00.000Z');
const fired = new Date('2026-11-23T08:00:01.000Z');

/** The delivery of a subscription: found by its key, with the time of the event it carried. */
function ref(key: string, id = 'sub_a', occurredAt = at): RecordedRunRef {
  return {
    subject: { kind: 'subscription', id },
    delivery: { key, event: { occurredAt: occurredAt.getTime() } },
  };
}

/** What a caller hands a starting run: nothing that names the row. */
function fresh(overrides: Partial<IScheduleRun> = {}): Partial<IScheduleRun> {
  return { user: owner, firedAt: fired, conversationId: 'conversation-a', ...overrides };
}

/** The row of a schedule, as the schedule methods store one. */
function schedule(overrides: Partial<IScheduleRun> = {}): Partial<IScheduleRun> {
  return {
    scheduleId: 'sched_a',
    user: owner,
    scheduledFor: at,
    firedAt: fired,
    status: 'started',
    conversationId: 'conversation-s',
    ...overrides,
  };
}

const stored = (filter: Record<string, unknown> = {}): Promise<IScheduleRun[]> =>
  ScheduleRun.find(filter).sort({ _id: 1 }).select('-_id -__v -createdAt -updatedAt').lean();

const skipped: ScheduleMCPOutcome = {
  server: 'Graph',
  status: 'mcp_reauth_required',
  recovery: 'authorize',
  skipped: true,
};

describe('the indexes a run row is held by', () => {
  afterEach(() => legacy(false));

  it('builds every unique index the schema declares, the legacy pair not among them', async () => {
    await ScheduleRun.collection.dropIndexes();
    await ScheduleRun.createIndexes();

    const unique = (await ScheduleRun.collection.indexes())
      .filter((index) => index.unique === true)
      .map(({ name, key, partialFilterExpression }) => ({ name, key, partialFilterExpression }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));

    expect(unique).toEqual([
      {
        name: 'active',
        key: { scheduleId: 1, status: 1 },
        partialFilterExpression: { status: 'started', scheduleId: { $exists: true } },
      },
      {
        name: 'capacitySlot_1',
        key: { capacitySlot: 1 },
        partialFilterExpression: { status: 'started', capacitySlot: { $exists: true } },
      },
      {
        name: 'deliveryKey_1',
        key: { deliveryKey: 1 },
        partialFilterExpression: { kind: 'subscription' },
      },
      {
        name: 'occurrence',
        key: { scheduledFor: 1, scheduleId: 1 },
        partialFilterExpression: { scheduleId: { $exists: true } },
      },
    ]);
  });

  it('holds a schedule to one row per occurrence and one started run by the new indexes alone', async () => {
    await ScheduleRun.create(schedule());

    await expect(ScheduleRun.create(schedule({ status: 'success' }))).rejects.toMatchObject({
      code: 11000,
      keyPattern: { scheduledFor: 1, scheduleId: 1 },
    });
    await expect(
      ScheduleRun.create(schedule({ scheduledFor: fired, conversationId: 'conversation-t' })),
    ).rejects.toMatchObject({ code: 11000, keyPattern: { scheduleId: 1, status: 1 } });
    expect(await ScheduleRun.countDocuments({})).toBe(1);
  });

  it("reads a schedule's conflicts from the new indexes, as the legacy ones are gone", async () => {
    const occurrence = (occurredAt: Date): TriggerRunRef => ({
      subject: { kind: 'schedule', id: 'sched_a' },
      delivery: { event: { occurredAt: occurredAt.getTime() } },
    });
    expect(await runs.reserve(occurrence(at), schedule())).toHaveProperty('run');

    expect(await runs.reserve(occurrence(at), schedule())).toEqual({
      conflict: 'duplicate',
      existingStatus: 'started',
    });
    expect(await runs.reserve(occurrence(fired), schedule())).toEqual({ conflict: 'overlap' });
  });

  it.each([
    ['occurrence', { conflict: 'duplicate', existingStatus: 'started' }],
    ['scheduleId_1_scheduledFor_1', { conflict: 'duplicate', existingStatus: 'started' }],
    ['active', { conflict: 'overlap' }],
    ['scheduleId_1', { conflict: 'overlap' }],
  ])('reads a schedule refusal named only by %s, as DocumentDB reports one', async (index, out) => {
    const occurrence: TriggerRunRef = {
      subject: { kind: 'schedule', id: 'sched_a' },
      delivery: { event: { occurredAt: at.getTime() } },
    };
    await runs.reserve(occurrence, schedule());
    const error = {
      code: 11000,
      errmsg: 'E11000 duplicate key error collection: runs index: ' + index,
    };
    const create = jest.spyOn(ScheduleRun, 'create').mockRejectedValueOnce(error as never);
    try {
      expect(await runs.reserve(occurrence, schedule())).toEqual(out);
    } finally {
      create.mockRestore();
    }
  });

  it('refuses a schedule row with no scheduleId, and a subscription row needs none', async () => {
    const { scheduleId: _scheduleId, ...unnamed } = schedule();

    await expect(ScheduleRun.create(unnamed)).rejects.toMatchObject({
      errors: { scheduleId: expect.anything() },
    });
    await expect(
      ScheduleRun.create({ ...unnamed, kind: 'subscription', subject: 'sub_a', deliveryKey: 'k' }),
    ).resolves.toBeDefined();
  });

  it('holds subscription rows only: schedule rows that share a delivery key stay out', async () => {
    await ScheduleRun.collection.insertMany([
      schedule({ deliveryKey: 'trigger_shared' }),
      schedule({ scheduleId: 'sched_b', deliveryKey: 'trigger_shared' }),
      schedule({ scheduleId: 'sched_c', status: 'success' }),
    ]);
    expect(await runs.reserve(ref('trigger_shared'), fresh())).toHaveProperty('run');

    const held = await ScheduleRun.collection
      .find({ kind: 'subscription' })
      .hint('deliveryKey_1')
      .toArray();
    expect(held.map((row) => row.subject)).toEqual(['sub_a']);
    expect(await ScheduleRun.countDocuments({})).toBe(4);
  });

  it('answers the lookup of a delivery from that index', async () => {
    await runs.reserve(ref('trigger_a'), fresh());
    record();
    await runs.get(ref('trigger_a'), ['status']);
    mongoose.set('debug', false);

    expect(queries).toEqual([
      {
        method: 'findOne',
        args: [
          { kind: 'subscription', subject: 'sub_a', deliveryKey: 'trigger_a' },
          { projection: { status: 1 } },
        ],
      },
    ]);
    const [filter] = queries[0].args as [Record<string, unknown>];
    const { winningPlan } = (
      await ScheduleRun.collection.find(filter).limit(1).explain('queryPlanner')
    ).queryPlanner;
    expect(JSON.stringify(winningPlan)).toContain('"indexName":"deliveryKey_1"');
  });
});

describe('the row of a subscription run that is starting', () => {
  it('stores whose run it is, its delivery and its event time, and no scheduleId', async () => {
    const reserved = await runs.reserve(ref('trigger_a'), fresh({ capacitySlot: 0 }));

    expect(reserved).toHaveProperty('run');
    expect(await stored()).toEqual([
      {
        kind: 'subscription',
        subject: 'sub_a',
        deliveryKey: 'trigger_a',
        scheduledFor: at,
        user: owner,
        firedAt: fired,
        conversationId: 'conversation-a',
        capacitySlot: 0,
        status: 'started',
      },
    ]);
  });

  it('takes its place from the ref, whatever the row given names', async () => {
    await runs.reserve(
      ref('trigger_a'),
      fresh({
        scheduleId: 'sched_a',
        scheduledFor: fired,
        deliveryKey: 'trigger_other',
        subject: 'sub_other',
      }),
    );

    const [row] = await stored();
    expect(row).toMatchObject({ subject: 'sub_a', deliveryKey: 'trigger_a', scheduledFor: at });
    expect(row).not.toHaveProperty('scheduleId');
  });

  it('starts two deliveries of one subscription that carry the same millisecond', async () => {
    const both = await Promise.all([
      runs.reserve(ref('trigger_a'), fresh({ capacitySlot: 0 })),
      runs.reserve(ref('trigger_b'), fresh({ capacitySlot: 1 })),
    ]);

    expect(both.every((outcome) => 'run' in outcome)).toBe(true);
    expect((await stored()).map((row) => [row.deliveryKey, row.status, row.scheduledFor])).toEqual(
      expect.arrayContaining([
        ['trigger_a', 'started', at],
        ['trigger_b', 'started', at],
      ]),
    );
  });

  it('starts runs of two subscriptions at once, with no capacity slot asked for', async () => {
    const both = await Promise.all([
      runs.reserve(ref('trigger_a', 'sub_a'), fresh()),
      runs.reserve(ref('trigger_b', 'sub_b'), fresh()),
    ]);

    expect(both.every((outcome) => 'run' in outcome)).toBe(true);
    expect((await stored()).map((row) => [row.subject, row.status])).toEqual(
      expect.arrayContaining([
        ['sub_a', 'started'],
        ['sub_b', 'started'],
      ]),
    );
  });

  it('starts one run for a delivery sent twice at once', async () => {
    const both = await Promise.all([
      runs.reserve(ref('trigger_a'), fresh()),
      runs.reserve(ref('trigger_a'), fresh()),
    ]);

    expect(both.filter((outcome) => 'run' in outcome)).toHaveLength(1);
    expect(both.filter((outcome) => 'conflict' in outcome)).toEqual([
      { conflict: 'duplicate', existingStatus: 'started' },
    ]);
    expect(await stored()).toHaveLength(1);
  });

  it('refuses a delivery whose run is finished, with what it ended as', async () => {
    await runs.reserve(ref('trigger_a'), fresh());
    await runs.finish(ref('trigger_a'), { status: 'success' });

    expect(await runs.reserve(ref('trigger_a'), fresh())).toEqual({
      conflict: 'duplicate',
      existingStatus: 'success',
    });
    expect(await stored()).toHaveLength(1);
  });

  it('refuses the same delivery under another event time, which only its key can tell', async () => {
    await runs.reserve(ref('trigger_a'), fresh());
    await runs.finish(ref('trigger_a'), { status: 'success' });

    expect(await runs.reserve(ref('trigger_a', 'sub_a', fired), fresh())).toEqual({
      conflict: 'duplicate',
      existingStatus: 'success',
    });
    expect(await stored()).toHaveLength(1);
  });

  const refusals = (index: string, keyPattern: Record<string, number>) => [
    { code: 11000, keyPattern },
    { code: 11000, errmsg: 'E11000 duplicate key error collection: runs index: ' + index },
  ];

  it('reads a second insert refused by the delivery index as the same delivery', async () => {
    await runs.reserve(ref('trigger_a'), fresh());
    for (const error of refusals('deliveryKey_1', { deliveryKey: 1 })) {
      const create = jest.spyOn(ScheduleRun, 'create').mockRejectedValueOnce(error as never);
      try {
        expect(await runs.reserve(ref('trigger_a'), fresh())).toEqual({
          conflict: 'duplicate',
          existingStatus: 'started',
        });
      } finally {
        create.mockRestore();
      }
    }
  });

  it.each([
    ['scheduleId_1_scheduledFor_1', { scheduleId: 1, scheduledFor: 1 }],
    ['scheduleId_1', { scheduleId: 1 }],
  ])(
    'writes once more after a refusal by %s, which a replica on an earlier release built',
    async (index, keyPattern) => {
      for (const [n, error] of refusals(index, keyPattern).entries()) {
        const create = jest.spyOn(ScheduleRun, 'create').mockRejectedValueOnce(error as never);
        try {
          expect(await runs.reserve(ref(`trigger_${n}`), fresh())).toHaveProperty('run');
          expect(create).toHaveBeenCalledTimes(2);
        } finally {
          create.mockRestore();
        }
      }
    },
  );

  it.each([
    ['occurrence', { scheduledFor: 1, scheduleId: 1 }],
    ['active', { scheduleId: 1, status: 1 }],
  ])('passes on a refusal by %s, which cannot hold its row', async (index, keyPattern) => {
    for (const error of refusals(index, keyPattern)) {
      const create = jest.spyOn(ScheduleRun, 'create').mockRejectedValueOnce(error as never);
      try {
        await expect(runs.reserve(ref('trigger_a'), fresh())).rejects.toBe(error);
      } finally {
        create.mockRestore();
      }
    }
  });

  it('shares the capacity slots with schedules, in both directions', async () => {
    await ScheduleRun.create(schedule({ capacitySlot: 0 }));

    expect(await runs.reserve(ref('trigger_a'), fresh({ capacitySlot: 0 }))).toEqual({
      conflict: 'slot-taken',
    });
    expect(await runs.reserve(ref('trigger_a'), fresh({ capacitySlot: 1 }))).toHaveProperty('run');
    await expect(
      ScheduleRun.create(schedule({ scheduleId: 'sched_b', capacitySlot: 1 })),
    ).rejects.toMatchObject({ code: 11000, keyPattern: { capacitySlot: 1 } });
  });

  it('passes on an error that is not a refusal by an index', async () => {
    const failure = new Error('connection lost');
    const create = jest.spyOn(ScheduleRun, 'create').mockRejectedValueOnce(failure as never);
    try {
      await expect(runs.reserve(ref('trigger_a'), fresh())).rejects.toBe(failure);
    } finally {
      create.mockRestore();
    }
  });

  it.each([undefined, ''])('keeps no row for a delivery whose key is %p', async (key) => {
    const keyless: TriggerRunRef = {
      subject: { kind: 'subscription', id: 'sub_a' },
      delivery: { key, event: { occurredAt: at.getTime() } },
    };
    record();

    expect(await runs.reserve(keyless, fresh())).toEqual({ conflict: 'unrecorded' });
    expect(await runs.get(keyless, ['status'])).toBeNull();
    expect(await runs.finish(keyless, { status: 'success' })).toBeNull();
    expect(queries).toEqual([]);
  });
});

describe('a delivery that names a key for a subject of another kind', () => {
  it('is not a subscription run: nothing is read or written for it', async () => {
    await runs.reserve(ref('trigger_a'), fresh());
    const other: TriggerRunRef = {
      subject: { kind: 'key', id: 'sub_a' },
      delivery: { key: 'trigger_a', event: { occurredAt: at.getTime() } },
    };
    record();

    expect(await runs.get(other, ['status'])).toBeNull();
    expect(await runs.reserve(other, fresh())).toEqual({ conflict: 'unrecorded' });
    expect(await runs.finish(other, { status: 'success' })).toBeNull();
    expect(await runs.remove(other)).toBeUndefined();
    expect(queries).toEqual([]);
    mongoose.set('debug', false);
    expect((await stored()).map((row) => row.status)).toEqual(['started']);
  });
});

describe('reading a subscription run', () => {
  beforeEach(async () => {
    await ScheduleRun.create(schedule());
    await runs.reserve(ref('trigger_a'), fresh({ tenantId: 'tenant-a', configRevision: 4 }));
  });

  it('reads the subject from the row and not from the key that stands as its schedule', async () => {
    record();
    const run = await runs.get(ref('trigger_a'), ['subject', 'delivery', 'owner', 'revision']);
    mongoose.set('debug', false);

    expect(run).toEqual({
      subject: { kind: 'subscription', id: 'sub_a' },
      delivery: { at, key: 'trigger_a' },
      owner: owner.toString(),
      revision: 4,
    });
    expect(queries).toEqual([
      {
        method: 'findOne',
        args: [
          { kind: 'subscription', subject: 'sub_a', deliveryKey: 'trigger_a' },
          {
            projection: {
              subject: 1,
              scheduledFor: 1,
              deliveryKey: 1,
              user: 1,
              configRevision: 1,
            },
          },
        ],
      },
    ]);
  });

  it('never answers for a key filed under another subscription, or for the row of a schedule', async () => {
    expect(await runs.get(ref('trigger_a', 'sub_b'), ['status'])).toBeNull();
    expect(await runs.get(ref('trigger_missing'), ['status'])).toBeNull();
    expect(
      await runs.get(
        {
          subject: { kind: 'schedule', id: 'sched_a' },
          delivery: { event: { occurredAt: at.getTime() } },
        },
        ['subject'],
      ),
    ).toEqual({ subject: { kind: 'schedule', id: 'sched_a' } });
  });

  it('finds the run that started a conversation, among one owner and one subscription', async () => {
    const scope = (id: string, tenantId?: string, user = owner) => ({
      subject: { kind: 'subscription', id },
      owner: user.toString(),
      tenantId,
    });
    const found = (who: ReturnType<typeof scope>, conversationId = 'conversation-a') =>
      runs.byConversation(who, conversationId, ['subject', 'status']);

    expect(await found(scope('sub_a', 'tenant-a'))).toEqual({
      subject: { kind: 'subscription', id: 'sub_a' },
      status: 'started',
    });
    expect(await found(scope('sub_b', 'tenant-a'))).toBeNull();
    expect(await found(scope('sub_a', 'tenant-b'))).toBeNull();
    expect(await found(scope('sub_a'))).toBeNull();
    expect(await found(scope('sub_a', 'tenant-a', new mongoose.Types.ObjectId()))).toBeNull();
    // The row of a schedule in the same conversation is not a subscription run.
    expect(await found(scope('sub_a', 'tenant-a'), 'conversation-s')).toBeNull();
  });

  it('answers with the latest fired, should a conversation hold two of its runs', async () => {
    await runs.reserve(
      ref('trigger_b'),
      fresh({ tenantId: 'tenant-a', firedAt: new Date(fired.getTime() + 1000) }),
    );

    expect(
      await runs.byConversation(
        {
          subject: { kind: 'subscription', id: 'sub_a' },
          owner: owner.toString(),
          tenantId: 'tenant-a',
        },
        'conversation-a',
        ['delivery'],
      ),
    ).toEqual({ delivery: { at, key: 'trigger_b' } });
  });
});

describe('writing a subscription run, beside a schedule run that shares its event time', () => {
  const beside = schedule({ capacitySlot: 7 });
  const run = ref('trigger_a');

  beforeEach(async () => {
    await ScheduleRun.create(beside);
    await runs.reserve(run, fresh({ capacitySlot: 0, configRevision: 4 }));
  });

  const mine = async (): Promise<IScheduleRun> => (await stored({ kind: 'subscription' }))[0];

  it('adds what an accepted fire learned, with the server the run went without', async () => {
    await runs.detail(run, {
      conversationId: 'conversation-a',
      droppedFileIds: ['file-1'],
      mcp: [skipped],
    });

    expect(await mine()).toMatchObject({ droppedFileIds: ['file-1'], mcp: [skipped] });
    expect(await runs.get(run, ['mcp'])).toEqual({ mcp: [skipped] });
  });

  it('adds a receipt to the live run bound to its conversation, and to no other', async () => {
    expect(await runs.receipt(run, { conversationId: 'conversation-other' }, [skipped])).toBe(
      false,
    );
    expect(await runs.receipt(run, { conversationId: 'conversation-a' }, [skipped])).toBe(true);
    expect((await mine()).mcp).toEqual([skipped]);
  });

  it('records a stop, holds a second one off, and lets the run settle once it is saved', async () => {
    expect(await runs.abort(run, 'stop')).toBe(true);
    expect(await runs.abort(run, 'stop')).toBe('in_progress');
    expect(await mine()).toMatchObject({ abortSource: 'stop', capacitySlot: 0, status: 'started' });

    await runs.abortSaved(run);
    expect((await mine()).abortPersistedAt).toBeInstanceOf(Date);
    expect(await runs.abort(run, 'deletion')).toBe(true);
    expect(await runs.abort(ref('trigger_missing'), 'stop')).toBe(false);
    expect(await runs.abort(ref('trigger_missing'), 'deletion')).toBe(false);
  });

  it('pauses, which frees the slot, then claims a slot again and gives it back', async () => {
    expect(await runs.pause(run, { checkpointNamespace: 'ns' })).toEqual({
      firedAt: fired,
      revision: 4,
    });
    expect(await mine()).toMatchObject({ status: 'requires_action' });
    expect(await mine()).not.toHaveProperty('capacitySlot');

    expect(await runs.claim(run, 7)).toEqual({ conflict: 'slot-taken' });
    expect(await runs.claim(run, 3)).toEqual({ capacitySlot: 3 });
    expect(await runs.claim(run, 4)).toEqual({ conflict: 'not-paused' });
    expect(await mine()).toMatchObject({ status: 'started', capacitySlot: 3 });

    expect(await runs.release(run, 4)).toBe(false);
    expect(await runs.release(run, 3)).toBe(true);
    expect(await mine()).toMatchObject({ status: 'requires_action' });
  });

  it('ends the run, frees its slot, and leaves it unsettled until its subject marks it', async () => {
    expect(await runs.finish(run, { status: 'error', error: 'boom', durationMs: 12 })).toEqual({
      status: 'error',
      error: 'boom',
      mcp: undefined,
      firedAt: fired,
      revision: 4,
    });
    const ended = await mine();
    expect(ended).toMatchObject({
      status: 'error',
      error: 'boom',
      durationMs: 12,
      bookkept: false,
    });
    expect(ended.settledAt).toBeInstanceOf(Date);
    expect(ended).not.toHaveProperty('capacitySlot');
    // A crash here leaves the mark unset, which is what a replay of the subject step reads.
    expect(await runs.finish(run, { status: 'success' })).toBeNull();

    await runs.settled(run);
    expect((await mine()).bookkept).toBe(true);
  });

  it('ends a run as an error when a receipt on its row refuses it', async () => {
    const refused: ScheduleMCPOutcome = {
      server: 'Graph',
      status: 'mcp_reauth_required',
      detail: 'unattended_auth_required',
    };
    await runs.receipt(run, { conversationId: 'conversation-a' }, [refused]);

    expect(await runs.pause(run, {})).toBeNull();
    expect(await runs.finish(run, { status: 'success' })).toMatchObject({
      status: 'error',
      error: 'MCP unattended authorization unavailable',
    });
  });

  it('reaches no row of the schedule through any writer', async () => {
    await runs.detail(run, { conversationId: 'conversation-a', mcp: [skipped] });
    await runs.receipt(run, { conversationId: 'conversation-a' }, [skipped]);
    await runs.abort(run, 'stop');
    await runs.abortSaved(run);
    await runs.pause(run, { conversationId: 'conversation-a' });
    await runs.claim(run, 3);
    await runs.release(run, 3);
    await runs.finish(run, { status: 'interrupted' });
    await runs.settled(run);
    expect(await stored({ scheduleId: 'sched_a' })).toEqual([beside]);

    await runs.remove(run);
    expect(await stored()).toEqual([beside]);
  });

  it('deletes the row only while it holds what is expected of it', async () => {
    await runs.remove(run, { status: 'success' });
    await runs.remove(run, { status: 'started', conversationId: 'conversation-other' });
    expect(await stored({ kind: 'subscription' })).toHaveLength(1);

    await runs.remove(run, { status: 'started', conversationId: 'conversation-a' });
    expect(await stored({ kind: 'subscription' })).toEqual([]);
  });
});

describe('the row of a subscription run that never starts', () => {
  it('stores the skip under its delivery, unsettled, and answers a retry from that row', async () => {
    const first = await runs.skip(ref('trigger_a'), {
      user: owner,
      status: 'skipped_balance',
      configRevision: 4,
    });

    expect(first).toEqual({ firedAt: expect.any(Date), revision: 4 });
    expect(await stored()).toEqual([
      {
        kind: 'subscription',
        subject: 'sub_a',
        deliveryKey: 'trigger_a',
        scheduledFor: at,
        user: owner,
        status: 'skipped_balance',
        configRevision: 4,
        firedAt: (first as TriggerRunOrigin).firedAt,
        settledAt: (first as TriggerRunOrigin).firedAt,
        bookkept: false,
      },
    ]);
    expect(await runs.skip(ref('trigger_a'), { user: owner, status: 'skipped_balance' })).toEqual(
      first,
    );
    expect(
      await runs.skip(ref('trigger_a'), { user: owner, status: 'skipped_overlap' }),
    ).toBeNull();
    expect(await stored()).toHaveLength(1);
  });

  it('never reads a run that started as a skip', async () => {
    await runs.reserve(ref('trigger_a'), fresh());

    expect(
      await runs.skip(ref('trigger_a'), { user: owner, status: 'skipped_balance' }),
    ).toBeNull();
    expect((await stored())[0].status).toBe('started');
  });
});

describe('while an index that would hold a subscription row to a schedule rule cannot be dropped', () => {
  let refused: jest.SpyInstance;
  beforeEach(async () => {
    await legacy(true);
    refused = jest
      .spyOn(ScheduleRun.collection, 'dropIndex')
      .mockRejectedValue(Object.assign(new Error('not authorized'), { code: 13 }));
  });
  afterEach(async () => {
    refused.mockRestore();
    await legacy(false);
  });

  const occurrence: TriggerRunRef = {
    subject: { kind: 'schedule', id: 'sched_a' },
    delivery: { event: { occurredAt: at.getTime() } },
  };

  it('writes no subscription row, and answers that it is blocked', async () => {
    expect(await runs.reserve(ref('trigger_a'), fresh())).toEqual({ conflict: 'blocked' });
    expect(await runs.skip(ref('trigger_b'), { user: owner, status: 'skipped_balance' })).toEqual({
      conflict: 'blocked',
    });
    expect(await stored()).toEqual([]);
  });

  it('still writes the row of a schedule', async () => {
    expect(await runs.reserve(occurrence, schedule())).toHaveProperty('run');
  });

  it.each(LEGACY.map(({ name }) => name))('is blocked by %s alone', async (name) => {
    const other = LEGACY.find((index) => index.name !== name)?.name as string;
    refused.mockRestore();
    await ScheduleRun.collection.dropIndex(other);
    refused = jest
      .spyOn(ScheduleRun.collection, 'dropIndex')
      .mockRejectedValue(Object.assign(new Error('not authorized'), { code: 13 }));

    expect(await runs.reserve(ref('trigger_a'), fresh())).toEqual({ conflict: 'blocked' });
    expect(await stored()).toEqual([]);
  });

  it('writes once they are gone, and stops asking', async () => {
    const list = jest.spyOn(ScheduleRun, 'listIndexes');
    try {
      expect(await runs.reserve(ref('trigger_a'), fresh())).toEqual({ conflict: 'blocked' });
      refused.mockRestore();
      await legacy(false);
      expect(await runs.reserve(ref('trigger_a'), fresh())).toHaveProperty('run');
      expect(await runs.skip(ref('trigger_b'), { user: owner, status: 'skipped_balance' })).toEqual(
        expect.objectContaining({ firedAt: expect.any(Date) }),
      );
      // Twice for the refused drop (before it and after), once to find them gone.
      expect(list).toHaveBeenCalledTimes(3);
    } finally {
      list.mockRestore();
    }
  });
});

describe('before the schedule-only indexes are built', () => {
  const OCCURRENCE = {
    key: { scheduledFor: 1, scheduleId: 1 },
    name: 'occurrence',
    unique: true,
    partialFilterExpression: { scheduleId: { $exists: true } },
  };

  it('writes no subscription row either', async () => {
    await ScheduleRun.collection.dropIndex(OCCURRENCE.name);
    try {
      expect(await runs.reserve(ref('trigger_a'), fresh())).toEqual({ conflict: 'blocked' });
      expect(await stored()).toEqual([]);
    } finally {
      const { key, ...options } = OCCURRENCE;
      await ScheduleRun.collection.createIndex(key, options);
    }
  });
});

describe('the schedule sweeps and reads, beside subscription rows', () => {
  let schedules: ScheduleMethods;
  const old = new Date(at.getTime() - 60 * 60_000);

  beforeEach(async () => {
    schedules = createScheduleMethods(mongoose);
    await runs.reserve(ref('trigger_a'), fresh({ firedAt: old }));
    await runs.reserve(ref('trigger_b'), fresh({ firedAt: old }));
    await runs.pause(ref('trigger_b'), {});
    await runs.reserve(ref('trigger_c'), fresh({ firedAt: old }));
    await runs.finish(ref('trigger_c'), { status: 'error', error: 'boom' });
    await ScheduleRun.create([
      schedule({ firedAt: old }),
      schedule({ scheduleId: 'sched_b', firedAt: old, status: 'requires_action' }),
      schedule({ scheduleId: 'sched_c', firedAt: old, status: 'error', bookkept: false }),
    ]);
  });

  /** Each row by what names it, so a subscription row a sweep let through is counted too. */
  const ids = (rows: IScheduleRun[]): string[] =>
    rows.map((row) => row.scheduleId ?? `subscription:${row.subject}`).sort();

  it('hand the reconciler only the rows of schedules', async () => {
    expect(ids(await schedules.getRunsForReconciliation(at, 10))).toEqual(['sched_a', 'sched_b']);
    expect(ids(await schedules.getUnbookkeptRuns(at, 10))).toEqual(['sched_c']);
  });

  it("list only a schedule's runs among a user's active ones", async () => {
    expect(ids(await schedules.getActiveRunsForUser(owner))).toEqual(['sched_a', 'sched_b']);
  });
});
