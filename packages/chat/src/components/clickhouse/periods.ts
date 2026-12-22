import type { CostEntry } from './types';

export type Period = 'day' | 'week';

interface Group {
  key: string;
  label: string;
  total: number;
}

/** A day or a week with what it cost: its entries, or the shorter periods in it. */
export type PeriodGroup = Group &
  ({ isLeaf: true; children: CostEntry[] } | { isLeaf: false; children: PeriodGroup[] });

export interface EntityGroup {
  id: string;
  name: string;
  type: string;
  total: number;
  entries: CostEntry[];
}

const MS_PER_DAY = 1000 * 60 * 60 * 24;

/** A `YYYY-MM-DD` day in the reader's time zone, where `new Date(text)` would read it as UTC. */
export function parseLocalDate(text: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return null;
  }
  const [year, month, day] = text.split('-').map(Number);
  return new Date(year, month - 1, day);
}

function localISODate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function startOfWeek(date: Date): Date {
  const start = new Date(date);
  start.setDate(date.getDate() - date.getDay());
  return start;
}

/** How many days the costs cover, the first and the last included. */
export function countDays(costs: CostEntry[]): number {
  const times = costs.flatMap(({ date }) => parseLocalDate(date)?.getTime() ?? []);
  if (times.length === 0) {
    return 0;
  }
  const first = times.reduce((a, b) => Math.min(a, b));
  const last = times.reduce((a, b) => Math.max(a, b));
  return Math.round((last - first) / MS_PER_DAY) + 1;
}

export function getWeekLabel(date: Date): string {
  const start = startOfWeek(date);
  const end = new Date(start);
  end.setDate(start.getDate() + 6);
  const format = (day: Date) =>
    day.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return `${format(start)} – ${format(end)}`;
}

/** The day a period starts on, which tells it from the others. */
export const getPeriodKey = (date: Date, period: Period): string =>
  localISODate(period === 'week' ? startOfWeek(date) : date);

const getPeriodLabel = (date: Date, period: Period): string =>
  period === 'week'
    ? getWeekLabel(date)
    : date.toLocaleDateString(undefined, {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      });

export const sumCosts = (costs: CostEntry[]): number =>
  costs.reduce((total, cost) => total + cost.totalCHC, 0);

/** Costs by the first period, and inside each by the next. One without a valid day is left out. */
export function groupByPeriod(costs: CostEntry[], periods: Period[]): PeriodGroup[] {
  const [period, ...rest] = periods;
  if (!period) {
    return [];
  }
  const groups = new Map<string, { date: Date; entries: CostEntry[] }>();
  for (const cost of costs) {
    const date = parseLocalDate(cost.date);
    if (!date) {
      continue;
    }
    const key = getPeriodKey(date, period);
    const group = groups.get(key);
    if (group) {
      group.entries.push(cost);
    } else {
      groups.set(key, { date, entries: [cost] });
    }
  }
  return [...groups]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, { date, entries }]) => {
      const group = { key, label: getPeriodLabel(date, period), total: sumCosts(entries) };
      return rest.length === 0
        ? { ...group, isLeaf: true, children: entries }
        : { ...group, isLeaf: false, children: groupByPeriod(entries, rest) };
    });
}

/** Costs by what caused them, the most expensive first. */
export function groupByEntity(costs: CostEntry[]): EntityGroup[] {
  const groups = new Map<string, EntityGroup>();
  for (const cost of costs) {
    const group = groups.get(cost.entityId);
    if (group) {
      group.total += cost.totalCHC;
      group.entries.push(cost);
    } else {
      groups.set(cost.entityId, {
        id: cost.entityId,
        name: cost.entityName,
        type: cost.entityType,
        total: cost.totalCHC,
        entries: [cost],
      });
    }
  }
  return [...groups.values()].sort((a, b) => b.total - a.total);
}
