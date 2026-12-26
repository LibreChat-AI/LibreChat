import { exhibitsConfigSchema } from 'librechat-data-provider';
import { createArtifactSweeper } from './sweep';

function makeDeps(isShuttingDown?: () => boolean) {
  const db = {
    listUncheckedArtifacts: jest.fn(async () => []),
    checkArtifact: jest.fn(async () => undefined),
    listDeletedArtifacts: jest.fn(async () => []),
    finishArtifactDeletion: jest.fn(async () => true),
    listDueArtifactBlobs: jest.fn(async () => []),
    condemnArtifactBlob: jest.fn(async () => null),
    removeArtifactBlob: jest.fn(async () => undefined),
    deferArtifactBlob: jest.fn(async () => undefined),
    listDueArtifactMarkup: jest.fn(async () => []),
    checkArtifactMarkup: jest.fn(async () => undefined),
  };
  const store = { remove: jest.fn(async () => undefined) };
  const logger = { error: jest.fn() };
  const start = createArtifactSweeper({
    db,
    store,
    logger,
    getRegion: () => undefined,
    loadConfig: async () => undefined,
    runAsSystem: (run) => run(),
    isShuttingDown,
  });
  return { db, store, logger, start };
}

describe('createArtifactSweeper shutdown lifecycle', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('cancels the initial delayed timer before any pass starts', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const { db, start } = makeDeps();

    const sweep = start({
      exhibits: exhibitsConfigSchema.parse({ sweep: { intervalMs: 1_000 } }),
    });
    await sweep.stop();
    await jest.advanceTimersByTimeAsync(5_000);

    expect(db.listUncheckedArtifacts).not.toHaveBeenCalled();
  });

  it('awaits an in-flight scheduled pass, is idempotent, and prevents subsequent ticks', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const { db, start } = makeDeps();

    let releasePass!: () => void;
    let passStarted!: () => void;
    const onPassStarted = new Promise<void>((resolve) => {
      passStarted = resolve;
    });
    db.listUncheckedArtifacts.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releasePass = () => resolve([]);
          passStarted();
        }),
    );

    const sweep = start({
      exhibits: exhibitsConfigSchema.parse({ sweep: { intervalMs: 1_000 } }),
    });
    await jest.advanceTimersByTimeAsync(500);
    await onPassStarted;

    let stopSettled = false;
    const stop1 = sweep.stop().then(() => {
      stopSettled = true;
    });
    const stop2 = sweep.stop();

    await Promise.resolve();
    expect(stopSettled).toBe(false);

    releasePass();
    await Promise.all([stop1, stop2]);
    expect(stopSettled).toBe(true);

    await jest.advanceTimersByTimeAsync(5_000);
    await sweep.stop();
    expect(db.listUncheckedArtifacts).toHaveBeenCalledTimes(1);
  });

  it('awaits a manual runOnce started after an earlier stop', async () => {
    jest.useFakeTimers();
    const { db, start } = makeDeps();
    let releasePass!: () => void;
    let passStarted!: () => void;
    const onPassStarted = new Promise<void>((resolve) => {
      passStarted = resolve;
    });
    db.listUncheckedArtifacts.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releasePass = () => resolve([]);
          passStarted();
        }),
    );

    const sweep = start({
      exhibits: exhibitsConfigSchema.parse({ sweep: { intervalMs: 10_000 } }),
    });
    await sweep.stop();

    const manual = sweep.runOnce();
    await onPassStarted;

    let secondStopSettled = false;
    const secondStop = sweep.stop().then(() => {
      secondStopSettled = true;
    });
    await Promise.resolve();
    expect(secondStopSettled).toBe(false);

    releasePass();
    await Promise.all([manual, secondStop]);
    expect(secondStopSettled).toBe(true);
  });

  it('refuses to start timers or run passes once graceful shutdown has begun', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const { db, start } = makeDeps(() => true);

    const sweep = start({
      exhibits: exhibitsConfigSchema.parse({ sweep: { intervalMs: 1_000 } }),
    });
    await jest.advanceTimersByTimeAsync(5_000);
    await sweep.runOnce();
    await sweep.stop();

    expect(db.listUncheckedArtifacts).not.toHaveBeenCalled();
  });
});
