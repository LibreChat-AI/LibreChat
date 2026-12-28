const UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 24 * 60 * 60 * 1000],
  ['month', 30 * 24 * 60 * 60 * 1000],
  ['week', 7 * 24 * 60 * 60 * 1000],
  ['day', 24 * 60 * 60 * 1000],
  ['hour', 60 * 60 * 1000],
  ['minute', 60 * 1000],
];

/** "3 days ago" in the reader's language: the largest whole unit since `date`, or "now". */
export function formatTimeAgo(date: Date, now: number, locale?: string): string {
  return formatRelativeTime(date, now, new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }));
}

export function formatRelativeTime(
  date: Date,
  now: number,
  format: Intl.RelativeTimeFormat,
): string {
  const elapsed = now - date.getTime();
  for (const [unit, size] of UNITS) {
    if (Math.abs(elapsed) >= size) {
      return format.format(-Math.round(elapsed / size), unit);
    }
  }
  return format.format(0, 'second');
}
