import { createHash } from 'node:crypto';

/** Hex characters in one ObjectId. */
const ID_LENGTH = 24;

/** Hex characters in an order's fingerprint. */
const FINGERPRINT_LENGTH = 16;

/**
 * The most agents whose author order one scope will hold. Beyond it the order is not cached and
 * the walk keeps resolving authors on every page: a cached order is memory per walker, and a
 * marketplace this large is better served by the stored author key this cache stands in for.
 * It is a constant rather than a `librechat.yaml` key because it only bounds what one walker may
 * hold, which an operator has no basis to choose; `AgentDeps.authorOrder` overrides it in tests.
 */
export const AUTHOR_ORDER_MAX_IDS = 20_000;

/**
 * How many distinct orders of one scope are held at once. Walks of a scope that began from
 * different data each keep resuming in their own order while others build theirs; past this the
 * oldest is dropped, and its walk resumes by the author key in its cursor. A constant for the
 * reason the cap above is: it only bounds what one scope may hold.
 */
export const AUTHOR_ORDER_KEPT = 3;

/** One held order: the agents in author order, and the fingerprint its walk's cursors carry. */
export interface AuthorOrder {
  /** See {@link orderFingerprint}. */
  id: string;
  /** The agents in author order, as concatenated 24 character ObjectId hex strings. */
  ids: string;
}

/** What the author-order cache holds for one scope, the most recently built order first. */
export interface AuthorOrderRecord {
  v: 1;
  orders: AuthorOrder[];
}

/** What it holds, under its own key, for a scope too large to hold an order. */
export interface AuthorOversizeRecord {
  v: 1;
  oversize: true;
}

/**
 * Serializes a query value the same way for the same meaning, or returns `undefined` when it
 * holds something this cannot vouch for. Object keys are ordered, ObjectIds, dates and regular
 * expressions get explicit forms (JSON would make every regular expression `{}`), and the
 * members of `$in` and `$nin` are ordered because membership does not depend on it.
 */
function canonical(value: unknown, unordered = false): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : { $date: value.toISOString() };
  }
  if (value instanceof RegExp) {
    return { $regex: value.source, $flags: value.flags };
  }
  if (Array.isArray(value)) {
    const members = value.map((member) => canonical(member));
    if (members.some((member) => member === undefined)) {
      return undefined;
    }
    if (!unordered) {
      return members;
    }
    /** Code unit order, not locale order: the key has to come out the same in every process. */
    return members
      .map((member) => [JSON.stringify(member), member] as const)
      .sort(([a], [b]) => Number(a > b) - Number(a < b))
      .map(([, member]) => member);
  }
  if (typeof value === 'object') {
    const candidate = value as { _bsontype?: unknown; toHexString?: () => string };
    if (candidate._bsontype === 'ObjectId' && typeof candidate.toHexString === 'function') {
      return { $oid: candidate.toHexString() };
    }
    if (
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null
    ) {
      return undefined;
    }
    const entries: Array<[string, unknown]> = [];
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const member = canonical(
        (value as Record<string, unknown>)[key],
        key === '$in' || key === '$nin',
      );
      if (member === undefined) {
        return undefined;
      }
      entries.push([key, member]);
    }
    return Object.fromEntries(entries);
  }
  return undefined;
}

/**
 * Names the agents a viewer's author-ordered walk ranges over: the tenant and the filter the
 * list query runs with, which carries the accessible ids and every search, category and
 * ownership condition. Two walks share an order only when this is equal, so a viewer whose
 * access, search or filter differs never reads another's order, and a cached order never holds
 * an agent its viewer could not already list. `undefined` means the filter holds something this
 * cannot serialize unambiguously, and the walk is not cached.
 */
export function authorOrderScopeKey(scope: {
  tenantId: string | null | undefined;
  query: Record<string, unknown>;
  version: number;
}): string | undefined {
  const query = canonical(scope.query);
  if (query === undefined) {
    return undefined;
  }
  return createHash('sha256')
    .update(JSON.stringify({ v: scope.version, tenant: scope.tenantId ?? null, query }))
    .digest('hex');
}

/** Concatenates ObjectId hex strings into one value the cache stores compactly. */
export function packIds(ids: readonly string[]): string {
  return ids.join('');
}

/**
 * Names an order by what it holds. A cursor carries the fingerprint of the order that served its
 * page, so a later page resumes by position only in that same order, never in whichever order
 * another walk of the scope has built since.
 */
export function orderFingerprint(packed: string): string {
  return createHash('sha256').update(packed).digest('hex').slice(0, FINGERPRINT_LENGTH);
}

/** Whether a value has the shape of {@link orderFingerprint}'s result. */
export function isOrderFingerprint(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);
}

/** Whether a stored order is well formed: whole ids and nothing else. */
export function isPackedIds(value: unknown): value is string {
  return typeof value === 'string' && value.length % ID_LENGTH === 0 && /^[0-9a-f]*$/.test(value);
}

/** How many agents a packed order holds. */
export function packedCount(packed: string): number {
  return packed.length / ID_LENGTH;
}

/**
 * Where an id sits in a packed order, or -1. Only matches that start on an id boundary count:
 * two neighbouring ids can contain a third's digits across the seam.
 */
export function indexOfPackedId(packed: string, id: string): number {
  if (id.length !== ID_LENGTH) {
    return -1;
  }
  let at = packed.indexOf(id);
  while (at !== -1) {
    if (at % ID_LENGTH === 0) {
      return at / ID_LENGTH;
    }
    at = packed.indexOf(id, at + 1);
  }
  return -1;
}

/** The ids at positions `[start, end)` of a packed order. */
export function slicePackedIds(packed: string, start: number, end: number): string[] {
  const ids: string[] = [];
  const last = Math.min(end, packedCount(packed));
  for (let index = Math.max(0, start); index < last; index++) {
    ids.push(packed.slice(index * ID_LENGTH, (index + 1) * ID_LENGTH));
  }
  return ids;
}

/** The key a scope's too-large mark is held under, apart from the scope's orders. */
export function authorOversizeKey(scope: string): string {
  return `${scope}:oversize`;
}

/** Whether a stored value marks its scope as too large to hold an order. */
export function isAuthorOversize(record: unknown): boolean {
  const stored = record as { v?: unknown; oversize?: unknown } | null | undefined;
  return stored?.v === 1 && stored.oversize === true;
}

/**
 * The agents of the held order with this fingerprint, or `null` when the record does not hold it
 * (another order displaced it, it expired, or it never reached this process) or holds it
 * malformed. Only the order asked for is checked, because every page reads it.
 */
export function findAuthorOrder(record: unknown, fingerprint: string): string | null {
  const stored = record as { v?: unknown; orders?: unknown } | null | undefined;
  if (stored?.v !== 1 || !Array.isArray(stored.orders)) {
    return null;
  }
  for (const order of stored.orders as Array<Partial<AuthorOrder> | null>) {
    if (order?.id === fingerprint) {
      return isPackedIds(order.ids) ? order.ids : null;
    }
  }
  return null;
}

/**
 * The record to hold once `fresh` has been built: it first, then the orders held before it that
 * are well formed, up to {@link AUTHOR_ORDER_KEPT}. An order built again from the same data
 * keeps one place, so walkers that agree on the data do not push each other's order out.
 */
export function holdAuthorOrder(
  record: unknown,
  fresh: AuthorOrder,
  kept: number = AUTHOR_ORDER_KEPT,
): AuthorOrderRecord {
  const stored = record as { v?: unknown; orders?: unknown } | null | undefined;
  const held =
    stored?.v === 1 && Array.isArray(stored.orders)
      ? (stored.orders as Array<Partial<AuthorOrder> | null>)
      : [];
  const others = held.filter(
    (order): order is AuthorOrder =>
      order != null &&
      order.id !== fresh.id &&
      isOrderFingerprint(order.id) &&
      isPackedIds(order.ids),
  );
  return { v: 1, orders: [fresh, ...others].slice(0, kept) };
}
