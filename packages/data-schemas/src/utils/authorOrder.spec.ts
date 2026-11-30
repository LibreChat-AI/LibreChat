import { Types } from 'mongoose';
import {
  authorOrderScopeKey,
  indexOfPackedId,
  isOrderFingerprint,
  isPackedIds,
  orderFingerprint,
  packedCount,
  packIds,
  slicePackedIds,
} from './authorOrder';

const key = (query: Record<string, unknown>, tenantId: string | null = null, version = 2) =>
  authorOrderScopeKey({ tenantId, query, version });

describe('authorOrderScopeKey', () => {
  const ids = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];

  it('names the same scope the same way however the query was assembled', () => {
    const one = key({ category: 'general', _id: { $in: ids } });
    const other = key({ _id: { $in: [...ids].reverse() }, category: 'general' });

    expect(one).toBeDefined();
    expect(one).toBe(other);
    expect(one).toMatch(/^[0-9a-f]{64}$/);
  });

  it('gives the same name to ObjectIds as to equal ObjectIds built elsewhere', () => {
    const copies = ids.map((id) => new Types.ObjectId(id.toHexString()));

    expect(key({ _id: { $in: ids } })).toBe(key({ _id: { $in: copies } }));
  });

  it('separates scopes that list different agents', () => {
    expect(key({ _id: { $in: ids } })).not.toBe(key({ _id: { $in: ids.slice(1) } }));
  });

  it('separates tenants, filters and cursor versions', () => {
    const base = key({ _id: { $in: ids }, category: 'general' });

    expect(key({ _id: { $in: ids }, category: 'general' }, 'tenant-a')).not.toBe(base);
    expect(key({ _id: { $in: ids }, category: 'featured' })).not.toBe(base);
    expect(key({ _id: { $in: ids }, category: 'general' }, null, 3)).not.toBe(base);
    expect(key({ _id: { $in: ids }, category: 'general' }, 'tenant-a')).not.toBe(
      key({ _id: { $in: ids }, category: 'general' }, 'tenant-b'),
    );
  });

  it('tells apart ObjectIds from the strings that spell them', () => {
    const [id] = ids;

    expect(key({ author: id })).not.toBe(key({ author: id.toHexString() }));
  });

  it('keeps regular expressions apart by what they match and how', () => {
    const search = (pattern: RegExp) => key({ $or: [{ name: pattern }, { description: pattern }] });

    expect(search(/robot/i)).toBe(search(/robot/i));
    expect(search(/robot/i)).not.toBe(search(/robots/i));
    expect(search(/robot/i)).not.toBe(search(/robot/));
  });

  it('keeps the order of conditions that are order sensitive', () => {
    expect(key({ $or: [{ name: 'a' }, { name: 'b' }] })).not.toBe(
      key({ $or: [{ name: 'b' }, { name: 'a' }] }),
    );
  });

  it('names a date by the instant it is', () => {
    expect(key({ updatedAt: { $gt: new Date('2026-01-01T00:00:00Z') } })).toBe(
      key({ updatedAt: { $gt: new Date('2026-01-01T00:00:00.000Z') } }),
    );
    expect(key({ updatedAt: { $gt: new Date('2026-01-01T00:00:00Z') } })).not.toBe(
      key({ updatedAt: { $gt: new Date('2026-01-02T00:00:00Z') } }),
    );
  });

  it.each([
    ['an undefined value', { category: undefined }],
    ['a function', { category: () => 'general' }],
    ['a symbol', { category: Symbol('general') }],
    ['a bigint', { category: BigInt(1) }],
    ['a non-finite number', { limit: Number.POSITIVE_INFINITY }],
    ['an invalid date', { updatedAt: new Date('nope') }],
    ['a class instance', { category: new Map([['a', 'b']]) }],
    ['an undefined array member', { _id: { $in: [ids[0], undefined] } }],
  ])('refuses to name a scope holding %s', (_label, query) => {
    expect(key(query as Record<string, unknown>)).toBeUndefined();
  });
});

describe('packed author orders', () => {
  const hex = (n: number) => n.toString(16).padStart(24, '0');
  const order = packIds([hex(1), hex(2), hex(3), hex(4)]);

  it('counts, finds and slices whole ids', () => {
    expect(packedCount(order)).toBe(4);
    expect(indexOfPackedId(order, hex(3))).toBe(2);
    expect(indexOfPackedId(order, hex(9))).toBe(-1);
    expect(slicePackedIds(order, 1, 3)).toEqual([hex(2), hex(3)]);
    expect(slicePackedIds(order, 3, 10)).toEqual([hex(4)]);
    expect(slicePackedIds(order, -2, 1)).toEqual([hex(1)]);
    expect(slicePackedIds(order, 4, 8)).toEqual([]);
  });

  it('only matches an id that starts where an id starts', () => {
    // The last 12 digits of the first id and the first 12 of the second spell a third id.
    const seam = `${'a'.repeat(12)}${'b'.repeat(12)}`;
    const packed = packIds([
      `${'c'.repeat(12)}${'a'.repeat(12)}`,
      `${'b'.repeat(12)}${'d'.repeat(12)}`,
    ]);

    expect(packed.includes(seam)).toBe(true);
    expect(indexOfPackedId(packed, seam)).toBe(-1);
  });

  it('finds an id that follows a misaligned partial match', () => {
    const seam = `${'a'.repeat(12)}${'b'.repeat(12)}`;
    const packed = packIds([
      `${'c'.repeat(12)}${'a'.repeat(12)}`,
      `${'b'.repeat(12)}${'d'.repeat(12)}`,
      seam,
    ]);

    expect(indexOfPackedId(packed, seam)).toBe(2);
  });

  it('rejects an id of the wrong length', () => {
    expect(indexOfPackedId(order, 'abc')).toBe(-1);
    expect(indexOfPackedId(order, '')).toBe(-1);
  });

  it('only accepts stored orders made of whole lowercase ids', () => {
    expect(isPackedIds(order)).toBe(true);
    expect(isPackedIds('')).toBe(true);
    expect(isPackedIds(order.slice(1))).toBe(false);
    expect(isPackedIds(packIds([hex(0xabcdef)]))).toBe(true);
    expect(isPackedIds(packIds([hex(0xabcdef)]).toUpperCase())).toBe(false);
    expect(isPackedIds(`${order.slice(0, 23)}z`)).toBe(false);
    expect(isPackedIds(['a'])).toBe(false);
    expect(isPackedIds(undefined)).toBe(false);
  });

  it('fingerprints an order by what it holds and by the order of its agents', () => {
    const same = packIds([hex(1), hex(2), hex(3), hex(4)]);
    const moved = packIds([hex(1), hex(3), hex(2), hex(4)]);

    expect(orderFingerprint(order)).toBe(orderFingerprint(same));
    expect(orderFingerprint(order)).not.toBe(orderFingerprint(moved));
    expect(orderFingerprint(order)).not.toBe(orderFingerprint(packIds([hex(1), hex(2)])));
    expect(orderFingerprint(order)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('only accepts values shaped like a fingerprint', () => {
    expect(isOrderFingerprint(orderFingerprint(order))).toBe(true);
    expect(isOrderFingerprint(orderFingerprint(''))).toBe(true);
    expect(isOrderFingerprint(orderFingerprint(order).toUpperCase())).toBe(false);
    expect(isOrderFingerprint(orderFingerprint(order).slice(1))).toBe(false);
    expect(isOrderFingerprint(`${orderFingerprint(order)}0`)).toBe(false);
    expect(isOrderFingerprint(1234567890123456)).toBe(false);
    expect(isOrderFingerprint(undefined)).toBe(false);
  });
});
