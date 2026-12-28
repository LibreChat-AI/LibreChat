import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { ISchedule, IScheduleRun } from '~/types/schedule';
import type { ScheduleMethods } from './schedule';
import { createScheduleMethods } from './schedule';
import { createModels } from '../models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let server: MongoMemoryServer;
let methods: ScheduleMethods;

const user = new mongoose.Types.ObjectId();
const due = new Date(Date.UTC(2026, 11, 1, 9));
const next = new Date(Date.UTC(2026, 11, 2, 9));
const missed = { scheduledFor: due, reason: 'not_started' as const, revision: 0 };

const Schedule = () => mongoose.models.Schedule;
const ScheduleRun = () => mongoose.models.ScheduleRun;

async function seed(overrides: Record<string, unknown> = {}): Promise<void> {
  await Schedule().collection.insertOne({
    id: 'sched-1',
    user,
    name: 'Digest',
    prompt: 'Summarize',
    agent_id: 'agent-1',
    cadence: { frequency: 'daily', hour: 9, minute: 0 },
    timezone: 'UTC',
    target: 'new',
    enabled: true,
    claimToken: 'ct-1',
    nextRunAt: due,
    configRevision: 0,
    runCount: 4,
    failureCount: 2,
    balanceSkipCount: 1,
    ...overrides,
  });
}

const stored = () => Schedule().findOne({ id: 'sched-1' }).lean<ISchedule>();
const rows = () => ScheduleRun().find({ scheduleId: 'sched-1' }).lean<IScheduleRun[]>();
const move = () => methods.advanceSchedule('sched-1', next, due, 'ct-1', missed);

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  methods = createScheduleMethods(mongoose);
  await methods.ensureScheduleIndexes();
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  await Promise.all([Schedule().deleteMany({}), ScheduleRun().deleteMany({})]);
});

describe('a fired occurrence that nothing took in time', () => {
  const settle = async (overrides: Record<string, unknown> = {}) => {
    await seed(overrides);
    /** Moved on by the fire, and with no run left where it runs once. */
    const last = overrides.cadence != null;
    await Schedule().collection.updateOne(
      { id: 'sched-1' },
      last ? { $unset: { nextRunAt: 1 } } : { $set: { nextRunAt: next } },
    );
    await ScheduleRun().collection.insertOne({
      scheduleId: 'sched-1',
      user,
      scheduledFor: due,
      firedAt: due,
      status: 'started',
      conversationId: 'reserved',
      configRevision: 0,
    });
    await methods.recordRunOutcome({
      scheduleId: 'sched-1',
      scheduledFor: due,
      status: 'missed',
      error: 'not_started',
      clearConversationId: true,
      autoDisableAfterFailures: 1,
    });
    const [run] = await rows();
    expect(run).toMatchObject({ status: 'missed', error: 'not_started', bookkept: true });
    expect(run.conversationId).toBeUndefined();
    return stored();
  };

  it('is a missed run and no failure of the schedule', async () => {
    expect(await settle()).toMatchObject({
      enabled: true,
      failureCount: 2,
      runCount: 4,
      lastRun: { status: 'missed', error: 'not_started' },
    });
  });

  it('ends a schedule that runs once as missed', async () => {
    const once = await settle({
      cadence: { frequency: 'cron', expression: '0 9 1 12 *', at: due },
    });
    expect(once).toMatchObject({ enabled: false, disabledReason: 'missed', failureCount: 2 });
    expect(once?.finishedAt).toEqual(expect.any(Date));
  });
});

describe('a missed occurrence', () => {
  it('is kept by the write that moves the schedule on, then recorded once', async () => {
    await seed();
    expect(await move()).toBe(true);
    expect(await methods.getSchedulesWithPendingMissed(10)).toEqual(['sched-1']);

    await Promise.all([
      methods.recordPendingMissed('sched-1'),
      methods.recordPendingMissed('sched-1'),
    ]);

    expect(await rows()).toEqual([
      expect.objectContaining({
        status: 'missed',
        error: 'not_started',
        scheduledFor: due,
        firedAt: due,
        settledAt: expect.any(Date),
      }),
    ]);
    const schedule = await stored();
    expect(schedule?.nextRunAt).toEqual(next);
    expect(schedule?.lastRun).toEqual(
      expect.objectContaining({ status: 'missed', error: 'not_started', firedAt: due }),
    );
    // Nothing ran: no streak moves, so it cannot turn the schedule off or clear a failure.
    expect(schedule).toEqual(
      expect.objectContaining({
        enabled: true,
        runCount: 4,
        failureCount: 2,
        balanceSkipCount: 1,
      }),
    );
    expect(await methods.getSchedulesWithPendingMissed(10)).toEqual([]);
    expect(await methods.getUnbookkeptRuns(new Date(), 10)).toEqual([]);
  });

  it('is shown in the history the owner reads', async () => {
    await seed();
    await move();
    await methods.recordPendingMissed('sched-1');

    const [run] = await methods.listScheduleRunHistory(user, { limit: 5 });
    expect(run).toEqual(expect.objectContaining({ status: 'missed', error: 'not_started' }));
  });

  it('is not recorded over an occurrence that did run', async () => {
    await seed();
    await ScheduleRun().collection.insertOne({
      scheduleId: 'sched-1',
      user,
      scheduledFor: due,
      firedAt: due,
      status: 'success',
    });
    await move();
    await methods.recordPendingMissed('sched-1');

    expect((await rows()).map((run) => run.status)).toEqual(['success']);
    expect((await stored())?.lastRun).toBeUndefined();
    expect(await methods.getSchedulesWithPendingMissed(10)).toEqual([]);
  });

  it('is left for later when its row cannot be written, with the schedule already moved', async () => {
    await seed();
    await move();
    const create = jest
      .spyOn(ScheduleRun(), 'create')
      .mockRejectedValueOnce(new Error('write failed') as never);

    await expect(methods.recordPendingMissed('sched-1')).rejects.toThrow('write failed');
    expect((await stored())?.nextRunAt).toEqual(next);
    create.mockRestore();

    await methods.recordPendingMissed('sched-1');
    expect(await rows()).toHaveLength(1);
  });

  it('is not added by a claim the owner has since edited', async () => {
    await seed({ claimToken: 'ct-2' });

    expect(await move()).toBe(false);
    expect((await stored())?.pendingMissed).toBeUndefined();
  });

  it('is not recorded for a schedule being deleted', async () => {
    await seed();
    await move();
    await Schedule().updateOne({ id: 'sched-1' }, { $set: { deleting: true } });
    await methods.recordPendingMissed('sched-1');

    expect(await rows()).toEqual([]);
    expect(await methods.getSchedulesWithPendingMissed(10)).toEqual([]);
  });
});

describe('markCapacityFull', () => {
  const at = new Date(Date.UTC(2026, 11, 1, 9, 1));

  const since = new Date(at.getTime() - 90_000);

  it('notes the schedules that are due and on, or only those named', async () => {
    await seed();
    await seed({ id: 'sched-2', slot: 1 });
    await seed({ id: 'later', nextRunAt: next, slot: 2 });
    await seed({ id: 'off', enabled: false, slot: 3 });
    const noted = async () =>
      (await Schedule().find({ capacityFullAt: at }).lean<ISchedule[]>()).map((s) => s.id).sort();

    await methods.markCapacityFull(at, since, ['sched-2']);
    expect(await noted()).toEqual(['sched-2']);

    await methods.markCapacityFull(at, since);
    expect(await noted()).toEqual(['sched-1', 'sched-2']);
  });

  it('extends a stretch of waiting until a sighting is too old, then keeps it and begins another', async () => {
    await seed();
    const after = (ms: number) => new Date(at.getTime() + ms);
    const note = (ms: number) => methods.markCapacityFull(after(ms), after(ms - 90_000));
    const first = { from: at, to: after(60_000) };
    const second = { from: after(600_000), to: after(600_000) };

    await note(0);
    await note(60_000);
    expect(await stored()).toMatchObject({ capacityWaits: [first], capacityFullAt: first.to });

    await note(600_000);
    expect(await stored()).toMatchObject({
      capacityWaits: [first, second],
      capacityFullAt: second.to,
    });

    // A slower server reports an earlier sighting.
    await note(590_000);
    expect(await stored()).toMatchObject({
      capacityWaits: [first, second],
      capacityFullAt: second.to,
    });
  });
});
