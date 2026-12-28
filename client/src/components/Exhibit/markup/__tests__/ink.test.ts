import type { MarkType, Point } from '../model';
import type { Px } from '../line';
import { follow, steady } from '../steady';
import { far, trace } from '../line';
import { simplify } from '../model';
import { ink } from '../ink';

const [WIDTH, HEIGHT] = [800, 600];

/** A line as the events of a pointer give it, between the corners, in whole pixels as of a mouse. */
function drawn(corners: readonly Px[], every: number, isFinger = false): readonly Px[] {
  const line: Px[] = [corners[0]];
  corners.slice(1).forEach((to, i) => {
    const from = corners[i];
    const count = Math.ceil(far(from, to) / every);
    for (let k = 1; k <= count; k++) {
      const shake = Math.sin(k * 2.1) * 0.6;
      const x = from[0] + ((to[0] - from[0]) * k) / count + shake;
      const y = from[1] + ((to[1] - from[1]) * k) / count - shake;
      follow(line, [Math.round(x), Math.round(y)]);
    }
  });
  return steady(line, corners[corners.length - 1], isFinger);
}

/** What is left of it when it is stored. */
const stored = (line: readonly Px[]): Px[] =>
  simplify(line.map(([x, y]): Point => [x / WIDTH, y / HEIGHT])).map(([x, y]) => [
    x * WIDTH,
    y * HEIGHT,
  ]);

/** How far a point is from the nearest one of a line. */
const away = (point: Px, line: readonly Px[]): number =>
  Math.min(...line.map((other) => far(point, other)));

const tick: Px[] = [
  [100, 200],
  [180, 300],
  [400, 90],
];
const loops = Array.from(
  { length: 60 },
  (_, i): Px => [120 + i * 5 + 30 * Math.cos(i / 4), 200 + 40 * Math.sin(i / 4)],
);

it.each([
  ['a tick of a mouse', tick, false],
  ['a tick of a finger', tick, true],
  ['loops of a mouse', loops, false],
  ['loops of a finger', loops, true],
])('stays where it was drawn when the pen comes off: %s', (_, corners, isFinger) => {
  const live = drawn(corners, 6, isFinger);
  const before = trace(live, 2);
  const after = trace(stored(live), 2);
  expect(Math.max(...before.map((point) => away(point, after)))).toBeLessThan(3);
  expect(stored(live).length).toBeLessThan(live.length / 2);
});

it('keeps a corner, and ends under the pointer', () => {
  const live = drawn(tick, 6);
  expect(away(tick[1], live)).toBeLessThan(4);
  expect(far(live[live.length - 1], tick[2])).toBeLessThan(1);
});

it('takes the steps of a mouse out', () => {
  const line = drawn(
    [
      [0, 0],
      [300, 100],
    ],
    3,
  );
  const off = line.map(([x, y]) => Math.abs(y - x / 3));
  expect(Math.max(...off)).toBeLessThan(1);
});

it('does not grow without an end', () => {
  const line: Px[] = [[0, 0]];
  for (let i = 0; i < 100; i++) {
    follow(line, [i % 2 ? 0 : 800, 0]);
  }
  expect(line).toHaveLength(4_000);
});

it('is the same each time, and different while the pen is down', () => {
  expect(ink('pen', tick, false)).toBe(ink('pen', [...tick], false));
  expect(ink('pen', tick, false)).not.toBe(ink('pen', tick, true));
});

it('has a shape for each size and direction, also for none', () => {
  const ends = [0, 0.05, 0.6, 3, 9, 40, 300, -0.6, -9, -300];
  const types: MarkType[] = ['pen', 'box', 'arrow'];
  for (const type of types) {
    for (const [x, y] of ends.flatMap((a) => ends.map((b): Px => [a, b]))) {
      const points: Px[] = [
        [0, 0],
        [x, y],
      ];
      expect(ink(type, points, false)).toMatch(/^M[-\d. MQZ]+Z$/);
      expect(ink(type, points, true)).toMatch(/^M[-\d. MQZ]+Z$/);
    }
  }
  expect(ink('pin', [[0, 0]], false)).toBe('');
});
