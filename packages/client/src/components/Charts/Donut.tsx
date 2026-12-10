import * as React from 'react';
import { seriesFill, seriesStroke, slot } from './scale';
import { cn } from '~/utils';

export interface DonutSlice {
  id: string;
  label: React.ReactNode;
  value: number;
  /** The value as the legend reads it, formatted by the caller. */
  display: React.ReactNode;
  /** 1-based slot in the categorical series scale; `0` draws the neutral "Other" ring. */
  slot: number;
}

export interface DonutProps {
  slices: DonutSlice[];
  /** The figure in the middle, usually the total. */
  total: React.ReactNode;
  totalLabel: string;
  /** Names the chart for assistive technology. */
  label: string;
  percent: (share: number) => string;
  className?: string;
}

const radius = 42;
const circumference = 2 * Math.PI * radius;
/** The surface shows between touching slices, in viewBox units. */
const gap = 1.6;

/**
 * Part to whole for a handful of categories: a ring with the total in its middle and a legend
 * that carries every value, so no number lives only in a hue. Hovering a legend row lifts its
 * slice and dims the rest.
 */
export const Donut: React.FC<DonutProps> = ({
  slices,
  total,
  totalLabel,
  label,
  percent,
  className,
}) => {
  const [hovered, setActive] = React.useState<string | null>(null);
  /** Held to the slices there are now, so one that leaves the data never dims all the rest. */
  const active = slices.some((item) => item.id === hovered) ? hovered : null;
  const sum = slices.reduce((acc, item) => acc + item.value, 0);
  let offset = 0;

  return (
    <div className={cn('flex flex-col items-center gap-5', className)}>
      <div className="relative size-40 shrink-0">
        <svg viewBox="0 0 100 100" aria-hidden="true" className="size-full -rotate-90">
          <circle
            cx="50"
            cy="50"
            r={radius}
            fill="none"
            className="stroke-surface-tertiary"
            strokeWidth="10"
          />
          {sum > 0 &&
            slices.map((item) => {
              const length = (item.value / sum) * circumference;
              const dash = Math.max(0, length - (slices.length > 1 ? gap : 0));
              const element = (
                <circle
                  key={item.id}
                  cx="50"
                  cy="50"
                  r={radius}
                  fill="none"
                  strokeWidth={active === item.id ? 12 : 10}
                  strokeDasharray={`${dash} ${circumference - dash}`}
                  strokeDashoffset={-offset}
                  className={cn(
                    'transition-[opacity,stroke-width] duration-150 motion-reduce:transition-none',
                    item.slot > 0 ? seriesStroke[slot(item.slot - 1)] : 'stroke-border-heavy',
                    active != null && active !== item.id && 'opacity-30',
                  )}
                />
              );
              offset += length;
              return element;
            })}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <span className="text-text-primary text-xl leading-none font-semibold tabular-nums">
            {total}
          </span>
          <span className="text-text-secondary mt-1 text-xs">{totalLabel}</span>
        </div>
      </div>
      <ul aria-label={label} className="flex w-full flex-col gap-1">
        {slices.map((item) => (
          <li
            key={item.id}
            onMouseEnter={() => setActive(item.id)}
            onMouseLeave={() => setActive(null)}
            className="hover:bg-surface-hover -mx-2 flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm"
          >
            <span
              aria-hidden="true"
              className={cn(
                'size-2 shrink-0 rounded-full',
                item.slot > 0 ? seriesFill[slot(item.slot - 1)] : 'bg-border-heavy',
              )}
            />
            <span className="text-text-primary min-w-0 flex-1 truncate">{item.label}</span>
            <span className="text-text-primary font-medium tabular-nums">{item.display}</span>
            <span className="text-text-secondary w-10 text-end text-xs tabular-nums">
              {sum > 0 ? percent(item.value / sum) : ''}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
};
