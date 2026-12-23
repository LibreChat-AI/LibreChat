import { parseLive, readCalls, writeCalls } from './declare';

const sales = {
  server: 'warehouse',
  tool: 'run_report',
  arguments: { report: 'sales_by_week', limit: 200 },
  params: {
    region: { type: 'enum', values: ['EU', 'US'] },
    from: { type: 'date', min: '2026-01-01', max: '2026-12-31' },
  },
};
const read = (call: object) => parseLive({ calls: { sales: { ...sales, ...call } } });

/** What the author of a refused declaration is told. */
function refusal(input: unknown): string {
  const parsed = parseLive(input);
  if (parsed.ok) {
    throw new Error('Expected a refusal');
  }
  expect(parsed.error.code).toBe('invalid_live');
  return parsed.error.errors.map(({ message }) => message).join('\n');
}
const refusalOf = (call: object): string => refusal({ calls: { sales: { ...sales, ...call } } });

describe('parseLive', () => {
  it('reads calls, and adds what may be left out', () => {
    expect(read({ refresh: 300 })).toEqual({
      ok: true,
      value: { calls: { sales: { ...sales, refresh: 300 } } },
    });
    expect(parseLive({ calls: { all: { server: 'a', tool: 'b' } } })).toEqual({
      ok: true,
      value: { calls: { all: { server: 'a', tool: 'b', arguments: {}, params: {} } } },
    });
  });

  it('takes no free text, and nothing that it does not know', () => {
    expect(refusalOf({ params: { query: { type: 'string' } } })).toContain(
      'live.calls.sales.params.query',
    );
    expect(
      refusalOf({ params: { region: { type: 'enum', values: ['EU'], free: true } } }),
    ).toContain('live.calls.sales.params.region');
    expect(refusalOf({ confirm: false })).toContain('live.calls.sales');
    expect(refusal({ calls: { sales }, network: ['example.com'] })).toContain('live');
  });

  it.each([
    ['no declaration', null],
    ['no calls', { calls: {} }],
    ['a name that a page could not write', { calls: { 'a b': sales } }],
    [
      'more than ten calls',
      { calls: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`call${i}`, sales])) },
    ],
  ])('refuses %s', (_name, input) => {
    expect(refusal(input)).not.toBe('');
  });

  it('refuses a parameter that is a fixed argument as well, however that is called', () => {
    expect(refusalOf({ arguments: { region: 'EU' } })).toContain('params.region');
    const inherited = { constructor: { type: 'boolean' } };
    expect(read({ params: inherited }).ok).toBe(true);
  });

  it('counts whole days, and only days that exist', () => {
    const from = (min: string, max: string) => ({ params: { from: { type: 'date', min, max } } });
    expect(read(from('2026-02-28', '2026-02-28')).ok).toBe(true);
    expect(refusalOf(from('2026-02-30', '2026-03-01'))).toContain('must be a day');
    expect(refusalOf(from('2026-1-1', '2026-03-01'))).toContain('must be a day');
    expect(refusalOf(from('2026-03-02', '2026-03-01'))).toContain('ends before it begins');
  });

  it('allows as many combinations as consent was thought out for, and not one more', () => {
    const whole = (max: number) => ({ type: 'integer', min: 0, max });
    expect(read({ params: { a: whole(2 ** 31 - 1), b: { type: 'boolean' } } }).ok).toBe(true);
    expect(refusalOf({ params: { a: whole(2 ** 31), b: { type: 'boolean' } } })).toContain(
      'too many combinations',
    );
    const flag = { type: 'boolean' };
    expect(refusalOf({ params: { a: flag, b: flag, c: flag, d: flag, e: flag } })).toContain(
      'at most 4 parameters',
    );
  });

  it('keeps what a person has to read short, counted in bytes', () => {
    expect(read({ arguments: { sql: 'a'.repeat(2_000) } }).ok).toBe(true);
    expect(refusalOf({ arguments: { sql: 'é'.repeat(1_100) } })).toContain('2048 bytes');
    const values = Array.from({ length: 50 }, (_, i) => `${i}`.padEnd(50));
    expect(refusalOf({ params: { region: { type: 'enum', values } } })).toContain('2048 bytes');
  });

  it('reports at most ten problems, and none at length', () => {
    const wrong = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`p${i}`, { type: 'x'.repeat(500) }]),
    );
    const parsed = read({ params: wrong });
    const messages = parsed.ok ? [] : parsed.error.errors.map(({ message }) => message);
    expect(messages).toHaveLength(10);
    expect(Math.max(...messages.map(({ length }) => length))).toBeLessThanOrEqual(200);
  });
});

it('stores names that a database field could not hold', () => {
  const live = parseLive({
    calls: { all: { server: 'a', tool: 'b', arguments: { 'filter.$gt': { $in: [1] } } } },
  });
  if (!live.ok) {
    throw new Error('Expected calls');
  }
  expect(readCalls(writeCalls(live.value))).toEqual(live.value);
});
