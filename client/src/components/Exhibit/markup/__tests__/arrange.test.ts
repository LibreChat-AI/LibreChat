import type { Slip } from '../arrange';
import type { Px } from '../line';
import { arrange } from '../arrange';

const room = { width: 800, height: 600 };
const point = (id: string, from: Px, text = 'Add the plant names'): Slip => ({
  id,
  text,
  from,
  to: from,
  type: 'pin',
  isChosen: false,
  box: [...from, 0, 0],
});

it('puts notes beside their points, where they cover no other', () => {
  const near = [point('a', [100, 100]), point('b', [150, 100]), point('c', [100, 120])];
  const placed = arrange(near, room);
  placed.forEach(({ box: [x, y, width, height] }, i) => {
    placed.slice(i + 1).forEach(({ box: [ox, oy, otherWidth, otherHeight] }) => {
      const isApart =
        x + width < ox || ox + otherWidth < x || y + height < oy || oy + otherHeight < y;
      expect(isApart).toBe(true);
    });
    near.forEach(({ from }) => {
      expect(from[0] > x && from[0] < x + width && from[1] > y && from[1] < y + height).toBe(false);
    });
  });
});

it('changes the side at the edge of the page', () => {
  const [{ box, isBefore }] = arrange([point('a', [780, 300])], room);
  expect(isBefore).toBe(true);
  expect(box[0] + box[2]).toBeLessThan(780);
});

it('shows a box or an arrow only while it is chosen', () => {
  const box: Slip = {
    ...point('a', [100, 100]),
    type: 'box',
    to: [300, 200],
    box: [100, 100, 200, 100],
  };
  expect(arrange([box], room)).toEqual([]);
  const [placed] = arrange([{ ...box, isChosen: true }], room);
  expect(placed.box[1]).toBeGreaterThan(200);
});

it('keeps the chosen one in view, also on a phone', () => {
  const phone = { width: 320, height: 90 };
  const long = 'A note that is much longer than what a phone has room for in one line. '.repeat(4);
  const all: Slip = {
    ...point('a', [0, 0], long),
    type: 'box',
    to: [320, 90],
    box: [0, 0, 320, 90],
  };
  const [{ box }] = arrange([{ ...all, isChosen: true }], phone);
  expect(box[0]).toBeGreaterThanOrEqual(0);
  expect(box[1]).toBeGreaterThanOrEqual(0);
  expect(box[0] + box[2]).toBeLessThanOrEqual(320);
  expect(box[1] + box[3]).toBeLessThanOrEqual(90);
});

it('leaves out what has no text, or is scrolled away', () => {
  expect(arrange([point('a', [100, 100], ''), point('b', [100, -20])], room)).toEqual([]);
});
