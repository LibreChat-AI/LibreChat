import { logger } from '@librechat/data-schemas';
import type { TextBinding } from './owner';
import { createPrivateTextCipher, createUserTextCipher } from './crypto';
import { createMemoryTextKeys, sharedKey } from './keys.helper';
import { createUserTextKeys, derivePurposeKey } from './keys';
import { createOwnerText } from './owner';

const binding: TextBinding = (version) =>
  version === 'v1' ? ['kind', 'ada', 'place'] : ['kind', 'place'];

async function setUp() {
  const memory = createMemoryTextKeys();
  const store = {
    getUserTextKey: jest.fn(memory.getUserTextKey),
    addUserTextKey: jest.fn(memory.addUserTextKey),
  };
  const keys = createUserTextKeys({ store, getKey: () => sharedKey });
  const [ada, ben] = [await keys.ensure('ada'), await keys.ensure('ben')];
  jest.clearAllMocks();
  const textOf = (userId: string, purpose: 'responses' | 'schedules' = 'responses') => {
    const text = createOwnerText(sharedKey, {
      find: async () => {
        const key = await keys.find(userId);
        return key && derivePurposeKey(key, purpose);
      },
      make: async () => derivePurposeKey(await keys.ensure(userId), purpose),
    });
    if (!text) throw new Error('Expected a usable key');
    return text;
  };
  const sealOwn = (key: Buffer) =>
    createUserTextCipher(derivePurposeKey(key, 'responses')).seal('private', binding('v2'));
  return { store, ada, ben, textOf, sealOwn };
}

it("seals under the person's own key, which is made with their first text", async () => {
  const { store, textOf } = await setUp();
  const text = textOf('new');
  const seal = await text.sealer();
  await text.sealer();
  const sealed = seal('private', binding);
  expect(sealed).toMatch(/^v2:/);
  expect((await text.unlock([sealed])).open(sealed, binding)).toBe('private');
  expect(store.getUserTextKey).toHaveBeenCalledTimes(1);
  expect(store.addUserTextKey).toHaveBeenCalledTimes(1);
  await expect(textOf('ada').unlock([sealed])).resolves.toBeDefined();
  expect((await textOf('new').unlock([sealed])).open(sealed, binding)).toBe('private');
});

it("reads no key of a person for values under the deployment's key", async () => {
  const { store, textOf } = await setUp();
  const sealed = createPrivateTextCipher(sharedKey).seal('private', binding('v1'));
  expect((await textOf('ada').unlock([sealed])).open(sealed, binding)).toBe('private');
  expect(store.getUserTextKey).not.toHaveBeenCalled();
});

it("does not seal under the deployment's key where the own key cannot be had", async () => {
  const { store, textOf } = await setUp();
  store.getUserTextKey.mockRejectedValueOnce(new Error('database away'));
  await expect(textOf('ada').sealer()).rejects.toThrow('database away');
  store.getUserTextKey.mockResolvedValueOnce('v1:broken');
  const warn = jest.spyOn(logger, 'warn').mockImplementation();
  await expect(textOf('ada').sealer()).rejects.toThrow('unavailable');
  expect(store.addUserTextKey).not.toHaveBeenCalled();
  warn.mockRestore();
});

it('reads the key once for a request that opens first, and leaves out values of a broken key', async () => {
  const { store, textOf, ada, sealOwn } = await setUp();
  const own = sealOwn(ada);
  const text = textOf('ada');
  expect((await text.unlock([own])).open(own, binding)).toBe('private');
  expect((await text.sealer())('next', binding)).toMatch(/^v2:/);
  expect(store.getUserTextKey).toHaveBeenCalledTimes(1);

  const warn = jest.spyOn(logger, 'warn').mockImplementation();
  store.getUserTextKey.mockResolvedValue('v1:broken');
  const broken = textOf('ada');
  const [sealing, opening] = await Promise.allSettled([broken.sealer(), broken.unlock([own])]);
  expect(sealing.status).toBe('rejected');
  if (opening.status !== 'fulfilled') throw new Error('Expected an answer');
  expect(() => opening.value.open(own, binding)).toThrow('unavailable');
  warn.mockRestore();
});

it('seals as before for a run whose web process does not make keys yet, and still opens both', async () => {
  const { ada, sealOwn } = await setUp();
  const find = jest.fn(async () => derivePurposeKey(ada, 'responses'));
  const text = createOwnerText(sharedKey, { find, make: async () => undefined });
  const sealed = (await text?.sealer())?.('private', binding);
  expect(sealed).toMatch(/^v1:/);
  const own = sealOwn(ada);
  expect((await text?.unlock([own]))?.open(own, binding)).toBe('private');
});

it("opens both kinds of values with one read of the person's key", async () => {
  const { store, ada, textOf, sealOwn } = await setUp();
  const shared = createPrivateTextCipher(sharedKey).seal('shared', binding('v1'));
  const values = [shared, sealOwn(ada), sealOwn(ada)];
  const text = await textOf('ada').unlock(values);
  expect(values.map((value) => text.open(value, binding))).toEqual([
    'shared',
    'private',
    'private',
  ]);
  expect(store.getUserTextKey).toHaveBeenCalledTimes(1);
});

it("opens nothing of another person, of another purpose, or under the person's key itself", async () => {
  const { ada, ben, textOf, sealOwn } = await setUp();
  const own = sealOwn(ada);
  const opens = async (text: ReturnType<typeof textOf>, value: string) =>
    (await text.unlock([value])).open(value, binding);
  await expect(opens(textOf('ada'), own)).resolves.toBe('private');
  await expect(opens(textOf('ada'), sealOwn(ben))).rejects.toThrow('unavailable');
  await expect(opens(textOf('ben'), own)).rejects.toThrow('unavailable');
  await expect(opens(textOf('ada', 'schedules'), own)).rejects.toThrow('unavailable');
  const original = createUserTextCipher(ada).seal('a message', binding('v2'));
  await expect(opens(textOf('ada'), original)).rejects.toThrow('unavailable');
  await expect(opens(textOf('ada', 'schedules'), original)).rejects.toThrow('unavailable');
});

it('makes no key for a person who has none, and opens their other values', async () => {
  const { store, ada, textOf, sealOwn } = await setUp();
  const own = sealOwn(ada);
  const shared = createPrivateTextCipher(sharedKey).seal('shared', binding('v1'));
  const text = await textOf('new').unlock([own, shared]);
  expect(text.open(shared, binding)).toBe('shared');
  expect(() => text.open(own, binding)).toThrow('unavailable');
  expect(store.addUserTextKey).not.toHaveBeenCalled();
});

it('fails, rather than say that there is no key, where it cannot be read now', async () => {
  const { store, ada, textOf, sealOwn } = await setUp();
  store.getUserTextKey.mockRejectedValueOnce(new Error('database away'));
  await expect(textOf('ada').unlock([sealOwn(ada)])).rejects.toThrow('database away');
});

it('is nothing without a usable key of the deployment', () => {
  const none = async () => undefined;
  for (const key of [undefined, '', 'short'])
    expect(createOwnerText(key, { find: none, make: none })).toBeUndefined();
});
