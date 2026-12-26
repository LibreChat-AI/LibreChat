import { ARTIFACT_NOTE_DEPTH, ARTIFACT_NOTE_STEP } from 'librechat-data-provider';
import type { TArtifactMark, TArtifactElement, TArtifactNoteMark } from 'librechat-data-provider';

/** Across and down, from 0 to 1 of what was visible of the page. */
export type Point = readonly [number, number];
/** Left, top, width and height, in the same measure. */
export type Box = readonly [number, number, number, number];
export type MarkType = TArtifactMark['type'];

export interface Size {
  width: number;
  height: number;
}

/** How far the page is scrolled, and the part in it that scrolls most, in pixels. */
export interface Scroll {
  page: number;
  part: number;
}

/** What the page says about a place in it. */
export interface Look {
  isInPart: boolean;
  /** It stays where it is while the page scrolls. */
  isFixed?: boolean;
  element?: TArtifactElement;
  inside?: TArtifactElement[];
}

/** What a drawing tool makes: a line of points, two corners, a tail and a tip, or one point. */
export interface Shape {
  type: MarkType;
  points: readonly Point[];
}

/** One mark. All that is known of a drawing outside of the tool that made it. */
export interface Mark extends Shape {
  id: string;
  /** Where the page stood when it was drawn. */
  scroll: Scroll;
  look?: Look;
  /** The page has said where it is: it was chosen from the list of places. */
  isListed?: boolean;
}

/** The server takes no more. */
export const MAX_MARKS = 30;
export const MAX_NOTE = 500;
/** Of what is visible: a line this close to another looks the same. */
const CLOSE = 0.002;

export function boxOf(points: readonly Point[]): Box {
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const [left, top] = [Math.min(...xs), Math.min(...ys)];
  return [left, top, Math.max(...xs) - left, Math.max(...ys) - top];
}

const within = (value: number): number => Math.min(1, Math.max(0, value));

/** Moves points as far as they stay visible. */
export function shift(points: readonly Point[], dx: number, dy: number): Point[] {
  const [left, top, width, height] = boxOf(points);
  const x = Math.min(1 - left - width, Math.max(-left, dx));
  const y = Math.min(1 - top - height, Math.max(-top, dy));
  return points.map(([px, py]) => [within(px + x), within(py + y)]);
}

/** Leaves out the points of a line that nobody would miss (Ramer-Douglas-Peucker). */
export function simplify(points: readonly Point[]): readonly Point[] {
  if (points.length < 3) {
    return points;
  }
  const [first, last] = [points[0], points[points.length - 1]];
  const [dx, dy] = [last[0] - first[0], last[1] - first[1]];
  const length = Math.hypot(dx, dy);
  let far = 0;
  let index = 0;
  points.forEach(([x, y], i) => {
    const distance =
      length > 0
        ? Math.abs(dx * (first[1] - y) - (first[0] - x) * dy) / length
        : Math.hypot(x - first[0], y - first[1]);
    if (distance > far) {
      far = distance;
      index = i;
    }
  });
  return far <= CLOSE
    ? [first, last]
    : [...simplify(points.slice(0, index + 1)).slice(0, -1), ...simplify(points.slice(index))];
}

/** How far a mark has moved with the page since it was drawn, in pixels. */
export const driftOf = ({ scroll, look }: Mark, now: Scroll): number =>
  (look?.isFixed ? 0 : scroll.page - now.page) + (look?.isInPart ? scroll.part - now.part : 0);

/** What a mark is about: what an arrow points at, or all that the others cover. */
export const aimOf = ({ type, points }: Shape): Box =>
  boxOf(type === 'arrow' ? points.slice(-1) : points);

const thousandth = (value: number): number => Math.round(within(value) * 1_000);

/** What is sent of a mark. */
export function toSent(mark: Mark): TArtifactMark {
  const [left, top, width, height] = aimOf(mark);
  const { element, inside } = mark.look ?? {};
  return {
    type: mark.type,
    box: [thousandth(left), thousandth(top), thousandth(width), thousandth(height)],
    ...(element && { element }),
    ...(inside?.length && { inside }),
  };
}

/** Of the places that a page names, others learn no more than one in 16 by 16. */
const GRID = 16;
const inGrid = (value: number): number =>
  (Math.min(GRID - 1, Math.floor(within(value) * GRID)) + 0.5) / GRID;

/** How far the page was scrolled at a mark, with the part of it that the mark moves with. */
function depthOf({ scroll, look }: Mark): number {
  const distance = (look?.isFixed ? 0 : scroll.page) + (look?.isInPart ? scroll.part : 0);
  return Math.max(0, Math.round(distance / ARTIFACT_NOTE_STEP) * ARTIFACT_NOTE_STEP);
}

export const isTooDeep = (mark: Mark): boolean => depthOf(mark) > ARTIFACT_NOTE_DEPTH;

/**
 * What is kept of a mark, where others read it. Nothing that the page has said is in it, except how
 * far it was scrolled, in steps.
 */
export function toKept(mark: Mark, note = ''): TArtifactNoteMark {
  const { type, points, look, isListed } = mark;
  const measure = (value: number) => thousandth(isListed ? inGrid(value) : value);
  const said = note.trim();
  return {
    type,
    points: points.map(([x, y]) => [measure(x), measure(y)]),
    scroll: depthOf(mark),
    ...(look?.isInPart && { isInPart: true }),
    ...(look?.isFixed && { isFixed: true }),
    ...(said && { note: said }),
  };
}
