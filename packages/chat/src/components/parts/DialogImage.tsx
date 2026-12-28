import { useState, useEffect, useCallback, useRef } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X, ArrowDownToLine, RotateCcw, ImageOff } from 'lucide-react';
import {
  cn,
  Button,
  Dialog,
  DIALOG_OVERLAY_CLASSES,
  TooltipAnchor,
  useLocalize,
  useMediaQuery,
  useRemScale,
  useDialogEscape,
  usePortalContainer,
} from '@librechat/client';
import type {
  ImageWatermarkColor,
  ImageWatermarkOverlayPosition,
  ImageWatermarkSize,
} from 'librechat-data-provider';
import type { TPublicImageWatermarkConfig, TSavedImageWatermark } from 'librechat-data-provider';
import type { WatermarkState } from './watermark';
import { PICTURE, STAGE, HEADER, FOOTER, WINDOW, useStageFit } from './area/stage';
import { DetailsButton, DetailsPanel } from './Details';
import AreaWindow, { AreaButton } from './area/Window';
import { watermarkAccessibleText } from './watermark';
import WatermarkControls from './WatermarkControls';
import WatermarkBadge from './WatermarkBadge';

/** The lightbox is z-250 and not an OGDialogContent, so its tooltips would keep the default 150 and sit behind it. */
const TOOLTIP_Z_INDEX = 300;
const MIN_ZOOM = 1;
const MAX_ZOOM = 5;
const DOUBLE_CLICK_ZOOM = 2;
const KEYBOARD_ZOOM_STEP = 1.25;
const KEYBOARD_PAN_STEP = 60;
const DETAILS_PANEL_PX = 320;
const DRAG_THRESHOLD_PX = 4;

const formatTransform = (x: number, y: number, scale: number): string =>
  `translate3d(${Math.round(x * 100) / 100}px, ${Math.round(y * 100) / 100}px, 0) scale(${Math.round(scale * 1000) / 1000})`;

interface DragOrigin {
  pointerId: number;
  clientX: number;
  clientY: number;
  startPanX: number;
  startPanY: number;
}

interface PinchState {
  startDistance: number;
  startZoom: number;
  startPanX: number;
  startPanY: number;
  startMidX: number;
  startMidY: number;
}

export default function DialogImage({
  isOpen,
  onOpenChange,
  src = '',
  downloadImage,
  args,
  triggerRef,
  showDetails = true,
  title,
  fileId,
  watermark,
  watermarkConfig,
  uiLanguage,
  showWatermarkControls = false,
  canEditWatermark = false,
  onWatermarkChange,
  labelText,
  labelColor,
  labelSize,
  labelPosition,
  showOverlay = false,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  src?: string;
  downloadImage: () => void;
  args?: {
    prompt?: string;
    quality?: string;
    size?: string;
    [key: string]: unknown;
  };
  triggerRef?: React.RefObject<HTMLButtonElement>;
  /** Off for an uploaded file, which has no generation details to show. */
  showDetails?: boolean;
  /** Names the dialog and the image for assistive tech, e.g. the file name. */
  title?: string;
  /** The stored file the picture is, which lets the window offer to edit an area of it. */
  fileId?: string;
  watermark?: TSavedImageWatermark | null;
  watermarkConfig?: TPublicImageWatermarkConfig | null;
  uiLanguage?: string | null;
  showWatermarkControls?: boolean;
  canEditWatermark?: boolean;
  onWatermarkChange?: (next: WatermarkState) => void;
  labelText?: string;
  labelColor?: ImageWatermarkColor;
  labelSize?: ImageWatermarkSize;
  labelPosition?: ImageWatermarkOverlayPosition;
  showOverlay?: boolean;
}): React.ReactElement | null {
  const localize = useLocalize();
  const portals = usePortalContainer();
  const [isPromptOpen, setIsPromptOpen] = useState(false);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const areaEscapeRef = useRef<(() => boolean) | null>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const cameBack = useRef(false);
  /** Whether the picture can be edited, which gives it the place it keeps while it is. */
  const [offered, setOffered] = useState(false);
  const editing = isEditing && fileId != null;
  const fit = useStageFit(src);

  // Authoritative zoom/pan refs drive imperative rAF updates without per-move React re-renders.
  const [zoom, setZoom] = useState(MIN_ZOOM);
  const [isDragging, setIsDragging] = useState(false);

  const zoomRef = useRef(MIN_ZOOM);
  const panRef = useRef({ x: 0, y: 0 });
  const pendingTransformRef = useRef<{ x: number; y: number; scale: number } | null>(null);
  const rafRef = useRef<number | null>(null);
  const dragRef = useRef<DragOrigin | null>(null);
  const pinchRef = useRef<PinchState | null>(null);
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const didDragRef = useRef(false);

  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const panLayerRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  const setContainerNode = useCallback((node: HTMLDivElement | null) => {
    containerRef.current = node;
    setContainerEl(node);
  }, []);

  /* The details panel is 20rem wide, so the viewport it has to fit beside has to be
     measured in the same units: a fixed 640px breakpoint puts the panel beside the
     image at scales where 20rem leaves almost nothing for the image and pushes the
     action controls offscreen. Below it the panel overlays instead, as on mobile. */
  const remScale = useRemScale();
  const detailsFitBesideImage = useMediaQuery(`(min-width: ${640 * remScale}px)`);
  const detailsBeside = isPromptOpen && detailsFitBesideImage;
  const detailsBesideRef = useRef(detailsBeside);
  const remScaleRef = useRef(remScale);
  detailsBesideRef.current = detailsBeside;
  remScaleRef.current = remScale;

  const hasError = Boolean(src && failedSrc === src);

  const clampPan = useCallback((x: number, y: number, scale: number) => {
    if (scale <= MIN_ZOOM) {
      return { x: 0, y: 0 };
    }
    const img = imageRef.current;
    const container = containerRef.current;
    const baseW = img?.offsetWidth || container?.clientWidth || 0;
    const baseH = img?.offsetHeight || container?.clientHeight || 0;
    if (baseW <= 0 || baseH <= 0) {
      return { x: 0, y: 0 };
    }
    const panelOffset = detailsBesideRef.current ? DETAILS_PANEL_PX * remScaleRef.current : 0;
    const viewW = Math.max(1, window.innerWidth - panelOffset);
    const viewH = Math.max(1, window.innerHeight);
    const maxX = Math.max(0, (baseW * scale - Math.min(baseW, viewW)) / 2);
    const maxY = Math.max(0, (baseH * scale - Math.min(baseH, viewH)) / 2);
    return {
      x: Math.min(Math.max(x, -maxX), maxX),
      y: Math.min(Math.max(y, -maxY), maxY),
    };
  }, []);

  const applyTransformNow = useCallback((x: number, y: number, scale: number) => {
    panRef.current = { x, y };
    zoomRef.current = scale;
    const layer = panLayerRef.current;
    if (layer) {
      layer.style.transform = formatTransform(x, y, scale);
    }
  }, []);

  const cancelPendingFrame = useCallback(() => {
    if (rafRef.current != null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const flushPendingTransform = useCallback(() => {
    cancelPendingFrame();
    const pending = pendingTransformRef.current;
    if (pending) {
      pendingTransformRef.current = null;
      applyTransformNow(pending.x, pending.y, pending.scale);
    }
  }, [applyTransformNow, cancelPendingFrame]);

  const scheduleTransform = useCallback(
    (x: number, y: number, scale: number) => {
      pendingTransformRef.current = { x, y, scale };
      if (rafRef.current != null) {
        return;
      }
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const pending = pendingTransformRef.current;
        if (!pending) {
          return;
        }
        pendingTransformRef.current = null;
        applyTransformNow(pending.x, pending.y, pending.scale);
      });
    },
    [applyTransformNow],
  );

  const commitZoomAndPan = useCallback(
    (nextZoom: number, nextX: number, nextY: number) => {
      cancelPendingFrame();
      pendingTransformRef.current = null;
      const clampedZoom = Math.min(Math.max(nextZoom, MIN_ZOOM), MAX_ZOOM);
      const clamped = clampPan(nextX, nextY, clampedZoom);
      applyTransformNow(clamped.x, clamped.y, clampedZoom);
      setZoom(clampedZoom);
    },
    [applyTransformNow, cancelPendingFrame, clampPan],
  );

  const resetZoom = useCallback(() => {
    dragRef.current = null;
    pinchRef.current = null;
    activePointersRef.current.clear();
    if (panLayerRef.current) {
      panLayerRef.current.style.transition = '';
    }
    setIsDragging(false);
    commitZoomAndPan(MIN_ZOOM, 0, 0);
  }, [commitZoomAndPan]);

  const getCursorClass = (): string => {
    if (hasError || zoom <= MIN_ZOOM) return 'cursor-default';
    return isDragging ? 'cursor-grabbing' : 'cursor-grab';
  };

  const zoomAroundPoint = useCallback(
    (nextZoom: number, clientX: number, clientY: number) => {
      const container = containerRef.current;
      if (!container) {
        commitZoomAndPan(nextZoom, 0, 0);
        return;
      }
      const curZoom = zoomRef.current;
      const clampedZoom = Math.min(Math.max(nextZoom, MIN_ZOOM), MAX_ZOOM);
      if (clampedZoom === curZoom) {
        return;
      }
      if (clampedZoom <= MIN_ZOOM) {
        commitZoomAndPan(MIN_ZOOM, 0, 0);
        return;
      }
      const rect = container.getBoundingClientRect();
      const offsetX = clientX - (rect.left + rect.width / 2);
      const offsetY = clientY - (rect.top + rect.height / 2);
      const ratio = clampedZoom / curZoom;
      const nextX = panRef.current.x - (offsetX - panRef.current.x) * (ratio - 1);
      const nextY = panRef.current.y - (offsetY - panRef.current.y) * (ratio - 1);
      commitZoomAndPan(clampedZoom, nextX, nextY);
    },
    [commitZoomAndPan],
  );

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (hasError) return;
      if (zoomRef.current > MIN_ZOOM) {
        resetZoom();
      } else {
        zoomAroundPoint(DOUBLE_CLICK_ZOOM, e.clientX, e.clientY);
      }
    },
    [hasError, resetZoom, zoomAroundPoint],
  );

  useEffect(() => {
    if (!isOpen || !containerEl || hasError) {
      return;
    }
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const zoomFactor = e.deltaY > 0 ? 0.9 : 1.1;
      zoomAroundPoint(zoomRef.current * zoomFactor, e.clientX, e.clientY);
    };
    containerEl.addEventListener('wheel', onWheel, { passive: false });
    return () => containerEl.removeEventListener('wheel', onWheel);
  }, [isOpen, containerEl, hasError, zoomAroundPoint]);

  const finishInteraction = useCallback(
    (target: HTMLDivElement | null, pointerId?: number) => {
      if (pointerId != null) {
        activePointersRef.current.delete(pointerId);
        try {
          if (target?.hasPointerCapture?.(pointerId)) {
            target.releasePointerCapture(pointerId);
          }
        } catch {
          // Synthetic or detached pointer events may not support capture release.
        }
      } else {
        activePointersRef.current.clear();
      }

      if (pinchRef.current && activePointersRef.current.size < 2) {
        flushPendingTransform();
        pinchRef.current = null;
        setZoom(zoomRef.current);
        if (activePointersRef.current.size === 1 && zoomRef.current > MIN_ZOOM) {
          const remaining = activePointersRef.current.entries().next().value;
          if (remaining) {
            const [remainingId, pos] = remaining;
            dragRef.current = {
              pointerId: remainingId,
              clientX: pos.x,
              clientY: pos.y,
              startPanX: panRef.current.x,
              startPanY: panRef.current.y,
            };
          }
        }
      }

      if (dragRef.current && (pointerId == null || dragRef.current.pointerId === pointerId)) {
        flushPendingTransform();
        dragRef.current = null;
      }

      if (dragRef.current == null && pinchRef.current == null) {
        if (panLayerRef.current) {
          panLayerRef.current.style.transition = '';
        }
        setIsDragging(false);
      }
    },
    [flushPendingTransform],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (hasError) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      if (e.pointerType !== 'mouse') {
        activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
        try {
          e.currentTarget.setPointerCapture?.(e.pointerId);
        } catch {
          // Ignore synthetic events where pointer capture is unavailable.
        }
      }

      if (activePointersRef.current.size === 2) {
        const points = Array.from(activePointersRef.current.values());
        const dx = points[1].x - points[0].x;
        const dy = points[1].y - points[0].y;
        const distance = Math.hypot(dx, dy);
        if (distance > 0) {
          flushPendingTransform();
          dragRef.current = null;
          pinchRef.current = {
            startDistance: distance,
            startZoom: zoomRef.current,
            startPanX: panRef.current.x,
            startPanY: panRef.current.y,
            startMidX: (points[0].x + points[1].x) / 2,
            startMidY: (points[0].y + points[1].y) / 2,
          };
          didDragRef.current = true;
          if (panLayerRef.current) {
            panLayerRef.current.style.transition = 'none';
          }
          setIsDragging(true);
        }
        return;
      }

      if (zoomRef.current <= MIN_ZOOM) {
        return;
      }

      e.preventDefault();
      if (e.pointerType === 'mouse') {
        try {
          e.currentTarget.setPointerCapture?.(e.pointerId);
        } catch {
          // Ignore synthetic events where pointer capture is unavailable.
        }
      }
      didDragRef.current = false;
      dragRef.current = {
        pointerId: e.pointerId,
        clientX: e.clientX,
        clientY: e.clientY,
        startPanX: panRef.current.x,
        startPanY: panRef.current.y,
      };
      if (panLayerRef.current) {
        panLayerRef.current.style.transition = 'none';
      }
      setIsDragging(true);
    },
    [flushPendingTransform, hasError],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (activePointersRef.current.has(e.pointerId)) {
        activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }

      if (pinchRef.current && activePointersRef.current.size >= 2) {
        const points = Array.from(activePointersRef.current.values());
        const dx = points[1].x - points[0].x;
        const dy = points[1].y - points[0].y;
        const distance = Math.hypot(dx, dy);
        const pinch = pinchRef.current;
        if (distance > 0 && pinch.startDistance > 0) {
          const nextZoom = Math.min(
            Math.max(pinch.startZoom * (distance / pinch.startDistance), MIN_ZOOM),
            MAX_ZOOM,
          );
          const midX = (points[0].x + points[1].x) / 2;
          const midY = (points[0].y + points[1].y) / 2;
          const ratio = nextZoom / pinch.startZoom;
          let nextX = pinch.startPanX + (midX - pinch.startMidX);
          let nextY = pinch.startPanY + (midY - pinch.startMidY);
          const container = containerRef.current;
          if (container) {
            const rect = container.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
              const offsetX = pinch.startMidX - (rect.left + rect.width / 2);
              const offsetY = pinch.startMidY - (rect.top + rect.height / 2);
              nextX =
                pinch.startPanX -
                (offsetX - pinch.startPanX) * (ratio - 1) +
                (midX - pinch.startMidX);
              nextY =
                pinch.startPanY -
                (offsetY - pinch.startPanY) * (ratio - 1) +
                (midY - pinch.startMidY);
            }
          }
          const clamped = clampPan(nextX, nextY, nextZoom);
          scheduleTransform(clamped.x, clamped.y, nextZoom);
        }
        return;
      }

      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId || zoomRef.current <= MIN_ZOOM) {
        return;
      }

      const deltaX = e.clientX - drag.clientX;
      const deltaY = e.clientY - drag.clientY;
      if (Math.hypot(deltaX, deltaY) > DRAG_THRESHOLD_PX) {
        didDragRef.current = true;
      }
      const clamped = clampPan(drag.startPanX + deltaX, drag.startPanY + deltaY, zoomRef.current);
      scheduleTransform(clamped.x, clamped.y, zoomRef.current);
    },
    [clampPan, scheduleTransform],
  );

  const handlePointerEnd = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      finishInteraction(e.currentTarget, e.pointerId);
    },
    [finishInteraction],
  );

  // Handle click on empty areas to close (only if clicking overlay/content directly, not children)
  const handleBackgroundClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget) {
        return;
      }
      if (didDragRef.current) {
        didDragRef.current = false;
        return;
      }
      if (zoomRef.current > MIN_ZOOM) {
        return;
      }
      onOpenChange(false);
    },
    [onOpenChange],
  );

  /* The window stays mounted while it fades out, and the button that returns to a running edit
     mounts again there: opening then would leave the next opening in the editor. */
  const openArea = useCallback(() => {
    if (!isOpen) {
      return;
    }
    resetZoom();
    setIsEditing(true);
  }, [isOpen, resetZoom]);
  const closeArea = useCallback(() => {
    cameBack.current = true;
    setIsEditing(false);
  }, []);

  /* Back from editing returns the focus to where it was left. */
  useEffect(() => {
    if (editing || !cameBack.current) {
      return;
    }
    cameBack.current = false;
    (editButtonRef.current ?? closeButtonRef.current)?.focus({ preventScroll: true });
  }, [editing]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (editing || hasError || e.metaKey || e.ctrlKey || e.altKey) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }

      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        const nextZoom = Math.min(zoomRef.current * KEYBOARD_ZOOM_STEP, MAX_ZOOM);
        commitZoomAndPan(nextZoom, panRef.current.x, panRef.current.y);
        return;
      }
      if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        const nextZoom = Math.max(zoomRef.current / KEYBOARD_ZOOM_STEP, MIN_ZOOM);
        commitZoomAndPan(nextZoom, panRef.current.x, panRef.current.y);
        return;
      }
      if (e.key === '0' && zoomRef.current > MIN_ZOOM) {
        e.preventDefault();
        resetZoom();
        return;
      }
      if (zoomRef.current > MIN_ZOOM) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          commitZoomAndPan(zoomRef.current, panRef.current.x + KEYBOARD_PAN_STEP, panRef.current.y);
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          commitZoomAndPan(zoomRef.current, panRef.current.x - KEYBOARD_PAN_STEP, panRef.current.y);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          commitZoomAndPan(zoomRef.current, panRef.current.x, panRef.current.y + KEYBOARD_PAN_STEP);
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          commitZoomAndPan(zoomRef.current, panRef.current.x, panRef.current.y - KEYBOARD_PAN_STEP);
        }
      }
    },
    [commitZoomAndPan, editing, hasError, resetZoom],
  );

  useEffect(() => {
    if (isOpen && src) {
      setFailedSrc(null);
      resetZoom();
      return undefined;
    }
    if (!isOpen) {
      finishInteraction(null);
      setIsEditing(false);
    }
    return undefined;
  }, [isOpen, src, resetZoom, finishInteraction]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const reclamp = () => {
      if (zoomRef.current <= MIN_ZOOM) {
        applyTransformNow(0, 0, MIN_ZOOM);
        return;
      }
      const clamped = clampPan(panRef.current.x, panRef.current.y, zoomRef.current);
      applyTransformNow(clamped.x, clamped.y, zoomRef.current);
    };
    reclamp();
    window.addEventListener('resize', reclamp);
    return () => window.removeEventListener('resize', reclamp);
  }, [isOpen, detailsBeside, applyTransformNow, clampPan]);

  useEffect(() => cancelPendingFrame, [cancelPendingFrame]);

  const closeModal = useCallback(() => {
    onOpenChange(false);
  }, [onOpenChange]);

  const handleDialogEscape = useCallback(
    (e: KeyboardEvent) => {
      if (areaEscapeRef.current?.()) {
        e.preventDefault();
        return;
      }
      if (zoomRef.current > MIN_ZOOM) {
        e.preventDefault();
        resetZoom();
      }
    },
    [resetZoom],
  );

  const { composedRef: dialogContentRef, handleEscapeKeyDown } = useDialogEscape({
    onEscapeKeyDown: handleDialogEscape,
    onClose: closeModal,
  });

  const accessibleTitle = title || localize('com_ui_preview');
  const imageAlt =
    showOverlay && labelText
      ? localize('com_ui_labeled_image_alt', {
          0: accessibleTitle,
          1: watermarkAccessibleText(labelText, labelText),
        })
      : accessibleTitle;
  const unavailableText = localize('com_ui_image_unavailable');

  // Reserve the side panel's width (w-80 = 20rem) only when it sits beside the image
  const getImageMaxWidth = () => (detailsBeside ? 'calc(90vw - 20rem)' : '90vw');

  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal container={portals}>
        <DialogPrimitive.Overlay
          className={cn(DIALOG_OVERLAY_CLASSES, 'z-[250]')}
          onClick={handleBackgroundClick}
        />
        <DialogPrimitive.Content
          ref={dialogContentRef}
          aria-describedby={undefined}
          className="bg-surface-dialog motion-safe:data-[state=closed]:fade-out-0 motion-safe:data-[state=open]:fade-in-0 motion-safe:data-[state=open]:animate-in motion-safe:data-[state=closed]:animate-out fixed inset-0 z-[250] flex items-center justify-center outline-hidden data-[state=closed]:pointer-events-none! motion-safe:ease-(--resize-ease) motion-safe:data-[state=closed]:duration-150 motion-safe:data-[state=open]:duration-200 motion-reduce:animate-none"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            closeButtonRef.current?.focus();
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            triggerRef?.current?.focus({ preventScroll: true });
          }}
          onEscapeKeyDown={handleEscapeKeyDown}
          onKeyDown={handleKeyDown}
          onPointerDownOutside={(e) => e.preventDefault()}
          onClick={handleBackgroundClick}
        >
          <DialogPrimitive.Title className="sr-only">{accessibleTitle}</DialogPrimitive.Title>
          {editing ? (
            <AreaWindow
              fileId={fileId}
              src={src}
              name={accessibleTitle}
              args={args}
              escapeRef={areaEscapeRef}
              details={
                showDetails
                  ? { open: isPromptOpen, beside: detailsBeside, onOpenChange: setIsPromptOpen }
                  : undefined
              }
              onBack={closeArea}
              onClose={closeModal}
              onError={() => {
                setFailedSrc(src);
                setIsEditing(false);
              }}
            />
          ) : (
            <>
              {/* Close button - top left */}
              <div className="absolute inset-s-4 top-4 z-20">
                <TooltipAnchor
                  zIndex={TOOLTIP_Z_INDEX}
                  description={localize('com_ui_close')}
                  render={
                    <Button
                      ref={closeButtonRef}
                      onClick={() => onOpenChange(false)}
                      variant="floating"
                      size="bare"
                      className="h-10 w-10"
                      aria-label={localize('com_ui_close')}
                    >
                      <X className="size-6" aria-hidden="true" />
                    </Button>
                  }
                />
              </div>

              {/* Action buttons - top right (translate by panel width 20rem without layout reflow) */}
              <div
                className={cn(
                  'absolute inset-e-4 top-4 z-20 flex items-center gap-2 transition-transform duration-300 motion-reduce:transition-none',
                  detailsBeside && '-translate-x-80 rtl:translate-x-80',
                )}
              >
                {zoom > MIN_ZOOM && (
                  <TooltipAnchor
                    zIndex={TOOLTIP_Z_INDEX}
                    description={localize('com_ui_reset_zoom')}
                    render={
                      <Button
                        onClick={resetZoom}
                        variant="floating"
                        size="bare"
                        className="h-10 w-10"
                        aria-label={localize('com_ui_reset_zoom')}
                      >
                        <RotateCcw className="size-5" aria-hidden="true" />
                      </Button>
                    }
                  />
                )}
                {fileId != null && !hasError && (
                  <AreaButton
                    ref={editButtonRef}
                    fileId={fileId}
                    name={title || src}
                    onOpen={openArea}
                    onOffered={setOffered}
                  />
                )}
                <TooltipAnchor
                  zIndex={TOOLTIP_Z_INDEX}
                  description={localize('com_ui_download')}
                  render={
                    <Button
                      onClick={() => downloadImage()}
                      variant="floating"
                      size="bare"
                      className="h-10 w-10"
                      aria-label={localize('com_ui_download')}
                    >
                      <ArrowDownToLine className="size-5" aria-hidden="true" />
                    </Button>
                  }
                />
                {showDetails && (
                  <DetailsButton open={isPromptOpen} onOpenChange={setIsPromptOpen} />
                )}
              </div>

              {/* Image container - centered (translate half panel width 10rem on compositor).
                  An editable picture sits in the rows the editor uses, so it stays put. */}
              <div className={offered ? cn(WINDOW, 'pointer-events-none') : 'contents'}>
                {offered && <div className={HEADER} />}
                <div
                  className={cn(
                    'transition-transform duration-300 motion-reduce:transition-none',
                    offered && STAGE,
                    detailsBeside && '-translate-x-40 rtl:translate-x-40',
                    detailsBeside && offered && 'max-w-[min(72rem,calc(100vw-22rem))]',
                  )}
                  onClick={(e) => e.stopPropagation()}
                >
                  {hasError ? (
                    <div
                      role="img"
                      aria-label={title ? `${title}: ${unavailableText}` : unavailableText}
                      data-testid="dialog-image-error"
                      className="border-border-light bg-surface-secondary text-text-secondary pointer-events-auto flex max-w-sm flex-col items-center gap-2 rounded-xl border px-6 py-5 text-center text-sm shadow-lg"
                    >
                      <ImageOff className="size-8" aria-hidden="true" />
                      {title && (
                        <span className="text-text-primary max-w-full truncate font-medium">
                          {title}
                        </span>
                      )}
                      <span>{unavailableText}</span>
                    </div>
                  ) : (
                    <div
                      ref={setContainerNode}
                      className={cn(
                        'pointer-events-auto relative touch-none select-none',
                        getCursorClass(),
                      )}
                      onPointerDown={handlePointerDown}
                      onPointerMove={handlePointerMove}
                      onPointerUp={handlePointerEnd}
                      onPointerCancel={handlePointerEnd}
                      onLostPointerCapture={handlePointerEnd}
                      onDoubleClick={handleDoubleClick}
                    >
                      <div
                        ref={panLayerRef}
                        className={cn(
                          !isDragging &&
                            'transition-transform duration-100 ease-out motion-reduce:transition-none',
                        )}
                        style={{
                          transform: formatTransform(panRef.current.x, panRef.current.y, zoom),
                          transformOrigin: 'center center',
                        }}
                      >
                        <img
                          ref={imageRef}
                          src={src}
                          alt={imageAlt}
                          decoding="async"
                          onLoad={fit.onLoad}
                          onError={() => {
                            if (src) {
                              setFailedSrc(src);
                            }
                          }}
                          className={
                            offered
                              ? cn(
                                  'block max-h-[100cqh] min-h-px max-w-[100cqw] min-w-px object-contain',
                                  PICTURE,
                                )
                              : 'block max-h-[85vh] rounded-lg object-contain'
                          }
                          style={{
                            width: offered ? fit.width : undefined,
                            maxWidth: offered ? undefined : getImageMaxWidth(),
                          }}
                          draggable={false}
                        />
                        {showOverlay && labelText && (
                          <WatermarkBadge
                            label={labelText}
                            color={labelColor}
                            size={labelSize}
                            position={labelPosition}
                          />
                        )}
                      </div>
                    </div>
                  )}
                </div>
                {offered && <div className={FOOTER} />}
              </div>

              {showDetails && (
                <DetailsPanel
                  src={src}
                  args={args}
                  open={isPromptOpen}
                  beside={detailsBeside}
                  onOpenChange={setIsPromptOpen}
                />
              )}
              {showWatermarkControls && onWatermarkChange && (
                <div
                  className="border-border-light bg-surface-dialog pointer-events-auto absolute bottom-4 left-1/2 z-10 w-[min(24rem,calc(100vw-2rem))] -translate-x-1/2 rounded-lg border shadow-lg"
                  data-testid="watermark-controls-panel"
                >
                  <WatermarkControls
                    watermark={watermark}
                    watermarkConfig={watermarkConfig}
                    uiLanguage={uiLanguage}
                    canEdit={canEditWatermark}
                    onChange={onWatermarkChange}
                  />
                </div>
              )}
            </>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </Dialog>
  );
}
