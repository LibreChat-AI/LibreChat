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

describe('stopping the runs answering an item', () => {
  const session = { item: 'linear:session:s-1' };

  it('claims each running turn once, and its own end then posts nothing', async () => {
    await runs.reserve(
      ref('s1'),
      fired(1, { conversationId: 'c-1', jobCreatedAt: at, reply: session }),
    );
    await runs.reserve(ref('s2'), fired(2, { reply: { item: 'linear:session:other' } }));
    await runs.reserve(ref('s3'), fired(3, { reply: session }));
    await runs.finish(ref('s3'), { status: 'success' });
    const [first, second] = await Promise.all([
      runs.stopping(session.item),
      runs.stopping(session.item),
    ]);
    const claimed = [...first, ...second];
    // Only the run still going, of this item, and by one caller.
    expect(claimed).toEqual([
      {
        ref: {
          subject: { kind: 'subscription', id: 'sub_a' },
          delivery: { key: 's1', event: { occurredAt: at.getTime() } },
        },
        owner: String(owner),
        conversationId: 'c-1',
        jobCreatedAt: at,
      },
    ]);
    // Held while the stop is under way: neither its own end nor another stop takes it.
    expect(await runs.stopping(session.item)).toEqual([]);
    await runs.stopped(claimed[0].ref, 'stopped');
    await runs.finish(ref('s1'), { status: 'interrupted' });
    expect(await runs.answering(ref('s1'))).toBeNull();
    const [shown] = await runs
      .recent(scope(), 3)
      .then((rows) => rows.filter((row) => row.delivery.key === 's1'));
    expect(shown.reply).toEqual({ state: 'sent', code: 'stopped' });
  });
});

describe('a stop that could not end its run', () => {
  it("hands the reply back, to the run's own end and to a later stop", async () => {
    const session = { item: 'linear:session:s-2' };
    await runs.reserve(ref('r1'), fired(1, { reply: session }));
    const [claimed] = await runs.stopping(session.item);
    await runs.stopped(claimed.ref, 'released');
    // A later stop claims it again.
    const [again] = await runs.stopping(session.item);
    expect(again.ref.delivery.key).toBe('r1');
    await runs.stopped(again.ref, 'released');
    // And the run's own end posts its reply.
    await runs.finish(ref('r1'), { status: 'success' });
    expect(await runs.answering(ref('r1'))).toMatchObject({ status: 'success' });
  });
});

describe('a stop released after its run already ended', () => {
  it('puts the run back for the sweep, whose accounting posts its reply', async () => {
    const session = { item: 'linear:session:s-3' };
    await runs.reserve(ref('e1'), fired(1, { reply: session }));
    const [claimed] = await runs.stopping(session.item);
    // The run ends, and is accounted for, while the stop holds its reply.
    await runs.finish(ref('e1'), { status: 'success' });
    expect(await runs.answering(ref('e1'))).toBeNull();
    await runs.settled(ref('e1'));
    await runs.stopped(claimed.ref, 'released');
    const swept = await runs.stranded('subscription', new Date(Date.now() + 60_000), 10);
    expect(swept.map(({ ref: found }) => found.delivery.key)).toContain('e1');
    expect(await runs.answering(ref('e1'))).toMatchObject({ status: 'success' });
  });
});
