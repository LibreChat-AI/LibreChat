import * as React from 'react';
import { CalendarDays } from 'lucide-react';
import type { CalendarLabels, DateRange } from './Calendar';
import { Popover, PopoverContent, PopoverPortal, PopoverTrigger } from './Popover';
import { RangeCalendar } from './Calendar';
import { TooltipAnchor } from './Tooltip';
import { Button } from './Button';
import { cn } from '~/utils';

export interface DateRangePickerLabels extends CalendarLabels {
  /** Names the trigger for assistive technology, e.g. "Choose dates". */
  trigger: string;
  apply: string;
  cancel: string;
  /** Shown before a first day is picked, e.g. "Pick a start date". */
  pickStart: string;
  /** Shown while the second day is picked, e.g. "Pick an end date". */
  pickEnd: string;
}

export interface DateRangePickerProps {
  /** The applied range, or none while a preset elsewhere is in charge. */
  value?: DateRange;
  onApply: (range: DateRange) => void;
  locale: string;
  labels: DateRangePickerLabels;
  /** First selectable day, inclusive. */
  min?: Date;
  /** Last selectable day, inclusive; usually today. */
  max?: Date;
  maxDays?: number;
  /** Hides the range text on the trigger, leaving the icon, for a narrow toolbar. */
  iconOnly?: boolean;
  /** One month for a narrow column. */
  months?: 1 | 2;
  /** `default` makes the icon-only trigger a 40px touch target, beside a `lg` segmented control. */
  size?: 'sm' | 'default';
  align?: 'start' | 'center' | 'end';
  className?: string;
}

/**
 * A button that shows the applied range and opens a range calendar in a popover. Picks stay
 * pending until Apply, so a half-picked range never reaches the caller.
 */
export const DateRangePicker: React.FC<DateRangePickerProps> = ({
  value,
  onApply,
  locale,
  labels,
  min,
  max,
  maxDays,
  iconOnly = false,
  months = 2,
  size = 'sm',
  align = 'end',
  className,
}) => {
  const [open, setOpen] = React.useState(false);
  const iconSize = size === 'default' ? 'icon' : 'icon-button-sm';
  const [pending, setPending] = React.useState<{ start?: Date; end?: Date }>(value ?? {});
  const range = React.useMemo(
    () => new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', calendar: 'gregory' }),
    [locale],
  );
  const format = (start: Date, end: Date) =>
    (range as Intl.DateTimeFormat & { formatRange?: (a: Date, b: Date) => string }).formatRange?.(
      start,
      end,
    ) ?? `${range.format(start)} - ${range.format(end)}`;

  const onOpenChange = (next: boolean) => {
    if (next) {
      setPending(value ?? {});
    }
    setOpen(next);
  };

  /** Apply takes only a range the current limits still allow: bounds or a maximum length that
   *  change while the picker is open can rule out what was picked. */
  const applicable = (() => {
    const { start, end } = pending;
    if (!start || !end) {
      return false;
    }
    const day = (date: Date) =>
      new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    if ((min && day(start) < day(min)) || (max && day(end) > day(max))) {
      return false;
    }
    return maxDays == null || Math.round((day(end) - day(start)) / 86400000) + 1 <= maxDays;
  })();

  const summary = () => {
    if (pending.start && pending.end) {
      return format(pending.start, pending.end);
    }
    return pending.start ? labels.pickEnd : labels.pickStart;
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <TooltipAnchor
          description={labels.trigger}
          enabled={iconOnly}
          render={
            <Button
              type="button"
              variant="outline"
              size={iconOnly ? iconSize : size}
              aria-label={
                value && !iconOnly
                  ? `${labels.trigger}: ${format(value.start, value.end)}`
                  : labels.trigger
              }
              className={cn('gap-2', className)}
            >
              <CalendarDays className="size-4" aria-hidden="true" />
              {!iconOnly && value && (
                <span className="tabular-nums">{format(value.start, value.end)}</span>
              )}
            </Button>
          }
        />
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent align={align} sideOffset={8} className="w-auto p-3">
          <RangeCalendar
            value={pending}
            onChange={setPending}
            locale={locale}
            labels={labels}
            months={months}
            min={min}
            max={max}
            maxDays={maxDays}
          />
          <div className="border-border-light mt-3 flex items-center gap-2 border-t pt-3">
            <span
              className="text-text-secondary min-w-0 flex-1 truncate text-sm tabular-nums"
              aria-live="polite"
            >
              {summary()}
            </span>
            <Button type="button" variant="outline" size="sm" onClick={() => setOpen(false)}>
              {labels.cancel}
            </Button>
            <Button
              type="button"
              variant="submit"
              size="sm"
              disabled={!applicable}
              onClick={() => {
                if (applicable && pending.start && pending.end) {
                  const end = new Date(pending.end);
                  end.setHours(23, 59, 59, 999);
                  onApply({ start: pending.start, end });
                  setOpen(false);
                }
              }}
            >
              {labels.apply}
            </Button>
          </div>
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  );
};
