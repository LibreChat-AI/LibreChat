import { useRef, useState, useEffect, useCallback, useLayoutEffect } from 'react';
import type React from 'react';

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;
const KEYBOARD_PAN_STEP = 40;
const DRAG_THRESHOLD_PX = 3;
const TOUCH_COMPAT_MOUSE_WINDOW_MS = 500;

interface PanOffset {
  x: number;
  y: number;
}

type StopDragMode = 'commit' | 'discard' | 'revert';

interface UseMermaidZoomOptions {
  containerRef?: React.RefObject<HTMLDivElement | null>;
  panLayerRef?: React.RefObject<HTMLDivElement | null>;
  /** Include `scale(zoom)` on `panLayerRef`; disable when scale lives on a child element. */
  includeScaleInTransform?: boolean;
  /** Whether wheel events zoom only with Ctrl/Meta ('modifier') or always ('always'). */
  wheelZoomMode?: 'modifier' | 'always';
  /** Allow single-finger touch pan always ('always') or only while zoomed in ('zoomed'). */
  touchPanMode?: 'always' | 'zoomed';
  wheelDep?: unknown;
}

export function formatMermaidTransform(pan: PanOffset, zoom: number, includeScale = true): string {
  const translate = `translate(${pan.x}px, ${pan.y}px)`;
  return includeScale ? `${translate} scale(${zoom})` : translate;
}

const INTERACTIVE_TARGET_SELECTOR =
  'button, a, input, textarea, select, [role="button"], [contenteditable="true"]';

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (target == null || typeof target !== 'object') {
    return false;
  }
  let element: Element | null = null;
  if ('closest' in target && typeof target.closest === 'function') {
    element = target as Element;
  } else if ('parentElement' in target) {
    element = (target as Node).parentElement;
  }
  return (
    element != null &&
    typeof element.closest === 'function' &&
    element.closest(INTERACTIVE_TARGET_SELECTOR) != null
  );
}

export default function useMermaidZoom({
  containerRef,
  panLayerRef,
  includeScaleInTransform = true,
  wheelZoomMode = 'modifier',
  touchPanMode = 'always',
  wheelDep,
}: UseMermaidZoomOptions = {}) {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<PanOffset>({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState(false);
  const [containerNode, setContainerNode] = useState<HTMLDivElement | null>(null);

  const activeContainerRef = useRef<HTMLDivElement | null>(null);
  const zoomRef = useRef(zoom);
  const panRef = useRef<PanOffset>(pan);
  const pendingPanRef = useRef<PanOffset | null>(null);
  const frameRef = useRef<number | null>(null);
  const frameWindowRef = useRef<Window | null>(null);
  const isPanningRef = useRef(false);
  const activePointerIdRef = useRef<number | null>(null);
  const activePointerTypeRef = useRef<string | null>(null);
  const lastTouchTimeRef = useRef(0);
  const panStartRef = useRef<PanOffset>({ x: 0, y: 0 });
  const dragOriginPanRef = useRef<PanOffset>({ x: 0, y: 0 });
  const didDragRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const applyTransform = useCallback(
    (nextPan: PanOffset, nextZoom: number) => {
      const layer = panLayerRef?.current;
      if (layer != null) {
        layer.style.transform = formatMermaidTransform(nextPan, nextZoom, includeScaleInTransform);
      }
    },
    [panLayerRef, includeScaleInTransform],
  );

  const cancelPendingFrame = useCallback(() => {
    if (frameRef.current != null) {
      (frameWindowRef.current ?? window).cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      frameWindowRef.current = null;
    }
  }, []);

  const flushPendingPan = useCallback(() => {
    cancelPendingFrame();
    const pending = pendingPanRef.current;
    if (pending == null) {
      return;
    }
    pendingPanRef.current = null;
    panRef.current = pending;
    applyTransform(pending, zoomRef.current);
  }, [applyTransform, cancelPendingFrame]);

  const getContainer = useCallback(
    () => activeContainerRef.current ?? containerRef?.current ?? null,
    [containerRef],
  );

  const stopDrag = useCallback(
    (mode: StopDragMode) => {
      const cleanup = dragCleanupRef.current;
      dragCleanupRef.current = null;
      cleanup?.();

      if (mode === 'revert') {
        cancelPendingFrame();
        pendingPanRef.current = null;
        const origin = dragOriginPanRef.current;
        panRef.current = origin;
        didDragRef.current = false;
        applyTransform(origin, zoomRef.current);
      } else {
        flushPendingPan();
      }

      const container = getContainer();
      const pointerId = activePointerIdRef.current;
      if (container != null && pointerId != null) {
        try {
          if (container.hasPointerCapture?.(pointerId)) {
            container.releasePointerCapture(pointerId);
          }
        } catch {
          // Synthetic or detached pointer events may not support capture release.
        }
      }

      if (activePointerTypeRef.current === 'touch') {
        lastTouchTimeRef.current = Date.now();
      }
      activePointerIdRef.current = null;
      activePointerTypeRef.current = null;
      if (isPanningRef.current) {
        isPanningRef.current = false;
        setIsPanning(false);
      }
      if (mode === 'commit' || mode === 'revert') {
        const settled = panRef.current;
        setPan((prev) => (prev.x === settled.x && prev.y === settled.y ? prev : settled));
      }
    },
    [applyTransform, cancelPendingFrame, flushPendingPan, getContainer],
  );

  const setContainerRef = useCallback(
    (node: HTMLDivElement | null) => {
      activeContainerRef.current = node;
      if (containerRef != null) {
        (containerRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
      }
      if (node == null && isPanningRef.current) {
        stopDrag('discard');
      }
      setContainerNode((prev) => (prev === node ? prev : node));
    },
    [containerRef, stopDrag],
  );

  const applyZoomDelta = useCallback(
    (delta: number) => {
      flushPendingPan();
      const nextZoom = Math.min(Math.max(zoomRef.current + delta, MIN_ZOOM), MAX_ZOOM);
      if (nextZoom === zoomRef.current) {
        return;
      }
      zoomRef.current = nextZoom;
      applyTransform(panRef.current, nextZoom);
      setZoom(nextZoom);
      if (isPanningRef.current) {
        const currentPan = panRef.current;
        setPan((prev) => (prev.x === currentPan.x && prev.y === currentPan.y ? prev : currentPan));
      }
    },
    [applyTransform, flushPendingPan],
  );

  const handleZoomIn = useCallback(() => {
    applyZoomDelta(ZOOM_STEP);
  }, [applyZoomDelta]);

  const handleZoomOut = useCallback(() => {
    applyZoomDelta(-ZOOM_STEP);
  }, [applyZoomDelta]);

  const handleResetZoom = useCallback(() => {
    stopDrag('discard');
    const resetPan = { x: 0, y: 0 };
    panRef.current = resetPan;
    zoomRef.current = 1;
    didDragRef.current = false;
    applyTransform(resetPan, 1);
    setZoom(1);
    setPan(resetPan);
  }, [applyTransform, stopDrag]);

  const handleWheel = useCallback(
    (e: React.WheelEvent) => {
      e.preventDefault();
      const delta = e.deltaY > 0 ? -ZOOM_STEP : ZOOM_STEP;
      applyZoomDelta(delta);
    },
    [applyZoomDelta],
  );

  const schedulePan = useCallback(
    (nextPan: PanOffset, eventWindow: Window) => {
      pendingPanRef.current = nextPan;
      if (frameRef.current != null) {
        return;
      }
      frameWindowRef.current = eventWindow;
      frameRef.current = eventWindow.requestAnimationFrame(() => {
        frameRef.current = null;
        frameWindowRef.current = null;
        const pending = pendingPanRef.current;
        if (pending == null) {
          return;
        }
        pendingPanRef.current = null;
        panRef.current = pending;
        if (panLayerRef != null) {
          applyTransform(pending, zoomRef.current);
        } else {
          setPan(pending);
        }
      });
    },
    [applyTransform, panLayerRef],
  );

  const startDrag = useCallback(
    (clientX: number, clientY: number, pointerId: number | null, pointerType: string | null) => {
      if (isPanningRef.current) {
        stopDrag('commit');
      }

      const container = getContainer();
      /* The diagram can be portaled into another window (the undocked artifacts
       * pane), where pointer events stay in that document and never reach the
       * opener's: drag and release must be observed where the canvas lives. */
      const eventDocument = container?.ownerDocument ?? document;
      const eventWindow = eventDocument.defaultView ?? window;

      didDragRef.current = false;
      activePointerIdRef.current = pointerId;
      activePointerTypeRef.current = pointerType;
      dragOriginPanRef.current = panRef.current;
      panStartRef.current = {
        x: clientX - panRef.current.x,
        y: clientY - panRef.current.y,
      };
      isPanningRef.current = true;
      setIsPanning(true);

      if (pointerId != null && container != null) {
        try {
          container.setPointerCapture?.(pointerId);
        } catch {
          // Ignore synthetic events where pointer capture is unavailable.
        }
      }

      const onMove = (moveClientX: number, moveClientY: number) => {
        const nextPan = {
          x: moveClientX - panStartRef.current.x,
          y: moveClientY - panStartRef.current.y,
        };
        if (
          !didDragRef.current &&
          Math.hypot(
            nextPan.x - dragOriginPanRef.current.x,
            nextPan.y - dragOriginPanRef.current.y,
          ) > DRAG_THRESHOLD_PX
        ) {
          didDragRef.current = true;
        }
        schedulePan(nextPan, eventWindow);
      };

      const onPointerMove = (event: PointerEvent) => {
        if (activePointerIdRef.current != null && event.pointerId !== activePointerIdRef.current) {
          return;
        }
        onMove(event.clientX, event.clientY);
      };
      const onPointerEnd = (event: PointerEvent) => {
        if (activePointerIdRef.current != null && event.pointerId !== activePointerIdRef.current) {
          return;
        }
        stopDrag('commit');
      };
      const onPointerCancel = (event: PointerEvent) => {
        if (activePointerIdRef.current != null && event.pointerId !== activePointerIdRef.current) {
          return;
        }
        /* Native touch scrolling or pinch-zoom cancels the touch pointer; revert any
         * pre-cancel jitter so scrolling across a diagram never accumulates drift. */
        stopDrag(activePointerTypeRef.current === 'touch' ? 'revert' : 'commit');
      };
      const onMouseMove = (event: MouseEvent) => {
        onMove(event.clientX, event.clientY);
      };
      const onMouseUp = () => {
        stopDrag('commit');
      };
      const onBlur = () => {
        stopDrag('commit');
      };

      if (pointerId != null) {
        eventDocument.addEventListener('pointermove', onPointerMove);
        eventDocument.addEventListener('pointerup', onPointerEnd);
        eventDocument.addEventListener('pointercancel', onPointerCancel);
        container?.addEventListener('lostpointercapture', onPointerEnd);
        eventWindow.addEventListener('blur', onBlur);
        dragCleanupRef.current = () => {
          eventDocument.removeEventListener('pointermove', onPointerMove);
          eventDocument.removeEventListener('pointerup', onPointerEnd);
          eventDocument.removeEventListener('pointercancel', onPointerCancel);
          container?.removeEventListener('lostpointercapture', onPointerEnd);
          eventWindow.removeEventListener('blur', onBlur);
        };
      } else {
        eventDocument.addEventListener('mousemove', onMouseMove);
        eventDocument.addEventListener('mouseup', onMouseUp);
        eventWindow.addEventListener('blur', onBlur);
        dragCleanupRef.current = () => {
          eventDocument.removeEventListener('mousemove', onMouseMove);
          eventDocument.removeEventListener('mouseup', onMouseUp);
          eventWindow.removeEventListener('blur', onBlur);
        };
      }
    },
    [getContainer, schedulePan, stopDrag],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.pointerType === 'touch') {
        lastTouchTimeRef.current = Date.now();
      }
      if (activePointerIdRef.current != null && e.pointerId !== activePointerIdRef.current) {
        return;
      }
      if (e.pointerType === 'touch' && touchPanMode === 'zoomed' && zoomRef.current <= 1) {
        return;
      }
      if (e.button !== 0 || isInteractiveTarget(e.target)) {
        return;
      }
      startDrag(e.clientX, e.clientY, e.pointerId, e.pointerType || null);
    },
    [startDrag, touchPanMode],
  );

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (
        isPanningRef.current ||
        Date.now() - lastTouchTimeRef.current < TOUCH_COMPAT_MOUSE_WINDOW_MS ||
        e.button !== 0 ||
        isInteractiveTarget(e.target)
      ) {
        return;
      }
      startDrag(e.clientX, e.clientY, null, 'mouse');
    },
    [startDrag],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || isInteractiveTarget(e.target)) {
        return;
      }
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        handleZoomIn();
        return;
      }
      if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        handleZoomOut();
        return;
      }
      if (
        e.key === '0' &&
        (zoomRef.current !== 1 || panRef.current.x !== 0 || panRef.current.y !== 0)
      ) {
        e.preventDefault();
        handleResetZoom();
        return;
      }

      let dx = 0;
      let dy = 0;
      if (e.key === 'ArrowLeft') {
        dx = KEYBOARD_PAN_STEP;
      } else if (e.key === 'ArrowRight') {
        dx = -KEYBOARD_PAN_STEP;
      } else if (e.key === 'ArrowUp') {
        dy = KEYBOARD_PAN_STEP;
      } else if (e.key === 'ArrowDown') {
        dy = -KEYBOARD_PAN_STEP;
      } else {
        return;
      }

      e.preventDefault();
      flushPendingPan();
      const nextPan = { x: panRef.current.x + dx, y: panRef.current.y + dy };
      panRef.current = nextPan;
      applyTransform(nextPan, zoomRef.current);
      setPan(nextPan);
    },
    [applyTransform, flushPendingPan, handleResetZoom, handleZoomIn, handleZoomOut],
  );

  const consumeDidDrag = useCallback(() => {
    const dragged = didDragRef.current;
    didDragRef.current = false;
    return dragged;
  }, []);

  /* Re-apply the authoritative live transform whenever the canvas remounts (e.g.
   * streaming preview -> final diagram swap, deferred portal mount) or zoom/pan commits. */
  useLayoutEffect(() => {
    applyTransform(panRef.current, zoomRef.current);
  }, [applyTransform, containerNode, wheelDep, zoom, pan]);

  useEffect(() => {
    return () => {
      stopDrag('discard');
    };
  }, [stopDrag]);

  useEffect(() => {
    const container = containerNode ?? containerRef?.current ?? null;
    if (!container) {
      return;
    }
    const onWheel = (e: WheelEvent) => {
      if (wheelZoomMode === 'always' || e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const delta = e.deltaY > 0 ? -ZOOM_STEP : ZOOM_STEP;
        applyZoomDelta(delta);
      }
    };
    const onTouchEnd = (e: PointerEvent) => {
      if (e.pointerType === 'touch') {
        lastTouchTimeRef.current = Date.now();
      }
    };
    container.addEventListener('wheel', onWheel, { passive: false });
    container.addEventListener('pointerup', onTouchEnd, { passive: true });
    container.addEventListener('pointercancel', onTouchEnd, { passive: true });
    return () => {
      container.removeEventListener('wheel', onWheel);
      container.removeEventListener('pointerup', onTouchEnd);
      container.removeEventListener('pointercancel', onTouchEnd);
    };
  }, [applyZoomDelta, containerNode, containerRef, wheelDep, wheelZoomMode]);

  return {
    zoom,
    pan,
    isPanning,
    setContainerRef,
    handleZoomIn,
    handleZoomOut,
    handleResetZoom,
    handleWheel,
    handleMouseDown,
    handlePointerDown,
    handleKeyDown,
    consumeDidDrag,
  };
}
