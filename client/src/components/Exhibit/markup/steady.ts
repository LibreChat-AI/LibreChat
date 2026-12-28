import type { Px } from './line';
import { bend, far, mix, turnOf } from './line';

const GAP = 4;
/** About 16,000 pixels. A longer line goes on with its end only. */
const MOST = 4_000;
/** A turn that somebody means, in a tick for example. */
const CORNER = 0.9;

/** Goes on with a line, in even steps, however far apart the events of the pointer are. */
export function follow(line: Px[], to: Px): void {
  let from = line[line.length - 1];
  for (let left = far(from, to); left >= GAP && line.length < MOST; left = far(from, to)) {
    from = mix(from, to, GAP / left);
    line.push(from);
  }
}

/**
 * Takes the shake of a hand and the steps of a mouse out of a line, and keeps its corners. The end
 * stays under the pointer, and only the last few pixels change as the line goes on.
 */
export function steady(line: readonly Px[], end: Px, isFinger: boolean): readonly Px[] {
  const last = line.length - 1;
  const isKept = line.map((point, i) => {
    const reach = Math.min(3, i, last - i);
    return (
      reach === 0 ||
      (reach > 1 && bend(turnOf(line[i - reach], point), turnOf(point, line[i + reach])) > CORNER)
    );
  });
  let calm = line;
  for (let pass = 0; pass < (isFinger ? 5 : 3); pass++) {
    const before = calm;
    calm = before.map((point, i) =>
      isKept[i] ? point : mix(point, mix(before[i - 1], before[i + 1], 0.5), 0.6),
    );
  }
  return far(calm[last], end) > 0.5 ? [...calm, end] : calm;
}
