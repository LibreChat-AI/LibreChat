import { useRef, useEffect, useCallback } from 'react';
import type { PointerEvent as ReactPointerEvent, RefObject } from 'react';

export const DEFAULT_SHEET_HEIGHT = 90;
export const MIN_SHEET_HEIGHT = 10;
export const MAX_SHEET_HEIGHT = 100;
export const HALF_SHEET_HEIGHT = 50;
export const CLOSE_SHEET_THRESHOLD = 30;
export const HALF_SHEET_THRESHOLD = 60;
export const FULL_SHEET_THRESHOLD = 95;
export const MAX_BACKDROP_OPACITY = 0.3;

export const SHEET_EASING = 'cubic-bezier(0.32, 0.72, 0, 1)';
export const SNAP_DURATION_MS = 280;
export const CLOSE_DURATION_MS = 250;
export const BACKDROP_DURATION_MS = 180;
const SETTLE_BUFFER_MS = 60;

/** Pointer travel before drag claims input (filters accidental focus taps on the handle). */
export const DRAG_ACTIVATION_PX = 4;
/** Flick velocity thresholds (px/ms, positive = downward toward dismissal). */
export const FLICK_VELOCITY = 0.5;
export const STRONG_FLICK_VELOCITY = 0.9;
export const FLICK_MIN_DISTANCE = 24;
/** If the pointer pauses longer than this before lifting, treat as a hold rather than a flick. */
export const VELOCITY_HOLD_MS = 100;
const VELOCITY_WINDOW_MS = 80;

const INTERACTIVE_SELECTOR =
  'button, a, input, select, textarea, [role="button"], [role="radio"], [role="menuitem"]';

export type PointerSample = { t: number; y: number };
export type SheetSnapTarget = number | 'close';

type DragSession = {
  pointerId: number;
  captureTarget: HTMLElement;
  startY: number;
  startOffset: number;
  currentOffset: number;
  startHeight: number;
  viewportHeight: number;
  maxFooterCounter: number;
  claimed: boolean;
  samples: PointerSample[];
  raf: number | null;
  rafScheduled: boolean;
};

type SettleSession = {
  timer: ReturnType<typeof setTimeout>;
  panel: HTMLElement;
  onTransitionEnd: (event: TransitionEvent) => void;
};

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

export function backdropOpacityForHeight(heightPct: number): number {
  const clamped = clamp(heightPct, 0, MAX_SHEET_HEIGHT);
  return clamped <= 0
    ? 0
    : Math.round((clamped / MAX_SHEET_HEIGHT) * MAX_BACKDROP_OPACITY * 1000) / 1000;
}

export function computePointerVelocity(samples: PointerSample[], endTime: number): number {
  if (samples.length < 2) {
    return 0;
  }
  const latest = samples[samples.length - 1];
  if (endTime - latest.t > VELOCITY_HOLD_MS) {
    return 0;
  }
  const cutoff = latest.t - VELOCITY_WINDOW_MS;
  let anchor = samples[0];
  for (let i = samples.length - 2; i >= 0; i--) {
    anchor = samples[i];
    if (anchor.t <= cutoff) {
      break;
    }
  }
  const dt = latest.t - anchor.t;
  return dt > 0 ? (latest.y - anchor.y) / dt : 0;
}

export function resolveSheetSnap({
  startHeight,
  currentHeight,
  travelY,
  velocity,
  cancelled,
}: {
  startHeight: number;
  currentHeight: number;
  travelY: number;
  velocity: number;
  cancelled: boolean;
}): SheetSnapTarget {
  if (cancelled) {
    return startHeight;
  }
  if (velocity >= FLICK_VELOCITY && travelY >= FLICK_MIN_DISTANCE) {
    if (
      startHeight <= HALF_SHEET_HEIGHT ||
      currentHeight < 75 ||
      velocity >= STRONG_FLICK_VELOCITY
    ) {
      return 'close';
    }
    return HALF_SHEET_HEIGHT;
  }
  if (velocity <= -FLICK_VELOCITY && -travelY >= FLICK_MIN_DISTANCE) {
    if (
      startHeight < DEFAULT_SHEET_HEIGHT &&
      currentHeight < FULL_SHEET_THRESHOLD &&
      velocity > -STRONG_FLICK_VELOCITY
    ) {
      return DEFAULT_SHEET_HEIGHT;
    }
    return MAX_SHEET_HEIGHT;
  }
  if (currentHeight < CLOSE_SHEET_THRESHOLD) {
    return 'close';
  }
  if (currentHeight > FULL_SHEET_THRESHOLD) {
    return MAX_SHEET_HEIGHT;
  }
  if (currentHeight < HALF_SHEET_THRESHOLD) {
    return HALF_SHEET_HEIGHT;
  }
  return DEFAULT_SHEET_HEIGHT;
}

interface UseSheetGestureOptions {
  enabled: boolean;
  isFullscreen: boolean;
  height: number;
  isClosing: boolean;
  prefersReducedMotion: boolean;
  panelRef: RefObject<HTMLDivElement | null>;
  backdropRef: RefObject<HTMLDivElement | null>;
  handleRef: RefObject<HTMLDivElement | null>;
  headerRef: RefObject<HTMLDivElement | null>;
  contentInnerRef: RefObject<HTMLDivElement | null>;
  footerRef: RefObject<HTMLDivElement | null>;
  onHeightCommit: (next: number) => void;
  onDismissStart: () => void;
  onDismissComplete: () => void;
  onDismissCancel: () => void;
}

/**
 * Imperative compositor-only drag and snap controller for the mobile artifact sheet.
 * Keeps layout height constant and moves via `translate3d(...)` during drag and snap
 * transitions, committing resting detent height to React once settled.
 */
export default function useSheetGesture(options: UseSheetGestureOptions) {
  const { enabled, isFullscreen, panelRef, backdropRef, handleRef, headerRef } = options;
  const { contentInnerRef, footerRef } = options;

  const dragRef = useRef<DragSession | null>(null);
  const settleRef = useRef<SettleSession | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inlineActiveRef = useRef(false);
  const latestRef = useRef(options);
  latestRef.current = options;

  const clearSettle = useCallback(() => {
    const settle = settleRef.current;
    if (settle == null) {
      return;
    }
    clearTimeout(settle.timer);
    settle.panel.removeEventListener('transitionend', settle.onTransitionEnd);
    settleRef.current = null;
  }, []);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current != null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const cancelActiveDrag = useCallback(() => {
    const drag = dragRef.current;
    if (drag == null) {
      return;
    }
    dragRef.current = null;
    if (drag.raf != null) {
      cancelAnimationFrame(drag.raf);
    }
    if (drag.captureTarget.hasPointerCapture?.(drag.pointerId)) {
      drag.captureTarget.releasePointerCapture(drag.pointerId);
    }
  }, []);

  const releaseInlineStyles = useCallback(
    (restHeight: string | null) => {
      if (!inlineActiveRef.current) {
        return;
      }
      inlineActiveRef.current = false;

      const panel = panelRef.current;
      const footer = footerRef.current;
      const backdrop = backdropRef.current;
      const contentInner = contentInnerRef.current;

      if (panel != null) {
        panel.removeAttribute('data-dragging');
        panel.style.transition = 'none';
        panel.style.transform = '';
        panel.style.translate = '';
        panel.style.opacity = '';
        panel.style.willChange = '';
        panel.style.height = restHeight ?? '';
      }
      if (footer != null) {
        footer.style.transition = 'none';
        footer.style.transform = '';
        footer.style.willChange = '';
      }
      if (contentInner != null) {
        contentInner.style.height = '';
        contentInner.style.bottom = '';
      }
      if (backdrop != null) {
        backdrop.style.transition = 'none';
        backdrop.style.opacity = '';
        backdrop.style.willChange = '';
      }

      /* Flush `transition: none` on the cleared transform before handing ownership
       * back to CSS classes so the browser cannot start a reverse transition. */
      if (panel != null) {
        void panel.offsetHeight;
        panel.style.transition = '';
      }
      if (footer != null) {
        footer.style.transition = '';
      }
      if (backdrop != null) {
        backdrop.style.transition = '';
      }
    },
    [backdropRef, contentInnerRef, footerRef, panelRef],
  );

  const applyFrame = useCallback(
    (offset: number, viewportHeight: number, maxFooterCounter: number) => {
      const panel = panelRef.current;
      const footer = footerRef.current;
      const backdrop = backdropRef.current;
      if (panel != null) {
        panel.style.transform = `translate3d(0, ${offset}px, 0)`;
      }
      if (footer != null) {
        footer.style.transform = `translate3d(0, ${-Math.min(offset, maxFooterCounter)}px, 0)`;
      }
      if (backdrop != null && viewportHeight > 0) {
        const visiblePct = ((viewportHeight - offset) / viewportHeight) * MAX_SHEET_HEIGHT;
        backdrop.style.opacity = String(backdropOpacityForHeight(visiblePct));
      }
    },
    [backdropRef, footerRef, panelRef],
  );

  const promoteForDrag = useCallback(
    (viewportHeight: number, initialOffset: number, maxFooterCounter: number) => {
      inlineActiveRef.current = true;
      const panel = panelRef.current;
      const footer = footerRef.current;
      const backdrop = backdropRef.current;
      const contentInner = contentInnerRef.current;

      if (contentInner != null && contentInner.style.height === '') {
        const contentRect = contentInner.getBoundingClientRect();
        if (contentRect.height > 0) {
          contentInner.style.height = `${contentRect.height}px`;
          contentInner.style.bottom = 'auto';
        }
      }
      if (panel != null) {
        panel.setAttribute('data-dragging', '');
        panel.style.transition = 'none';
        panel.style.willChange = 'transform';
        panel.style.translate = 'none';
        panel.style.opacity = '';
        panel.style.height = `${viewportHeight}px`;
      }
      if (footer != null) {
        footer.style.transition = 'none';
        footer.style.willChange = 'transform';
      }
      if (backdrop != null) {
        backdrop.style.transition = 'none';
        backdrop.style.willChange = 'opacity';
      }
      applyFrame(initialOffset, viewportHeight, maxFooterCounter);
    },
    [applyFrame, backdropRef, contentInnerRef, footerRef, panelRef],
  );

  const animateDismiss = useCallback(
    (viewportHeight: number, maxFooterCounter: number) => {
      clearSettle();
      clearCloseTimer();
      latestRef.current.onDismissStart();

      if (latestRef.current.prefersReducedMotion) {
        releaseInlineStyles(null);
        latestRef.current.onDismissComplete();
        return;
      }

      const panel = panelRef.current;
      const footer = footerRef.current;
      const backdrop = backdropRef.current;
      if (panel != null) {
        panel.style.transition = `transform ${CLOSE_DURATION_MS}ms ${SHEET_EASING}, opacity ${CLOSE_DURATION_MS}ms ${SHEET_EASING}`;
        panel.style.transform = `translate3d(0, ${viewportHeight}px, 0)`;
        panel.style.opacity = '0';
      }
      if (footer != null) {
        footer.style.transition = `transform ${CLOSE_DURATION_MS}ms ${SHEET_EASING}`;
        footer.style.transform = `translate3d(0, ${-maxFooterCounter}px, 0)`;
      }
      if (backdrop != null) {
        backdrop.style.transition = `opacity ${BACKDROP_DURATION_MS}ms ${SHEET_EASING}`;
        backdrop.style.opacity = '0';
      }

      closeTimerRef.current = setTimeout(() => {
        closeTimerRef.current = null;
        releaseInlineStyles(null);
        latestRef.current.onDismissComplete();
      }, CLOSE_DURATION_MS);
    },
    [backdropRef, clearCloseTimer, clearSettle, footerRef, panelRef, releaseInlineStyles],
  );

  const settleToDetent = useCallback(
    (target: number, currentOffset: number, viewportHeight: number, maxFooterCounter: number) => {
      clearSettle();
      const targetOffset = ((MAX_SHEET_HEIGHT - target) / MAX_SHEET_HEIGHT) * viewportHeight;

      if (latestRef.current.prefersReducedMotion || Math.abs(targetOffset - currentOffset) < 1) {
        releaseInlineStyles(`${target}%`);
        latestRef.current.onHeightCommit(target);
        return;
      }

      const panel = panelRef.current;
      const footer = footerRef.current;
      const backdrop = backdropRef.current;
      if (panel == null) {
        latestRef.current.onHeightCommit(target);
        return;
      }

      const finishSettle = () => {
        clearSettle();
        releaseInlineStyles(`${target}%`);
        latestRef.current.onHeightCommit(target);
      };
      const onTransitionEnd = (event: TransitionEvent) => {
        if (event.target === panel && event.propertyName === 'transform') {
          finishSettle();
        }
      };

      panel.addEventListener('transitionend', onTransitionEnd);
      const timer = setTimeout(finishSettle, SNAP_DURATION_MS + SETTLE_BUFFER_MS);
      settleRef.current = { timer, panel, onTransitionEnd };

      panel.style.transition = `transform ${SNAP_DURATION_MS}ms ${SHEET_EASING}`;
      panel.style.transform = `translate3d(0, ${targetOffset}px, 0)`;
      if (footer != null) {
        footer.style.transition = `transform ${SNAP_DURATION_MS}ms ${SHEET_EASING}`;
        footer.style.transform = `translate3d(0, ${-Math.min(targetOffset, maxFooterCounter)}px, 0)`;
      }
      if (backdrop != null) {
        backdrop.style.transition = `opacity ${BACKDROP_DURATION_MS}ms ${SHEET_EASING}`;
        backdrop.style.opacity = String(backdropOpacityForHeight(target));
      }
    },
    [backdropRef, clearSettle, footerRef, panelRef, releaseInlineStyles],
  );

  const startDrag = useCallback(
    (
      event: ReactPointerEvent<HTMLElement>,
      allowInteractiveFilter: boolean,
      onlyWhenClosing = false,
    ) => {
      const { enabled: isEnabled, height, isClosing, onDismissCancel } = latestRef.current;
      if (!isEnabled || dragRef.current != null || !event.isPrimary) {
        return;
      }
      if (onlyWhenClosing && !isClosing && closeTimerRef.current == null) {
        return;
      }
      if (event.pointerType === 'mouse' && event.button !== 0) {
        return;
      }
      if (
        allowInteractiveFilter &&
        (event.target as Element | null)?.closest(INTERACTIVE_SELECTOR) != null
      ) {
        return;
      }

      const panel = panelRef.current;
      if (panel == null) {
        return;
      }

      /* Measure the `absolute inset-0` backdrop when available so 100% drag height,
       * offsets, and resting `%` height share the exact same containing-block height
       * even on mobile browsers where `vh` diverges from the live viewport. */
      const backdropRect = backdropRef.current?.getBoundingClientRect();
      const backdropHeight = backdropRect?.height ?? 0;
      const backdropTop = backdropHeight > 0 ? (backdropRect?.top ?? 0) : 0;
      const fallbackHeight =
        typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 844;
      const viewportHeight = backdropHeight > 0 ? backdropHeight : fallbackHeight;
      const interruptedSettle = settleRef.current != null;
      const interruptedClose = isClosing || closeTimerRef.current != null;
      if (interruptedSettle) {
        clearSettle();
      }
      if (interruptedClose) {
        clearCloseTimer();
        onDismissCancel();
      }

      const restingOffset = ((MAX_SHEET_HEIGHT - height) / MAX_SHEET_HEIGHT) * viewportHeight;
      const panelRect = panel.getBoundingClientRect();
      const startOffset =
        panelRect.height > 0
          ? clamp(panelRect.top - backdropTop, 0, viewportHeight)
          : restingOffset;
      const midEntrance = panelRect.height > 0 && Math.abs(startOffset - restingOffset) > 2;

      const rawTop =
        (handleRef.current?.getBoundingClientRect().height ?? 0) +
        (headerRef.current?.getBoundingClientRect().height ?? 0);
      const rawFooter = footerRef.current?.getBoundingClientRect().height ?? 0;
      const maxFooterCounter = Math.max(
        0,
        viewportHeight - (rawTop > 0 ? rawTop : 72) - (rawFooter > 0 ? rawFooter : 56),
      );
      const claimed = interruptedSettle || interruptedClose || midEntrance;
      if (claimed) {
        promoteForDrag(viewportHeight, startOffset, maxFooterCounter);
      }

      event.currentTarget.setPointerCapture?.(event.pointerId);
      dragRef.current = {
        pointerId: event.pointerId,
        captureTarget: event.currentTarget,
        startY: event.clientY,
        startOffset,
        currentOffset: startOffset,
        startHeight: height,
        viewportHeight,
        maxFooterCounter,
        claimed,
        samples: [{ t: event.timeStamp, y: event.clientY }],
        raf: null,
        rafScheduled: false,
      };
    },
    [
      backdropRef,
      clearCloseTimer,
      clearSettle,
      footerRef,
      handleRef,
      headerRef,
      panelRef,
      promoteForDrag,
    ],
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const drag = dragRef.current;
      if (
        drag == null ||
        event.pointerId !== drag.pointerId ||
        event.currentTarget !== drag.captureTarget
      ) {
        return;
      }

      const deltaY = event.clientY - drag.startY;
      if (!drag.claimed) {
        if (Math.abs(deltaY) < DRAG_ACTIVATION_PX) {
          return;
        }
        drag.claimed = true;
        promoteForDrag(drag.viewportHeight, drag.startOffset, drag.maxFooterCounter);
      }

      drag.currentOffset = clamp(drag.startOffset + deltaY, 0, drag.viewportHeight);
      drag.samples.push({ t: event.timeStamp, y: event.clientY });
      const pruneBefore = event.timeStamp - VELOCITY_WINDOW_MS * 1.5;
      while (drag.samples.length > 2 && drag.samples[1].t < pruneBefore) {
        drag.samples.shift();
      }

      if (!drag.rafScheduled) {
        drag.rafScheduled = true;
        drag.raf = requestAnimationFrame(() => {
          const active = dragRef.current;
          if (active == null) {
            return;
          }
          active.rafScheduled = false;
          active.raf = null;
          applyFrame(active.currentOffset, active.viewportHeight, active.maxFooterCounter);
        });
      }
    },
    [applyFrame, promoteForDrag],
  );

  const finishDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
      const drag = dragRef.current;
      if (
        drag == null ||
        event.pointerId !== drag.pointerId ||
        event.currentTarget !== drag.captureTarget
      ) {
        return;
      }

      dragRef.current = null;
      if (drag.raf != null) {
        cancelAnimationFrame(drag.raf);
      }
      if (drag.captureTarget.hasPointerCapture?.(event.pointerId)) {
        drag.captureTarget.releasePointerCapture(event.pointerId);
      }
      if (!drag.claimed) {
        return;
      }

      const finalOffset = cancelled
        ? drag.currentOffset
        : clamp(drag.startOffset + (event.clientY - drag.startY), 0, drag.viewportHeight);
      applyFrame(finalOffset, drag.viewportHeight, drag.maxFooterCounter);

      const currentHeight =
        drag.viewportHeight > 0
          ? ((drag.viewportHeight - finalOffset) / drag.viewportHeight) * MAX_SHEET_HEIGHT
          : drag.startHeight;
      const target = resolveSheetSnap({
        startHeight: drag.startHeight,
        currentHeight,
        travelY: event.clientY - drag.startY,
        velocity: cancelled ? 0 : computePointerVelocity(drag.samples, event.timeStamp),
        cancelled,
      });

      if (target === 'close') {
        animateDismiss(drag.viewportHeight, drag.maxFooterCounter);
        return;
      }
      settleToDetent(target, finalOffset, drag.viewportHeight, drag.maxFooterCounter);
    },
    [animateDismiss, applyFrame, settleToDetent],
  );

  const sharedPointerHandlers = {
    onPointerMove,
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => finishDrag(event, false),
    onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => finishDrag(event, true),
    onLostPointerCapture: (event: ReactPointerEvent<HTMLElement>) => finishDrag(event, true),
  };

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const handleResize = () => {
      if (dragRef.current == null && settleRef.current == null) {
        return;
      }
      cancelActiveDrag();
      clearSettle();
      releaseInlineStyles(`${latestRef.current.height}%`);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [cancelActiveDrag, clearSettle, enabled, releaseInlineStyles]);

  useEffect(() => {
    if (enabled) {
      return;
    }
    const hadPendingClose = closeTimerRef.current != null;
    cancelActiveDrag();
    clearSettle();
    clearCloseTimer();
    releaseInlineStyles(isFullscreen ? '100%' : null);
    if (hadPendingClose) {
      latestRef.current.onDismissComplete();
    }
  }, [cancelActiveDrag, clearCloseTimer, clearSettle, enabled, isFullscreen, releaseInlineStyles]);

  useEffect(
    () => () => {
      cancelActiveDrag();
      clearSettle();
      clearCloseTimer();
    },
    [cancelActiveDrag, clearCloseTimer, clearSettle],
  );

  const cancelDragAndSettle = useCallback(() => {
    cancelActiveDrag();
    clearSettle();
    clearCloseTimer();
  }, [cancelActiveDrag, clearCloseTimer, clearSettle]);

  return {
    handleHandlers: {
      ...sharedPointerHandlers,
      onPointerDown: (event: ReactPointerEvent<HTMLElement>) => startDrag(event, false),
    },
    headerHandlers: {
      ...sharedPointerHandlers,
      onPointerDown: (event: ReactPointerEvent<HTMLElement>) => startDrag(event, true),
    },
    panelHandlers: {
      ...sharedPointerHandlers,
      onPointerDown: (event: ReactPointerEvent<HTMLElement>) => startDrag(event, true, true),
    },
    cancelDragAndSettle,
    releaseInlineStyles,
  };
}
