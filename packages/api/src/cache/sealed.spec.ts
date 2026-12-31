import { Keyv } from 'keyv';
import { credentialCache, onceCache, sealCache } from './sealed';
import { createSealer } from '~/crypto/sealer';

const sealerOf = (key: string) => {
  const sealer = createSealer({
    key,
    encrypt: async (text) => `${key}:${Buffer.from(text).toString('base64')}`,
    decrypt: async (sealed) => {
      if (!sealed.startsWith(`${key}:`)) throw new Error('another key');
      return Buffer.from(sealed.slice(key.length + 1), 'base64').toString();
    },
  });
  if (!sealer) throw new Error('no key');
  return sealer;
};

it('keeps values unreadable in the store and gives them back whole', async () => {
  const store = new Keyv();
  const cache = sealCache(store, sealerOf('key'));
  const token = { access_token: 'exchanged', expires_at: 5 };
  await cache.set('person', token, 1000);

  expect(JSON.stringify(await store.get('person'))).not.toContain('exchanged');
  expect(await cache.get('person')).toEqual(token);
  await cache.delete('person');
  expect(await cache.get('person')).toBeUndefined();
});

it('has nothing where the key has changed or the value was never sealed', async () => {
  const store = new Keyv();
  await sealCache(store, sealerOf('key')).set('person', { access_token: 'exchanged' });
  expect(await sealCache(store, sealerOf('other')).get('person')).toBeUndefined();
  await store.set('plain', { access_token: 'readable' });
  expect(await sealCache(store, sealerOf('key')).get('plain')).toBeUndefined();
});

it.each([
  ['a shared cache, under its own name', true, 'key', 'TOKENS_SEALED', false],
  ['nothing in the memory of this process', false, 'key', 'TOKENS', true],
] as const)('seals %s', async (_case, shared, key, name, readable) => {
  const store = new Keyv();
  const create = jest.fn((_namespace: string, _ttl: number) => store);
  const cache = credentialCache('TOKENS', 1000, {
    create,
    isShared: () => shared,
    sealer: sealerOf(key),
  });
  await cache.set('person', { access_token: 'exchanged' });

  expect(create.mock.calls).toEqual([[name, 1000]]);
  expect(JSON.stringify(await store.get('person')).includes('exchanged')).toBe(readable);
  expect(await cache.get('person')).toEqual({ access_token: 'exchanged' });
});

it('puts nothing into a shared store without a key', async () => {
  const create = jest.fn(() => new Keyv());
  const cache = credentialCache('TOKENS', 1000, { create, isShared: () => true });
  await cache.set('person', { access_token: 'exchanged' });

  expect(create).not.toHaveBeenCalled();
  expect(await cache.get('person')).toEqual({ access_token: 'exchanged' });
});

describe('onceCache', () => {
  it.each([
    ['sealed', sealerOf('key')],
    ['plain', undefined],
  ])('gives a %s value to one of several callers', async (_case, sealer) => {
    const store = new Keyv();
    const cache = onceCache<{ token: string }>(store, sealer);
    await cache.set('id', { token: 'provider' }, 1000);
    expect(JSON.stringify([...(store.store as Map<string, string>)]).includes('provider')).toBe(
      sealer == null,
    );
    expect(await cache.get('id')).toEqual({ token: 'provider' });
    const taken = await Promise.all([cache.take('id'), cache.take('id'), cache.take('id')]);
    expect(taken.filter(Boolean)).toEqual([{ token: 'provider' }]);
    expect(await cache.get('id')).toBeUndefined();
  });

  it('gives out nothing that was sealed with another key', async () => {
    const store = new Keyv();
    await onceCache(store, sealerOf('key')).set('id', { token: 'provider' }, 1000);
    expect(await onceCache(store, sealerOf('other')).take('id')).toBeUndefined();
  });
});
