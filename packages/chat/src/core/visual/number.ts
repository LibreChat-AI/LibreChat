const CURRENCY = /^[$€£¥₹₩]$/;

/** `12` as `$12`, `12%` or `12 GB`, in the reader's own number format. */
export function formatNumber(value: number, unit = '', decimals?: number): string {
  if (!Number.isFinite(value)) {
    return '–';
  }
  const text = Math.abs(value).toLocaleString(
    undefined,
    decimals === undefined
      ? { maximumFractionDigits: Math.abs(value) < 10 ? 2 : 1 }
      : { minimumFractionDigits: decimals, maximumFractionDigits: decimals },
  );
  const sign = value < 0 && Number(value.toFixed(decimals ?? 2)) !== 0 ? '−' : '';
  if (CURRENCY.test(unit)) {
    return `${sign}${unit}${text}`;
  }
  if (!unit) {
    return `${sign}${text}`;
  }
  return unit === '%' ? `${sign}${text}%` : `${sign}${text} ${unit}`;
}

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
  const text = formatNumber(value / size, CURRENCY.test(unit) ? unit : '');
  return `${text}${letter}${unit === '%' ? '%' : ''}`;
}
