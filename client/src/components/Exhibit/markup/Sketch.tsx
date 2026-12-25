import { useRef, useState } from 'react';
import type { PointerEvent, WheelEvent } from 'react';
import type { Mark, MarkType, Point, Shape, Size } from './model';
import { boxOf, extend, shift, simplify } from './model';
import { cn } from '~/utils';

/** Smaller than this, in pixels, a press was not meant to draw. */
const MIN_SIDE = 5;
const BADGE = 11;
const TIP = 14;
const LINE_PX = 16;

const at = ([x, y]: Point, { width, height }: Size): string =>
  `${(x * width).toFixed(1)} ${(y * height).toFixed(1)}`;

const middle = (a: Point, b: Point): Point => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

/** The points of a pen, joined by curves. */
function curve(points: readonly Point[], size: Size): string {
  const [first, ...rest] = points;
  const last = points[points.length - 1];
  const bends = rest
    .slice(0, -1)
    .map((point, i) => `Q${at(point, size)} ${at(middle(point, rest[i + 1]), size)}`);
  return `M${at(first, size)}${bends.join('')}L${at(last, size)}`;
}

function arrow([from, to]: readonly Point[], size: Size): string {
  const turn = Math.atan2((to[1] - from[1]) * size.height, (to[0] - from[0]) * size.width);
  const side = (angle: number) =>
    `M${at(to, size)}l${-TIP * Math.cos(turn + angle)} ${-TIP * Math.sin(turn + angle)}`;
  return `M${at(from, size)}L${at(to, size)}${side(0.5)}${side(-0.5)}`;
}

function frame([a, b]: readonly Point[], size: Size): string {
  return `M${at(a, size)}L${at([b[0], a[1]], size)}L${at(b, size)}L${at([a[0], b[1]], size)}Z`;
}

const pathOf = ({ type, points }: Shape, size: Size): string => {
  switch (type) {
    case 'pen':
      return curve(points, size);
    case 'arrow':
      return arrow(points, size);
    case 'box':
      return frame(points, size);
    default:
      return '';
  }
};

/** Near the edge the number would be cut off. */
const inside = (value: number, end: number): number =>
  Math.min(end - BADGE - 1, Math.max(BADGE + 1, value));

function Figure({
  shape,
  number,
  size,
  isChosen,
}: {
  shape: Shape;
  number: number;
  size: Size;
  isChosen: boolean;
}) {
  const path = pathOf(shape, size);
  const [x, y] = shape.points[0];
  return (
    <g className="text-text-destructive">
      {path && (
        <g fill="none" strokeLinecap="round" strokeLinejoin="round">
          {/* An edge in the opposite tone, to be seen on any page. */}
          <path
            d={path}
            stroke="currentColor"
            strokeWidth={isChosen ? 8 : 6}
            className="text-text-inverted"
          />
          <path d={path} stroke="currentColor" strokeWidth={isChosen ? 4 : 3} />
        </g>
      )}
      <g
        data-mark={number}
        transform={`translate(${inside(x * size.width, size.width)} ${inside(y * size.height, size.height)})`}
        className="cursor-move"
      >
        <circle
          r={isChosen ? BADGE + 4 : BADGE + 2}
          fill="currentColor"
          className="text-text-inverted"
        />
        <circle r={isChosen ? BADGE + 2 : BADGE} fill="currentColor" />
        <text
          dy=".35em"
          fontSize={12}
          fontWeight={600}
          textAnchor="middle"
          fill="currentColor"
          className="text-text-inverted"
        >
          {number}
        </text>
      </g>
    </g>
  );
}

/** `id` of the mark that is moved. A new one has none yet. */
type Live = Shape & { id?: string };

export interface SketchProps {
  marks: readonly Mark[];
  /** What a press begins to draw. Without it, presses go to the page below. */
  tool: MarkType | null;
  /** The measure of the marks, whatever the size on the screen is. */
  size: Size;
  scale: number;
  /** How many pixels a mark is away from where it was drawn, as the page was scrolled. */
  driftOf: (mark: Mark) => number;
  chosen: string | null;
  onDraw: (shape: Shape) => void;
  /** `points` are where the mark is now, on the page as it is scrolled now. */
  onMove: (id: string, points: readonly Point[]) => void;
  onChoose: (id: string) => void;
  onScroll: (x: number, y: number, by: number) => void;
}

/**
 * The tool that people draw with. It gets marks and gives marks back, and knows nothing else:
 * another one can take its place without a change to what is stored or sent.
 */
export default function Sketch({
  marks,
  tool,
  size,
  scale,
  driftOf,
  chosen,
  onDraw,
  onMove,
  onChoose,
  onScroll,
}: SketchProps) {
  /** What is drawn or moved right now, to show it. */
  const [live, setLive] = useState<Live | null>(null);
  /** The same for the events: a press can end before the last move is on the screen. */
  const press = useRef<{ id: number; from: Point; mark?: Mark; live: Live | null } | null>(null);
  /** Where a mark is on the page as it is scrolled now. */
  const placed = (mark: Mark): Point[] =>
    mark.points.map(([x, y]) => [x, y + driftOf(mark) / size.height]);
  const pointAt = ({ currentTarget, clientX, clientY }: PointerEvent | WheelEvent): Point => {
    const { left, top, width, height } = currentTarget.getBoundingClientRect();
    const within = (value: number) => Math.min(1, Math.max(0, value));
    return [within((clientX - left) / width), within((clientY - top) / height)];
  };

  const drop = () => {
    press.current = null;
    setLive(null);
  };

  const onPointerDown = (event: PointerEvent<SVGSVGElement>) => {
    if (!tool || !event.isPrimary || event.button !== 0) {
      return;
    }
    /** Keeps the focus where it is until the mark is there. */
    event.preventDefault();
    const from = pointAt(event);
    const badge = event.target instanceof Element ? event.target.closest('[data-mark]') : null;
    const mark = badge ? marks[Number(badge.getAttribute('data-mark')) - 1] : undefined;
    event.currentTarget.setPointerCapture(event.pointerId);
    const begun = mark ? null : { type: tool, points: tool === 'pin' ? [from] : [from, from] };
    press.current = { id: event.pointerId, from, mark, live: begun };
    setLive(begun);
  };

  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const held = press.current;
    if (!held || held.id !== event.pointerId) {
      return;
    }
    const to = pointAt(event);
    const { mark, from } = held;
    if (mark) {
      const points = shift(placed(mark), to[0] - from[0], to[1] - from[1]);
      held.live = { id: mark.id, type: mark.type, points };
    } else if (held.live?.type === 'pen') {
      held.live = { type: 'pen', points: extend(held.live.points, to) };
    } else if (held.live) {
      const { type } = held.live;
      held.live = { type, points: type === 'pin' ? [to] : [from, to] };
    }
    setLive(held.live);
  };

  const onPointerUp = (event: PointerEvent<SVGSVGElement>) => {
    const held = press.current;
    if (!held || held.id !== event.pointerId) {
      return;
    }
    drop();
    const { mark, live: made } = held;
    if (mark) {
      if (made) {
        onMove(mark.id, made.points);
      } else {
        onChoose(mark.id);
      }
      return;
    }
    if (!made) {
      return;
    }
    const { type, points } = made;
    const [, , width, height] = boxOf(points);
    const isDrawn = Math.max(width * size.width, height * size.height) >= MIN_SIDE;
    if (type === 'pin' || isDrawn) {
      onDraw({ type, points: type === 'pen' ? simplify(points) : points });
    }
  };

  const figures = marks.map((mark, i) => {
    const isMoved = live?.id === mark.id;
    return (
      <Figure
        key={mark.id}
        size={size}
        number={i + 1}
        isChosen={isMoved || mark.id === chosen}
        shape={isMoved ? live : { type: mark.type, points: placed(mark) }}
      />
    );
  });
  return (
    <svg
      aria-hidden="true"
      data-testid="exhibit-sketch"
      width={size.width * scale}
      height={size.height * scale}
      viewBox={`0 0 ${size.width} ${size.height}`}
      className={cn(
        'absolute start-0 top-0 select-none',
        tool ? 'cursor-crosshair touch-none' : 'pointer-events-none',
      )}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={drop}
      onWheel={(event) => {
        const [x, y] = pointAt(event);
        onScroll(x, y, event.deltaY * (event.deltaMode === 0 ? 1 : LINE_PX));
      }}
    >
      {figures}
      {live && !live.id && (
        <Figure size={size} shape={live} number={marks.length + 1} isChosen={false} />
      )}
    </svg>
  );
}
