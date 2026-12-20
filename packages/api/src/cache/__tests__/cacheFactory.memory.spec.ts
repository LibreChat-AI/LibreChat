import { CacheKeys } from 'librechat-data-provider';
import { standardCache } from '~/cache/cacheFactory';

describe('standardCache in-memory serialization', () => {
  it('evicts author order scopes when their total serialized size exceeds the budget', async () => {
    const cache = standardCache(CacheKeys.AGENT_AUTHOR_ORDER, 60_000);
    try {
      const order = 'a'.repeat(480_000);
      for (let index = 0; index < 20; index++) {
        await cache.set(String(index), order);
      }
      expect(await cache.get('0')).toBeUndefined();
      expect(await cache.get('19')).toBe(order);
    } finally {
      await cache.clear();
    }
  });

  it('bounds Discord metadata by entry count and sweeps expired entries without a read', async () => {
    jest.useFakeTimers();
    const cache = standardCache(CacheKeys.DISCORD_METADATA);
    const store = cache.store as { size: number };
    try {
      for (let index = 0; index <= 1000; index++) await cache.set(String(index), 'v', 45_000);
      expect(store.size).toBe(1000);
      expect(await cache.get('0')).toBeUndefined();
      expect(await cache.get('1000')).toBe('v');
      jest.advanceTimersByTime(45_001);
      expect(store.size).toBe(0);
    } finally {
      await cache.clear();
      jest.useRealTimers();
    }
  });

  it('returns copies, never references into the store', async () => {
    const cache = standardCache('memory-serializer-copies');
    const stored = { nested: { list: [1, 2, 3] } };
    await cache.set('key', stored);

    const first = await cache.get<typeof stored>('key');
    expect(first).toEqual(stored);
    expect(first).not.toBe(stored);
    first!.nested.list.push(4);

    const second = await cache.get<typeof stored>('key');
    expect(second!.nested.list).toEqual([1, 2, 3]);
  });

  it('keeps the JSON semantics readers already rely on: dates come back as ISO strings', async () => {
    const cache = standardCache('memory-serializer-dates');
    await cache.set('key', { at: new Date('2026-08-23T12:00:00.000Z') });

    const got = await cache.get<{ at: unknown }>('key');
    expect(got!.at).toBe('2026-08-23T12:00:00.000Z');
  });

  it('does not revive Buffers: a plain JSON round trip is the documented contract', async () => {
    /** The Buffer-aware reviver cost ~8x a plain JSON parse on every read, and an
     *  instrumented e2e sweep found no namespace caching a Buffer. If one ever needs
     *  to, it must not use the in-memory standardCache. */
    const cache = standardCache('memory-serializer-buffers');
    await cache.set('key', { blob: Buffer.from('hi') });

    const got = await cache.get<{ blob: unknown }>('key');
    expect(Buffer.isBuffer(got!.blob)).toBe(false);
    expect(got!.blob).toEqual({ type: 'Buffer', data: [104, 105] });
  });
});
