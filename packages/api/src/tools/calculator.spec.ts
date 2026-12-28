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
  ['max(3, 5)', '5'],
  ['min(8, 3 + 2, -1)', '-1'],
  ['5!', '120'],
  ['0!', '1'],
  ['20% * 50', '10'],
  ['50 + 20%', '60'],
  ['round(3.14159, 2)', '3.14'],
  ['round(1.005, 2)', '1.01'],
  ['round(2.5)', '3'],
  ['round(-2.5)', '-3'],
  ['log(8, 2)', '3'],
  ['log2(8)', '3'],
  ['cbrt(-8)', '-2'],
  ['fix(-2.7)', '-2'],
  ['sign(-3)', '-1'],
  ['pow(2, 10)', '1024'],
  ['mod(-1, 3)', '2'],
  ['factorial(5)', '120'],
  ['sum(1, 2, 3.5)', '6.5'],
  ['mean(1, 2, 6)', '3'],
  ['12.5 + '.repeat(400) + '0', '5000'],
  ['('.repeat(70) + '100' + ' + 0%)'.repeat(70), '100'],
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
  'max()',
  'max([1, 2])',
  'max.constructor(1)',
  '(-1)!',
  '1.5!',
  '171!',
  '(10^100)!',
  'round(1, 2, 3)',
  'round(1.234, 1.5)',
  'round(1.234, 16)',
  'log(8, 1)',
  'log(-8, 2)',
  'sum()',
  'sum([1, 2])',
  '('.repeat(4096),
  '1+'.repeat(2048) + '1',
])('rejects expressions outside the scalar calculator grammar', async (expression) => {
  await expect(calculator.invoke({ input: expression })).resolves.toBe(
    "I don't know how to do that.",
  );
});
