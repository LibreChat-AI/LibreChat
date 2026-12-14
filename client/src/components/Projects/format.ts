import type { TChatProject, TConversation } from 'librechat-data-provider';
import { getResponseStatus } from '~/utils/errors';

export type ResolvedTimestamp = {
  raw: string;
  date: Date;
};

export type FormattedActivity = {
  raw: string;
  label: string;
};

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
 * Formats a project's most recent valid activity timestamp for card metadata.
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
  try {
    return {
      raw: resolved.raw,
      label: new Intl.DateTimeFormat(locale || undefined, options).format(resolved.date),
    };
  } catch {
    return {
      raw: resolved.raw,
      label: new Intl.DateTimeFormat(undefined, options).format(resolved.date),
    };
  }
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
