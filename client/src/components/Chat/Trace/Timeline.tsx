import {
  memo,
  useId,
  useRef,
  useMemo,
  useState,
  useEffect,
  useCallback,
  useLayoutEffect,
} from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import type { TraceModel, TraceScale, TraceWindow } from './model';
import {
  spanOf,
  boundsOf,
  turnSpan,
  ZOOM_STEP,
  zoomWindow,
  panWindow,
  assignLanes,
  clampWindow,
  minimumSpan,
  sequenceLane,
} from './model';
import { useTraceFormat } from './format';
import { appearanceOf } from './kinds';
import { useLocalize } from '~/hooks';

const LANE_COUNT = 8;
const LANE_HEIGHT = 5;
const LANE_GAP = 1;
const TOP_PADDING = 6;
const DRAG_THRESHOLD_PX = 3;
const SELECTION_EDGE_PX = 2;
const TICKS = [0, 0.25, 0.5, 0.75, 1];

type Drag = {
  origin: number;
  current: number;
  moved: boolean;
  pointerId: number;
  left: number;
  width: number;
};

const clampFraction = (fraction: number) => Math.min(Math.max(fraction, 0), 1);
const scaleRatio = (fraction: number) => Math.round(clampFraction(fraction) * 1e6) / 1e6;
const percent = (fraction: number) => `${clampFraction(fraction) * 100}%`;

/**
 * The pinned overview of the whole trace. It always draws every shown record
 * at full scale; the focused interval is an overlay the ledger follows. On the
 * sequence scale every record is one equal block, so a quick tool call beside a
 * long model call stays visible.
 */
function Timeline({
  model,
  scale,
  view,
  onViewChange,
}: {
  model: TraceModel;
  scale: TraceScale;
  view: TraceWindow | null;
  onViewChange: (view: TraceWindow | null) => void;
}) {
  const localize = useLocalize();
  const format = useTraceFormat();
  const hintId = useId();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const leftScrimRef = useRef<HTMLDivElement>(null);
  const rightScrimRef = useRef<HTMLDivElement>(null);
  const draftStartEdgeRef = useRef<HTMLDivElement>(null);
  const draftEndEdgeRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const draftRangeRef = useRef<{ from: number; to: number } | null>(null);
  const frameRef = useRef<number | null>(null);
  const [isDrafting, setIsDrafting] = useState(false);

  const bounds = useMemo(() => boundsOf(model, scale), [model, scale]);
  const span = Math.max(bounds.end - bounds.start, 1);
  const minSpan = minimumSpan(bounds, scale);
  const lanes = useMemo(
    () => (scale === 'time' ? assignLanes(model, LANE_COUNT) : null),
    [model, scale],
  );
  const records = useMemo(() => [...model.nodes.values()].filter((node) => node.shown), [model]);
  const toFraction = useCallback(
    (position: number) => (position - bounds.start) / span,
    [bounds.start, span],
  );
  const recordRects = useMemo(
    () => (
      <>
        {model.turns.map((turn) => (
          <rect
            key={turn.key}
            x={percent(toFraction(turnSpan(turn, scale).start))}
            y={0}
            width={1}
            height="100%"
            className="fill-border-medium"
          />
        ))}
        {records.map((node) => {
          const { record } = node;
          const lane = lanes?.get(record.id) ?? sequenceLane(record);
          const y = TOP_PADDING + lane * (LANE_HEIGHT + LANE_GAP);
          const fill = record.status === 'error' ? 'fill-status-error' : appearanceOf(record).fill;
          if (scale === 'time' && node.end == null) {
            return (
              <rect
                key={record.id}
                x={percent(toFraction(node.start))}
                y={y - 1}
                width={3}
                height={LANE_HEIGHT + 2}
                className={fill}
              />
            );
          }
          const recordSpan = spanOf(node, scale);
          return (
            <rect
              key={record.id}
              x={percent(toFraction(recordSpan.start))}
              y={y}
              width={`${Math.max(((recordSpan.end - recordSpan.start) / span) * 100, 0.15)}%`}
              height={LANE_HEIGHT}
              rx={1}
              className={fill}
            />
          );
        })}
      </>
    ),
    [model.turns, records, lanes, scale, span, toFraction],
  );
  const tick = (fraction: number) =>
    scale === 'sequence' ? String(Math.round(span * fraction)) : format.duration(span * fraction);

  const committed = useMemo(
    () =>
      view != null
        ? { from: clampFraction(toFraction(view.start)), to: clampFraction(toFraction(view.end)) }
        : null,
    [toFraction, view],
  );

  const cancelPendingFrame = useCallback(() => {
    if (frameRef.current != null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
  }, []);

  const applyDraftOverlay = useCallback((from: number, to: number, width: number) => {
    const start = clampFraction(from);
    const end = clampFraction(to);
    if (leftScrimRef.current != null) {
      leftScrimRef.current.style.transform = `scaleX(${scaleRatio(start)})`;
    }
    if (rightScrimRef.current != null) {
      rightScrimRef.current.style.transform = `scaleX(${scaleRatio(1 - end)})`;
    }
    if (draftStartEdgeRef.current != null) {
      draftStartEdgeRef.current.style.transform = `translateX(${start * width}px)`;
    }
    if (draftEndEdgeRef.current != null) {
      draftEndEdgeRef.current.style.transform = `translateX(${Math.max(0, end * width - SELECTION_EDGE_PX)}px)`;
    }
  }, []);

  const releaseCapture = useCallback((target: HTMLDivElement | null, pointerId: number) => {
    try {
      if (target?.hasPointerCapture?.(pointerId)) {
        target.releasePointerCapture(pointerId);
      }
    } catch {
      // Synthetic or detached pointer events may not support capture release.
    }
  }, []);

  const clearDrag = useCallback(() => {
    cancelPendingFrame();
    const active = dragRef.current;
    dragRef.current = null;
    draftRangeRef.current = null;
    if (active != null) {
      releaseCapture(surfaceRef.current, active.pointerId);
    }
    setIsDrafting(false);
  }, [cancelPendingFrame, releaseCapture]);

  /* Sync imperatively driven overlay transforms when entering or leaving a draft
   * (including when a cancelled drag returns to an unchanged committed `view`). */
  useLayoutEffect(() => {
    if (isDrafting) {
      const range = draftRangeRef.current;
      const drag = dragRef.current;
      if (range != null && drag != null) {
        applyDraftOverlay(range.from, range.to, drag.width);
      }
      return;
    }
    if (committed != null) {
      if (leftScrimRef.current != null) {
        leftScrimRef.current.style.transform = `scaleX(${scaleRatio(committed.from)})`;
      }
      if (rightScrimRef.current != null) {
        rightScrimRef.current.style.transform = `scaleX(${scaleRatio(1 - committed.to)})`;
      }
    }
  }, [applyDraftOverlay, committed, isDrafting]);

  /* Keep cached surface bounds fresh only if layout actually resizes mid-drag. */
  useEffect(() => {
    if (!isDrafting) {
      return;
    }
    const surface = surfaceRef.current;
    if (surface == null) {
      return;
    }
    const refreshBounds = () => {
      const drag = dragRef.current;
      if (drag == null) {
        return;
      }
      const rect = surface.getBoundingClientRect();
      if (rect.width <= 0) {
        return;
      }
      drag.left = rect.left;
      drag.width = rect.width;
      const range = draftRangeRef.current;
      if (range != null) {
        applyDraftOverlay(range.from, range.to, drag.width);
      }
    };
    let initialObservation = true;
    const observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (initialObservation) {
              initialObservation = false;
              return;
            }
            refreshBounds();
          })
        : null;
    observer?.observe(surface);
    window.addEventListener('resize', refreshBounds);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', refreshBounds);
    };
  }, [applyDraftOverlay, isDrafting]);

  /* Drop an in-flight brush scrub if the axis scale or bounds change underneath it. */
  useEffect(() => {
    clearDrag();
  }, [scale, bounds.start, bounds.end, clearDrag]);

  useEffect(() => clearDrag, [clearDrag]);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) {
      return;
    }
    /** Registered natively: React's wheel listener is passive and cannot stop page scroll. */
    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) {
        return;
      }
      event.preventDefault();
      const rect = surface.getBoundingClientRect();
      const fraction = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0.5;
      const anchor = bounds.start + clampFraction(fraction) * span;
      const factor = event.deltaY > 0 ? 1 / ZOOM_STEP : ZOOM_STEP;
      onViewChange(zoomWindow(bounds, view, factor, anchor, minSpan));
    };
    surface.addEventListener('wheel', handleWheel, { passive: false });
    return () => surface.removeEventListener('wheel', handleWheel);
  }, [bounds, span, minSpan, view, onViewChange]);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }
    if (dragRef.current != null) {
      clearDrag();
    }
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) {
      return;
    }
    const origin = clampFraction((event.clientX - rect.left) / rect.width);
    dragRef.current = {
      origin,
      current: origin,
      moved: false,
      pointerId: event.pointerId,
      left: rect.left,
      width: rect.width,
    };
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Ignore synthetic events where pointer capture is unavailable.
    }
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    drag.current = clampFraction((event.clientX - drag.left) / drag.width);
    const crossedThreshold =
      drag.moved || Math.abs(drag.current - drag.origin) * drag.width > DRAG_THRESHOLD_PX;
    if (!crossedThreshold) {
      return;
    }
    const wasMoved = drag.moved;
    drag.moved = true;
    draftRangeRef.current = {
      from: Math.min(drag.origin, drag.current),
      to: Math.max(drag.origin, drag.current),
    };
    if (!wasMoved) {
      setIsDrafting(true);
      return;
    }
    if (frameRef.current == null) {
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
        const range = draftRangeRef.current;
        const active = dragRef.current;
        if (range != null && active != null) {
          applyDraftOverlay(range.from, range.to, active.width);
        }
      });
    }
  };

  const finishDrag = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    cancelPendingFrame();
    dragRef.current = null;
    draftRangeRef.current = null;
    releaseCapture(event.currentTarget, event.pointerId);
    setIsDrafting(false);
    if (!drag.moved) {
      return;
    }
    const from = Math.min(drag.origin, drag.current);
    const to = Math.max(drag.origin, drag.current);
    onViewChange(
      clampWindow(
        { start: bounds.start + from * span, end: bounds.start + to * span },
        bounds,
        minSpan,
      ),
    );
  };

  const cancelDrag = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    cancelPendingFrame();
    dragRef.current = null;
    draftRangeRef.current = null;
    releaseCapture(event.currentTarget, event.pointerId);
    setIsDrafting(false);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      onViewChange(zoomWindow(bounds, view, ZOOM_STEP, undefined, minSpan));
    } else if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      onViewChange(zoomWindow(bounds, view, 1 / ZOOM_STEP, undefined, minSpan));
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      onViewChange(panWindow(bounds, view, event.key === 'ArrowLeft' ? -1 : 1, minSpan));
    } else if (event.key === 'Escape' && view != null) {
      event.preventDefault();
      event.stopPropagation();
      onViewChange(null);
    }
  };

  const showOverlay = isDrafting || committed != null;

  return (
    <div className="flex flex-col gap-1">
      <div
        ref={surfaceRef}
        role="group"
        tabIndex={0}
        aria-label={localize('com_ui_trace_overview')}
        aria-describedby={hintId}
        data-testid="trace-overview"
        dir="ltr"
        data-scale={scale}
        onKeyDown={handleKeyDown}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={cancelDrag}
        onLostPointerCapture={cancelDrag}
        onDoubleClick={() => onViewChange(null)}
        onContextMenu={(event) => {
          if (view != null) {
            event.preventDefault();
            onViewChange(null);
          }
        }}
        className="border-border-light bg-surface-primary-alt focus-visible:ring-focus-control relative h-[60px] cursor-crosshair touch-none overflow-hidden rounded-lg border select-none focus-visible:ring-2 focus-visible:outline-hidden"
      >
        <svg className="absolute inset-0 h-full w-full" aria-hidden="true">
          {recordRects}
        </svg>
        {showOverlay && (
          <>
            <div
              ref={leftScrimRef}
              className="bg-presentation/60 pointer-events-none absolute inset-0 origin-left"
              style={
                committed != null
                  ? { transform: `scaleX(${scaleRatio(committed.from)})` }
                  : undefined
              }
            />
            <div
              ref={rightScrimRef}
              className="bg-presentation/60 pointer-events-none absolute inset-0 origin-right"
              style={
                committed != null
                  ? { transform: `scaleX(${scaleRatio(1 - committed.to)})` }
                  : undefined
              }
            />
            {isDrafting ? (
              <div
                data-testid="trace-overview-selection"
                data-draft="true"
                className="pointer-events-none absolute inset-0"
              >
                <div
                  ref={draftStartEdgeRef}
                  className="border-border-xheavy absolute inset-y-0 left-0 w-0 border-l-2 border-dashed"
                />
                <div
                  ref={draftEndEdgeRef}
                  className="border-border-xheavy absolute inset-y-0 left-0 w-0 border-l-2 border-dashed"
                />
              </div>
            ) : (
              committed != null && (
                <div
                  data-testid="trace-overview-selection"
                  className="border-border-xheavy pointer-events-none absolute inset-y-0 border-x-2"
                  style={{
                    left: percent(committed.from),
                    width: percent(committed.to - committed.from),
                  }}
                />
              )
            )}
          </>
        )}
      </div>
      <div
        dir="ltr"
        className="text-text-secondary text-2xs flex justify-between tabular-nums"
        aria-hidden="true"
      >
        {TICKS.map((fraction) => (
          <span key={fraction}>{tick(fraction)}</span>
        ))}
      </div>
      <p id={hintId} className="sr-only">
        {localize('com_ui_trace_overview_hint')}
      </p>
    </div>
  );
}

export default memo(Timeline);
