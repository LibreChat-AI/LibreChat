import { isSameDay, startOfDay, subDays } from 'date-fns';
import type { TChatProject, TConversation } from 'librechat-data-provider';
import type { LocalizeFunction } from '~/common';
import { getResponseStatus } from '~/utils/errors';

/** Who shares a project with the person, or only that it is shared while the name is not known. */
export const formatSharedBy = (localize: LocalizeFunction, owner?: string): string =>
  owner
    ? localize('com_ui_project_shared_by', { name: owner })
    : localize('com_ui_project_shared_with_you');

export type ResolvedTimestamp = {
  raw: string;
  date: Date;
};

export type FormattedActivity = {
  raw: string;
  label: string;
};

export type ProjectDateGroupKey =
  | 'com_ui_date_today'
  | 'com_ui_date_previous_7_days'
  | 'com_ui_date_older';

export type ProjectDateGroup = {
  key: ProjectDateGroupKey;
  projects: TChatProject[];
};

export type RelativeDateOptions = {
  locale?: string;
  now?: Date;
  justNowLabel: string;
  yesterdayLabel: string;
};

const GROUP_ORDER: ProjectDateGroupKey[] = [
  'com_ui_date_today',
  'com_ui_date_previous_7_days',
  'com_ui_date_older',
];

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/**
 * Formats a numeric counter using the active locale, guarding non-finite inputs.
 */
export function formatProjectCount(value: number | undefined, locale?: string): string {
  const safe = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  try {
    return new Intl.NumberFormat(locale || undefined).format(safe);
  } catch {
    return new Intl.NumberFormat(undefined).format(safe);
  }
}

/**
 * Returns the first valid, positive (post-epoch) timestamp among candidates so
 * absent, malformed, or epoch sentinel (`1970-01-01T00:00:00.000Z`) values fall
 * through instead of rendering literal epoch or invalid date strings.
 */
export function resolveProjectTimestamp(
  ...candidates: Array<string | undefined | null>
): ResolvedTimestamp | null {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') {
      continue;
    }
    const raw = candidate.trim();
    if (!raw) {
      continue;
    }
    const date = new Date(raw);
    const time = date.getTime();
    if (Number.isFinite(time) && time > 0) {
      return { raw, date };
    }
  }
  return null;
}

/**
 * Resolves the timestamp that orders a project under the active sort.
 */
export function resolveProjectSortTimestamp(
  project: Pick<TChatProject, 'lastConversationAt' | 'updatedAt' | 'createdAt'>,
  sortBy: 'lastConversationAt' | 'createdAt' | 'name' = 'lastConversationAt',
): ResolvedTimestamp | null {
  if (sortBy === 'createdAt') {
    return resolveProjectTimestamp(
      project.createdAt,
      project.updatedAt,
      project.lastConversationAt,
    );
  }
  return resolveProjectTimestamp(project.lastConversationAt, project.updatedAt, project.createdAt);
}

/**
 * Groups projects into Today, Previous 7 days, and Older buckets while preserving
 * each bucket's incoming order. Undated or sentinel items stay visible under Older.
 */
export function groupProjectsByDate(
  projects: TChatProject[],
  sortBy: 'lastConversationAt' | 'createdAt' = 'lastConversationAt',
  now = new Date(),
): ProjectDateGroup[] {
  const buckets = new Map<ProjectDateGroupKey, TChatProject[]>(GROUP_ORDER.map((key) => [key, []]));
  const cutoff = startOfDay(subDays(now, 7)).getTime();
  const nowTime = now.getTime();

  for (const project of projects) {
    const resolved = resolveProjectSortTimestamp(project, sortBy);
    let key: ProjectDateGroupKey = 'com_ui_date_older';
    if (resolved != null) {
      const time = resolved.date.getTime();
      if (isSameDay(resolved.date, now)) {
        key = 'com_ui_date_today';
      } else if (time >= cutoff && time <= nowTime) {
        key = 'com_ui_date_previous_7_days';
      }
    }
    buckets.get(key)?.push(project);
  }

  return GROUP_ORDER.flatMap((key) => {
    const items = buckets.get(key);
    return items && items.length > 0 ? [{ key, projects: items }] : [];
  });
}

function formatDateWithFallback(
  date: Date,
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
): string {
  try {
    return new Intl.DateTimeFormat(locale || undefined, options).format(date);
  } catch {
    return new Intl.DateTimeFormat(undefined, options).format(date);
  }
}

/** Keep only the last locale for each fixed style, including fallback formatters. */
function byLocale<T>(create: (locale?: string) => T) {
  let previous: string | undefined;
  let formatter: T | undefined;
  return (locale?: string): T => {
    if (formatter === undefined || previous !== locale) {
      try {
        formatter = create(locale || undefined);
      } catch {
        formatter = create(undefined);
      }
      previous = locale;
    }
    return formatter;
  };
}

const relative = byLocale((locale) => new Intl.RelativeTimeFormat(locale, { style: 'narrow' }));

function calendarLabel(options: Intl.DateTimeFormatOptions) {
  const formatter = byLocale(
    (locale) => new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' }),
  );
  return (date: Date, locale?: string): string => {
    // Read the local calendar day on every call so a cached formatter never pins the device zone.
    const day = new Date(0);
    day.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate());
    return formatter(locale).format(day);
  };
}

const weekday = calendarLabel({ weekday: 'short' });
const monthDay = calendarLabel({ month: 'short', day: 'numeric' });
const fullDate = calendarLabel({ month: 'short', day: 'numeric', year: 'numeric' });

/**
 * Formats a resolved timestamp as a compact, locale-aware label for list rows:
 * "just now" / "5m ago" / "2h ago" today, "Yesterday", short weekday within the
 * previous 7 days, "Nov 12" in the same year, and "Nov 12, 2025" in earlier years.
 */
export function formatProjectRelativeDate(
  resolved: ResolvedTimestamp | null,
  { locale, now = new Date(), justNowLabel, yesterdayLabel }: RelativeDateOptions,
): FormattedActivity | null {
  if (!resolved) {
    return null;
  }

  const { raw, date } = resolved;
  const diffMs = now.getTime() - date.getTime();

  if (isSameDay(date, now) && diffMs >= -MINUTE_MS) {
    if (diffMs < MINUTE_MS) {
      return { raw, label: justNowLabel };
    }
    if (diffMs < HOUR_MS) {
      return {
        raw,
        label: relative(locale).format(-Math.floor(diffMs / MINUTE_MS), 'minute'),
      };
    }
    return { raw, label: relative(locale).format(-Math.floor(diffMs / HOUR_MS), 'hour') };
  }

  const yesterday = subDays(now, 1);
  if (isSameDay(date, yesterday)) {
    return { raw, label: yesterdayLabel };
  }

  const cutoff = startOfDay(subDays(now, 7)).getTime();
  if (date.getTime() >= cutoff && date.getTime() <= now.getTime()) {
    return { raw, label: weekday(date, locale) };
  }

  const format = date.getFullYear() === now.getFullYear() ? monthDay : fullDate;
  return { raw, label: format(date, locale) };
}

/**
 * Returns milliseconds until the earliest same-day relative label changes
 * ("just now" -> "1m ago", minute ticks, or hour ticks), or null when no
 * timestamp falls on the current local day. Midnight transitions are driven
 * separately by `useFreshLocalDay`.
 */
export function getNextRelativeDateDelayMs(
  timestamps: ReadonlyArray<ResolvedTimestamp | null>,
  now: Date,
): number | null {
  const nowMs = now.getTime();
  let shortest: number | null = null;

  for (const resolved of timestamps) {
    if (!resolved || !isSameDay(resolved.date, now)) {
      continue;
    }
    const diffMs = nowMs - resolved.date.getTime();
    let delay: number;
    if (diffMs < -MINUTE_MS) {
      delay = -diffMs - MINUTE_MS;
    } else if (diffMs < MINUTE_MS) {
      delay = MINUTE_MS - diffMs;
    } else if (diffMs < HOUR_MS) {
      delay = MINUTE_MS - (diffMs % MINUTE_MS);
    } else {
      delay = HOUR_MS - (diffMs % HOUR_MS);
    }
    if (shortest == null || delay < shortest) {
      shortest = delay;
    }
  }

  return shortest;
}

/**
 * Formats a project's most recent valid activity timestamp for metadata display.
 */
export function formatProjectActivity(
  project: Pick<TChatProject, 'lastConversationAt' | 'updatedAt' | 'createdAt'>,
  locale?: string,
): FormattedActivity | null {
  const resolved = resolveProjectTimestamp(
    project.lastConversationAt,
    project.updatedAt,
    project.createdAt,
  );
  if (!resolved) {
    return null;
  }
  const options: Intl.DateTimeFormatOptions = {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  };
  return {
    raw: resolved.raw,
    label: formatDateWithFallback(resolved.date, locale, options),
  };
}

/**
 * Formats a file's added date ("Dec 2" in the current year, "Sep 4, 2025" in earlier years).
 */
export function formatProjectAddedDate(
  value: string | undefined,
  locale?: string,
  now: Date = new Date(),
): FormattedActivity | null {
  const resolved = resolveProjectTimestamp(value);
  if (!resolved) {
    return null;
  }
  const options: Intl.DateTimeFormatOptions =
    resolved.date.getFullYear() === now.getFullYear()
      ? { month: 'short', day: 'numeric' }
      : { month: 'short', day: 'numeric', year: 'numeric' };
  return {
    raw: resolved.raw,
    label: formatDateWithFallback(resolved.date, locale, options),
  };
}

/**
 * Formats a project conversation's timestamp, returning an empty string when
 * only absent, malformed, or epoch sentinel values are present.
 */
export function formatProjectChatDate(
  conversation: Pick<TConversation, 'updatedAt' | 'createdAt'>,
  locale: string | undefined,
  hour12: boolean | undefined,
): string {
  const resolved = resolveProjectTimestamp(conversation.updatedAt, conversation.createdAt);
  if (!resolved) {
    return '';
  }
  try {
    return resolved.date.toLocaleString(locale || undefined, { hour12 });
  } catch {
    return resolved.date.toLocaleString(undefined, { hour12 });
  }
}

/**
 * Extracts an HTTP status code from Axios errors and plain response-shaped objects.
 */
export function getProjectErrorStatus(error: unknown): number | undefined {
  const status = getResponseStatus(error);
  if (status !== undefined) {
    return status;
  }
  if (error != null && typeof error === 'object' && 'response' in error) {
    const response = (error as { response?: unknown }).response;
    if (response != null && typeof response === 'object' && 'status' in response) {
      const responseStatus = (response as { status?: unknown }).status;
      if (typeof responseStatus === 'number') {
        return responseStatus;
      }
    }
  }
  return undefined;
}
