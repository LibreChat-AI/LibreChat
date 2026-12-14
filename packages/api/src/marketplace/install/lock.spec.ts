import type { DistributedLock } from '~/cache/lock';
import { withInstallLock } from './service';

describe('withInstallLock', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('stops reporting the lock held once its lease passes while a renewal still hangs', async () => {
    jest.useFakeTimers();
    const lock = {
      acquire: async () => 'token',
      extend: () => new Promise<boolean>(() => undefined),
      release: async () => true,
    } as unknown as DistributedLock;

    const result = await withInstallLock(
      lock,
      'key',
      async (held) => {
        const before = held();
        jest.advanceTimersByTime(1001);
        return [before, held()];
      },
      async () => [false, false],
      1000,
    );

    expect(result).toEqual([true, false]);
  });
});
