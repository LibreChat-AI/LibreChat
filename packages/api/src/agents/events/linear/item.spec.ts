import { isUuid, itemKey, parseItemKey } from './item';

const ID = '539068e2-ae88-4d09-bd75-22eb4a59612f';

describe('Linear item keys', () => {
  it('writes an issue and a session in the accepted stored form', () => {
    expect(itemKey({ provider: 'linear', kind: 'issue', id: ID })).toBe(`linear:issue:${ID}`);
    expect(itemKey({ provider: 'linear', kind: 'session', id: ID })).toBe(`linear:session:${ID}`);
  });

  it('writes one key for an id spelled in either case', () => {
    expect(itemKey({ provider: 'linear', kind: 'issue', id: ID.toUpperCase() })).toBe(
      `linear:issue:${ID}`,
    );
  });

  it('reads back exactly what it writes', () => {
    for (const kind of ['issue', 'session'] as const) {
      const item = { provider: 'linear' as const, kind, id: ID };
      expect(parseItemKey(itemKey(item))).toEqual(item);
    }
  });

  it('throws for an id that would not read back, such as an identifier', () => {
    for (const id of ['ENG-123', '', `${ID}0`, ID.replace(/-/g, '')]) {
      expect(() => itemKey({ provider: 'linear', kind: 'issue', id })).toThrow(RangeError);
    }
    const kind = 'project' as unknown as 'issue';
    expect(() => itemKey({ provider: 'linear', kind, id: ID })).toThrow(RangeError);
  });

  it('reads nothing that is not a key it writes', () => {
    for (const key of [
      `linear:issue:${ID.toUpperCase()}`,
      `linear:project:${ID}`,
      `github:pr:1#2`,
      `linear:issue:${ID}\n`,
      ` linear:issue:${ID}`,
      `linear:issue:${ID}:extra`,
      'linear:issue:ENG-123',
      '',
    ]) {
      expect(parseItemKey(key)).toBeNull();
    }
  });

  it('knows a UUID from other text', () => {
    expect(isUuid(ID)).toBe(true);
    expect(isUuid(ID.toUpperCase())).toBe(true);
    for (const value of [null, 7, 'ENG-123', `${ID} `, `{${ID}}`]) {
      expect(isUuid(value)).toBe(false);
    }
  });
});
