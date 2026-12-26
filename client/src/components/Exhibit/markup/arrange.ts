import type { Box, MarkType, Size } from './model';
import type { Px } from './line';

/** Half of the number at a mark, in pixels. */
export const BADGE = 11;
const WIDEST = 236;
const GAP = 12;
const EDGE = 4;

/** What is written at a mark, and where the mark is, in pixels. */
export interface Slip {
  id: string;
  type: MarkType;
  text: string;
  /** Left out for one's own. */
  author?: string;
  from: Px;
  to: Px;
  box: Box;
  isChosen: boolean;
}

export interface Placed {
  id: string;
  text: string;
  author?: string;
  box: Box;
  /** It ends at its mark, instead of beginning there. */
  isBefore: boolean;
}

const lettersOf = (text: string): number =>
  [...text].reduce((sum, letter) => sum + (letter > '\u2e80' ? 2 : 1), 0);

/** About as large as the text will be. Nothing has to be measured on the page for that. */
function sizeOf({ text, author = '' }: Slip, room: Size): readonly [number, number] {
  const letters = lettersOf(text);
  const most = Math.min(WIDEST, room.width - 2 * EDGE);
  const width = Math.min(most, Math.max(letters, lettersOf(author)) * 6.6 + 28);
  const lines = Math.min(3, Math.ceil((letters * 6.6) / (most - 28)));
  return [width, 14 + (author ? lines + 1 : lines) * 16];
}

/** Where a slip could be, the best place first. */
function waysOf({ type, from: [x, y], to, box }: Slip, w: number, h: number): Px[] {
  const beside: Px[] = [
    [x + BADGE + 8, y - h / 2],
    [x - BADGE - 8 - w, y - h / 2],
  ];
  if (type === 'pin') {
    return beside;
  }
  const [under, over]: Px[] = [
    [x - w / 2, y + BADGE + 7],
    [x - w / 2, y - BADGE - 7 - h],
  ];
  if (type === 'arrow') {
    return to[1] < y ? [under, ...beside, over] : [over, ...beside, under];
  }
  const [left, top, width, height] = box;
  return [
    [left + 16, top + height + GAP],
    [left + 16, top - h - GAP],
    [left + width + GAP, top],
  ];
}

const isApart = ([ax, ay, aw, ah]: Box, [bx, by, bw, bh]: Box): boolean =>
  ax + aw < bx || bx + bw < ax || ay + ah < by || by + bh < ay;

/**
 * Places the notes on a point and the one of the chosen mark, where they cover no number and no
 * other note. Without such a place only the chosen one is shown: the list has them all.
 */
export function arrange(slips: readonly Slip[], room: Size): Placed[] {
  const taken = slips.map(({ from: [x, y] }): Box => [x - BADGE, y - BADGE, 2 * BADGE, 2 * BADGE]);
  const chosen = slips.filter(({ isChosen }) => isChosen);
  const points = slips.filter(({ isChosen, type }) => !isChosen && type === 'pin');
  return [...chosen, ...points].flatMap((slip) => {
    const { id, text, author, from, isChosen } = slip;
    if (!text || from[1] < 0 || from[1] > room.height) {
      return [];
    }
    const [width, height] = sizeOf(slip, room);
    const [right, bottom] = [room.width - width - EDGE, room.height - height - EDGE];
    const ways = waysOf(slip, width, height);
    const isFree = ([x, y]: Px) =>
      x >= EDGE &&
      y >= EDGE &&
      x <= right &&
      y <= bottom &&
      taken.every((other) => isApart([x, y, width, height], other));
    const free = ways.find(isFree);
    if (!free && !isChosen) {
      return [];
    }
    const [x, y] = free ?? [
      Math.max(EDGE, Math.min(right, ways[0][0])),
      Math.max(EDGE, Math.min(bottom, ways[0][1])),
    ];
    const box: Box = [x, y, width, height];
    taken.push(box);
    return [{ id, text, author, box, isBefore: x + width <= from[0] }];
  });
}
