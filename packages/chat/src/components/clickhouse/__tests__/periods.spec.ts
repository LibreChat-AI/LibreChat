import type { CostEntry } from '../types';
import {
  sumCosts,
  countDays,
  getWeekLabel,
  getPeriodKey,
  groupByEntity,
  groupByPeriod,
  parseLocalDate,
} from '../periods';

const entry = (overrides: Partial<CostEntry>): CostEntry => ({
  date: '2026-01-01',
  entityId: 'e1',
  entityName: 'Orders',
  entityType: 'service',
  totalCHC: 1,
  metrics: {},
  ...overrides,
});

const on = (...dates: string[]) => dates.map((date) => entry({ date }));

describe('parseLocalDate', () => {
  it('reads a day at local midnight, not shifted from UTC', () => {
    expect(parseLocalDate('2026-03-15')).toEqual(new Date(2026, 2, 15));
  });

  it.each(['not-a-date', '2026/01/01', ''])('does not read %j', (text) => {
    expect(parseLocalDate(text)).toBeNull();
  });
});

describe('countDays', () => {
  it('counts from the earliest to the latest, both included', () => {
    expect(countDays(on('2026-01-01', '2026-01-05', '2026-01-03'))).toBe(5);
    expect(countDays(on('2026-01-15', '2026-01-15'))).toBe(1);
  });

  it('leaves out what is no day', () => {
    expect(countDays(on('2026-01-01', 'garbage', '2026-01-04'))).toBe(4);
    expect(countDays([])).toBe(0);
    expect(countDays(on('garbage'))).toBe(0);
  });
});

describe('periods', () => {
  it('are named by the day they start on, a week by its Sunday', () => {
    const wednesday = new Date(2026, 0, 14);
    expect(getPeriodKey(wednesday, 'day')).toBe('2026-01-14');
    expect(getPeriodKey(wednesday, 'week')).toBe('2026-01-11');
    expect(getPeriodKey(new Date(2026, 0, 11), 'week')).toBe('2026-01-11');
    expect(getWeekLabel(wednesday)).toMatch(/Jan.*–.*Jan/);
  });
});

describe('groupByPeriod', () => {
  it('adds up each week', () => {
    const groups = groupByPeriod(
      [
        entry({ date: '2026-01-12', totalCHC: 1 }),
        entry({ date: '2026-01-13', totalCHC: 2 }),
        entry({ date: '2026-01-19', totalCHC: 4 }),
      ],
      ['week'],
    );
    expect(groups.map((g) => g.total)).toEqual([3, 4]);
  });

  it('keeps a week together across two months', () => {
    const groups = groupByPeriod(on('2026-04-30', '2026-05-01'), ['week']);
    expect(groups).toHaveLength(1);
    expect(groups[0].total).toBe(2);
  });

  it('puts days inside weeks', () => {
    const [week] = groupByPeriod(on('2026-01-12', '2026-01-13'), ['week', 'day']);
    expect(week.isLeaf).toBe(false);
    expect(week.children).toHaveLength(2);
  });

  it('sorts by day and leaves out what is no day', () => {
    const groups = groupByPeriod(on('2026-02-10', '2026-01-10', 'garbage', '2026-03-10'), ['day']);
    expect(groups.map((g) => g.key)).toEqual(['2026-01-10', '2026-02-10', '2026-03-10']);
  });

  it('makes no group without a period', () => {
    expect(groupByPeriod([entry({})], [])).toEqual([]);
  });
});

describe('groupByEntity', () => {
  it('adds up each and puts the most expensive first', () => {
    const groups = groupByEntity([
      entry({ entityId: 'a', totalCHC: 1 }),
      entry({ entityId: 'b', totalCHC: 5 }),
      entry({ entityId: 'a', totalCHC: 2 }),
    ]);
    expect(groups.map((g) => [g.id, g.total])).toEqual([
      ['b', 5],
      ['a', 3],
    ]);
  });

  it('keeps two of the same name apart', () => {
    const groups = groupByEntity([entry({ entityId: 'one' }), entry({ entityId: 'two' })]);
    expect(groups.map((g) => g.id).sort()).toEqual(['one', 'two']);
  });
});

it('adds up costs', () => {
  expect(sumCosts([entry({ totalCHC: 1.5 }), entry({ totalCHC: 2 })])).toBe(3.5);
});
