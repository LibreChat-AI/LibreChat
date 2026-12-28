import { ResourceType } from 'librechat-data-provider';
import type { ListingJobRecord } from '@librechat/data-schemas';
import type { DistributedLock } from '~/cache/lock';
import type { MarketplaceJobsDeps } from './jobs';
import type { RepairRow } from './install/db';
import {
  runGracefulShutdown,
  isShutdownInProgress,
  registerShutdownTask,
  __resetShutdownStateForTests,
} from '~/app/shutdown';
import { createListingJobRunner, startListingJobs } from './moderation/jobs';
import { createInstallRepair, startInstallRepair } from './install/repair';
import { createBlobSweep, startBlobSweep } from './blobs';
import { createInstallerRegistry } from './install';
import { startMarketplaceJobs } from './jobs';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createLock(overrides: Partial<DistributedLock> = {}): DistributedLock {
  return {
    acquire: jest.fn().mockResolvedValue('tok-1'),
    extend: jest.fn().mockResolvedValue(true),
    release: jest.fn().mockResolvedValue(true),
    ...overrides,
  };
}

function createRepairDb(overrides: Partial<MarketplaceJobsDeps['db']> = {}) {
  return {
    claimListingJob: jest.fn().mockResolvedValue(null),
    saveListingJobCursor: jest.fn().mockResolvedValue(true),
    finishListingJob: jest.fn().mockResolvedValue(undefined),
    hideListing: jest.fn().mockResolvedValue(true),
    sweepUnreferencedListingBlobs: jest.fn().mockResolvedValue({ deleted: 0 }),
    recountDirtyInstalls: jest.fn().mockResolvedValue(0),
    repairListingVisibility: jest.fn().mockResolvedValue(0),
    listExhaustedInstalls: jest.fn().mockResolvedValue([]),
    claimStaleInstall: jest.fn().mockResolvedValue(null),
    claimStaleUpdate: jest.fn().mockResolvedValue(null),
    releaseInstallAttempt: jest.fn().mockResolvedValue(undefined),
    touchInstall: jest.fn().mockResolvedValue(undefined),
    getInstall: jest.fn().mockResolvedValue(null),
    getListing: jest.fn().mockResolvedValue(null),
    getListingVersion: jest.fn().mockResolvedValue(null),
    getInstallableListing: jest.fn().mockResolvedValue({ ok: false, code: 'not_found' }),
    setInstallState: jest.fn().mockResolvedValue(true),
    ...overrides,
  } as unknown as MarketplaceJobsDeps['db'];
}

function createMarketplaceDeps(overrides: Partial<MarketplaceJobsDeps> = {}): MarketplaceJobsDeps {
  return {
    db: createRepairDb(),
    installers: createInstallerRegistry([]),
    lock: createLock(),
    getAppConfig: jest.fn().mockResolvedValue({ config: {} }),
    getRoleByName: jest.fn().mockResolvedValue(null),
    getUserById: jest.fn().mockResolvedValue(null),
    checkBan: jest.fn((_req, _res, next) => next()),
    checkPermission: jest.fn().mockResolvedValue(true),
    ...overrides,
  };
}

describe('Marketplace background job shutdown lifecycle', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    __resetShutdownStateForTests();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    __resetShutdownStateForTests();
  });

  describe('listing job runner', () => {
    const sampleJob = (id: string): ListingJobRecord => ({
      id,
      type: 'takedown',
      listingId: `listing-${id}`,
      tenantId: 'tenant-a',
      disableCopies: false,
      steps: [],
      cursors: {},
      attempts: 1,
    });

    it('awaits an in-flight tick across concurrent stop calls, stops claiming more jobs, and stays stopped', async () => {
      const gate = deferred<boolean>();
      const claimListingJob = jest
        .fn()
        .mockResolvedValueOnce(sampleJob('job-1'))
        .mockResolvedValueOnce(sampleJob('job-2'))
        .mockResolvedValue(null);
      const hideListing = jest.fn().mockReturnValue(gate.promise);
      const finishListingJob = jest.fn().mockResolvedValue(undefined);
      const lock = createLock();

      const runner = createListingJobRunner({
        db: {
          claimListingJob,
          saveListingJobCursor: jest.fn().mockResolvedValue(true),
          finishListingJob,
          hideListing,
        },
        lock,
        steps: {},
        intervalMs: 1_000,
      });

      runner.start();
      await jest.advanceTimersByTimeAsync(0);
      expect(claimListingJob).toHaveBeenCalledTimes(1);
      expect(hideListing).toHaveBeenCalledTimes(1);

      let firstDone = false;
      let secondDone = false;
      const firstStop = runner.stop().then(() => {
        firstDone = true;
      });
      const secondStop = runner.stop().then(() => {
        secondDone = true;
      });

      await jest.advanceTimersByTimeAsync(0);
      expect(firstDone).toBe(false);
      expect(secondDone).toBe(false);

      gate.resolve(true);
      await Promise.all([firstStop, secondStop]);

      expect(firstDone).toBe(true);
      expect(secondDone).toBe(true);
      expect(finishListingJob).toHaveBeenCalledTimes(1);
      expect(lock.release).toHaveBeenCalledTimes(1);
      expect(claimListingJob).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);

      // Idempotent repeat stop and refused restart/runOnce after stop.
      await runner.stop();
      runner.start();
      await expect(runner.runOnce()).resolves.toBe(0);
      await jest.advanceTimersByTimeAsync(5_000);
      expect(claimListingJob).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('finishes a deferred claim that resolves after stop is called before resolving stop', async () => {
      const claimGate = deferred<ListingJobRecord | null>();
      const claimListingJob = jest
        .fn()
        .mockReturnValueOnce(claimGate.promise)
        .mockResolvedValue(null);
      const finishListingJob = jest.fn().mockResolvedValue(undefined);
      const lock = createLock();

      const runner = createListingJobRunner({
        db: {
          claimListingJob,
          saveListingJobCursor: jest.fn().mockResolvedValue(true),
          finishListingJob,
          hideListing: jest.fn().mockResolvedValue(true),
        },
        lock,
        steps: {},
        intervalMs: 1_000,
      });

      runner.start();
      let stopped = false;
      const stopPromise = runner.stop().then(() => {
        stopped = true;
      });

      await jest.advanceTimersByTimeAsync(0);
      expect(stopped).toBe(false);

      claimGate.resolve(sampleJob('deferred-1'));
      await stopPromise;

      expect(stopped).toBe(true);
      expect(finishListingJob).toHaveBeenCalledTimes(1);
      expect(lock.release).toHaveBeenCalledTimes(1);
      expect(claimListingJob).toHaveBeenCalledTimes(1);
    });

    it('awaits a blocked direct runOnce call on stop and resolves stop cleanly when a tick fails', async () => {
      const gate = deferred<ListingJobRecord | null>();
      const runner = createListingJobRunner({
        db: {
          claimListingJob: jest.fn().mockReturnValueOnce(gate.promise).mockResolvedValue(null),
          saveListingJobCursor: jest.fn().mockResolvedValue(true),
          finishListingJob: jest.fn().mockResolvedValue(undefined),
          hideListing: jest.fn().mockResolvedValue(true),
        },
        lock: createLock(),
        steps: {},
        intervalMs: 1_000,
      });

      const directRun = runner.runOnce();
      let stopped = false;
      const stopPromise = runner.stop().then(() => {
        stopped = true;
      });

      await jest.advanceTimersByTimeAsync(0);
      expect(stopped).toBe(false);

      gate.resolve(null);
      await Promise.all([directRun, stopPromise]);
      expect(stopped).toBe(true);

      const failing = createListingJobRunner({
        db: {
          claimListingJob: jest.fn().mockRejectedValue(new Error('db unavailable')),
          saveListingJobCursor: jest.fn().mockResolvedValue(true),
          finishListingJob: jest.fn().mockResolvedValue(undefined),
          hideListing: jest.fn().mockResolvedValue(true),
        },
        lock: createLock(),
        steps: {},
        intervalMs: 1_000,
      });
      failing.start();
      await expect(failing.stop()).resolves.toBeUndefined();
    });

    it('refuses to start when disabled or during shutdown', async () => {
      const db = createRepairDb();
      const lock = createLock();

      expect(startListingJobs(undefined, { db, lock, steps: {} })).toBeNull();
      expect(
        startListingJobs({ marketplace: { enabled: false } }, { db, lock, steps: {} }),
      ).toBeNull();

      const isShuttingDown = () => true;
      expect(
        startListingJobs(
          { marketplace: { enabled: true } },
          { db, lock, steps: {}, isShuttingDown },
        ),
      ).toBeNull();

      const runner = createListingJobRunner({
        db,
        lock,
        steps: {},
        intervalMs: 1_000,
        isShuttingDown,
      });
      runner.start();
      expect(jest.getTimerCount()).toBe(0);
      expect(db.claimListingJob).not.toHaveBeenCalled();
    });
  });

  describe('blob sweep', () => {
    it('clears the timer and awaits an in-flight sweep and lock release across concurrent stop calls', async () => {
      const sweepGate = deferred<{ deleted: number; next?: string }>();
      const releaseGate = deferred<boolean>();
      const sweepUnreferencedListingBlobs = jest.fn().mockReturnValue(sweepGate.promise);
      const lock = createLock({
        release: jest.fn().mockReturnValue(releaseGate.promise),
      });

      const sweep = createBlobSweep({
        db: { sweepUnreferencedListingBlobs },
        lock,
        intervalMs: 1_000,
        graceMs: 60_000,
        batchSize: 50,
      });

      await jest.advanceTimersByTimeAsync(1_000);
      expect(sweepUnreferencedListingBlobs).toHaveBeenCalledTimes(1);

      let firstDone = false;
      let secondDone = false;
      const firstStop = sweep.stop().then(() => {
        firstDone = true;
      });
      const secondStop = sweep.stop().then(() => {
        secondDone = true;
      });

      await jest.advanceTimersByTimeAsync(0);
      expect(firstDone).toBe(false);
      expect(secondDone).toBe(false);

      sweepGate.resolve({ deleted: 3 });
      await jest.advanceTimersByTimeAsync(0);
      // Still awaiting lock.release before stop settles.
      expect(firstDone).toBe(false);

      releaseGate.resolve(true);
      await Promise.all([firstStop, secondStop]);

      expect(firstDone).toBe(true);
      expect(secondDone).toBe(true);
      expect(jest.getTimerCount()).toBe(0);

      await sweep.stop();
      await expect(sweep.runOnce()).resolves.toBe(0);
      await jest.advanceTimersByTimeAsync(5_000);
      expect(sweepUnreferencedListingBlobs).toHaveBeenCalledTimes(1);
    });

    it('awaits a blocked direct runOnce and does not arm timers during shutdown or when disabled', async () => {
      const sweepGate = deferred<{ deleted: number }>();
      const sweep = createBlobSweep({
        db: { sweepUnreferencedListingBlobs: jest.fn().mockReturnValue(sweepGate.promise) },
        lock: createLock(),
        intervalMs: 10_000,
        graceMs: 60_000,
        batchSize: 50,
      });

      const directRun = sweep.runOnce();
      let stopped = false;
      const stopPromise = sweep.stop().then(() => {
        stopped = true;
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(stopped).toBe(false);

      sweepGate.resolve({ deleted: 1 });
      await expect(directRun).resolves.toBe(1);
      await stopPromise;
      expect(stopped).toBe(true);

      const db = createRepairDb();
      const lock = createLock();
      expect(startBlobSweep({ marketplace: { enabled: false } }, { db, lock })).toBeNull();
      expect(startBlobSweep({ marketplace: { enabled: true } }, { db, lock })).toBeNull();

      const isShuttingDown = () => true;
      expect(
        startBlobSweep(
          { marketplace: { enabled: true, blobs: { sweepIntervalMs: 5_000 } } },
          { db, lock, isShuttingDown },
        ),
      ).toBeNull();

      const skipped = createBlobSweep({
        db,
        lock,
        intervalMs: 1_000,
        graceMs: 60_000,
        batchSize: 10,
        isShuttingDown,
      });
      expect(jest.getTimerCount()).toBe(0);
      await expect(skipped.runOnce()).resolves.toBe(0);
      await skipped.stop();
    });
  });

  describe('install repair sweep', () => {
    const sampleRow = (id: string): RepairRow => ({
      _id: id,
      userId: 'user-1',
      listingId: `listing-${id}`,
      versionId: 'ver-1',
      targetId: `target-${id}`,
      targetType: ResourceType.PROMPTGROUP,
      state: 'pending',
      attempts: 1,
      tenantId: 'tenant-a',
    });

    it('awaits an in-flight recount and skips subsequent phases when stopped mid-pass', async () => {
      const recountGate = deferred<number>();
      const db = createRepairDb({
        recountDirtyInstalls: jest.fn().mockReturnValue(recountGate.promise),
      });
      const repair = createInstallRepair({
        ...createMarketplaceDeps({ db }),
        isBanned: jest.fn().mockResolvedValue(false),
        buildRequest: jest.fn().mockResolvedValue(null),
        canInstall: jest.fn().mockResolvedValue(true),
        intervalMs: 1_000,
      });

      repair.start();
      await jest.advanceTimersByTimeAsync(0);
      expect(db.recountDirtyInstalls).toHaveBeenCalledTimes(1);

      let firstDone = false;
      let secondDone = false;
      const firstStop = repair.stop().then(() => {
        firstDone = true;
      });
      const secondStop = repair.stop().then(() => {
        secondDone = true;
      });

      await jest.advanceTimersByTimeAsync(0);
      expect(firstDone).toBe(false);
      expect(secondDone).toBe(false);

      recountGate.resolve(1);
      await Promise.all([firstStop, secondStop]);

      expect(firstDone).toBe(true);
      expect(secondDone).toBe(true);
      expect(db.repairListingVisibility).not.toHaveBeenCalled();
      expect(db.listExhaustedInstalls).not.toHaveBeenCalled();
      expect(db.claimStaleInstall).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);

      await repair.stop();
      repair.start();
      await expect(repair.runOnce()).resolves.toBe(0);
      await jest.advanceTimersByTimeAsync(5_000);
      expect(db.recountDirtyInstalls).toHaveBeenCalledTimes(1);
    });

    it('finishes a deferred stale-install claim cleanly before stop resolves and claims no more', async () => {
      const claimGate = deferred<RepairRow | null>();
      const db = createRepairDb({
        claimStaleInstall: jest.fn().mockReturnValueOnce(claimGate.promise).mockResolvedValue(null),
        getInstall: jest.fn().mockResolvedValue({ ...sampleRow('row-1'), state: 'active' }),
      });
      const lock = createLock();
      const repair = createInstallRepair({
        ...createMarketplaceDeps({ db, lock }),
        isBanned: jest.fn().mockResolvedValue(false),
        buildRequest: jest.fn().mockResolvedValue(null),
        canInstall: jest.fn().mockResolvedValue(true),
        intervalMs: 1_000,
      });

      repair.start();
      await jest.advanceTimersByTimeAsync(0);
      expect(db.claimStaleInstall).toHaveBeenCalledTimes(1);

      let stopped = false;
      const stopPromise = repair.stop().then(() => {
        stopped = true;
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(stopped).toBe(false);

      claimGate.resolve(sampleRow('row-1'));
      await stopPromise;

      expect(stopped).toBe(true);
      expect(db.getInstall).toHaveBeenCalledTimes(1);
      expect(lock.release).toHaveBeenCalledTimes(1);
      expect(db.claimStaleInstall).toHaveBeenCalledTimes(1);
      expect(db.claimStaleUpdate).not.toHaveBeenCalled();
    });

    it('stops between exhausted rows without processing remaining exhausted rows or stale claims', async () => {
      const firstInstallGate = deferred<RepairRow | null>();
      const db = createRepairDb({
        listExhaustedInstalls: jest.fn().mockResolvedValue([sampleRow('ex-1'), sampleRow('ex-2')]),
        getInstall: jest.fn().mockReturnValueOnce(firstInstallGate.promise).mockResolvedValue(null),
      });
      const repair = createInstallRepair({
        ...createMarketplaceDeps({ db }),
        isBanned: jest.fn().mockResolvedValue(false),
        buildRequest: jest.fn().mockResolvedValue(null),
        canInstall: jest.fn().mockResolvedValue(true),
        intervalMs: 1_000,
      });

      repair.start();
      await jest.advanceTimersByTimeAsync(0);
      expect(db.getInstall).toHaveBeenCalledTimes(1);

      const stopPromise = repair.stop();
      firstInstallGate.resolve(null);
      await stopPromise;

      expect(db.getInstall).toHaveBeenCalledTimes(1);
      expect(db.claimStaleInstall).not.toHaveBeenCalled();
    });

    it('refuses to start when disabled or during shutdown', () => {
      const deps = {
        ...createMarketplaceDeps(),
        isBanned: jest.fn().mockResolvedValue(false),
        buildRequest: jest.fn().mockResolvedValue(null),
        canInstall: jest.fn().mockResolvedValue(true),
      };
      expect(startInstallRepair({ marketplace: { enabled: false } }, deps)).toBeNull();

      const isShuttingDown = () => true;
      expect(
        startInstallRepair({ marketplace: { enabled: true } }, { ...deps, isShuttingDown }),
      ).toBeNull();

      const repair = createInstallRepair({ ...deps, intervalMs: 1_000, isShuttingDown });
      repair.start();
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  describe('startMarketplaceJobs aggregate handle', () => {
    it('returns null handles and no timers when disabled or shutting down', async () => {
      const disabled = startMarketplaceJobs(
        { marketplace: { enabled: false } },
        createMarketplaceDeps(),
      );
      expect(disabled.listingJobs).toBeNull();
      expect(disabled.blobSweep).toBeNull();
      expect(disabled.installRepair).toBeNull();
      expect(jest.getTimerCount()).toBe(0);
      await expect(disabled.stop()).resolves.toBeUndefined();

      const duringShutdown = startMarketplaceJobs(
        { marketplace: { enabled: true, blobs: { sweepIntervalMs: 5_000 } } },
        createMarketplaceDeps({ isShuttingDown: () => true }),
      );
      expect(duringShutdown.listingJobs).toBeNull();
      expect(duringShutdown.blobSweep).toBeNull();
      expect(duringShutdown.installRepair).toBeNull();
      expect(jest.getTimerCount()).toBe(0);
      await expect(duringShutdown.stop()).resolves.toBeUndefined();
    });

    it('keeps blobSweep null when sweepIntervalMs is disabled and drains listing and repair jobs', async () => {
      const jobs = startMarketplaceJobs(
        { marketplace: { enabled: true } },
        createMarketplaceDeps(),
      );
      expect(jobs.listingJobs).not.toBeNull();
      expect(jobs.blobSweep).toBeNull();
      expect(jobs.installRepair).not.toBeNull();

      await jobs.stop();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('drains all three in-flight jobs during pre-drain before post-drain dependency teardown runs', async () => {
      const listingGate = deferred<ListingJobRecord | null>();
      const blobGate = deferred<{ deleted: number }>();
      const repairGate = deferred<number>();
      const events: string[] = [];

      const db = createRepairDb({
        claimListingJob: jest.fn().mockImplementation(() =>
          listingGate.promise.then((val) => {
            events.push('done:listing');
            return val;
          }),
        ),
        sweepUnreferencedListingBlobs: jest.fn().mockImplementation(() =>
          blobGate.promise.then((val) => {
            events.push('done:blob');
            return val;
          }),
        ),
        recountDirtyInstalls: jest.fn().mockImplementation(() =>
          repairGate.promise.then((val) => {
            events.push('done:repair');
            return val;
          }),
        ),
      });

      const jobs = startMarketplaceJobs(
        {
          marketplace: {
            enabled: true,
            blobs: { sweepIntervalMs: 1_000 },
          },
        },
        createMarketplaceDeps({ db, isShuttingDown: isShutdownInProgress }),
      );

      expect(jobs.listingJobs).not.toBeNull();
      expect(jobs.blobSweep).not.toBeNull();
      expect(jobs.installRepair).not.toBeNull();

      // Trigger the blob sweep interval so all three jobs have in-flight work.
      await jest.advanceTimersByTimeAsync(1_000);
      expect(db.claimListingJob).toHaveBeenCalledTimes(1);
      expect(db.sweepUnreferencedListingBlobs).toHaveBeenCalledTimes(1);
      expect(db.recountDirtyInstalls).toHaveBeenCalledTimes(1);

      registerShutdownTask('marketplace jobs', jobs.stop, { phase: 'pre-drain' });
      registerShutdownTask('close dependencies', () => {
        events.push('post-drain:close-deps');
      });

      const shutdownPromise = runGracefulShutdown();
      const duplicateStop = jobs.stop();

      await jest.advanceTimersByTimeAsync(0);
      expect(events).toEqual([]);

      listingGate.resolve(null);
      await jest.advanceTimersByTimeAsync(0);
      expect(events).toEqual(['done:listing']);

      blobGate.resolve({ deleted: 0 });
      await jest.advanceTimersByTimeAsync(0);
      expect(events).toEqual(['done:listing', 'done:blob']);

      repairGate.resolve(0);
      const exitCode = await shutdownPromise;
      await duplicateStop;

      expect(exitCode).toBe(0);
      expect(events).toEqual(['done:listing', 'done:blob', 'done:repair', 'post-drain:close-deps']);
      expect(jest.getTimerCount()).toBe(0);
    });
  });
});
