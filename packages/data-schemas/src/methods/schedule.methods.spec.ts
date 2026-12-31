import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { runGrantFailureReasonSchema } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type {
  ISchedule,
  IScheduleRun,
  IScheduleDocument,
  IScheduleRunDocument,
} from '~/types/schedule';
import type { ScheduleMethods } from './schedule';
import { createScheduleMethods, heldUntil } from './schedule';
import { tenantStorage } from '~/config/tenantContext';
import { hideClashingFields } from './test-helpers';
import { createTriggerRuns } from './triggerRun';
import { createModels } from '../models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: MongoMemoryServer;
let Schedule: Model<IScheduleDocument>;
let ScheduleRun: Model<IScheduleRunDocument>;
let methods: ScheduleMethods;

/** Standing up a real in-memory MongoDB plus index builds routinely outruns the
 *  15s default hook timeout when the suite runs alongside the rest of the package
 *  (and on a cold binary cache), which failed all 115 tests on an unrelated-looking
 *  beforeAll timeout. The work itself takes ~2s idle; this is headroom, not a
 *  slow expectation. */
const DB_SETUP_TIMEOUT_MS = 60_000;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  Schedule = mongoose.models.Schedule as Model<IScheduleDocument>;
  ScheduleRun = mongoose.models.ScheduleRun as Model<IScheduleRunDocument>;
  await Schedule.init();
  await ScheduleRun.init();
  methods = createScheduleMethods(mongoose);
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  await Schedule.deleteMany({});
  await ScheduleRun.deleteMany({});
});

let scheduleCounter = 0;

function scheduleData(overrides: Partial<ISchedule> = {}): Partial<ISchedule> {
  scheduleCounter += 1;
  return {
    id: `sched_${scheduleCounter}`,
    user: new mongoose.Types.ObjectId(),
    name: 'Morning digest',
    prompt: 'Summarize my inbox',
    agent_id: 'agent_test',
    cadence: { frequency: 'daily', hour: 8, minute: 0 },
    timezone: 'America/New_York',
    target: 'new',
    enabled: true,
    nextRunAt: new Date(Date.now() - 60_000),
    ...overrides,
  };
}

function runData(
  schedule: Pick<ISchedule, 'id' | 'user'>,
  overrides: Partial<IScheduleRun> = {},
): Partial<IScheduleRun> {
  return {
    scheduleId: schedule.id,
    user: schedule.user,
    scheduledFor: new Date('2026-07-20T12:00:00Z'),
    status: 'started',
    firedAt: new Date(),
    ...overrides,
  };
}

async function getSchedule(id: string): Promise<ISchedule> {
  const schedule = await methods.getScheduleById(id);
  if (schedule == null) {
    throw new Error(`schedule ${id} not found`);
  }
  return schedule;
}

async function getRun(scheduleId: string, scheduledFor: Date): Promise<IScheduleRun> {
  const run = await ScheduleRun.findOne({ scheduleId, scheduledFor }).lean<IScheduleRun>();
  if (run == null) {
    throw new Error(`run ${scheduleId} @ ${scheduledFor.toISOString()} not found`);
  }
  return run;
}

describe('claimDueSchedule', () => {
  it('grants exactly one winner across 8 concurrent claims', async () => {
    await methods.createSchedule(scheduleData());
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        methods.claimDueSchedule({ instanceId: `inst-${i}`, leaseMs: 60_000 }),
      ),
    );
    const winners = results.filter((result) => result != null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.leaseBy).toMatch(/^inst-\d$/);
    expect(winners[0]?.leaseUntil).toBeInstanceOf(Date);
  });

  it('blocks a second claim while the lease is live', async () => {
    const created = await methods.createSchedule(scheduleData());
    const first = await methods.claimDueSchedule({ instanceId: 'inst-a', leaseMs: 60_000 });
    expect(first?.id).toBe(created.id);
    const second = await methods.claimDueSchedule({ instanceId: 'inst-b', leaseMs: 60_000 });
    expect(second).toBeNull();
  });

  it('allows re-claim after the lease expires past the skew margin', async () => {
    const created = await methods.createSchedule(scheduleData());
    // Takeover requires expiry to be at least LEASE_SKEW_MARGIN_MS in the past
    // (worker-clock comparisons tolerate inter-replica skew), so lease a NEGATIVE
    // duration deep enough to clear the margin instead of sleeping it out.
    const first = await methods.claimDueSchedule({ instanceId: 'inst-a', leaseMs: -31_000 });
    expect(first?.id).toBe(created.id);
    const second = await methods.claimDueSchedule({ instanceId: 'inst-b', leaseMs: 60_000 });
    expect(second?.id).toBe(created.id);
    expect(second?.leaseBy).toBe('inst-b');
  });

  it('does not take over a lease expired less than the skew margin ago', async () => {
    await methods.createSchedule(scheduleData());
    // Expired 1s ago by this clock — within the margin, so a skew-behind holder may
    // still legitimately consider it live.
    const first = await methods.claimDueSchedule({ instanceId: 'inst-a', leaseMs: -1_000 });
    expect(first).not.toBeNull();
    const contender = await methods.claimDueSchedule({ instanceId: 'inst-b', leaseMs: 60_000 });
    expect(contender).toBeNull();
  });

  it('claims due schedules in nextRunAt order', async () => {
    const now = Date.now();
    const later = await methods.createSchedule(scheduleData({ nextRunAt: new Date(now - 60_000) }));
    const earlier = await methods.createSchedule(
      scheduleData({ nextRunAt: new Date(now - 120_000) }),
    );
    const first = await methods.claimDueSchedule({ instanceId: 'inst-a', leaseMs: 60_000 });
    const second = await methods.claimDueSchedule({ instanceId: 'inst-a', leaseMs: 60_000 });
    const third = await methods.claimDueSchedule({ instanceId: 'inst-a', leaseMs: 60_000 });
    expect(first?.id).toBe(earlier.id);
    expect(second?.id).toBe(later.id);
    expect(third).toBeNull();
  });

  it('never claims disabled, future, or never-scheduled schedules', async () => {
    const now = Date.now();
    await methods.createSchedule(
      scheduleData({ enabled: false, nextRunAt: new Date(now - 60_000) }),
    );
    await methods.createSchedule(scheduleData({ nextRunAt: new Date(now + 3_600_000) }));
    await methods.createSchedule(scheduleData({ nextRunAt: undefined }));
    const claimed = await methods.claimDueSchedule({ instanceId: 'inst-a', leaseMs: 60_000 });
    expect(claimed).toBeNull();
  });
});

describe('the line for a free place', () => {
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
  const instance = { instanceId: 'inst-a', leaseMs: 60_000 };

  it('keeps a late one-time schedule and leaves a late repeating one to be given up', async () => {
    const user = new mongoose.Types.ObjectId();
    const at = hoursAgo(5);
    const once = await methods.createSchedule(
      scheduleData({
        user,
        nextRunAt: at,
        cadence: { frequency: 'cron', expression: '0 8 1 1 *', at },
      }),
    );
    const late = await methods.createSchedule(scheduleData({ user, nextRunAt: hoursAgo(4) }));
    const recent = await methods.createSchedule(scheduleData({ user, nextRunAt: hoursAgo(0.5) }));
    const latest = hoursAgo(1);

    const line = await methods.getDueSchedules(latest, 10);
    expect(line.map(({ nextRunAt }) => nextRunAt)).toEqual([once.nextRunAt, recent.nextRunAt]);

    expect((await methods.claimDueSchedule({ ...instance, before: latest }))?.id).toBe(late.id);
    expect(await methods.claimDueSchedule({ ...instance, before: latest })).toBeNull();

    const next = { ...instance, user, notBefore: latest };
    expect((await methods.claimDueSchedule(next))?.id).toBe(once.id);
    expect((await methods.claimDueSchedule(next))?.id).toBe(recent.id);
    expect(await methods.claimDueSchedule(next)).toBeNull();
  });
});

describe('insertScheduleRun idempotency', () => {
  it('returns null on a duplicate {scheduleId, scheduledFor} claim', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-07-20T12:00:00Z');
    const first = await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    const second = await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    expect(first?.status).toBe('started');
    expect(second).toBeNull();
    expect(await ScheduleRun.countDocuments({ scheduleId: schedule.id })).toBe(1);
  });

  it('inserts distinct occurrences for different scheduledFor values', async () => {
    // Terminal status so the single-active partial index (one `started` per
    // schedule) doesn't interfere — this asserts occurrence-level distinctness.
    const schedule = await methods.createSchedule(scheduleData());
    const first = await methods.insertScheduleRun(
      runData(schedule, { scheduledFor: new Date('2026-07-20T12:00:00Z'), status: 'success' }),
    );
    const second = await methods.insertScheduleRun(
      runData(schedule, { scheduledFor: new Date('2026-07-21T12:00:00Z'), status: 'success' }),
    );
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(await ScheduleRun.countDocuments({ scheduleId: schedule.id })).toBe(2);
  });
});

describe('recordSkippedRun duplicate-occurrence guard', () => {
  it('does not overwrite lastRun/counters when the occurrence already fired', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const when = new Date('2026-07-20T12:00:00Z');
    // The occurrence already ran to success (e.g. a claim retry after the POST was
    // accepted but the lease advance failed).
    await methods.insertScheduleRun(runData(schedule, { scheduledFor: when, status: 'success' }));
    // A stale balance preflight must NOT relabel that occurrence as a balance skip.
    await methods.recordSkippedRun(
      {
        scheduleId: schedule.id,
        user: schedule.user,
        scheduledFor: when,
        status: 'skipped_balance',
      },
      5,
    );
    const after = await getSchedule(schedule.id);
    expect(after.lastRun).toBeUndefined();
    expect(after.balanceSkipCount).toBe(0);
    expect(await getRun(schedule.id, when)).toMatchObject({ status: 'success' });
  });
});

describe('getScheduleRunProject (occurrence scope, recorded vs unknown)', () => {
  /**
   * The whole distinction rests on a stored `null` surviving as a PRESENT key while a
   * never-written field stays absent. Asserted against real Mongo rather than assumed:
   * if that ever stopped holding, a deliberately unscoped run would silently start
   * being validated against the schedule's current project instead.
   */
  it("narrows the user's in-flight runs to the statuses asked for", async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const generating = new Date('2026-07-22T12:00:00Z');
    const paused = new Date('2026-07-23T12:00:00Z');
    await methods.reserveStartedRun(runData(schedule, { scheduledFor: paused }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: paused,
      status: 'requires_action',
      autoDisableAfterFailures: 5,
    });
    await methods.reserveStartedRun(runData(schedule, { scheduledFor: generating }));

    const all = await methods.getActiveRunsForUser(schedule.user);
    const started = await methods.getActiveRunsForUser(schedule.user, ['started']);

    expect(all.map((run) => run.status).sort()).toEqual(['requires_action', 'started']);
    expect(started.map((run) => run.scheduledFor)).toEqual([generating]);
  });

  it('reports a recorded null apart from a field that was never written', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scoped = new Date('2026-07-20T12:00:00Z');
    const unscoped = new Date('2026-07-21T12:00:00Z');

    await methods.reserveStartedRun(
      runData(schedule, { scheduledFor: scoped, chatProjectId: 'proj-1' }),
    );
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: scoped,
      status: 'success',
      autoDisableAfterFailures: 5,
    });
    await methods.reserveStartedRun(
      runData(schedule, { scheduledFor: unscoped, chatProjectId: null }),
    );

    expect(await methods.getScheduleRunProject(schedule.id, scoped)).toEqual({
      recorded: true,
      chatProjectId: 'proj-1',
    });
    // Recorded, and deliberately without a project — NOT a fallback case.
    expect(await methods.getScheduleRunProject(schedule.id, unscoped)).toEqual({ recorded: true });
  });

  it('reports a pre-scope row as unrecorded, and a missing row as null', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const legacy = new Date('2026-07-22T12:00:00Z');
    await methods.reserveStartedRun(runData(schedule, { scheduledFor: legacy }));
    // Strip the key the way a row written before this field looks on disk.
    await mongoose.models.ScheduleRun.collection.updateOne(
      { scheduleId: schedule.id, scheduledFor: legacy },
      { $unset: { chatProjectId: '' } },
    );

    expect(await methods.getScheduleRunProject(schedule.id, legacy)).toEqual({ recorded: false });
    expect(
      await methods.getScheduleRunProject(schedule.id, new Date('2030-01-01T00:00:00Z')),
    ).toBeNull();
  });
});

describe('settledAt retention marker', () => {
  it('stamps settledAt on terminal outcomes but never on a pause', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const when = new Date('2026-07-20T12:00:00Z');
    await methods.reserveStartedRun(runData(schedule, { scheduledFor: when }));

    // The retention TTL index expires on `settledAt`, so a PAUSE must not carry it:
    // an approval window longer than the retention period would otherwise let Mongo
    // reap a still-live requires_action row out from under its retained job.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: when,
      status: 'requires_action',
      autoDisableAfterFailures: 5,
    });
    expect((await getRun(schedule.id, when)).settledAt).toBeUndefined();

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: when,
      status: 'success',
      autoDisableAfterFailures: 5,
    });
    expect((await getRun(schedule.id, when)).settledAt).toBeInstanceOf(Date);
  });

  it('stamps settledAt on skip rows inserted terminal', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const when = new Date('2026-07-20T12:00:00Z');
    await methods.recordSkippedRun(
      {
        scheduleId: schedule.id,
        user: schedule.user,
        scheduledFor: when,
        status: 'skipped_overlap',
      },
      5,
    );
    expect((await getRun(schedule.id, when)).settledAt).toBeInstanceOf(Date);
  });
});

describe('reserveStartedRun (single-active overlap guard)', () => {
  it('reserves the slot, then rejects a concurrent occurrence as overlap', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const first = await methods.reserveStartedRun(
      runData(schedule, { scheduledFor: new Date('2026-07-20T12:00:00Z') }),
    );
    const second = await methods.reserveStartedRun(
      runData(schedule, { scheduledFor: new Date('2026-07-21T12:00:00Z') }),
    );
    expect('run' in first).toBe(true);
    expect(second).toEqual({ conflict: 'overlap' });
    // Once the first terminalizes it leaves the active index, so the next occurrence reserves.
    await ScheduleRun.updateOne(
      { scheduleId: schedule.id, scheduledFor: new Date('2026-07-20T12:00:00Z') },
      { $set: { status: 'success' } },
    );
    const third = await methods.reserveStartedRun(
      runData(schedule, { scheduledFor: new Date('2026-07-21T12:00:00Z') }),
    );
    expect('run' in third).toBe(true);
  });

  it('reports a re-fired same occurrence as duplicate', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const when = new Date('2026-07-20T12:00:00Z');
    await methods.reserveStartedRun(runData(schedule, { scheduledFor: when }));
    await ScheduleRun.updateOne(
      { scheduleId: schedule.id, scheduledFor: when },
      { $set: { status: 'success' } },
    );
    const again = await methods.reserveStartedRun(runData(schedule, { scheduledFor: when }));
    // The status travels with the conflict: this exact case (settled row, occurrence
    // never advanced past) is the one the caller must ADVANCE past rather than treat as
    // owned by a live worker.
    expect(again).toEqual({ conflict: 'duplicate', existingStatus: 'success' });
  });
});

describe('markRunResumeClaimed (paused resume capacity)', () => {
  const when = new Date('2026-07-20T12:00:00Z');

  it('atomically promotes a paused run and claims a global capacity slot', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await ScheduleRun.create(runData(schedule, { scheduledFor: when, status: 'requires_action' }));

    await expect(methods.markRunResumeClaimed(schedule.id, when, 0)).resolves.toEqual({
      capacitySlot: 0,
    });
    await expect(getRun(schedule.id, when)).resolves.toMatchObject({
      status: 'started',
      capacitySlot: 0,
      resumeClaimedAt: expect.any(Date),
    });
  });

  it('reports global-slot and same-schedule overlap conflicts without changing the pause', async () => {
    const first = await methods.createSchedule(scheduleData());
    const second = await methods.createSchedule(scheduleData());
    await ScheduleRun.create(runData(first, { capacitySlot: 0 }));
    await ScheduleRun.create(runData(second, { scheduledFor: when, status: 'requires_action' }));

    await expect(methods.markRunResumeClaimed(second.id, when, 0)).resolves.toEqual({
      conflict: 'slot-taken',
    });

    const later = new Date('2026-07-21T12:00:00Z');
    await ScheduleRun.create(runData(first, { scheduledFor: later, status: 'requires_action' }));
    await expect(methods.markRunResumeClaimed(first.id, later, 1)).resolves.toEqual({
      conflict: 'overlap',
    });
    await expect(getRun(second.id, when)).resolves.toMatchObject({ status: 'requires_action' });
    await expect(getRun(first.id, later)).resolves.toMatchObject({ status: 'requires_action' });
  });

  it('rolls back only the exact resume reservation', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await ScheduleRun.create(runData(schedule, { scheduledFor: when, status: 'requires_action' }));
    await methods.markRunResumeClaimed(schedule.id, when, 2);

    await expect(methods.releaseRunResumeClaim(schedule.id, when, 1)).resolves.toBe(false);
    await expect(methods.releaseRunResumeClaim(schedule.id, when, 2)).resolves.toBe(true);
    await expect(getRun(schedule.id, when)).resolves.toMatchObject({ status: 'requires_action' });
    expect((await getRun(schedule.id, when)).capacitySlot).toBeUndefined();
  });
});

describe('createScheduleWithSlot (atomic per-user cap)', () => {
  it.each([
    ['', false],
    [' where the server names only the index', true],
  ])('allows exactly maxPerUser and reports limit under concurrency%s', async (_engine, hidden) => {
    const user = new mongoose.Types.ObjectId();
    const show = hidden ? hideClashingFields(mongoose) : undefined;
    const results = await Promise.all(
      Array.from({ length: 8 }, () => methods.createScheduleWithSlot(scheduleData({ user }), 3)),
    ).finally(show);
    const created = results.filter((r) => r !== 'limit');
    expect(created).toHaveLength(3);
    expect(results.filter((r) => r === 'limit')).toHaveLength(5);
    // Distinct slots [0,3) were assigned — the partial unique index is the arbiter.
    const slots = new Set(
      (created as ISchedule[]).map((s) => s.slot).filter((s) => typeof s === 'number'),
    );
    expect(slots.size).toBe(3);
    expect(await methods.countSchedulesByUser(user)).toBe(3);
  });

  it('frees a slot on delete so a new create can take it', async () => {
    const user = new mongoose.Types.ObjectId();
    const a = (await methods.createScheduleWithSlot(scheduleData({ user }), 2)) as ISchedule;
    await methods.createScheduleWithSlot(scheduleData({ user }), 2);
    expect(await methods.createScheduleWithSlot(scheduleData({ user }), 2)).toBe('limit');
    await Schedule.deleteOne({ _id: a._id });
    const c = await methods.createScheduleWithSlot(scheduleData({ user }), 2);
    expect(c).not.toBe('limit');
    expect(await methods.countSchedulesByUser(user)).toBe(2);
  });

  it('counts legacy schedules without slots against the cap', async () => {
    const user = new mongoose.Types.ObjectId();
    await methods.createSchedule(scheduleData({ user }));
    await methods.createSchedule(scheduleData({ user }));

    const results = await Promise.all(
      Array.from({ length: 3 }, () => methods.createScheduleWithSlot(scheduleData({ user }), 3)),
    );

    expect(results.filter((result) => result !== 'limit')).toHaveLength(1);
    expect(results.filter((result) => result === 'limit')).toHaveLength(2);
    expect(await methods.countSchedulesByUser(user)).toBe(3);
  });
});

describe('recordRunOutcome', () => {
  it('persists the paused namespace and preserves it when recovery has no namespace projection', async () => {
    const schedule = await Schedule.create(scheduleData());
    const row = await ScheduleRun.create(runData(schedule, { conversationId: 'paused-thread' }));
    const outcome = {
      scheduleId: schedule.id,
      scheduledFor: row.scheduledFor,
      status: 'requires_action' as const,
      conversationId: 'paused-thread',
      autoDisableAfterFailures: 3,
    };
    await methods.recordRunOutcome({ ...outcome, checkpointNamespace: 'owned-namespace' });
    await methods.recordRunOutcome(outcome);
    expect(await methods.getActiveRunsForSchedule(schedule.id)).toEqual([
      expect.objectContaining({
        status: 'requires_action',
        checkpointNamespace: 'owned-namespace',
      }),
    ]);
    expect(await ScheduleRun.findOne({ _id: row._id }).lean()).not.toHaveProperty(
      'checkpointNamespace',
    );
  });

  const scheduledFor = new Date('2026-07-20T12:00:00Z');

  it('success finalizes the run, increments runCount, and resets failure state', async () => {
    const schedule = await methods.createSchedule(
      scheduleData({
        failureCount: 2,
        balanceSkipCount: 3,
        disabledReason: 'insufficient_balance',
      }),
    );
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      conversationId: 'convo-1',
      durationMs: 1234,
      autoDisableAfterFailures: 3,
    });
    const run = await getRun(schedule.id, scheduledFor);
    expect(run.status).toBe('success');
    expect(run.conversationId).toBe('convo-1');
    expect(run.durationMs).toBe(1234);
    const updated = await getSchedule(schedule.id);
    expect(updated.runCount).toBe(1);
    expect(updated.failureCount).toBe(0);
    expect(updated.balanceSkipCount).toBe(0);
    expect(updated.disabledReason).toBeUndefined();
    expect(updated.enabled).toBe(true);
    expect(updated.lastRun?.status).toBe('success');
    expect(updated.lastRun?.conversationId).toBe('convo-1');
    expect(updated.lastRun?.firedAt).toBeInstanceOf(Date);
  });

  it.each([true, false])('says on the card whether a person stopped it: %s', async (person) => {
    const schedule = await methods.createSchedule(scheduleData({ failureCount: 2 }));
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    await methods.requestRunAbort(schedule.id, scheduledFor, person ? 'stop' : 'deletion');
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'interrupted',
      autoDisableAfterFailures: 3,
    });
    const updated = await getSchedule(schedule.id);
    expect(updated.lastRun?.status).toBe('interrupted');
    expect(updated.lastRun?.stopped).toBe(person || undefined);
    expect(updated).toMatchObject({ enabled: true, failureCount: 2 });
  });

  it('error increments failureCount without disabling below the threshold', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    const mcp = [{ server: 'Notion', status: 'mcp_unavailable' as const }];
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'error',
      error: 'provider exploded',
      mcp,
      autoDisableAfterFailures: 3,
    });
    const run = await getRun(schedule.id, scheduledFor);
    expect(run.status).toBe('error');
    expect(run.error).toBe('provider exploded');
    expect(run.mcp).toEqual(mcp);
    const updated = await getSchedule(schedule.id);
    expect(updated.failureCount).toBe(1);
    expect(updated.runCount).toBe(0);
    expect(updated.enabled).toBe(true);
    expect(updated.disabledReason).toBeUndefined();
    expect(updated.lastRun?.status).toBe('error');
    expect(updated.lastRun?.error).toBe('provider exploded');
  });

  it('error at the threshold disables the schedule and releases the lease', async () => {
    const schedule = await methods.createSchedule(scheduleData({ failureCount: 2 }));
    const claimed = await methods.claimDueSchedule({ instanceId: 'inst-a', leaseMs: 60_000 });
    expect(claimed?.id).toBe(schedule.id);
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'error',
      error: 'provider exploded',
      autoDisableAfterFailures: 3,
    });
    const updated = await getSchedule(schedule.id);
    expect(updated.failureCount).toBe(3);
    expect(updated.enabled).toBe(false);
    expect(updated.disabledReason).toBe('too_many_failures');
    expect(updated.leaseUntil).toBeUndefined();
    expect(updated.leaseBy).toBeUndefined();
  });

  it('requires_action surfaces lastRun for the card without touching counters', async () => {
    const schedule = await methods.createSchedule(scheduleData({ failureCount: 1 }));
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'convo-paused',
      autoDisableAfterFailures: 3,
    });
    const run = await getRun(schedule.id, scheduledFor);
    expect(run.status).toBe('requires_action');
    const updated = await getSchedule(schedule.id);
    expect(updated.runCount).toBe(0);
    expect(updated.failureCount).toBe(1);
    // lastRun now reflects the pause so the card can show "Needs approval".
    expect(updated.lastRun?.status).toBe('requires_action');
    expect(updated.lastRun?.conversationId).toBe('convo-paused');
  });

  it('clearConversationId erases the reserved id so replays cannot restore a dead link', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.insertScheduleRun(
      runData(schedule, { scheduledFor, conversationId: 'reserved-but-never-created' }),
    );

    // Pre-start abort: an id was reserved but no conversation ever came to exist.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'interrupted',
      clearConversationId: true,
      autoDisableAfterFailures: 3,
    });

    const run = await getRun(schedule.id, scheduledFor);
    expect(run.conversationId).toBeUndefined();
    const updated = await getSchedule(schedule.id);
    expect(updated.lastRun?.conversationId).toBeUndefined();

    // The crash-retry replay reads the ROW; with the id erased it has nothing
    // to project, so the dead link cannot be restored.
    await ScheduleRun.updateOne(
      { scheduleId: schedule.id, scheduledFor },
      { $set: { bookkept: false } },
    );
    await methods.finalizeBookkeeping({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'interrupted',
      conversationId: run.conversationId,
      autoDisableAfterFailures: 3,
    });
    const replayed = await getSchedule(schedule.id);
    expect(replayed.lastRun?.conversationId).toBeUndefined();
  });

  it('re-affirmed pauses keep the ORIGINAL fire time and do not churn updatedAt', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const originalFiredAt = new Date('2026-07-20T12:00:02Z');
    await methods.insertScheduleRun(runData(schedule, { scheduledFor, firedAt: originalFiredAt }));
    const pause = () =>
      methods.recordRunOutcome({
        scheduleId: schedule.id,
        scheduledFor,
        status: 'requires_action',
        conversationId: 'convo-paused',
        autoDisableAfterFailures: 3,
      });

    await pause();
    const afterFirst = await getSchedule(schedule.id);
    // Reconciliation re-affirms a long-lived pause every pass; a fresh stamp per
    // pass walked the card's timestamp forward and reordered updated-time listings
    // for as long as the approval sat waiting.
    await pause();
    const afterSecond = await getSchedule(schedule.id);

    expect(afterSecond.lastRun?.firedAt?.toISOString()).toBe(originalFiredAt.toISOString());
    expect(afterSecond.updatedAt?.toISOString()).toBe(afterFirst.updatedAt?.toISOString());
  });

  it('does not write a pause card when no active run matches (spoof guard)', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    // No run row for this occurrence: the card is written only after a matching active
    // run is confirmed, so a spoofed scheduleId can never stamp a pause onto a schedule.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'convo-spoof',
      autoDisableAfterFailures: 3,
    });
    const updated = await getSchedule(schedule.id);
    expect(updated.lastRun).toBeUndefined();
  });

  it('re-affirms the pause card on a retried requires_action (already-paused row)', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'convo-1',
      autoDisableAfterFailures: 3,
    });
    // The row is already `requires_action`; a crash-replay retry must still write the
    // card (keyed on existence, not modification) so the pause never goes invisible.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'convo-2',
      autoDisableAfterFailures: 3,
    });
    const run = await getRun(schedule.id, scheduledFor);
    expect(run.status).toBe('requires_action');
    const updated = await getSchedule(schedule.id);
    expect(updated.lastRun?.status).toBe('requires_action');
    expect(updated.lastRun?.conversationId).toBe('convo-2');
  });

  it('does not pin the card to Needs approval when a resume terminalizes first', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    // The user answers instantly: the resumed generation settles the run BEFORE the
    // pause write lands. The pause must lose, or the card shows "Needs approval" for a
    // job that already finished (the run row is terminal, so nothing corrects it).
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      conversationId: 'convo-1',
      autoDisableAfterFailures: 3,
    });

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'convo-1',
      autoDisableAfterFailures: 3,
    });

    const run = await getRun(schedule.id, scheduledFor);
    expect(run.status).toBe('success');
    const updated = await getSchedule(schedule.id);
    expect(updated.lastRun?.status).toBe('success');
  });

  it('does not let a delayed older outcome overwrite a newer run on the card', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const older = new Date('2026-07-26T10:00:00.000Z');
    const newer = new Date('2026-07-26T11:00:00.000Z');
    await methods.insertScheduleRun(runData(schedule, { scheduledFor: older }));
    // Pausing the older occurrence is what frees the single-active-`started` slot and
    // lets a later occurrence run at all — the interleaving under test.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: older,
      status: 'requires_action',
      conversationId: 'convo-older',
      autoDisableAfterFailures: 3,
    });
    await methods.insertScheduleRun(runData(schedule, { scheduledFor: newer }));

    // The newer run finishes while the older one is still parked at its approval.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: newer,
      status: 'success',
      conversationId: 'convo-newer',
      autoDisableAfterFailures: 3,
    });
    // The older one settles afterwards (resumed pause / reconciler replay).
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: older,
      status: 'error',
      error: 'stale',
      conversationId: 'convo-older',
      autoDisableAfterFailures: 3,
    });

    const updated = await getSchedule(schedule.id);
    expect(updated.lastRun?.status).toBe('success');
    expect(updated.lastRun?.conversationId).toBe('convo-newer');
    // The streak counters are order-fenced too, not just the card. This assertion used
    // to expect 1 on the reasoning that counters are order-insensitive — but a streak
    // is not: letting the stale failure land rebuilds one the newer success had
    // cleared, and at `autoDisableAfterFailures: 1` that alone disables the schedule.
    expect(updated.failureCount).toBe(0);
    // The row still settles; only the schedule-level streak ignores the late outcome.
    expect(await getRun(schedule.id, older)).toMatchObject({ status: 'error' });
  });
});

describe('recordSkippedRun', () => {
  it('skipped_balance increments the counter and disables at the threshold', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.recordSkippedRun(
      {
        scheduleId: schedule.id,
        user: schedule.user,
        scheduledFor: new Date('2026-07-20T12:00:00Z'),
        status: 'skipped_balance',
      },
      2,
    );
    let updated = await getSchedule(schedule.id);
    expect(updated.balanceSkipCount).toBe(1);
    expect(updated.enabled).toBe(true);
    const firstRun = await getRun(schedule.id, new Date('2026-07-20T12:00:00Z'));
    expect(firstRun.status).toBe('skipped_balance');
    expect(firstRun.firedAt).toBeInstanceOf(Date);
    await methods.recordSkippedRun(
      {
        scheduleId: schedule.id,
        user: schedule.user,
        scheduledFor: new Date('2026-07-21T12:00:00Z'),
        status: 'skipped_balance',
      },
      2,
    );
    updated = await getSchedule(schedule.id);
    expect(updated.balanceSkipCount).toBe(2);
    expect(updated.enabled).toBe(false);
    expect(updated.disabledReason).toBe('insufficient_balance');
  });

  it('is retryable: a duplicate skipped_balance occurrence does not double-count the streak', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-07-20T12:00:00Z');
    const data = {
      scheduleId: schedule.id,
      user: schedule.user,
      scheduledFor,
      status: 'skipped_balance' as const,
    };
    // First attempt inserts the row + increments the streak.
    await methods.recordSkippedRun(data, 3);
    // Retry of the SAME occurrence (a crash before the counter landed on the first
    // try): the row already exists, but the bookkeeping must still run — exactly once.
    await methods.recordSkippedRun(data, 3);
    const updated = await getSchedule(schedule.id);
    expect(updated.balanceSkipCount).toBe(1);
    expect(updated.lastRun?.status).toBe('skipped_balance');
  });

  it('skipped_overlap records the run without counter changes', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-07-20T12:00:00Z');
    await methods.recordSkippedRun(
      { scheduleId: schedule.id, user: schedule.user, scheduledFor, status: 'skipped_overlap' },
      2,
    );
    const run = await getRun(schedule.id, scheduledFor);
    expect(run.status).toBe('skipped_overlap');
    const updated = await getSchedule(schedule.id);
    expect(updated.balanceSkipCount).toBe(0);
    expect(updated.enabled).toBe(true);
    // the skip surfaces on the card via lastRun
    expect(updated.lastRun?.status).toBe('skipped_overlap');
  });

  it('a subsequent success resets balanceSkipCount', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.recordSkippedRun(
      {
        scheduleId: schedule.id,
        user: schedule.user,
        scheduledFor: new Date('2026-07-20T12:00:00Z'),
        status: 'skipped_balance',
      },
      3,
    );
    expect((await getSchedule(schedule.id)).balanceSkipCount).toBe(1);
    const scheduledFor = new Date('2026-07-21T12:00:00Z');
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      conversationId: 'convo-2',
      autoDisableAfterFailures: 3,
    });
    expect((await getSchedule(schedule.id)).balanceSkipCount).toBe(0);
  });
});

describe('countActiveRuns', () => {
  it('counts started runs across all schedules for the fire cap', async () => {
    expect(await methods.countActiveRuns()).toBe(0);
    const a = await methods.createSchedule(scheduleData());
    const b = await methods.createSchedule(scheduleData());
    await methods.insertScheduleRun(runData(a, { scheduledFor: new Date('2026-07-20T12:00:00Z') }));
    await methods.insertScheduleRun(runData(b, { scheduledFor: new Date('2026-07-20T13:00:00Z') }));
    expect(await methods.countActiveRuns()).toBe(2);
    // terminal + skipped runs don't count as active
    await methods.recordRunOutcome({
      scheduleId: a.id,
      scheduledFor: new Date('2026-07-20T12:00:00Z'),
      status: 'success',
      autoDisableAfterFailures: 3,
    });
    expect(await methods.countActiveRuns()).toBe(1);
  });
});

describe('getCapacityOccupancy', () => {
  it('excludes admission-only failures that never dispatched a generation', async () => {
    const admission = await methods.createSchedule(scheduleData());
    const legacy = await methods.createSchedule(scheduleData());
    const slotted = await methods.createSchedule(scheduleData());
    await methods.reserveStartedRun(
      runData(admission, {
        scheduledFor: new Date('2026-07-20T12:00:00Z'),
        admissionOnly: true,
      }),
    );
    await methods.reserveStartedRun(
      runData(legacy, { scheduledFor: new Date('2026-07-20T13:00:00Z') }),
    );
    await methods.reserveStartedRun(
      runData(slotted, { scheduledFor: new Date('2026-07-20T14:00:00Z'), capacitySlot: 2 }),
    );

    await expect(methods.getCapacityOccupancy()).resolves.toEqual({
      takenSlots: [2],
      unslotted: 1,
      owners: [String(legacy.user), String(slotted.user)],
    });
  });

  it("leaves out an event subscription's run, which holds no schedule place", async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.reserveStartedRun(
      runData(schedule, { scheduledFor: new Date('2026-07-20T12:00:00Z'), capacitySlot: 0 }),
    );
    const event = await createTriggerRuns(mongoose).reserve(
      {
        subject: { kind: 'subscription', id: 'subscription' },
        delivery: { key: 'delivery', event: { occurredAt: Date.now() } },
      },
      { user: schedule.user, firedAt: new Date() },
    );
    expect(event).toHaveProperty('run');

    await expect(methods.getCapacityOccupancy()).resolves.toEqual({
      takenSlots: [0],
      unslotted: 0,
      owners: [String(schedule.user)],
    });
    await expect(methods.countActiveRuns()).resolves.toBe(1);
  });
});

describe('recordRunOutcome — reconciled completions and no-match guard', () => {
  const scheduledFor = new Date('2026-07-20T12:00:00Z');

  it('finalizes a resumed run from requires_action with full bookkeeping', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.insertScheduleRun(runData(schedule, { scheduledFor, status: 'requires_action' }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      conversationId: 'convo-resumed',
      autoDisableAfterFailures: 3,
    });
    expect((await getRun(schedule.id, scheduledFor)).status).toBe('success');
    const updated = await getSchedule(schedule.id);
    expect(updated.runCount).toBe(1);
    expect(updated.lastRun?.status).toBe('success');
    expect(updated.lastRun?.conversationId).toBe('convo-resumed');
  });

  it('interrupted records lastRun without touching counters', async () => {
    const schedule = await methods.createSchedule(scheduleData({ runCount: 4, failureCount: 1 }));
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'interrupted',
      autoDisableAfterFailures: 3,
    });
    expect((await getRun(schedule.id, scheduledFor)).status).toBe('interrupted');
    const updated = await getSchedule(schedule.id);
    expect(updated.runCount).toBe(4);
    expect(updated.failureCount).toBe(1);
    expect(updated.lastRun?.status).toBe('interrupted');
  });

  it('does not touch schedule bookkeeping when no matching run row exists', async () => {
    const schedule = await methods.createSchedule(scheduleData({ runCount: 7 }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      conversationId: 'spoofed',
      autoDisableAfterFailures: 3,
    });
    const updated = await getSchedule(schedule.id);
    expect(updated.runCount).toBe(7);
    expect(updated.lastRun).toBeUndefined();
  });
});

describe('recordRunOutcome idempotency + crash-retry (bookkeeping)', () => {
  const scheduledFor = new Date('2026-07-20T12:00:00Z');

  it('counts an occurrence at most once across repeated invocations', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    const outcome = {
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success' as const,
      conversationId: 'convo-1',
      autoDisableAfterFailures: 3,
    };
    await methods.recordRunOutcome(outcome);
    // A second call (e.g. reconciler racing the inline finish) must not re-count.
    await methods.recordRunOutcome(outcome);
    const updated = await getSchedule(schedule.id);
    expect(updated.runCount).toBe(1);
    expect(
      (updated as { countedFor?: Date[] }).countedFor?.map((d) => new Date(d).toISOString()),
    ).toContain(scheduledFor.toISOString());
    expect((await getRun(schedule.id, scheduledFor)).bookkept).toBe(true);
  });

  it('does not double-count a crashed later occurrence when an earlier one interleaves', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const t1 = new Date('2026-07-20T10:00:00Z');
    const t2 = new Date('2026-07-20T11:00:00Z');
    await methods.insertScheduleRun(runData(schedule, { scheduledFor: t1 }));
    await methods.insertScheduleRun(runData(schedule, { scheduledFor: t2 }));

    // Later occurrence B (t2) finishes + counts, then crashes before bookkept:true.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: t2,
      status: 'success',
      autoDisableAfterFailures: 3,
    });
    await ScheduleRun.updateOne(
      { scheduleId: schedule.id, scheduledFor: t2 },
      { $set: { bookkept: false } },
    );

    // Earlier occurrence A (t1) then counts — a single scalar guard would move to
    // t1 here, so replaying B would look uncounted again.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: t1,
      status: 'success',
      autoDisableAfterFailures: 3,
    });

    // Reconciler replays the still-unbookkept B: the per-occurrence guard blocks a re-count.
    await methods.finalizeBookkeeping({
      scheduleId: schedule.id,
      scheduledFor: t2,
      status: 'success',
      autoDisableAfterFailures: 3,
    });

    const updated = await getSchedule(schedule.id);
    expect(updated.runCount).toBe(2); // A + B, each counted exactly once
  });

  it('finalizeBookkeeping recovers a terminalized-but-uncounted run (crash between writes)', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    // Simulate a crash after the run row was terminalized but before bookkeeping.
    await ScheduleRun.updateOne(
      { scheduleId: schedule.id, scheduledFor },
      { $set: { status: 'success', bookkept: false } },
    );
    expect((await getSchedule(schedule.id)).runCount).toBe(0);

    const unbookkept = await methods.getUnbookkeptRuns(new Date(Date.now() + 1000), 100);
    expect(unbookkept.map((r) => r.scheduleId)).toContain(schedule.id);
    await methods.finalizeBookkeeping({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      autoDisableAfterFailures: 3,
    });
    const updated = await getSchedule(schedule.id);
    expect(updated.runCount).toBe(1);
    expect((await getRun(schedule.id, scheduledFor)).bookkept).toBe(true);
    // No longer surfaced as needing bookkeeping.
    expect(await methods.getUnbookkeptRuns(new Date(Date.now() + 1000), 100)).toHaveLength(0);
  });

  it('rotates the unbookkept window past rows whose replay keeps failing', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const early = new Date('2026-07-20T10:00:00Z');
    const late = new Date('2026-07-20T11:00:00Z');
    await methods.insertScheduleRun(
      runData(schedule, { scheduledFor: early, firedAt: early, status: 'success' }),
    );
    await methods.insertScheduleRun(
      runData(schedule, { scheduledFor: late, firedAt: late, status: 'success' }),
    );
    await ScheduleRun.updateMany({ scheduleId: schedule.id }, { $set: { bookkept: false } });

    const cutoff = new Date(Date.now() + 1000);
    const first = await methods.getUnbookkeptRuns(cutoff, 1);
    expect(first).toHaveLength(1);
    expect(new Date(first[0].firedAt!).toISOString()).toBe(early.toISOString());

    // The engine stamps every row it attempted (success or failure); the next
    // bounded read must then surface the row BEHIND it, not the same one again.
    await methods.markRunsReconciled(first);
    const second = await methods.getUnbookkeptRuns(cutoff, 1);
    expect(new Date(second[0].firedAt!).toISOString()).toBe(late.toISOString());
  });

  it('replayed bookkeeping projects the ORIGINAL firedAt, not the replay time', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const originalFiredAt = new Date('2026-07-20T12:00:03Z');
    await methods.insertScheduleRun(runData(schedule, { scheduledFor, firedAt: originalFiredAt }));
    await ScheduleRun.updateOne(
      { scheduleId: schedule.id, scheduledFor },
      { $set: { status: 'success', bookkept: false } },
    );

    // The reconciler replays minutes (or several retries) later — lastRun must
    // still show when the run actually fired, not when recovery caught up.
    await methods.finalizeBookkeeping({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      autoDisableAfterFailures: 3,
    });

    const updated = await getSchedule(schedule.id);
    expect(updated.lastRun?.firedAt?.toISOString()).toBe(originalFiredAt.toISOString());
  });
});

describe('bookkeeping policy is crash-retryable / streak-correct', () => {
  const scheduledFor = new Date('2026-07-20T12:00:00Z');

  it('re-applies auto-disable on a bookkeeping retry after the count already landed', async () => {
    const schedule = await methods.createSchedule(scheduleData({ failureCount: 2 }));
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    // First terminal error: increments to threshold (3) and disables.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'error',
      autoDisableAfterFailures: 3,
    });
    expect((await getSchedule(schedule.id)).enabled).toBe(false);
    // Simulate a crash where the count landed (countedFor set) but the disable
    // was lost: re-enable and replay via finalizeBookkeeping. The count must NOT
    // double (guard), but the disable policy must re-apply.
    await Schedule.updateOne({ id: schedule.id }, { $set: { enabled: true } });
    await methods.finalizeBookkeeping({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'error',
      autoDisableAfterFailures: 3,
    });
    const updated = await getSchedule(schedule.id);
    expect(updated.failureCount).toBe(3); // not double-counted
    expect(updated.enabled).toBe(false); // disable re-applied
  });

  it('resets the balance-skip streak on an intervening error, then interrupt, then overlap', async () => {
    const schedule = await methods.createSchedule(scheduleData({ balanceSkipCount: 4 }));
    const outcomes: Array<[Date, 'error' | 'interrupted']> = [
      [new Date('2026-07-20T01:00:00Z'), 'error'],
      [new Date('2026-07-20T02:00:00Z'), 'interrupted'],
    ];
    for (const [when, status] of outcomes) {
      await methods.insertScheduleRun(runData(schedule, { scheduledFor: when }));
      await methods.recordRunOutcome({
        scheduleId: schedule.id,
        scheduledFor: when,
        status,
        autoDisableAfterFailures: 10,
      });
      expect((await getSchedule(schedule.id)).balanceSkipCount).toBe(0);
    }
    // Also an overlap skip breaks the streak.
    await Schedule.updateOne({ id: schedule.id }, { $set: { balanceSkipCount: 3 } });
    await methods.recordSkippedRun(
      {
        scheduleId: schedule.id,
        user: schedule.user,
        scheduledFor: new Date('2026-07-20T03:00:00Z'),
        status: 'skipped_overlap',
      },
      5,
    );
    expect((await getSchedule(schedule.id)).balanceSkipCount).toBe(0);
  });
});

describe('getRunsForReconciliation fairness', () => {
  it('always includes started runs even behind a backlog of paused rows', async () => {
    const s = await methods.createSchedule(scheduleData());
    // Older paused rows + a newer started row; started must still be returned.
    for (let i = 0; i < 3; i++) {
      await methods.insertScheduleRun(
        runData(s, {
          scheduledFor: new Date(`2026-07-1${i}T12:00:00Z`),
          status: 'requires_action',
          firedAt: new Date('2020-01-01T00:00:00Z'),
        }),
      );
    }
    await methods.insertScheduleRun(
      runData(s, {
        scheduledFor: new Date('2026-07-25T12:00:00Z'),
        status: 'started',
        firedAt: new Date('2020-06-01T00:00:00Z'),
      }),
    );
    const runs = await methods.getRunsForReconciliation(new Date('2026-01-01T00:00:00Z'), 2);
    expect(runs.some((r) => r.status === 'started')).toBe(true);
  });
});

describe('deleteSchedulesByUser', () => {
  it('removes the user’s schedules and their runs', async () => {
    const userId = new mongoose.Types.ObjectId();
    const a = await methods.createSchedule(scheduleData({ user: userId }));
    await methods.createSchedule(scheduleData({ user: userId }));
    const other = await methods.createSchedule(scheduleData());
    await methods.insertScheduleRun(runData(a, { scheduledFor: new Date('2026-07-20T12:00:00Z') }));
    await methods.insertScheduleRun(
      runData(other, { scheduledFor: new Date('2026-07-20T12:00:00Z') }),
    );

    await methods.deleteSchedulesByUser(userId);

    expect(await methods.getSchedulesByUser(userId)).toHaveLength(0);
    expect(await getSchedule(other.id)).not.toBeNull();
    // The other user's run survives; the deleted user's runs are gone.
    expect(await ScheduleRun.countDocuments({ scheduleId: a.id })).toBe(0);
    expect(await ScheduleRun.countDocuments({ scheduleId: other.id })).toBe(1);
  });
});

describe('reversible account-deletion suspension', () => {
  async function rawSchedule(id: string): Promise<ISchedule | null> {
    return Schedule.findOne({ id }).lean<ISchedule>();
  }

  it('suspends under a token, fencing firing while snapshotting the prior state', async () => {
    const armedAt = new Date('2030-01-01T00:00:00Z');
    const schedule = await methods.createSchedule(scheduleData({ nextRunAt: armedAt }));
    const before = await getSchedule(schedule.id);

    await methods.suspendUserSchedulesForDeletion(schedule.user, 'attempt-1');

    const after = await getSchedule(schedule.id);
    expect(after.enabled).toBe(false);
    expect(after.nextRunAt).toBeUndefined();
    expect(after.claimToken).not.toBe(before.claimToken);
    // Reversible, NOT destructive: never marked for erasure.
    expect(after.deleting).not.toBe(true);
    expect(after.deletionSuspension?.token).toBe('attempt-1');
    expect(after.deletionSuspension?.enabled).toBe(true);
    expect(after.deletionSuspension?.nextRunAt?.getTime()).toBe(armedAt.getTime());
  });

  it('restores enabled + next-run from the snapshot and clears the suspension', async () => {
    const armedAt = new Date('2030-01-01T00:00:00Z');
    const schedule = await methods.createSchedule(scheduleData({ nextRunAt: armedAt }));
    await methods.suspendUserSchedulesForDeletion(schedule.user, 'attempt-1');

    await methods.restoreUserSchedulesFromDeletion(schedule.user, 'attempt-1');

    const restored = await getSchedule(schedule.id);
    expect(restored.enabled).toBe(true);
    expect(restored.nextRunAt?.getTime()).toBe(armedAt.getTime());
    expect(restored.deletionSuspension).toBeUndefined();
  });

  it('restores a previously DISABLED schedule as disabled with no next run', async () => {
    const schedule = await methods.createSchedule(scheduleData({ enabled: false }));
    await Schedule.updateOne({ id: schedule.id }, { $unset: { nextRunAt: 1 } });
    await methods.suspendUserSchedulesForDeletion(schedule.user, 'attempt-1');
    await methods.restoreUserSchedulesFromDeletion(schedule.user, 'attempt-1');

    const restored = await getSchedule(schedule.id);
    expect(restored.enabled).toBe(false);
    expect(restored.nextRunAt).toBeUndefined();
    expect(restored.deletionSuspension).toBeUndefined();
  });

  it('restore is fenced to the exact attempt token', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.suspendUserSchedulesForDeletion(schedule.user, 'attempt-1');

    // A different attempt's restore must not touch this suspension.
    await methods.restoreUserSchedulesFromDeletion(schedule.user, 'attempt-2');

    const after = await getSchedule(schedule.id);
    expect(after.enabled).toBe(false);
    expect(after.deletionSuspension?.token).toBe('attempt-1');
  });

  it('cannot resurrect a schedule the owner independently deleted mid-suspension', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.suspendUserSchedulesForDeletion(schedule.user, 'attempt-1');
    // The owner deletes this one schedule while the account deletion is in flight.
    await methods.markScheduleDeleting(schedule.id, schedule.user);

    await methods.restoreUserSchedulesFromDeletion(schedule.user, 'attempt-1');

    const after = await rawSchedule(schedule.id);
    expect(after?.deleting).toBe(true);
    expect(after?.enabled).toBe(false); // NOT re-enabled by restore
  });

  it('is idempotent per token — a retry does not overwrite the snapshot', async () => {
    const armedAt = new Date('2030-01-01T00:00:00Z');
    const schedule = await methods.createSchedule(scheduleData({ nextRunAt: armedAt }));
    await methods.suspendUserSchedulesForDeletion(schedule.user, 'attempt-1');
    // A retry of the SAME attempt must not re-snapshot the now-disabled state.
    await methods.suspendUserSchedulesForDeletion(schedule.user, 'attempt-1');

    const after = await getSchedule(schedule.id);
    expect(after.deletionSuspension?.enabled).toBe(true);
    expect(after.deletionSuspension?.nextRunAt?.getTime()).toBe(armedAt.getTime());
  });

  /**
   * A crash between suspend and restore leaves an ABANDONED suspension. A later attempt
   * must adopt that attempt's snapshot rather than re-snapshotting the row's current
   * (already-suspended) state — otherwise the true pre-suspension state is lost and the
   * schedule stays disabled forever once the second attempt restores.
   */
  it('a second attempt adopts the abandoned snapshot instead of capturing suspended state', async () => {
    const armedAt = new Date('2030-01-01T00:00:00Z');
    const schedule = await methods.createSchedule(scheduleData({ nextRunAt: armedAt }));
    await methods.suspendUserSchedulesForDeletion(schedule.user, 'attempt-1');

    // attempt-1's process died without restoring; attempt-2 now suspends the same rows.
    await methods.suspendUserSchedulesForDeletion(schedule.user, 'attempt-2');

    const suspended = await getSchedule(schedule.id);
    expect(suspended.deletionSuspension?.token).toBe('attempt-2');
    // The ORIGINAL pre-suspension state, not the suspended state attempt-2 observed.
    expect(suspended.deletionSuspension?.enabled).toBe(true);
    expect(suspended.deletionSuspension?.nextRunAt?.getTime()).toBe(armedAt.getTime());

    await methods.restoreUserSchedulesFromDeletion(schedule.user, 'attempt-2');
    const restored = await getSchedule(schedule.id);
    expect(restored.enabled).toBe(true);
    expect(restored.nextRunAt?.getTime()).toBe(armedAt.getTime());
    expect(restored.deletionSuspension).toBeUndefined();
  });

  /**
   * The restore's callers cannot retry it later: a cancelled deletion restores while the
   * user-deletion fence is still armed and then releases that fence, after which nothing
   * re-drives this. A single transient write failure would therefore leave a LIVE account
   * holding silently disabled, next-run-less schedules.
   */
  it('retries a transient write failure instead of stranding the rows disabled', async () => {
    const armedAt = new Date('2030-01-01T00:00:00Z');
    const schedule = await methods.createSchedule(scheduleData({ nextRunAt: armedAt }));
    await methods.suspendUserSchedulesForDeletion(schedule.user, 'attempt-1');

    const bulkWrite = jest.spyOn(Schedule, 'bulkWrite');
    bulkWrite.mockImplementationOnce(() => {
      throw new Error('transient primary stepdown');
    });

    await methods.restoreUserSchedulesFromDeletion(schedule.user, 'attempt-1');
    bulkWrite.mockRestore();

    const restored = await getSchedule(schedule.id);
    expect(restored.enabled).toBe(true);
    expect(restored.nextRunAt?.getTime()).toBe(armedAt.getTime());
    expect(restored.deletionSuspension).toBeUndefined();
  });

  /** Retrying is only safe because each attempt re-reads the rows STILL carrying the
   *  token: a partially-applied unordered write converges on exactly the stragglers, and
   *  an already-restored row is simply no longer in the set. */
  it('converges on the stragglers of a partially applied restore', async () => {
    const userId = new mongoose.Types.ObjectId();
    const first = await methods.createSchedule(scheduleData({ user: userId }));
    const second = await methods.createSchedule(scheduleData({ user: userId }));
    await methods.suspendUserSchedulesForDeletion(userId, 'attempt-1');

    // Exactly what a partially-applied unordered bulkWrite leaves behind: one row already
    // restored and out of the token set, one still suspended.
    await methods.restoreUserSchedulesFromDeletion(userId, 'attempt-1');
    await Schedule.updateOne(
      { id: second.id },
      {
        $set: {
          enabled: false,
          deletionSuspension: { token: 'attempt-1', enabled: true },
        },
        $unset: { nextRunAt: 1 },
      },
    );

    await methods.restoreUserSchedulesFromDeletion(userId, 'attempt-1');

    for (const id of [first.id, second.id]) {
      const restored = await getSchedule(id);
      expect(restored.enabled).toBe(true);
      expect(restored.deletionSuspension).toBeUndefined();
    }
  });

  it('a successful deletion removes suspended rows and their snapshots', async () => {
    const userId = new mongoose.Types.ObjectId();
    const schedule = await methods.createSchedule(scheduleData({ user: userId }));
    await methods.suspendUserSchedulesForDeletion(userId, 'attempt-1');

    await methods.deleteSchedulesByUser(userId);

    expect(await rawSchedule(schedule.id)).toBeNull();
  });
});

describe('acquireManualRunLease / releaseLease', () => {
  it('serializes concurrent run-now attempts and can be released without advancing', async () => {
    const schedule = await methods.createSchedule(
      scheduleData({ nextRunAt: new Date('2026-08-01T12:00:00Z') }),
    );
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        methods.acquireManualRunLease(schedule.id, schedule.user, 60_000),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);

    await methods.releaseLease(schedule.id);
    const afterRelease = await getSchedule(schedule.id);
    expect(afterRelease.leaseUntil).toBeUndefined();
    expect(afterRelease.leaseBy).toBeUndefined();
    // release must NOT reschedule the next automatic occurrence
    expect(afterRelease.nextRunAt?.toISOString()).toBe('2026-08-01T12:00:00.000Z');

    const reacquired = await methods.acquireManualRunLease(schedule.id, schedule.user, 60_000);
    // Returns the fresh claim token (truthy) rather than a boolean.
    expect(reacquired).toBeTruthy();
  });

  it('returns the FRESH row (reflecting an edit) with a new claim token', async () => {
    const schedule = await methods.createSchedule(scheduleData({ name: 'original' }));
    // An edit commits after a caller read the schedule but before the lease is taken.
    await methods.updateScheduleById(schedule.id, schedule.user, { name: 'edited' });
    const leased = await methods.acquireManualRunLease(schedule.id, schedule.user, 60_000);
    // The lease returns the post-image, so a manual fire uses the edited snapshot.
    expect(leased?.name).toBe('edited');
    expect(leased?.claimToken).toBeTruthy();
  });

  it('blocks against a held engine lease and rejects a non-owner', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const claimed = await methods.claimDueSchedule({ instanceId: 'engine-1', leaseMs: 60_000 });
    expect(claimed?.id).toBe(schedule.id);
    expect(await methods.acquireManualRunLease(schedule.id, schedule.user, 60_000)).toBeNull();
    expect(
      await methods.acquireManualRunLease(schedule.id, new mongoose.Types.ObjectId(), 60_000),
    ).toBeNull();
  });

  it('uses a unique per-lease holder so a stale run-now cannot strip a replacement lease', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const first = await methods.acquireManualRunLease(schedule.id, schedule.user, 60_000);
    expect(first?.leaseBy).toMatch(/^manual:/);
    // Release and re-acquire (a fresh run-now): the replacement lease has a DIFFERENT holder.
    await methods.releaseLease(schedule.id);
    const second = await methods.acquireManualRunLease(schedule.id, schedule.user, 60_000);
    expect(second?.leaseBy).toMatch(/^manual:/);
    expect(second?.leaseBy).not.toBe(first?.leaseBy);
    // A stalled fire from the FIRST lease releasing by its (old) holder must NOT clear the
    // second lease — the unique holder makes releaseLeaseByHolder no-op there.
    await methods.releaseLeaseByHolder(schedule.id, first!.leaseBy!);
    const afterStale = await getSchedule(schedule.id);
    expect(afterStale.leaseBy).toBe(second?.leaseBy);
    expect(afterStale.leaseUntil).toBeDefined();
    // Releasing by the CURRENT holder does clear it.
    await methods.releaseLeaseByHolder(schedule.id, second!.leaseBy!);
    const cleared = await getSchedule(schedule.id);
    expect(cleared.leaseBy).toBeUndefined();
  });
});

describe('deferSchedule', () => {
  it('keeps the run due but unclaimed until the time, and lets a manual run through', async () => {
    const due = new Date(Date.now() - 60_000);
    const { id, user } = await methods.createSchedule(scheduleData({ nextRunAt: due }));
    const claimed = await methods.claimDueSchedule({ instanceId: 'w1', leaseMs: 60_000 });
    const wait = { scheduledFor: due, until: new Date(due.getTime() + 300_000), servers: ['CS'] };
    expect(await methods.deferSchedule(id, 'other', new Date(), wait)).toBe(false);
    const later = new Date(Date.now() + 60_000);
    expect(await methods.deferSchedule(id, claimed!.claimToken!, later, wait)).toBe(true);
    expect((await getSchedule(id)).mcpWait).toEqual(wait);

    expect(await methods.claimDueSchedule({ instanceId: 'w2', leaseMs: 60_000 })).toBeNull();
    expect(await methods.getDueSchedules(new Date(0), 10)).toEqual([]);
    expect((await getSchedule(id)).nextRunAt?.getTime()).toBe(due.getTime());

    const manual = await methods.acquireManualRunLease(id, user, 60_000);
    expect(manual?.id).toBe(id);
    await methods.releaseLease(id, manual!.claimToken);

    await Schedule.updateOne({ id }, { $set: { recheckAt: new Date(Date.now() - 1) } });
    expect((await methods.claimDueSchedule({ instanceId: 'w2', leaseMs: 60_000 }))?.id).toBe(id);
  });
});

describe('decideScheduleWait', () => {
  const due = new Date(Date.now() - 60_000);
  const waiting = async () => {
    const { id, user } = await methods.createSchedule(scheduleData({ nextRunAt: due }));
    const claimed = await methods.claimDueSchedule({ instanceId: 'w1', leaseMs: 60_000 });
    const wait = { scheduledFor: due, until: new Date(due.getTime() + 300_000), servers: ['CS'] };
    const later = new Date(Date.now() + 60_000);
    await methods.deferSchedule(id, claimed!.claimToken!, later, wait);
    return { id, user, wait };
  };

  it('lets the run be claimed at once, with the decision on it', async () => {
    const { id, user } = await waiting();
    const decided = await methods.decideScheduleWait(id, user, due, 'skip');
    expect(decided?.mcpWait?.decision).toBe('skip');
    const claimed = await methods.claimDueSchedule({ instanceId: 'w2', leaseMs: 60_000 });
    expect(claimed).toMatchObject({ id, mcpWait: { decision: 'skip' } });
  });

  it('has a check already going step aside', async () => {
    const { id, user, wait } = await waiting();
    await Schedule.updateOne({ id }, { $unset: { recheckAt: 1 } });
    const checking = await methods.claimDueSchedule({ instanceId: 'w1', leaseMs: 60_000 });
    await methods.decideScheduleWait(id, user, due, 'run');
    expect(await methods.revalidateClaim(id, checking!.claimToken!, true)).toBe(false);
    const again = new Date(Date.now() + 60_000);
    expect(await methods.deferSchedule(id, checking!.claimToken!, again, wait)).toBe(false);
    expect((await getSchedule(id)).mcpWait?.decision).toBe('run');
  });

  it('refuses another owner, another occurrence, and one that is over', async () => {
    const { id, user } = await waiting();
    const stranger = new mongoose.Types.ObjectId().toString();
    expect(await methods.decideScheduleWait(id, stranger, due, 'run')).toBeNull();
    const other = new Date(due.getTime() + 1);
    expect(await methods.decideScheduleWait(id, user, other, 'run')).toBeNull();
    await Schedule.updateOne({ id }, { $set: { nextRunAt: new Date(Date.now() + 60_000) } });
    expect(await methods.decideScheduleWait(id, user, due, 'run')).toBeNull();
  });
});

describe('a run skipped for a server', () => {
  it('keeps the servers for the card and never counts as a failure', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await Schedule.updateOne({ id: schedule.id }, { $set: { failureCount: 2 } });
    const mcp = [{ server: 'CS', status: 'mcp_unavailable' as const, skipped: true as const }];
    const scheduledFor = new Date('2026-07-20T12:00:00Z');
    const run = { scheduleId: schedule.id, user: schedule.user, scheduledFor };
    await methods.recordSkippedRun({ ...run, status: 'skipped_mcp', mcp }, 5);
    const updated = await getSchedule(schedule.id);
    expect(updated.enabled).toBe(true);
    expect(updated.failureCount).toBe(2);
    expect(updated.lastRun).toMatchObject({ status: 'skipped_mcp', mcp });
    expect((await getRun(schedule.id, scheduledFor)).status).toBe('skipped_mcp');
  });
});

describe('scheduled resume lease fencing', () => {
  it('atomically consumes the same live config generation and releases its lease', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const fence = await methods.acquireResumeLease(schedule.id, 0, true, 60_000);

    expect(fence?.claimToken).toBeTruthy();
    expect(fence?.leaseBy).toMatch(/^resume:/);
    await expect(
      methods.consumeResumeLease(schedule.id, fence!.claimToken!, fence!.leaseBy!, true, 0),
    ).resolves.toBe(true);
    const consumed = await getSchedule(schedule.id);
    expect(consumed.leaseUntil).toBeUndefined();
    expect(consumed.leaseBy).toBeUndefined();
  });

  it('rejects an owner edit that wins before the final resume handoff', async () => {
    const schedule = await methods.createSchedule(scheduleData({ name: 'before' }));
    const fence = await methods.acquireResumeLease(schedule.id, 0, true, 60_000);
    await methods.updateScheduleById(schedule.id, schedule.user, { name: 'after' });

    await expect(
      methods.consumeResumeLease(schedule.id, fence!.claimToken!, fence!.leaseBy!, true, 0),
    ).resolves.toBe(false);
    // Owner edits intentionally leave the in-flight holder fields intact. The stale
    // resume can release only its unique holder without touching any newer takeover.
    expect((await getSchedule(schedule.id)).leaseBy).toBe(fence!.leaseBy);
    await methods.releaseLeaseByHolder(schedule.id, fence!.leaseBy!);
    expect((await getSchedule(schedule.id)).leaseBy).toBeUndefined();
  });
});

describe('claim-token fencing (stale worker cannot mutate an edited/deleted schedule)', () => {
  it('an owner edit rotates the token so a stale disable/advance no-ops and revalidate fails', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const claim = await methods.claimDueSchedule({ instanceId: 'w1', leaseMs: 60_000 });
    const staleToken = claim!.claimToken!;
    expect(staleToken).toBeTruthy();
    // The stale worker still holds a valid claim until the owner edits.
    expect(await methods.revalidateClaim(schedule.id, staleToken)).toBe(true);

    // Owner edits (re-enable / rename) — updateScheduleById rotates the claim token.
    await methods.updateScheduleById(schedule.id, schedule.user, { name: 'renamed' });

    // The stale worker's fenced writes now match nothing.
    await methods.disableSchedule(schedule.id, 'too_many_failures', staleToken);
    await methods.advanceSchedule(
      schedule.id,
      new Date('2030-01-01T00:00:00Z'),
      claim!.nextRunAt,
      staleToken,
    );
    const after = await methods.getScheduleById(schedule.id);
    expect(after!.enabled).toBe(true); // stale disable no-op'd
    expect(after!.disabledReason).toBeUndefined();
    expect(after!.nextRunAt?.getTime()).toBe(claim!.nextRunAt?.getTime()); // stale advance no-op'd
    expect(await methods.revalidateClaim(schedule.id, staleToken)).toBe(false);
  });

  it('revalidateClaim fails once the lease expires (a re-claim could be imminent)', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const claim = await methods.claimDueSchedule({ instanceId: 'w1', leaseMs: -1 }); // already expired
    expect(await methods.revalidateClaim(schedule.id, claim!.claimToken!)).toBe(false);
  });
});

describe('owner edit clears a dead paused card', () => {
  const scheduledFor = new Date('2026-07-20T12:00:00Z');

  /** Projects a `requires_action` card whose run captured revision 0, matching a real
   *  fire: the reservation stamps the config generation on the run row. */
  async function pauseUnderRevisionZero(): Promise<ISchedule> {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.insertScheduleRun(runData(schedule, { scheduledFor, configRevision: 0 }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'convo-paused',
      autoDisableAfterFailures: 3,
    });
    const paused = await getSchedule(schedule.id);
    expect(paused.lastRun?.status).toBe('requires_action');
    return schedule;
  }

  it('a rename drops the pause the stale approval can no longer clear', async () => {
    const schedule = await pauseUnderRevisionZero();
    const edited = await methods.updateScheduleById(schedule.id, schedule.user, {
      name: 'renamed',
    });
    expect(edited?.name).toBe('renamed');
    expect(edited?.configRevision).toBe(1);
    expect(edited?.lastRun).toBeUndefined();
  });

  it('drops a pause projected between the two writes of a disabling edit', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.insertScheduleRun(runData(schedule, { scheduledFor, configRevision: 0 }));
    const write = Schedule.collection.findOneAndUpdate.bind(Schedule.collection);
    const pending = jest
      .spyOn(Schedule.collection, 'findOneAndUpdate')
      .mockImplementationOnce(async (...args) => {
        const row = await write(...args);
        await methods.recordRunOutcome({
          scheduleId: schedule.id,
          scheduledFor,
          status: 'requires_action',
          autoDisableAfterFailures: 3,
        });
        return row;
      });
    try {
      const edited = await methods.updateScheduleById(
        schedule.id,
        schedule.user,
        { enabled: false },
        undefined,
        { expectedConfigRevision: 0 },
      );
      expect(edited).toMatchObject({ enabled: false, configRevision: 1 });
      expect(edited?.lastRun).toBeUndefined();
    } finally {
      pending.mockRestore();
    }
  });

  it('a disabling edit drops the pause (no future occurrence would repair it)', async () => {
    const schedule = await pauseUnderRevisionZero();
    const edited = await methods.updateScheduleById(schedule.id, schedule.user, { enabled: false });
    expect(edited?.enabled).toBe(false);
    expect(edited?.lastRun).toBeUndefined();
  });

  it('preserves a terminal success card across an edit', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.insertScheduleRun(runData(schedule, { scheduledFor, configRevision: 0 }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      conversationId: 'convo-ok',
      autoDisableAfterFailures: 3,
    });
    const edited = await methods.updateScheduleById(schedule.id, schedule.user, {
      name: 'renamed',
    });
    expect(edited?.lastRun?.status).toBe('success');
    expect(edited?.lastRun?.conversationId).toBe('convo-ok');
  });

  /** A resume terminalizes the paused occurrence between the handler's read and the
   *  edit; the clear is fenced on the card STILL being the pause, so the settled result
   *  survives rather than being cleared on a stale pre-read. */
  it('preserves a terminal outcome that races the edit ahead of it', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.insertScheduleRun(runData(schedule, { scheduledFor, configRevision: 0 }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'convo-1',
      autoDisableAfterFailures: 3,
    });
    // The pause settles to interrupted before the edit lands.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'interrupted',
      error: 'stopped',
      autoDisableAfterFailures: 3,
    });
    const edited = await methods.updateScheduleById(schedule.id, schedule.user, {
      name: 'renamed',
    });
    expect(edited?.lastRun?.status).toBe('interrupted');
  });

  it('a stale-revision pause cannot resurrect the cleared card', async () => {
    const schedule = await pauseUnderRevisionZero();
    await methods.updateScheduleById(schedule.id, schedule.user, { name: 'renamed' });
    // The run row is still `requires_action` under revision 0; a reconciliation re-affirm
    // of the pause must not re-stamp the card now that the schedule advanced to revision 1.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'convo-paused',
      autoDisableAfterFailures: 3,
    });
    const after = await getSchedule(schedule.id);
    expect(after.lastRun).toBeUndefined();
  });

  it('a stale old-revision terminal outcome cannot overwrite the edited card or counters', async () => {
    const schedule = await pauseUnderRevisionZero();
    await methods.updateScheduleById(schedule.id, schedule.user, { name: 'renamed' });
    // The dead occurrence (revision 0) finally settles; its bookkeeping is revision-fenced,
    // so it neither re-projects the card nor advances counters on the revision-1 schedule.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      conversationId: 'convo-paused',
      autoDisableAfterFailures: 3,
    });
    const after = await getSchedule(schedule.id);
    expect(after.lastRun).toBeUndefined();
    expect(after.runCount).toBe(0);
  });
});

describe('schedule deletion is retryable', () => {
  /**
   * The mark is the FIRST of several teardown steps (read active runs, abort their
   * jobs, prune checkpoints, erase when drained). A one-shot mark made every retry
   * answer 404 after any of those threw, stranding the schedule with its job and
   * checkpoint alive until the background expiry windows.
   */
  it('re-marks an already-deleting schedule so the caller can re-drive teardown', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const first = await methods.markScheduleDeleting(schedule.id, schedule.user);
    expect(first).not.toBeNull();

    const retry = await methods.markScheduleDeleting(schedule.id, schedule.user);
    expect(retry).not.toBeNull();
    expect(retry!.deleting).toBe(true);
    expect(retry!.enabled).toBe(false);
    // The token rotates again, which only re-fences stale workers.
    expect(retry!.claimToken).not.toBe(first!.claimToken);
  });

  it('still refuses a schedule owned by someone else', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const other = new mongoose.Types.ObjectId();
    expect(await methods.markScheduleDeleting(schedule.id, other)).toBeNull();
  });
});

describe('unarmed-schedule recovery', () => {
  /**
   * Creation arms in a second write, so a crash or a failed arm leaves a row that looks
   * enabled to its owner and occupies a slot while claimDueSchedule — which sorts on
   * nextRunAt — can never select it.
   */
  it('finds enabled schedules with no nextRunAt and arms them', async () => {
    const schedule = await methods.createSchedule({ ...scheduleData(), nextRunAt: undefined });
    expect((await getSchedule(schedule.id)).nextRunAt).toBeUndefined();

    const unarmed = await methods.getUnarmedSchedules(10);
    expect(unarmed.map((s) => s.id)).toContain(schedule.id);

    const when = new Date('2030-01-01T00:00:00.000Z');
    await methods.armSchedule(schedule.id, when);
    expect((await getSchedule(schedule.id)).nextRunAt?.getTime()).toBe(when.getTime());
    // Now armed, so it drops out of the sweep.
    expect((await methods.getUnarmedSchedules(10)).map((s) => s.id)).not.toContain(schedule.id);
  });

  it('never disturbs a schedule that armed itself in the meantime', async () => {
    const schedule = await methods.createSchedule({ ...scheduleData(), nextRunAt: undefined });
    const real = new Date('2030-06-01T00:00:00.000Z');
    await methods.armSchedule(schedule.id, real);

    // A concurrent sweep pass computed its own value from a stale read.
    await methods.armSchedule(schedule.id, new Date('2030-01-01T00:00:00.000Z'));

    expect((await getSchedule(schedule.id)).nextRunAt?.getTime()).toBe(real.getTime());
  });

  it('excludes disabled and deleting schedules from the sweep', async () => {
    const disabled = await methods.createSchedule({
      ...scheduleData(),
      nextRunAt: undefined,
      enabled: false,
    });
    const deleting = await methods.createSchedule({ ...scheduleData(), nextRunAt: undefined });
    await methods.markScheduleDeleting(deleting.id, deleting.user);

    const ids = (await methods.getUnarmedSchedules(10)).map((s) => s.id);
    expect(ids).not.toContain(disabled.id);
    expect(ids).not.toContain(deleting.id);
  });
});

describe('card projection fences (regressions in the ordered projection)', () => {
  /**
   * The terminal path passes the row's revision to projectLastRun; the pause path did
   * not. An owner edit landing between fire and approval therefore got the OLD config's
   * pause stamped on it, and because the later terminal write IS revision-fenced it
   * could never replace that status — the card stuck on "Needs approval".
   */
  it('does not stamp a pause onto a schedule edited after the run started', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-07-26T10:00:00.000Z');
    const runRevision = (await getSchedule(schedule.id)).configRevision;
    await methods.insertScheduleRun(
      runData(schedule, { scheduledFor, configRevision: runRevision }),
    );
    await methods.updateScheduleById(schedule.id, schedule.user, { name: 'renamed' });

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'convo-1',
      autoDisableAfterFailures: 3,
    });

    // The row still pauses (the generation really is waiting) but the edited
    // schedule's card is not stamped by the superseded config.
    expect(await getRun(schedule.id, scheduledFor)).toMatchObject({ status: 'requires_action' });
    expect((await getSchedule(schedule.id)).lastRun).toBeUndefined();
  });

  /**
   * A skip wrote `lastRun` directly, dropping the `scheduledFor` ordering marker that
   * projectLastRun keys off — so the NEXT projection saw an absent marker and let an
   * older occurrence's result overwrite the newer skip.
   */
  /**
   * The pause wins its row transition and THEN projects, so a resume that terminalizes
   * in between leaves exactly this state: row still active, card already settled for the
   * SAME occurrence. Occurrence ordering alone permits the pause (equal `scheduledFor`),
   * which would pin the card to "Needs approval" for a run that had already finished —
   * and nothing corrects it until the next occurrence runs.
   *
   * The interleaving needs two concurrent writers, but the state it produces does not:
   * constructing it directly tests the guard on exactly the input it exists for.
   */
  it('refuses to walk an occurrence card back from a settled status to a pause', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-07-26T10:00:00.000Z');
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    // The resumed generation already settled this occurrence's card.
    await mongoose.models.Schedule.updateOne(
      { id: schedule.id },
      {
        $set: {
          lastRun: {
            status: 'success',
            firedAt: new Date(),
            scheduledFor,
            conversationId: 'convo-1',
          },
        },
      },
    );

    // The in-flight pause now lands for that same occurrence.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'convo-1',
      autoDisableAfterFailures: 3,
    });

    expect((await getSchedule(schedule.id)).lastRun?.status).toBe('success');
  });

  it('still projects a pause when the occurrence card is not yet settled', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-07-26T10:00:00.000Z');
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'convo-1',
      autoDisableAfterFailures: 3,
    });

    expect((await getSchedule(schedule.id)).lastRun?.status).toBe('requires_action');
  });

  it('keeps the occurrence marker when recording a skip', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const older = new Date('2026-07-26T10:00:00.000Z');
    const newer = new Date('2026-07-26T11:00:00.000Z');
    await methods.insertScheduleRun(runData(schedule, { scheduledFor: older }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: older,
      status: 'requires_action',
      conversationId: 'convo-older',
      autoDisableAfterFailures: 3,
    });

    // The newer occurrence is skipped for balance while the older one sits paused.
    await methods.recordSkippedRun(
      {
        scheduleId: schedule.id,
        scheduledFor: newer,
        user: schedule.user,
        status: 'skipped_balance',
        firedAt: new Date(),
      },
      5,
    );
    expect((await getSchedule(schedule.id)).lastRun?.status).toBe('skipped_balance');

    // The older occurrence then resumes and finishes. It must NOT roll the card back.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: older,
      status: 'success',
      conversationId: 'convo-older',
      autoDisableAfterFailures: 3,
    });

    expect((await getSchedule(schedule.id)).lastRun?.status).toBe('skipped_balance');
  });
});

describe('auto-disable carries the run config generation', () => {
  /**
   * The auto-disable policy re-reads the schedule and then writes, so the decision and
   * the write are not atomic. Carrying the run's config generation on the write closes
   * that window: an owner edit landing inside it rotates configRevision, and the stale
   * decision no longer applies.
   *
   * NOTE the ordinary re-enable path is NOT this scenario — `updateSchedule` zeroes
   * failureCount/balanceSkipCount when re-enabling, so a re-enabled schedule cannot be
   * sitting at the threshold. The state below is reached only through the read→write
   * window itself, which is why it is constructed directly.
   */
  it('does not disable when the run config generation is stale', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const runRevision = (await getSchedule(schedule.id)).configRevision;
    // A plain rename — NOT a re-enable, so the counters are deliberately left alone.
    await methods.updateScheduleById(schedule.id, schedule.user, { name: 'renamed' });
    expect((await getSchedule(schedule.id)).configRevision).toBeGreaterThan(runRevision!);
    // At threshold and still enabled: what a decision made just before that edit saw.
    await mongoose.models.Schedule.updateOne({ id: schedule.id }, { $set: { failureCount: 5 } });

    const stale = new Date('2026-07-26T11:00:00.000Z');
    await methods.insertScheduleRun(
      runData(schedule, { scheduledFor: stale, configRevision: runRevision }),
    );
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: stale,
      status: 'error',
      error: 'stale decision',
      autoDisableAfterFailures: 1,
    });

    expect((await getSchedule(schedule.id)).enabled).toBe(true);
  });

  /**
   * The threshold read and the disable write are separate statements. A concurrent
   * success resets the failure streak in between, so a revision-only fence would still
   * let the stale decision disable a schedule whose streak had just been cleared.
   */
  it('does not disable once a concurrent success reset the failure streak', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const current = await getSchedule(schedule.id);
    await mongoose.models.Schedule.updateOne({ id: schedule.id }, { $set: { failureCount: 5 } });

    // The decision was made on failureCount >= 5; a success then zeroed it.
    await mongoose.models.Schedule.updateOne({ id: schedule.id }, { $set: { failureCount: 0 } });
    await methods.disableSchedule(
      schedule.id,
      'too_many_failures',
      undefined,
      current.configRevision,
      {
        failureCount: { $gte: 5 },
      },
    );

    expect((await getSchedule(schedule.id)).enabled).toBe(true);
  });

  it('still disables when the streak is intact', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const current = await getSchedule(schedule.id);
    await mongoose.models.Schedule.updateOne({ id: schedule.id }, { $set: { failureCount: 5 } });

    await methods.disableSchedule(
      schedule.id,
      'too_many_failures',
      undefined,
      current.configRevision,
      {
        failureCount: { $gte: 5 },
      },
    );

    expect(await getSchedule(schedule.id)).toMatchObject({
      enabled: false,
      disabledReason: 'too_many_failures',
    });
  });

  it('still auto-disables when the run matches the current config generation', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-07-26T10:00:00.000Z');
    const current = await getSchedule(schedule.id);
    await methods.insertScheduleRun(
      runData(schedule, { scheduledFor, configRevision: current.configRevision }),
    );

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'error',
      error: 'boom',
      autoDisableAfterFailures: 1,
    });

    expect(await getSchedule(schedule.id)).toMatchObject({
      enabled: false,
      disabledReason: 'too_many_failures',
    });
  });
});

describe('reserveStartedRun duplicate reporting', () => {
  /**
   * The caller has to tell "another worker is still running this" from "this occurrence
   * already finished and was merely never advanced past" — they need opposite handling,
   * and a bare `duplicate` cannot distinguish them.
   */
  it('reports the existing row status on a duplicate', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-07-26T10:00:00.000Z');
    const base = {
      scheduleId: schedule.id,
      scheduledFor,
      user: schedule.user,
      firedAt: new Date(),
    };
    await methods.reserveStartedRun({ ...base, conversationId: 'first' });

    const active = await methods.reserveStartedRun({ ...base, conversationId: 'second' });
    expect(active).toMatchObject({ conflict: 'duplicate', existingStatus: 'started' });

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      autoDisableAfterFailures: 3,
    });

    const settled = await methods.reserveStartedRun({ ...base, conversationId: 'third' });
    expect(settled).toMatchObject({ conflict: 'duplicate', existingStatus: 'success' });
  });
});

describe('run reservation database error formats', () => {
  const conflicts = [
    {
      conflict: 'duplicate',
      keyPattern: { scheduleId: 1, scheduledFor: 1 },
      index: 'scheduleId_1_scheduledFor_1',
    },
    { conflict: 'overlap', keyPattern: { scheduleId: 1 }, index: 'scheduleId_1' },
    { conflict: 'slot-taken', keyPattern: { capacitySlot: 1 }, index: 'capacitySlot_1' },
  ] as const;

  describe.each(['keyPattern', 'errmsg', 'message'] as const)('%s', (format) => {
    it.each(conflicts)(
      'classifies $conflict on admission',
      async ({ conflict, keyPattern, index }) => {
        const schedule = await methods.createSchedule(scheduleData());
        const data = runData(schedule);
        await ScheduleRun.create({ ...data, status: 'success' });
        const error = {
          code: 11000,
          ...(format === 'keyPattern'
            ? { keyPattern }
            : { [format]: `E11000 duplicate key error collection: scheduleruns index: ${index}` }),
        };
        // Inject the external database response shape; the occurrence lookup remains real.
        jest.spyOn(ScheduleRun, 'create').mockRejectedValueOnce(error);
        await expect(methods.reserveStartedRun(data)).resolves.toEqual(
          conflict === 'duplicate' ? { conflict, existingStatus: 'success' } : { conflict },
        );
      },
    );

    it.each(conflicts.filter(({ conflict }) => conflict !== 'duplicate'))(
      'classifies $conflict on approval resume',
      async ({ conflict, keyPattern, index }) => {
        const error = {
          code: 11000,
          ...(format === 'keyPattern'
            ? { keyPattern }
            : { [format]: `E11000 duplicate key error collection: scheduleruns index: ${index}` }),
        };
        jest.spyOn(ScheduleRun, 'findOneAndUpdate').mockImplementationOnce(() => {
          throw error;
        });
        await expect(methods.markRunResumeClaimed('schedule', new Date(), 0)).resolves.toEqual({
          conflict,
        });
      },
    );
  });

  it.each(['started', 'requires_action', 'success'] as const)(
    'preserves the existing %s occurrence status without keyPattern or keyValue',
    async (status) => {
      const schedule = await methods.createSchedule(scheduleData());
      const data = runData(schedule);
      await ScheduleRun.create({ ...data, status });
      jest.spyOn(ScheduleRun, 'create').mockRejectedValueOnce({
        code: 11000,
        message:
          'E11000 duplicate key error collection: scheduleruns index: scheduleId_1_scheduledFor_1 dup key: { scheduleId: "schedule" }',
      });
      await expect(methods.reserveStartedRun(data)).resolves.toEqual({
        conflict: 'duplicate',
        existingStatus: status,
      });
    },
  );

  it('prefers keyPattern over a contradictory index name', async () => {
    jest.spyOn(ScheduleRun, 'create').mockRejectedValueOnce({
      code: 11000,
      keyPattern: { capacitySlot: 1 },
      message: 'E11000 duplicate key error collection: scheduleruns index: scheduleId_1',
    });
    await expect(methods.reserveStartedRun({})).resolves.toEqual({ conflict: 'slot-taken' });
  });

  it.each([
    { code: 11000 },
    { code: 42, message: 'index: scheduleId_1' },
    { code: 11000, message: 'index: scheduleId_1_extra' },
    { code: 11000, message: 'index: prefix_scheduleId_1' },
    { code: 11000, message: 'index: unrelated dup key: { value: "index: scheduleId_1" }' },
    { code: 11000, keyPattern: {}, message: 'index: scheduleId_1' },
    { code: 11000, keyPattern: { scheduleId: 1, unexpected: 1 } },
    { code: 11000, keyPattern: { scheduledFor: 1 } },
    { code: 11000, message: 123 },
    new Error('connection lost'),
  ])('rethrows unrecognized errors: %j', async (error) => {
    jest.spyOn(ScheduleRun, 'create').mockRejectedValueOnce(error);
    await expect(methods.reserveStartedRun({})).rejects.toBe(error);
    jest.spyOn(ScheduleRun, 'findOneAndUpdate').mockImplementationOnce(() => {
      throw error;
    });
    await expect(methods.markRunResumeClaimed('schedule', new Date(), 0)).rejects.toBe(error);
  });
});

describe('deleteScheduleRun conversation fence', () => {
  it('deletes only the reservation the caller inserted', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-07-26T12:00:00.000Z');
    await methods.reserveStartedRun({
      scheduleId: schedule.id,
      scheduledFor,
      user: schedule.user,
      conversationId: 'conv-mine',
      firedAt: new Date(),
    });

    // Another fire's id must not match: this is what makes the rollback safe without
    // consulting lease ownership, which the preflight can outlive.
    await methods.deleteScheduleRun(schedule.id, scheduledFor, 'started', 'conv-theirs');
    expect(await methods.getActiveRunsForSchedule(schedule.id)).toHaveLength(1);

    await methods.deleteScheduleRun(schedule.id, scheduledFor, 'started', 'conv-mine');
    expect(await methods.getActiveRunsForSchedule(schedule.id)).toHaveLength(0);
  });

  it('still honors the status fence so a settled run is never rolled back', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-07-26T13:00:00.000Z');
    await methods.reserveStartedRun({
      scheduleId: schedule.id,
      scheduledFor,
      user: schedule.user,
      conversationId: 'conv-mine',
      firedAt: new Date(),
    });
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      autoDisableAfterFailures: 5,
    });

    await methods.deleteScheduleRun(schedule.id, scheduledFor, 'started', 'conv-mine');

    const runs = await methods.getRunsForReconciliation(new Date(Date.now() + 1000), 10);
    expect(runs).toHaveLength(0);
    expect(await methods.getScheduleById(schedule.id)).toMatchObject({
      lastRun: expect.objectContaining({ status: 'success' }),
    });
  });
});

describe('erasure leaves an idempotency tombstone', () => {
  it('retains the create key so a late retry cannot resurrect deleted work', async () => {
    const user = new mongoose.Types.ObjectId();
    const schedule = await methods.createSchedule(
      scheduleData({
        user,
        deleting: true,
        nextRunAt: undefined,
        clientRequestId: 'late-retry-key',
        clientRequestDigest: 'digest-1',
      }),
    );

    await expect(methods.eraseScheduleIfDrained(schedule.id)).resolves.toBe(true);

    // The content is gone, the identity is not: a create retry with this key must
    // resolve to the tombstone (the handler answers 410 on deleting rows) instead
    // of missing entirely and recreating the recurring work the owner deleted.
    const tombstone = await methods.getScheduleByClientRequestId(user, 'late-retry-key');
    expect(tombstone).not.toBeNull();
    expect(tombstone?.erased).toBe(true);
    expect(tombstone?.deleting).toBe(true);
    expect(tombstone?.clientRequestDigest).toBe('digest-1');
    // ALLOWLIST semantics: everything except the replay-detection identity is gone,
    // derived from the live schema paths so fields added later cannot leak either.
    const contentKeys = Object.keys(tombstone ?? {}).filter(
      (key) =>
        ![
          '_id',
          '__v',
          'id',
          'user',
          'tenantId',
          'clientRequestId',
          'clientRequestDigest',
          'deleting',
          'erased',
          'erasedAt',
          'enabled',
          'createdAt',
          'updatedAt',
        ].includes(key),
    );
    expect(contentKeys).toEqual([]);
    expect(tombstone?.prompt).toBeUndefined();
    expect(tombstone?.name).toBeUndefined();
    expect(tombstone?.cadence).toBeUndefined();
    expect(tombstone?.timezone).toBeUndefined();

    // Tombstones are inert to every sweep: re-erasing or re-deleting them forever
    // would pin the bounded windows.
    const sweepRows = await methods.getDeletingSchedules(50);
    expect(sweepRows.some((row) => row.id === schedule.id)).toBe(false);
    const retryIds = await methods.getDeletingScheduleIds(user, 50);
    expect(retryIds).not.toContain(schedule.id);
  });

  it('hard-deletes rows that never carried a create key', async () => {
    const user = new mongoose.Types.ObjectId();
    const schedule = await methods.createSchedule(
      scheduleData({ user, deleting: true, nextRunAt: undefined }),
    );

    await expect(methods.eraseScheduleIfDrained(schedule.id)).resolves.toBe(true);
    const gone = await mongoose.models.Schedule.findOne({ id: schedule.id }).lean();
    expect(gone).toBeNull();
  });
});

describe('deletion quiescing (soft-delete, drain, erase)', () => {
  it('markScheduleDeleting hides + un-claims; erase waits for active runs to drain', async () => {
    const schedule = await methods.createScheduleWithSlot(scheduleData(), 10);
    const sched = schedule as ISchedule;
    const when = new Date('2026-07-20T12:00:00Z');
    await methods.reserveStartedRun(runData(sched, { scheduledFor: when }));

    const marked = await methods.markScheduleDeleting(sched.id, sched.user);
    expect(marked!.deleting).toBe(true);
    expect(marked!.enabled).toBe(false);
    // Hidden from the owner and no longer claimable by the engine.
    expect(await methods.getSchedulesByUser(sched.user)).toHaveLength(0);
    expect(await methods.claimDueSchedule({ instanceId: 'w1', leaseMs: 60_000 })).toBeNull();

    // Erase is blocked while a run is still active (evidence preserved). The raw
    // doc still exists (getScheduleById hides `deleting` schedules by design).
    expect(await methods.eraseScheduleIfDrained(sched.id)).toBe(false);
    expect(await Schedule.findOne({ id: sched.id }).lean()).not.toBeNull();

    // Once the run terminalizes, the schedule and its runs erase.
    await ScheduleRun.updateOne(
      { scheduleId: sched.id, scheduledFor: when },
      { $set: { status: 'interrupted' } },
    );
    expect(await methods.eraseScheduleIfDrained(sched.id)).toBe(true);
    expect(await Schedule.findOne({ id: sched.id }).lean()).toBeNull();
    expect(await ScheduleRun.countDocuments({ scheduleId: sched.id })).toBe(0);
    // Its slot is freed for reuse.
    const replacement = await methods.createScheduleWithSlot(
      scheduleData({ user: sched.user }),
      10,
    );
    expect(replacement).not.toBe('limit');
  });

  it('a deleting schedule is hidden, non-mutable, and non-claimable (no re-enable)', async () => {
    const schedule = await methods.createScheduleWithSlot(scheduleData(), 10);
    const sched = schedule as ISchedule;
    await methods.markScheduleDeleting(sched.id, sched.user);
    // Hidden and unreadable through the owner-facing read.
    expect(await methods.getScheduleById(sched.id)).toBeNull();
    expect(await methods.getScheduleById(sched.id, sched.user)).toBeNull();
    // A stale/concurrent re-enable PATCH is refused (returns null -> handler 404).
    const reEnabled = await methods.updateScheduleById(sched.id, sched.user, {
      enabled: true,
      nextRunAt: new Date(Date.now() - 60_000),
    });
    expect(reEnabled).toBeNull();
    // Even if a nextRunAt/enabled somehow lingered, the engine won't claim it.
    expect(await methods.claimDueSchedule({ instanceId: 'w1', leaseMs: 60_000 })).toBeNull();
  });

  it('keeps a live lease and does not erase until it is released (worker mid-claim)', async () => {
    const schedule = await methods.createScheduleWithSlot(scheduleData(), 10);
    const sched = schedule as ISchedule;
    // A worker has CLAIMED the schedule (live lease) but not yet inserted a run row.
    const claim = await methods.claimDueSchedule({ instanceId: 'w1', leaseMs: 60_000 });
    expect(claim?.id).toBe(sched.id);
    const marked = await methods.markScheduleDeleting(sched.id, sched.user);
    // The lease is PRESERVED so the worker can prove ownership on its rollback.
    expect(marked?.leaseBy).toBe('w1');
    // Erase is blocked while the lease is live, even with no active run row.
    expect(await methods.eraseScheduleIfDrained(sched.id)).toBe(false);
    expect(await Schedule.findOne({ id: sched.id }).lean()).not.toBeNull();
    // Once the worker releases its own lease (by holder), it drains and erases.
    await methods.releaseLeaseByHolder(sched.id, 'w1');
    expect(await methods.eraseScheduleIfDrained(sched.id)).toBe(true);
    expect(await Schedule.findOne({ id: sched.id }).lean()).toBeNull();
  });

  it('frees the slot immediately on soft-delete so a new create can take it under the cap', async () => {
    const user = new mongoose.Types.ObjectId();
    const a = (await methods.createScheduleWithSlot(scheduleData({ user }), 1)) as ISchedule;
    expect(await methods.createScheduleWithSlot(scheduleData({ user }), 1)).toBe('limit');
    await methods.markScheduleDeleting(a.id, user);
    // The deleting schedule no longer occupies the cap, so a replacement fits.
    const b = await methods.createScheduleWithSlot(scheduleData({ user }), 1);
    expect(b).not.toBe('limit');
  });
});

describe('config fence is DERIVED at the seam, not passed by callers', () => {
  const scheduledFor = new Date('2026-07-20T12:00:00Z');

  it('skips bookkeeping when the owner edited the schedule after the run started', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    // The run captured the config generation it started under.
    await methods.insertScheduleRun(
      runData(schedule, { scheduledFor, configRevision: schedule.configRevision ?? 0 }),
    );
    // Owner edits -> configRevision moves on.
    await methods.updateScheduleById(schedule.id, schedule.user, { name: 'edited' });

    // NOTE: no fence token is passed — recordRunOutcome derives it from the run row.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'error',
      error: 'boom',
      autoDisableAfterFailures: 3,
    });

    // The run still terminalizes (evidence is preserved)...
    expect((await getRun(schedule.id, scheduledFor)).status).toBe('error');
    // ...but it must NOT count a failure against the schedule the owner just edited.
    const after = await getSchedule(schedule.id);
    expect(after.failureCount).toBe(0);
    expect(after.lastRun).toBeUndefined();
  });

  it('applies bookkeeping normally when the revision still matches', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.insertScheduleRun(
      runData(schedule, { scheduledFor, configRevision: schedule.configRevision ?? 0 }),
    );
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      conversationId: 'c1',
      autoDisableAfterFailures: 3,
    });
    const after = await getSchedule(schedule.id);
    expect(after.runCount).toBe(1);
    expect(after.lastRun?.status).toBe('success');
  });

  it('fences the crash-retry path (finalizeBookkeeping) the same way', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.insertScheduleRun(
      runData(schedule, {
        scheduledFor,
        status: 'error',
        bookkept: false,
        configRevision: schedule.configRevision ?? 0,
      }),
    );
    await methods.updateScheduleById(schedule.id, schedule.user, { name: 'edited' });

    // The reconciler replays bookkeeping for an unbookkept run; it must honor the same
    // fence as the inline path, or a crash would let it apply what inline refused.
    await methods.finalizeBookkeeping({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'error',
      autoDisableAfterFailures: 3,
    });
    expect((await getSchedule(schedule.id)).failureCount).toBe(0);
  });
});

describe('skip bookkeeping is fenced by the same derived seam', () => {
  const scheduledFor = new Date('2026-07-20T12:00:00Z');

  it('does not stamp the card when the owner edited after the occurrence was claimed', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    // Owner edits AFTER the worker claimed at the old revision.
    await methods.updateScheduleById(schedule.id, schedule.user, { name: 'edited' });

    await methods.recordSkippedRun({
      scheduleId: schedule.id,
      user: schedule.user,
      scheduledFor,
      status: 'skipped_overlap',
      configRevision: schedule.configRevision ?? 0, // the CLAIMED revision, now stale
    });

    // The skip row still exists as evidence, but the schedule card is untouched.
    expect((await getRun(schedule.id, scheduledFor)).status).toBe('skipped_overlap');
    expect((await getSchedule(schedule.id)).lastRun).toBeUndefined();
  });

  it('stamps the card normally when the revision still matches', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.recordSkippedRun({
      scheduleId: schedule.id,
      user: schedule.user,
      scheduledFor,
      status: 'skipped_overlap',
      configRevision: schedule.configRevision ?? 0,
    });
    expect((await getSchedule(schedule.id)).lastRun?.status).toBe('skipped_overlap');
  });

  it('does not walk the balance streak toward auto-disable under a stale revision', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await methods.updateScheduleById(schedule.id, schedule.user, { name: 'edited' });
    await methods.recordSkippedRun(
      {
        scheduleId: schedule.id,
        user: schedule.user,
        scheduledFor,
        status: 'skipped_balance',
        configRevision: schedule.configRevision ?? 0,
      },
      1, // threshold of 1 would disable immediately if the fence did not hold
    );
    const after = await getSchedule(schedule.id);
    expect(after.balanceSkipCount).toBe(0);
    expect(after.enabled).toBe(true);
  });
});

describe('streak counters are order-fenced', () => {
  const older = new Date('2026-07-20T08:00:00Z');
  const newer = new Date('2026-07-20T09:00:00Z');

  /**
   * A `requires_action` run holds no capacity slot and does not block its schedule's
   * later occurrences, so an older occurrence routinely settles AFTER a newer one — a
   * resumed pause, or a reconciler replay. Unfenced, its late `error` rebuilds a streak
   * the newer success had cleared.
   */
  it('does not let an older failure rebuild a streak a newer success cleared', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await ScheduleRun.create(runData(schedule, { scheduledFor: older, status: 'requires_action' }));
    await ScheduleRun.create(runData(schedule, { scheduledFor: newer }));

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: newer,
      status: 'success',
      autoDisableAfterFailures: 5,
    });
    expect((await getSchedule(schedule.id)).failureCount).toBe(0);

    // The older occurrence settles late, in error.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: older,
      status: 'error',
      error: 'late failure',
      autoDisableAfterFailures: 5,
    });

    const after = await getSchedule(schedule.id);
    expect(after.failureCount).toBe(0);
  });

  /**
   * `autoDisableAfterFailures` may be configured as low as 1, where a single stale
   * failure is the difference between a healthy schedule and a disabled one.
   */
  it('does not auto-disable a healthy schedule on a stale failure at threshold 1', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await ScheduleRun.create(runData(schedule, { scheduledFor: older, status: 'requires_action' }));
    await ScheduleRun.create(runData(schedule, { scheduledFor: newer }));

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: newer,
      status: 'success',
      autoDisableAfterFailures: 1,
    });
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: older,
      status: 'error',
      autoDisableAfterFailures: 1,
    });

    const after = await getSchedule(schedule.id);
    expect(after.enabled).toBe(true);
    expect(after.disabledReason).toBeUndefined();
  });

  it('still counts occurrences that settle in order', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    // The older row is `requires_action`: the single-active partial index admits only
    // one `started` run per schedule, which is exactly why pauses can pile up.
    await ScheduleRun.create(runData(schedule, { scheduledFor: older, status: 'requires_action' }));
    await ScheduleRun.create(runData(schedule, { scheduledFor: newer }));

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: older,
      status: 'error',
      autoDisableAfterFailures: 5,
    });
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: newer,
      status: 'error',
      autoDisableAfterFailures: 5,
    });

    expect((await getSchedule(schedule.id)).failureCount).toBe(2);
  });
});

describe('updateScheduleById revision fence', () => {
  it('refuses an edit computed from a superseded revision', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const staleRevision = schedule.configRevision ?? 0;
    // A concurrent edit lands first and moves the revision on.
    await methods.updateScheduleById(schedule.id, schedule.user, { name: 'winner' });

    const loser = await methods.updateScheduleById(
      schedule.id,
      schedule.user,
      { name: 'loser' },
      undefined,
      { expectedConfigRevision: staleRevision },
    );

    // Otherwise the loser would persist a nextRunAt derived from a (cadence, timezone)
    // pair that no longer describes the row.
    expect(loser).toBeNull();
    expect((await getSchedule(schedule.id)).name).toBe('winner');
  });

  it('applies an edit whose revision is still current', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const updated = await methods.updateScheduleById(
      schedule.id,
      schedule.user,
      { name: 'renamed' },
      undefined,
      { expectedConfigRevision: schedule.configRevision ?? 0 },
    );
    expect(updated?.name).toBe('renamed');
  });
});

describe('pause replay is fenced against a concurrent resume claim', () => {
  /**
   * Every clustered replica runs the erasure sweep, so several can observe the same
   * unprojected pause. The first projects it; the owner's approval then claims a fresh
   * slot; a peer still holding the PRE-projection snapshot passes its in-memory
   * hand-off check and replays the pause — unsetting `capacitySlot` and
   * `resumeClaimedAt` under a continuation that is already running. The fence has to
   * live in the write, not in the caller's snapshot.
   */
  it('refuses to replay a pause onto a row a resume has claimed', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2030-03-01T00:00:00Z');
    await methods.reserveStartedRun(
      runData(schedule, { scheduledFor, conversationId: 'convo-race', capacitySlot: 0 }),
    );
    // Sweeper A wins: the row leaves `started` and frees its slot.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'convo-race',
      autoDisableAfterFailures: Number.MAX_SAFE_INTEGER,
      resumeClaimStaleBefore: new Date(Date.now() - 10 * 60_000),
    });
    // The approval now claims a FRESH slot; this is the state a stale peer must not touch.
    const claimed = await methods.markRunResumeClaimed(schedule.id, scheduledFor, 3);
    expect(claimed).toEqual({ capacitySlot: 3 });

    // Sweeper B replays from its pre-projection snapshot.
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'convo-race',
      autoDisableAfterFailures: Number.MAX_SAFE_INTEGER,
      resumeClaimStaleBefore: new Date(Date.now() - 10 * 60_000),
    });

    const run = await ScheduleRun.findOne({ scheduleId: schedule.id, scheduledFor }).lean();
    expect(run?.status).toBe('started');
    expect(run?.capacitySlot).toBe(3);
    expect(run?.resumeClaimedAt).toBeDefined();
  });

  /** The fence must not block the recovery it exists to enable: a genuinely stuck
   *  `started` row carries no resume claim, because markRunResumeClaimed only matches
   *  `requires_action` — the stuck row blocks its own approval until this replay runs. */
  it('still recovers a stuck row that carries no resume claim', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2030-03-02T00:00:00Z');
    await methods.reserveStartedRun(
      runData(schedule, { scheduledFor, conversationId: 'convo-stuck', capacitySlot: 1 }),
    );

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'convo-stuck',
      autoDisableAfterFailures: Number.MAX_SAFE_INTEGER,
      resumeClaimStaleBefore: new Date(Date.now() - 10 * 60_000),
    });

    const run = await ScheduleRun.findOne({ scheduleId: schedule.id, scheduledFor }).lean();
    expect(run?.status).toBe('requires_action');
    expect(run?.capacitySlot).toBeUndefined();
  });

  /**
   * The fence is a staleness CUTOFF, not an existence check, and this is why: a worker
   * that dies between markRunResumeClaimed and either resuming or rolling back leaves
   * `resumeClaimedAt` set forever. Rejecting on existence alone would pin the row
   * `started` for good — holding its global capacity slot, and with its approval
   * permanently unresumable, since markRunResumeClaimed only matches `requires_action`.
   * That is precisely the stuck state this replay exists to clear.
   */
  it('recovers a row whose resume claim was abandoned by a dead worker', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2030-03-03T00:00:00Z');
    await methods.reserveStartedRun(
      runData(schedule, { scheduledFor, conversationId: 'convo-abandoned', capacitySlot: 2 }),
    );
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'convo-abandoned',
      autoDisableAfterFailures: Number.MAX_SAFE_INTEGER,
      resumeClaimStaleBefore: new Date(Date.now() - 10 * 60_000),
    });
    await methods.markRunResumeClaimed(schedule.id, scheduledFor, 4);
    // The claiming worker died here: the stamp is now well past the hand-off bound.
    await ScheduleRun.updateOne(
      { scheduleId: schedule.id, scheduledFor },
      { $set: { resumeClaimedAt: new Date(Date.now() - 60 * 60_000) } },
      { timestamps: false },
    );

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      conversationId: 'convo-abandoned',
      autoDisableAfterFailures: Number.MAX_SAFE_INTEGER,
      resumeClaimStaleBefore: new Date(Date.now() - 10 * 60_000),
    });

    const run = await ScheduleRun.findOne({ scheduleId: schedule.id, scheduledFor }).lean();
    expect(run?.status).toBe('requires_action');
    expect(run?.capacitySlot).toBeUndefined();
    expect(run?.resumeClaimedAt).toBeUndefined();
  });
});

describe('reconciliation rotates the paused window', () => {
  /**
   * Paused runs accumulate without bound (no capacity slot, no occurrence block) and
   * the approval TTL that ends them has no ceiling, so a full window of still-LIVE
   * pauses can sit at the front of an oldest-first ordering forever. Ordering by when
   * each row was last examined is what guarantees every row eventually gets a turn.
   */
  it('serves rows behind a full window once the leaders have been examined', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const base = Date.parse('2026-07-01T00:00:00Z');
    const olderThan = new Date(base + 10_000_000);
    for (let i = 0; i < 100; i++) {
      await ScheduleRun.create(
        runData(schedule, {
          scheduledFor: new Date(base + i * 60_000),
          status: 'requires_action',
          firedAt: new Date(base + i * 60_000),
        }),
      );
    }
    // Newer than the 100 leaders, but still inside the age filter — the point is that
    // ORDERING keeps it out of the first window, not that it is too young to qualify.
    const queuedAt = new Date(base + 120 * 60_000);
    await ScheduleRun.create(
      runData(schedule, {
        scheduledFor: queuedAt,
        status: 'requires_action',
        firedAt: queuedAt,
      }),
    );

    const first = await methods.getRunsForReconciliation(olderThan, 100);
    // The newest row is behind a full batch, so this pass cannot reach it.
    expect(first.some((run) => run.scheduledFor?.getTime() === queuedAt.getTime())).toBe(false);

    // Examining the batch rotates it to the back.
    await methods.markRunsReconciled(first);

    const second = await methods.getRunsForReconciliation(olderThan, 100);
    expect(second.some((run) => run.scheduledFor?.getTime() === queuedAt.getTime())).toBe(true);
  });
});

describe('reconciliation rotates the started window', () => {
  it('serves a started row behind a full window once the leaders have been examined', async () => {
    const user = new mongoose.Types.ObjectId();
    const base = Date.parse('2026-07-01T00:00:00Z');
    const olderThan = new Date(base + 10_000_000);
    const runs = Array.from({ length: 101 }, (_, index) => ({
      scheduleId: `started_${index}`,
      user,
      scheduledFor: new Date(base + index * 60_000),
      firedAt: new Date(base + index * 60_000),
      status: 'started' as const,
    }));
    await ScheduleRun.insertMany(runs);

    const first = await methods.getRunsForReconciliation(olderThan, 100);
    const queuedAt = runs[100].scheduledFor;
    expect(first.some((run) => run.scheduledFor?.getTime() === queuedAt.getTime())).toBe(false);

    await methods.markRunsReconciled(first);

    const second = await methods.getRunsForReconciliation(olderThan, 100);
    expect(second.some((run) => run.scheduledFor?.getTime() === queuedAt.getTime())).toBe(true);
  });
});

describe('requestRunAbort (renewable, source-aware stamp)', () => {
  const scheduledFor = new Date('2026-07-20T12:00:00Z');

  it('renews freshness on a deletion retry without stealing an unresolved stop source', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await ScheduleRun.create(runData(schedule));

    expect(await methods.requestRunAbort(schedule.id, scheduledFor, 'stop')).toBe(true);
    const first = await methods.getScheduleRunAbortState(schedule.id, scheduledFor);
    expect(first?.abortRequestedAt).toBeInstanceOf(Date);
    expect(first?.abortSource).toBe('stop');

    // A racing deletion must not steal the source (the settlement barrier reads it to
    // know the Stop route still has writes in flight) but MUST renew the freshness
    // stamp — its abort is a new signal the fences have to cover.
    expect(await methods.requestRunAbort(schedule.id, scheduledFor, 'deletion')).toBe(true);
    const second = await methods.getScheduleRunAbortState(schedule.id, scheduledFor);
    expect(second?.abortSource).toBe('stop');
    expect(second?.abortRequestedAt!.getTime()).toBeGreaterThanOrEqual(
      first!.abortRequestedAt!.getTime(),
    );
  });

  it('lets a stop attempt take over a deletion-stamped run and re-open its persistence', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await ScheduleRun.create(runData(schedule));

    // Deletion stamps first; the user's Stop then wins the abort — the owner's
    // barrier must now wait on the ROUTE's persistence, so the stop takes the source.
    expect(await methods.requestRunAbort(schedule.id, scheduledFor, 'deletion')).toBe(true);
    expect(await methods.requestRunAbort(schedule.id, scheduledFor, 'stop')).toBe(true);
    const state = await methods.getScheduleRunAbortState(schedule.id, scheduledFor);
    expect(state?.abortSource).toBe('stop');
    expect(state?.abortPersistedAt).toBeUndefined();
  });

  it('lets deletion claim the source once the stop attempt resolved', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await ScheduleRun.create(runData(schedule));

    await methods.requestRunAbort(schedule.id, scheduledFor, 'stop');
    await methods.markRunAbortPersisted(schedule.id, scheduledFor);
    expect(await methods.requestRunAbort(schedule.id, scheduledFor, 'deletion')).toBe(true);
    const state = await methods.getScheduleRunAbortState(schedule.id, scheduledFor);
    expect(state?.abortSource).toBe('deletion');
  });

  it('re-opens the persistence marker on a fresh stop attempt', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await ScheduleRun.create(runData(schedule));

    await methods.requestRunAbort(schedule.id, scheduledFor, 'stop');
    await methods.markRunAbortPersisted(schedule.id, scheduledFor);
    // A SECOND stop attempt persists anew; the resolved marker of the first must not
    // release the owner's barrier while the new attempt's writes are in flight.
    await methods.requestRunAbort(schedule.id, scheduledFor, 'stop');
    const state = await methods.getScheduleRunAbortState(schedule.id, scheduledFor);
    expect(state?.abortPersistedAt).toBeUndefined();
  });

  it('reports false when no active run holds the occurrence', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await ScheduleRun.create(runData(schedule, { status: 'success' }));
    expect(
      await methods.requestRunAbort(schedule.id, new Date('2026-07-20T12:00:00Z'), 'stop'),
    ).toBe(false);
  });

  it('serializes concurrent stop attempts: the second answers in_progress', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await ScheduleRun.create(runData(schedule));

    expect(await methods.requestRunAbort(schedule.id, scheduledFor, 'stop')).toBe(true);
    // A second Stop while the first is unresolved must neither re-open the
    // persistence marker nor be told to proceed — its lost-CAS resolution would
    // release the settlement barrier while the winner is still persisting.
    expect(await methods.requestRunAbort(schedule.id, scheduledFor, 'stop')).toBe('in_progress');
  });

  it('marks abort persistence for the settlement barrier', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await ScheduleRun.create(runData(schedule));
    await methods.requestRunAbort(schedule.id, new Date('2026-07-20T12:00:00Z'), 'stop');
    await methods.markRunAbortPersisted(schedule.id, new Date('2026-07-20T12:00:00Z'));
    const state = await methods.getScheduleRunAbortState(
      schedule.id,
      new Date('2026-07-20T12:00:00Z'),
    );
    expect(state?.abortPersistedAt).toBeInstanceOf(Date);
  });
});

describe('recordRunOutcome settles a mid-generation balance refusal as skipped_balance', () => {
  const scheduledFor = new Date('2026-07-20T12:00:00Z');

  it('walks the balance streak instead of the failure streak and frees capacity', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await ScheduleRun.create(runData(schedule, { capacitySlot: 0, conversationId: 'c1' }));

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'skipped_balance',
      conversationId: 'c1',
      autoDisableAfterFailures: 5,
      balanceSkipDisableThreshold: 5,
    });

    const run = await ScheduleRun.findOne({ scheduleId: schedule.id }).lean();
    expect(run?.status).toBe('skipped_balance');
    expect(run?.capacitySlot).toBeUndefined();
    expect(run?.bookkept).toBe(true);

    const row = await Schedule.findOne({ id: schedule.id }).lean();
    expect(row?.balanceSkipCount).toBe(1);
    expect(row?.failureCount).toBe(0);
    expect(row?.enabled).toBe(true);
    expect(row?.lastRun?.status).toBe('skipped_balance');
  });

  it('auto-disables with insufficient_balance at the threshold, not too_many_failures', async () => {
    const schedule = await methods.createSchedule(scheduleData({ balanceSkipCount: 4 }));
    await ScheduleRun.create(runData(schedule, { capacitySlot: 0 }));

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'skipped_balance',
      autoDisableAfterFailures: 5,
      balanceSkipDisableThreshold: 5,
    });

    const row = await Schedule.findOne({ id: schedule.id }).lean();
    expect(row?.enabled).toBe(false);
    expect(row?.disabledReason).toBe('insufficient_balance');
  });

  it('is idempotent across the crash-retry replay (finalizeBookkeeping)', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await ScheduleRun.create(runData(schedule, { capacitySlot: 0 }));

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'skipped_balance',
      autoDisableAfterFailures: 5,
      balanceSkipDisableThreshold: 5,
    });
    await methods.finalizeBookkeeping({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'skipped_balance',
      autoDisableAfterFailures: 5,
      balanceSkipDisableThreshold: 5,
    });

    const row = await Schedule.findOne({ id: schedule.id }).lean();
    expect(row?.balanceSkipCount).toBe(1);
  });

  it('surfaces an unbookkept skipped_balance run to the reconciler', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    await ScheduleRun.create(
      runData(schedule, {
        status: 'skipped_balance',
        bookkept: false,
        firedAt: new Date(Date.now() - 10 * 60_000),
      }),
    );
    const rows = await methods.getUnbookkeptRuns(new Date(Date.now() - 60_000), 10);
    expect(rows.map((run) => run.scheduleId)).toContain(schedule.id);
  });
});

describe('skip bookkeeping is crash-recoverable', () => {
  const scheduledFor = new Date('2026-07-20T12:00:00Z');

  it('marks skip rows bookkept only after the schedule-side writes land', async () => {
    const schedule = await methods.createSchedule(scheduleData({ balanceSkipCount: 3 }));
    await methods.recordSkippedRun({
      scheduleId: schedule.id,
      scheduledFor,
      user: schedule.user,
      status: 'skipped_overlap',
    });
    const run = await ScheduleRun.findOne({ scheduleId: schedule.id }).lean();
    expect(run?.bookkept).toBe(true);
    const row = await Schedule.findOne({ id: schedule.id }).lean();
    expect(row?.lastRun?.status).toBe('skipped_overlap');
    expect(row?.balanceSkipCount).toBe(0);
  });

  it('replays a half-applied overlap skip through the reconciler', async () => {
    const schedule = await methods.createSchedule(scheduleData({ balanceSkipCount: 3 }));
    // Simulate the crash: the row exists but no schedule-side write landed.
    await ScheduleRun.create(
      runData(schedule, {
        status: 'skipped_overlap',
        bookkept: false,
        firedAt: new Date(Date.now() - 10 * 60_000),
      }),
    );
    const rows = await methods.getUnbookkeptRuns(new Date(Date.now() - 60_000), 10);
    expect(rows.map((run) => run.scheduleId)).toContain(schedule.id);

    await methods.finalizeBookkeeping({
      scheduleId: schedule.id,
      scheduledFor: new Date('2026-07-20T12:00:00Z'),
      status: 'skipped_overlap',
      autoDisableAfterFailures: 5,
    });
    const row = await Schedule.findOne({ id: schedule.id }).lean();
    // Without the replay, the missed reset left a stale balance streak that a later
    // balance skip would push over the auto-disable threshold.
    expect(row?.balanceSkipCount).toBe(0);
    expect(row?.lastRun?.status).toBe('skipped_overlap');
    const run = await ScheduleRun.findOne({ scheduleId: schedule.id }).lean();
    expect(run?.bookkept).toBe(true);
  });
});

describe('getUnbookkeptRuns sweeps every settled status', () => {
  const scheduledFor = new Date('2026-07-20T12:00:00Z');
  const statuses = [
    'success',
    'error',
    'interrupted',
    'skipped_balance',
    'skipped_overlap',
  ] as const;

  it.each(statuses)('returns an unbookkept %s row, then drops it once bookkept', async (status) => {
    const schedule = await methods.createSchedule(scheduleData());
    // A crash after the row settled but before any schedule-side write landed.
    await ScheduleRun.create(
      runData(schedule, {
        scheduledFor,
        status,
        bookkept: false,
        firedAt: new Date(Date.now() - 10 * 60_000),
      }),
    );
    const cutoff = new Date(Date.now() - 60_000);

    const swept = await methods.getUnbookkeptRuns(cutoff, 10);
    expect(swept).toHaveLength(1);
    const [run] = swept;
    expect(run).toMatchObject({ scheduleId: schedule.id, status });

    // Replay with the swept row's own fields, as the engine's reconcile pass does.
    await methods.finalizeBookkeeping({
      scheduleId: run.scheduleId,
      scheduledFor: run.scheduledFor,
      status,
      conversationId: run.conversationId,
      autoDisableAfterFailures: 5,
      balanceSkipDisableThreshold: 5,
    });

    expect((await getRun(schedule.id, scheduledFor)).bookkept).toBe(true);
    expect((await getSchedule(schedule.id)).lastRun?.status).toBe(status);
    expect(await methods.getUnbookkeptRuns(cutoff, 10)).toHaveLength(0);
  });
});

describe('deleteUnarmedSchedule (guarded create rollback)', () => {
  it('erases a drained unarmed row and its settled runs', async () => {
    const schedule = await methods.createSchedule(scheduleData({ nextRunAt: undefined }));
    await ScheduleRun.create(runData(schedule, { status: 'success' }));

    expect(await methods.deleteUnarmedSchedule(schedule.id, schedule.user)).toBe('deleted');
    expect(await Schedule.findOne({ id: schedule.id }).lean()).toBeNull();
    expect(await ScheduleRun.findOne({ scheduleId: schedule.id }).lean()).toBeNull();
  });

  it('defers to the drain when a live manual run holds the row', async () => {
    // An unarmed row is visible and Run Now-able: rollback must never hard-delete a
    // live generation's evidence out from under it. The soft-claim hides the row and
    // the ordinary erase-on-settle/sweep teardown erases it once the run settles.
    const schedule = await methods.createSchedule(scheduleData({ nextRunAt: undefined }));
    await ScheduleRun.create(runData(schedule, { status: 'started' }));

    expect(await methods.deleteUnarmedSchedule(schedule.id, schedule.user)).toBe('draining');
    const row = await Schedule.findOne({ id: schedule.id }).lean();
    expect(row?.deleting).toBe(true);
    expect(await ScheduleRun.findOne({ scheduleId: schedule.id }).lean()).not.toBeNull();
  });

  it('refuses to delete a row that has since been armed', async () => {
    const schedule = await methods.createSchedule(scheduleData());

    // An ambiguously-committed arm (or a concurrent replay's arm) landed: the row is a
    // live schedule another response may have confirmed, so the rollback must not
    // erase it.
    expect(await methods.deleteUnarmedSchedule(schedule.id, schedule.user)).toBe('kept');
    expect(await Schedule.findOne({ id: schedule.id }).lean()).not.toBeNull();
  });

  it('refuses to delete an unarmed row a concurrent edit has moved past', async () => {
    const schedule = await methods.createSchedule(
      scheduleData({ nextRunAt: undefined, configRevision: 0 }),
    );
    // A PATCH that disables the schedule leaves it UNARMED but bumps the revision —
    // the row now embodies the owner's edit, and the POST's rollback must not erase it.
    await methods.updateScheduleById(schedule.id, schedule.user, { enabled: false });

    expect(await methods.deleteUnarmedSchedule(schedule.id, schedule.user, 0)).toBe('kept');
    expect(await Schedule.findOne({ id: schedule.id }).lean()).not.toBeNull();
  });

  it('arms through the shared CAS without rotating the claim token or revision', async () => {
    const schedule = await methods.createSchedule(
      scheduleData({ nextRunAt: undefined, claimToken: 'ct-live', configRevision: 0 }),
    );
    expect(await methods.armSchedule(schedule.id, new Date(Date.now() + 60_000), 0)).toBe(true);
    // A second armer (the original POST racing a replay) must collapse to a no-op.
    expect(await methods.armSchedule(schedule.id, new Date(Date.now() + 120_000), 0)).toBe(false);
    const row = await Schedule.findOne({ id: schedule.id }).lean();
    expect(row?.claimToken).toBe('ct-live');
    expect(row?.configRevision).toBe(0);
  });

  it('refuses the revision-fenced arm after a concurrent edit', async () => {
    const schedule = await methods.createSchedule(
      scheduleData({ nextRunAt: undefined, configRevision: 0 }),
    );
    await methods.updateScheduleById(schedule.id, schedule.user, { name: 'edited' });
    expect(await methods.armSchedule(schedule.id, new Date(Date.now() + 60_000), 0)).toBe(false);
  });

  it('reports a missing row distinctly', async () => {
    expect(await methods.deleteUnarmedSchedule('sched_gone', new mongoose.Types.ObjectId())).toBe(
      'missing',
    );
  });
});

describe('erasure sweep rotation and idempotency-key lookup', () => {
  it('rotates the deleting window so undrainable rows cannot starve later ones', async () => {
    const user = new mongoose.Types.ObjectId();
    const first = scheduleData({ user, deleting: true, nextRunAt: undefined });
    const second = scheduleData({ user, deleting: true, nextRunAt: undefined });
    await Schedule.create(first);
    await Schedule.create(second);

    const window = await methods.getDeletingSchedules(1);
    expect(window).toHaveLength(1);
    await methods.markEraseAttempted(window.map((row) => row.id));

    const rotated = await methods.getDeletingSchedules(1);
    expect(rotated[0].id).not.toBe(window[0].id);
  });

  it('rotates the per-owner deletion-retry window the same way', async () => {
    const user = new mongoose.Types.ObjectId();
    await Schedule.create(scheduleData({ user, deleting: true, nextRunAt: undefined }));
    await Schedule.create(scheduleData({ user, deleting: true, nextRunAt: undefined }));

    const window = await methods.getDeletingScheduleIds(user, 1);
    expect(window).toHaveLength(1);
    await methods.markEraseAttempted(window);

    // The list-path retry is bounded too; without least-recently-attempted
    // ordering an owner with more stuck rows than the limit re-drives the same
    // unconfirmable few on every list and never reaches the rest.
    const rotated = await methods.getDeletingScheduleIds(user, 1);
    expect(rotated[0]).not.toBe(window[0]);
  });

  it('resolves an idempotency key even while its row is draining', async () => {
    const user = new mongoose.Types.ObjectId();
    const schedule = scheduleData({ user, deleting: true, clientRequestId: 'intent-9' });
    await Schedule.create(schedule);

    const found = await methods.getScheduleByClientRequestId(user, 'intent-9');
    expect(found?.id).toBe(schedule.id);
  });

  it('persists a cron cadence without an hour or a minute', async () => {
    const created = await Schedule.create(
      scheduleData({ cadence: { frequency: 'cron', expression: '0 9,17 * * 1-5' } }),
    );

    const stored = await getSchedule(created.id);
    expect(stored.cadence).toMatchObject({ frequency: 'cron', expression: '0 9,17 * * 1-5' });
    expect('hour' in stored.cadence).toBe(false);
    expect('minute' in stored.cadence).toBe(false);
  });

  it('refuses a cron cadence with no expression', async () => {
    // Without this the row is armed but uncompilable: the engine reads a null next
    // run as an unreadable cadence and disables it, silently, after the save.
    await expect(
      Schedule.create(scheduleData({ cadence: { frequency: 'cron' } as ISchedule['cadence'] })),
    ).rejects.toThrow(/expression/);
  });

  it('still requires an hour and a minute for a structured cadence', async () => {
    await expect(
      Schedule.create(scheduleData({ cadence: { frequency: 'daily' } as ISchedule['cadence'] })),
    ).rejects.toThrow(/hour/);
  });
});

describe('scheduled MCP tool failure receipt', () => {
  it('records only the matching active run and preserves the backwards-compatible failure', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-09-09T14:00:00Z');
    await methods.insertScheduleRun(runData(schedule, { scheduledFor, conversationId: 'c1' }));
    const input = { scheduleId: schedule.id, scheduledFor, conversationId: 'c1', server: 'Graph' };
    expect(await methods.recordMCPToolAuthFailure({ ...input, conversationId: 'another' })).toBe(
      false,
    );
    expect(await methods.recordMCPToolAuthFailure({ ...input, tenantId: 'other-tenant' })).toBe(
      false,
    );
    expect(await methods.recordMCPToolAuthFailure(input)).toBe(true);
    expect(await methods.recordMCPToolAuthFailure(input)).toBe(true);
    const run = await methods.getScheduleRunAbortState(schedule.id, scheduledFor);
    expect(run?.mcp).toEqual([
      { server: 'Graph', status: 'mcp_configuration_missing', detail: 'unattended_auth_required' },
    ]);
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'error',
      mcp: run!.mcp,
      error: `mcp_configuration_missing: ${JSON.stringify(run!.mcp)}`,
      autoDisableAfterFailures: 5,
    });
    const after = await getSchedule(schedule.id);
    expect(after.enabled).toBe(false);
    expect(after.disabledReason).toBe('mcp_configuration_missing');
    expect(after.lastRun?.mcp).toEqual(run!.mcp);
    expect(await methods.recordMCPToolAuthFailure(input)).toBe(true);
  });
});

describe.each([
  {
    server: 'Graph',
    status: 'mcp_configuration_missing' as const,
    detail: 'unattended_auth_required' as const,
  },
  {
    server: 'Graph',
    agentId: 'child',
    status: 'mcp_reauth_required' as const,
    reason: runGrantFailureReasonSchema.enum.consent_revoked,
    recovery: 'authorize' as const,
    automaticReplay: false as const,
  },
  {
    server: 'Graph',
    agentId: 'child',
    status: 'mcp_permission_denied' as const,
    reason: runGrantFailureReasonSchema.enum.tool_policy_denied,
    recovery: 'configure' as const,
    automaticReplay: false as const,
  },
  {
    server: 'Graph',
    agentId: 'child',
    status: 'mcp_reauth_required' as const,
    reason: runGrantFailureReasonSchema.enum.credential_rejected,
    recovery: 'authorize' as const,
    automaticReplay: false as const,
  },
])('scheduled MCP receipt settlement: $reason', (failure) => {
  const ready = { server: 'Graph', status: 'ready' as const };

  it.each(['success', 'skipped_balance', 'error'] as const)(
    'keeps a persisted receipt through post-enqueue writes and settles %s as a permanent failure',
    async (status) => {
      const schedule = await methods.createSchedule(scheduleData());
      const scheduledFor = new Date('2026-09-09T15:00:00Z');
      const input = {
        scheduleId: schedule.id,
        scheduledFor,
        conversationId: 'c1',
        server: 'Graph',
        outcome: failure,
      };
      await methods.insertScheduleRun(
        runData(schedule, {
          scheduledFor,
          conversationId: 'c1',
          configRevision: schedule.configRevision,
          mcp: [ready],
        }),
      );

      expect(await methods.recordMCPToolAuthFailure(input)).toBe(true);
      await methods.setRunFireDetails(schedule.id, scheduledFor, {
        conversationId: 'c1',
        mcp: [ready],
        droppedFileIds: ['missing-file'],
      });
      expect((await getRun(schedule.id, scheduledFor)).mcp).toEqual([ready, failure]);

      await methods.recordRunOutcome({
        scheduleId: schedule.id,
        scheduledFor,
        status,
        conversationId: 'c1',
        ...(status === 'success' ? { mcp: [ready] } : {}),
        ...(status === 'error' ? { error: 'Run ended in error' } : {}),
        autoDisableAfterFailures: Number.MAX_SAFE_INTEGER,
        balanceSkipDisableThreshold: 3,
      });
      const result = await getRun(schedule.id, scheduledFor);
      const card = await getSchedule(schedule.id);
      expect(result).toMatchObject({ status: 'error', bookkept: true, mcp: [ready, failure] });
      expect(card.lastRun).toMatchObject({ status: 'error', mcp: [ready, failure] });
      expect(card.enabled).toBe(false);
      expect(card.disabledReason).toBe(failure.status);
      expect(card.failureCount).toBe(1);
      expect(card.balanceSkipCount).toBe(0);
      expect(card.lastRun?.error).toBe(
        status === 'error' ? 'Run ended in error' : 'MCP unattended authorization unavailable',
      );
      await methods.recordRunOutcome({
        scheduleId: schedule.id,
        scheduledFor,
        status: 'success',
        autoDisableAfterFailures: Number.MAX_SAFE_INTEGER,
      });
      expect((await getSchedule(schedule.id)).failureCount).toBe(1);
      expect(await methods.recordMCPToolAuthFailure(input)).toBe(true);
    },
  );

  it('lets the receipt and terminal settlement linearize in either order', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-09-09T16:00:00Z');
    await methods.insertScheduleRun(runData(schedule, { scheduledFor, conversationId: 'c1' }));
    const [recorded] = await Promise.all([
      methods.recordMCPToolAuthFailure({
        scheduleId: schedule.id,
        scheduledFor,
        conversationId: 'c1',
        server: 'Graph',
        outcome: failure,
      }),
      methods.recordRunOutcome({
        scheduleId: schedule.id,
        scheduledFor,
        status: 'success',
        autoDisableAfterFailures: Number.MAX_SAFE_INTEGER,
      }),
    ]);
    const run = await getRun(schedule.id, scheduledFor);
    const card = await getSchedule(schedule.id);
    expect(run.status).toBe(recorded ? 'error' : 'success');
    expect(card.disabledReason).toBe(recorded ? failure.status : undefined);
    expect(card.lastRun?.status).toBe(run.status);
  });

  it('does not restore a cleared conversation ID from late fire bookkeeping', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-09-09T17:00:00Z');
    await methods.insertScheduleRun(runData(schedule, { scheduledFor, conversationId: 'c1' }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'interrupted',
      clearConversationId: true,
      autoDisableAfterFailures: 5,
    });
    await methods.setRunFireDetails(schedule.id, scheduledFor, {
      conversationId: 'c1',
      mcp: [ready],
    });
    const result = await getRun(schedule.id, scheduledFor);
    expect(result.conversationId).toBeUndefined();
    expect(result.mcp).toBeUndefined();
  });

  it('fences an old receipt from disabling a schedule the owner has edited', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-09-09T18:00:00Z');
    await methods.insertScheduleRun(
      runData(schedule, { scheduledFor, conversationId: 'c1', configRevision: 0 }),
    );
    await methods.recordMCPToolAuthFailure({
      scheduleId: schedule.id,
      scheduledFor,
      conversationId: 'c1',
      server: 'Graph',
      outcome: failure,
    });
    await Schedule.updateOne({ id: schedule.id }, { $inc: { configRevision: 1 } });

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      autoDisableAfterFailures: 5,
    });
    expect((await getRun(schedule.id, scheduledFor)).status).toBe('error');
    expect(await getSchedule(schedule.id)).toMatchObject({ enabled: true, failureCount: 0 });
    expect((await getSchedule(schedule.id)).lastRun).toBeUndefined();
  });

  it('replays a receipt when schedule bookkeeping fails after the run terminalizes', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-09-09T19:00:00Z');
    await methods.insertScheduleRun(runData(schedule, { scheduledFor, conversationId: 'c1' }));
    await methods.recordMCPToolAuthFailure({
      scheduleId: schedule.id,
      scheduledFor,
      conversationId: 'c1',
      server: 'Graph',
      outcome: failure,
    });
    const firstWrite = jest
      .spyOn(Schedule, 'updateOne')
      .mockRejectedValueOnce(new Error('DB unavailable'));
    await expect(
      methods.recordRunOutcome({
        scheduleId: schedule.id,
        scheduledFor,
        status: 'success',
        autoDisableAfterFailures: Number.MAX_SAFE_INTEGER,
      }),
    ).rejects.toThrow('DB unavailable');
    firstWrite.mockRestore();
    const pending = await getRun(schedule.id, scheduledFor);
    expect(pending).toMatchObject({ status: 'error', bookkept: false, mcp: [failure] });

    const replay = {
      scheduleId: schedule.id,
      scheduledFor,
      status: 'error' as const,
      conversationId: 'c1',
      error: pending.error,
      mcp: pending.mcp,
      autoDisableAfterFailures: Number.MAX_SAFE_INTEGER,
    };
    await methods.finalizeBookkeeping(replay);
    await methods.finalizeBookkeeping(replay);
    expect((await getRun(schedule.id, scheduledFor)).bookkept).toBe(true);
    expect(await getSchedule(schedule.id)).toMatchObject({
      enabled: false,
      disabledReason: failure.status,
      failureCount: 1,
    });
  });
});

describe('scheduled MCP mixed receipt settlement', () => {
  const transient = {
    server: 'Graph',
    agentId: 'root',
    status: 'mcp_unavailable' as const,
    reason: runGrantFailureReasonSchema.enum.dependency_unavailable,
    recovery: 'retry_later' as const,
    automaticReplay: false as const,
  };
  const permanent = {
    server: 'Graph',
    agentId: 'child',
    status: 'mcp_reauth_required' as const,
    reason: runGrantFailureReasonSchema.enum.binding_mismatch,
    recovery: 'authorize' as const,
    automaticReplay: false as const,
  };

  it.each(['success', 'error', 'skipped_balance'] as const)(
    'retains the atomic union and immediately suspends on %s',
    async (status) => {
      const schedule = await methods.createSchedule(scheduleData());
      const scheduledFor = new Date('2026-10-02T12:00:00Z');
      await methods.insertScheduleRun(
        runData(schedule, {
          scheduledFor,
          conversationId: 'c1',
          configRevision: 0,
          mcp: [transient],
        }),
      );
      await methods.recordRunOutcome({
        scheduleId: schedule.id,
        scheduledFor,
        status,
        mcp: [transient, permanent, permanent],
        autoDisableAfterFailures: 99,
      });
      const result = await getRun(schedule.id, scheduledFor);
      expect(result).toMatchObject({ status: 'error', bookkept: true });
      expect(result.mcp).toEqual([transient, permanent]);
      const card = await getSchedule(schedule.id);
      expect(card).toMatchObject({
        enabled: false,
        disabledReason: 'mcp_reauth_required',
        failureCount: 1,
        lastRun: { status: 'error', mcp: [transient, permanent] },
      });
    },
  );

  it('merges a receipt that lands after admission observed only job evidence', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-10-02T13:00:00Z');
    await methods.insertScheduleRun(
      runData(schedule, { scheduledFor, conversationId: 'c1', configRevision: 0 }),
    );
    const [recorded] = await Promise.all([
      methods.recordMCPToolAuthFailure({
        scheduleId: schedule.id,
        scheduledFor,
        conversationId: 'c1',
        server: 'Graph',
        outcome: transient,
      }),
      methods.recordRunOutcome({
        scheduleId: schedule.id,
        scheduledFor,
        status: 'success',
        mcp: [permanent],
        autoDisableAfterFailures: 99,
      }),
    ]);
    const run = await getRun(schedule.id, scheduledFor);
    expect(run.status).toBe('error');
    expect(run.mcp).toEqual(
      expect.arrayContaining(recorded ? [transient, permanent] : [permanent]),
    );
    expect(await getSchedule(schedule.id)).toMatchObject({
      enabled: false,
      disabledReason: 'mcp_reauth_required',
      failureCount: 1,
    });
  });

  it('makes the union durable before bookkeeping, with classic operators', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-10-02T14:00:00Z');
    await methods.insertScheduleRun(
      runData(schedule, {
        scheduledFor,
        conversationId: 'c1',
        configRevision: 0,
        mcp: [transient],
      }),
    );
    const transition = jest.spyOn(ScheduleRun, 'findOneAndUpdate');
    const write = jest
      .spyOn(Schedule, 'updateOne')
      .mockRejectedValueOnce(new Error('Bookkeeping outage'));
    await expect(
      methods.recordRunOutcome({
        scheduleId: schedule.id,
        scheduledFor,
        status: 'success',
        mcp: [permanent],
        autoDisableAfterFailures: 99,
      }),
    ).rejects.toThrow('Bookkeeping outage');
    write.mockRestore();
    const run = await getRun(schedule.id, scheduledFor);
    expect(run).toMatchObject({ status: 'error', bookkept: false, mcp: [transient, permanent] });
    expect(transition).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ $addToSet: { mcp: { $each: [permanent] } } }),
      { returnDocument: 'after' },
    );
    for (const [, mutation] of transition.mock.calls) expect(Array.isArray(mutation)).toBe(false);
    transition.mockRestore();
    const replay = {
      scheduleId: schedule.id,
      scheduledFor,
      status: 'error' as const,
      mcp: run.mcp,
      autoDisableAfterFailures: 99,
    };
    await methods.finalizeBookkeeping(replay);
    await methods.finalizeBookkeeping(replay);
    expect(await getSchedule(schedule.id)).toMatchObject({
      enabled: false,
      disabledReason: 'mcp_reauth_required',
      failureCount: 1,
    });
    expect((await getRun(schedule.id, scheduledFor)).bookkept).toBe(true);
  });

  it('cannot suspend a schedule edited after the mixed-denial occurrence started', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-10-02T15:00:00Z');
    await methods.insertScheduleRun(
      runData(schedule, {
        scheduledFor,
        conversationId: 'c1',
        configRevision: 0,
        mcp: [transient],
      }),
    );
    await Schedule.updateOne({ id: schedule.id }, { $inc: { configRevision: 1 } });
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      mcp: [permanent],
      autoDisableAfterFailures: 99,
    });
    expect((await getRun(schedule.id, scheduledFor)).mcp).toEqual([transient, permanent]);
    expect(await getSchedule(schedule.id)).toMatchObject({ enabled: true, failureCount: 0 });
    expect((await getSchedule(schedule.id)).lastRun).toBeUndefined();
  });
});

describe('scheduled MCP failure policy', () => {
  it.each([
    'mcp_reauth_required',
    'mcp_configuration_missing',
    'mcp_permission_denied',
    'mcp_unavailable',
  ])('records %s and disables immediately only for user action', async (reason) => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-09-09T12:00:00Z');
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'error',
      error: `${reason}: [{"server":"Notion","status":"${reason}"}]`,
      mcp: [{ server: 'Notion', agentId: 'research-agent', status: reason as never }],
      autoDisableAfterFailures: 5,
    });
    const updated = await getSchedule(schedule.id);
    expect(updated.failureCount).toBe(1);
    expect(updated.enabled).toBe(reason === 'mcp_unavailable');
    expect(updated.disabledReason).toBe(reason === 'mcp_unavailable' ? undefined : reason);
    expect(updated.lastRun?.mcp?.[0]).toMatchObject({
      server: 'Notion',
      agentId: 'research-agent',
      status: reason,
    });
  });

  it('keeps a run that was started without a server successful, and its schedule on', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-09-09T12:10:00Z');
    await methods.insertScheduleRun(
      runData(schedule, { scheduledFor, conversationId: 'conversation-1' }),
    );
    // The reason is kept, so the owner is told to authorize the schedule and not to reconnect.
    const skipped = {
      server: 'Notion',
      status: 'mcp_reauth_required' as const,
      reason: 'consent_revoked' as const,
      recovery: 'authorize' as const,
      skipped: true as const,
    };
    await methods.setRunFireDetails(schedule.id, scheduledFor, {
      conversationId: 'conversation-1',
      mcp: [skipped, { server: 'Linear', status: 'ready' }],
    });
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      autoDisableAfterFailures: 5,
    });
    const updated = await getSchedule(schedule.id);
    expect(updated.enabled).toBe(true);
    expect(updated.disabledReason).toBeUndefined();
    expect(updated.failureCount).toBe(0);
    expect(updated.lastRun?.status).toBe('success');
    expect(updated.lastRun?.mcp).toEqual(
      expect.arrayContaining([expect.objectContaining(skipped)]),
    );
    // What a resumed run reads back: every outcome of the check, skipped or ready.
    expect(await methods.getScheduleRunMCP(schedule.id, scheduledFor)).toEqual([
      expect.objectContaining(skipped),
      expect.objectContaining({ server: 'Linear', status: 'ready' }),
    ]);
    expect(await methods.getScheduleRunMCP(schedule.id, new Date('2020-01-01T00:00:00Z'))).toEqual(
      [],
    );
  });

  it('counts a failed run that was started without a server like any failure', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-09-09T12:20:00Z');
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'error',
      error: 'The model provider refused the request',
      mcp: [{ server: 'Notion', status: 'mcp_reauth_required', skipped: true }],
      autoDisableAfterFailures: 5,
    });
    const updated = await getSchedule(schedule.id);
    expect(updated.failureCount).toBe(1);
    expect(updated.enabled).toBe(true);
    expect(updated.disabledReason).toBeUndefined();
  });

  it('finds what an occurrence went without by the conversation it started, for its schedule and owner alone', async () => {
    const owner = new mongoose.Types.ObjectId();
    const schedule = await methods.createSchedule(scheduleData({ user: owner }));
    const other = await methods.createSchedule(scheduleData({ user: owner }));
    const skipped = {
      server: 'Notion',
      status: 'mcp_reauth_required' as const,
      skipped: true as const,
    };
    const ready = { server: 'Linear', status: 'ready' as const };
    await methods.insertScheduleRun(
      runData(schedule, {
        scheduledFor: new Date('2026-09-09T13:00:00Z'),
        conversationId: 'conversation-a',
        // Settled, so the next occurrence can be on record beside it.
        status: 'success',
        mcp: [skipped, ready],
      }),
    );
    await methods.insertScheduleRun(
      runData(schedule, {
        scheduledFor: new Date('2026-09-10T13:00:00Z'),
        conversationId: 'conversation-b',
        mcp: [ready],
      }),
    );
    const scope = { scheduleId: schedule.id, ownerId: String(owner), tenantId: null };
    expect(await methods.getScheduleConversationMCP(scope, 'conversation-a')).toEqual([
      expect.objectContaining(skipped),
      expect.objectContaining(ready),
    ]);
    // Another occurrence of the same schedule started another conversation.
    expect(await methods.getScheduleConversationMCP(scope, 'conversation-b')).toEqual([
      expect.objectContaining(ready),
    ]);
    // The conversation alone names no run: not for another schedule, nor another owner.
    expect(
      await methods.getScheduleConversationMCP(
        { ...scope, scheduleId: other.id },
        'conversation-a',
      ),
    ).toEqual([]);
    expect(
      await methods.getScheduleConversationMCP(
        { ...scope, ownerId: String(new mongoose.Types.ObjectId()) },
        'conversation-a',
      ),
    ).toEqual([]);
    expect(
      await methods.getScheduleConversationMCP(
        { ...scope, tenantId: 'another-tenant' },
        'conversation-a',
      ),
    ).toEqual([]);
    expect(await methods.getScheduleConversationMCP(scope, 'conversation-unknown')).toEqual([]);
  });

  it('stores whether a schedule runs only with every server ready', async () => {
    const strict = await methods.createSchedule({ ...scheduleData(), mcpStrict: true });
    const plain = await methods.createSchedule(scheduleData());
    expect((await getSchedule(strict.id)).mcpStrict).toBe(true);
    expect((await getSchedule(plain.id)).mcpStrict).toBeUndefined();
  });

  it('does not infer MCP disablement from an ordinary provider error prefix', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-09-09T12:30:00Z');
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'error',
      error: 'mcp_configuration_missing: provider returned this text',
      autoDisableAfterFailures: 5,
    });

    const updated = await getSchedule(schedule.id);
    expect(updated.failureCount).toBe(1);
    expect(updated.enabled).toBe(true);
    expect(updated.disabledReason).toBeUndefined();
  });

  it('uses admission response precedence for mixed MCP failures', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-09-09T12:45:00Z');
    await methods.insertScheduleRun(runData(schedule, { scheduledFor }));

    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'error',
      error: 'mixed MCP failure',
      mcp: [
        { server: 'OAuth', status: 'mcp_reauth_required' },
        { server: 'Private', status: 'mcp_permission_denied' },
      ],
      autoDisableAfterFailures: 5,
    });

    const updated = await getSchedule(schedule.id);
    expect(updated.enabled).toBe(false);
    expect(updated.disabledReason).toBe('mcp_permission_denied');
  });
});

it('does not apply a late MCP disable after a newer successful occurrence', async () => {
  const schedule = await methods.createSchedule(scheduleData());
  const older = new Date('2026-09-09T12:00:00Z');
  const newer = new Date('2026-09-09T13:00:00Z');
  await methods.insertScheduleRun(
    runData(schedule, { scheduledFor: older, status: 'requires_action' }),
  );
  await methods.insertScheduleRun(runData(schedule, { scheduledFor: newer }));
  await methods.recordRunOutcome({
    scheduleId: schedule.id,
    scheduledFor: newer,
    status: 'success',
    autoDisableAfterFailures: 5,
  });
  await methods.recordRunOutcome({
    scheduleId: schedule.id,
    scheduledFor: older,
    status: 'error',
    error: 'mcp_reauth_required: [{"server":"Notion","status":"mcp_reauth_required"}]',
    autoDisableAfterFailures: 5,
  });
  expect((await getSchedule(schedule.id)).enabled).toBe(true);
});

describe('scheduled resource bearer denial receipts', () => {
  it.each(['requires_action', 'error'] as const)(
    'does not terminalize a fresh resumed generation through a stale denied-pause snapshot status=%s',
    async (status) => {
      const schedule = await methods.createSchedule(scheduleData());
      const scheduledFor = new Date('2026-10-03T02:00:00.000Z');
      await methods.reserveStartedRun(
        runData(schedule, { scheduledFor, conversationId: 'resume-denial', capacitySlot: 1 }),
      );
      await methods.recordRunOutcome({
        scheduleId: schedule.id,
        scheduledFor,
        status: 'requires_action',
        autoDisableAfterFailures: Number.MAX_SAFE_INTEGER,
      });
      await methods.markRunResumeClaimed(schedule.id, scheduledFor, 4);
      const before = await ScheduleRun.findOne({ scheduleId: schedule.id, scheduledFor }).lean();
      await methods.recordMCPToolAuthFailure({
        scheduleId: schedule.id,
        scheduledFor,
        conversationId: 'resume-denial',
        server: 'Files',
        outcome: {
          server: 'Files',
          status: 'mcp_reauth_required',
          reason: 'consent_revoked',
          detail: 'unattended_auth_required',
          recovery: 'authorize',
          automaticReplay: false,
        },
      });
      await methods.recordRunOutcome({
        scheduleId: schedule.id,
        scheduledFor,
        status,
        resumeClaimStaleBefore: new Date(Date.now() - 10 * 60_000),
        autoDisableAfterFailures: Number.MAX_SAFE_INTEGER,
      });
      const after = await ScheduleRun.findOne({ scheduleId: schedule.id, scheduledFor }).lean();
      expect(after?.status).toBe('started');
      expect(after?.capacitySlot).toBe(4);
      expect(after?.resumeClaimedAt).toEqual(before?.resumeClaimedAt);
      expect(after?.mcp).toEqual(
        expect.arrayContaining([expect.objectContaining({ reason: 'consent_revoked' })]),
      );
    },
  );

  const outcome = {
    server: 'Files',
    agentId: 'child',
    status: 'mcp_reauth_required' as const,
    reason: 'consent_revoked' as const,
    recovery: 'authorize' as const,
    automaticReplay: false as const,
    detail: 'unattended_auth_required' as const,
  };
  it('leaves a denied pause active until the generation-aware owner drains it', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-10-03T03:00:00.000Z');
    await methods.reserveStartedRun(
      runData(schedule, { scheduledFor, conversationId: 'denied-pause', capacitySlot: 2 }),
    );
    await methods.recordMCPToolAuthFailure({
      scheduleId: schedule.id,
      scheduledFor,
      conversationId: 'denied-pause',
      server: 'Files',
      outcome,
    });
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'requires_action',
      autoDisableAfterFailures: 5,
    });
    const run = await ScheduleRun.findOne({ scheduleId: schedule.id, scheduledFor }).lean();
    expect(run?.status).toBe('started');
    expect(run?.capacitySlot).toBe(2);
    expect(run?.mcp).toEqual([outcome]);
  });

  it.each(['success', 'interrupted', 'skipped_balance'] as const)(
    'retains denial status and recovery instead of %s settlement',
    async (status) => {
      const schedule = await methods.createSchedule(scheduleData());
      const occurrence = new Date('2026-10-03T01:00:00.000Z');
      await ScheduleRun.create(
        runData(schedule, {
          scheduledFor: occurrence,
          conversationId: 'denied-conversation',
          configRevision: 0,
        }),
      );
      await expect(
        methods.recordMCPToolAuthFailure({
          scheduleId: schedule.id,
          scheduledFor: occurrence,
          conversationId: 'denied-conversation',
          server: 'Files',
          outcome,
        }),
      ).resolves.toBe(true);
      await methods.recordRunOutcome({
        scheduleId: schedule.id,
        scheduledFor: occurrence,
        status,
        autoDisableAfterFailures: 5,
      });
      const run = await ScheduleRun.findOne({
        scheduleId: schedule.id,
        scheduledFor: occurrence,
      }).lean();
      expect(run).toMatchObject({ status: 'error', mcp: [outcome] });
      const updated = await methods.getScheduleById(schedule.id);
      expect(updated?.lastRun).toMatchObject({ status: 'error', mcp: [outcome] });
      expect(updated?.enabled).toBe(false);
      expect(updated?.disabledReason).toBe('mcp_reauth_required');
    },
  );
  it('does not erase terminal receipts belonging to a live, non-deleting schedule', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-10-03T05:00:00.000Z');
    await methods.reserveStartedRun(
      runData(schedule, { scheduledFor, conversationId: 'live-history' }),
    );
    await methods.recordMCPToolAuthFailure({
      scheduleId: schedule.id,
      scheduledFor,
      conversationId: 'live-history',
      server: 'Files',
      outcome,
    });
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      autoDisableAfterFailures: 5,
    });
    const before = await getRun(schedule.id, scheduledFor);
    await expect(methods.eraseScheduleIfDrained(schedule.id)).resolves.toBe(false);
    expect(await getRun(schedule.id, scheduledFor)).toEqual(before);
  });

  it('acknowledges only matching receipts already admitted before terminal bookkeeping', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const scheduledFor = new Date('2026-10-03T04:00:00.000Z');
    const receipt = {
      scheduleId: schedule.id,
      scheduledFor,
      conversationId: 'acknowledged',
      server: 'Files',
      outcome,
    };
    await methods.reserveStartedRun(
      runData(schedule, { scheduledFor, conversationId: receipt.conversationId }),
    );
    await expect(methods.recordMCPToolAuthFailure(receipt)).resolves.toBe(true);
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      autoDisableAfterFailures: 5,
    });
    const before = await getRun(schedule.id, scheduledFor);
    await expect(methods.recordMCPToolAuthFailure(receipt)).resolves.toBe(true);
    for (const changed of [
      { ...receipt, conversationId: 'another' },
      { ...receipt, tenantId: 'another' },
      { ...receipt, scheduledFor: new Date(scheduledFor.getTime() + 1) },
      { ...receipt, outcome: { ...outcome, reason: 'consent_expired' as const } },
      { ...receipt, outcomes: [outcome, { ...outcome, server: 'new-server' }] },
      { ...receipt, outcomes: [] },
    ])
      await expect(methods.recordMCPToolAuthFailure(changed)).resolves.toBe(false);
    expect(await getRun(schedule.id, scheduledFor)).toEqual(before);
  });

  it('merges incoming diagnosis with an already-durable receipt using classic operators', async () => {
    const schedule = await methods.createSchedule(scheduleData());
    const occurrence = new Date('2026-10-03T02:00:00.000Z');
    await ScheduleRun.create(
      runData(schedule, { scheduledFor: occurrence, conversationId: 'union', configRevision: 0 }),
    );
    await methods.recordMCPToolAuthFailure({
      scheduleId: schedule.id,
      scheduledFor: occurrence,
      conversationId: 'union',
      server: 'Files',
      outcome,
    });
    const stronger = {
      ...outcome,
      server: 'Warehouse',
      status: 'mcp_permission_denied' as const,
      reason: 'tool_policy_denied' as const,
      recovery: 'restore_permission' as const,
    };
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: occurrence,
      status: 'error',
      mcp: [stronger],
      autoDisableAfterFailures: 5,
    });
    const updated = await methods.getScheduleById(schedule.id);
    expect(updated?.lastRun?.mcp).toEqual(expect.arrayContaining([outcome, stronger]));
    expect(updated?.disabledReason).toBe('mcp_permission_denied');
  });
  it('does not settle success after a concurrently admitted receipt wins', async () => {
    for (let i = 0; i < 4; i++) {
      const schedule = await methods.createSchedule(scheduleData());
      const occurrence = new Date('2026-10-03T03:00:00.000Z');
      await ScheduleRun.create(
        runData(schedule, {
          scheduledFor: occurrence,
          conversationId: 'racing',
          configRevision: 0,
        }),
      );
      const [admitted] = await Promise.all([
        methods.recordMCPToolAuthFailure({
          scheduleId: schedule.id,
          scheduledFor: occurrence,
          conversationId: 'racing',
          server: 'Files',
          outcome,
        }),
        methods.recordRunOutcome({
          scheduleId: schedule.id,
          scheduledFor: occurrence,
          status: 'success',
          autoDisableAfterFailures: 5,
        }),
      ]);
      const run = await ScheduleRun.findOne({
        scheduleId: schedule.id,
        scheduledFor: occurrence,
      }).lean();
      if (admitted) expect(run?.status).toBe('error');
      else expect(run?.mcp ?? []).toEqual([]);
    }
  });
});

it('acknowledges peer-erased schedules without deleting orphan history or live schedules', async () => {
  const schedule = await methods.createSchedule(scheduleData());
  const scheduledFor = new Date('2026-10-04T15:00:00Z');
  await methods.insertScheduleRun(runData(schedule, { scheduledFor, status: 'success' }));
  await Schedule.deleteOne({ id: schedule.id });
  await expect(methods.eraseScheduleIfDrained(schedule.id)).resolves.toBe(true);
  expect(await ScheduleRun.findOne({ scheduleId: schedule.id }).lean()).not.toBeNull();
  const live = await methods.createSchedule(scheduleData({ id: 'live-after-erasure' }));
  await expect(methods.eraseScheduleIfDrained(live.id)).resolves.toBe(false);
  expect(await Schedule.findOne({ id: live.id }).lean()).not.toBeNull();
});

describe('one-time schedules', () => {
  const HOUR_MS = 60 * 60_000;
  const past = new Date(Date.now() - HOUR_MS);
  const ahead = new Date(Date.now() + HOUR_MS);
  const cadence = { frequency: 'cron' as const, expression: '0 9 1 7 *', at: past };

  const insert = async (overrides: Partial<ISchedule> = {}, unarmed = true): Promise<ISchedule> => {
    const { nextRunAt, ...data } = scheduleData({ cadence, slot: 1, ...overrides });
    const row = await Schedule.create(unarmed ? data : { ...data, nextRunAt });
    return row.toObject() as ISchedule;
  };

  it('finishes one with no run left, keeps its result and frees its places', async () => {
    const lastRun = { status: 'success', firedAt: past } as ISchedule['lastRun'];
    const origin = { conversationId: 'chat-1', place: 0 };
    const { id, user } = await insert({ lastRun, origin });
    expect(await methods.finishSchedule(id)).toBe(true);

    const row = await methods.getScheduleById(id, user);
    expect(row).toMatchObject({ enabled: false, lastRun: { status: 'success' } });
    expect(row?.finishedAt).toBeInstanceOf(Date);
    expect(row?.slot).toBeUndefined();
    expect(row?.origin).toEqual({ conversationId: 'chat-1' });
    expect(row?.disabledReason).toBeUndefined();
    expect(await methods.countSchedulesByUser(user)).toBe(0);
    expect(await methods.finishSchedule(id)).toBe(false);
  });

  it('keeps the missed run of one given up for lateness in its history', async () => {
    const { id, user, configRevision } = await insert({ nextRunAt: past }, false);
    const missed = { scheduledFor: past, reason: 'not_started' as const, revision: configRevision };
    expect(await methods.advanceSchedule(id, null, past, undefined, missed)).toBe(true);
    expect(await methods.finishSchedule(id, 'missed')).toBe(true);
    // The row is written after the schedule finished too, as a retried write is.
    await methods.recordPendingMissed(id);
    expect(await methods.getScheduleById(id, user)).toMatchObject({
      enabled: false,
      disabledReason: 'missed',
      finishedAt: expect.any(Date),
      lastRun: { status: 'missed', error: 'not_started', scheduledFor: past },
    });
    expect(await ScheduleRun.find({ scheduleId: id }).lean()).toMatchObject([
      { status: 'missed', scheduledFor: past },
    ]);
  });

  it('finishes none whose run is still due, and none that repeats', async () => {
    const due = await insert({ nextRunAt: past }, false);
    const endless = await insert({ cadence: { frequency: 'daily', hour: 9, minute: 0 } });
    expect(await methods.finishSchedule(due.id)).toBe(false);
    expect(await methods.finishSchedule(endless.id)).toBe(false);
  });

  it.each(['skipped_overlap', 'skipped_balance'] as const)(
    'stays on while its run is going, though a manual attempt is %s',
    async (status) => {
      const schedule = await insert();
      const { id, user, configRevision } = schedule;
      const run = { conversationId: 'chat-1', scheduledFor: past, configRevision };
      await ScheduleRun.create(runData(schedule, run));
      await methods.recordSkippedRun({
        scheduleId: id,
        user,
        scheduledFor: new Date(),
        firedAt: new Date(),
        status,
        configRevision,
      });
      expect(await methods.getScheduleById(id, user)).toMatchObject({ enabled: true });

      // The run itself is what ends it.
      await methods.recordRunOutcome({
        ...run,
        scheduleId: id,
        status: 'success',
        autoDisableAfterFailures: 5,
      });
      expect(await methods.getScheduleById(id, user)).toMatchObject({
        enabled: false,
        finishedAt: expect.any(Date),
      });
    },
  );

  it('stays on while its run waits for an approval, though a manual one succeeds', async () => {
    const schedule = await insert();
    const { id, user } = schedule;
    const paused = { conversationId: 'chat-1', scheduledFor: past };
    await ScheduleRun.create(runData(schedule, { ...paused, status: 'requires_action' }));
    const manual = { conversationId: 'chat-2', scheduledFor: new Date() };
    await ScheduleRun.create(runData(schedule, manual));
    await methods.recordRunOutcome({
      ...manual,
      scheduleId: id,
      status: 'success',
      autoDisableAfterFailures: 5,
    });
    expect(await methods.getScheduleById(id, user)).toMatchObject({ enabled: true });

    await methods.recordRunOutcome({
      ...paused,
      scheduleId: id,
      status: 'success',
      autoDisableAfterFailures: 5,
    });
    expect(await methods.getScheduleById(id, user)).toMatchObject({ enabled: false });
  });

  it('stays on while a manual run is about to start', async () => {
    const { id, user } = await insert();
    const lease = await methods.acquireManualRunLease(id, user, 60_000);
    expect(await methods.finishSchedule(id)).toBe(false);
    expect(await methods.revalidateClaim(id, lease!.claimToken!, true)).toBe(true);
    await methods.releaseLease(id, lease!.claimToken!);
    expect(await methods.finishSchedule(id)).toBe(true);
  });

  it('stays on when a manual run starts between its two steps', async () => {
    const { id, user } = await insert();
    const exists = jest.spyOn(ScheduleRun, 'exists').mockImplementationOnce((async () => {
      const lease = await methods.acquireManualRunLease(id, user, 60_000);
      await methods.releaseLease(id, lease!.claimToken!);
      return null;
    }) as never);
    expect(await methods.finishSchedule(id)).toBe(false);
    exists.mockRestore();
    expect(await methods.finishSchedule(id)).toBe(true);
  });

  it('finds the ended ones, also where an older replica armed the next year', async () => {
    const ended = await insert();
    const armed = await insert({ nextRunAt: ahead }, false);
    await insert({ cadence: { ...cadence, at: ahead }, nextRunAt: ahead }, false);
    // Armed for this year by such a replica, up to two minutes after the moment itself.
    const now = new Date();
    const jittered = { cadence: { ...cadence, at: now }, nextRunAt: ahead };
    await insert(jittered, false);
    await insert({ enabled: false });
    await insert({ lastRun: { status: 'requires_action', firedAt: past } as ISchedule['lastRun'] });
    const found = (await methods.getEndedSchedules(10)).map(({ id }) => id).sort();
    expect(found).toEqual([ended.id, armed.id].sort());
  });

  it('finds the finished ones to remove by the time they ended', async () => {
    const old = await insert({ enabled: false, finishedAt: past });
    await insert({ enabled: false, finishedAt: ahead });
    const found = await methods.getFinishedSchedules(new Date(), 10);
    expect(found.map(({ id }) => id)).toEqual([old.id]);
  });

  it('removes none that was turned on again since it was found', async () => {
    const { id, user } = await insert({ enabled: false, finishedAt: past });
    const before = new Date();
    expect(await methods.getFinishedSchedules(before, 10)).toHaveLength(1);
    await methods.updateScheduleById(id, user, { enabled: true }, { finishedAt: 1 });
    expect(await methods.markScheduleDeleting(id, user, before)).toBeNull();
    expect(await methods.getScheduleById(id, user)).toMatchObject({ enabled: true });

    await Schedule.updateOne({ id }, { $set: { enabled: false, finishedAt: past } });
    expect(await methods.markScheduleDeleting(id, user, before)).toMatchObject({ deleting: true });
  });

  it('is armed after its moment only while nothing has taken it', async () => {
    const arm = (id: string) => methods.armSchedule(id, past, undefined, true);
    const { id, user } = await insert();
    expect(await arm(id)).toBe(true);
    const claimed = await methods.claimDueSchedule({ instanceId: 'a', leaseMs: 60_000 });
    expect(claimed?.id).toBe(id);
    // Its run took it: nothing is left to run, and it must not run again.
    expect(await methods.advanceSchedule(id, null, past, claimed?.claimToken)).toBe(true);
    expect(await arm(id)).toBe(false);

    const manual = await insert({ user, slot: 2 });
    await methods.acquireManualRunLease(manual.id, user, 60_000);
    expect(await arm(manual.id)).toBe(false);
    const edited = await insert({ user, slot: 3 });
    await methods.updateScheduleById(edited.id, user, { name: 'Edited' });
    expect(await arm(edited.id)).toBe(false);
  });

  it('refuses an edit decided before its run ended it, and one decided after it was revived', async () => {
    const { id, user, configRevision } = await insert();
    const edit = (expectedFinishedAt: Date | null) =>
      methods.updateScheduleById(
        id,
        user,
        { enabled: true, nextRunAt: ahead, cadence: { ...cadence, at: ahead } },
        undefined,
        { expectedConfigRevision: configRevision, expectedFinishedAt },
      );
    expect(await methods.finishSchedule(id)).toBe(true);
    expect(await edit(null)).toBeNull();
    const row = await methods.getScheduleById(id, user);
    expect(row).toMatchObject({ enabled: false, finishedAt: expect.any(Date) });
    expect(row?.nextRunAt).toBeUndefined();

    await Schedule.updateOne({ id }, { $unset: { finishedAt: 1 }, $set: { slot: 1 } });
    expect(await edit(row?.finishedAt ?? null)).toBeNull();
    expect(await edit(null)).toMatchObject({ enabled: true });
  });

  it('gives a revived one a place again, or says that there is none', async () => {
    const user = new mongoose.Types.ObjectId();
    const { id, configRevision } = await insert({
      user,
      enabled: false,
      finishedAt: past,
      slot: undefined,
    });
    await insert({ user, slot: 0 });
    const revive = (maxPerUser: number) =>
      methods.updateScheduleWithSlot(
        id,
        user,
        { enabled: true, cadence: { ...cadence, at: ahead } },
        { finishedAt: 1 },
        { expectedConfigRevision: configRevision } as never,
        maxPerUser,
      );
    expect(await revive(1)).toBe('limit');
    const revived = await revive(2);
    expect(revived).toMatchObject({ enabled: true });
    expect((revived as ISchedule).finishedAt).toBeUndefined();
    expect(await methods.countSchedulesByUser(user)).toBe(2);
  });
});

describe('schedules made from one chat', () => {
  const create = (user: ISchedule['user'], conversationId: string, maxPerChat: number) =>
    methods.createScheduleWithSlot(
      scheduleData({ user, origin: { conversationId } }),
      10,
      maxPerChat,
    );

  it('are held to their number however many are made at once', async () => {
    const user = new mongoose.Types.ObjectId();
    const made = await Promise.all(Array.from({ length: 6 }, () => create(user, 'chat-1', 2)));
    expect(made.filter((result) => result === 'chat_limit')).toHaveLength(4);
    expect(await methods.countSchedulesByUser(user)).toBe(2);
    expect(await create(user, 'chat-2', 2)).not.toBe('chat_limit');
    expect(await create(new mongoose.Types.ObjectId(), 'chat-1', 2)).not.toBe('chat_limit');
  });

  it('give their place back when one is deleted', async () => {
    const user = new mongoose.Types.ObjectId();
    const first = await create(user, 'chat-1', 1);
    expect(await create(user, 'chat-1', 1)).toBe('chat_limit');
    if (typeof first === 'string') throw new Error(first);
    await methods.markScheduleDeleting(first.id, user);
    expect(await create(user, 'chat-1', 1)).not.toBe('chat_limit');
  });
});

describe('repeating schedules that end', () => {
  const HOUR_MS = 60 * 60_000;
  const past = new Date(Date.now() - HOUR_MS);
  const ahead = new Date(Date.now() + HOUR_MS);
  const insert = async (overrides: Partial<ISchedule>, unarmed = false): Promise<ISchedule> => {
    const { nextRunAt, ...data } = scheduleData({ nextRunAt: ahead, ...overrides });
    const row = await Schedule.create(unarmed ? data : { ...data, nextRunAt });
    return row.toObject() as ISchedule;
  };

  it('are found once unarmed or armed past their end, and not before', async () => {
    const ran = await insert({ endsAt: ahead }, true);
    const armed = await insert({ endsAt: past });
    await insert({ endsAt: ahead });
    /** Its last run is late, and still due. */
    const late = await insert({ endsAt: past, nextRunAt: past });
    /** Its last run may start two minutes after the end. */
    await insert({ endsAt: new Date(Date.now() - 60_000) });
    const plain = await insert({}, true);
    const ids = (rows: ISchedule[]) => rows.map(({ id }) => id).sort();
    expect(ids(await methods.getEndedSchedules(10))).toEqual([ran.id, armed.id].sort());
    /** The sweep that arms forgotten ones would start an ended one again. */
    expect(ids(await methods.getUnarmedSchedules(10))).toEqual([plain.id]);
    expect(await methods.finishSchedule(late.id)).toBe(false);
  });

  it('are finished by the outcome of their last run', async () => {
    const schedule = await insert({ endsAt: ahead }, true);
    const { id, user, configRevision } = schedule;
    const run = { conversationId: 'chat-1', scheduledFor: past, configRevision };
    await ScheduleRun.create(runData(schedule, run));
    expect(await methods.finishSchedule(id)).toBe(false);
    await methods.recordRunOutcome({
      ...run,
      scheduleId: id,
      status: 'success',
      autoDisableAfterFailures: 5,
    });
    expect(await methods.getScheduleById(id, user)).toMatchObject({
      enabled: false,
      endsAt: ahead,
      finishedAt: expect.any(Date),
    });
  });
});

describe('schedules with a number of runs', () => {
  const due = new Date(Date.now() - 60_000);
  const soon = new Date(Date.now() + 60_000);
  const limited = (overrides: Partial<ISchedule> = {}) =>
    methods.createSchedule(
      scheduleData({
        maxRuns: 2,
        nextRunAt: due,
        retryAt: heldUntil({ maxRuns: 2 }),
        ...overrides,
      }),
    );
  const claim = (instanceId = 'w1') => methods.claimDueSchedule({ instanceId, leaseMs: 60_000 });
  const used = async (id: string) => {
    const row = await Schedule.findOne({ id }).lean<ISchedule>();
    return { runsUsed: row?.runsUsed, runsUsedFor: row?.runsUsedFor };
  };
  /** What a server of v0.9.0 asks for when it claims, and what it writes when it plans. */
  const claimAsV090 = () => {
    const now = new Date();
    return Schedule.findOne({
      enabled: true,
      deleting: { $ne: true },
      nextRunAt: { $lte: now },
      retryAt: { $not: { $gt: now } },
      $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: null }, { leaseUntil: { $lt: now } }],
    }).lean<ISchedule>();
  };

  it('count one occurrence once, however often it is tried', async () => {
    const { id } = await limited();
    const { claimToken } = (await claim())!;
    const tries = Array.from({ length: 8 }, () => methods.takeRun(id, claimToken!, due, 2));
    expect(new Set(await Promise.all(tries))).toEqual(new Set([true]));
    expect(await used(id)).toEqual({ runsUsed: 1, runsUsedFor: [due] });
  });

  it('let nothing start past the number, except the run that was counted last', async () => {
    const { id } = await limited({ runsUsed: 2, runsUsedFor: [due] });
    const { claimToken } = (await claim())!;
    expect(await methods.takeRun(id, claimToken!, soon, 2)).toBe(false);
    expect(await methods.takeRun(id, claimToken!, due, 2)).toBe(true);
    expect(await used(id)).toEqual({ runsUsed: 2, runsUsedFor: [due] });
  });

  it.each<[string, Partial<ISchedule>]>([
    ['was claimed by another server since', { claimToken: 'other' }],
    ['was turned off', { enabled: false }],
    ['is being deleted', { deleting: true }],
    ['got another number', { maxRuns: 3 }],
    ['lost its lease', { leaseUntil: new Date(0) }],
  ])('count nothing for a schedule that %s', async (_name, change) => {
    const { id } = await limited();
    const { claimToken } = (await claim())!;
    await Schedule.updateOne({ id }, { $set: change });
    expect(await methods.takeRun(id, claimToken!, due, 2)).toBe(false);
    expect(await used(id)).toEqual({});
  });

  it.each([
    ['missed', 'not_started', 0],
    ['error', 'no_access', 0],
    ['skipped_balance', undefined, 0],
    ['error', 'The model failed', 1],
    ['interrupted', undefined, 1],
    ['success', undefined, 1],
  ] as const)('keep or give back the run that ends as %s, %s', async (status, error, left) => {
    const schedule = await limited({ runsUsed: 1, runsUsedFor: [due], nextRunAt: soon });
    await ScheduleRun.create(runData(schedule, { scheduledFor: due }));
    const settle = () =>
      methods.recordRunOutcome({
        scheduleId: schedule.id,
        scheduledFor: due,
        status,
        error,
        autoDisableAfterFailures: 5,
      });
    await settle();
    await settle();
    expect((await getSchedule(schedule.id)).runsUsed).toBe(left);
  });

  it('get an earlier run back after a later one was counted, and only once', async () => {
    const { id } = await limited();
    const { claimToken } = (await claim())!;
    await methods.takeRun(id, claimToken!, due, 2);
    await methods.takeRun(id, claimToken!, soon, 2);
    await methods.returnRun(id, due);
    await methods.returnRun(id, due);
    expect(await used(id)).toEqual({ runsUsed: 1, runsUsedFor: [soon] });
  });

  it('give back a run skipped for the balance when its bookkeeping is repeated after a crash', async () => {
    const schedule = await limited({ runsUsed: 2, runsUsedFor: [due], nextRunAt: undefined });
    const row = { scheduledFor: due, status: 'skipped_balance' as const, bookkept: false };
    await ScheduleRun.create(runData(schedule, row));
    const outcome = { scheduleId: schedule.id, scheduledFor: due, status: row.status };
    await methods.finalizeBookkeeping({ ...outcome, autoDisableAfterFailures: 5 });
    expect(await getSchedule(schedule.id)).toMatchObject({ enabled: true, runsUsed: 1 });
  });

  it('get nothing back from a run counted before the number was removed and set again', async () => {
    const schedule = await limited({ runsUsed: 1, runsUsedFor: [due], nextRunAt: soon });
    const { id, user } = schedule;
    await ScheduleRun.create(runData(schedule, { scheduledFor: due }));
    const cleared = { maxRuns: 1, runsUsed: 1, runsUsedFor: 1 } as const;
    await methods.updateScheduleById(id, user, {}, cleared);
    await methods.updateScheduleById(id, user, { maxRuns: 2, runsUsed: 0 });
    const { claimToken } = (await methods.acquireManualRunLease(id, user, 60_000))!;
    await methods.takeRun(id, claimToken!, soon, 2);
    await methods.recordRunOutcome({
      scheduleId: id,
      scheduledFor: due,
      status: 'missed',
      error: 'not_started',
      autoDisableAfterFailures: 5,
    });
    expect(await used(id)).toEqual({ runsUsed: 1, runsUsedFor: [soon] });
  });

  it('are finished by the outcome of their last run, and not while it is going', async () => {
    const schedule = await limited({ runsUsed: 2, runsUsedFor: [due], nextRunAt: undefined });
    const { id } = schedule;
    await ScheduleRun.create(runData(schedule, { scheduledFor: due }));
    expect(await methods.finishSchedule(id)).toBe(false);
    await methods.recordRunOutcome({
      scheduleId: id,
      scheduledFor: due,
      status: 'error',
      error: 'The model failed',
      autoDisableAfterFailures: 1,
    });
    const after = await getSchedule(id);
    expect(after).toMatchObject({ enabled: false, runsUsed: 2, finishedAt: expect.any(Date) });
    expect(after.disabledReason).toBeUndefined();
  });

  it('stay for the sweep to plan when their last run was given back', async () => {
    const schedule = await limited({ runsUsed: 2, runsUsedFor: [due], nextRunAt: undefined });
    await ScheduleRun.create(runData(schedule, { scheduledFor: due }));
    await methods.recordRunOutcome({
      scheduleId: schedule.id,
      scheduledFor: due,
      status: 'missed',
      error: 'not_started',
      autoDisableAfterFailures: 5,
    });
    expect(await getSchedule(schedule.id)).toMatchObject({ enabled: true, runsUsed: 1 });
    expect((await methods.getEndedSchedules(10)).map(({ id }) => id)).toEqual([schedule.id]);
    /** The sweep for forgotten ones knows no number of runs on an older server. */
    expect(await methods.getUnarmedSchedules(10)).toEqual([]);
  });

  it('are not finished on a count that a run given back has changed since', async () => {
    const schedule = await limited({ runsUsed: 2, runsUsedFor: [due], nextRunAt: undefined });
    await methods.returnRun(schedule.id, due);
    expect(await methods.finishSchedule(schedule.id, undefined, schedule.runsUsed)).toBe(false);
    expect(await getSchedule(schedule.id)).toMatchObject({ enabled: true, runsUsed: 1 });
    /** Its last day may have come before its last run. */
    expect(await methods.finishSchedule(schedule.id, undefined, 1)).toBe(true);
  });

  it('are never claimed by a server of v0.9.0, also after waiting for a server', async () => {
    const { id } = await limited();
    expect(await claimAsV090()).toBeNull();
    const { claimToken } = (await claim())!;
    const wait = { scheduledFor: due, until: soon, servers: ['CS'] };
    await methods.deferSchedule(id, claimToken!, new Date(Date.now() - 1000), wait);
    expect(await claimAsV090()).toBeNull();
    const again = await claim('w2');
    expect(again?.id).toBe(id);

    /** Such a server clears the time when its page decides for the waiting run; the next count sets it. */
    await Schedule.updateOne({ id }, { $unset: { retryAt: 1 } });
    await methods.takeRun(id, again!.claimToken!, due, 2);
    expect((await getSchedule(id)).retryAt).toEqual(heldUntil({ maxRuns: 2 }));
  });

  it('keep a server of v0.9.0 waiting until their start, and no longer', async () => {
    const startsAt = new Date(Date.now() + 60_000);
    const { id } = await methods.createSchedule(
      scheduleData({ startsAt, nextRunAt: due, retryAt: heldUntil({ startsAt }) }),
    );
    expect(await claimAsV090()).toBeNull();
    await Schedule.updateOne({ id }, { $set: { retryAt: due } });
    expect((await claimAsV090())?.id).toBe(id);
    expect(heldUntil({})).toBeUndefined();
  });
});

describe('getScheduledChat', () => {
  const user = new mongoose.Types.ObjectId();
  const soon = new Date('2026-08-01T10:00:00Z');
  const later = new Date('2026-08-02T10:00:00Z');
  let slot = 0;
  const plan = (targetConversationId: string, overrides: Partial<ISchedule> = {}) =>
    Schedule.create({
      ...scheduleData({ user, target: 'fixed', targetConversationId, nextRunAt: soon }),
      slot: slot++,
      ...overrides,
    });

  it('gives the next run planned for that chat alone', async () => {
    await plan('chat-1', { nextRunAt: later });
    await plan('chat-1');
    await plan('chat-2', { nextRunAt: later });
    expect(await methods.getScheduledChat(user, 'chat-1')).toEqual({ nextRunAt: soon });
    expect(await methods.getScheduledChat(user, 'chat-2')).toEqual({ nextRunAt: later });
  });

  it('leaves out schedules that are off, being deleted or not the caller’s', async () => {
    await plan('chat-1', { enabled: false });
    await plan('chat-1', { deleting: true });
    await plan('chat-1', { user: new mongoose.Types.ObjectId() });
    expect(await methods.getScheduledChat(user, 'chat-1')).toEqual({});
  });

  it('keeps to the caller’s tenant, as the list of schedules does', async () => {
    await tenantStorage.run({ tenantId: 'tenant-b' }, () => plan('chat-1'));
    const read = () =>
      Promise.all([methods.getScheduledChat(user, 'chat-1'), methods.getSchedulesByUser(user)]);
    expect(await tenantStorage.run({ tenantId: 'tenant-a' }, read)).toEqual([{}, []]);
    expect(await tenantStorage.run({ tenantId: 'tenant-b' }, read)).toEqual([
      { nextRunAt: soon },
      [expect.objectContaining({ targetConversationId: 'chat-1' })],
    ]);
  });

  it('marks a run from its reservation to its outcome, also once nothing more is planned', async () => {
    const once = await plan('chat-1');
    await methods.reserveStartedRun(
      runData(once, {
        scheduledFor: soon,
        conversationId: 'chat-1',
        fixedScheduleTarget: 'chat-1',
      }),
    );
    expect(await methods.getScheduledChat(user, 'chat-1')).toEqual({
      nextRunAt: soon,
      running: true,
    });

    await Schedule.updateOne({ id: once.id }, { $unset: { nextRunAt: 1 } });
    expect(await methods.getScheduledChat(user, 'chat-1')).toEqual({ running: true });

    await ScheduleRun.updateOne({ scheduleId: once.id }, { status: 'success' });
    expect(await methods.getScheduledChat(user, 'chat-1')).toEqual({});
  });

  it('reads by the owner’s index, and no runs for a chat no schedule continues', async () => {
    await plan('chat-2');
    await Promise.all(
      Array.from({ length: 5 }, () => plan('chat-3', { user: new mongoose.Types.ObjectId() })),
    );
    const schedules = jest.spyOn(Schedule, 'find');
    const runs = jest.spyOn(ScheduleRun, 'exists');
    expect(await methods.getScheduledChat(user, 'chat-1')).toEqual({});
    expect(runs).not.toHaveBeenCalled();
    const read = schedules.mock.results[0].value.clone();
    schedules.mockRestore();
    runs.mockRestore();
    const { queryPlanner } = await read.explain('queryPlanner');
    const winner = JSON.stringify(queryPlanner.winningPlan);
    expect(winner).toMatch(/"indexName":"user_1/);
    expect(winner).not.toContain('COLLSCAN');
  });
});

describe('resumeSchedule', () => {
  const nextRunAt = new Date('2030-01-01T08:00:00Z');
  const consent = (revision = 'grant-1'): ISchedule['mcpConsent'] => ({
    version: 1,
    revision,
    scheduleRevision: 3,
    consents: [],
    everything: true,
    grantedAtMs: 1,
    absoluteExpiresAtMs: 2,
    revokedAtMs: null,
  });
  const stopped = (overrides: Partial<ISchedule> = {}) =>
    Schedule.create(
      scheduleData({
        enabled: false,
        disabledReason: 'mcp_reauth_required',
        configRevision: 3,
        failureCount: 1,
        mcpConsent: consent(),
        ...overrides,
      }),
    );
  const resume = (schedule: Pick<ISchedule, 'id' | 'user'>) =>
    methods.resumeSchedule({
      id: schedule.id,
      userId: schedule.user,
      reason: 'mcp_reauth_required',
      configRevision: 3,
      grantRevision: 'grant-1',
      nextRunAt,
    });

  it('turns the schedule on for its next time and keeps the grant made for it', async () => {
    const schedule = await stopped();
    expect(await resume(schedule)).toBe(true);
    const after = await getSchedule(schedule.id);
    expect(after).toMatchObject({ enabled: true, nextRunAt, failureCount: 0, configRevision: 3 });
    expect(after.disabledReason).toBeUndefined();
    expect(after.mcpConsent).toEqual(consent());
    // A second sign-in finds nothing left to do.
    expect(await resume(schedule)).toBe(false);
  });

  it.each<[string, Partial<ISchedule>]>([
    ['its owner paused', { disabledReason: undefined }],
    ['another reason stopped', { disabledReason: 'too_many_failures' }],
    ['its owner edited since', { configRevision: 4 }],
    ['has a withdrawn grant', { mcpConsent: consent('revoked') }],
    ['has no run left', { finishedAt: new Date() }],
    ['is being deleted', { deleting: true }],
  ])('leaves off a schedule that %s', async (_name, overrides) => {
    const schedule = await stopped(overrides);
    expect(await resume(schedule)).toBe(false);
    expect((await Schedule.findOne({ id: schedule.id }).lean())?.enabled).toBe(false);
  });
});
