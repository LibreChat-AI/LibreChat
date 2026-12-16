export function compact(value: number, locale: string) {
  return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(
    value,
  );
}

export function exact(value: number, locale: string) {
  return new Intl.NumberFormat(locale).format(value);
}

export function currency(value: number, locale: string, digits = 2) {
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: value < 10 ? digits : 0,
  }).format(value);
}

export function exactCurrency(value: number, locale: string) {
  const places = [0, 1, 2, 3, 4, 5, 6, 7, 8].find((digits) => {
    const scaled = value * 10 ** digits;
    return Math.abs(scaled - Math.round(scaled)) <= 1e-9 * Math.abs(scaled);
  });
  const digits = places === 0 ? 0 : Math.max(2, places ?? 8);
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
}

export function preciseCurrency(value: number, locale: string) {
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: currencyDigits(value),
  }).format(value);
}

export function currencyDigits(largest: number): number {
  if (largest <= 0) {
    return 2;
  }
  return Math.min(8, Math.max(2, 1 + Math.ceil(-Math.log10(largest))));
}

export function percent(value: number, locale: string) {
  return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(
    value,
  );
}

/** The change against the previous period, or `null` when there is nothing to compare with. */
export function change(current: number, previous: number): number | null {
  if (previous <= 0) {
    return null;
  }
  return (current - previous) / previous;
}

const bucketPattern = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}))?$/;

/** A bucket key (`2026-12-08` or `2026-12-08T14`) as the local instant it starts at, or `null`
 *  for a key that names no real date. */
export function bucketDate(key: string): Date | null {
  const match = bucketPattern.exec(key);
  if (!match) {
    return null;
  }
  const [year, month, day, hour] = match.slice(1).map(Number);
  const date = new Date(year, month - 1, day, Number.isNaN(hour) ? 0 : hour);
  return date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}

/** A bucket key in a reader's words, or the key itself when it names no real date. */
export function bucketLabel(key: string, formatter: Intl.DateTimeFormat): string {
  const date = bucketDate(key);
  return date ? formatter.format(date) : key;
}
