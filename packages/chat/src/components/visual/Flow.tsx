import { useId, useMemo } from 'react';
import { cn } from '@librechat/client';
import type { FlowVisual } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import type { Measure, PlacedBox } from './layout';
import { DETAIL, DETAIL_LINE, LABEL_LINE, placeFlow } from './layout';
import { useWidth } from './size';

export interface FlowProps {
  visual: FlowVisual;
}

/** Text sizes as `text-sm` and `text-xs` give them; the drawing is laid out in the same pixels. */
function measureIn(node: HTMLElement | null): Measure {
  const pen = document.createElement('canvas').getContext('2d');
  const family = node ? getComputedStyle(node).fontFamily : 'sans-serif';
  return (text, size, weight) => {
    if (!pen) {
      return text.length * size * 0.55;
    }
    pen.font = `${weight} ${size}px ${family}`;
    return pen.measureText(text).width;
  };
}

function Box({ box }: { box: PlacedBox }) {
  const top = box.y - box.height / 2;
  const round = box.type === 'start' || box.type === 'end';
  const more = top + 24 + box.lines.length * LABEL_LINE - 1;
  return (
    <g>
      <rect
        x={box.x - box.width / 2}
        y={top}
        width={box.width}
        height={box.height}
        rx={round ? Math.min(box.height / 2, 22) : 9}
        className={cn(
          box.type === 'decision'
            ? 'fill-series-1/10 stroke-series-1/60'
            : 'fill-surface-secondary stroke-border-medium',
        )}
      />
      {box.lines.map((line, index) => (
        <text
          key={index}
          x={box.x}
          y={top + 24 + index * LABEL_LINE}
          textAnchor="middle"
          fontSize={14}
          className="fill-text-primary font-medium"
        >
          {line}
        </text>
      ))}
      {box.more.map((line, index) => (
        <text
          key={index}
          x={box.x}
          y={more + index * DETAIL_LINE}
          textAnchor="middle"
          fontSize={DETAIL}
          className="fill-text-secondary"
        >
          {line}
        </text>
      ))}
    </g>
  );
}

/** Boxes and the arrows between them. A drawing wider than the chat is made smaller. */
export default function Flow({ visual }: FlowProps): ReactElement {
  const [box, width] = useWidth();
  const tip = useId();
  const placed = useMemo(
    () => (width > 0 ? placeFlow(visual, width, measureIn(box.current)) : null),
    [visual, width, box],
  );
  return (
    <div ref={box} dir="ltr">
      {placed && (
        <svg
          width={placed.width}
          height={placed.height}
          viewBox={`0 0 ${placed.width} ${placed.height}`}
          aria-hidden="true"
          className="block h-auto max-w-full"
        >
          <defs>
            <marker
              id={tip}
              viewBox="0 0 8 8"
              refX={7}
              refY={4}
              markerWidth={7}
              markerHeight={7}
              orient="auto"
            >
              <path
                d="M1 1L7 4L1 7"
                fill="none"
                strokeWidth={1.4}
                strokeLinecap="round"
                strokeLinejoin="round"
                className="stroke-text-secondary"
              />
            </marker>
          </defs>
          {placed.arrows.map(({ path, label }, index) => (
            <g key={index}>
              <path
                d={path}
                fill="none"
                strokeWidth={1.25}
                markerEnd={`url(#${tip})`}
                className="stroke-text-secondary"
              />
              {label && (
                <text
                  x={label.x}
                  y={label.y + 4}
                  textAnchor="middle"
                  fontSize={DETAIL}
                  className="fill-text-secondary"
                >
                  {label.text}
                </text>
              )}
            </g>
          ))}
          {placed.boxes.map((entry) => (
            <Box key={entry.id} box={entry} />
          ))}
        </svg>
      )}
    </div>
  );
}
