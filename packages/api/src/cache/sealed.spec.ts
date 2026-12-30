import { Keyv } from 'keyv';
import { createSealer } from '~/crypto/sealer';
import { sealCache } from './sealed';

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
