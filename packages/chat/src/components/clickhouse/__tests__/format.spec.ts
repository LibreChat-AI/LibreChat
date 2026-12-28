import {
  formatJson,
  formatBytes,
  formatValue,
  getRowLabel,
  formatCredits,
  formatElapsed,
} from '../format';

const labels = { yes: 'Yes', no: 'No' };

describe('formatJson', () => {
  it('indents JSON and leaves other text as it is', () => {
    expect(formatJson('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(formatJson('not json')).toBe('not json');
  });
});

describe('formatElapsed', () => {
  it.each([
    [0.0005, '500µs'],
    [0.15, '150.0ms'],
    [2.5, '2.500s'],
  ])('writes %s seconds as %s', (seconds, text) => {
    expect(formatElapsed(seconds)).toBe(text);
  });
});

describe('formatBytes', () => {
  it.each([
    [1536, '1.50 KiB'],
    [1572864, '1.50 MiB'],
    [1610612736, '1.50 GiB'],
  ])('writes %s bytes as %s', (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text);
  });
});

describe('formatCredits', () => {
  it('writes zero, tiny, normal and negative amounts', () => {
    expect(formatCredits(0)).toBe('0 CHC');
    expect(formatCredits(0.0001)).toBe('<0.001 CHC');
    expect(formatCredits(10.5)).toMatch(/10.500 CHC/);
    expect(formatCredits(-5)).toMatch(/-5.000 CHC/);
  });
});

describe('formatValue', () => {
  it('writes a missing value as a dash', () => {
    expect(formatValue(null, labels)).toBe('—');
    expect(formatValue(undefined, labels)).toBe('—');
  });

  it('writes a boolean in the words it is given', () => {
    expect(formatValue(true, { yes: 'Oui', no: 'Non' })).toBe('Oui');
    expect(formatValue(false, { yes: 'Oui', no: 'Non' })).toBe('Non');
  });

  it('writes numbers and times for the reader', () => {
    expect(formatValue(1000, labels)).toMatch(/1.?000/);
    expect(formatValue('2026-06-15T12:00:00Z', labels)).toContain('2026');
  });

  it('keeps the fraction of a second, which tells two events apart', () => {
    const first = formatValue('2026-06-15T12:00:00.000001Z', labels);
    const last = formatValue('2026-06-15T12:00:00.999999Z', labels);
    expect(first).toContain('00.000001');
    expect(last).toContain('00.999999');
    expect(first.replace('.000001', '')).toBe(formatValue('2026-06-15T12:00:00Z', labels));
  });

  it('leaves out a fraction of zero and keeps text that is no real time', () => {
    const whole = formatValue('2026-06-15T12:00:00Z', labels);
    expect(formatValue('2026-06-15T12:00:00.000Z', labels)).toBe(whole);
    expect(formatValue('2026-99-15T12:00:00Z', labels)).toBe('2026-99-15T12:00:00Z');
  });

  it('keeps every digit of a number', () => {
    expect(formatValue(0.00001, labels)).toMatch(/^0.00001$/);
    expect(formatValue(1.123456789, labels)).toMatch(/^1.123456789$/);
    expect(formatValue(0.1, labels)).toMatch(/^0.1$/);
    expect(formatValue(1.5e-9, labels)).toBe('1.5e-9');
    expect(formatValue(1234.5, labels)).toMatch(/^1.?234.5$/);
  });

  it('keeps signs, precision and exponent notation across a batch of cells', () => {
    for (const value of [-0, 0, 1234567.890123, 0.0000012345678901234567, 1e20]) {
      expect(formatValue(value, labels)).toBe(
        value.toLocaleString(undefined, { maximumFractionDigits: 20 }),
      );
    }
    expect(formatValue(1e-7, labels)).toBe('1e-7');
    expect(formatValue(1e21, labels)).toBe('1e+21');
  });

  it('keeps text and writes an object as JSON, whatever its keys are', () => {
    expect(formatValue('hello', labels)).toBe('hello');
    expect(formatValue({ a: 1 }, labels)).toBe('{"a":1}');
    expect(formatValue({ toString: 'x' }, labels)).toBe('{"toString":"x"}');
  });
});

describe('getRowLabel', () => {
  it('takes the name first, then the id, and nothing when a row has neither', () => {
    expect(getRowLabel({ name: 'Test', id: 'abc' })).toBe('Test');
    expect(getRowLabel({ id: 'abc' })).toBe('abc');
    expect(getRowLabel({ foo: 123 })).toBeUndefined();
  });
});
