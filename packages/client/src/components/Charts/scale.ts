/** Rounds a maximum up to a step a reader can add up in their head (1, 2, 2.5 or 5 x 10^n). */
export function niceMaximum(value: number): number {
  if (value <= 0) {
    return 1;
  }
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const step = [1, 2, 2.5, 5, 10].find((candidate) => candidate * magnitude >= value) ?? 10;
  return step * magnitude;
}

const tagCharacter = 7;
const tagGap = 6;

export function fittingTags(tags: Array<string | null>, column: number): Set<number> {
  const fitting = new Set<number>();
  let edge = Number.POSITIVE_INFINITY;
  for (let index = tags.length - 1; index >= 0; index -= 1) {
    const tag = tags[index];
    if (!tag) {
      continue;
    }
    const half = column > 0 ? (tag.length * tagCharacter) / 2 : 0;
    if (index * column + half > edge) {
      continue;
    }
    fitting.add(index);
    edge = column > 0 ? index * column - half - tagGap : edge;
  }
  return fitting;
}

/** Static class lookups: Tailwind cannot see an interpolated `bg-series-${n}`. */
export const seriesFill = [
  'bg-series-1',
  'bg-series-2',
  'bg-series-3',
  'bg-series-4',
  'bg-series-5',
  'bg-series-6',
  'bg-series-7',
  'bg-series-8',
] as const;

export const seriesStroke = [
  'stroke-series-1',
  'stroke-series-2',
  'stroke-series-3',
  'stroke-series-4',
  'stroke-series-5',
  'stroke-series-6',
  'stroke-series-7',
  'stroke-series-8',
] as const;

export const slot = (index: number): number => ((index % 8) + 8) % 8;
