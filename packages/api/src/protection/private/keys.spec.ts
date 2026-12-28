import { logger } from '@librechat/data-schemas';
import type { UserTextKeyMethods } from '@librechat/data-schemas';
import { createMemoryTextKeys } from './keys.helper';
import { createUserTextKeys } from './keys';

jest.mock('@librechat/data-schemas', () => ({ logger: { warn: jest.fn() } }));

type Row = Parameters<UserTextKeyMethods['addUserTextKey']>[0];

const first = 'ab'.repeat(32);
const second = 'cd'.repeat(32);

function setUp() {
  const rows: Row[] = [];
  const memory = createMemoryTextKeys(rows);
  const store = {
    getUserTextKey: jest.fn(memory.getUserTextKey),
    addUserTextKey: jest.fn(memory.addUserTextKey),
  };
  let deployment = first;
  const keys = createUserTextKeys({ store, getKey: () => deployment });
  return { rows, store, keys, deploy: (key: string) => (deployment = key) };
}

beforeEach(() => jest.clearAllMocks());

it('makes one random key per person with their first text and keeps it', async () => {
  const { rows, store, keys } = setUp();
  expect(await keys.find('ada')).toBeUndefined();
  expect(rows).toEqual([]);

  const ada = await keys.ensure('ada');
  expect(ada).toHaveLength(32);
  expect(await keys.ensure('ada')).toEqual(ada);
  expect(await keys.find('ada')).toEqual(ada);
  expect(await keys.ensure('ben')).not.toEqual(ada);
  expect(store.addUserTextKey).toHaveBeenCalledTimes(2);
  expect(rows).toHaveLength(2);
});

it('stores neither a key nor the deployment key in the clear', async () => {
  const { rows, keys } = setUp();
  const key = await keys.ensure('ada');
  const written = JSON.stringify(rows);
  for (const secret of [key.toString('base64'), key.toString('hex'), first]) {
    expect(written).not.toContain(secret);
  }
  expect(rows[0].sealedWith).toMatch(/^[0-9a-f]{16}$/);
});

it('goes on with the key that arrived first when two are made at once', async () => {
  const { rows, store, keys } = setUp();
  store.getUserTextKey.mockResolvedValue(null);
  const made = await Promise.all(Array.from({ length: 20 }, () => keys.ensure('ada')));
  expect(new Set(made.map((key) => key.toString('hex'))).size).toBe(1);
  expect(rows).toHaveLength(1);
});

it('gives people another key under a changed deployment key, and the first one when it returns', async () => {
  const { rows, keys, deploy } = setUp();
  const before = await keys.ensure('ada');
  deploy(second);
  expect(await keys.find('ada')).toBeUndefined();
  const after = await keys.ensure('ada');
  expect(after).not.toEqual(before);
  expect(rows).toHaveLength(2);
  deploy(first);
  expect(await keys.find('ada')).toEqual(before);
  expect(logger.warn).not.toHaveBeenCalled();
});

it.each([
  ['altered', (row: Row) => row.sealedKey.replace(/.$/, (end) => (end === 'A' ? 'B' : 'A'))],
  ['empty', () => ''],
  ['of another deployment key', (_row: Row, foreign: string) => foreign],
])('refuses a stored key that is %s, and leaves it as it is', async (_name, damage) => {
  const { rows, store, keys, deploy } = setUp();
  const key = await keys.ensure('ada');
  deploy(second);
  await keys.ensure('ada');
  deploy(first);
  const damaged = damage(rows[0], rows[1].sealedKey);
  rows[0].sealedKey = damaged;
  store.addUserTextKey.mockClear();

  await expect(keys.ensure('ada')).rejects.toThrow('Private message encryption is unavailable.');
  expect(await keys.find('ada')).toBeUndefined();
  expect(rows[0].sealedKey).toBe(damaged);
  expect(store.addUserTextKey).not.toHaveBeenCalled();
  expect(logger.warn).toHaveBeenCalledTimes(2);
  const logged = JSON.stringify(jest.mocked(logger.warn).mock.calls);
  expect(logged).toContain('ada');
  expect(logged).not.toContain(key.toString('base64'));
  if (damaged) expect(logged).not.toContain(damaged);
});

it.each(['', 'not a key'])('makes no key without a valid deployment key: %j', async (key) => {
  const { store, keys, deploy } = setUp();
  deploy(key);
  await expect(keys.ensure('ada')).rejects.toThrow();
  await expect(keys.find('ada')).rejects.toThrow();
  expect(store.getUserTextKey).not.toHaveBeenCalled();
  expect(store.addUserTextKey).not.toHaveBeenCalled();
});

it('passes on a failure of the database without making a key', async () => {
  const { store, keys } = setUp();
  store.getUserTextKey.mockRejectedValue(new Error('no primary'));
  await expect(keys.ensure('ada')).rejects.toThrow('no primary');
  await expect(keys.find('ada')).rejects.toThrow('no primary');
  expect(store.addUserTextKey).not.toHaveBeenCalled();
});
