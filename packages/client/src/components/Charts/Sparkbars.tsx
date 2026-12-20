import * as React from 'react';
import { stripedColumn } from './stripes';
import { cn } from '~/utils';

/**
 * A strip of thin columns under a headline number, one per period of its trend. Decorative:
 * the number carries the value and a chart elsewhere carries the detail.
 */
export const Sparkbars: React.FC<{ values: number[]; striped?: boolean; className?: string }> = ({
  values,
  striped,
  className,
}) => {
  const empty = striped ? 0 : '12%';
  const maximum = Math.max(0, ...values);
  return (
    <div aria-hidden="true" className={cn('flex h-6 items-end gap-0.5', className)}>
      {values.map((value, index) => (
        <span
          key={index}
          className={cn(
            'min-w-0 flex-1 rounded-xs',
            striped && stripedColumn,
            striped && 'text-series-1',
            !striped && (value > 0 ? 'bg-series-1' : 'bg-surface-tertiary'),
            !striped && index < values.length - 1 && value > 0 && 'opacity-60',
          )}
          style={{
            height: maximum > 0 && value > 0 ? `${Math.max(12, (value / maximum) * 100)}%` : empty,
          }}
        />
      ))}
    </div>
  );
};
