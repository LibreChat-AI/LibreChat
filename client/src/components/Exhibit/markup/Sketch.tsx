import { useRef, useState } from 'react';
import type { PointerEvent } from 'react';
import type { Mark, MarkType, Point, Shape, Size } from './model';
import type { Px } from './line';
import { boxOf, shift, simplify } from './model';
import { follow, steady } from './steady';
import Figure from './Figure';
import { cn } from '~/utils';
import Slips from './Slips';

/** Smaller than this, in pixels, a press was not meant to draw. */
const MIN_SIDE = 5;
const LINE_PX = 16;

/** `id` of the mark that is moved. A new one has none yet. */
type Live = Shape & { id?: string };

interface Press {
  id: number;
  from: Point;
  mark?: Mark;
  live: Live | null;
  /** Where a pen has been, in pixels. */
  line: Px[];
}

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
  /** What is written at a mark. */
  noteOf: (mark: Mark) => string | undefined;
  /** Whose mark it is, if it is somebody else's. */
  authorOf?: (mark: Mark) => string | undefined;
  /** By the place among the marks. Counts from 1 without it. */
  numberOf?: (index: number) => number;
  /** Without a tool nothing is drawn, so the rest is left out as well. */
  onDraw?: (shape: Shape) => void;
  /** `points` are where the mark is now, on the page as it is scrolled now. */
  onMove?: (id: string, points: readonly Point[]) => void;
  onChoose?: (id: string) => void;
  onScroll?: (x: number, y: number, by: number) => void;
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
  noteOf,
  authorOf,
  numberOf = (index) => index + 1,
  onDraw,
  onMove,
  onChoose,
  onScroll,
}: SketchProps) {
  /** What is drawn or moved right now, to show it. */
  const [live, setLive] = useState<Live | null>(null);
  /** The same for the events: a press can end before the last move is on the screen. */
  const press = useRef<Press | null>(null);
  /** The number of the mark that was drawn last. */
  const [newest, setNewest] = useState(0);
  /** Where a mark is on the page as it is scrolled now. */
  const placed = (mark: Mark): Point[] =>
    mark.points.map(([x, y]) => [x, y + driftOf(mark) / size.height]);
  const within = (value: number) => Math.min(1, Math.max(0, value));
  const pointAt = (
    { left, top, width, height }: DOMRect,
    { clientX, clientY }: Pick<MouseEvent, 'clientX' | 'clientY'>,
  ): Point => [within((clientX - left) / width), within((clientY - top) / height)];
  const pixelOf = ([x, y]: Point): Px => [x * size.width, y * size.height];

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
    const from = pointAt(event.currentTarget.getBoundingClientRect(), event);
    const badge = event.target instanceof Element ? event.target.closest('[data-mark]') : null;
    const mark = badge ? marks[Number(badge.getAttribute('data-mark')) - 1] : undefined;
    event.currentTarget.setPointerCapture(event.pointerId);
    const begun = mark ? null : { type: tool, points: tool === 'pin' ? [from] : [from, from] };
    press.current = { id: event.pointerId, from, mark, live: begun, line: [pixelOf(from)] };
    setLive(begun);
  };

  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const held = press.current;
    if (!held || held.id !== event.pointerId) {
      return;
    }
    const area = event.currentTarget.getBoundingClientRect();
    const to = pointAt(area, event);
    const { mark, from } = held;
    if (mark) {
      const points = shift(placed(mark), to[0] - from[0], to[1] - from[1]);
      held.live = { id: mark.id, type: mark.type, points };
    } else if (held.live?.type === 'pen') {
      /** Also where it was since the last frame, if the browser tells. */
      const passed = event.nativeEvent.getCoalescedEvents?.() ?? [];
      passed.forEach((one) => follow(held.line, pixelOf(pointAt(area, one))));
      follow(held.line, pixelOf(to));
      const calm = steady(held.line, pixelOf(to), event.pointerType === 'touch');
      const points = calm.map(([x, y]): Point => [x / size.width, y / size.height]);
      held.live = { type: 'pen', points };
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
        onMove?.(mark.id, made.points);
      } else {
        onChoose?.(mark.id);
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
      setNewest(marks.length + 1);
      onDraw?.({ type, points: type === 'pen' ? simplify(points) : points });
    }
  };

  const figures = marks.map((mark, i) => {
    const isMoved = live?.id === mark.id;
    return (
      <Figure
        key={mark.id}
        size={size}
        number={numberOf(i)}
        type={mark.type}
        author={authorOf?.(mark)}
        isNew={i + 1 === newest}
        isChosen={isMoved || mark.id === chosen}
        points={isMoved ? live.points : mark.points}
        down={isMoved ? 0 : driftOf(mark)}
      />
    );
  });
  const slips = marks.map((mark) => {
    const points = live?.id === mark.id ? live.points : placed(mark);
    const [left, top, width, height] = boxOf(points);
    return {
      id: mark.id,
      type: mark.type,
      text: noteOf(mark)?.trim() ?? '',
      author: authorOf?.(mark),
      from: pixelOf(points[0]),
      to: pixelOf(points[points.length - 1]),
      box: [...pixelOf([left, top]), ...pixelOf([width, height])] as const,
      isChosen: mark.id === chosen,
    };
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
        const [x, y] = pointAt(event.currentTarget.getBoundingClientRect(), event);
        onScroll?.(x, y, event.deltaY * (event.deltaMode === 0 ? 1 : LINE_PX));
      }}
    >
      {figures}
      {live && !live.id && (
        <Figure
          isDown
          down={0}
          size={size}
          type={live.type}
          points={live.points}
          number={marks.length + 1}
          isChosen={false}
        />
      )}
      <Slips slips={slips} size={size} />
    </svg>
  );
}
