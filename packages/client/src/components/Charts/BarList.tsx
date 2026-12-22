import * as React from 'react';
import { stripedBar } from './stripes';
import { cn } from '~/utils';

export interface BarListRow {
  id: string;
  label: React.ReactNode;
  /** Drawn before the label, such as an avatar. */
  leading?: React.ReactNode;
  value: number;
  /** The value as the row reads it, formatted by the caller. */
  display: React.ReactNode;
  /** A secondary figure between the label and the value. */
  detail?: React.ReactNode;
}

/** A ranked list where each row's track shows its share of the largest row. */
export const BarList: React.FC<{
  rows: BarListRow[];
  label: string;
  striped?: boolean;
  className?: string;
}> = ({ rows, label, striped, className }) => {
  /** The largest row is the whole track whatever the unit; 1 only stands in when none is above
   *  zero. */
  const maximum = Math.max(0, ...rows.map((row) => row.value)) || 1;
  return (
    <ul aria-label={label} className={cn('flex flex-col gap-3.5', className)}>
      {rows.map((row) => (
        <li key={row.id} className="min-w-0">
          <div className="flex items-center gap-2 text-sm">
            {row.leading}
            <span className="text-text-primary min-w-0 flex-1 truncate">{row.label}</span>
            {row.detail != null && (
              <span className="text-text-secondary shrink-0 text-xs tabular-nums">
                {row.detail}
              </span>
            )}
            <span className="text-text-primary shrink-0 font-medium tabular-nums">
              {row.display}
            </span>
          </div>
          <div aria-hidden="true" className="bg-surface-tertiary mt-1.5 h-1.5 rounded-full">
            <div
              className={cn(
                'h-full',
                striped ? cn(stripedBar, 'text-series-1') : 'bg-series-1 rounded-full',
              )}
              style={{
                width: `${Math.max(striped && row.value <= 0 ? 0 : 1, (row.value / maximum) * 100)}%`,
              }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
};
