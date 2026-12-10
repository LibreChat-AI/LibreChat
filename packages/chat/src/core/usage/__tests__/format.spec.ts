import { formatCost, formatTokens, formatBalanceAmount } from '../format';

describe('formatTokens', () => {
  it('renders malformed token counts as a bounded zero', () => {
    expect(formatTokens(Number.NaN)).toBe('0');
    expect(formatTokens(Number.POSITIVE_INFINITY)).toBe('0');
    expect(formatTokens(-10)).toBe('0');
  });

  it('uses compact notation without a trailing .0', () => {
    const compact = new Intl.NumberFormat(undefined, {
      notation: 'compact',
      maximumFractionDigits: 1,
    });
    expect(formatTokens(950)).toBe(compact.format(950));
    expect(formatTokens(32_000)).toBe(compact.format(32_000));
    expect(formatTokens(32_000)).not.toMatch(/\.0/);
    expect(formatTokens(1_250)).toBe(compact.format(1_250));
  });
});

describe('formatCost', () => {
  it('formats across magnitude bands (USD default, unchanged)', () => {
    expect(formatCost(0)).toBe('$0.00');
    expect(formatCost(0.004)).toBe('<$0.01');
    expect(formatCost(0.0523)).toBe('$0.0523');
    expect(formatCost(1.234)).toBe('$1.23');
  });

  it('applies the static USD→local rate', () => {
    expect(formatCost(2, { code: 'USD', rate: 0.5 })).toBe('$1.00');
    expect(formatCost(10, { code: 'USD', rate: 0.1 })).toBe('$1.00');
  });

  it('formats in the configured currency', () => {
    const eur = formatCost(5, { code: 'EUR', rate: 1 });
    expect(eur).toContain('€');
    expect(eur).toContain('5');
  });

  it('respects zero-decimal currencies', () => {
    const jpy = formatCost(5, { code: 'JPY', rate: 1 });
    expect(jpy).toContain('¥');
    expect(jpy).not.toContain('.');
  });

  it('falls back to USD on a malformed currency code', () => {
    expect(formatCost(5, { code: 'invalid', rate: 1 })).toBe('$5.00');
  });

  it('drops the rate too when the currency code is unsupported', () => {
    /** A typo in `code` must not leave a converted amount under the $ symbol. */
    expect(formatCost(10, { code: 'EURO', rate: 0.92 })).toBe('$10.00');
  });

  it('rejects well-formed but non-ISO codes that Intl would accept', () => {
    /** `EUU`/`RMB` are 3 letters so Intl does not throw; the ISO-4217 set must
     *  still reject them and fall back to USD (no converted amount, no rate). */
    expect(formatCost(10, { code: 'EUU', rate: 0.92 })).toBe('$10.00');
    expect(formatCost(10, { code: 'RMB', rate: 0.5 })).toBe('$10.00');
  });

  it('uses the currency minor unit for three-decimal currencies', () => {
    /** KWD has 3 fractional digits, so the tiny threshold is 0.001, not 0.01. */
    const small = formatCost(0.005, { code: 'KWD', rate: 1 });
    expect(small).toContain('0.005');
    expect(small).not.toContain('<');
    expect(formatCost(0.0005, { code: 'KWD', rate: 1 })).toContain('0.001');
  });

  it('falls back to rate 1 when rate is not a finite positive number', () => {
    /** Partial admin override (code set before rate) must never render NaN. */
    const eur = formatCost(10, { code: 'EUR', rate: undefined as unknown as number });
    expect(eur).toContain('€');
    expect(eur).toContain('10');
    expect(eur).not.toContain('NaN');
    expect(formatCost(10, { code: 'USD', rate: Number.NaN })).toBe('$10.00');
  });
});

describe('formatBalanceAmount', () => {
  it('formats credits without hiding fractional differences', () => {
    expect(formatBalanceAmount(3_100_000, 'credits')).toBe('3,100,000');
    expect(formatBalanceAmount(100.4, 'credits')).toBe('100.4');
    expect(formatBalanceAmount(100.3, 'credits')).toBe('100.3');
    expect(formatBalanceAmount(12_480.656, 'credits')).toBe('12,480.66');
  });

  it('shortens only the amounts too long for a tight spot, keeping zero, fractions and the sign', () => {
    const tight = { compact: true };
    expect(formatBalanceAmount(98_137_433_291.42, 'credits')).toBe('98,137,433,291.42');
    expect(formatBalanceAmount(98_137_433_291.42, 'credits', undefined, tight)).toBe('98.1B');
    expect(formatBalanceAmount(-98_137_433_291.42, 'credits', undefined, tight)).toBe('-98.1B');
    for (const credits of [0, -1_500.5, 100.456, 999_999_999.99]) {
      expect(formatBalanceAmount(credits, 'credits', undefined, tight)).toBe(
        formatBalanceAmount(credits, 'credits'),
      );
    }
  });

  it('converts credits to money at one million credits per dollar', () => {
    expect(formatBalanceAmount(3_100_000, 'currency')).toBe('$3.10');
    expect(formatBalanceAmount(5_000_000, 'currency', { code: 'EUR', rate: 0.5 })).toBe('€2.50');
  });
});
