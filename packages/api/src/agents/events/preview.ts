import type { AgentEventType, Subscription, SubscriptionTestResult } from 'librechat-data-provider';
import type { Occurrence } from './occurrence';
import type { Item } from './item';
import { match, payload } from './route';
import { fill } from './placeholders';
import { itemKey } from './item';
import { labelOf } from './log';

/**
 * A sample of one event type that the subscription's own filters accept: each filter it sets
 * gives the sample its first entry, so the test shows what an event it listens for would do
 * rather than which filter a made-up event misses. Everything else is a placeholder that names
 * no real account, repository or issue.
 */
export function sample(subscription: Subscription, type: AgentEventType): Occurrence {
  const filters = subscription.filters ?? {};
  const provider = type.slice(0, type.indexOf('.')) as Item['provider'];
  const first = (values?: readonly string[]) => (values != null ? values[0] : undefined);
  const occurredAt = Date.now();
  if (provider === 'github') {
    // A repository filter entry is `owner/name` or the repository's numeric id.
    const entry = first(filters.repositories);
    const id = entry != null && /^\d+$/.test(entry) ? Number(entry) : 1;
    const name = entry != null && entry.includes('/') ? entry : 'sample-org/sample-repo';
    const kind = type.startsWith('github.issues.') ? 'issue' : 'pr';
    return {
      type,
      item: { provider: 'github', kind, repo: id, number: 1 },
      repo: { id, name },
      actor: { login: 'sample-user', bot: false },
      occurredAt,
      ...(kind === 'pr' && first(filters.branches) != null && { branch: first(filters.branches) }),
      ...(filters.labels != null && filters.labels.length > 0 && { labels: [filters.labels[0]] }),
    };
  }
  if (provider === 'linear') {
    const key = first(filters.teams) ?? 'TEAM';
    return {
      type,
      item: { provider: 'linear', kind: 'issue', id: 'sample-issue' },
      label: `${key}-1`,
      team: { id: 'sample-team', key },
      actor: { id: 'sample-user', login: 'Sample User', bot: false },
      occurredAt,
      ...(first(filters.states) != null && { state: first(filters.states) }),
      ...(filters.labels != null && filters.labels.length > 0 && { labels: [filters.labels[0]] }),
    };
  }
  const kind = first(filters.types)?.replace(/\*$/, 'sample') ?? 'sample.event';
  return {
    type,
    item: { provider, kind: 'event', id: 'sample-event' },
    kind,
    bytes: 0,
    occurredAt,
  };
}

/**
 * What the subscription would do with a sample of one event type, decided by the same rules the
 * router holds a real event to, with its instructions filled in as a real turn's are. Nothing is
 * queued or run. Who caused the event can only be
 * asked about a real account, so a rule that asks the provider is reported as still to check.
 */
export function preview(subscription: Subscription, type: AgentEventType): SubscriptionTestResult {
  const occurrence = sample(subscription, type);
  const missed = match(subscription, occurrence);
  const label = labelOf(occurrence);
  return {
    sample: {
      type,
      ...(label != null && { label }),
      ...(occurrence.actor != null && { actor: occurrence.actor.login }),
    },
    matched: missed == null,
    ...(missed != null && { reason: missed }),
    actorChecked: subscription.actors === 'any',
    input: fill(
      subscription.prompt,
      type,
      occurrence.occurredAt,
      payload(occurrence, itemKey(occurrence.item)),
    ),
    // A sample's item is made up, so no chat follows it: a subscription that starts no chat of
    // its own says where it would run instead of promising one.
    target: subscription.group?.only === true ? 'following' : 'new',
  };
}
