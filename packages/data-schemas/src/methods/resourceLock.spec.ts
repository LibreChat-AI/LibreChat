import mongoose, { Mongoose } from 'mongoose';
import { createModels, createMethods } from '..';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { ResourceLockMethods, ResourceLockAcquireData, ResourceLockReleaseData } from '..';
import type { LeaseHarness } from '~/contracts/lease';
import { createProcessPresenceMethods } from './processPresence';
import { createResourceLockModel } from '~/models/resourceLock';
import { describeLeaseConformance } from '~/contracts/lease';
import { createResourceLockMethods } from './resourceLock';
import logger from '~/config/winston';

const instances = Array.from({ length: 3 }, () => new mongoose.Mongoose());
const models = instances.map((instance) => {
  instance.set('autoIndex', false);
  instance.set('autoCreate', false);
  return createResourceLockModel(instance);
});
let server: MongoMemoryServer;
let time: Date;
const readTime = async () => time;

const harness: LeaseHarness = {
  name: 'mongoose',
  async setup() {
    server = await MongoMemoryServer.create();
    await Promise.all(instances.map((instance) => instance.connect(server.getUri())));
    await models[0].createIndexes();
    return [
      createResourceLockMethods(instances[0], readTime),
      createResourceLockMethods(instances[1], readTime),
      createResourceLockMethods(instances[2], readTime),
    ];
  },
  async teardown() {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await Promise.all(instances.map((instance) => instance.disconnect()));
    await server?.stop();
  },
  async reset() {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await models[0].deleteMany({});
  },
  setTime(now) {
    time = now;
  },
  async seed(record) {
    await models[0].create(record);
  },
  async read(key) {
    const record = await models[0].findOne({ key }).lean();
    return record
      ? { key: record.key, ownerId: record.ownerId, expiresAt: record.expiresAt }
      : null;
  },
  failNext(operation, error) {
    const method = {
      acquire: 'insertOne',
      renew: 'findOneAndUpdate',
      release: 'deleteOne',
    } as const;
    jest.spyOn(models[0].collection, method[operation]).mockImplementationOnce(() => {
      throw error;
    });
  },
};

describeLeaseConformance(harness);

describe('resource lease Mongo adapter', () => {
  beforeAll(() => harness.setup());
  afterAll(() => harness.teardown());
  beforeEach(() => harness.reset());

  it('honors stored legacy expiry and dates new leases from the database @scenario:database-clock', async () => {
    const methods = createResourceLockMethods(instances[0]);
    const clock = () => instances[0].connection.db!.command({ hello: 1 });
    const before = (await clock()).localTime as Date;
    const legacy = { key: 'legacy', ownerId: 'old', expiresAt: new Date(+before + 60_000) };
    await harness.seed(legacy);
    jest.useFakeTimers({
      now: new Date('2100-01-01'),
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
      ],
    });
    const lock = { key: 'current', ownerId: 'new', ttlMs: 30_000 };
    expect(await methods.acquireResourceLock(lock)).toBe(true);
    expect(await methods.renewResourceLock(lock)).toBe(true);
    expect(await methods.acquireResourceLock({ ...lock, key: legacy.key })).toBe(false);
    expect(await harness.read(legacy.key)).toEqual(legacy);
    const expiry = (await harness.read(lock.key))!.expiresAt.getTime();
    expect(expiry).toBeGreaterThanOrEqual(+before + lock.ttlMs);
    expect(expiry).toBeLessThanOrEqual(+(await clock()).localTime + lock.ttlMs);
  });

  it('retains resource-lease methods and parameter types through the public factory', async () => {
    const instance = new mongoose.Mongoose();
    instance.set('autoIndex', false);
    instance.set('autoCreate', false);
    try {
      await instance.connect(server.getUri());
      createModels(instance);
      const methods: ResourceLockMethods = createMethods(instance);
      const lock: ResourceLockAcquireData = { key: 'compatibility', ownerId: 'a', ttlMs: 30_000 };
      const release: ResourceLockReleaseData = { key: lock.key, ownerId: lock.ownerId };
      expect(await methods.acquireResourceLock(lock)).toBe(true);
      expect(await methods.renewResourceLock(lock)).toBe(true);
      expect(await methods.releaseResourceLock(release)).toBe(true);
    } finally {
      await instance.disconnect();
    }
  });

  it('enforces unique keys and retains TTL cleanup configuration', async () => {
    const record = { key: 'unique', ownerId: 'a', expiresAt: new Date('2100-01-01') };
    await models[0].create(record);
    await expect(models[1].create({ ...record, ownerId: 'b' })).rejects.toMatchObject({
      code: 11000,
    });
    expect(await models[0].listIndexes()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: { key: 1 }, unique: true }),
        expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 }),
      ]),
    );
  });

  it('propagates an expired-takeover driver failure without replacing the owner', async () => {
    const methods = createResourceLockMethods(instances[0], readTime);
    const record = { key: 'takeover', ownerId: 'a', expiresAt: new Date('2100-01-01') };
    await harness.seed(record);
    harness.setTime(record.expiresAt);
    const failure = new Error('takeover unavailable');
    jest.spyOn(models[0].collection, 'findOneAndUpdate').mockRejectedValueOnce(failure);
    await expect(
      methods.acquireResourceLock({ key: record.key, ownerId: 'b', ttlMs: 30_000 }),
    ).rejects.toBe(failure);
    expect(await harness.read(record.key)).toEqual(record);
  });

  it('does not claim ownership when an insert commits but its acknowledgement is lost', async () => {
    const methods = createResourceLockMethods(instances[0]);
    const insert = models[0].collection.insertOne.bind(models[0].collection);
    const failure = new mongoose.mongo.MongoNetworkError('lost acknowledgement');
    jest.spyOn(models[0].collection, 'insertOne').mockImplementationOnce(async (...args) => {
      await insert(...args);
      throw failure;
    });
    const lock = { key: 'unacknowledged', ownerId: 'a', ttlMs: 30_000 };
    await expect(methods.acquireResourceLock(lock)).rejects.toBe(failure);
    expect((await harness.read(lock.key))?.ownerId).toBe('a');
    expect(
      await createResourceLockMethods(instances[1]).acquireResourceLock({ ...lock, ownerId: 'b' }),
    ).toBe(false);
  });

  it('retries initialization after failure and shares successful readiness within a factory', async () => {
    const methods = createResourceLockMethods(instances[0]);
    const failure = new Error('index permission denied');
    const build = jest.spyOn(models[0], 'createIndexes').mockRejectedValueOnce(failure);
    const lock = { key: 'ready', ownerId: 'a', ttlMs: 30_000 };
    await expect(methods.acquireResourceLock(lock)).rejects.toBe(failure);
    expect(await harness.read(lock.key)).toBeNull();
    expect(await methods.acquireResourceLock(lock)).toBe(true);
    expect(await methods.acquireResourceLock({ ...lock, key: 'other' })).toBe(true);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    'clears the readiness timer when initialization fails: %s',
    async (initializationFails) => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      const failure = new Error('lease storage unavailable');
      const build = jest.spyOn(models[0], 'createIndexes');
      if (initializationFails) {
        build.mockRejectedValueOnce(failure);
      } else {
        build.mockResolvedValueOnce(undefined);
        jest.spyOn(models[0].collection, 'insertOne').mockRejectedValueOnce(failure);
      }
      // Keep the database clock off fake timers; this test only measures the readiness timer.
      const methods = createResourceLockMethods(instances[0], readTime);
      await expect(
        methods.acquireResourceLock({ key: 'cleanup', ownerId: 'a', ttlMs: 30_000 }),
      ).rejects.toBe(failure);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it('bounds a peer index build and retries initialization after its deadline', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const conflict = new mongoose.mongo.MongoServerError({
      code: 40333,
      message: 'index build in progress',
    });
    const build = jest
      .spyOn(models[0], 'createIndexes')
      .mockRejectedValueOnce(conflict)
      .mockRejectedValueOnce(conflict);
    const methods = createResourceLockMethods(instances[0]);
    const lock = { key: 'peer-build', ownerId: 'a', ttlMs: 30_000, readyWaitMs: 25 };
    try {
      const attempt = methods.acquireResourceLock(lock);
      await Promise.all([
        expect(attempt).rejects.toMatchObject({
          code: 'RESOURCE_LOCK_INDEXES_NOT_READY',
          waitMs: 25,
        }),
        jest.advanceTimersByTimeAsync(25),
      ]);
      // The retry helper polls every five seconds; the second conflict is past the lease deadline.
      await jest.advanceTimersByTimeAsync(5_000);
      expect(build).toHaveBeenCalledTimes(2);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
    expect(await harness.read(lock.key)).toBeNull();
    expect(await methods.acquireResourceLock({ ...lock, readyWaitMs: 2_000 })).toBe(true);
    expect(build).toHaveBeenCalledTimes(3);
  });

  it('reports a readiness timeout without writing, then can acquire after readiness', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    jest.spyOn(models[0], 'createIndexes').mockReturnValueOnce(gate);
    const methods = createResourceLockMethods(instances[0]);
    const lock = { key: 'deadline', ownerId: 'a', ttlMs: 30_000, readyWaitMs: 25 };
    const log = jest.spyOn(logger, 'error');
    const insert = jest.spyOn(models[0].collection, 'insertOne');
    const attempt = methods.acquireResourceLock(lock);
    let settled = false;
    const settle = () => {
      settled = true;
    };
    void attempt.then(settle, settle);
    try {
      await jest.advanceTimersByTimeAsync(24);
      expect(settled).toBe(false);
      await Promise.all([
        expect(attempt).rejects.toMatchObject({
          code: 'RESOURCE_LOCK_INDEXES_NOT_READY',
          waitMs: 25,
        }),
        jest.advanceTimersByTimeAsync(1),
      ]);
      expect(insert).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(expect.stringContaining('25ms'), {
        code: 'RESOURCE_LOCK_INDEXES_NOT_READY',
        waitMs: 25,
      });
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      finish();
      jest.useRealTimers();
    }
    expect(await harness.read(lock.key)).toBeNull();
    expect(await methods.acquireResourceLock(lock)).toBe(true);
  });

  it.each(['init', 'createIndexes'] as const)(
    'recovers on a later call while the first %s() never settles',
    async (step) => {
      const stalled = new Promise<never>(() => undefined);
      const spy = jest.spyOn(models[0], step);
      if (step === 'init') {
        /** Mongoose returns the same memoized promise from every init() call. */
        spy.mockReturnValue(stalled);
      } else {
        spy.mockReturnValueOnce(stalled);
      }
      const methods = createResourceLockMethods(instances[0], readTime);
      const lock = { key: 'stalled', ownerId: 'a', ttlMs: 30_000 };
      await expect(
        methods.acquireResourceLock({ ...lock, indexBuildWaitMs: 25 }),
      ).rejects.toMatchObject({ code: 'RESOURCE_LOCK_INDEXES_NOT_READY' });
      /** Timers can fire a millisecond before the wall clock reaches the deadline. */
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(await methods.acquireResourceLock(lock)).toBe(true);
    },
  );

  it('completes the bootstrap once a build that outlasted one wait is replaced', async () => {
    jest.spyOn(models[0], 'createIndexes').mockReturnValueOnce(new Promise<never>(() => undefined));
    const methods = createResourceLockMethods(instances[0]);

    const role = await methods.withUserBootstrapLock(
      async (fence) => {
        await fence();
        return 'ADMIN';
      },
      { waitMs: 5_000, indexBuildWaitMs: 1_000 },
    );

    expect(role).toBe('ADMIN');
    expect(await harness.read('user-bootstrap')).toBeNull();
  });

  it('serves callers waiting on a replacement once the slow first build finishes', async () => {
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    jest
      .spyOn(models[0], 'createIndexes')
      .mockReturnValueOnce(slow)
      .mockReturnValueOnce(new Promise<never>(() => undefined));
    const methods = createResourceLockMethods(instances[0], readTime);
    const lock = { key: 'slow', ownerId: 'a', ttlMs: 30_000 };
    await expect(
      methods.acquireResourceLock({ ...lock, indexBuildWaitMs: 25 }),
    ).rejects.toMatchObject({ code: 'RESOURCE_LOCK_INDEXES_NOT_READY' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const waiting = methods.acquireResourceLock(lock);
    finish();
    expect(await waiting).toBe(true);
  });

  it.each([undefined, 4_000])(
    '@scenario:index-wait caps readiness at the configured or default deadline (%s)',
    async (indexBuildWaitMs) => {
      const expected = indexBuildWaitMs ?? 2_000;
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      jest.spyOn(models[0], 'createIndexes').mockReturnValueOnce(gate);
      const methods = createResourceLockMethods(instances[0]);
      const lock = {
        key: 'bounded',
        ownerId: 'a',
        ttlMs: 30_000,
        readyWaitMs: 60_000,
        indexBuildWaitMs,
      };
      try {
        const attempt = methods.acquireResourceLock(lock);
        await Promise.all([
          expect(attempt).rejects.toMatchObject({
            code: 'RESOURCE_LOCK_INDEXES_NOT_READY',
            waitMs: expected,
          }),
          jest.advanceTimersByTimeAsync(expected),
        ]);
      } finally {
        finish();
        jest.useRealTimers();
      }
      expect(await harness.read(lock.key)).toBeNull();
    },
  );
});

describe('process presence', () => {
  const connection = new Mongoose();
  let database: MongoMemoryServer;
  beforeAll(async () => {
    database = await MongoMemoryServer.create();
    await connection.connect(database.getUri());
  });
  afterAll(async () => {
    await connection.disconnect();
    await database.stop();
  });

  it('calls only a recorded process gone, once its lease and the grace ran out', async () => {
    const presence = createProcessPresenceMethods(connection);

    await presence.renewProcessPresence('died', -1_000);
    await presence.renewProcessPresence('late', -1);
    await presence.renewProcessPresence('lives', 60_000);
    await presence.removeGoneProcess('lives', 0);

    expect(await presence.isProcessGone('lives', 0)).toBe(false);
    expect(await presence.isProcessGone('never-recorded', 0)).toBe(false);
    expect(await presence.isProcessGone('late', 500)).toBe(false);
    expect(await presence.isProcessGone('died', 500)).toBe(true);
    expect(await presence.listGoneProcesses(500)).toEqual(['died']);
    // Silent for longer than its lease, it says so when it comes back.
    expect(await presence.renewProcessPresence('died', 60_000)).toBe(false);
    expect(await presence.isProcessGone('died', 0)).toBe(false);
  });

  it('keeps what a later renewal wrote when an earlier one arrives after it', async () => {
    const presence = createProcessPresenceMethods(connection);
    expect(await presence.renewProcessPresence('old', 60_000)).toBe(false);

    expect(await presence.renewProcessPresence('old', -1)).toBe(true);

    expect(await presence.isProcessGone('old', 0)).toBe(false);
  });
});
