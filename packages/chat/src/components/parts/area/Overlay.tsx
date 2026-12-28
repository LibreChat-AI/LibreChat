import { memo, useId } from 'react';
import { brushDiameter } from 'librechat-data-provider';
import type { NamedExoticComponent, ReactElement } from 'react';
import type { TImageEditShape } from 'librechat-data-provider';
import type { Point, RectShape } from '../../../core/area';

/* Black and white in every theme, since they frame the picture and not the page. They are read
 * through `currentColor`, so the masks and the outline use the same two roles. */
const DARK = 'text-surface-media-overlay';
const LIGHT = 'text-text-on-media';

/** The outline's rings, widest first, in screen pixels added to each shape. */
const RINGS = [
  { extra: 8, ink: DARK },
  { extra: 5.5, ink: LIGHT },
  { extra: 2, ink: DARK },
] as const;

const HANDLES = [
  [0, 0],
  [0.5, 0],
  [1, 0],
  [0, 0.5],
  [1, 0.5],
  [0, 1],
  [0.5, 1],
  [1, 1],
] as const;

type Size = { width: number; height: number };
type AreaProps = Size & { shapes: TImageEditShape[]; scale: number };

function Shapes({
  shapes,
  width,
  height,
  extra,
}: Size & { shapes: TImageEditShape[]; extra: number }) {
  return shapes.map((shape, index) => {
    if (shape.type === 'rect') {
      return (
        <rect
          key={index}
          x={shape.x * width}
          y={shape.y * height}
          width={shape.width * width}
          height={shape.height * height}
          fill="currentColor"
          stroke="currentColor"
          strokeWidth={extra}
          strokeLinejoin="round"
        />
      );
    }
    const diameter = brushDiameter(shape.size, width, height) + extra;
    if (shape.points.length === 1) {
      const [[x, y]] = shape.points;
      return (
        <circle key={index} cx={x * width} cy={y * height} r={diameter / 2} fill="currentColor" />
      );
    }
    return (
      <polyline
        key={index}
        points={shape.points.map(([x, y]) => `${x * width},${y * height}`).join(' ')}
        fill="none"
        stroke="currentColor"
        strokeWidth={diameter}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    );
  });
}

/**
 * The selected area over a picture of the given size: hatched, with a light and a dark outline, so
 * it reads on any picture and without colour. `scale` is the zoom, which lines keep clear of.
 */
export const Area: NamedExoticComponent<AreaProps> = memo(function Area({
  shapes,
  width,
  height,
  scale,
}: AreaProps): ReactElement | null {
  const id = useId().replace(/:/g, '');
  if (!shapes.length || !width || !height) {
    return null;
  }
  const px = 1 / scale;
  const frame = { x: -20, y: -20, width: width + 40, height: height + 40 };
  const size = { shapes, width, height };

  return (
    <>
      <defs>
        <mask id={`${id}in`} maskUnits="userSpaceOnUse" {...frame}>
          <g className={LIGHT}>
            <Shapes {...size} extra={0} />
          </g>
        </mask>
        <mask id={`${id}out`} maskUnits="userSpaceOnUse" {...frame}>
          <rect {...frame} fill="currentColor" className={LIGHT} />
          <g className={DARK}>
            <Shapes {...size} extra={0} />
          </g>
        </mask>
        <pattern
          id={`${id}hatch`}
          patternUnits="userSpaceOnUse"
          width={11 * px}
          height={11 * px}
          patternTransform="rotate(45)"
          className={LIGHT}
        >
          <line x1="0" y1="0" x2="0" y2={11 * px} stroke="currentColor" strokeWidth={3 * px} />
        </pattern>
      </defs>
      <g mask={`url(#${id}out)`}>
        {RINGS.map(({ extra, ink }) => (
          <g key={extra} className={ink}>
            <Shapes {...size} extra={extra * px} />
          </g>
        ))}
      </g>
      <g mask={`url(#${id}in)`}>
        <rect {...frame} fill="currentColor" className="text-status-info opacity-50" />
        <rect {...frame} fill={`url(#${id}hatch)`} className="opacity-55" />
      </g>
    </>
  );
});

/** The handles of the rectangle being worked on, and the ring keyboard focus draws around it. */
export function Handles({
  rect,
  width,
  height,
  scale,
}: Size & { rect: RectShape; scale: number }): ReactElement {
  const px = 1 / scale;
  const box = {
    x: rect.x * width,
    y: rect.y * height,
    width: rect.width * width,
    height: rect.height * height,
  };
  const ring = {
    x: box.x - 9 * px,
    y: box.y - 9 * px,
    width: box.width + 18 * px,
    height: box.height + 18 * px,
    rx: 6 * px,
    fill: 'none',
    stroke: 'currentColor',
  };

  return (
    <>
      <g className="opacity-0 group-focus-visible:opacity-100">
        <rect {...ring} strokeWidth={6 * px} className={LIGHT} />
        <rect {...ring} strokeWidth={3 * px} className={DARK} />
      </g>
      {HANDLES.map(([x, y]) => (
        <g key={`${x}-${y}`}>
          <rect
            x={box.x + box.width * x - 5 * px}
            y={box.y + box.height * y - 5 * px}
            width={10 * px}
            height={10 * px}
            fill="currentColor"
            className={LIGHT}
          />
          <rect
            x={box.x + box.width * x - 5 * px}
            y={box.y + box.height * y - 5 * px}
            width={10 * px}
            height={10 * px}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5 * px}
            className={DARK}
          />
        </g>
      ))}
    </>
  );
}

/** The outline of the brush where a mouse or pen hovers. */
export function Cursor({
  at,
  size,
  width,
  height,
  scale,
}: Size & { at: Point; size: number; scale: number }): ReactElement {
  const circle = {
    cx: at[0] * width,
    cy: at[1] * height,
    r: brushDiameter(size, width, height) / 2,
    fill: 'none',
    stroke: 'currentColor',
  };
  return (
    <>
      <circle {...circle} strokeWidth={4 / scale} className={DARK} />
      <circle {...circle} strokeWidth={1.5 / scale} className={LIGHT} />
    </>
  );
}
