import type { TranslationKeys } from '~/hooks';
import { formatTimeAgo } from '~/utils';

export const EXPIRY_NEVER = 'never';
export const DEFAULT_EXPIRY = '30';

export const EXPIRY_OPTIONS: { value: string; labelKey: TranslationKeys }[] = [
  { value: '7', labelKey: 'com_ui_api_key_expire_7d' },
  { value: '30', labelKey: 'com_ui_api_key_expire_30d' },
  { value: '90', labelKey: 'com_ui_api_key_expire_90d' },
  { value: '365', labelKey: 'com_ui_api_key_expire_1y' },
  { value: EXPIRY_NEVER, labelKey: 'com_ui_api_key_expire_never' },
];

const MS_PER_DAY = 86400000;
const EXPIRING_THRESHOLD_DAYS = 14;
/** Relative time has one-minute resolution; timestamps farther in the future show their date. */
const SKEW_TOLERANCE_MS = 60_000;

function resolveLocale(locale?: string): string | undefined {
  if (!locale) {
    return undefined;
  }
  const tag = locale.replace(/_/g, '-');
  try {
    Intl.DateTimeFormat.supportedLocalesOf(tag);
    return tag;
  } catch {
    return undefined;
  }
}

export function parseValidDate(dateStr?: string | null): Date | null {
  if (!dateStr) {
    return null;
  }
  const date = new Date(dateStr);
  return Number.isFinite(date.getTime()) ? date : null;
}

function formatValidDate(date: Date, locale?: string): string {
  return new Intl.DateTimeFormat(resolveLocale(locale), {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(date);
}

export function computeExpiresAt(option: string): string | null {
  if (option === EXPIRY_NEVER) {
    return null;
  }
  const days = Number(option);
  if (!Number.isFinite(days) || days <= 0) {
    return null;
  }
  return new Date(Date.now() + days * MS_PER_DAY).toISOString();
}

export function formatDate(dateStr: string, locale?: string): string {
  const date = parseValidDate(dateStr);
  if (date == null) {
    return '';
  }
  return formatValidDate(date, locale);
}

export function formatRelativeTime(
  dateStr: string,
  locale?: string,
  now: Date = new Date(),
): string {
  const date = parseValidDate(dateStr);
  const nowMs = now.getTime();
  if (date == null || !Number.isFinite(nowMs)) {
    return '';
  }
  const safeLocale = resolveLocale(locale);
  const elapsed = nowMs - date.getTime();
  if (elapsed <= -SKEW_TOLERANCE_MS) {
    return formatValidDate(date, safeLocale);
  }
  return formatTimeAgo(date, nowMs, safeLocale);
}

export type ExpiryStatus = { state: 'expired' } | { state: 'expiring'; days: number } | null;

export function getExpiryStatus(expiresAt?: string, now: Date = new Date()): ExpiryStatus {
  const date = parseValidDate(expiresAt);
  const nowMs = now.getTime();
  if (date == null || !Number.isFinite(nowMs)) {
    return null;
  }
  const diffMs = date.getTime() - nowMs;
  if (diffMs <= 0) {
    return { state: 'expired' };
  }
  const days = Math.ceil(diffMs / MS_PER_DAY);
  if (days <= EXPIRING_THRESHOLD_DAYS) {
    return { state: 'expiring', days };
  }
  return null;
}
