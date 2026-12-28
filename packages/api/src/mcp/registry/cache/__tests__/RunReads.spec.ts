import type { RunSecrets } from '~/agents/host/context';
import { withRunTicket } from '~/agents/host/context';
import { RunReads } from '../RunReads';

const run = () => {
  const secrets = {} as RunSecrets;
  return <T>(work: () => T) => withRunTicket('ticket', work, { secrets });
};

describe('RunReads', () => {
  afterEach(() => jest.useRealTimers());

  it('reads once for a run, and again for the next one', async () => {
    const reads = new RunReads<number>(5000);
    let count = 0;
    const load = jest.fn(async () => ++count);
    const [one, two] = [run(), run()];
    const read = () => reads.read('a', load);
    await expect(Promise.all([one(read), one(read)])).resolves.toEqual([1, 1]);
    await expect(two(read)).resolves.toBe(2);
    await expect(one(read)).resolves.toBe(1);
    await expect(one(() => reads.read('b', load))).resolves.toBe(3);
  });

  it('reads again once the entry is too old, or was dropped, or could not be read', async () => {
    jest.useFakeTimers();
    const reads = new RunReads<number>(5000);
    let count = 0;
    const load = jest.fn(async () => ++count);
    const within = run();
    const read = () => within(() => reads.read('a', load));
    await read();
    jest.advanceTimersByTime(5000);
    await expect(read()).resolves.toBe(2);
    within(() => reads.forget());
    load.mockRejectedValueOnce(new Error('down'));
    await expect(read()).rejects.toThrow('down');
    await expect(read()).resolves.toBe(3);
  });

  it('keeps nothing outside of a run, or where caching is off', async () => {
    const load = jest.fn(async () => 1);
    const reads = new RunReads<number>(5000);
    await reads.read('a', load);
    await reads.read('a', load);
    const off = new RunReads<number>(0);
    const within = run();
    await within(() => off.read('a', load));
    await within(() => off.read('a', load));
    expect(load).toHaveBeenCalledTimes(4);
  });
});
