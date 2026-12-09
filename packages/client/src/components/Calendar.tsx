import * as React from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { cn, disabledInkClasses } from '~/utils';
import { focusOutlineRole } from './Focus';
import { Button } from './Button';

export type DateRange = { start: Date; end: Date };

export interface CalendarLabels {
  previous: string;
  next: string;
}

export interface RangeCalendarProps {
  /** The committed or pending range; `end` may be missing while the second day is chosen. */
  value: { start?: Date; end?: Date };
  /** Receives an empty range when new bounds rule out a start still waiting for its end. */
  onChange: (value: { start?: Date; end?: Date }) => void;
  locale: string;
  labels: CalendarLabels;
  /** Months side by side; the second follows the first. */
  months?: 1 | 2;
  /** First selectable day, inclusive. */
  min?: Date;
  /** Last selectable day, inclusive. */
  max?: Date;
  /** Longest range in days, counting both ends. */
  maxDays?: number;
  className?: string;
}

const dayMs = 24 * 60 * 60 * 1000;

const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());
/** The same day a number of months away, held to that month's last day: January 31 goes to the
 *  end of February, not into March. */
const inMonth = (date: Date, months: number) => {
  const last = new Date(date.getFullYear(), date.getMonth() + months + 1, 0).getDate();
  return new Date(date.getFullYear(), date.getMonth() + months, Math.min(date.getDate(), last));
};
/** A day held inside optional bounds. */
const clampDay = (day: Date, min?: Date, max?: Date) => {
  if (max && day > max) {
    return startOfDay(max);
  }
  if (min && day < min) {
    return startOfDay(min);
  }
  return day;
};
const addDays = (date: Date, days: number) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
const addMonths = (date: Date, months: number) =>
  new Date(date.getFullYear(), date.getMonth() + months, 1);
const sameDay = (a?: Date, b?: Date) =>
  a != null && b != null && startOfDay(a).getTime() === startOfDay(b).getTime();
const dayKey = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
const parseDayKey = (key: string) => {
  const [year, month, day] = key.split('-').map(Number);
  return new Date(year, month, day);
};
const daysBetween = (a: Date, b: Date) =>
  Math.round((startOfDay(b).getTime() - startOfDay(a).getTime()) / dayMs);

/** Monday or Sunday, from the locale's week data where the runtime has it. */
function firstWeekday(locale: string): number {
  try {
    /** Newer engines expose `getWeekInfo()`; older ones the `weekInfo` getter. */
    const resolved = new Intl.Locale(locale) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number };
      weekInfo?: { firstDay: number };
    };
    const info = resolved.getWeekInfo?.() ?? resolved.weekInfo;
    if (info?.firstDay != null) {
      return info.firstDay % 7;
    }
  } catch {
    /* an unknown locale falls through to Monday */
  }
  return /^en-US|^en$/.test(locale) ? 0 : 1;
}

function monthDays(month: Date, weekStart: number): Array<Date | null> {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const lead = (first.getDay() - weekStart + 7) % 7;
  const count = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cells: Array<Date | null> = Array.from({ length: lead }, () => null);
  for (let day = 1; day <= count; day += 1) {
    cells.push(new Date(month.getFullYear(), month.getMonth(), day));
  }
  while (cells.length % 7 !== 0) {
    cells.push(null);
  }
  return cells;
}

/**
 * A range calendar: one or two months, keyboard driven (arrows, Home/End, Page Up/Down), the
 * first pick starting a range and the second ending it. Days past `max` or beyond `maxDays`
 * from the start are disabled rather than hidden, so the month keeps its shape.
 */
export const RangeCalendar: React.FC<RangeCalendarProps> = ({
  value,
  onChange,
  locale,
  labels,
  months = 2,
  min,
  max,
  maxDays,
  className,
}) => {
  const today = startOfDay(new Date());
  /** Opens on the picked range, or today, held inside the days that can be picked. */
  const anchor = clampDay(value.end ?? value.start ?? today, min, max);
  const [visible, setVisible] = React.useState(() =>
    addMonths(anchor, months === 2 && inLastMonth(anchor, max) ? -1 : 0),
  );
  const [focused, setFocused] = React.useState<Date>(startOfDay(anchor));
  const [hovered, setHovered] = React.useState<Date | null>(null);
  const gridRef = React.useRef<HTMLDivElement>(null);
  const weekStart = firstWeekday(locale);
  const monthName = React.useMemo(
    () => new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', calendar: 'gregory' }),
    [locale],
  );
  const weekdayName = React.useMemo(
    () => new Intl.DateTimeFormat(locale, { weekday: 'narrow', calendar: 'gregory' }),
    [locale],
  );
  const fullDate = React.useMemo(
    () => new Intl.DateTimeFormat(locale, { dateStyle: 'full', calendar: 'gregory' }),
    [locale],
  );
  const weekdays = Array.from({ length: 7 }, (_, index) =>
    /** 2023-01-01 was a Sunday, so day n of that week is weekday n. */
    weekdayName.format(new Date(2023, 0, 1 + ((weekStart + index) % 7))),
  );

  const choosingEnd = value.start != null && value.end == null;
  /** Bounds that move past a start still waiting for its end would leave nothing to pick, so
   *  the unfinished range clears and a new start can be chosen. */
  const strandedStart =
    choosingEnd &&
    value.start != null &&
    ((min != null && startOfDay(value.start) < startOfDay(min)) ||
      (max != null && startOfDay(value.start) > startOfDay(max)));
  React.useEffect(() => {
    if (strandedStart) {
      onChange({});
    }
  }, [strandedStart, onChange]);
  /** The furthest an end may sit from the start, in days, counting the start itself. */
  const reach = maxDays != null ? maxDays - 1 : null;
  const disabled = (day: Date) => {
    const at = startOfDay(day);
    if ((max && at > startOfDay(max)) || (min && at < startOfDay(min))) {
      return true;
    }
    return choosingEnd && reach != null && value.start != null
      ? Math.abs(daysBetween(value.start, day)) > reach
      : false;
  };
  /** The nearest day the pointer could pick, so a preview over unavailable days stops at the
   *  last one it may reach instead of painting past it. */
  const nearest = (day: Date): Date => {
    let at = startOfDay(day);
    if (max && at > startOfDay(max)) {
      at = startOfDay(max);
    }
    if (min && at < startOfDay(min)) {
      at = startOfDay(min);
    }
    if (value.start && reach != null) {
      const offset = daysBetween(value.start, at);
      if (Math.abs(offset) > reach) {
        at = addDays(value.start, Math.sign(offset) * reach);
      }
    }
    return at;
  };

  const pick = (day: Date) => {
    if (disabled(day)) {
      return;
    }
    if (!choosingEnd || !value.start) {
      onChange({ start: day });
      return;
    }
    const [start, end] = day < value.start ? [day, value.start] : [value.start, day];
    onChange({ start, end });
  };

  const rangeEnd = value.end ?? (choosingEnd && hovered ? nearest(hovered) : undefined);
  const inRange = (day: Date) => {
    if (!value.start || !rangeEnd) {
      return false;
    }
    const [low, high] = value.start <= rangeEnd ? [value.start, rangeEnd] : [rangeEnd, value.start];
    return startOfDay(day) >= startOfDay(low) && startOfDay(day) <= startOfDay(high);
  };

  /** The gaps between rows name no day, so crossing one keeps the last day instead of
   *  dropping the preview for a frame; leaving the calendar clears it. */
  const previewAt = (event: React.SyntheticEvent) => {
    const key = (event.target as HTMLElement).closest<HTMLElement>('[data-cell]')?.dataset.cell;
    if (key) {
      setHovered(parseDayKey(key));
    }
  };

  /** The one day Tab lands on: the focused day while it is shown and can be picked, otherwise
   *  the first day in view that can. Derived on every render, so month steps, new bounds and a
   *  start that puts days out of reach never leave the grid without a way in. */
  const viewEnd = addMonths(visible, months);
  const shown = (day: Date) => day >= visible && day < viewEnd;
  let tabStop: Date | null = shown(focused) && !disabled(focused) ? focused : null;
  for (let day = visible; tabStop == null && day < viewEnd; day = addDays(day, 1)) {
    if (!disabled(day)) {
      tabStop = day;
    }
  }

  /** Bounds that move while the calendar is open can leave nothing in view to pick; the view
   *  then returns to the focused day held inside the new bounds. */
  React.useEffect(() => {
    if (tabStop != null) {
      return;
    }
    const target = clampDay(focused, min, max);
    const month = addMonths(
      new Date(target.getFullYear(), target.getMonth(), 1),
      months === 2 && inLastMonth(target, max) ? -1 : 0,
    );
    if (month.getTime() !== visible.getTime()) {
      setVisible(month);
    }
    if (!sameDay(target, focused)) {
      setFocused(target);
    }
  }, [tabStop, focused, min, max, months, visible]);

  const moveFocus = (next: Date) => {
    /** Keyboard focus stays on a day that can be picked. */
    if (disabled(next)) {
      return;
    }
    setFocused(next);
    const last = addMonths(visible, months);
    if (next < visible || next >= last) {
      setVisible(new Date(next.getFullYear(), next.getMonth(), 1));
    }
    requestAnimationFrame(() => {
      gridRef.current?.querySelector<HTMLButtonElement>(`[data-day="${dayKey(next)}"]`)?.focus();
    });
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    /** Right to left, a week runs from the right, so the arrows follow what is seen. */
    const sideways = getComputedStyle(event.currentTarget).direction === 'rtl' ? -1 : 1;
    const steps: Record<string, () => Date> = {
      ArrowLeft: () => addDays(focused, -sideways),
      ArrowRight: () => addDays(focused, sideways),
      ArrowUp: () => addDays(focused, -7),
      ArrowDown: () => addDays(focused, 7),
      Home: () => addDays(focused, -((focused.getDay() - weekStart + 7) % 7)),
      End: () => addDays(focused, 6 - ((focused.getDay() - weekStart + 7) % 7)),
      PageUp: () => inMonth(focused, -1),
      PageDown: () => inMonth(focused, 1),
    };
    const step = steps[event.key];
    if (!step) {
      return;
    }
    event.preventDefault();
    moveFocus(step());
  };

  /** The month buttons only bring in a month that holds a day that can be picked, so the grid
   *  always keeps a day to Tab to: past `min` or `max`, or beyond the reach of a range being
   *  chosen, the button stops. */
  const pickable = (month: Date) => {
    const end = addMonths(month, 1);
    for (let day = month; day < end; day = addDays(day, 1)) {
      if (!disabled(day)) {
        return true;
      }
    }
    return false;
  };
  const previousDisabled = !pickable(addMonths(visible, -1));
  const nextDisabled = !pickable(addMonths(visible, months));

  return (
    <div className={cn('relative select-none', className)}>
      <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between">
        <Button
          className="pointer-events-auto"
          type="button"
          variant="ghost"
          size="icon-button-sm"
          aria-label={labels.previous}
          disabled={previousDisabled}
          onClick={() => setVisible(addMonths(visible, -1))}
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-button-sm"
          className="pointer-events-auto"
          aria-label={labels.next}
          disabled={nextDisabled}
          onClick={() => setVisible(addMonths(visible, 1))}
        >
          <ChevronRight className="size-4" aria-hidden="true" />
        </Button>
      </div>
      {/* One listener for pointer and keyboard: a disabled day's button takes no pointer
        events, so the cell under it names the day and the preview stops at the nearest one it
        may reach; a focused day previews the same way. */}
      <div
        ref={gridRef}
        className="flex flex-col gap-6 sm:flex-row"
        onKeyDown={onKeyDown}
        onMouseOver={previewAt}
        onFocus={previewAt}
        onMouseLeave={() => setHovered(null)}
      >
        {Array.from({ length: months }, (_, offset) => {
          const month = addMonths(visible, offset);
          const title = monthName.format(month);
          return (
            <div key={title} className="min-w-0">
              <div className="text-text-primary mb-2 flex h-9 items-center justify-center text-sm font-medium">
                {title}
              </div>
              <div role="grid" aria-label={title} className="grid grid-cols-7 gap-y-1">
                <div role="row" className="contents">
                  {weekdays.map((weekday, index) => (
                    <span
                      key={index}
                      role="columnheader"
                      className="text-text-secondary flex h-8 w-9 items-center justify-center text-xs"
                    >
                      {weekday}
                    </span>
                  ))}
                </div>
                {chunk(monthDays(month, weekStart), 7).map((week, row) => (
                  <div key={row} role="row" className="contents">
                    {week.map((day, column) => {
                      if (!day) {
                        return <span key={column} role="gridcell" className="h-9 w-9" />;
                      }
                      const isStart = sameDay(day, value.start);
                      const isEnd = sameDay(day, rangeEnd);
                      const off = disabled(day);
                      /** A range of more than one day draws a band under its cells: square
                       *  through the middle, rounded where it starts, ends, or breaks at the
                       *  edge of a week row or a month, with the end days as tiles on top. */
                      const banded = inRange(day) && !off && !sameDay(value.start, rangeEnd);
                      const opens =
                        isStart ||
                        (rangeEnd != null && sameDay(day, minDay(value.start, rangeEnd))) ||
                        column === 0 ||
                        day.getDate() === 1;
                      const closes =
                        isEnd ||
                        (rangeEnd != null && sameDay(day, maxDay(value.start, rangeEnd))) ||
                        column === 6 ||
                        addDays(day, 1).getDate() === 1;
                      return (
                        <span
                          key={column}
                          role="gridcell"
                          aria-selected={inRange(day) || isStart}
                          data-cell={dayKey(day)}
                          className={cn(
                            'flex h-9 w-9 items-center justify-center',
                            banded && 'bg-surface-active',
                            banded && opens && 'rounded-s-lg',
                            banded && closes && 'rounded-e-lg',
                          )}
                        >
                          <button
                            type="button"
                            data-day={dayKey(day)}
                            tabIndex={tabStop != null && sameDay(day, tabStop) ? 0 : -1}
                            disabled={off}
                            aria-label={fullDate.format(day)}
                            aria-current={sameDay(day, today) ? 'date' : undefined}
                            onClick={() => pick(day)}
                            onFocus={() => setFocused(day)}
                            className={cn(
                              'text-text-primary relative flex h-9 w-9 items-center justify-center rounded-lg text-sm tabular-nums',
                              'disabled:pointer-events-none disabled:opacity-35',
                              !banded && 'hover:bg-surface-hover',
                              disabledInkClasses,
                              focusOutlineRole,
                              (isStart || isEnd) &&
                                'bg-surface-inverted text-text-inverted hover:bg-surface-inverted',
                              /** An end tile meets the band flush on its inner side. */
                              banded && !opens && 'rounded-s-none',
                              banded && !closes && 'rounded-e-none',
                              sameDay(day, today) &&
                                !isStart &&
                                !isEnd &&
                                'after:bg-text-secondary after:absolute after:bottom-1.5 after:size-1 after:rounded-full',
                            )}
                          >
                            {day.getDate()}
                          </button>
                        </span>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

function minDay(a: Date | undefined, b: Date): Date {
  return a != null && a < b ? a : b;
}

function maxDay(a: Date | undefined, b: Date): Date {
  return a != null && a > b ? a : b;
}

function inLastMonth(date: Date, max?: Date): boolean {
  if (!max) {
    return true;
  }
  return date.getFullYear() === max.getFullYear() && date.getMonth() === max.getMonth();
}

function chunk<T>(items: T[], size: number): T[][] {
  const rows: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    rows.push(items.slice(index, index + size));
  }
  return rows;
}
