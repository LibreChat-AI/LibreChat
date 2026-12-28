import {
  brushDiameter,
  brushRadii,
  MAX_IMAGE_EDIT_POINTS,
  MAX_IMAGE_EDIT_SHAPES,
  MAX_IMAGE_EDIT_STROKE_POINTS,
} from 'librechat-data-provider';
import type { TImageEditShape } from 'librechat-data-provider';

/** A position in the displayed image, as fractions of its width and height. */
export type Point = [number, number];
export type BrushShape = Extract<TImageEditShape, { type: 'brush' }>;
export type RectShape = Extract<TImageEditShape, { type: 'rect' }>;
export type Box = { x: number; y: number; width: number; height: number };
export type Dimensions = { width: number; height: number };
/** Which edges of a rectangle a handle drags; a move drags all four. */
export type Edges = { left?: boolean; top?: boolean; right?: boolean; bottom?: boolean };

const DECIMALS = 1e4;
/** The smallest side a rectangle keeps, so it stays visible and within the schema. */
const MIN_SIDE = 0.01;
/** The first simplification tolerance, as a fraction of the image; it grows until a stroke fits. */
const FIRST_TOLERANCE = 0.0005;

const round = (value: number): number => Math.round(value * DECIMALS) / DECIMALS;

export const clampUnit = (value: number): number => Math.min(1, Math.max(0, round(value)));

export const toPoint = (x: number, y: number): Point => [clampUnit(x), clampUnit(y)];

function aspectScale(dims?: Dimensions): [number, number] {
  if (!dims || dims.width <= 0 || dims.height <= 0) {
    return [1, 1];
  }
  const longer = Math.max(dims.width, dims.height);
  return [dims.width / longer, dims.height / longer];
}

function distanceToSegment(
  [x, y]: Point,
  [ax, ay]: Point,
  [bx, by]: Point,
  sx: number,
  sy: number,
): number {
  const px = x * sx;
  const py = y * sy;
  const pax = ax * sx;
  const pay = ay * sy;
  const dx = bx * sx - pax;
  const dy = by * sy - pay;
  const length = dx * dx + dy * dy;
  const along =
    length === 0 ? 0 : Math.min(1, Math.max(0, ((px - pax) * dx + (py - pay) * dy) / length));
  return Math.hypot(px - (pax + along * dx), py - (pay + along * dy));
}

/** Ramer-Douglas-Peucker: drops the points that sit within `tolerance` of the line around them. */
function simplify(points: Point[], tolerance: number, dims?: Dimensions): Point[] {
  if (points.length < 3) {
    return points;
  }
  const [sx, sy] = aspectScale(dims);
  const kept = new Uint8Array(points.length);
  kept[0] = 1;
  kept[points.length - 1] = 1;
  const spans: Array<[number, number]> = [[0, points.length - 1]];
  for (let span = spans.pop(); span != null; span = spans.pop()) {
    const [from, to] = span;
    let far = -1;
    let reach = tolerance;
    for (let i = from + 1; i < to; i++) {
      const distance = distanceToSegment(points[i], points[from], points[to], sx, sy);
      if (distance > reach) {
        far = i;
        reach = distance;
      }
    }
    if (far !== -1) {
      kept[far] = 1;
      spans.push([from, far], [far, to]);
    }
  }
  return points.filter((_, i) => kept[i] === 1);
}

/** The stroke in at most `max` points, keeping its course as closely as that allows. */
export function thin(points: Point[], max: number, dims?: Dimensions): Point[] {
  if (points.length <= max) {
    return points;
  }
  if (max < 2) {
    return points.slice(0, 1);
  }
  let result = points;
  for (let tolerance = FIRST_TOLERANCE; result.length > max; tolerance *= 1.6) {
    result = simplify(points, tolerance, dims);
  }
  return result;
}

export function boxOf(shape: TImageEditShape, dims?: Dimensions): Box {
  if (shape.type === 'rect') {
    const { x, y, width, height } = shape;
    return { x, y, width, height };
  }
  const { rx, ry } = dims
    ? brushRadii(shape.size, dims.width, dims.height)
    : { rx: shape.size / 2, ry: shape.size / 2 };
  let left = 1;
  let top = 1;
  let right = 0;
  let bottom = 0;
  for (const [x, y] of shape.points) {
    left = Math.min(left, Math.max(0, x - rx));
    top = Math.min(top, Math.max(0, y - ry));
    right = Math.max(right, Math.min(1, x + rx));
    bottom = Math.max(bottom, Math.min(1, y + ry));
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function boxOfAll(shapes: TImageEditShape[], dims?: Dimensions): Box | null {
  if (!shapes.length) {
    return null;
  }
  const boxes = shapes.map((shape) => boxOf(shape, dims));
  const x = Math.min(...boxes.map((box) => box.x));
  const y = Math.min(...boxes.map((box) => box.y));
  return {
    x,
    y,
    width: Math.max(...boxes.map((box) => box.x + box.width)) - x,
    height: Math.max(...boxes.map((box) => box.y + box.height)) - y,
  };
}

interface Merge {
  cost: number;
  shape: TImageEditShape;
}

/** Two strokes of one brush made one, through the shortest gap between their ends. */
function joinStrokes(a: BrushShape, b: BrushShape, dims?: Dimensions): Merge {
  const valid = dims != null && dims.width > 0 && dims.height > 0;
  const w = valid ? dims.width : 1;
  const h = valid ? dims.height : 1;
  const orders: Array<[Point[], Point[]]> = [
    [a.points, b.points],
    [a.points, [...b.points].reverse()],
    [[...a.points].reverse(), b.points],
    [[...a.points].reverse(), [...b.points].reverse()],
  ];
  let best = orders[0];
  let gap = Infinity;
  for (const [first, second] of orders) {
    const [x1, y1] = first[first.length - 1];
    const [x2, y2] = second[0];
    const distance = Math.hypot((x2 - x1) * w, (y2 - y1) * h);
    if (distance < gap) {
      gap = distance;
      best = [first, second];
    }
  }
  return {
    cost: (gap * brushDiameter(a.size, w, h)) / (w * h),
    shape: { ...a, points: thin([...best[0], ...best[1]], MAX_IMAGE_EDIT_STROKE_POINTS, dims) },
  };
}

/** The rectangle around two shapes, which selects whatever lies between them. */
function enclose(a: TImageEditShape, b: TImageEditShape, dims?: Dimensions): Merge {
  const box = boxOfAll([a, b], dims) as Box;
  const width = Math.max(MIN_SIDE, box.width);
  const height = Math.max(MIN_SIDE, box.height);
  const first = boxOf(a, dims);
  const second = boxOf(b, dims);
  return {
    cost: width * height - first.width * first.height - second.width * second.height,
    shape: {
      type: 'rect',
      x: clampUnit(Math.min(box.x, 1 - width)),
      y: clampUnit(Math.min(box.y, 1 - height)),
      width: round(width),
      height: round(height),
    },
  };
}

function merge(a: TImageEditShape, b: TImageEditShape, dims?: Dimensions): Merge {
  return a.type === 'brush' && b.type === 'brush' && a.size === b.size
    ? joinStrokes(a, b, dims)
    : enclose(a, b, dims);
}

/** Makes one shape of the two that lose the least by it. */
function mergeCheapest(shapes: TImageEditShape[], dims?: Dimensions): TImageEditShape[] {
  let best: (Merge & { i: number; j: number }) | null = null;
  for (let i = 0; i < shapes.length; i++) {
    for (let j = i + 1; j < shapes.length; j++) {
      const candidate = merge(shapes[i], shapes[j], dims);
      if (best == null || candidate.cost < best.cost) {
        best = { ...candidate, i, j };
      }
    }
  }
  if (best == null) {
    return shapes;
  }
  const { i, j, shape } = best;
  return [...shapes.filter((_, at) => at !== i && at !== j), shape];
}

/**
 * The drawing within the limits of the message contract. Nothing is refused: a stroke with too
 * many points is thinned, all strokes are thinned once the drawing as a whole has too many, and
 * past the shape limit the two closest shapes become one.
 */
export function fitShapes(shapes: TImageEditShape[], dims?: Dimensions): TImageEditShape[] {
  let fitted: TImageEditShape[] = shapes.map((shape) =>
    shape.type === 'brush' && shape.points.length > MAX_IMAGE_EDIT_STROKE_POINTS
      ? { ...shape, points: thin(shape.points, MAX_IMAGE_EDIT_STROKE_POINTS, dims) }
      : shape,
  );
  while (fitted.length > MAX_IMAGE_EDIT_SHAPES) {
    fitted = mergeCheapest(fitted, dims);
  }
  const total = fitted.reduce(
    (sum, shape) => sum + (shape.type === 'brush' ? shape.points.length : 0),
    0,
  );
  if (total <= MAX_IMAGE_EDIT_POINTS) {
    return fitted;
  }
  /* Short of the limit by the two points every stroke keeps at least. */
  const ratio = (MAX_IMAGE_EDIT_POINTS - 2 * MAX_IMAGE_EDIT_SHAPES) / total;
  return fitted.map((shape) =>
    shape.type === 'brush'
      ? {
          ...shape,
          points: thin(shape.points, Math.max(2, Math.floor(shape.points.length * ratio)), dims),
        }
      : shape,
  );
}

export function rectBetween([ax, ay]: Point, [bx, by]: Point): RectShape | null {
  const width = round(Math.abs(bx - ax));
  const height = round(Math.abs(by - ay));
  if (width < MIN_SIDE || height < MIN_SIDE) {
    return null;
  }
  return {
    type: 'rect',
    x: clampUnit(Math.min(ax, bx)),
    y: clampUnit(Math.min(ay, by)),
    width,
    height,
  };
}

export const CENTERED_RECT: RectShape = { type: 'rect', x: 0.35, y: 0.35, width: 0.3, height: 0.3 };

/** Moves a rectangle by a fraction of the image, stopping at its edges. */
export function moveRect(rect: RectShape, dx: number, dy: number): RectShape {
  return {
    ...rect,
    x: round(Math.min(1 - rect.width, Math.max(0, rect.x + dx))),
    y: round(Math.min(1 - rect.height, Math.max(0, rect.y + dy))),
  };
}

/** Drags the named edges of a rectangle. An edge dragged past its opposite stops short of it. */
export function resizeRect(rect: RectShape, edges: Edges, dx: number, dy: number): RectShape {
  let left = rect.x;
  let top = rect.y;
  let right = rect.x + rect.width;
  let bottom = rect.y + rect.height;
  if (edges.left) {
    left = Math.min(right - MIN_SIDE, Math.max(0, left + dx));
  }
  if (edges.right) {
    right = Math.max(left + MIN_SIDE, Math.min(1, right + dx));
  }
  if (edges.top) {
    top = Math.min(bottom - MIN_SIDE, Math.max(0, top + dy));
  }
  if (edges.bottom) {
    bottom = Math.max(top + MIN_SIDE, Math.min(1, bottom + dy));
  }
  return {
    type: 'rect',
    x: round(left),
    y: round(top),
    width: round(right - left),
    height: round(bottom - top),
  };
}
