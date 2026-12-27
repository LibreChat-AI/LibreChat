import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, createTriggerRuns } from '@librechat/data-schemas';
import type { SchedulesServiceDeps } from './service';
import { createSchedulesService } from './service';
import { startScheduleEngine } from './engine';

const CAP = 5;

/**
 * An event subscription's run is a row in the same collection as a schedule's run. These run
 * the real engine and persistence, because the cap is the count and the unique index together.
 */
describe('schedule places while event runs are going', () => {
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
  });

  beforeEach(async () => {
    user = new database.Types.ObjectId();
    await database.models.Schedule.deleteMany({});
    await database.models.ScheduleRun.deleteMany({});
    const runs = createTriggerRuns(database);
    for (let n = 0; n < CAP; n++) {
      const reserved = await runs.reserve(
        {
          subject: { kind: 'subscription', id: 'subscription' },
          delivery: { key: `delivery-${n}`, event: { occurredAt: Date.now() } },
        },
        { user, firedAt: new Date(), conversationId: `event-${n}` },
      );
      if (!('run' in reserved)) throw new Error('The event run was not recorded');
    }
  });

  afterAll(async () => {
    await database.disconnect();
    await mongo.stop();
  });

  /** One server's engine. */
  function server() {
    const service = createSchedulesService({
      methods: {
        ...methods,
        getRoleByName: async () => ({ permissions: { SCHEDULES: { USE: true } } }),
      } as unknown as SchedulesServiceDeps['methods'],
      getAppConfig: (async () => ({
        interfaceConfig: { schedules: { use: true, fireConcurrency: CAP } },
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
      enqueueAgentTrigger: async () => undefined,
      getTriggerDelivery: async () => null,
    });
    return startScheduleEngine(service.engineDeps);
  }

  const MINUTE = 60_000;
  const due = (id: string, { late = 0, owner = user, hourly = false } = {}) =>
    methods.createSchedule({
      id,
      user: owner,
      agent_id: 'agent',
      name: id,
      prompt: 'Report',
      cadence: hourly
        ? {
            frequency: 'hourly',
            hour: 0,
            minute: new Date(Date.now() - late * MINUTE).getUTCMinutes(),
          }
        : { frequency: 'daily', hour: 8, minute: 0 },
      timezone: 'UTC',
      target: 'new',
      enabled: true,
      nextRunAt: new Date(Date.now() - late * MINUTE - 1000),
    });

  const started = () =>
    database.models.ScheduleRun.find({ status: 'started', kind: null })
      .select('scheduleId capacitySlot')
      .lean<Array<{ scheduleId: string; capacitySlot: number }>>();

  it('starts a due schedule while as many event runs are going as there are places', async () => {
    await due('morning');
    const engine = server();
    try {
      await engine.runTick();
    } finally {
      engine.stop();
    }

    expect(await started()).toEqual([
      expect.objectContaining({ scheduleId: 'morning', capacitySlot: 0 }),
    ]);
  });

  it('still starts no more schedules than there are places when two servers tick at once', async () => {
    await Promise.all(Array.from({ length: CAP + 3 }, (_, n) => due(`schedule-${n}`)));
    const engines = [server(), server()];
    try {
      await Promise.all(engines.map((engine) => engine.runTick()));
    } finally {
      engines.forEach((engine) => engine.stop());
    }

    const places = (await started()).map((run) => run.capacitySlot).sort();
    expect(places).toEqual(Array.from({ length: CAP }, (_, n) => n));
  });

  const names = async () => (await started()).map((run) => run.scheduleId);
  const end = (scheduleId: string) =>
    database.models.ScheduleRun.updateOne(
      { scheduleId, status: 'started' },
      { $set: { status: 'success', settledAt: new Date() }, $unset: { capacitySlot: 1 } },
    );

  it('starts a schedule that waited longer than a quarter of an hour once a place frees', async () => {
    await Promise.all(Array.from({ length: CAP }, (_, n) => due(`going-${n}`)));
    const engine = server();
    try {
      await engine.runTick();
      await due('waiting', { late: 20 });
      await engine.runTick();
      expect(await names()).not.toContain('waiting');

      await end('going-0');
      engine.wake();
      await engine.runTick();
    } finally {
      engine.stop();
    }

    expect(await names()).toContain('waiting');
  });

  it('gives a free place to the owner who has none before the one with many waiting', async () => {
    const other = new database.Types.ObjectId();
    await Promise.all(Array.from({ length: 2 * CAP }, (_, n) => due(`many-${n}`, { late: 9 })));
    await due('single', { late: 1, owner: other });
    const engine = server();
    try {
      await engine.runTick();
    } finally {
      engine.stop();
    }

    expect(await names()).toHaveLength(CAP);
    expect(await names()).toContain('single');
  });

  it('gives up an occurrence that waited too long, and still runs the newer one', async () => {
    await due('hourly', { late: 65, hourly: true });
    const engine = server();
    try {
      await engine.runTick();
    } finally {
      engine.stop();
    }

    const rows = await database.models.ScheduleRun.find({ scheduleId: 'hourly' })
      .sort({ scheduledFor: 1 })
      .lean<Array<{ status: string }>>();
    expect(rows.map((row) => row.status)).toEqual(['missed', 'started']);
  });

  describe('for a schedule that runs once', () => {
    const once = (id: string, late: number) => {
      const at = new Date(Date.now() - late * MINUTE);
      return methods.createSchedule({
        id,
        user,
        agent_id: 'agent',
        name: id,
        prompt: 'Report',
        cadence: { frequency: 'cron', expression: '0 8 1 1 *', at },
        timezone: 'UTC',
        target: 'new',
        enabled: true,
        nextRunAt: at,
      });
    };
    const rows = (scheduleId: string) =>
      database.models.ScheduleRun.find({ scheduleId }).lean<Array<{ status: string }>>();

    it('keeps its turn past the time a repeating one may wait', async () => {
      await Promise.all(Array.from({ length: CAP }, (_, n) => due(`going-${n}`)));
      const engine = server();
      try {
        await engine.runTick();
        await once('reminder', 5 * 60);
        await engine.runTick();
        expect(await rows('reminder')).toEqual([]);
        expect(await methods.getScheduleById('reminder', user)).toMatchObject({ enabled: true });

        await end('going-0');
        await engine.runTick();
      } finally {
        engine.stop();
      }

      expect((await rows('reminder')).map((row) => row.status)).toEqual(['started']);
    });

    it('ends as missed, once, when it is later than it may be', async () => {
      await once('reminder', 25 * 60);
      const engine = server();
      try {
        await engine.runTick();
        await engine.runTick();
      } finally {
        engine.stop();
      }

      expect((await rows('reminder')).map((row) => row.status)).toEqual(['missed']);
      expect(await methods.getScheduleById('reminder', user)).toMatchObject({
        enabled: false,
        disabledReason: 'missed',
        finishedAt: expect.any(Date),
      });
    });
  });

  /** An hourly schedule whose late occurrence starts now, with a newer one behind it. */
  const behind = async (ends = false) => {
    await due('hourly', { late: 58, hourly: true });
    await database.models.Schedule.updateOne(
      { id: 'hourly' },
      {
        $set: {
          'cadence.minute': new Date(Date.now() - 4 * MINUTE).getUTCMinutes(),
          ...(ends && { endsAt: new Date(Date.now() - 30 * MINUTE) }),
        },
      },
    );
  };
  /** What servers that kept finding every place taken over those stretches leave behind. */
  const waited = (...stretches: Array<readonly [from: number, to: number]>) => {
    const capacityWaits = stretches.map(([from, to]) => ({
      from: new Date(Date.now() - from * MINUTE),
      to: new Date(Date.now() - to * MINUTE),
    }));
    return database.models.Schedule.updateOne(
      { id: 'hourly' },
      { $set: { capacityWaits, capacityFullAt: capacityWaits[capacityWaits.length - 1].to } },
    );
  };
  const outcomes = async () => {
    const engine = server();
    try {
      await engine.runTick();
    } finally {
      engine.stop();
    }
    const rows = await database.models.ScheduleRun.find({ scheduleId: 'hourly' })
      .sort({ scheduledFor: 1 })
      .lean<Array<{ status: string; error?: string }>>();
    return rows.map(({ status, error }) => [status, error]);
  };

  it.each([
    ['is still waiting', [[30, 0]] as const],
    [
      'waited, before a server was away for part of the wait',
      [
        [10, 3],
        [1, 0],
      ] as const,
    ],
  ])(
    'puts the one that fell due while an earlier one %s on record as skipped',
    async (_n, seen) => {
      await behind();
      await waited(...seen);

      expect(await outcomes()).toEqual([
        ['started', undefined],
        ['skipped_overlap', 'previous_waiting'],
      ]);
    },
  );

  it.each([
    ['nothing was running', undefined],
    ['the server stopped while the run before it was waiting', [30, 20] as const],
  ])('puts it on record as missed when %s', async (_name, stretch) => {
    await behind();
    if (stretch) await waited(stretch);

    expect(await outcomes()).toEqual([
      ['started', undefined],
      ['missed', 'not_started'],
    ]);
  });

  it('leaves out one that would have been past the end of its schedule', async () => {
    await behind(true);

    expect(await outcomes()).toEqual([['started', undefined]]);
  });
});
