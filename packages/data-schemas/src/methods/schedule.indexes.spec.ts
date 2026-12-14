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
  jest.mocked(logger.warn).mockClear();
  jest.mocked(logger.info).mockClear();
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

/** An error the server answers a drop with. */
const refused = (code: number): Error =>
  Object.assign(new Error(`refused with code ${code}`), { code });

/**
 * A schedule's second running row, raised straight at the collection: the index the server
 * names for the overlap, which is all a replica on an earlier release reads it by.
 */
async function overlapRaisedBy(): Promise<{ keyPattern?: Record<string, number>; name?: string }> {
  await ScheduleRun.collection.insertOne({
    scheduleId: 'sched_x',
    scheduledFor: at,
    status: 'started',
  });
  try {
    await ScheduleRun.collection.insertOne({
      scheduleId: 'sched_x',
      scheduledFor: minutes(1),
      status: 'started',
    });
  } catch (error) {
    const { keyPattern, errmsg } = error as {
      keyPattern?: Record<string, number>;
      errmsg?: string;
    };
    return { keyPattern, name: /\bindex:\s+(\S+)/.exec(errmsg ?? '')?.[1] };
  } finally {
    await ScheduleRun.deleteMany({ scheduleId: 'sched_x' });
  }
  throw new Error('the second running row was written');
}

/** Has a subscription write drop the retired pair, from another process, and clears its row. */
async function opened(): Promise<void> {
  await earlier();
  const opening = await createTriggerRuns(mongoose).reserve(delivery('opening'), fresh());
  expect(opening).toHaveProperty('run');
  await ScheduleRun.deleteMany({});
  jest.mocked(logger.info).mockClear();
}

describe('the run indexes a start leaves', () => {
  it('declares the schedule-only pair, and neither index earlier releases declared', () => {
    expect(declared).toEqual(expect.arrayContaining(['occurrence', 'active']));
    expect(declared.filter((name) => RETIRED_NAMES.includes(name))).toEqual([]);
  });

  it('keeps both where an earlier release built them, and asks for no drop', async () => {
    await ScheduleRun.collection.dropIndexes();
    await earlier();
    const drop = jest.spyOn(ScheduleRun.collection, 'dropIndex');

    await schedules.ensureScheduleIndexes();
    await schedules.ensureScheduleIndexes();

    expect(drop).not.toHaveBeenCalled();
    expect(await names()).toEqual([...declared, ...RETIRED_NAMES].sort());
  });

  it('leaves an overlap named by the index a replica on an earlier release reads it by', async () => {
    // The order an upgraded deployment has them in: the earlier pair, then the schedule-only one.
    await ScheduleRun.collection.dropIndexes();
    await earlier();
    await schedules.ensureScheduleIndexes();

    expect(await overlapRaisedBy()).toEqual({
      keyPattern: { scheduleId: 1 },
      name: 'scheduleId_1',
    });
  });

  it('cannot give that name back once the pair is dropped: a rebuilt pair is named second', async () => {
    await earlier();

    expect(await overlapRaisedBy()).toEqual({
      keyPattern: { scheduleId: 1, status: 1 },
      name: 'active',
    });
  });
});

describe("a subscription's first write", () => {
  it('drops both where an earlier release left all four, keeps every other index, and writes', async () => {
    await earlier();
    expect(await names()).toEqual([...declared, ...RETIRED_NAMES].sort());

    expect(await runs.reserve(delivery('trigger_a'), fresh())).toHaveProperty('run');

    expect(await names()).toEqual(declared);
    for (const name of RETIRED_NAMES) {
      expect(logger.info).toHaveBeenCalledWith(
        `[events] dropped run index ${name}, which earlier releases declared`,
      );
    }
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each(RETIRED)('drops $name where it is the only one left', async (index) => {
    await earlier([index]);

    expect(await runs.reserve(delivery('trigger_a'), fresh())).toHaveProperty('run');

    expect(await names()).toEqual(declared);
  });

  it('drops them for a skip as for a run', async () => {
    await earlier();

    expect(
      await runs.skip(delivery('trigger_a'), { user: owner, status: 'skipped_cap' }),
    ).toHaveProperty('firedAt');

    expect(await names()).toEqual(declared);
  });

  it("drops nothing for a schedule's write", async () => {
    await earlier();

    expect(await runs.reserve(occurrence('sched_a'), fresh())).toHaveProperty('run');

    expect(await names()).toEqual([...declared, ...RETIRED_NAMES].sort());
  });

  it('asks for no drop where neither is left, and lists the indexes once', async () => {
    const drop = jest.spyOn(ScheduleRun.collection, 'dropIndex');
    const list = jest.spyOn(ScheduleRun, 'listIndexes');

    for (const key of ['trigger_a', 'trigger_b', 'trigger_c']) {
      expect(await runs.reserve(delivery(key), fresh(key))).toHaveProperty('run');
    }

    expect(drop).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('drops nothing while the schedule-only pair is not built: each rule keeps its index', async () => {
    await ScheduleRun.collection.dropIndexes();
    await earlier();
    const drop = jest.spyOn(ScheduleRun.collection, 'dropIndex');

    expect(await runs.reserve(delivery('trigger_a'), fresh())).toEqual({ conflict: 'blocked' });

    expect(drop).not.toHaveBeenCalled();
    expect((await names()).filter((name) => RETIRED_NAMES.includes(name))).toEqual(
      [...RETIRED_NAMES].sort(),
    );
  });

  it('shares one check among the writes of a process that arrive together', async () => {
    await earlier();
    const drop = jest.spyOn(ScheduleRun.collection, 'dropIndex');

    const answers = await Promise.all(
      Array.from({ length: 6 }, (_, n) => runs.reserve(delivery(`trigger_${n}`), fresh(`c${n}`))),
    );

    expect(tally(answers)).toEqual({ run: 6 });
    expect(drop.mock.calls.map(([name]) => name)).toEqual(RETIRED_NAMES);
  });

  it('holds when several replicas write at once', async () => {
    await earlier();

    const answers = await Promise.all(
      Array.from({ length: 6 }, (_, n) =>
        createTriggerRuns(mongoose).reserve(delivery(`trigger_${n}`), fresh(`c${n}`)),
      ),
    );

    expect(tally(answers)).toEqual({ run: 6 });
    expect(logger.error).not.toHaveBeenCalled();
    expect(await names()).toEqual(declared);
  });

  it('treats an index a peer dropped first as dropped', async () => {
    await earlier();
    const stale = await ScheduleRun.listIndexes();
    for (const name of RETIRED_NAMES) {
      await ScheduleRun.collection.dropIndex(name);
    }
    jest.spyOn(ScheduleRun, 'listIndexes').mockResolvedValueOnce(stale);
    const drop = jest.spyOn(ScheduleRun.collection, 'dropIndex');

    expect(await runs.reserve(delivery('trigger_a'), fresh())).toHaveProperty('run');

    expect(drop.mock.calls.map(([name]) => name)).toEqual(RETIRED_NAMES);
    expect(await names()).toEqual(declared);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each([{ code: 27 }, { codeName: 'IndexNotFound' }])(
    'accepts the legacy missing-index response %j',
    async (response) => {
      jest
        .spyOn(ScheduleRun, 'listIndexes')
        .mockResolvedValueOnce([...(await ScheduleRun.listIndexes()), ...RETIRED]);
      jest
        .spyOn(ScheduleRun.collection, 'dropIndex')
        .mockRejectedValue(
          new mongoose.mongo.MongoServerError({ message: 'index not found', ...response }),
        );

      expect(await runs.reserve(delivery('trigger_a'), fresh())).toHaveProperty('run');
      expect(logger.error).not.toHaveBeenCalled();
    },
  );

  it('answers blocked when a drop is refused, names the index by code alone, and schedules run on', async () => {
    await earlier();
    jest
      .spyOn(ScheduleRun.collection, 'dropIndex')
      .mockRejectedValue(Object.assign(refused(13), { errmsg: 'not authorized on private_db' }));

    expect(await runs.reserve(delivery('trigger_a'), fresh())).toEqual({ conflict: 'blocked' });

    expect(jest.mocked(logger.error).mock.calls).toEqual([
      [
        '[events] run index scheduleId_1_scheduledFor_1 was not dropped (code 13): event subscription runs are refused until it is',
      ],
    ]);
    expect(await ScheduleRun.countDocuments({})).toBe(0);
    expect(await runs.reserve(occurrence('sched_a'), fresh())).toHaveProperty('run');
  });

  it('asks again after a refusal only once the wait is out, then writes', async () => {
    await earlier();
    let now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const drop = jest.spyOn(ScheduleRun.collection, 'dropIndex').mockRejectedValueOnce(refused(6));

    expect(await runs.reserve(delivery('trigger_a'), fresh())).toEqual({ conflict: 'blocked' });
    now += 59_000;
    expect(await runs.reserve(delivery('trigger_a'), fresh())).toEqual({ conflict: 'blocked' });
    expect(drop).toHaveBeenCalledTimes(1);

    now += 1_000;
    expect(await runs.reserve(delivery('trigger_a'), fresh())).toHaveProperty('run');
    expect(drop).toHaveBeenCalledTimes(3);
    expect(await names()).toEqual(declared);
  });
});

describe('while the indexes earlier releases declared stand beside the schedule-only pair', () => {
  beforeEach(async () => {
    // The order an upgraded deployment has them in: the earlier pair, then the schedule-only one.
    await ScheduleRun.collection.dropIndexes();
    await earlier();
    await ScheduleRun.createIndexes();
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

describe('once a subscription write has dropped the indexes earlier releases declared', () => {
  beforeEach(opened);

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
  beforeEach(opened);

  it('drops them again at the next write, in a process that had not yet written one', async () => {
    await earlier();

    expect(await runs.reserve(delivery('trigger_a'), fresh())).toHaveProperty('run');
    expect(
      await runs.skip(delivery('trigger_b'), { user: owner, status: 'skipped_cap' }),
    ).toHaveProperty('firedAt');

    expect(await names()).toEqual(declared);
    expect(await ScheduleRun.countDocuments({})).toBe(2);
  });

  it('drops them again and writes, in a process that had, without a restart', async () => {
    expect(await runs.reserve(delivery('trigger_a'), fresh())).toHaveProperty('run');
    await earlier();
    const drop = jest.spyOn(ScheduleRun.collection, 'dropIndex');

    // Shares the first row's event time, and is a second running row with no `scheduleId`.
    expect(await runs.reserve(delivery('trigger_b'), fresh('conversation-b'))).toHaveProperty(
      'run',
    );
    // Another event time, the first two still running.
    expect(await runs.reserve(delivery('trigger_c', minutes(1)), fresh('c'))).toHaveProperty('run');

    expect(drop.mock.calls.map(([name]) => name)).toEqual(RETIRED_NAMES);
    expect(await names()).toEqual(declared);
    expect(await ScheduleRun.countDocuments({ kind: 'subscription', status: 'started' })).toBe(3);
  });

  it('says a replica on an earlier release built them again when one process drops them twice', async () => {
    await earlier();
    expect(await runs.reserve(delivery('trigger_a'), fresh())).toHaveProperty('run');
    expect(logger.warn).not.toHaveBeenCalled();
    await earlier();

    expect(await runs.reserve(delivery('trigger_b'), fresh('conversation-b'))).toHaveProperty(
      'run',
    );

    expect(jest.mocked(logger.warn).mock.calls).toEqual(
      RETIRED_NAMES.map((name) => [
        `[events] run index ${name} was built again by a replica on an earlier release and dropped again: finish upgrading every replica`,
      ]),
    );
  });

  it('answers blocked, in a process that had written, when the drop is refused this time', async () => {
    expect(await runs.reserve(delivery('trigger_a'), fresh())).toHaveProperty('run');
    await earlier();
    jest.spyOn(ScheduleRun.collection, 'dropIndex').mockRejectedValue(refused(13));

    expect(await runs.reserve(delivery('trigger_b'), fresh('conversation-b'))).toEqual({
      conflict: 'blocked',
    });
    expect(await runs.skip(delivery('trigger_c'), { user: owner, status: 'skipped_cap' })).toEqual({
      conflict: 'blocked',
    });
    expect(await ScheduleRun.countDocuments({})).toBe(1);
  });

  it('answers blocked when the pair is built again between its drop and the second write', async () => {
    expect(await runs.reserve(delivery('trigger_a'), fresh())).toHaveProperty('run');
    await earlier();
    const drop = ScheduleRun.collection.dropIndex.bind(ScheduleRun.collection);
    let drops = 0;
    jest.spyOn(ScheduleRun.collection, 'dropIndex').mockImplementation(async (name) => {
      const answer = await drop(name);
      // The earlier release's restart lands again just after both are gone.
      if (++drops === RETIRED.length) await earlier();
      return answer;
    });

    expect(await runs.reserve(delivery('trigger_b'), fresh('conversation-b'))).toEqual({
      conflict: 'blocked',
    });
    expect(await ScheduleRun.countDocuments({})).toBe(1);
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

  it('leaves that replica unable to rebuild them over two subscription rows they hold as one', async () => {
    await runs.reserve(delivery('trigger_a'), fresh());
    await runs.reserve(delivery('trigger_b'), fresh('conversation-b'));

    for (const index of RETIRED) {
      await expect(earlier([index])).rejects.toMatchObject({ code: 11000 });
    }
    expect(await names()).toEqual(declared);
  });
});
