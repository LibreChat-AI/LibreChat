import { MAX_FORMULA_LENGTH, readFormula } from './formula';

const work = (text: string, scope: Record<string, number> = {}) =>
  readFormula(text, Object.keys(scope))?.(scope);

describe('readFormula', () => {
  it.each([
    ['1 + 2 * 3', 7],
    ['(1 + 2) * 3', 9],
    ['10 - 4 - 3', 3],
    ['2 ^ 3 ^ 2', 512],
    ['2 ** 3', 8],
    ['-2 ^ 2', -4],
    ['2 ^ -1', 0.5],
    ['7 % 4', 3],
    ['.5 + 1e2', 100.5],
    ['3 > 2', 1],
    ['3 <= 2', 0],
    ['if(1 == 2, 10, 20)', 20],
    ['if(2 = 2, 10, 20)', 10],
    ['if(1 = 2, 10, 20)', 20],
    ['(1 = 1) + 1', 2],
    ['round(2.345, 2)', 2.35],
    ['min(4, 2, 8) + max(1, 3)', 5],
    ['floor(2.9) + ceil(2.1) + abs(-1) + sqrt(9)', 9],
    ['round(pi, 2)', 3.14],
  ])('works out %s', (text, result) => {
    expect(work(text)).toBeCloseTo(result, 10);
  });

  it('uses the values of the inputs, also where one is named like a function', () => {
    expect(work('monthly * years * 12', { monthly: 300, years: 15 })).toBe(54000);
    expect(work('max * 2', { max: 4 })).toBe(8);
  });

  it.each([
    '',
    'price * 2',
    'alert(1)',
    'constructor',
    '__proto__',
    'x.constructor',
    'x["y"]',
    '`1`',
    '1; 2',
    '1 +',
    '(1',
    '1 2',
    'min()',
    'min(1',
    'x = 2',
    'x = x * 2',
    'if(1 = = 1, 2, 3)',
    '1 < 2 < 3',
  ])('refuses %j', (text) => {
    expect(readFormula(text, ['x'])).toBeNull();
  });

  it('refuses one that is too long or too deep, without running out of stack', () => {
    expect(readFormula(`1${'+1'.repeat(MAX_FORMULA_LENGTH / 2)}`, [])).toBeNull();
    expect(readFormula('('.repeat(150) + '1' + ')'.repeat(150), [])).toBeNull();
    expect(readFormula('-'.repeat(300) + '1', [])).toBeNull();
  });
});
