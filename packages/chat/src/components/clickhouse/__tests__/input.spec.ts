import { parseInput, safeString } from '../input';

describe('safeString', () => {
  it('reads primitives and plain objects as String() does', () => {
    expect(safeString(42)).toBe('42');
    expect(safeString('hi')).toBe('hi');
    expect(safeString(null)).toBe('null');
    expect(safeString({ a: 1 })).toBe('[object Object]');
  });

  it('does not throw when an object shadows toString and valueOf', () => {
    expect(safeString({ toString: 'x', valueOf: 'y' })).toBe('{"toString":"x","valueOf":"y"}');
  });

  it('does not throw on an object without a prototype', () => {
    expect(safeString(Object.assign(Object.create(null), { k: 'v' }))).toBe('{"k":"v"}');
  });
});

describe('parseInput', () => {
  it('tells the query from the other arguments', () => {
    expect(parseInput('{"query":"SELECT 1","serviceId":"abc"}')).toEqual({
      query: 'SELECT 1',
      params: { serviceId: 'abc' },
    });
  });

  it('reads `sql` as the query too', () => {
    expect(parseInput('{"sql":"SELECT 2"}').query).toBe('SELECT 2');
  });

  it('keeps an object argument that shadows toString', () => {
    const { query, params } = parseInput(
      '{"query":"SELECT 1","opts":{"toString":"x","valueOf":"y"}}',
    );
    expect(query).toBe('SELECT 1');
    expect(params.opts).toBe('{"toString":"x","valueOf":"y"}');
  });

  it.each(['not json', '{"query":"SELECT', 'null', '7'])('finds nothing in %s', (raw) => {
    expect(parseInput(raw)).toEqual({ params: {} });
  });

  it('takes no query from an argument that is not text', () => {
    expect(parseInput('{"query":{"match":"all"}}')).toEqual({
      query: undefined,
      params: { query: '[object Object]' },
    });
  });
});
