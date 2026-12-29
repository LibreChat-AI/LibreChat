import type { ScheduleMCPOutcome } from 'librechat-data-provider';
import type { FireableSchedule } from './types';
import { decisionOf, latestStart, onlyUnreachable, recheckAt, RECHECK_MS } from './wait';
import { computeNextRunAt } from './cadence';

const MINUTE = 60_000;
const DAILY = { frequency: 'daily', hour: 9, minute: 0 } as const;
/** A real occurrence, with the few seconds the scheduler adds to each. */
const due = computeNextRunAt({
  cadence: DAILY,
  timezone: 'America/New_York',
  scheduleId: 's1',
  after: new Date('2026-12-25T12:00:00Z'),
})!;
const limits = {
  mcpWaitMinutes: 5,
  startWithinMinutes: 60,
  once: { lateMinutes: 1440, keepDays: 30 },
};
const down: ScheduleMCPOutcome = { server: 'ClickStack', status: 'mcp_unavailable' };
const signIn: ScheduleMCPOutcome = { server: 'Notion', status: 'mcp_reauth_required' };

const schedule = (over: Partial<FireableSchedule> = {}): FireableSchedule =>
  ({
    id: 's1',
    cadence: DAILY,
    timezone: 'America/New_York',
    ...over,
  }) as FireableSchedule;

const at = (minutes: number) => new Date(due.getTime() + minutes * MINUTE);
const next = (minutes: number) => new Date(at(minutes).getTime() + RECHECK_MS);

describe('latestStart', () => {
  it('is the time a repeating schedule may be late, or a one-time one', () => {
    expect(latestStart(schedule(), due, limits)).toEqual(at(60));
    const once = schedule({
      cadence: { frequency: 'cron', expression: '0 9 25 12 *', at: due },
    });
    expect(latestStart(once, due, limits)).toEqual(at(1440));
    const strict = { ...limits, once: { lateMinutes: 0, keepDays: 30 } };
    expect(latestStart(once, due, strict)).toEqual(at(2));
  });
});

describe('recheckAt', () => {
  it('checks a server that is down once a minute until the wait is over', () => {
    expect(recheckAt(schedule(), [down], due, at(0), limits)?.at).toEqual(next(0));
    expect(recheckAt(schedule(), [down], due, at(4), limits)?.at).toEqual(next(4));
    expect(recheckAt(schedule(), [down], due, at(4.5), limits)?.at).toEqual(at(5));
    expect(recheckAt(schedule(), [down], due, at(5), limits)).toBeNull();
  });

  it('does not wait when it is turned off, or for a server only its owner can fix', () => {
    expect(recheckAt(schedule(), [down], due, at(0), { ...limits, mcpWaitMinutes: 0 })).toBeNull();
    expect(recheckAt(schedule(), [signIn], due, at(0), limits)).toBeNull();
    expect(recheckAt(schedule(), [down, signIn], due, at(0), limits)?.at).toEqual(next(0));
    const strict = schedule({ mcpStrict: true });
    expect(recheckAt(strict, [down, signIn], due, at(0), limits)).toBeNull();
    expect(recheckAt(strict, [down], due, at(0), limits)?.at).toEqual(next(0));
  });

  it('does not wait again for a server the last run went without', () => {
    const missed = schedule({
      lastRun: { status: 'success', firedAt: due, mcp: [{ ...down, skipped: true }] },
    });
    expect(recheckAt(missed, [down], due, at(0), limits)).toBeNull();
    const other: ScheduleMCPOutcome = { server: 'Linear', status: 'mcp_unavailable' };
    expect(recheckAt(missed, [down, other], due, at(0), limits)?.at).toEqual(next(0));
  });

  it('leaves half of the time a run may be late, and stops before the next run', () => {
    const short = { ...limits, mcpWaitMinutes: 60, startWithinMinutes: 6 };
    expect(recheckAt(schedule(), [down], due, at(2), short)?.at).toEqual(next(2));
    expect(recheckAt(schedule(), [down], due, at(2.5), short)?.at).toEqual(at(3));
    expect(recheckAt(schedule(), [down], due, at(3), short)).toBeNull();
    const often = schedule({ cadence: { frequency: 'cron', expression: '* * * * *' } });
    expect(recheckAt(often, [down], due, at(1), limits)).toBeNull();
  });
});

it('says when the wait ends, which is no later than the next run', () => {
  expect(recheckAt(schedule(), [down], due, at(0), limits)?.until).toEqual(at(5));
  const often = schedule({ cadence: { frequency: 'cron', expression: '*/3 * * * *' } });
  const until = recheckAt(often, [down], due, at(0), limits)?.until;
  expect(until!.getTime()).toBeLessThan(at(5).getTime());
});

it('takes a decision only for the run it was made about', () => {
  const mcpWait = { scheduledFor: due, until: at(5), servers: ['CS'], decision: 'skip' as const };
  expect(decisionOf(schedule({ mcpWait }), due)).toBe('skip');
  expect(decisionOf(schedule({ mcpWait }), at(1))).toBeUndefined();
  expect(decisionOf(schedule(), due)).toBeUndefined();
});

it('tells servers that are down from ones their owner has to fix', () => {
  expect(onlyUnreachable([{ server: 'Linear', status: 'ready' }, down])).toBe(true);
  expect(onlyUnreachable([down, signIn])).toBe(false);
  expect(onlyUnreachable([])).toBe(false);
});

it('waits in full before the last run of a schedule that ends', () => {
  const last = schedule({ cadence: { frequency: 'cron', expression: '*/3 * * * *' }, endsAt: due });
  expect(recheckAt(last, [down], due, at(0), limits)?.until).toEqual(at(5));
});
