import { createHash } from 'node:crypto';
import type { EventLogs, EventLogDraft } from '@librechat/data-schemas';
import type { Subscription } from 'librechat-data-provider';
import type { Occurrence } from './occurrence';
import { itemKey } from './item';

/** What the router writes the log through: its decisions, then how each claimed event ended. */
export type EventLog = Pick<EventLogs, 'decide' | 'settle'>;

/** How long an entry is kept when the deployment sets nothing: 30 days. */
export const LOG_RETENTION_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The days `endpoints.agents.events.log.retentionDays` keeps entries for, or the default. */
export function retentionMs(days: number | undefined): number {
  return (days ?? LOG_RETENTION_DAYS) * DAY_MS;
}

/**
 * One event for one subscription, keyed as the log keys it. Without `watch` it is the pair the
 * event and subscription make however the event is routed, which is also the key of the
 * subscription's own start; with it, the entry of the event continuing that watch's chat. A
 * chat's key never depends on which other chats follow the item, so a retry finds its own.
 */
export function logKey(
  identity: string,
  occurrence: Occurrence,
  subscription: string,
  watch?: string,
): string {
  const parts = [identity, occurrence.type, itemKey(occurrence.item), subscription];
  if (watch != null) parts.push(watch);
  return `evl_${createHash('sha256').update(JSON.stringify(parts)).digest('base64url')}`;
}

/** What the item is called: the provider's own spelling, or a pull request's `owner/name#12`. */
export function labelOf(occurrence: Occurrence): string | undefined {
  if (occurrence.label) return occurrence.label;
  const { item, repo } = occurrence;
  if (repo == null) return undefined;
  return item.provider === 'github' && 'number' in item ? `${repo.name}#${item.number}` : repo.name;
}

/** The entry naming one event for one subscription, before anything is decided about it. */
export function draftOf(
  key: string,
  pair: string,
  subscription: Pick<Subscription, 'id' | 'user' | 'tenantId' | 'agentId' | 'connection'>,
  occurrence: Occurrence,
  at: number,
  keepMs: number,
): EventLogDraft {
  const label = labelOf(occurrence);
  return {
    key,
    pair,
    user: subscription.user,
    tenantId: subscription.tenantId ?? null,
    subscription: subscription.id,
    agentId: subscription.agentId,
    connection: subscription.connection,
    type: occurrence.type,
    item: itemKey(occurrence.item),
    ...(label != null && { label }),
    ...(occurrence.url != null && { url: occurrence.url }),
    ...(occurrence.actor?.login != null && { actor: occurrence.actor.login }),
    ...(Number.isFinite(occurrence.occurredAt) && { occurredAt: new Date(occurrence.occurredAt) }),
    at: new Date(at),
    expiresAt: new Date(at + keepMs),
  };
}
