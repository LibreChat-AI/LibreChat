import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { cn, useLocalize } from '@librechat/client';
import type { ForwardRefExoticComponent, ReactNode, RefAttributes } from 'react';
import type { TImageEditShape } from 'librechat-data-provider';
import type { Dimensions, Edges, Point, RectShape } from '../../../core/area';
import type { AreaTool } from '../../../react/area';
import {
  toPoint,
  moveRect,
  boxOfAll,
  fitShapes,
  resizeRect,
  rectBetween,
  CENTERED_RECT,
} from '../../../core/area';
import { Area, Cursor, Handles } from './Overlay';
import { PICTURE, MAX_ENLARGE } from './stage';

const MAX_ZOOM = 8;
const ZOOM_STEP = 1.25;
const PAN_STEP = 60;
/** How far a rectangle moves or grows per arrow press, as a fraction of the picture. */
const NUDGE = 0.01;
/** The least a brush travels, in screen pixels, before a stroke takes another point. */
const MIN_STEP = 1.5;
const HANDLE_REACH = { mouse: 10, pen: 14, touch: 22 } as const;

type View = { scale: number; x: number; y: number };
const REST: View = { scale: 1, x: 0, y: 0 };

type Drag =
  | { kind: 'stroke'; points: Point[] }
  | { kind: 'draw'; from: Point; to: Point }
  | {
      kind: 'move' | 'resize';
      index: number;
      from: Point;
      base: RectShape;
      rect: RectShape;
      edges: Edges;
    }
  | { kind: 'pan'; x: number; y: number; view: View };

type Pinch = { distance: number; mid: { x: number; y: number }; view: View };

export type SurfaceHandle = {
  /** Returns the view to rest; `false` when it already was. */
  resetZoom: () => boolean;
};

const ARROWS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

function hitRect(
  rect: RectShape,
  [x, y]: Point,
  width: number,
  height: number,
  reach: number,
): { kind: 'move' | 'resize'; edges: Edges } | null {
  const px = x * width;
  const py = y * height;
  const left = rect.x * width;
  const top = rect.y * height;
  const right = left + rect.width * width;
  const bottom = top + rect.height * height;
  if (px < left - reach || px > right + reach || py < top - reach || py > bottom + reach) {
    return null;
  }
  const edges: Edges = {
    left: Math.abs(px - left) <= reach,
    top: Math.abs(py - top) <= reach,
    right: Math.abs(px - right) <= reach,
    bottom: Math.abs(py - bottom) <= reach,
  };
  if (edges.left || edges.top || edges.right || edges.bottom) {
    return { kind: 'resize', edges };
  }
  return { kind: 'move', edges: { left: true, top: true, right: true, bottom: true } };
}

function insideRect(rect: RectShape, [x, y]: Point): boolean {
  return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
}

/**
 * Picks which rectangle a pointer hits: prefers rectangles containing the pointer (upper wins on
 * overlap), then outer handle reach (active first since its handles are shown). Brush strokes are
 * never picked.
 */
function pickRect(
  shapes: TImageEditShape[],
  active: number,
  point: Point,
  width: number,
  height: number,
  reach: number,
): { index: number; rect: RectShape; kind: 'move' | 'resize'; edges: Edges } | null {
  for (let i = shapes.length - 1; i >= 0; i--) {
    const shape = shapes[i];
    if (shape.type !== 'rect' || !insideRect(shape, point)) {
      continue;
    }
    const hit = hitRect(shape, point, width, height, reach);
    if (hit) {
      return { index: i, rect: shape, ...hit };
    }
  }
  if (active >= 0 && shapes[active]?.type === 'rect') {
    const rect = shapes[active] as RectShape;
    const hit = hitRect(rect, point, width, height, reach);
    if (hit) {
      return { index: active, rect, ...hit };
    }
  }
  for (let i = shapes.length - 1; i >= 0; i--) {
    const shape = shapes[i];
    if (i === active || shape.type !== 'rect') {
      continue;
    }
    const hit = hitRect(shape, point, width, height, reach);
    if (hit) {
      return { index: i, rect: shape, ...hit };
    }
  }
  return null;
}

type SurfaceProps = {
  src?: string;
  alt: string;
  /** Names the drawing surface and says how to use it. */
  label: string;
  shapes: TImageEditShape[];
  tool: AreaTool;
  size: number;
  readOnly: boolean;
  /** `coalesce` joins a run of small changes, such as arrow presses, into one step of undo. */
  onChange: (shapes: TImageEditShape[], coalesce?: string) => void;
  onError: () => void;
  /** Drawn above the area, such as the label of a running edit. */
  children?: ReactNode;
};

/**
 * The picture with the area drawn on it, fitted to the space it gets. One pointer draws, two move
 * and zoom; with a keyboard, a rectangle is added, moved and resized.
 */
const Surface: ForwardRefExoticComponent<SurfaceProps & RefAttributes<SurfaceHandle>> = forwardRef<
  SurfaceHandle,
  SurfaceProps
>(function Surface(
  { src, alt, label, shapes, tool, size, readOnly, onChange, onError, children },
  ref,
) {
  const localize = useLocalize();
  const frameRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<Pinch | null>(null);
  const drag = useRef<Drag | null>(null);
  const spaceHeld = useRef(false);
  const [natural, setNatural] = useState<{ src?: string; width: number; height: number }>();
  const [frame, setFrame] = useState({ width: 0, height: 0 });
  const [view, setView] = useState<View>(REST);
  const [draft, setDraft] = useState<Drag | null>(null);
  const [hover, setHover] = useState<Point | null>(null);
  const [selected, setSelected] = useState<number | null>(null);

  const known = natural && natural.src === src ? natural : null;
  const dims: Dimensions | undefined = known
    ? { width: known.width, height: known.height }
    : undefined;
  const fit = known
    ? Math.min(MAX_ENLARGE, frame.width / known.width, frame.height / known.height)
    : 0;
  const sized = known != null && frame.width > 0 && frame.height > 0;
  const width = sized ? Math.max(1, Math.floor(known.width * fit)) : 0;
  const height = sized ? Math.max(1, Math.floor(known.height * fit)) : 0;

  const rectIndices: number[] = [];
  for (let i = 0; i < shapes.length; i++) {
    if (shapes[i].type === 'rect') {
      rectIndices.push(i);
    }
  }
  const active =
    selected != null && shapes[selected]?.type === 'rect'
      ? selected
      : (rectIndices[rectIndices.length - 1] ?? -1);
  const activeRectPos = active === -1 ? 0 : rectIndices.indexOf(active) + 1;
  const announcement =
    !readOnly && tool === 'rect' && activeRectPos > 0
      ? localize('com_ui_area_rectangle_selected', {
          0: String(activeRectPos),
          1: String(rectIndices.length),
        })
      : '';

  const clampView = useCallback(
    ({ scale, x, y }: View): View => {
      const zoom = Math.min(MAX_ZOOM, Math.max(1, scale));
      const maxX = Math.max(0, (width * zoom - frame.width) / 2);
      const maxY = Math.max(0, (height * zoom - frame.height) / 2);
      return {
        scale: zoom,
        x: Math.min(maxX, Math.max(-maxX, x)),
        y: Math.min(maxY, Math.max(-maxY, y)),
      };
    },
    [width, height, frame.width, frame.height],
  );

  useEffect(() => {
    const node = frameRef.current;
    if (!node) {
      return;
    }
    const measure = () => setFrame({ width: node.clientWidth, height: node.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => setView((current) => clampView(current)), [clampView]);
  useEffect(() => setView(REST), [src]);

  /** Zooms so that what is under the given screen point stays under it. */
  const zoomAt = useCallback(
    (factor: number, clientX?: number, clientY?: number) => {
      const box = frameRef.current?.getBoundingClientRect();
      if (!box) {
        return;
      }
      const qx = clientX == null ? 0 : clientX - box.left - box.width / 2;
      const qy = clientY == null ? 0 : clientY - box.top - box.height / 2;
      setView((current) => {
        const scale = Math.min(MAX_ZOOM, Math.max(1, current.scale * factor));
        const ratio = scale / current.scale;
        return clampView({
          scale,
          x: qx - (qx - current.x) * ratio,
          y: qy - (qy - current.y) * ratio,
        });
      });
    },
    [clampView],
  );

  useImperativeHandle(
    ref,
    () => ({
      resetZoom: () => {
        if (view.scale === 1) {
          return false;
        }
        setView(REST);
        return true;
      },
    }),
    [view.scale],
  );

  useEffect(() => {
    const node = frameRef.current;
    if (!node) {
      return;
    }
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      zoomAt(event.deltaY > 0 ? 0.9 : 1.1, event.clientX, event.clientY);
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => node.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  const locate = (clientX: number, clientY: number): { point: Point; inside: boolean } => {
    const box = layerRef.current?.getBoundingClientRect();
    if (!box || !box.width || !box.height) {
      return { point: [0, 0], inside: false };
    }
    const x = (clientX - box.left) / box.width;
    const y = (clientY - box.top) / box.height;
    return { point: toPoint(x, y), inside: x >= 0 && x <= 1 && y >= 0 && y <= 1 };
  };

  const hold = (next: Drag | null) => {
    drag.current = next;
    setDraft(next);
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const pans = event.pointerType === 'mouse' && (event.button === 1 || spaceHeld.current);
    if (event.pointerType === 'mouse' && event.button !== 0 && !pans) {
      return;
    }
    event.preventDefault();
    frameRef.current?.focus({ preventScroll: true });
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      /* A synthetic pointer cannot be captured. */
    }
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointers.current.size === 2) {
      const [a, b] = Array.from(pointers.current.values());
      hold(null);
      pinch.current = {
        distance: Math.hypot(b.x - a.x, b.y - a.y) || 1,
        mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        view,
      };
      return;
    }
    if (pointers.current.size > 2 || pinch.current) {
      return;
    }
    if (pans) {
      hold({ kind: 'pan', x: event.clientX, y: event.clientY, view });
      return;
    }
    const { point, inside } = locate(event.clientX, event.clientY);
    if (readOnly || !inside) {
      return;
    }
    if (tool === 'brush') {
      hold({ kind: 'stroke', points: [point] });
      return;
    }
    const reach =
      HANDLE_REACH[event.pointerType as keyof typeof HANDLE_REACH] ?? HANDLE_REACH.mouse;
    const picked = pickRect(shapes, active, point, width * view.scale, height * view.scale, reach);
    if (picked) {
      if (picked.index !== active) {
        setSelected(picked.index);
      }
      hold({
        kind: picked.kind,
        edges: picked.edges,
        index: picked.index,
        from: point,
        base: picked.rect,
        rect: picked.rect,
      });
      return;
    }
    hold({ kind: 'draw', from: point, to: point });
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const { clientX, clientY } = event;
    if (pointers.current.has(event.pointerId)) {
      pointers.current.set(event.pointerId, { x: clientX, y: clientY });
    }
    const start = pinch.current;
    if (start && pointers.current.size >= 2) {
      const box = frameRef.current?.getBoundingClientRect();
      if (!box) {
        return;
      }
      const [a, b] = Array.from(pointers.current.values());
      const scale = Math.min(
        MAX_ZOOM,
        Math.max(1, (start.view.scale * Math.hypot(b.x - a.x, b.y - a.y)) / start.distance),
      );
      const ratio = scale / start.view.scale;
      const centerX = box.left + box.width / 2;
      const centerY = box.top + box.height / 2;
      setView(
        clampView({
          scale,
          x: (a.x + b.x) / 2 - centerX - (start.mid.x - centerX - start.view.x) * ratio,
          y: (a.y + b.y) / 2 - centerY - (start.mid.y - centerY - start.view.y) * ratio,
        }),
      );
      return;
    }

    const { point, inside } = locate(clientX, clientY);
    setHover(event.pointerType !== 'touch' && inside ? point : null);
    const current = drag.current;
    if (!current) {
      return;
    }
    if (current.kind === 'pan') {
      setView(
        clampView({
          scale: current.view.scale,
          x: current.view.x + clientX - current.x,
          y: current.view.y + clientY - current.y,
        }),
      );
      return;
    }
    if (current.kind === 'stroke') {
      const [lastX, lastY] = current.points[current.points.length - 1];
      const travelled = Math.hypot(
        (point[0] - lastX) * width * view.scale,
        (point[1] - lastY) * height * view.scale,
      );
      if (travelled >= MIN_STEP) {
        hold({ kind: 'stroke', points: [...current.points, point] });
      }
      return;
    }
    if (current.kind === 'draw') {
      hold({ ...current, to: point });
      return;
    }
    const dx = point[0] - current.from[0];
    const dy = point[1] - current.from[1];
    hold({
      ...current,
      rect:
        current.kind === 'move'
          ? moveRect(current.base, dx, dy)
          : resizeRect(current.base, current.edges, dx, dy),
    });
  };

  const commit = (current: Drag) => {
    if (current.kind === 'stroke') {
      onChange(fitShapes([...shapes, { type: 'brush', size, points: current.points }], dims));
      return;
    }
    if (current.kind === 'draw') {
      const rect = rectBetween(current.from, current.to);
      if (!rect) {
        return;
      }
      const next = fitShapes([...shapes, rect], dims);
      const nextIndex = next.map((shape) => shape.type).lastIndexOf('rect');
      setSelected(nextIndex === -1 ? null : nextIndex);
      onChange(next);
      return;
    }
    if (current.kind === 'move' || current.kind === 'resize') {
      const { base, rect, index } = current;
      if (
        rect.x !== base.x ||
        rect.y !== base.y ||
        rect.width !== base.width ||
        rect.height !== base.height
      ) {
        onChange(shapes.map((shape, at) => (at === index ? rect : shape)));
      }
      setSelected(index);
    }
  };

  const release = (event: React.PointerEvent<HTMLDivElement>, keep: boolean) => {
    if (!pointers.current.delete(event.pointerId)) {
      return;
    }
    if (pinch.current) {
      /* The finger left over from a zoom draws nothing until all are lifted. */
      if (pointers.current.size === 0) {
        pinch.current = null;
      }
      return;
    }
    const current = drag.current;
    hold(null);
    if (current && keep) {
      commit(current);
    }
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    /* Allow AltGr on layouts where `[` or `]` requires it, while ignoring Ctrl/Meta shortcuts. */
    if (
      (event.key === '[' || event.key === ']') &&
      !event.metaKey &&
      (!event.ctrlKey || event.altKey)
    ) {
      if (tool === 'rect' && !readOnly && rectIndices.length > 1) {
        event.preventDefault();
        const pos = rectIndices.indexOf(active);
        const step = event.key === ']' ? 1 : -1;
        const nextPos = (pos + step + rectIndices.length) % rectIndices.length;
        setSelected(rectIndices[nextPos]);
      }
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      zoomAt(ZOOM_STEP);
      return;
    }
    if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      zoomAt(1 / ZOOM_STEP);
      return;
    }
    if (event.key === '0') {
      event.preventDefault();
      setView(REST);
      return;
    }
    if (event.key === ' ') {
      event.preventDefault();
      spaceHeld.current = true;
    }
    const arrow = ARROWS[event.key];
    if (tool === 'brush' || readOnly) {
      if (arrow && view.scale > 1) {
        event.preventDefault();
        setView(
          clampView({ ...view, x: view.x - arrow[0] * PAN_STEP, y: view.y - arrow[1] * PAN_STEP }),
        );
      }
      return;
    }
    if (event.key === 'Enter' || (arrow && active === -1)) {
      event.preventDefault();
      const next = fitShapes([...shapes, CENTERED_RECT], dims);
      const nextIndex = next.map((shape) => shape.type).lastIndexOf('rect');
      setSelected(nextIndex === -1 ? null : nextIndex);
      onChange(next);
      return;
    }
    if (active === -1) {
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      setSelected(null);
      onChange(shapes.filter((_, at) => at !== active));
      return;
    }
    if (!arrow) {
      return;
    }
    event.preventDefault();
    const [dx, dy] = [arrow[0] * NUDGE, arrow[1] * NUDGE];
    const rect = shapes[active] as RectShape;
    const next = event.shiftKey
      ? resizeRect(rect, { right: true, bottom: true }, dx, dy)
      : moveRect(rect, dx, dy);
    onChange(
      shapes.map((shape, at) => (at === active ? next : shape)),
      `${event.shiftKey ? 'resize' : 'move'}${active}`,
    );
  };

  /* The drawing as it looks while the pointer is still down. */
  let shown = shapes;
  let handled = active === -1 ? null : (shapes[active] as RectShape);
  if (draft?.kind === 'stroke') {
    shown = [...shapes, { type: 'brush', size, points: draft.points }];
  } else if (draft?.kind === 'draw') {
    handled = rectBetween(draft.from, draft.to);
    shown = handled ? [...shapes, handled] : shapes;
  } else if (draft?.kind === 'move' || draft?.kind === 'resize') {
    handled = draft.rect;
    shown = shapes.map((shape, at) => (at === draft.index ? draft.rect : shape));
  }

  let cursor = tool === 'brush' ? 'cursor-none' : 'cursor-crosshair';
  if (draft?.kind === 'pan') {
    cursor = 'cursor-grabbing';
  } else if (readOnly) {
    cursor = 'cursor-default';
  }

  return (
    /* A drawing surface has its own keys and pointers, which `application` hands through. */
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={frameRef}
      role="application"
      aria-label={label}
      tabIndex={0}
      className={cn(
        'group relative flex min-h-0 w-full flex-1 touch-none items-center justify-center self-stretch overflow-hidden rounded-lg outline-hidden select-none',
        /* Said again for focus, or the dark theme's global focus outline paints over the ring. */
        'focus-visible:outline-hidden',
        /* A rectangle that takes the keys shows the focus on itself. */
        !(tool === 'rect' && handled && !readOnly) &&
          'focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:ring-inset',
      )}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => release(event, true)}
      onPointerCancel={(event) => release(event, false)}
      onPointerLeave={() => setHover(null)}
      onKeyDown={onKeyDown}
      onKeyUp={(event) => {
        if (event.key === ' ') {
          spaceHeld.current = false;
        }
      }}
      onBlur={() => {
        spaceHeld.current = false;
      }}
    >
      <div
        ref={layerRef}
        data-testid="area-picture"
        className={cn('absolute', cursor)}
        style={{
          width,
          height,
          transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
        }}
      >
        <img
          src={src}
          alt={alt}
          draggable={false}
          decoding="async"
          onError={onError}
          onLoad={(event) =>
            setNatural({
              src,
              width: event.currentTarget.naturalWidth,
              height: event.currentTarget.naturalHeight,
            })
          }
          className={cn('block size-full', PICTURE)}
        />
        <svg
          aria-hidden="true"
          viewBox={`0 0 ${width || 1} ${height || 1}`}
          className="pointer-events-none absolute inset-0 size-full overflow-visible"
        >
          <Area shapes={shown} width={width} height={height} scale={view.scale} />
          {tool === 'rect' && !readOnly && handled && (
            <Handles rect={handled} width={width} height={height} scale={view.scale} />
          )}
          {tool === 'brush' && !readOnly && hover && (
            <Cursor at={hover} size={size} width={width} height={height} scale={view.scale} />
          )}
        </svg>
        {children != null && (
          <Pinned shapes={shapes} dims={dims} scale={view.scale}>
            {children}
          </Pinned>
        )}
      </div>
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </span>
    </div>
  );
});

export default Surface;

/** Places its content just above the selected area, or below it where there is no room. */
function Pinned({
  shapes,
  dims,
  scale,
  children,
}: {
  shapes: TImageEditShape[];
  dims?: Dimensions;
  scale: number;
  children: ReactNode;
}) {
  const box = boxOfAll(shapes, dims);
  if (!box) {
    return null;
  }
  const above = box.y > 0.14;
  const x = Math.min(0.85, Math.max(0.15, box.x + box.width / 2));
  const y = above ? box.y : Math.min(0.86, box.y + box.height);
  return (
    <div
      className="pointer-events-none absolute flex justify-center"
      style={{
        left: `${x * 100}%`,
        top: `${y * 100}%`,
        transform: `translate(-50%, ${above ? 'calc(-100% - 12px)' : '12px'}) scale(${1 / scale})`,
      }}
    >
      {children}
    </div>
  );
}
