import type { Renewal, Renewing, Source } from './provider';
import type { Providers } from './providers';
import { providers as listed } from './providers';
import { createRenewer } from './renew';

const MINUTE = 60_000;
const INTERVAL = 15 * MINUTE;

/** A renewer over one provider whose passes answer what `answers` holds, in turn. */
function renewer(answers: Renewal[]) {
  const asked: number[] = [];
  const renew = jest.fn(async (_renewing: Renewing): Promise<Renewal> => {
    asked.push(Date.now());
    return answers.shift() ?? { renewed: 0, failed: 0 };
  });
  const source: Source = { admit: () => ({ secrets: [] }), renew };
  const providers: Pick<Providers, 'list'> = {
    list: () => [{ provider: listed.linear, source }],
  };
  const job = createRenewer({
    getAppConfig: async () => ({ endpoints: { agents: { events: { enabled: true } } } }),
    env: {},
    providers,
    leads: async () => true,
    canArm: () => true,
  });
  return { job, asked, renew };
}

/** Lets a timer's pass, and the timer it arms after, run. */
async function advance(ms: number): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms);
}

describe('when the renewal job runs its passes', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: Date.UTC(2026, 11, 1) });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('runs the next pass an interval on when nothing asked for one sooner', async () => {
    const { job, asked } = renewer([]);
    await job.initialize();
    await advance(MINUTE);
    expect(asked).toHaveLength(1);
    await advance(INTERVAL - 1);
    expect(asked).toHaveLength(1);
    await advance(1);
    expect(asked).toHaveLength(2);
    await job.stop();
  });

  it('runs the next pass when a provider asked to be tried again, sooner than the interval', async () => {
    const start = Date.now();
    const soonest = new Date(start + MINUTE + 5 * MINUTE);
    const { job, asked } = renewer([{ renewed: 0, failed: 1, soonest }]);
    await job.initialize();
    await advance(MINUTE);
    expect(asked).toHaveLength(1);
    await advance(5 * MINUTE - 1);
    expect(asked).toHaveLength(1);
    await advance(1);
    expect(asked).toEqual([start + MINUTE, soonest.getTime()]);
    // With nothing asked for after it, the one after comes an interval on.
    await advance(INTERVAL);
    expect(asked).toHaveLength(3);
    await job.stop();
  });

  it('waits at least half a minute however soon a provider asks', async () => {
    const { job, asked } = renewer([{ renewed: 0, failed: 1, soonest: new Date(0) }]);
    await job.initialize();
    await advance(MINUTE);
    await advance(29_999);
    expect(asked).toHaveLength(1);
    await advance(1);
    expect(asked).toHaveLength(2);
    await job.stop();
  });
});
