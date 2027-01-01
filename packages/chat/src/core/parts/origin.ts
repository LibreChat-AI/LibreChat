import type { TMessage } from 'librechat-data-provider';

/** Where the first message of a turn an event subscription started came from. */
export type EventOrigin = {
  /** The event's type id, such as `github.pull_request_review.submitted`. */
  type: string;
  /**
   * What the event is about, as it is shown: a pull request's or GitHub issue's `owner/name#123`,
   * or another provider's item as that provider spells it, such as `ENG-123`.
   */
  item: string;
  /** The item's own key. Turns from before it was stored have none. */
  key?: string;
  /** True when the item is a pull request. */
  pull: boolean;
  /** The account that caused the event. */
  actor: string;
  /** A web address for the review, the comment or the pull request, when there is one. */
  url?: string;
  /** How many events the turn answers, when a window gathered more than this one. */
  count?: number;
  /** True when the turn covers more than the root event's item. */
  mixed?: boolean;
  /** When the event happened, as the provider dated it (ISO 8601). */
  at: string;
  /** The subscription the turn ran under. */
  subscription: string;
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
  const numbered = detail.repo != null && detail.number != null;
  const pull = numbered && detail.kind !== 'issue';
  const item = numbered ? `${detail.repo}#${detail.number}` : detail.item;
  if (item == null) return null;
  const url = web(detail.url);
  const more = Array.isArray(detail.more) ? detail.more : [];
  return {
    type: trigger.event.type,
    item,
    pull,
    actor: detail.actor,
    at: trigger.event.occurredAt,
    subscription: trigger.subject.id,
    ...(detail.key != null && { key: detail.key }),
    ...(url != null && { url }),
    ...(more.length > 0 && { count: more.length + 1 }),
    ...(more.some((event) => event?.number != null || event?.item != null) && { mixed: true }),
  };
}

/** Where the first message of a turn an event about no item started came from. */
export type PostedOrigin = {
  /** The event's type id, such as `webhook.received`. */
  type: string;
  /** The sender's own name for the event, such as `invoice.paid`, when it gave one. */
  kind?: string;
  /** When the event arrived (ISO 8601). */
  at: string;
  /** The subscription the turn ran under. */
  subscription: string;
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
  return {
    type: trigger.event.type,
    at: trigger.event.occurredAt,
    subscription: trigger.subject.id,
    ...(kind != null && { kind }),
  };
}

/**
 * Whether a message is the turn an event subscription started, with a record the card can
 * draw: an event about an item (`detail`) or about none (`notice`). Read off the message alone,
 * and at once false for a message with no trigger, so an ordinary row pays for nothing. It
 * agrees with the parsers, so a row that hides its body for the card always has one to draw.
 */
export function hasEventOrigin(
  message: Pick<TMessage, 'isCreatedByUser' | 'isUserSubmitted' | 'trigger'>,
): boolean {
  if (message.trigger == null) return false;
  return parseEventOrigin(message) != null || parsePostedOrigin(message) != null;
}
