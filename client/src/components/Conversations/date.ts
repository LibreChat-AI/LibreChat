import { isSameDay, startOfDay, subDays, subMonths } from 'date-fns';
import type {
  FormattedActivity,
  RelativeDateOptions,
  ResolvedTimestamp,
} from '~/components/Projects/format';
import { formatProjectRelativeDate } from '~/components/Projects/format';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/** Until then a date needs no year: "Dec 8" read in January can only be the last one. */
const MONTHS_WITHOUT_YEAR = 6;

type Formats = { relative: Intl.RelativeTimeFormat; monthDay: Intl.DateTimeFormat };

/** The last locale's formatters, since a list formats every row in the same one. */
let last: { locale?: string; formats: Formats } | undefined;

function create(locale?: string): Formats {
  return {
    relative: new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }),
    monthDay: new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }),
  };
}

function formatsFor(locale?: string): Formats {
  if (last == null || last.locale !== locale) {
    let formats: Formats;
    try {
      formats = create(locale);
    } catch {
      formats = create();
    }
    last = { locale, formats };
  }
  return last.formats;
}

/** Calendar days between two instants, whatever the clock did in between. */
function daysBetween(date: Date, now: Date): number {
  for (let days = 1; days <= 7; days++) {
    if (isSameDay(date, subDays(now, days))) {
      return days;
    }
  }
  return 0;
}

/**
 * When a chat was last active, written out as the Chats page has room for it: "5 minutes ago"
 * and "2 hours ago" today, "Yesterday", "3 days ago" within the last seven, and the date
 * before that, with its year once that could be unclear. Days are calendar days, so a chat from
 * late last night reads "Yesterday".
 */
export function formatChatDate(
  resolved: ResolvedTimestamp | null,
  options: RelativeDateOptions & { now: Date },
): FormattedActivity | null {
  const compact = formatProjectRelativeDate(resolved, options);
  if (resolved == null || compact == null) {
    return compact;
  }
  const { raw, date } = resolved;
  const { now, locale } = options;
  const { relative, monthDay } = formatsFor(locale);
  const elapsed = now.getTime() - date.getTime();
  if (elapsed < MINUTE_MS) {
    return compact;
  }
  if (date.getTime() >= startOfDay(now).getTime()) {
    const label =
      elapsed < HOUR_MS
        ? relative.format(-Math.floor(elapsed / MINUTE_MS), 'minute')
        : relative.format(-Math.floor(elapsed / HOUR_MS), 'hour');
    return { raw, label };
  }
  const days = daysBetween(date, now);
  if (days === 1) {
    return compact;
  }
  if (days > 1) {
    return { raw, label: relative.format(-days, 'day') };
  }
  if (date < now && date > subMonths(now, MONTHS_WITHOUT_YEAR)) {
    return { raw, label: monthDay.format(date) };
  }
  return compact;
}
