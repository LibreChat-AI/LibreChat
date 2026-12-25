import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { ScheduleMethods } from './schedule';
import { tenantStorage } from '~/config/tenantContext';
import { createScheduleMethods } from './schedule';
import { createModels } from '../models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let server: MongoMemoryServer;
let schedules: ScheduleMethods;

const owner = new mongoose.Types.ObjectId();
const other = new mongoose.Types.ObjectId();
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 9, minute));

/** Writes run rows as the engine leaves them, bypassing the methods under test. */
async function seed(
  rows: Array<{
    user: mongoose.Types.ObjectId;
    minute: number;
    tenantId?: string;
    fired?: boolean;
    kind?: string;
    scheduleId?: string;
  }>,
): Promise<void> {
  await mongoose.models.ScheduleRun.collection.insertMany(
    rows.map((row, index) => ({
      ...(row.scheduleId !== undefined
        ? { scheduleId: row.scheduleId }
        : row.kind == null && { scheduleId: `sched-${index}` }),
      ...(row.kind != null && { kind: row.kind }),
      user: row.user,
      ...(row.tenantId != null && { tenantId: row.tenantId }),
      scheduledFor: at(row.minute),
      ...(row.fired !== false && { firedAt: at(row.minute) }),
      status: 'success',
      conversationId: `convo-${index}`,
    })),
  );
}

const read = (
  tenantId: string | undefined,
  page: Parameters<ScheduleMethods['listScheduleRunHistory']>[1],
  user = owner,
) =>
  tenantId == null
    ? schedules.listScheduleRunHistory(user, page)
    : tenantStorage.run({ tenantId }, () => schedules.listScheduleRunHistory(user, page));

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  schedules = createScheduleMethods(mongoose);
  await schedules.ensureScheduleIndexes();
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  await mongoose.models.ScheduleRun.deleteMany({});
});

it('serves a page without tenants from the index alone', async () => {
  await seed([{ user: owner, minute: 1 }]);
  const { queryPlanner } = (await mongoose.models.ScheduleRun.find({
    user: owner,
    firedAt: { $ne: null },
  })
    .sort({ firedAt: -1, _id: -1 })
    .explain('queryPlanner')) as unknown as { queryPlanner: { winningPlan: unknown } };
  expect(JSON.stringify(queryPlanner.winningPlan)).not.toContain('"stage":"SORT"');
});

describe('listScheduleRunHistory', () => {
  it("lists only the owner's fired schedule runs, newest first", async () => {
    await seed([
      { user: owner, minute: 1 },
      { user: owner, minute: 3 },
      { user: other, minute: 2 },
      { user: owner, minute: 4, fired: false },
      { user: owner, minute: 5, kind: 'subscription', scheduleId: undefined },
    ]);
    const runs = await read(undefined, { limit: 10 });
    expect(runs.map((run) => run.firedAt?.toISOString())).toEqual([
      at(3).toISOString(),
      at(1).toISOString(),
    ]);
    expect(runs.every((run) => String(run.scheduleId).startsWith('sched-'))).toBe(true);
  });

  it('pages by fire time and id without skipping or repeating a run', async () => {
    // Two runs share a fire time, so only the id tells their order apart.
    await seed([
      { user: owner, minute: 1 },
      { user: owner, minute: 2 },
      { user: owner, minute: 2 },
      { user: owner, minute: 3 },
      { user: owner, minute: 4 },
    ]);
    const seen: string[] = [];
    let before: { firedAt: Date; id: string } | undefined;
    for (let page = 0; page < 5; page++) {
      const runs = await read(undefined, { limit: 2, ...(before != null && { before }) });
      if (runs.length === 0) break;
      seen.push(...runs.map((run) => String(run._id)));
      const last = runs[runs.length - 1];
      before = { firedAt: last.firedAt as Date, id: String(last._id) };
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });

  it("keeps to the caller's tenant, also while paging", async () => {
    await seed([
      { user: owner, minute: 1, tenantId: 'tenant-a' },
      { user: owner, minute: 2, tenantId: 'tenant-b' },
      { user: owner, minute: 3, tenantId: 'tenant-a' },
    ]);
    const first = await read('tenant-a', { limit: 1 });
    expect(first.map((run) => run.firedAt?.toISOString())).toEqual([at(3).toISOString()]);
    const rest = await read('tenant-a', {
      limit: 5,
      before: { firedAt: first[0].firedAt as Date, id: String(first[0]._id) },
    });
    expect(rest.map((run) => run.firedAt?.toISOString())).toEqual([at(1).toISOString()]);
  });
});
