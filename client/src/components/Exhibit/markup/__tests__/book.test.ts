import type { Mark, Point } from '../model';
import { boxOf, driftOf, extend, shift, simplify, toSent } from '../model';
import { change, emptyBook, learn, redo, undo } from '../book';

const mark = (id: string, points: Point[], more: Partial<Mark> = {}): Mark => ({
  id,
  points,
  type: 'box',
  scroll: { page: 0, part: 0 },
  ...more,
});
const corners: Point[] = [
  [0.5, 0.6],
  [0.1, 0.2],
];

describe('what is sent of a mark', () => {
  it('is its box in thousandths, whichever way it was drawn', () => {
    const element = { name: 'h1', text: 'Sales' };
    const look = { element, inside: [], isInPart: false };
    expect(toSent(mark('a', corners, { look }))).toEqual({
      type: 'box',
      box: [100, 200, 400, 400],
      element,
    });
  });

  it('is the tip of an arrow, and no point of a pen', () => {
    expect(toSent(mark('a', corners, { type: 'arrow' }))).toEqual({
      type: 'arrow',
      box: [100, 200, 0, 0],
    });
    expect(toSent(mark('a', corners, { type: 'pen' }))).toEqual({
      type: 'pen',
      box: [100, 200, 400, 400],
    });
  });
});

it('moves a mark only as far as it stays visible', () => {
  const [left, top, width, height] = boxOf(shift(corners, 0.9, -0.9));
  expect([left, top, width, height].map((value) => Number(value.toFixed(3)))).toEqual([
    0.6, 0, 0.4, 0.4,
  ]);
});

it('leaves out the points of a line that make no difference', () => {
  const line = Array.from({ length: 200 }, (_, i): Point => [i / 200, i / 200]);
  expect(simplify(line)).toHaveLength(2);
  const corner: Point[] = [...line, [1, 0]];
  expect(simplify(corner)).toHaveLength(3);
  const circle = Array.from(
    { length: 100 },
    (_, i): Point => [
      0.5 + 0.2 * Math.cos((i / 99) * 2 * Math.PI),
      0.5 + 0.2 * Math.sin((i / 99) * 2 * Math.PI),
    ],
  );
  const box = boxOf(simplify(circle));
  expect(box[2]).toBeCloseTo(0.4, 2);
  expect(box[3]).toBeCloseTo(0.4, 2);
});

it('ends a line that never ends', () => {
  let line: readonly Point[] = [[0, 0]];
  for (let i = 0; i < 2_500; i++) {
    line = extend(line, [i / 2_500, 0]);
  }
  expect(line).toHaveLength(2_000);
});

it('follows the page, and the part in it that scrolls only from inside', () => {
  const now = { page: 100, part: 40 };
  const drawn = { scroll: { page: 150, part: 10 } };
  expect(driftOf(mark('a', corners, drawn), now)).toBe(50);
  const look = { isInPart: true };
  expect(driftOf(mark('a', corners, { ...drawn, look }), now)).toBe(20);
  const isFixed = true;
  expect(driftOf(mark('a', corners, { ...drawn, look: { ...look, isFixed } }), now)).toBe(-30);
  expect(driftOf(mark('a', corners, { ...drawn, look: { isInPart: false, isFixed } }), now)).toBe(
    0,
  );
});

describe('steps of a drawing', () => {
  const first = mark('a', corners);
  const second = mark('b', [[0.5, 0.5]], { type: 'pin' });
  const empty = emptyBook('one:1', { width: 800, height: 600 });
  const drawn = change(change(empty, [first]), [first, second]);

  it('are undone and done again, until something else is drawn', () => {
    const back = undo(undo(drawn));
    expect(back.marks).toEqual([]);
    expect(undo(back)).toBe(back);
    expect(redo(redo(back)).marks).toEqual([first, second]);
    expect(change(back, [second]).next).toEqual([]);
  });

  it('keep what the page said about the place a mark had then', () => {
    const moved = { ...first, points: shift(first.points, 0.1, 0) };
    const look = { isInPart: false, element: { name: 'h1' } };
    const elsewhere = { isInPart: false, element: { name: 'p' } };
    let book = learn(drawn, first.points, look);
    book = change(book, [moved, second]);
    book = learn(book, moved.points, elsewhere);
    expect(book.marks[0].look).toEqual(elsewhere);
    expect(undo(book).marks[0].look).toEqual(look);
  });
});
