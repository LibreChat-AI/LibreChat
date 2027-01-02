import * as React from 'react';
import { cn } from '~/utils';

/** Five steps of one hue, light to dark, with zero left as bare track. */
const steps = [
  'bg-surface-tertiary',
  'bg-series-1/20',
  'bg-series-1/40',
  'bg-series-1/65',
  'bg-series-1/90',
] as const;

export interface HeatmapLabels {
  label: string;
  /** Weekday names, Sunday first. */
  days: string[];
  /** The hour as a reader says it, for the caption. */
  hour: (hour: number) => string;
  /** The axis label under every sixth hour. */
  tick: (hour: number) => string;
  /** "Tuesday at 14:00: 12 messages". */
  cell: (day: string, hour: string, formatted: string, count: number) => string;
  less: string;
  more: string;
}

/**
 * Weekday rows by hour columns in one hue, so a working rhythm reads at a glance. The caption
 * names the cell under the pointer, or the busiest one, so the numbers are never only shades.
 */
export const Heatmap: React.FC<{
  /** Seven rows of 24, Sunday first. */
  values: number[][];
  labels: HeatmapLabels;
  format: (value: number) => string;
  /** One-letter day names, for a narrow column. */
  compact?: boolean;
}> = ({ values, labels, format, compact = false }) => {
  const [active, setActive] = React.useState<{ day: number; hour: number } | null>(null);
  /** Monday first, the way a working week reads. */
  const order = [1, 2, 3, 4, 5, 6, 0];
  const maximum = React.useMemo(() => Math.max(0, ...values.flat()), [values]);
  const peak = React.useMemo(() => {
    let best = { day: 0, hour: 0, value: -1 };
    values.forEach((row, day) =>
      row.forEach((value, hour) => {
        if (value > best.value) {
          best = { day, hour, value };
        }
      }),
    );
    return best;
  }, [values]);
  const step = (value: number) =>
    value <= 0 || maximum <= 0 ? 0 : Math.min(4, Math.ceil((value / maximum) * 4));
  const focus = active ?? (peak.value > 0 ? peak : null);
  const focusKey = focus ? `${focus.day}-${focus.hour}` : null;
  const gridRef = React.useRef<HTMLDivElement>(null);
  const [ring, setRing] = React.useState<{ x: number; y: number; size: number } | null>(null);
  /** The first placement lands in place; moves between cells glide. */
  const placed = React.useRef(false);
  const gliding = ring != null && placed.current;
  React.useLayoutEffect(() => {
    const grid = gridRef.current;
    const place = () => {
      const cell = focusKey && grid?.querySelector<HTMLElement>(`[data-heat="${focusKey}"]`);
      if (!grid || !cell) {
        setRing(null);
        return;
      }
      const box = grid.getBoundingClientRect();
      const rect = cell.getBoundingClientRect();
      setRing({ x: rect.left - box.left, y: rect.top - box.top, size: rect.width });
    };
    place();
    if (typeof ResizeObserver === 'undefined' || !grid) {
      return;
    }
    const observer = new ResizeObserver(place);
    observer.observe(grid);
    return () => observer.disconnect();
  }, [focusKey]);
  React.useEffect(() => {
    placed.current = ring != null;
  }, [ring]);
  const count = focus ? (values[focus.day]?.[focus.hour] ?? 0) : 0;
  const caption = focus
    ? labels.cell(labels.days[focus.day], labels.hour(focus.hour), format(count), count)
    : '';

  return (
    <div className="min-w-0">
      <div
        ref={gridRef}
        role="img"
        aria-label={`${labels.label}. ${caption}`}
        onMouseLeave={() => setActive(null)}
        className={cn(
          'relative grid gap-0.5',
          compact
            ? 'grid-cols-[1.25rem_repeat(24,minmax(0,1fr))]'
            : 'grid-cols-[2rem_repeat(24,minmax(0,1fr))]',
        )}
      >
        {order.map((day) => (
          <div key={day} className="contents">
            <span
              aria-hidden="true"
              className="text-text-secondary self-center text-xs leading-none"
            >
              {labels.days[day]?.slice(0, compact ? 1 : 3)}
            </span>
            {Array.from({ length: 24 }, (_, hour) => {
              const value = values[day]?.[hour] ?? 0;
              return (
                <span
                  key={hour}
                  aria-hidden="true"
                  data-heat={`${day}-${hour}`}
                  onMouseEnter={() => setActive({ day, hour })}
                  className={cn('aspect-square min-h-2 rounded-xs', steps[step(value)])}
                />
              );
            })}
          </div>
        ))}
        <span aria-hidden="true" />
        {ring && (
          <span
            aria-hidden="true"
            className={cn(
              'ring-text-primary pointer-events-none absolute top-0 left-0 rounded-xs ring-1 motion-reduce:transition-none',
              gliding
                ? 'transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]'
                : 'transition-none',
            )}
            style={{
              width: ring.size,
              height: ring.size,
              transform: `translate(${ring.x}px, ${ring.y}px)`,
            }}
          />
        )}
        {Array.from({ length: 24 }, (_, hour) => (
          <span
            key={hour}
            aria-hidden="true"
            className="text-text-secondary text-3xs pt-1 text-start leading-none"
          >
            {hour % 6 === 0 ? labels.tick(hour) : ''}
          </span>
        ))}
      </div>
      <div className="mt-3 flex items-center gap-3 text-xs">
        <span
          className="text-text-secondary min-w-0 flex-1 truncate tabular-nums"
          aria-live="polite"
        >
          {caption}
        </span>
        <span aria-hidden="true" className="text-text-secondary flex shrink-0 items-center gap-1">
          {labels.less}
          {steps.map((className) => (
            <span key={className} className={cn('size-2.5 rounded-xs', className)} />
          ))}
          {labels.more}
        </span>
      </div>
      {/* Every value for a screen reader, since the shades and the caption only speak for one
        cell at a time. */}
      <table className="sr-only">
        <caption>{labels.label}</caption>
        <thead>
          <tr>
            <th scope="col" />
            {Array.from({ length: 24 }, (_, hour) => (
              <th key={hour} scope="col">
                {labels.hour(hour)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {order.map((day) => (
            <tr key={day}>
              <th scope="row">{labels.days[day]}</th>
              {Array.from({ length: 24 }, (_, hour) => (
                <td key={hour}>{format(values[day]?.[hour] ?? 0)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};
