import { compact, currency, exact, percent } from './format';

describe('Insights number formatting', () => {
  it('keeps styles and precision distinct across locale changes', () => {
    for (const locale of ['en-US', 'it-IT', 'ar-EG', 'en-US']) {
      const value = 12345.6789;
      expect(exact(value, locale)).toBe(new Intl.NumberFormat(locale).format(value));
      expect(compact(value, locale)).toBe(
        new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(
          value,
        ),
      );
      for (const amount of [9.99, 10, -12.34]) {
        expect(currency(amount, locale)).toBe(
          new Intl.NumberFormat(locale, {
            style: 'currency',
            currency: 'USD',
            maximumFractionDigits: amount < 10 ? 2 : 0,
          }).format(amount),
        );
      }
      for (const digits of [0, 1, 3, 0]) {
        expect(percent(0.12345, locale, digits)).toBe(
          new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: digits }).format(
            0.12345,
          ),
        );
      }
    }
  });

  it('rejects invalid options without disrupting subsequent calls', () => {
    const expected = percent(0.123, 'en-US');
    expect(() => percent(0.123, 'en_US')).toThrow(RangeError);
    expect(() => percent(0.123, 'en-US', -1)).toThrow(RangeError);
    expect(percent(0.123, 'en-US')).toBe(expected);
  });
});
