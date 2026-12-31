import { useState } from 'react';
import { cn } from '@librechat/client';
import { formatNumber } from 'librechat-data-provider';
import type { KeyboardEvent, PointerEvent, ReactElement, ReactNode } from 'react';
import type { ChartVisual, VisualWords } from 'librechat-data-provider';
import { inkOf } from './series';

interface ExplorerProps {
  visual: ChartVisual;
  words: VisualWords;
  /** Where a point stands, in pixels from the left. */
  place: (index: number) => number;
  /** The point nearest to a place. */
  nearest: (x: number) => number;
  width: number;
  children: (active: number | null) => ReactNode;
}

const MOVES: Record<string, (at: number, last: number) => number> = {
  ArrowRight: (at, last) => Math.min(last, at + 1),
  ArrowUp: (at, last) => Math.min(last, at + 1),
  ArrowLeft: (at) => Math.max(0, at - 1),
  ArrowDown: (at) => Math.max(0, at - 1),
  Home: () => 0,
  End: (_, last) => last,
};

/** Shows the values of one point of a chart, under the pointer or picked with the arrow keys. */
export function Explorer({
  visual: { x, series, unit, title, summary },
  words,
  place,
  nearest,
  width,
  children,
}: ExplorerProps): ReactElement {
  const [picked, setPicked] = useState<number | null>(null);
  const last = x.length - 1;
  const active = picked === null ? null : Math.min(picked, last);
  const values = (index: number) =>
    series.flatMap((item) => {
      const value = item.values[index];
      if (value == null) {
        return item.hidden.includes(index) ? [{ item, text: words.hidden, estimated: false }] : [];
      }
      const estimated = item.projectedFrom !== undefined && index >= item.projectedFrom;
      return [{ item, text: formatNumber(value, unit), estimated }];
    });
  const spoken = (index: number) =>
    [
      x[index],
      ...values(index).map(({ item, text, estimated }) =>
        [item.name, text, estimated && `(${words.estimate})`].filter(Boolean).join(' '),
      ),
    ].join(', ');

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      setPicked(null);
      return;
    }
    const move = MOVES[event.key];
    if (move) {
      event.preventDefault();
      setPicked(move(active ?? last, last));
    }
  };
  const pick = (event: PointerEvent) =>
    setPicked(nearest(event.clientX - event.currentTarget.getBoundingClientRect().left));
  const at = active === null ? 0 : place(active);

  return (
    <div
      dir="ltr"
      role="slider"
      tabIndex={0}
      aria-label={title ?? summary ?? series.map(({ name }) => name).join(', ')}
      aria-valuemin={0}
      aria-valuemax={last}
      aria-valuenow={active ?? last}
      aria-valuetext={spoken(active ?? last)}
      onKeyDown={onKeyDown}
      onPointerDown={pick}
      onPointerMove={pick}
      /* A finger that lifts leaves too; its values stay until the next tap somewhere else. */
      onPointerLeave={({ pointerType }) => pointerType !== 'touch' && setPicked(null)}
      onBlur={() => setPicked(null)}
      className="focus-visible:ring-text-primary relative rounded-sm outline-hidden focus-visible:ring-2 focus-visible:ring-inset"
    >
      {children(active)}
      {active !== null && values(active).length > 0 && (
        <div
          aria-hidden="true"
          style={at > width / 2 ? { right: width - at + 12 } : { left: at + 12 }}
          className="border-border-light bg-surface-primary pointer-events-none absolute top-0 z-10 max-w-[60%] rounded-lg border px-3 py-2 text-xs shadow-lg"
        >
          <div className="text-text-secondary mb-1">{x[active]}</div>
          {values(active).map(({ item, text, estimated }, index) => (
            <div key={index} className="flex items-center gap-2">
              <span className={cn('h-0.5 w-3 shrink-0 rounded-full bg-current', inkOf(item))} />
              <strong className="font-semibold tabular-nums">{text}</strong>
              {(series.length > 1 || estimated) && (
                <span className="text-text-secondary min-w-0 truncate">
                  {[series.length > 1 && item.name, estimated && words.estimate]
                    .filter(Boolean)
                    .join(', ')}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
