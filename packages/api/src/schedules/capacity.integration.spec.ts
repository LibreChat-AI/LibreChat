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
    await database.connect(mongo.getUri());
    createModels(database);
    await database.models.ScheduleRun.init();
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

  const due = (id: string) =>
    methods.createSchedule({
      id,
      user,
      agent_id: 'agent',
      name: id,
      prompt: 'Report',
      cadence: { frequency: 'daily', hour: 8, minute: 0 },
      timezone: 'UTC',
      target: 'new',
      enabled: true,
      nextRunAt: new Date(Date.now() - 1000),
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
});
