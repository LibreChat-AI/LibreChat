import type { AgentEventProvider } from 'librechat-data-provider';

/**
 * A GitHub pull request or issue, which is identified by GitHub's numeric repository id and its
 * number, never by the repository's name. The id survives a rename or a transfer, while a name
 * does not, compares without case, and can be claimed by a different repository once it is
 * free. The name is display text and travels beside the item, not inside it.
 *
 * A pull request's two numbers are stored in queued deliveries as they are here, so the shape
 * stays as it shipped; an issue has the same shape under its own kind, since GitHub numbers
 * issues and pull requests from one sequence per repository. An item of any other kind is a
 * `Named` one.
 */
export interface Numbered {
  provider: 'github';
  kind: 'pr' | 'issue';
  /** GitHub's numeric id of the repository the pull request or issue belongs to. */
  repo: number;
  number: number;
}

/**
 * An item its provider names by one id of the provider's own, such as an issue's id: a kind,
 * which is a short lower-case word, and the id, which holds nothing but letters, digits, `.`,
 * `_`, `~` and `-`.
 */
export interface Named {
  provider: AgentEventProvider;
  kind: string;
  id: string;
}

/** The thing an event is about, and the thing a conversation watches. */
export type Item = Numbered | Named;

const KEY = /^github:(pr|issue):([1-9]\d{0,15})#([1-9]\d{0,15})$/;
const KIND = /^[a-z][a-z0-9_]{0,31}$/;
const ID = /^[A-Za-z0-9._~-]{1,200}$/;

/** Ids and numbers are positive integers a JSON number carries exactly. */
export function isId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * The stored form of an item: `<provider>:<kind>:<id>`, which for a pull request is
 * `github:pr:<repository id>#<number>`, and for an issue `github:issue:<repository id>#<number>`. It is unique within one connection: a provider's ids
 * are its own, and repository ids are assigned per GitHub host.
 *
 * Throws on an item whose parts would not read back as the same item: a pull request whose
 * ids are not positive integers, or a kind or an id outside what one may hold.
 */
export function itemKey(item: Item): string {
  if ('id' in item) {
    if (!KIND.test(item.kind) || !ID.test(item.id)) {
      throw new RangeError('An item key needs a kind and an id of plain characters');
    }
    return `${item.provider}:${item.kind}:${item.id}`;
  }
  if (!isId(item.repo) || !isId(item.number)) {
    throw new RangeError('An item key needs a positive repository id and number');
  }
  return `${item.provider}:${item.kind}:${item.repo}#${item.number}`;
}

/**
 * The pull request or issue a stored key names, or `null` when the text is not the key of
 * either.
 */
export function parseItemKey(key: string): Numbered | null {
  const match = KEY.exec(key);
  if (match == null) {
    return null;
  }
  const repo = Number(match[2]);
  const number = Number(match[3]);
  if (!isId(repo) || !isId(number)) {
    return null;
  }
  return { provider: 'github', kind: match[1] === 'issue' ? 'issue' : 'pr', repo, number };
}

/** Concrete item from the queued event, independent of its grouping or reply policy. */
export function eventItem(detail: unknown): string | undefined {
  if (detail == null || typeof detail !== 'object' || !('item' in detail)) return;
  const { item } = detail;
  if (item == null || typeof item !== 'object' || !('key' in item)) return;
  const { key } = item;
  if (typeof key === 'string' && key.length > 0 && key.length <= 256) return key;
}
