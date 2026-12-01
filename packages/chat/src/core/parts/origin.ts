import type { TMessage } from 'librechat-data-provider';

/** Where the first message of a turn an event subscription started came from. */
export type EventOrigin = {
  /** The event's type id, such as `github.pull_request_review.submitted`. */
  type: string;
  /**
   * What the event is about, as it is shown: a pull request's `owner/name#123`, or another
   * provider's item as that provider spells it, such as `ENG-123`.
   */
  item: string;
  /** True when the item is a pull request. */
  pull: boolean;
  /** The account that caused the event. */
  actor: string;
  /** A web address for the review, the comment or the pull request, when there is one. */
  url?: string;
  /** How many events the turn answers, when a window gathered more than this one. */
  count?: number;
};

/** Only a plain web address is linked: anything else is shown as text. */
function web(value?: string): string | undefined {
  if (value == null) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The origin a message shows, or null for any message an event subscription did not start.
 * The server writes the record on the turn's first message from the event it verified, so
 * a message someone sent, or one a schedule, an API key or a wake-up started, never has one.
 */
export function parseEventOrigin(
  message: Pick<TMessage, 'isCreatedByUser' | 'isUserSubmitted' | 'trigger'> | undefined,
): EventOrigin | null {
  if (message?.isCreatedByUser !== true || message.isUserSubmitted === true) return null;
  const trigger = message.trigger;
  const detail = trigger?.detail;
  if (detail == null || trigger?.subject?.kind !== 'subscription') return null;
  const pull = detail.repo != null && detail.number != null;
  const item = pull ? `${detail.repo}#${detail.number}` : detail.item;
  if (item == null) return null;
  const url = web(detail.url);
  const more = Array.isArray(detail.more) ? detail.more.length : 0;
  return {
    type: trigger.event.type,
    item,
    pull,
    actor: detail.actor,
    ...(url != null && { url }),
    ...(more > 0 && { count: more + 1 }),
  };
}

/** Where the first message of a turn an event about no item started came from. */
export type PostedOrigin = {
  /** The event's type id, such as `webhook.received`. */
  type: string;
  /** The sender's own name for the event, such as `invoice.paid`, when it gave one. */
  kind?: string;
};

/**
 * The origin a message shows for an event about no item, such as a delivery a webhook source
 * posted; null for any other message. Like `parseEventOrigin`, only a turn a subscription
 * started has one, and the server wrote it.
 */
export function parsePostedOrigin(
  message: Pick<TMessage, 'isCreatedByUser' | 'isUserSubmitted' | 'trigger'> | undefined,
): PostedOrigin | null {
  if (message?.isCreatedByUser !== true || message.isUserSubmitted === true) return null;
  const trigger = message.trigger;
  const notice = trigger?.notice;
  if (notice == null || trigger?.detail != null || trigger?.subject?.kind !== 'subscription') {
    return null;
  }
  const kind = typeof notice.kind === 'string' && notice.kind.length > 0 ? notice.kind : undefined;
  return { type: trigger.event.type, ...(kind != null && { kind }) };
}

/**
 * Whether a message carries a record of what an event subscription's turn came from, read off
 * the message alone so a row without one mounts nothing for it: an event about a pull request
 * (`detail`) or about no item (`notice`).
 */
export function hasEventOrigin(message: Pick<TMessage, 'trigger'>): boolean {
  return message.trigger?.detail != null || message.trigger?.notice != null;
}
