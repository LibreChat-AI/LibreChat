import type { BalanceDisplay, TBalanceResponse } from 'librechat-data-provider';
import { summarizeBalance, formatTimeUntil, usageFigure } from '../balance';

const refilling = (over: Partial<TBalanceResponse> = {}): TBalanceResponse => ({
  tokenCredits: 12_400,
  autoRefillEnabled: true,
  refillAmount: 20_000,
  refillIntervalValue: 7,
  refillIntervalUnit: 'days',
  lastRefill: '2026-07-01T00:00:00.000Z',
  ...over,
});

describe('summarizeBalance', () => {
  it('measures spend against the refill amount under auto-refill', () => {
    const summary = summarizeBalance(refilling(), { display: 'credits', startBalance: 50_000 });
    expect(summary.allotment).toBe(20_000);
    expect(summary.usedPercent).toBe(38);
    expect(summary.tone).toBe('normal');
    expect(summary.refillAmount).toBe(20_000);
    expect(summary.nextRefill?.toISOString()).toBe('2026-07-08T00:00:00.000Z');
  });

  it('falls back to the starting balance without auto-refill', () => {
    const summary = summarizeBalance(
      { tokenCredits: 5_000, autoRefillEnabled: false },
      { display: 'percent', startBalance: 20_000 },
    );
    expect(summary.allotment).toBe(20_000);
    expect(summary.usedPercent).toBe(75);
    expect(summary.refillAmount).toBeNull();
    expect(summary.nextRefill).toBeNull();
  });

  it('has no percent without an allotment to measure against', () => {
    const summary = summarizeBalance({ tokenCredits: 5_000, autoRefillEnabled: false });
    expect(summary.display).toBe('credits');
    expect(summary.usedPercent).toBeNull();
    expect(summary.tone).toBe('normal');
  });

  it('measures against the stored allotment after the configured amount changes', () => {
    const summary = summarizeBalance(
      refilling({
        allotment: 40_000,
        allottedAt: '2026-07-01T00:00:00.000Z',
        refillAmount: 20_000,
      }),
    );
    expect(summary.allotment).toBe(40_000);
    expect(summary.usedPercent).toBe(69);
    expect(summary.refillAmount).toBe(20_000);
  });

  it('falls back to the configured amount when no allotment is stored', () => {
    expect(summarizeBalance(refilling({ allotment: 0 })).allotment).toBe(20_000);
    expect(summarizeBalance(refilling({ allotment: 40_000 })).allotment).toBe(20_000);
  });

  it('ignores an allotment from before the last refill', () => {
    const stale = refilling({ allotment: 40_000, allottedAt: '2026-06-24T00:00:00.000Z' });
    expect(summarizeBalance(stale).allotment).toBe(20_000);
  });

  it('ignores an allotment it cannot place in a period', () => {
    const unplaced = refilling({
      allotment: 40_000,
      allottedAt: '2026-07-01T00:00:00.000Z',
      lastRefill: undefined,
    });
    expect(summarizeBalance(unplaced).allotment).toBe(20_000);
  });

  it('reads 0% used when saved-up credits exceed the allotment', () => {
    const summary = summarizeBalance(refilling({ tokenCredits: 45_000 }));
    expect(summary.usedPercent).toBe(0);
  });

  it('never reads 100% used while credits remain', () => {
    const summary = summarizeBalance(refilling({ tokenCredits: 1 }));
    expect(summary.usedPercent).toBe(99);
    expect(summary.tone).toBe('warning');
  });

  it('warns from 90% spent and is empty at zero credits', () => {
    expect(summarizeBalance(refilling({ tokenCredits: 2_000 })).tone).toBe('warning');
    expect(summarizeBalance(refilling({ tokenCredits: 2_001 })).tone).toBe('normal');
    const empty = summarizeBalance(refilling({ tokenCredits: 0 }));
    expect(empty.usedPercent).toBe(100);
    expect(empty.tone).toBe('danger');
  });

  it('is empty without an allotment once credits run out', () => {
    const empty = summarizeBalance({ tokenCredits: -5, autoRefillEnabled: false });
    expect(empty.tone).toBe('danger');
    expect(empty.usedPercent).toBe(100);
  });

  it('drops an unreadable last-refill date instead of inventing one', () => {
    expect(summarizeBalance(refilling({ lastRefill: 'not a date' })).nextRefill).toBeNull();
  });
});

describe('usageFigure', () => {
  const figure = (tokenCredits: number, display: BalanceDisplay = 'credits', compact = false) =>
    usageFigure(summarizeBalance(refilling({ tokenCredits }), { display }), undefined, compact);

  it('reads what remains, not 0 used, once credits exceed the allowance', () => {
    expect(figure(12_400)).toEqual({ value: '7,600', unit: 'com_ui_usage_credits_used' });
    expect(figure(20_000)).toEqual({ value: '0', unit: 'com_ui_usage_credits_used' });
    expect(figure(20_001)).toEqual({ value: '20,001', unit: 'com_ui_usage_remaining' });
    expect(figure(98_137_433_291.42, 'credits', true)).toEqual({
      value: '98.1B',
      unit: 'com_ui_usage_remaining',
    });
    expect(figure(5_000_000, 'currency')).toEqual({
      value: '$5.00',
      unit: 'com_ui_usage_remaining',
    });
  });
});

describe('formatTimeUntil', () => {
  const now = Date.parse('2026-10-05T00:00:00.000Z');
  const at = (ms: number) => new Date(now + ms);

  it('picks minutes, hours, then days', () => {
    expect(formatTimeUntil(at(5 * 60_000), now, 'en')).toBe('in 5 minutes');
    expect(formatTimeUntil(at(3 * 3_600_000), now, 'en')).toBe('in 3 hours');
    expect(formatTimeUntil(at(3 * 86_400_000), now, 'en')).toBe('in 3 days');
  });

  it('is null once the moment has passed', () => {
    expect(formatTimeUntil(at(0), now, 'en')).toBeNull();
    expect(formatTimeUntil(at(-1), now, 'en')).toBeNull();
  });
});
