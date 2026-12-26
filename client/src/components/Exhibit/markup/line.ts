/** Pixels from the first point of a mark, so that a mark that moves keeps its look. */
export type Px = readonly [number, number];

const TURN = Math.PI * 2;

const fix = (value: number): string => value.toFixed(1);
export const at = ([x, y]: Px): string => `${fix(x)} ${fix(y)}`;
export const mix = (a: Px, b: Px, part: number): Px => [
  a[0] + (b[0] - a[0]) * part,
  a[1] + (b[1] - a[1]) * part,
];
export const far = (a: Px, b: Px): number => Math.hypot(b[0] - a[0], b[1] - a[1]);
export const turnOf = (a: Px, b: Px): number => Math.atan2(b[1] - a[1], b[0] - a[0]);
export const step = ([x, y]: Px, turn: number, by: number): Px => [
  x + Math.cos(turn) * by,
  y + Math.sin(turn) * by,
];
/** A turn between two directions, the short way round. */
export const bend = (a: number, b: number): number =>
  Math.abs(((b - a + TURN * 1.5) % TURN) - TURN / 2);
export const ease = (part: number): number =>
  Math.sin((Math.min(1, Math.max(0, part)) * Math.PI) / 2);

/** Between two longer straight parts. In a small loop the parts are short. */
const isCorner = (a: Px, b: Px, c: Px): boolean =>
  Math.min(far(a, b), far(b, c)) > 13 && bend(turnOf(a, b), turnOf(b, c)) > 0.8;

/**
 * The line through all of the points (a centripetal Catmull-Rom spline), as points that are about
 * `gap` apart. It goes through every point, however few are left of a line, so the line does not
 * move when the ones in between are left out.
 */
export function trace(points: readonly Px[], gap: number): Px[] {
  const own = points.filter((point, i) => i === 0 || far(point, points[i - 1]) > 0.5);
  const last = own.length - 1;
  if (last < 1) {
    return [points[0], step(points[0], 0, 0.1)];
  }
  const line: Px[] = [own[0]];
  for (let i = 0; i < last; i++) {
    const [b, c] = [own[i], own[i + 1]];
    const before = own[i - 1];
    const after = own[i + 2];
    const a = before && !isCorner(before, b, c) ? before : mix(b, c, -1);
    const d = after && !isCorner(b, c, after) ? after : mix(b, c, 2);
    const t1 = Math.sqrt(far(a, b));
    const t2 = t1 + Math.sqrt(far(b, c));
    const t3 = t2 + Math.sqrt(far(c, d));
    const count = Math.max(1, Math.round(far(b, c) / gap));
    for (let k = 1; k <= count; k++) {
      const t = t1 + ((t2 - t1) * k) / count;
      const ab = mix(a, b, t / t1);
      const bc = mix(b, c, (t - t1) / (t2 - t1));
      const cd = mix(c, d, (t - t2) / (t3 - t2));
      line.push(mix(mix(ab, bc, t / t2), mix(bc, cd, (t - t1) / (t3 - t1)), (t - t1) / (t2 - t1)));
    }
  }
  return line;
}

/** How far along the line each point is. */
export function ways(line: readonly Px[]): number[] {
  const way = [0];
  for (let i = 1; i < line.length; i++) {
    way.push(way[i - 1] + far(line[i - 1], line[i]));
  }
  return way;
}

/** Bends a straight line to one side, as an arm does. */
export function bow(from: Px, to: Px, part: number, most: number): Px {
  const by = Math.min(most, far(from, to) * part) * (to[0] < from[0] ? -1 : 1);
  return step(mix(from, to, 0.5), turnOf(from, to) - Math.PI / 2, by);
}

/** Points on a line with one bend. */
export function arc(from: Px, over: Px, to: Px, gap: number): Px[] {
  const count = Math.max(4, Math.round((far(from, over) + far(over, to)) / gap));
  return Array.from({ length: count + 1 }, (_, i) => {
    const part = i / count;
    return mix(mix(from, over, part), mix(over, to, part), part);
  });
}

/** Closed around both sides of a line, which is as wide as `widths` says, with round ends. */
export function hull(line: readonly Px[], widths: readonly number[]): string {
  const last = line.length - 1;
  const turns = line.map((_, i) => turnOf(line[Math.max(0, i - 1)], line[Math.min(last, i + 1)]));
  const side = (way: 1 | -1): Px[] =>
    line.map((point, i) => step(point, turns[i] + (Math.PI / 2) * way, widths[i] / 2));
  const cap = (i: number, way: 1 | -1): Px[] =>
    [-0.25, 0, 0.25].map((part) =>
      step(line[i], turns[i] + (way < 0 ? Math.PI : 0) - part * Math.PI, widths[i] / 1.9),
    );
  const ring = [...side(1), ...cap(last, 1), ...side(-1).reverse(), ...cap(0, -1)];
  const bends = ring.map((point, i) => {
    const next = ring[(i + 1) % ring.length];
    return `Q${at(point)} ${at(mix(point, next, 0.5))}`;
  });
  return `M${at(mix(ring[ring.length - 1], ring[0], 0.5))}${bends.join('')}Z`;
}
