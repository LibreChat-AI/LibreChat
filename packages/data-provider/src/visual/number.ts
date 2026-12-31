/** The most `toLocaleString` takes everywhere, and more than a number holds. */
const EXACT = 20;
const CURRENCY = /^[$€£¥₹₩]$/;

/** `12` as `$12`, `12%` or `12 GB`, in the reader's own number format, with every digit it has
 *  unless `decimals` says how many. */
export function formatNumber(value: number, unit = '', decimals?: number): string {
  if (!Number.isFinite(value)) {
    return '–';
  }
  const text = Math.abs(value).toLocaleString(
    undefined,
    decimals === undefined
      ? { maximumFractionDigits: EXACT }
      : { minimumFractionDigits: decimals, maximumFractionDigits: decimals },
  );
  const sign = value < 0 && Number(value.toFixed(decimals ?? EXACT)) !== 0 ? '−' : '';
  if (CURRENCY.test(unit)) {
    return `${sign}${unit}${text}`;
  }
  if (!unit) {
    return `${sign}${text}`;
  }
  return unit === '%' ? `${sign}${text}%` : `${sign}${text} ${unit}`;
}

/** The same for what a formula gives, whose digits mean nothing past the first few. */
export const formatResult = (value: number, unit?: string, decimals?: number): string =>
  decimals === undefined
    ? formatNumber(Number(value.toFixed(Math.abs(value) < 10 ? 2 : 1)), unit)
    : formatNumber(value, unit, decimals);

const SCALES = [
  { from: 1e9, size: 1e9, letter: 'B' },
  { from: 1e6, size: 1e6, letter: 'M' },
  { from: 1e4, size: 1e3, letter: 'K' },
];

/** The same with few characters, for an axis. */
export function formatTick(value: number, unit = ''): string {
  const { size, letter } = SCALES.find(({ from }) => Math.abs(value) >= from) ?? {
    size: 1,
    letter: '',
  };
  /** Steps are round numbers, but adding them up leaves digits far behind the point. */
  const round = Number((value / size).toPrecision(6));
  const text = formatNumber(round, CURRENCY.test(unit) ? unit : '');
  return `${text}${letter}${unit === '%' ? '%' : ''}`;
}
