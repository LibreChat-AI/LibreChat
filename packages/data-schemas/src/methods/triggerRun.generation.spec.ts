import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { Model } from 'mongoose';
import type { RecordedRunRef, TriggerRunGeneration } from '~/types/triggerRun';
import type { IScheduleRun, IScheduleRunDocument } from '~/types/schedule';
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

let server: MongoMemoryServer;
let ScheduleRun: Model<IScheduleRunDocument>;
let runs: TriggerRuns;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  ScheduleRun = mongoose.models.ScheduleRun as Model<IScheduleRunDocument>;
  await ScheduleRun.init();
  // As the release that drops the two indexes covering every row leaves the collection.
  for (const name of ['scheduleId_1_scheduledFor_1', 'scheduleId_1']) {
    await ScheduleRun.collection.dropIndex(name).catch(() => undefined);
  }
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  await ScheduleRun.deleteMany({});
  // Built for each test: nothing a write is held to lives in the process that wrote the row.
  runs = createTriggerRuns(mongoose);
});

const owner = new mongoose.Types.ObjectId();
const at = new Date('2026-11-29T08:00:00.000Z');
const created = new Date('2026-11-29T08:00:02.000Z');

const ref = (key: string): RecordedRunRef => ({
  subject: { kind: 'subscription', id: 'sub_a' },
  delivery: { key, event: { occurredAt: at.getTime() } },
});

const own: TriggerRunGeneration = { conversationId: 'conversation-a', jobCreatedAt: created };
/** A later turn of the same conversation: the same key, a job created at another time. */
const later: TriggerRunGeneration = {
  conversationId: 'conversation-a',
  jobCreatedAt: new Date(created.getTime() + 60_000),
};

const reserve = (key: string, row: Partial<IScheduleRun> = {}) =>
  runs.reserve(ref(key), {
    user: owner,
    firedAt: at,
    conversationId: 'conversation-a',
    jobCreatedAt: created,
    ...row,
  });

const status = async (key: string) => (await runs.get(ref(key), ['status']))?.status;

describe('a write held to the generation a run was put on record with', () => {
  it('pauses and ends the run for its own generation, from a record built anew', async () => {
    await reserve('d1');
    expect(await runs.pause(ref('d1'), { generation: own })).not.toBeNull();
    expect(await status('d1')).toBe('requires_action');
    // Another process, as after a restart: the row alone says whose run it is.
    const elsewhere = createTriggerRuns(mongoose);
    expect(await elsewhere.finish(ref('d1'), { status: 'success', generation: own })).toMatchObject(
      { status: 'success' },
    );
    expect(await status('d1')).toBe('success');
  });

  it('changes nothing for another generation of the same delivery', async () => {
    await reserve('d2');
    expect(await runs.pause(ref('d2'), { generation: later })).toBeNull();
    expect(await runs.finish(ref('d2'), { status: 'error', generation: later })).toBeNull();
    expect(await status('d2')).toBe('started');
  });

  it('changes nothing for the same job time in another conversation', async () => {
    await reserve('d3');
    const other = { conversationId: 'conversation-b', jobCreatedAt: created };
    expect(await runs.finish(ref('d3'), { status: 'error', generation: other })).toBeNull();
    expect(await status('d3')).toBe('started');
  });

  it('never matches a row that holds no generation', async () => {
    await runs.reserve(ref('d4'), { user: owner, firedAt: at });
    expect(await runs.finish(ref('d4'), { status: 'success', generation: own })).toBeNull();
    expect(await status('d4')).toBe('started');
  });

  it('still writes for a caller that names no generation, as a schedule does', async () => {
    await reserve('d5');
    expect(await runs.finish(ref('d5'), { status: 'interrupted' })).toMatchObject({
      status: 'interrupted',
    });
  });
});

describe('moving a paused subscription run back among the started ones', () => {
  it('resumes the paused run of the generation named, and one that never left started', async () => {
    const reply = { item: 'github:pr:7001#42', thread: '3200' };
    await reserve('r1', { reply });
    await runs.pause(ref('r1'), { generation: own });
    expect(await runs.resume(ref('r1'), own)).toEqual({ reply });
    expect(await status('r1')).toBe('started');
    // A resume whose pause never reached the row finds the run still started.
    expect(await runs.resume(ref('r1'), own)).toEqual({ reply });
  });

  it('resumes a run that has no reply destination', async () => {
    await reserve('plain');
    expect(await runs.resume(ref('plain'), own)).toEqual({});
  });

  it('refuses a run that ended, another generation, and a delivery with no run', async () => {
    await reserve('r2');
    await runs.pause(ref('r2'), { generation: own });
    expect(await runs.resume(ref('r2'), later)).toBeNull();
    expect(await status('r2')).toBe('requires_action');
    await runs.finish(ref('r2'), { status: 'interrupted' });
    expect(await runs.resume(ref('r2'), own)).toBeNull();
    expect(await status('r2')).toBe('interrupted');
    expect(await runs.resume(ref('none'), own)).toBeNull();
  });

  it("refuses a schedule's run, which is moved by its claim", async () => {
    const schedule = {
      subject: { kind: 'schedule', id: 'sched_a' },
      delivery: { event: { occurredAt: at.getTime() } },
    } as const;
    await runs.reserve(schedule, { user: owner, firedAt: at, jobCreatedAt: created });
    await runs.pause(schedule, {});
    expect(await runs.resume(schedule, { jobCreatedAt: created })).toBeNull();
    expect((await runs.get(schedule, ['status']))?.status).toBe('requires_action');
  });
});
