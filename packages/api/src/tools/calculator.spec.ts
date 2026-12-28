import { BoundedCalculator } from './calculator';

const calculator = new BoundedCalculator();

it.each([
  ['2 + 3 * 4', '14'],
  ['-2^2 + sqrt(81)', '5'],
  ['2^3^2', '512'],
  ['2 cos(pi)', '-2'],
  ['1.5e2 / 3', '50'],
  ['10000000000000000 mod 3', '1'],
  ['-5 mod 3', '1'],
  ['5 mod -3', '-1'],
])('evaluates the scalar expression %s', async (expression, expected) => {
  await expect(calculator.invoke({ input: expression })).resolves.toBe(expected);
});

it.each([
  'sqrt.constructor(1)',
  'evaluate(1)',
  'createUnit(1)',
  'x = 2',
  '[1, 2]',
  '1:1000000000',
  '1 / 0',
  '1+'.repeat(256) + '1',
])('rejects expressions outside the scalar calculator grammar', async (expression) => {
  await expect(calculator.invoke({ input: expression })).resolves.toBe(
    "I don't know how to do that.",
  );
});
