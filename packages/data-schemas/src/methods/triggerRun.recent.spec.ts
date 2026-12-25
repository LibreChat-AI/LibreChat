import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Model } from 'mongoose';
import type { IScheduleRun, IScheduleRunDocument } from '~/types/schedule';
import type { RecordedRunRef } from '~/types/triggerRun';
import type { TriggerRuns } from './triggerRun';
import { createTriggerRuns } from './triggerRun';
import { createModels } from '../models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const DB_SETUP_TIMEOUT_MS = 60_000;
const LEGACY = 'scheduleId_1_scheduledFor_1';

let server: MongoMemoryServer;
let ScheduleRun: Model<IScheduleRunDocument>;
let runs: TriggerRuns;

const legacy = async (present: boolean) => {
  const names = (await ScheduleRun.collection.indexes()).map((index) => index.name);
  if (present && !names.includes(LEGACY))
    await ScheduleRun.collection.createIndex(
      { scheduleId: 1, scheduledFor: 1 },
      { name: LEGACY, unique: true },
    );
  if (!present && names.includes(LEGACY)) await ScheduleRun.collection.dropIndex(LEGACY);
};

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  ScheduleRun = mongoose.models.ScheduleRun as Model<IScheduleRunDocument>;
  await ScheduleRun.init();
  await legacy(false);
  await ScheduleRun.collection.dropIndex('scheduleId_1').catch(() => undefined);
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  await ScheduleRun.deleteMany({});
  runs = createTriggerRuns(mongoose);
});

const owner = new mongoose.Types.ObjectId();
const other = new mongoose.Types.ObjectId();
const at = new Date('2026-11-29T08:00:00.000Z');

const ref = (key: string, id = 'sub_a'): RecordedRunRef => ({
  subject: { kind: 'subscription', id },
  delivery: { key, event: { occurredAt: at.getTime() } },
});

const fired = (minutes: number, row: Partial<IScheduleRun> = {}): Partial<IScheduleRun> => ({
  user: owner,
  firedAt: new Date(at.getTime() + minutes * 60_000),
  ...row,
});

const scope = (id = 'sub_a', user = owner, tenantId: string | null = null) => ({
  subject: { kind: 'subscription', id },
  owner: String(user),
  tenantId,
});

const keys = async (...args: Parameters<TriggerRuns['recent']>) =>
  (await runs.recent(...args)).map((run) => run.delivery.key);

describe("a subscription's latest runs", () => {
  it('are the latest fired first, at most as many as asked, with nothing but what is shown', async () => {
    await runs.reserve(ref('d1'), fired(1, { conversationId: 'conversation-1' }));
    await runs.reserve(ref('d2'), fired(2));
    await runs.reserve(ref('d3'), fired(3));
    await runs.finish(ref('d1'), { status: 'error', error: 'run_failed' });
    expect(await keys(scope(), 2)).toEqual(['d3', 'd2']);
    const [, , oldest] = await runs.recent(scope(), 10);
    expect(oldest).toEqual({
      delivery: { at, key: 'd1' },
      status: 'error',
      firedAt: fired(1).firedAt,
      error: 'run_failed',
      conversationId: 'conversation-1',
    });
    expect(await runs.recent(scope(), 0)).toEqual([]);
  });

  it('say which ones a person stopped, not which ones were cut off', async () => {
    const key = (n: number) => ref(`d${n}`);
    for (const n of [1, 2, 3, 4]) await runs.reserve(key(n), fired(n));
    expect(await runs.abort(key(1), 'stop')).toBe(true);
    await ScheduleRun.updateOne({ deliveryKey: 'd2' }, { $set: { stopRequested: true } });
    await runs.abort(key(4), 'stop');
    for (const n of [1, 2, 3]) await runs.finish(key(n), { status: 'interrupted' });
    await runs.finish(key(4), { status: 'success' });
    await runs.skip(ref('d5'), { ...fired(5), user: owner, status: 'refused', error: 'stopped' });
    const listed = await runs.recent(scope(), 10);
    expect(new Map(listed.map((run) => [run.delivery.key, run.stopped]))).toEqual(
      new Map([
        ['d5', true],
        ['d4', undefined],
        ['d3', undefined],
        ['d2', true],
        ['d1', true],
      ]),
    );
  });

  it('lists a delivery refused before its run began, with why', async () => {
    const written = await runs.skip(ref('refused'), {
      user: owner,
      status: 'refused',
      error: 'provider_missing',
      configRevision: 4,
    });
    expect(written).toMatchObject({ revision: 4 });
    expect(await runs.recent(scope(), 5)).toEqual([
      expect.objectContaining({ status: 'refused', error: 'provider_missing' }),
    ]);
    // The same refusal again is answered from its row; a run that started is never one.
    expect(await runs.skip(ref('refused'), { user: owner, status: 'refused' })).not.toBeNull();
    await runs.reserve(ref('ran'), fired(1));
    expect(await runs.skip(ref('ran'), { user: owner, status: 'refused' })).toBeNull();
  });

  it("are one owner's, of one subscription, in one tenant, and never a schedule's", async () => {
    await runs.reserve(ref('mine'), fired(1));
    await runs.reserve(ref('theirs'), fired(2, { user: other }));
    await runs.reserve(ref('elsewhere', 'sub_b'), fired(3));
    await runs.reserve(ref('tenanted'), fired(4, { tenantId: 'tenant-a' }));
    await ScheduleRun.create({
      scheduleId: 'sub_a',
      scheduledFor: at,
      user: owner,
      firedAt: at,
      status: 'success',
    });
    expect(await keys(scope(), 10)).toEqual(['mine']);
    expect(await keys(scope('sub_a', owner, 'tenant-a'), 10)).toEqual(['tenanted']);
    expect(await keys(scope('sub_a', other), 10)).toEqual(['theirs']);
    expect(
      await runs.recent({ subject: { kind: 'schedule', id: 'sub_a' }, owner: String(owner) }, 10),
    ).toEqual([]);
  });

  it('are read through the index that holds only subscription rows', async () => {
    const indexes = await ScheduleRun.collection.indexes();
    expect(indexes.find((index) => index.name === 'subscription_recent')).toMatchObject({
      key: { subject: 1, firedAt: -1 },
      partialFilterExpression: { kind: 'subscription' },
    });
  });
});

describe('whether a subscription row can be written', () => {
  afterEach(() => jest.restoreAllMocks());

  it('is true once no index covers every row, and remembered', async () => {
    expect(await runs.recorded()).toBe(true);
    await legacy(true);
    try {
      expect(await runs.recorded()).toBe(true);
    } finally {
      await legacy(false);
    }
  });

  it('is true where only an index earlier releases declared is left, and drops nothing', async () => {
    await legacy(true);
    const drop = jest.spyOn(ScheduleRun.collection, 'dropIndex');
    try {
      expect(await createTriggerRuns(mongoose).recorded()).toBe(true);
      expect(drop).not.toHaveBeenCalled();
      expect((await ScheduleRun.collection.indexes()).map((index) => index.name)).toContain(LEGACY);
    } finally {
      drop.mockRestore();
      await legacy(false);
    }
  });

  it('is false once a write was refused the drop it asked for, and true again once one is made', async () => {
    await legacy(true);
    const record = createTriggerRuns(mongoose);
    const drop = jest
      .spyOn(ScheduleRun.collection, 'dropIndex')
      .mockRejectedValueOnce(Object.assign(new Error('not authorized'), { code: 13 }));
    try {
      expect(await record.reserve(ref('trigger_a'), { user: owner, firedAt: at })).toEqual({
        conflict: 'blocked',
      });
      expect(await record.recorded()).toBe(false);
      drop.mockRestore();
      await legacy(false);
      expect(await record.recorded()).toBe(true);
    } finally {
      drop.mockRestore();
      await legacy(false);
    }
  });

  it('is false while a schedule-only index is not built', async () => {
    await ScheduleRun.collection.dropIndex('active');
    try {
      expect(await createTriggerRuns(mongoose).recorded()).toBe(false);
    } finally {
      await ScheduleRun.createIndexes();
    }
  });
});

describe("posting a subscription run's answer back", () => {
  const target = { item: 'github:pr:7001#42', thread: '3200' };

  it('is claimed once, only after the run ended, and records how it went', async () => {
    await runs.reserve(ref('r1'), fired(1, { conversationId: 'c-1', reply: target }));
    // A run still under way has nothing to post yet.
    expect(await runs.answering(ref('r1'))).toBeNull();
    await runs.finish(ref('r1'), { status: 'success' });
    const claims = await Promise.all([runs.answering(ref('r1')), runs.answering(ref('r1'))]);
    const won = claims.filter((claim) => claim != null);
    expect(won).toEqual([
      {
        reply: expect.objectContaining({ ...target, state: 'sending' }),
        status: 'success',
        conversationId: 'c-1',
        settledAt: expect.any(Date),
      },
    ]);
    await runs.answered(ref('r1'), { state: 'sent' });
    // Sent once, never claimed again, and an outcome written after it is not taken.
    expect(await runs.answering(ref('r1'))).toBeNull();
    await runs.answered(ref('r1'), { state: 'failed', code: 'reply_unavailable' });
    const [shown] = await runs.recent(scope(), 1);
    expect(shown.reply).toEqual({ state: 'sent' });
  });

  it('shows the owner how it went, never where it went', async () => {
    await runs.reserve(ref('r2'), fired(1, { reply: target }));
    await runs.finish(ref('r2'), { status: 'success' });
    await runs.answering(ref('r2'));
    await runs.answered(ref('r2'), { state: 'failed', code: 'reply_forbidden' });
    const [shown] = await runs.recent(scope(), 1);
    expect(shown.reply).toEqual({ state: 'failed', code: 'reply_forbidden' });
    expect(JSON.stringify(shown)).not.toContain('github:pr');
  });

  it('claims nothing for a run whose subscription does not reply', async () => {
    await runs.reserve(ref('r3'), fired(1));
    await runs.finish(ref('r3'), { status: 'success' });
    expect(await runs.answering(ref('r3'))).toBeNull();
    const [shown] = await runs.recent(scope(), 1);
    expect(shown.reply).toBeUndefined();
  });
});

describe('a person asking an item to stop', () => {
  const session = { item: 'linear:session:s-1' };
  const stop = { ...session, subjects: ['sub_a'], cutoff: at.getTime() };

  it("flags the item's running turns in one update, and its own end then says it stopped", async () => {
    await runs.reserve(
      ref('s1'),
      fired(1, { conversationId: 'c-1', jobCreatedAt: at, reply: session }),
    );
    await runs.reserve(ref('s2'), fired(2, { reply: { item: 'linear:session:other' } }));
    await runs.reserve(ref('s3'), fired(3, { stopItem: session.item }));
    await runs.reserve(ref('s4'), fired(4, { stopItem: 'linear:session:other', reply: session }));
    await runs.reserve(ref('s5'), fired(5, { tenantId: 'tenant-a', reply: session }));
    const { running, answered } = await runs.requestStop(stop);
    expect(answered).toBe(false);
    expect(running).toHaveLength(2);
    expect(running).toEqual(
      expect.arrayContaining([
        {
          ref: {
            subject: { kind: 'subscription', id: 'sub_a' },
            delivery: { key: 's1', event: { occurredAt: at.getTime() } },
          },
          owner: String(owner),
          conversationId: 'c-1',
          jobCreatedAt: at,
        },
        { ref: ref('s3'), owner: String(owner) },
      ]),
    );
    // The reply is not held: the run's end claims it once, and learns it was asked to stop.
    await runs.finish(ref('s1'), { status: 'interrupted' });
    expect(await runs.answering(ref('s1'))).toMatchObject({ stopRequested: true });
    expect(await runs.answering(ref('s1'))).toBeNull();
    await expect(ScheduleRun.findOne({ deliveryKey: 's3' }).lean()).resolves.toMatchObject({
      stopRequested: true,
    });
    // Other items and partitions stay untouched, even when their reply points to this item.
    for (const key of ['s2', 's4', 's5']) {
      await runs.finish(ref(key), { status: 'success' });
      expect(await runs.answering(ref(key))).not.toHaveProperty('stopRequested');
    }
  });

  it('says when nothing is running whether the item was already answered', async () => {
    expect(await runs.requestStop({ ...stop, item: 'linear:session:none' })).toEqual({
      running: [],
      answered: false,
    });
    await runs.reserve(ref('d1'), fired(1, { reply: session }));
    await runs.finish(ref('d1'), { status: 'success' });
    await runs.answering(ref('d1'));
    await runs.answered(ref('d1'), { state: 'sent' });
    await runs.reserve(ref('d2'), fired(2, { stopItem: 'linear:session:other', reply: session }));
    await runs.finish(ref('d2'), { status: 'success' });
    expect(await runs.requestStop(stop)).toEqual({ running: [], answered: true });
    expect(await runs.requestStop({ ...stop, tenantId: 'tenant-a' })).toEqual({
      running: [],
      answered: false,
    });
  });
});
