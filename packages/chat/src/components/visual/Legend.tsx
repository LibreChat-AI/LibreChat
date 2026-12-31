import { cn } from '@librechat/client';
import type { ReactElement } from 'react';
import type { VisualSeries } from '../../core/visual/format';
import { inkOf } from './series';

/** Names the series of a chart. One series alone needs no name, unless part of it is estimated. */
export const needsLegend = (series: readonly VisualSeries[]): boolean =>
  series.length > 1 || series.some(({ projectedFrom }) => projectedFrom !== undefined);

export function Legend({
  series,
  estimate,
  bars = false,
}: {
  series: readonly VisualSeries[];
  estimate: string;
  /** Squares and a paler estimate, as bars have them, in place of lines and dashes. */
  bars?: boolean;
}): ReactElement {
  return (
    <ul
      aria-hidden="true"
      className="text-text-secondary flex min-h-6 flex-wrap items-start gap-x-4 gap-y-1 text-xs"
    >
      {series.map((item, index) => (
        <li key={index} className="flex items-center gap-1.5">
          <span
            className={cn(
              'bg-current',
              bars ? 'size-2.5 rounded-xs' : 'h-0.5 w-3.5 rounded-full',
              inkOf(item),
            )}
          />
          {item.name}
        </li>
      ))}
      {series.some(({ projectedFrom }) => projectedFrom !== undefined) && (
        <li className="flex items-center gap-1.5">
          <span
            className={cn(
              bars
                ? 'size-2.5 rounded-xs bg-current opacity-40'
                : 'w-4 border-t-2 border-dashed border-current',
              bars && series.length === 1 && inkOf(series[0]),
            )}
          />
          {estimate}
        </li>
      )}
    </ul>
  );
}
