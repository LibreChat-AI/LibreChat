const MINUTE_MS = 60_000;
const HOUR_MINUTES = 60;
const DAY_MINUTES = 24 * HOUR_MINUTES;
const WEEK_MINUTES = 7 * DAY_MINUTES;
const CALENDAR_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
/** An hourly timeline bucket, `2026-12-08T14`, read as that wall-clock hour in UTC. */
const HOUR_BUCKET_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})$/;

export const DATE_FALLBACK = '—';

export function parseValidDate(value: unknown): Date | null {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value : null;
  }
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    return null;
  }
  const hourly = HOUR_BUCKET_PATTERN.exec(trimmed);
  if (hourly) {
    const [year, month, day, hour] = hourly.slice(1).map(Number);
    const utc = new Date(Date.UTC(year, month - 1, day, hour));
    return utc.getUTCDate() === day && hour < 24 ? utc : null;
  }
  const dateOnly = CALENDAR_DATE_PATTERN.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const utc = new Date(Date.UTC(year, month - 1, day));
    if (
      utc.getUTCFullYear() !== year ||
      utc.getUTCMonth() !== month - 1 ||
      utc.getUTCDate() !== day
    ) {
      return null;
    }
    return utc;
  }
  const parsed = new Date(trimmed);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

export function formatDateWithFormatter(value: unknown, formatter: Intl.DateTimeFormat): string {
  const date = parseValidDate(value);
  if (!date) {
    return DATE_FALLBACK;
  }
  return formatter.format(date);
}

export function formatInsightDate(
  value: unknown,
  locale: string,
  options?: { timeZone?: string },
): string {
  const date = parseValidDate(value);
  if (!date) {
    return DATE_FALLBACK;
  }
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    ...(options?.timeZone ? { timeZone: options.timeZone } : {}),
  }).format(date);
}

export function formatRecentChatDate(
  value: unknown,
  locale: string,
  now: Date = new Date(),
): string {
  const date = parseValidDate(value);
  if (!date) {
    return DATE_FALLBACK;
  }
  const reference = parseValidDate(now) ?? new Date();
  const diffMs = reference.getTime() - date.getTime();
  const absMinutes = Math.floor(Math.abs(diffMs) / MINUTE_MS);

  if (absMinutes < WEEK_MINUTES) {
    const relativeTime = new Intl.RelativeTimeFormat(locale, {
      numeric: 'auto',
      style: 'narrow',
    });
    if (absMinutes < 1) {
      return relativeTime.format(0, 'minute');
    }
    const sign = diffMs >= 0 ? -1 : 1;
    if (absMinutes < HOUR_MINUTES) {
      return relativeTime.format(sign * absMinutes, 'minute');
    }
    if (absMinutes < DAY_MINUTES) {
      return relativeTime.format(sign * Math.floor(absMinutes / HOUR_MINUTES), 'hour');
    }
    return relativeTime.format(sign * Math.floor(absMinutes / DAY_MINUTES), 'day');
  }

  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() === reference.getFullYear() ? {} : { year: 'numeric' }),
  }).format(date);
}
