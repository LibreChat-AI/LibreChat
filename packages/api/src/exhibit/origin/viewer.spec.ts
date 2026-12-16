import { createRecent } from './viewer';

describe('createRecent', () => {
  let now = 0;
  beforeEach(() => {
    now = 1_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => jest.restoreAllMocks());

  it('counts the age from before the lookup, so a slow one is not kept longer', async () => {
    const recent = createRecent<number>({ maxAge: 100, maxCount: 9 });
    const slow = recent('a', async () => {
      now += 90;
      return 1;
    });
    expect(await slow).toBe(1);
    now += 9;
    expect(await recent('a', async () => 2)).toBe(1);
    now += 1;
    expect(await recent('a', async () => 2)).toBe(2);
  });

  it('keeps neither nothing nor a failure', async () => {
    const recent = createRecent<number>({ maxAge: 100, maxCount: 9 });
    expect(await recent('a', async () => null)).toBeNull();
    await expect(recent('a', () => Promise.reject(new Error('down')))).rejects.toThrow('down');
    expect(await recent('a', async () => 3)).toBe(3);
  });

  it('drops the oldest entry when it is full', async () => {
    const recent = createRecent<string>({ maxAge: 100, maxCount: 2 });
    for (const key of ['a', 'b', 'c']) {
      await recent(key, async () => `first ${key}`);
    }
    expect(await recent('c', async () => 'again')).toBe('first c');
    expect(await recent('b', async () => 'again')).toBe('first b');
    expect(await recent('a', async () => 'again')).toBe('again');
  });
});
