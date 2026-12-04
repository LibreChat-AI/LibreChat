import { useRef, useState, useEffect, useCallback, useLayoutEffect } from 'react';
import type React from 'react';

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;
const KEYBOARD_PAN_STEP = 40;
const DRAG_THRESHOLD_PX = 3;

interface PanOffset {
  x: number;
  y: number;
}

interface UseMermaidZoomOptions {
  containerRef?: React.RefObject<HTMLDivElement | null>;
  panLayerRef?: React.RefObject<HTMLDivElement | null>;
  /** Include `scale(zoom)` on `panLayerRef`; disable when scale lives on a child element. */
  includeScaleInTransform?: boolean;
  /** Whether wheel events zoom only with Ctrl/Meta ('modifier') or always ('always'). */
  wheelZoomMode?: 'modifier' | 'always';
  wheelDep?: unknown;
}

export function formatMermaidTransform(pan: PanOffset, zoom: number, includeScale = true): string {
  const translate = `translate(${pan.x}px, ${pan.y}px)`;
  return includeScale ? `${translate} scale(${zoom})` : translate;
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(
      'button, a, input, textarea, select, [role="button"], [contenteditable="true"]',
    ) != null
  );
}

export default function useMermaidZoom({
  containerRef,
  panLayerRef,
  includeScaleInTransform = true,
  wheelZoomMode = 'modifier',
  wheelDep,
}: UseMermaidZoomOptions = {}) {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<PanOffset>({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState(false);

  const zoomRef = useRef(zoom);
  const panRef = useRef<PanOffset>(pan);
  const pendingPanRef = useRef<PanOffset | null>(null);
  const frameRef = useRef<number | null>(null);
  const frameWindowRef = useRef<Window | null>(null);
  const isPanningRef = useRef(false);
  const activePointerIdRef = useRef<number | null>(null);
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

  const stopDrag = useCallback(
    (commit: boolean) => {
      const cleanup = dragCleanupRef.current;
      dragCleanupRef.current = null;
      cleanup?.();

      flushPendingPan();

      const container = containerRef?.current;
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

      activePointerIdRef.current = null;
      if (isPanningRef.current) {
        isPanningRef.current = false;
        setIsPanning(false);
      }
      if (commit) {
        const committed = panRef.current;
        setPan((prev) => (prev.x === committed.x && prev.y === committed.y ? prev : committed));
      }
    },
    [containerRef, flushPendingPan],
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
    stopDrag(false);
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
    (clientX: number, clientY: number, pointerId: number | null) => {
      if (isPanningRef.current) {
        stopDrag(true);
      }

      const container = containerRef?.current;
      /* The diagram can be portaled into another window (the undocked artifacts
       * pane), where pointer events stay in that document and never reach the
       * opener's: drag and release must be observed where the canvas lives. */
      const eventDocument = container?.ownerDocument ?? document;
      const eventWindow = eventDocument.defaultView ?? window;

      didDragRef.current = false;
      activePointerIdRef.current = pointerId;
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
        stopDrag(true);
      };
      const onMouseMove = (event: MouseEvent) => {
        onMove(event.clientX, event.clientY);
      };
      const onMouseUp = () => {
        stopDrag(true);
      };
      const onBlur = () => {
        stopDrag(true);
      };

      if (pointerId != null) {
        eventDocument.addEventListener('pointermove', onPointerMove);
        eventDocument.addEventListener('pointerup', onPointerEnd);
        eventDocument.addEventListener('pointercancel', onPointerEnd);
        container?.addEventListener('lostpointercapture', onPointerEnd);
        eventWindow.addEventListener('blur', onBlur);
        dragCleanupRef.current = () => {
          eventDocument.removeEventListener('pointermove', onPointerMove);
          eventDocument.removeEventListener('pointerup', onPointerEnd);
          eventDocument.removeEventListener('pointercancel', onPointerEnd);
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
    [containerRef, schedulePan, stopDrag],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0 || isInteractiveTarget(e.target)) {
        return;
      }
      startDrag(e.clientX, e.clientY, e.pointerId);
    },
    [startDrag],
  );

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (isPanningRef.current || e.button !== 0 || isInteractiveTarget(e.target)) {
        return;
      }
      startDrag(e.clientX, e.clientY, null);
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
   * streaming preview -> final diagram swap) or zoom/pan state commits. */
  useLayoutEffect(() => {
    applyTransform(panRef.current, zoomRef.current);
  }, [applyTransform, wheelDep, zoom, pan]);

  useEffect(() => {
    return () => {
      stopDrag(false);
    };
  }, [stopDrag]);

  useEffect(() => {
    const container = containerRef?.current;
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
    container.addEventListener('wheel', onWheel, { passive: false });
    return () => container.removeEventListener('wheel', onWheel);
  }, [applyZoomDelta, containerRef, wheelDep, wheelZoomMode]);

  return {
    zoom,
    pan,
    isPanning,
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
