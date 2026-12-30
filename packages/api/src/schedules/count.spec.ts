import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, heldUntil } from '@librechat/data-schemas';
import type { ISchedule, IScheduleRun } from '@librechat/data-schemas';
import type { SchedulesServiceDeps } from './service';
import { AgentTriggerServiceUnavailableError } from '~/agents/triggers/service';
import { createSchedulesService } from './service';
import { startScheduleEngine } from './engine';

const HOUR_MS = 60 * 60_000;
const ID = 'sched-1';

/**
 * How often a schedule with a start or a number of runs really starts one. With the real engine
 * and persistence, because the count is the claim, the run's row and one write together.
 */
describe('schedules with a start or a number of runs', () => {
  let mongo: MongoMemoryServer;
  let database: mongoose.Mongoose;
  let user: mongoose.Types.ObjectId;
  let methods: ReturnType<typeof createMethods>;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    database = new mongoose.Mongoose();
    await database.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
    createModels(database);
    await database.models.ScheduleRun.createIndexes();
    methods = createMethods(database);
  }, 60_000);

  beforeEach(async () => {
    user = new database.Types.ObjectId();
    await database.models.Schedule.deleteMany({});
    await database.models.ScheduleRun.deleteMany({});
  });

  afterAll(async () => {
    await database.disconnect();
    await mongo.stop();
  });

  type Overrides = Partial<SchedulesServiceDeps['methods']> & {
    enqueue?: SchedulesServiceDeps['enqueueAgentTrigger'];
  };

  /** One server: its service, and its engine unless the test needs none. */
  function server({ enqueue = async () => undefined, ...over }: Overrides = {}) {
    const service = createSchedulesService({
      methods: {
        ...methods,
        getRoleByName: async () => ({ permissions: { SCHEDULES: { USE: true } } }),
        ...over,
      } as unknown as SchedulesServiceDeps['methods'],
      getAppConfig: (async () => ({
        interfaceConfig: { schedules: { use: true, minIntervalMinutes: 1 } },
      })) as unknown as SchedulesServiceDeps['getAppConfig'],
      findUserById: (async () => ({
        _id: user,
        role: 'USER',
      })) as SchedulesServiceDeps['findUserById'],
      findBalance: async () => null,
      upsertBalance: async () => null,
      initializeNullBalance: async () => null,
      preflightMCP: async () => [],
      resolveAgentFireAccess: async () => 'ok',
      getChatProjectGrant: methods.getChatProjectGrant,
      isUserDeleting: async () => false,
      enqueueAgentTrigger: enqueue,
      getTriggerDelivery: async () => null,
    });
    return service;
  }

  /** One pass of each server, side by side. */
  async function tick(...services: ReturnType<typeof server>[]): Promise<void> {
    const engines = services.map((service) => startScheduleEngine(service.engineDeps));
    try {
      await Promise.all(engines.map((engine) => engine.runTick()));
    } finally {
      engines.forEach((engine) => engine.stop());
    }
  }

  const make = (overrides: Partial<ISchedule> = {}) =>
    methods.createSchedule({
      id: ID,
      user,
      agent_id: 'agent',
      name: 'Report',
      prompt: 'Report',
      cadence: { frequency: 'hourly', hour: 0, minute: 0 },
      timezone: 'UTC',
      target: 'new',
      enabled: true,
      nextRunAt: new Date(Date.now() - 1000),
      retryAt: heldUntil(overrides),
      ...overrides,
    });
  const stored = () => database.models.Schedule.findOne({ id: ID }).lean<ISchedule>();
  const rows = () =>
    database.models.ScheduleRun.find({ scheduleId: ID })
      .sort({ scheduledFor: 1 })
      .lean<IScheduleRun[]>();
  const statuses = async () => (await rows()).map(({ status }) => status);
  /** The next planned run falls due, where one is planned. */
  const fallDue = () =>
    database.models.Schedule.updateOne(
      { id: ID, nextRunAt: { $exists: true } },
      { $set: { nextRunAt: new Date(Date.now() - 1000) }, $unset: { leaseUntil: 1, leaseBy: 1 } },
    );
  const settle = async (status: 'success' | 'error' | 'missed', error?: string) => {
    for (const { scheduledFor } of (await rows()).filter((row) => row.status === 'started')) {
      await methods.recordRunOutcome({
        scheduleId: ID,
        scheduledFor,
        status,
        error,
        autoDisableAfterFailures: 50,
      });
    }
  };

  it('starts exactly that many, whatever became of them and however many servers look', async () => {
    await make({ maxRuns: 3 });
    const servers = [server(), server(), server()];
    for (let round = 0; round < 6; round++) {
      await fallDue();
      await tick(...servers);
      await settle(round % 2 === 0 ? 'error' : 'success', 'The model failed');
    }
    expect(await statuses()).toEqual(['error', 'success', 'error']);
    expect(await stored()).toMatchObject({
      enabled: false,
      runsUsed: 3,
      finishedAt: expect.any(Date),
    });
  });

  it('counts a run once when the server stops right after it handed the run over', async () => {
    await make({ maxRuns: 2 });
    const crashed = server({
      advanceSchedule: async () => {
        throw new Error('The server is gone');
      },
    });
    await tick(crashed);
    expect(await stored()).toMatchObject({ runsUsed: 1, nextRunAt: expect.any(Date) });
    await settle('success');

    /** Its lease has run out, and the same occurrence is claimed again. */
    await database.models.Schedule.updateOne({ id: ID }, { $unset: { leaseUntil: 1 } });
    await tick(server());
    expect(await stored()).toMatchObject({ runsUsed: 1 });

    await fallDue();
    await tick(server());
    await settle('success');
    await fallDue();
    await tick(server());
    expect(await statuses()).toEqual(['success', 'success']);
  });

  it('hands nothing over that it could not count', async () => {
    await make({ maxRuns: 2 });
    const enqueue = jest.fn(async () => undefined);
    await tick(server({ takeRun: async () => false, enqueue }));
    expect(enqueue).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
    expect(await stored()).toMatchObject({ enabled: true, nextRunAt: expect.any(Date) });
  });

  it('plans none while the last one is going, and finishes with it', async () => {
    await make({ maxRuns: 1 });
    await tick(server());
    expect(await stored()).toMatchObject({ enabled: true, runsUsed: 1 });
    expect((await stored())?.nextRunAt).toBeUndefined();

    const engine = startScheduleEngine(server().engineDeps);
    await engine.reconcile();
    engine.stop();
    expect((await stored())?.finishedAt).toBeUndefined();

    await settle('success');
    expect(await stored()).toMatchObject({ enabled: false, finishedAt: expect.any(Date) });
  });

  it('counts no run that was skipped, and none that a person starts', async () => {
    await make({ maxRuns: 2 });
    await tick(server());
    /** The first is still going when the next falls due. */
    await fallDue();
    await tick(server());
    expect(await statuses()).toEqual(['started', 'skipped_overlap']);
    await settle('success');

    const service = server();
    const limits = await service.engineDeps.getLimits();
    const now = await service.fireScheduleNow((await stored())!, limits);
    expect(now).toMatchObject({ fired: true });
    expect(await stored()).toMatchObject({ runsUsed: 1, nextRunAt: expect.any(Date) });
  });

  it('plans another when the last one never began', async () => {
    await make({ maxRuns: 1 });
    await tick(server());
    await settle('missed', 'not_started');
    expect(await stored()).toMatchObject({ enabled: true, runsUsed: 0 });

    const engine = startScheduleEngine(server().engineDeps);
    await engine.reconcile();
    engine.stop();
    expect((await stored())?.nextRunAt?.getTime()).toBeGreaterThan(Date.now());
  });

  it('keeps a schedule whose last run is given back while the sweep looks at it', async () => {
    const due = new Date(Date.now() - HOUR_MS);
    const over = { runsUsed: 1, runsUsedFor: [due], claimToken: 'done', nextRunAt: undefined };
    await make({ maxRuns: 1, ...over });
    const getEndedSchedules = async (limit: number) => {
      const found = await methods.getEndedSchedules(limit);
      await methods.returnRun(ID, due);
      return found;
    };
    const engine = startScheduleEngine(server({ getEndedSchedules }).engineDeps);
    await engine.reconcile();
    expect(await stored()).toMatchObject({ enabled: true, runsUsed: 0 });
    await engine.reconcile();
    engine.stop();
    expect((await stored())?.nextRunAt?.getTime()).toBeGreaterThan(Date.now());
  });

  it('gives a run back whose hand-over was refused, and none that may have begun', async () => {
    await make({ maxRuns: 1 });
    const refused = async () => {
      throw new AgentTriggerServiceUnavailableError('The queue is closed');
    };
    await tick(server({ enqueue: refused }));
    expect(await statuses()).toEqual(['error']);
    expect(await stored()).toMatchObject({
      enabled: true,
      runsUsed: 0,
      nextRunAt: expect.any(Date),
    });

    await fallDue();
    const unclear = async () => {
      throw new Error('The answer was lost');
    };
    await tick(server({ enqueue: unclear }));
    expect(await statuses()).toEqual(['error', 'started']);
    expect(await stored()).toMatchObject({ runsUsed: 1 });
    expect((await stored())?.nextRunAt).toBeUndefined();
  });

  it.each([
    ['definite', 0],
    ['ambiguous', 1],
  ] as const)('counts a delivery given up for good as %s: %i', async (certainty, runsUsed) => {
    await make({ maxRuns: 1 });
    await tick(server());
    await database.models.ScheduleRun.updateMany({}, { firedAt: new Date(Date.now() - HOUR_MS) });
    const lastError = { message: 'Refused', certainty };
    const engine = startScheduleEngine({
      ...server().engineDeps,
      getTriggerDelivery: (async () => ({
        status: 'dead',
        lastError,
      })) as unknown as SchedulesServiceDeps['getTriggerDelivery'],
    });
    await engine.reconcile();
    engine.stop();
    expect(await statuses()).toEqual(['error']);
    expect(await stored()).toMatchObject({ runsUsed, enabled: runsUsed === 0 });
  });

  it('puts no run on record as missed that comes after the last one', async () => {
    const minutely = { frequency: 'cron' as const, expression: '* * * * *' };
    const nextRunAt = new Date(Date.now() - 5 * 60_000);
    await make({ maxRuns: 1, cadence: minutely, nextRunAt });
    await tick(server());
    expect(await statuses()).toEqual(['started']);
  });

  it('starts nothing that an older server planned after the last run', async () => {
    await make({ maxRuns: 2, runsUsed: 2, runsUsedFor: [new Date(Date.now() - HOUR_MS)] });
    await tick(server());
    expect(await rows()).toEqual([]);
    expect(await stored()).toMatchObject({ enabled: false, finishedAt: expect.any(Date) });
  });

  it('starts nothing that an older server planned before the start', async () => {
    const startsAt = new Date(Math.ceil(Date.now() / HOUR_MS) * HOUR_MS + 48 * HOUR_MS);
    await make({ startsAt });
    await tick(server());
    expect(await rows()).toEqual([]);
    const next = (await stored())?.nextRunAt?.getTime() ?? 0;
    expect(next - startsAt.getTime()).toBeGreaterThanOrEqual(0);
    expect(next - startsAt.getTime()).toBeLessThan(2 * 60_000);
  });

  it('counts nothing for a schedule without a number', async () => {
    const taken = jest.fn(async () => true);
    await make();
    await tick(server({ takeRun: taken }));
    expect(await statuses()).toEqual(['started']);
    expect(taken).not.toHaveBeenCalled();
    expect(await stored()).not.toHaveProperty('runsUsed');
  });
});
