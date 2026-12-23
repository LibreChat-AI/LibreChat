import type { TLiveCall } from 'librechat-data-provider';
import { buildArguments } from './arguments';

const call: Pick<TLiveCall, 'arguments' | 'params'> = {
  arguments: { report: 'sales', limit: 200 },
  params: {
    region: { type: 'enum', values: ['EU', 1] },
    from: { type: 'date', min: '2026-01-01', max: '2026-12-31' },
    page: { type: 'integer', min: 1, max: 5 },
    all: { type: 'boolean' },
  },
};
const values = { region: 'EU', from: '2026-11-01', page: 5, all: false };

it('puts the values of the page beside the fixed arguments', () => {
  expect(buildArguments(call, values)).toEqual({ report: 'sales', limit: 200, ...values });
  expect(buildArguments({ arguments: { a: 1 }, params: {} }, {})).toEqual({ a: 1 });
});

it.each([
  ['a value that is not listed', { region: 'UK' }],
  ['a listed number as text', { region: '1' }],
  ['a day that does not exist', { from: '2026-02-30' }],
  ['a day outside of the range', { from: '2027-01-01' }],
  ['a time', { from: '2026-11-01T00:00:00Z' }],
  ['a number outside of the range', { page: 6 }],
  ['a fraction', { page: 1.5 }],
  ['a number as text', { page: '1' }],
  ['a list', { page: [1] }],
  ['no number', { page: Number.NaN }],
  ['text for a yes or no', { all: 'false' }],
  ['nothing', { all: undefined }],
  ['a parameter that is not declared', { other: 1 }],
  ['a fixed argument', { limit: 9_000 }],
])('refuses %s', (_name, change) => {
  expect(buildArguments(call, { ...values, ...change })).toBeNull();
});

it('refuses when a parameter is missing, or stands in for another', () => {
  const { all: _all, ...fewer } = values;
  expect(buildArguments(call, fewer)).toBeNull();
  expect(buildArguments(call, { ...fewer, limit: 1 })).toBeNull();
});

it('takes names that objects have of their own for what they are', () => {
  const values = JSON.parse('{"__proto__": true}');
  expect(buildArguments({ arguments: {}, params: {} }, values)).toBeNull();
  const odd = { arguments: {}, params: { constructor: { type: 'boolean' as const } } };
  expect(buildArguments(odd, {})).toBeNull();
  expect(buildArguments(odd, { constructor: true })).toEqual({ constructor: true });
});
