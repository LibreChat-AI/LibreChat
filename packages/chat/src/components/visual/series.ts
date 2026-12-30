import type { VisualSeries } from '../../core/visual/format';

/** Room between the axis and the edge of a chart, where the frame of the keyboard focus runs. */
export const EDGE = 6;

/** Written out, because Tailwind cannot see a class that is put together. */
const INKS = [
  'text-series-1',
  'text-series-2',
  'text-series-3',
  'text-series-4',
  'text-series-5',
  'text-series-6',
  'text-series-7',
  'text-series-8',
] as const;

/** The text color of a series; its marks are drawn in `currentColor`. */
export const inkOf = ({ color }: Pick<VisualSeries, 'color'>): string => INKS[color];

/** The first estimated point of a series, or its length where all are measured. */
export const measuredUntil = ({ values, projectedFrom }: VisualSeries): number =>
  Math.min(projectedFrom ?? values.length, values.length);

/** Round steps from below the lowest value to above the highest, about four of them. */
export function ticksOf(low: number, high: number): number[] {
  const rough = (high - low || Math.abs(high) || 1) / 4;
  const size = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((factor) => factor * size).find((s) => s >= rough) ?? rough;
  const first = Math.floor(low / step);
  const last = Math.max(first + 1, Math.ceil(high / step));
  return Array.from({ length: last - first + 1 }, (_, index) =>
    Number(((first + index) * step).toPrecision(12)),
  );
}
