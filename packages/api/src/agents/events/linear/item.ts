/**
 * The thing a Linear event is about: an issue, or an agent session on one.
 *
 * Both are identified by Linear's UUID and never by what a person reads. An issue's identifier
 * (`ENG-123`) changes when the issue moves to another team, and Linear keeps the old ones as
 * aliases; the UUID does not change. The identifier is display text and travels beside the
 * item, not inside it.
 */
export interface Item {
  provider: 'linear';
  kind: 'issue' | 'session';
  /** Linear's UUID for the issue or the session, in lower case. */
  id: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY =
  /^linear:(issue|session):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** A UUID as Linear writes its ids, in either case. */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/**
 * The stored form of an item, `linear:issue:<uuid>` or `linear:session:<uuid>`, always in lower
 * case so one issue has one key however a payload spells its id.
 *
 * Throws on an id that is not a UUID, because a key built from one would not read back as the
 * same item.
 */
export function itemKey(item: Item): string {
  if (!isUuid(item.id) || (item.kind !== 'issue' && item.kind !== 'session')) {
    throw new RangeError('An item key needs an issue or a session and its UUID');
  }
  return `${item.provider}:${item.kind}:${item.id.toLowerCase()}`;
}

/** The item a stored key names, or `null` when the text is not a key `itemKey` produces. */
export function parseItemKey(key: string): Item | null {
  const match = KEY.exec(key);
  if (match == null) {
    return null;
  }
  return { provider: 'linear', kind: match[1] === 'issue' ? 'issue' : 'session', id: match[2] };
}
