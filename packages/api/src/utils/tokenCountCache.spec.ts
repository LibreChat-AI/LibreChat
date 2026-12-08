import { cacheTokenCounts } from './tokenCountCache';

describe('cacheTokenCounts', () => {
  it('counts repeated history only once without changing per-step totals', () => {
    const raw = jest.fn((text: string) => text.length);
    const count = cacheTokenCounts(raw);
    const history: string[] = [];
    for (let step = 0; step < 24; step++) {
      history.push(`${step}:${'tool result '.repeat(2048)}`);
      const rebuilt = history.map((text) => JSON.parse(JSON.stringify(text)) as string);
      expect(rebuilt.reduce((total, text) => total + count(text), 0)).toBe(
        history.reduce((total, text) => total + text.length, 0),
      );
    }
    expect(raw).toHaveBeenCalledTimes(24);
  });

  it('does not retain failed counts or share values across counters', () => {
    const raw = jest
      .fn(() => 13)
      .mockImplementationOnce(() => {
        throw new Error('not counted');
      });
    const count = cacheTokenCounts(raw);
    expect(() => count('text')).toThrow('not counted');
    expect(count('text')).toBe(13);
    expect(count('text')).toBe(13);
    expect(raw).toHaveBeenCalledTimes(2);
    expect(cacheTokenCounts(() => 5)('text')).toBe(5);
  });

  it('honors custom limits and can disable caching', () => {
    const raw = jest.fn((text: string) => text.length);
    expect(cacheTokenCounts(raw, { maxEntries: 0 })).toBe(raw);
    expect(cacheTokenCounts(raw, { maxCodeUnits: 0 })).toBe(raw);
    const count = cacheTokenCounts(raw, { maxEntries: 1, maxCodeUnits: 8 });
    count('aa');
    count('aa');
    count('bb');
    count('aa');
    expect(raw.mock.calls).toEqual([['aa'], ['bb'], ['aa']]);
  });

  it('evicts old entries under byte and item pressure and bypasses oversized text', () => {
    const raw = jest.fn((text: string) => text.length);
    const count = cacheTokenCounts(raw);
    count('old');
    for (let i = 0; i < 512; i++) count(String(i));
    count('old');
    const large = 'a'.repeat(4 * 1024 * 1024);
    count(large);
    count('old');
    const oversized = `${large}a`;
    count(oversized);
    count(oversized);
    expect(raw.mock.calls.filter(([text]) => text === 'old')).toHaveLength(3);
    expect(raw.mock.calls.filter(([text]) => text === oversized)).toHaveLength(2);
  });
});
