import * as React from 'react';
import { fittingTags, niceMaximum } from './scale';
import { cn } from '~/utils';

export interface BarSeries {
  id: string;
  label: string;
  values: number[];
  /** `primary` is the series the chart is about; `muted` is a comparison drawn behind it. */
  tone: 'primary' | 'muted';
}

export interface BarNote {
  label: string;
  tag?: string;
}

export interface BarChartProps {
  /** One label per column, as the tooltip and the table read it. */
  categories: string[];
  /** The short label under a column; every few columns get one. */
  ticks?: string[];
  series: BarSeries[];
  notes?: Array<BarNote | null>;
  /** Names the chart for assistive technology. */
  label: string;
  /** The exact value, for the tooltip and the table. */
  format: (value: number) => string;
  /** The short value, for the axis. */
  axisFormat: (value: number) => string;
  className?: string;
}

const toneFill = { primary: 'bg-series-1', muted: 'bg-border-medium' } as const;

/**
 * Columns on a shared zero baseline, one group per category with the comparison series
 * beside the primary one, three recessive grid lines, and a tooltip for the column under the
 * pointer or the keyboard focus. HTML rather than SVG, so the bars stay crisp at any width and
 * the labels never stretch; a visually hidden table carries every value.
 */
export const BarChart: React.FC<BarChartProps> = ({
  categories,
  ticks,
  series,
  notes,
  label,
  format,
  axisFormat,
  className,
}) => {
  const tooltipId = React.useId();
  const count = categories.length;
  /** Indices are held to the columns there are now: fewer categories move the tooltip and the
   *  slider to the nearest column left, and none leaves nothing to show. */
  const within = (index: number | null) =>
    index == null || count === 0 ? null : Math.min(count - 1, Math.max(0, index));
  const [picked, setActive] = React.useState<number | null>(null);
  const active = within(picked);
  /** The column the tooltip stays on while it fades out after the pointer leaves. */
  const lastRef = React.useRef<number | null>(null);
  if (active != null) {
    lastRef.current = active;
  }
  const shown = active ?? within(lastRef.current);
  const latest = Math.max(0, count - 1);
  /** The first appearance lands in place; only moves between columns glide. */
  const wasVisible = React.useRef(false);
  const gliding = active != null && wasVisible.current;
  React.useEffect(() => {
    wasVisible.current = active != null;
  }, [active]);
  const maximum = React.useMemo(
    () => niceMaximum(Math.max(0, ...series.flatMap((item) => item.values))),
    [series],
  );
  const steps = [maximum, maximum / 2, 0];
  /** Six labels at most, counted back from the last column that has one so it is always shown. */
  const every = Math.max(1, Math.ceil(count / 6));
  const dates = categories.map((category, index) => ticks?.[index] ?? category);
  const anchor = dates.reduce((last, date, index) => (date ? index : last), latest);
  /** The comparison sits first, so the series the chart is about reads last in each group. */
  const ordered = [
    ...series.filter((item) => item.tone === 'muted'),
    ...series.filter((item) => item.tone === 'primary'),
  ];

  const tagged = notes?.some((note) => note?.tag) ?? false;
  const plotRef = React.useRef<HTMLDivElement>(null);
  const [width, setWidth] = React.useState(0);
  React.useLayoutEffect(() => {
    const plot = plotRef.current;
    if (!tagged || !plot || !('ResizeObserver' in window)) {
      return;
    }
    const observer = new ResizeObserver(() => setWidth(plot.clientWidth));
    observer.observe(plot);
    return () => observer.disconnect();
  }, [tagged]);
  const tags = React.useMemo(
    () =>
      fittingTags(
        categories.map((_, index) => notes?.[index]?.tag ?? null),
        width / Math.max(1, categories.length),
      ),
    [categories, notes, width],
  );

  const valueText = (index: number) =>
    [
      categories[index],
      ...series.map((item) => `${item.label} ${format(item.values[index] ?? 0)}`),
      notes?.[index]?.label,
    ]
      .filter(Boolean)
      .join(', ');

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (count === 0) {
      return;
    }
    const last = count - 1;
    const back = Math.max(0, (active ?? last + 1) - 1);
    const forward = Math.min(last, (active ?? -1) + 1);
    /** Right to left, the columns run from the right, so the arrows follow what is seen. */
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
    const moves: Record<string, number> = {
      ArrowLeft: rtl ? forward : back,
      ArrowRight: rtl ? back : forward,
      /** Up and down step the way a slider's value does, whatever the reading direction. */
      ArrowUp: forward,
      ArrowDown: back,
      Home: 0,
      End: last,
    };
    if (event.key === 'Escape') {
      setActive(null);
      return;
    }
    if (event.key in moves) {
      event.preventDefault();
      setActive(moves[event.key]);
    }
  };

  return (
    <div className={cn('flex min-w-0 flex-col', className)}>
      <div
        className={cn(
          'grid min-h-0 flex-1 grid-cols-[auto_minmax(0,1fr)] grid-rows-[minmax(0,1fr)_auto] gap-x-3',
          tagged && 'mt-5',
        )}
      >
        <div
          aria-hidden="true"
          className="text-text-secondary flex min-w-9 flex-col justify-between text-end text-xs whitespace-nowrap tabular-nums"
        >
          {steps.map((step, index) => (
            <span
              key={step}
              className={cn(index === 0 && '-mt-2', index === steps.length - 1 && '-mb-2')}
            >
              {axisFormat(step)}
            </span>
          ))}
        </div>
        {/* A slider over the columns: arrows move between them and the value text reads the
          one in focus, which a static image could not offer a keyboard reader. */}
        <div
          ref={plotRef}
          role="slider"
          tabIndex={0}
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={latest}
          aria-valuenow={active ?? latest}
          aria-valuetext={count > 0 ? valueText(active ?? latest) : label}
          aria-describedby={active != null ? tooltipId : undefined}
          onKeyDown={onKeyDown}
          onFocus={() => setActive((value) => within(value) ?? latest)}
          onBlur={() => setActive(null)}
          onMouseLeave={() => setActive(null)}
          className="focus-visible:ring-text-primary relative min-w-0 rounded-sm outline-hidden focus-visible:ring-2 focus-visible:ring-offset-4"
        >
          <div aria-hidden="true" className="absolute inset-0 flex flex-col justify-between">
            {steps.map((step, index) => (
              <span
                key={step}
                className={cn(
                  'h-px w-full',
                  index === steps.length - 1 ? 'bg-border-medium' : 'bg-border-light',
                )}
              />
            ))}
          </div>
          <div className="absolute inset-0 flex items-end">
            {categories.map((category, index) => (
              <div
                key={`${index}:${category}`}
                aria-hidden="true"
                onMouseEnter={() => setActive(index)}
                className="relative flex h-full min-w-0 flex-1 items-end justify-center gap-px px-0.5 sm:px-1"
              >
                {notes?.[index]?.tag && (
                  <span className="border-border-heavy pointer-events-none absolute inset-y-0 start-1/2 border-s border-dashed">
                    {tags.has(index) && (
                      <span className="text-text-secondary absolute bottom-full mb-1 -translate-x-1/2 text-xs whitespace-nowrap rtl:translate-x-1/2">
                        {notes[index]?.tag}
                      </span>
                    )}
                  </span>
                )}
                {ordered.map((item) => {
                  const value = item.values[index] ?? 0;
                  return (
                    <div
                      key={item.id}
                      className={cn(
                        'w-full max-w-4 rounded-t-sm transition-opacity duration-150 motion-reduce:transition-none',
                        toneFill[item.tone],
                        active != null && active !== index && 'opacity-40',
                      )}
                      style={{
                        height: `${(value / maximum) * 100}%`,
                        minHeight: value > 0 ? 2 : 0,
                      }}
                    />
                  );
                })}
              </div>
            ))}
          </div>
          {shown != null && (
            /* The track spans the plot, so a percentage of its own width is a position on
              the plot; moving it is a transform the browser can retarget mid-flight. */
            <div
              aria-hidden="true"
              className={cn(
                /* Right to left the columns run from the right, so the track mirrors and the
                   tooltip flips back to read normally. */
                'pointer-events-none absolute inset-x-0 top-1 z-10 motion-reduce:transition-none rtl:-scale-x-100',
                gliding
                  ? 'transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]'
                  : 'transition-none',
              )}
              style={{
                transform: `translateX(${Math.min(85, Math.max(15, ((shown + 0.5) / count) * 100))}%)`,
              }}
            >
              <div
                id={active != null ? tooltipId : undefined}
                role={active != null ? 'tooltip' : undefined}
                className={cn(
                  'border-border-light bg-surface-primary text-text-primary absolute left-0 min-w-36 -translate-x-1/2 rounded-lg border px-3 py-2 text-xs shadow-lg transition-opacity duration-150 ease-out motion-reduce:transition-none rtl:-scale-x-100',
                  active != null ? 'opacity-100' : 'opacity-0',
                )}
              >
                <div className="text-text-secondary mb-1 whitespace-nowrap">
                  {categories[shown]}
                </div>
                {[...series].reverse().map((item) => (
                  <div key={item.id} className="flex items-center gap-2">
                    <span
                      aria-hidden="true"
                      className={cn('size-2 rounded-xs', toneFill[item.tone])}
                    />
                    <span className="text-text-secondary flex-1 whitespace-nowrap">
                      {item.label}
                    </span>
                    <strong className="font-semibold tabular-nums">
                      {format(item.values[shown] ?? 0)}
                    </strong>
                  </div>
                ))}
                {notes?.[shown] && (
                  <div className="text-text-secondary mt-1 w-0 min-w-full">
                    {notes[shown]?.label}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
        <div aria-hidden="true" className="text-text-secondary col-start-2 mt-2 flex text-xs">
          {categories.map((category, index) => (
            <span
              key={`${index}:${category}`}
              className="min-w-0 flex-1 text-center whitespace-nowrap"
            >
              {(anchor - index) % every === 0 ? dates[index] : ''}
            </span>
          ))}
        </div>
      </div>
      <table className="sr-only">
        <caption>{label}</caption>
        <thead>
          <tr>
            <th scope="col" />
            {series.map((item) => (
              <th key={item.id} scope="col">
                {item.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {categories.map((category, index) => (
            <tr key={`${index}:${category}`}>
              <th scope="row">{[category, notes?.[index]?.label].filter(Boolean).join(', ')}</th>
              {series.map((item) => (
                <td key={item.id}>{format(item.values[index] ?? 0)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

/** The key for a bar series, set beside a chart's title. */
export const BarLegend: React.FC<{ series: Pick<BarSeries, 'id' | 'label' | 'tone'>[] }> = ({
  series,
}) => (
  <ul className="flex items-center gap-3 text-xs">
    {series.map((item) => (
      <li key={item.id} className="text-text-secondary flex items-center gap-1.5">
        <span aria-hidden="true" className={cn('size-2 rounded-xs', toneFill[item.tone])} />
        {item.label}
      </li>
    ))}
  </ul>
);
