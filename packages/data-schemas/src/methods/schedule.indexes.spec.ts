import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Model } from 'mongoose';
import type { IScheduleRun, IScheduleRunDocument } from '~/types/schedule';
import type { RecordedRunRef, ScheduleRunRef } from '~/types/triggerRun';
import type { ScheduleMethods } from './schedule';
import type { TriggerRuns } from './triggerRun';
import { createScheduleMethods } from './schedule';
import { createTriggerRuns } from './triggerRun';
import { createModels } from '../models';
import logger from '~/config/winston';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const DB_SETUP_TIMEOUT_MS = 60_000;

let server: MongoMemoryServer;
let ScheduleRun: Model<IScheduleRunDocument>;
let schedules: ScheduleMethods;
let runs: TriggerRuns;
/** Every index the schema declares on a run, by name. */
let declared: string[];

type Retired = {
  key: Record<string, 1>;
  name: string;
  unique: true;
  partialFilterExpression?: Record<string, string>;
};

/** The two indexes earlier releases declared, as a replica still on one of them builds them. */
const RETIRED: Retired[] = [
  { key: { scheduleId: 1, scheduledFor: 1 }, name: 'scheduleId_1_scheduledFor_1', unique: true },
  {
    key: { scheduleId: 1 },
    name: 'scheduleId_1',
    unique: true,
    partialFilterExpression: { status: 'started' },
  },
];
const RETIRED_NAMES = RETIRED.map(({ name }) => name);

/** What a replica on an earlier release does to the collection when it starts. */
async function earlier(indexes: Retired[] = RETIRED): Promise<void> {
  for (const { key, ...options } of indexes) {
    await ScheduleRun.collection.createIndex(key, options);
  }
}

const names = async (): Promise<string[]> =>
  (await ScheduleRun.collection.indexes()).map((index) => String(index.name)).sort();

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  ScheduleRun = mongoose.models.ScheduleRun as Model<IScheduleRunDocument>;
  await ScheduleRun.init();
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  jest.mocked(logger.error).mockClear();
  await ScheduleRun.deleteMany({});
  await ScheduleRun.collection.dropIndexes();
  await ScheduleRun.createIndexes();
  declared = await names();
  // Built for each test, so each test also covers how they are put together.
  schedules = createScheduleMethods(mongoose);
  runs = createTriggerRuns(mongoose);
});

afterEach(() => {
  jest.restoreAllMocks();
});

const owner = new mongoose.Types.ObjectId();
const at = new Date('2026-11-29T08:00:00.000Z');
const minutes = (n: number): Date => new Date(at.getTime() + n * 60_000);

/** One occurrence of a schedule. */
const occurrence = (id: string, when: Date = at): ScheduleRunRef => ({
  subject: { kind: 'schedule', id },
  delivery: { event: { occurredAt: when.getTime() } },
});

/** One delivery to a subscription: found by its key, with the time of the event it carried. */
const delivery = (key: string, when: Date = at): RecordedRunRef => ({
  subject: { kind: 'subscription', id: 'sub_a' },
  delivery: { key, event: { occurredAt: when.getTime() } },
});

/** What a caller hands a starting run: nothing that names the row. */
const fresh = (conversationId = 'conversation-a'): Partial<IScheduleRun> => ({
  user: owner,
  firedAt: at,
  conversationId,
});

/** How many of the answers each kind was: a run, or the conflict named. */
function tally(answers: Array<object>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const answer of answers) {
    const kind = 'conflict' in answer ? String(answer.conflict) : 'run';
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
}

describe('the run indexes a start leaves', () => {
  it('declares the schedule-only pair, and neither index earlier releases declared', () => {
    expect(declared).toEqual(expect.arrayContaining(['occurrence', 'active']));
    expect(declared.filter((name) => RETIRED_NAMES.includes(name))).toEqual([]);
  });

  it('drops both where an earlier release left all four, and keeps every other index', async () => {
    await earlier();
    expect(await names()).toEqual([...declared, ...RETIRED_NAMES].sort());

    await schedules.ensureScheduleIndexes();

    expect(await names()).toEqual(declared);
  });

  it.each(RETIRED)('drops $name where it is the only one left', async (index) => {
    await earlier([index]);

    await schedules.ensureScheduleIndexes();

    expect(await names()).toEqual(declared);
  });

  it('asks for no drop where neither is left, however often it runs', async () => {
    const drop = jest.spyOn(ScheduleRun.collection, 'dropIndex');

    await schedules.ensureScheduleIndexes();
    await schedules.ensureScheduleIndexes();

    expect(drop).not.toHaveBeenCalled();
    expect(await names()).toEqual(declared);
  });

  it('builds the schedule-only pair before it drops, from a collection that has only the old one', async () => {
    await ScheduleRun.collection.dropIndexes();
    await earlier();
    const order: string[] = [];
    const build = ScheduleRun.createIndexes.bind(ScheduleRun);
    jest.spyOn(ScheduleRun, 'createIndexes').mockImplementation(async () => {
      await build();
      order.push('build');
    });
    const drop = ScheduleRun.collection.dropIndex.bind(ScheduleRun.collection);
    jest.spyOn(ScheduleRun.collection, 'dropIndex').mockImplementation(async (name) => {
      order.push(`drop ${String(name)}`);
      return drop(name);
    });

    await schedules.ensureScheduleIndexes();

    expect(order).toEqual(['build', 'drop scheduleId_1_scheduledFor_1', 'drop scheduleId_1']);
    expect(await names()).toEqual(declared);
  });

  it('drops nothing when the build fails: each rule keeps the index that held it', async () => {
    await earlier();
    jest.spyOn(ScheduleRun, 'createIndexes').mockRejectedValue(new Error('build refused'));

    await expect(schedules.ensureScheduleIndexes()).rejects.toThrow('build refused');

    expect(await names()).toEqual([...declared, ...RETIRED_NAMES].sort());
  });

  it('takes an index a peer dropped first as dropped: the server answers code 27', async () => {
    await expect(ScheduleRun.collection.dropIndex('scheduleId_1')).rejects.toMatchObject({
      code: 27,
    });
    // The listing a replica read just before its peer's drop landed.
    const stale = [...(await ScheduleRun.listIndexes()), ...RETIRED];
    jest.spyOn(ScheduleRun, 'listIndexes').mockResolvedValueOnce(stale as never);
    const drop = jest.spyOn(ScheduleRun.collection, 'dropIndex');

    await schedules.ensureScheduleIndexes();

    expect(drop.mock.calls.map(([name]) => name)).toEqual(RETIRED_NAMES);
    expect(logger.error).not.toHaveBeenCalled();
    expect(await names()).toEqual(declared);
  });

  it('holds when several replicas start at once', async () => {
    await earlier();

    await Promise.all(
      Array.from({ length: 6 }, () => createScheduleMethods(mongoose).ensureScheduleIndexes()),
    );

    expect(logger.error).not.toHaveBeenCalled();
    expect(await names()).toEqual(declared);
  });

  it('tries a drop again after a failure that passes', async () => {
    await earlier();
    const drop = jest
      .spyOn(ScheduleRun.collection, 'dropIndex')
      .mockRejectedValueOnce(new Error('read ECONNRESET'));

    await schedules.ensureScheduleIndexes();

    expect(drop).toHaveBeenCalledTimes(3);
    expect(await names()).toEqual(declared);
  });

  it('starts all the same when a drop is refused, and says which index is left', async () => {
    await earlier();
    const refused = Object.assign(new Error('not authorized on test to execute dropIndexes'), {
      code: 13,
    });
    jest.spyOn(ScheduleRun.collection, 'dropIndex').mockRejectedValue(refused);

    await expect(schedules.ensureScheduleIndexes()).resolves.toBeUndefined();

    for (const name of RETIRED_NAMES) {
      expect(logger.error).toHaveBeenCalledWith(
        `[schedules] run index ${name} was not dropped (code 13): event subscription runs are refused until it is`,
      );
    }
    expect(await names()).toEqual([...declared, ...RETIRED_NAMES].sort());
    // Schedules run on: their rules are held by the schedule-only indexes either way.
    expect(await runs.reserve(occurrence('sched_a'), fresh())).toHaveProperty('run');
    expect(await runs.reserve(delivery('trigger_a'), fresh())).toEqual({ conflict: 'blocked' });
  });
});

describe('where the drop is refused on a collection an earlier release indexed first', () => {
  beforeEach(async () => {
    // The order an upgraded deployment has them in: the earlier pair, then the schedule-only one.
    await ScheduleRun.collection.dropIndexes();
    await earlier();
    await ScheduleRun.createIndexes();
    jest
      .spyOn(ScheduleRun.collection, 'dropIndex')
      .mockRejectedValue(Object.assign(new Error('not authorized'), { code: 13 }));
    await schedules.ensureScheduleIndexes();
  });

  it("reads a schedule's refusals as the rules they are, whichever index raises them", async () => {
    expect(await runs.reserve(occurrence('sched_a'), fresh())).toHaveProperty('run');

    expect(await runs.reserve(occurrence('sched_a'), fresh())).toEqual({
      conflict: 'duplicate',
      existingStatus: 'started',
    });
    expect(await runs.reserve(occurrence('sched_a', minutes(1)), fresh())).toEqual({
      conflict: 'overlap',
    });
    await runs.pause(occurrence('sched_a'), {});
    await runs.reserve(occurrence('sched_a', minutes(1)), fresh());
    expect(await runs.claim(occurrence('sched_a'), 0)).toEqual({ conflict: 'overlap' });
  });
});

describe('once a start has dropped the indexes earlier releases declared', () => {
  beforeEach(async () => {
    await earlier();
    await schedules.ensureScheduleIndexes();
  });

  it("writes a subscription's rows, two that share an event time and are both running among them", async () => {
    expect(await runs.reserve(delivery('trigger_a'), fresh())).toHaveProperty('run');
    expect(await runs.reserve(delivery('trigger_b'), fresh('conversation-b'))).toHaveProperty(
      'run',
    );
    expect(
      await runs.skip(delivery('trigger_c'), { user: owner, status: 'skipped_cap' }),
    ).toHaveProperty('firedAt');

    const rows = await ScheduleRun.find({ kind: 'subscription' }).sort({ deliveryKey: 1 }).lean();
    expect(rows.map((row) => [row.deliveryKey, row.status, row.scheduleId])).toEqual([
      ['trigger_a', 'started', undefined],
      ['trigger_b', 'started', undefined],
      ['trigger_c', 'skipped_cap', undefined],
    ]);
    expect(rows.map((row) => row.scheduledFor?.getTime())).toEqual(rows.map(() => at.getTime()));
  });

  it('still refuses a second delivery of one key', async () => {
    await runs.reserve(delivery('trigger_a'), fresh());

    expect(await runs.reserve(delivery('trigger_a'), fresh())).toEqual({
      conflict: 'duplicate',
      existingStatus: 'started',
    });
    expect(await ScheduleRun.countDocuments({})).toBe(1);
  });

  it('holds a schedule to one row for an occurrence fired twice in one millisecond', async () => {
    expect(await runs.reserve(occurrence('sched_a'), fresh())).toHaveProperty('run');

    expect(await runs.reserve(occurrence('sched_a'), fresh())).toEqual({
      conflict: 'duplicate',
      existingStatus: 'started',
    });
    // Another schedule's occurrence at that millisecond is its own row.
    expect(await runs.reserve(occurrence('sched_b'), fresh('conversation-b'))).toHaveProperty(
      'run',
    );
    expect(await ScheduleRun.countDocuments({})).toBe(2);
  });

  it('lets one of many replicas firing the same occurrence at once write its row', async () => {
    const answers = await Promise.all(
      Array.from({ length: 8 }, () =>
        createTriggerRuns(mongoose).reserve(occurrence('sched_a'), fresh()),
      ),
    );

    expect(tally(answers)).toEqual({ run: 1, duplicate: 7 });
    expect(await ScheduleRun.countDocuments({ scheduleId: 'sched_a' })).toBe(1);
  });

  it('lets one of many occurrences of a schedule starting at once run', async () => {
    const answers = await Promise.all(
      Array.from({ length: 8 }, (_, n) =>
        createTriggerRuns(mongoose).reserve(occurrence('sched_a', minutes(n)), fresh()),
      ),
    );

    expect(tally(answers)).toEqual({ run: 1, overlap: 7 });
    expect(await ScheduleRun.countDocuments({ scheduleId: 'sched_a', status: 'started' })).toBe(1);
  });

  it('refuses a paused run of a schedule its start while another of its runs is under way', async () => {
    await runs.reserve(occurrence('sched_a'), fresh());
    await runs.pause(occurrence('sched_a'), {});
    await runs.reserve(occurrence('sched_a', minutes(1)), fresh());

    expect(await runs.claim(occurrence('sched_a'), 0)).toEqual({ conflict: 'overlap' });
  });
});

describe('while a replica still on an earlier release restarts beside this one', () => {
  beforeEach(async () => {
    await earlier();
    await schedules.ensureScheduleIndexes();
  });

  it('answers blocked in a process that had not yet written a subscription row', async () => {
    await earlier();

    expect(await runs.reserve(delivery('trigger_a'), fresh())).toEqual({ conflict: 'blocked' });
    expect(await runs.skip(delivery('trigger_b'), { user: owner, status: 'skipped_cap' })).toEqual({
      conflict: 'blocked',
    });
    expect(await ScheduleRun.countDocuments({})).toBe(0);
  });

  it('throws, in a process that had, for the rows the rebuilt indexes hold as nulls', async () => {
    expect(await runs.reserve(delivery('trigger_a'), fresh())).toHaveProperty('run');
    await earlier();

    // Shares the first row's event time, and is a second running row with no `scheduleId`.
    await expect(runs.reserve(delivery('trigger_b'), fresh())).rejects.toMatchObject({
      code: 11000,
    });
    // Another event time, the first still running: the one-started-run index alone.
    await expect(runs.reserve(delivery('trigger_c', minutes(1)), fresh())).rejects.toMatchObject({
      code: 11000,
      keyPattern: { scheduleId: 1 },
    });
    // A skip that collides is not recorded, and answers as one that found another row.
    expect(
      await runs.skip(delivery('trigger_d'), { user: owner, status: 'skipped_cap' }),
    ).toBeNull();
    expect(await ScheduleRun.countDocuments({})).toBe(1);

    // A row neither rebuilt index holds against another is still written.
    await runs.finish(delivery('trigger_a'), { status: 'success' });
    expect(await runs.reserve(delivery('trigger_c', minutes(1)), fresh())).toHaveProperty('run');
  });

  it("still reads a schedule's refusals as the rules they are", async () => {
    await earlier();
    expect(await runs.reserve(occurrence('sched_a'), fresh())).toHaveProperty('run');

    expect(await runs.reserve(occurrence('sched_a'), fresh())).toEqual({
      conflict: 'duplicate',
      existingStatus: 'started',
    });
    expect(await runs.reserve(occurrence('sched_a', minutes(1)), fresh())).toEqual({
      conflict: 'overlap',
    });
    expect(await ScheduleRun.countDocuments({})).toBe(1);
  });

  it('drops them again at the next start, and a process that was blocked then writes', async () => {
    await earlier();
    expect(await runs.reserve(delivery('trigger_a'), fresh())).toEqual({ conflict: 'blocked' });

    await createScheduleMethods(mongoose).ensureScheduleIndexes();

    expect(await names()).toEqual(declared);
    expect(await runs.reserve(delivery('trigger_a'), fresh())).toHaveProperty('run');
  });

  it('leaves that replica unable to rebuild them over two subscription rows they hold as one', async () => {
    await runs.reserve(delivery('trigger_a'), fresh());
    await runs.reserve(delivery('trigger_b'), fresh('conversation-b'));

    for (const index of RETIRED) {
      await expect(earlier([index])).rejects.toMatchObject({ code: 11000 });
    }
    expect(await names()).toEqual(declared);
  });
});
