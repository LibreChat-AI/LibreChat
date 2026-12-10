import type { SubscriptionGroupBy } from 'librechat-data-provider';
import type { Group, Provider } from './provider';
import type { Occurrence } from './occurrence';
import { itemKey } from './item';

/** Longest label a group's conversation keeps, as the watch store bounds it. */
const LABEL_MAX = 256;

/** How an item reads to people: the provider's own label, a pull request's `owner/name#123`. */
function labelOf(occurrence: Occurrence, key: string): string {
  const { item, label, repo } = occurrence;
  if (label != null) return label;
  return 'number' in item && repo != null ? `${repo.name}#${item.number}` : key;
}

/**
 * The key a subscription grouping `by` puts an event's run under, and its label, or `null`
 * when the event starts a conversation of its own: under `event`, and for an event that does
 * not name what the grouping needs, as an event about no item does for `item`.
 *
 * - `item`: the item's key, the same key a conversation following the item from a chat holds.
 * - `single`: one key for the whole subscription; the claim it is stored in is the
 *   subscription's own, so the key needs to name only the provider.
 * - anything else: the provider's hook, which names keys only it knows, such as a repository.
 *
 * A later `custom` grouping is derived by the provider's hook from its key template.
 */
export function groupOf(
  occurrence: Occurrence,
  by: SubscriptionGroupBy,
  provider: Pick<Provider, 'title' | 'itemless' | 'group'> | undefined,
): Group | null {
  if (by === 'event') return null;
  const alone = provider?.itemless?.includes(occurrence.type) === true;
  if (by === 'item') {
    if (alone) return null;
    const key = itemKey(occurrence.item);
    return { key, label: labelOf(occurrence, key).slice(0, LABEL_MAX) };
  }
  if (by === 'single') {
    const key = `${occurrence.item.provider}:all:subscription`;
    return { key, label: (provider?.title ?? occurrence.item.provider).slice(0, LABEL_MAX) };
  }
  const grouped = provider?.group?.(occurrence, by) ?? null;
  return grouped == null ? null : { ...grouped, label: grouped.label.slice(0, LABEL_MAX) };
}
