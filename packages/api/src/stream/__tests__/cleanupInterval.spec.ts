import { logger } from '@librechat/data-schemas';
import { InMemoryEventTransport } from '../implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '../implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '../GenerationJobManager';

describe('InMemoryJobStore cleanup interval', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('reports a failed cleanup pass instead of leaving an unhandled rejection', async () => {
    const store = new InMemoryJobStore();
    const cleanup = jest.spyOn(store, 'cleanup').mockRejectedValue(new Error('cleanup failed'));
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);

    await store.initialize();
    await jest.advanceTimersByTimeAsync(60000);
    await jest.advanceTimersByTimeAsync(60000);
    await store.destroy();
    process.off('unhandledRejection', unhandled);

    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('does not start a pass while the previous one is still running', async () => {
    const store = new InMemoryJobStore();
    let finish: (n: number) => void = () => undefined;
    const cleanup = jest.spyOn(store, 'cleanup').mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          finish = resolve;
        }),
    );

    await store.initialize();
    await jest.advanceTimersByTimeAsync(180000);
    expect(cleanup).toHaveBeenCalledTimes(1);

    finish(0);
    await jest.advanceTimersByTimeAsync(60000);
    expect(cleanup).toHaveBeenCalledTimes(2);
    finish(0);
    await store.destroy();
  });
});

describe('GenerationJobManager cleanup interval', () => {
  let finish: () => void;
  let fail: (error: Error) => void;
  let store: InMemoryJobStore;
  let manager: GenerationJobManagerClass;
  let logged: jest.SpyInstance;
  let destroyStore: jest.SpyInstance;
  const unhandled = jest.fn();

  beforeEach(async () => {
    jest.useFakeTimers();
    unhandled.mockClear();
    process.on('unhandledRejection', unhandled);
    logged = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    store = new InMemoryJobStore();
    jest.spyOn(store, 'initialize').mockResolvedValue();
    destroyStore = jest.spyOn(store, 'destroy');
    jest.spyOn(store, 'cleanup').mockImplementation(
      () =>
        new Promise<number>((resolve, reject) => {
          finish = () => resolve(0);
          fail = reject;
        }),
    );
    manager = new GenerationJobManagerClass();
    manager.configure({
      jobStore: store,
      eventTransport: new InMemoryEventTransport(),
      isRedis: false,
    });
    manager.initialize();
    await jest.advanceTimersByTimeAsync(60000);
  });

  afterEach(async () => {
    finish();
    await manager.destroy();
    process.off('unhandledRejection', unhandled);
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('reports each failed pass once and keeps cleaning up', async () => {
    fail(new Error('cleanup failed'));
    await jest.advanceTimersByTimeAsync(0);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining('[GenerationJobManager] Cleanup error: Error: cleanup failed'),
    );

    await jest.advanceTimersByTimeAsync(60000);
    expect(store.cleanup).toHaveBeenCalledTimes(2);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('closes the store only after the running pass ends, even when that pass fails', async () => {
    const destroying = manager.destroy({ settlementBudgetMs: 5000 });
    await jest.advanceTimersByTimeAsync(1000);
    expect(destroyStore).not.toHaveBeenCalled();

    fail(new Error('cleanup failed'));
    await expect(destroying).resolves.toBeUndefined();
    expect(destroyStore).toHaveBeenCalledTimes(1);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('stops waiting for a stuck pass when the shutdown budget is spent', async () => {
    const destroying = manager.destroy({ settlementBudgetMs: 5000 });
    await jest.advanceTimersByTimeAsync(4999);
    expect(destroyStore).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    await expect(destroying).resolves.toBeUndefined();
    expect(destroyStore).toHaveBeenCalledTimes(1);
  });

  it('does not wait for a running pass without a budget', async () => {
    await expect(manager.destroy()).resolves.toBeUndefined();
    expect(destroyStore).toHaveBeenCalledTimes(1);
  });
});

describe('GenerationJobManager sweep for lost runs', () => {
  const lost = { streamId: 'first', createdAt: 1, provider: 'gone' };

  /** Its store has found two lost runs, and taking over the first one waits for `finish`. */
  async function sweeping() {
    let finish: () => void = () => undefined;
    const claimLostProvider = jest.fn(
      () => new Promise<boolean>((resolve) => (finish = () => resolve(false))),
    );
    const store = Object.assign(new InMemoryJobStore(), {
      claimLostProvider,
      findLostProviders: async () => [lost, { ...lost, streamId: 'second' }],
      releaseLostProvider: async () => true,
    });
    const destroyStore = jest.spyOn(store, 'destroy');
    const manager = new GenerationJobManagerClass();
    manager.configure({
      jobStore: store,
      eventTransport: new InMemoryEventTransport(),
      isRedis: true,
    });
    const sweep = manager.endLostRuns();
    await jest.advanceTimersByTimeAsync(0);
    expect(claimLostProvider).toHaveBeenCalledTimes(1);
    return { manager, sweep, claimLostProvider, destroyStore, finish: () => finish() };
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('closes the store only after the run it is ending, and takes over no other', async () => {
    const { manager, sweep, claimLostProvider, destroyStore, finish } = await sweeping();
    const destroying = manager.destroy({ settlementBudgetMs: 5000 });
    await jest.advanceTimersByTimeAsync(1000);
    expect(destroyStore).not.toHaveBeenCalled();

    finish();
    await Promise.all([sweep, destroying]);
    expect(destroyStore).toHaveBeenCalledTimes(1);
    expect(claimLostProvider).toHaveBeenCalledTimes(1);
  });

  it('stops waiting when the shutdown budget is spent', async () => {
    const { manager, sweep, destroyStore, finish } = await sweeping();
    const destroying = manager.destroy({ settlementBudgetMs: 5000 });
    await jest.advanceTimersByTimeAsync(5000);
    await destroying;
    expect(destroyStore).toHaveBeenCalledTimes(1);
    finish();
    await sweep;
  });
});
