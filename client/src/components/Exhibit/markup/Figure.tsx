import { memo, useMemo } from 'react';
import type { MarkType, Point, Size } from './model';
import type { Px } from './line';
import { BADGE } from './arrange';
import { cn } from '~/utils';
import { ink } from './ink';

/** Near the edge the number would be cut off. */
const inside = (value: number, end: number): number =>
  Math.min(end - BADGE - 3, Math.max(BADGE + 3, value));

/** Somebody else's marks. The number in a ring says so too, for who cannot tell the colors apart. */
const TONES = ['text-series-1', 'text-series-6', 'text-series-7'] as const;

/** The same one for all that a person has kept. */
function toneOf(author?: string): string {
  if (author === undefined) {
    return 'text-text-destructive';
  }
  const sum = [...author].reduce((total, letter) => total + letter.charCodeAt(0), 0);
  return TONES[sum % TONES.length];
}

export interface FigureProps {
  type: MarkType;
  points: readonly Point[];
  /** How far down it is moved, with the page. */
  down: number;
  number: number;
  size: Size;
  /** Left out for one's own. */
  author?: string;
  isChosen: boolean;
  /** It is still being drawn. */
  isDown?: boolean;
  /** It has just been drawn. */
  isNew?: boolean;
}

/** One mark. Its outline is worked out once, and only moved after that. */
function Figure({
  type,
  points,
  down,
  number,
  size: { width, height },
  author,
  isChosen,
  isDown = false,
  isNew = false,
}: FigureProps) {
  const [path, area] = useMemo(() => {
    const [x, y] = points[0];
    const near = points.map(([px, py]): Px => [(px - x) * width, (py - y) * height]);
    const [right, bottom] = near[near.length - 1];
    return [ink(type, near, isDown), type === 'box' && `M0 0H${right}V${bottom}H0Z`];
  }, [type, points, width, height, isDown]);
  const [x, y] = [points[0][0] * width, points[0][1] * height + down];
  const r = isChosen ? BADGE + 2 : BADGE;
  const isOthers = author !== undefined;
  return (
    <g className={toneOf(author)} fill="currentColor">
      {path && (
        <g transform={`translate(${x} ${y})`} stroke="currentColor" strokeLinejoin="round">
          {isChosen && area && <path d={area} stroke="none" opacity={0.1} />}
          {isChosen && !area && <path d={path} strokeWidth={11} opacity={0.22} />}
          {/* An edge in the opposite tone, to be seen on any page. A dark one looks heavier. */}
          <path
            d={path}
            strokeWidth={2}
            className="text-text-inverted opacity-85 dark:opacity-45"
          />
          <path data-ink d={path} stroke="none" />
        </g>
      )}
      {(!isDown || type === 'pin') && (
        <g
          data-mark={number}
          transform={`translate(${inside(x, width)} ${inside(y, height)})`}
          className="cursor-move"
        >
          <g className={cn(isNew && 'motion-safe:animate-in motion-safe:zoom-in-50')}>
            <circle r={r + 2} className={cn(!isOthers && 'text-text-inverted')} />
            <circle r={r} className={cn(isOthers && 'text-text-inverted')} />
            <text
              dy=".35em"
              fontSize={12}
              fontWeight={700}
              textAnchor="middle"
              className={cn(!isOthers && 'text-text-inverted')}
            >
              {number}
            </text>
          </g>
        </g>
      )}
    </g>
  );
}

export default memo(Figure);
