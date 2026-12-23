import type { RunSlots } from './slots';
import { keepLease } from './lease';

describe('keepLease', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('settles only after every renewal a slow store still has in flight', async () => {
    const settle: Array<() => void> = [];
    let inFlight = 0;
    const slots = {
      adopt: () => {
        inFlight += 1;
        return new Promise<void>((resolve) =>
          settle.push(() => {
            inFlight -= 1;
            resolve();
          }),
        );
      },
    } as unknown as RunSlots;
    const stop = keepLease({
      slots,
      owner: 'user-1',
      id: 'run-1',
      holder: 'holder-1',
      leaseMs: 60_000,
      onError: () => undefined,
    });

    await jest.advanceTimersByTimeAsync(45_000);
    const stopped = stop().then(() => inFlight);
    /** The newest reply first: an older one may be the last to arrive. */
    settle.pop()?.();
    await jest.advanceTimersByTimeAsync(0);
    settle.pop()?.();

    expect(await stopped).toBe(0);
  });
});
