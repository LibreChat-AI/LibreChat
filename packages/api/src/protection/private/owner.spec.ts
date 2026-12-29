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
    const text = createOwnerText(sharedKey, async () => {
      const key = await keys.find(userId);
      return key && derivePurposeKey(key, purpose);
    });
    if (!text) throw new Error('Expected a usable key');
    return text;
  };
  const sealOwn = (key: Buffer) =>
    createUserTextCipher(derivePurposeKey(key, 'responses')).seal('private', binding('v2'));
  return { store, ada, ben, textOf, sealOwn };
}

it("seals under the deployment's key, and reads no key of a person for that", async () => {
  const { store, textOf } = await setUp();
  const sealed = textOf('ada').seal('private', binding);
  expect(sealed).toMatch(/^v1:/);
  const text = await textOf('ada').unlock([sealed]);
  expect(text.open(sealed, binding)).toBe('private');
  expect(text.seal('private', binding)).toMatch(/^v1:/);
  expect(createPrivateTextCipher(sharedKey).open(sealed, binding('v1'))).toBe('private');
  expect(store.getUserTextKey).not.toHaveBeenCalled();
  expect(store.addUserTextKey).not.toHaveBeenCalled();
});

it("opens both kinds of values with one read of the person's key", async () => {
  const { store, ada, textOf, sealOwn } = await setUp();
  const shared = textOf('ada').seal('shared', binding);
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
  const shared = textOf('new').seal('shared', binding);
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
  for (const key of [undefined, '', 'short'])
    expect(createOwnerText(key, async () => undefined)).toBeUndefined();
});
