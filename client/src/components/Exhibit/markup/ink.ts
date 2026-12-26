import type { MarkType } from './model';
import type { Px } from './line';
import { arc, bend, bow, ease, far, hull, step, trace, turnOf, ways } from './line';

const WIDTH = 5.4;
const GAP = 5;
/** The pen is held at this angle, so a stroke down is a little wider than one across. */
const HOLD = 0.5;

/** How wide the ends are, as a part of the rest. */
interface Press {
  from?: number;
  to?: number;
  /** Over how many pixels the pen comes off the page. */
  lift?: number;
}

/**
 * One stroke of a pen. Nothing is known about how fast it was drawn, but a hand is slow in a bend and
 * fast on the way to the next one, so the line is wide there and thin here.
 */
function stroke(line: readonly Px[], { from = 0.55, to = 0.12, lift = 48 }: Press = {}): string {
  const last = line.length - 1;
  const way = ways(line);
  const all = Math.max(1, way[last]);
  /** A finer pen for something small. */
  const wide = WIDTH * (0.68 + 0.32 * Math.min(1, all / 700));
  const raw = line.map((point, i) => {
    const reach = Math.min(3, Math.max(1, Math.min(i, last - i)));
    const before = turnOf(line[Math.max(0, i - reach)], point);
    const after = turnOf(point, line[Math.min(last, i + reach)]);
    const slow = i > 0 && i < last ? Math.min(1, bend(before, after) / 1.1) : 0;
    const held = Math.abs(Math.sin((i < last ? after : before) - HOLD));
    return wide * (0.5 + slow * 0.4 + held * 0.4);
  });
  const widths = raw.map((_, i) => {
    let sum = 0;
    let count = 0;
    for (let k = Math.max(0, i - 6); k <= Math.min(last, i + 6); k++) {
      const share = 7 - Math.abs(k - i);
      sum += raw[k] * share;
      count += share;
    }
    const start = from + (1 - from) * ease(way[i] / Math.min(18, all * 0.25));
    const end = to + (1 - to) * ease((all - way[i]) / Math.min(lift, all * 0.4));
    return Math.max(0.7, (sum / count) * start * end);
  });
  return hull(line, widths);
}

/** Begins and ends on the first edge, beside the number, where the end crosses the beginning. */
function around([x, y]: Px): Px[] {
  const [right, down] = [Math.sign(x) || 1, Math.sign(y) || 1];
  const [width, height] = [Math.abs(x), Math.abs(y)];
  const r = Math.min(9, width / 3, height / 3);
  const sag = (length: number) => Math.min(2.5, length * 0.009);
  const begin = Math.min(width * 0.3, 52);
  const line: Px[] = [];
  const edge = (from: Px, over: Px, to: Px) => line.push(...arc(from, over, to, GAP));
  const middle = (from: number, to: number) => (from + to) / 2;
  edge([begin, 4.5], [middle(begin, width), -2 * sag(width)], [width - r, 0]);
  edge([width - r, 0], [width, 0], [width, r]);
  edge([width, r], [width + 2 * sag(height), height / 2], [width, height - r]);
  edge([width, height - r], [width, height], [width - r, height]);
  edge([width - r, height], [width / 2, height + 2 * sag(width)], [r, height]);
  edge([r, height], [0, height], [0, height - r]);
  edge([0, height - r], [-2 * sag(height), height / 2], [0, r]);
  edge([0, r], [0, 0], [r, -1]);
  edge([r, -1], [begin, -2], [begin + Math.min(34, width * 0.15), 6.5]);
  return line
    .filter((point, i) => i === 0 || far(point, line[i - 1]) > 0.5)
    .map(([px, py]) => [px * right, py * down]);
}

function arrow(from: Px, to: Px): string {
  const over = bow(from, to, 0.11, 34);
  const turn = turnOf(over, to) + Math.PI;
  const long = Math.min(24, 9 + far(from, to) * 0.12);
  /** From the tip outwards, a little hollow. The tip of the shaft is under both. */
  const wing = (angle: number) =>
    stroke(arc(to, step(to, turn + angle * 0.62, long * 0.55), step(to, turn + angle, long), 2.5), {
      from: 0.8,
      to: 0.3,
      lift: 16,
    });
  const shaft = stroke(arc(from, over, to, GAP), { from: 0.3, to: 0.75, lift: 12 });
  return `${shaft}${wing(0.6)}${wing(-0.6)}`;
}

/**
 * The outline of a mark as a pen draws it. The same points always give the same one. A line gets its
 * thin end when the pen comes off the page: `isDown` is for the time before that.
 */
export function ink(type: MarkType, points: readonly Px[], isDown: boolean): string {
  const [from, to] = [points[0], points[points.length - 1]];
  switch (type) {
    case 'pen':
      return stroke(trace(points, GAP), isDown ? { to: 0.9, lift: 8 } : {});
    case 'box':
      return stroke(around(to), { to: 0.15, lift: 34 });
    case 'arrow':
      return arrow(from, to);
    default:
      return '';
  }
}
