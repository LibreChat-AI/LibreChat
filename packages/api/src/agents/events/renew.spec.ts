import type { Renewal, Renewing, Source } from './provider';
import type { Providers } from './providers';
import { providers as listed } from './providers';
import { createRenewer } from './renew';

const MINUTE = 60_000;
const INTERVAL = 15 * MINUTE;

/**
 * A renewer over one provider whose stored deadline is `due` and whose passes run `renew`. The
 * interval comes from `interval`, read again on every config read, as a reload would change it.
 */
function renewer(
  options: {
    due?: () => Date | null;
    renew?: (renewing: Renewing) => Promise<Renewal>;
    leads?: () => boolean;
    interval?: () => number;
  } = {},
) {
  const asked: number[] = [];
  const renew = jest.fn(async (renewing: Renewing): Promise<Renewal> => {
    asked.push(Date.now());
    return options.renew ? options.renew(renewing) : { renewed: 0, failed: 0 };
  });
  const source: Source = {
    admit: () => ({ secrets: [] }),
    renew,
    due: async () => options.due?.() ?? null,
  };
  const providers: Pick<Providers, 'list'> = {
    list: () => [{ provider: listed.linear, source }],
  };
  const job = createRenewer({
    getAppConfig: async () => ({
      endpoints: {
        agents: {
          events: {
            enabled: true,
            renew: { intervalMinutes: (options.interval?.() ?? INTERVAL) / MINUTE },
          },
        },
      },
    }),
    env: {},
    providers,
    leads: async () => options.leads?.() ?? true,
    canArm: () => true,
  });
  return { job, asked, renew };
}

/** Lets a timer's pass, and the timer it arms after, run. */
async function advance(ms: number): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms);
}

describe('when the renewal job runs its passes', () => {
  let start: number;

  beforeEach(() => {
    jest.useFakeTimers({ now: Date.UTC(2026, 11, 1) });
    start = Date.now();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('runs the next pass an interval on when nothing stored is due sooner', async () => {
    const { job, asked } = renewer();
    await job.initialize();
    await advance(MINUTE);
    expect(asked).toHaveLength(1);
    await advance(INTERVAL - 1);
    expect(asked).toHaveLength(1);
    await advance(1);
    expect(asked).toHaveLength(2);
    await job.stop();
  });

  it('runs the next pass at a stored deadline, whatever the last pass did', async () => {
    let due: Date | null = null;
    const { job, asked } = renewer({
      due: () => due,
      renew: async () => {
        // The deadline is stored during the pass, as a lost answer stores it.
        due = new Date(Date.now() + 5 * MINUTE);
        return { renewed: 0, failed: 0 };
      },
    });
    await job.initialize();
    await advance(MINUTE);
    await advance(5 * MINUTE - 1);
    expect(asked).toHaveLength(1);
    await advance(1);
    expect(asked).toEqual([start + MINUTE, start + 6 * MINUTE]);
    await job.stop();
  });

  it('runs the first pass after a start at a stored deadline sooner than a minute', async () => {
    const { job, asked } = renewer({ due: () => new Date(start + 40_000) });
    await job.initialize();
    await advance(40_000);
    expect(asked).toEqual([start + 40_000]);
    await job.stop();
  });

  it('still reads the stored deadline after a pass that throws', async () => {
    let due: Date | null = null;
    const { job, asked } = renewer({
      due: () => due,
      renew: async () => {
        due = new Date(Date.now() + 2 * MINUTE);
        throw new Error('store unavailable');
      },
    });
    await job.initialize();
    await advance(MINUTE);
    await advance(2 * MINUTE);
    expect(asked).toEqual([start + MINUTE, start + 3 * MINUTE]);
    await job.stop();
  });

  it('waits at least half a minute for an overdue deadline while it leads', async () => {
    const { job, asked } = renewer({ due: () => new Date(0) });
    await job.initialize();
    await advance(30_000);
    expect(asked).toHaveLength(1);
    await advance(29_999);
    expect(asked).toHaveLength(1);
    await advance(1);
    expect(asked).toHaveLength(2);
    await job.stop();
  });

  it('wakes a replica that does not lead half a minute after a deadline, then leads it', async () => {
    let leading = false;
    const due = new Date(start + 3 * MINUTE);
    const { job, asked } = renewer({ due: () => due, leads: () => leading });
    await job.initialize();
    // The first pass finds it does not lead and spends nothing.
    await advance(MINUTE);
    expect(asked).toEqual([]);
    // The leader is gone by the deadline: woken half a minute after it, this replica leads.
    leading = true;
    await advance(2 * MINUTE + 30_000 - 1);
    expect(asked).toEqual([]);
    await advance(1);
    expect(asked).toEqual([start + 3 * MINUTE + 30_000]);
    // With the deadline overdue, a replica that does not lead waits the interval, no shorter.
    leading = false;
    expect(await job.wake()).toBe(INTERVAL);
    await job.stop();
  });

  it('takes up an interval a reload changed at the next pass', async () => {
    let interval = INTERVAL;
    const { job, asked } = renewer({ interval: () => interval });
    await job.initialize();
    await advance(MINUTE);
    interval = 5 * MINUTE;
    await advance(INTERVAL);
    await advance(5 * MINUTE);
    expect(asked).toEqual([
      start + MINUTE,
      start + MINUTE + INTERVAL,
      start + MINUTE + INTERVAL + 5 * MINUTE,
    ]);
    await job.stop();
  });

  it('runs no pass after a stop that came during one', async () => {
    let release: () => void = () => undefined;
    const { job, asked } = renewer({
      renew: () =>
        new Promise<Renewal>((resolve) => {
          release = () => resolve({ renewed: 0, failed: 0 });
        }),
    });
    await job.initialize();
    await advance(MINUTE);
    expect(asked).toHaveLength(1);
    const stopped = job.stop();
    release();
    await stopped;
    await advance(2 * INTERVAL);
    expect(asked).toHaveLength(1);
  });
});
