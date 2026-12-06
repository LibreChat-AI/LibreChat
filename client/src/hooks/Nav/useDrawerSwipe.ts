import { useEffect, useRef } from 'react';
import {
  EASING,
  TRANSITION_MS,
  MOBILE_DRAWER_ID,
  MOBILE_DRAWER_WIDTH,
  MOBILE_DRAWER_TRANSITION,
  MOBILE_SCRIM_ID,
  DRAWER_UNPAINTED,
} from '~/components/UnifiedSidebar/constants';

/** Horizontal travel before the gesture claims the touch (also the tap filter). */
const ACTIVATION_DISTANCE = 10;
/** |dx| must beat |dy| by this ratio to claim; otherwise vertical scroll wins. */
const AXIS_LOCK_RATIO = 1.5;
/** Fraction of the drawer width past which release commits the open/close. */
const COMMIT_DISTANCE_RATIO = 0.35;
/** px/ms — a flick past this commits regardless of distance… */
const COMMIT_VELOCITY = 0.3;
/** …but never from a twitch shorter than this. */
const FLICK_MIN_DISTANCE = 24;
/** A release this long after the last move is a hold, not a flick. */
const VELOCITY_HOLD_MS = 100;
/** Inline styles are cleared this long after TRANSITION_MS, then classes own the state. */
const SETTLE_BUFFER_MS = 80;

/**
 * Which physical way "open" points: 1 when the drawer sits on the left (LTR),
 * -1 when it sits on the right (RTL). Read from the drawer itself, the element
 * anchored to the inline-start edge, and multiplied into every horizontal
 * distance, velocity and transform so the gesture logic below reasons in
 * logical terms (positive = toward open).
 */
const drawerSign = (drawer: HTMLElement): 1 | -1 =>
  window.getComputedStyle(drawer).direction === 'rtl' ? -1 : 1;

/** Fully offscreen past the drawer's inline-start edge. */
const closedDrawerTransform = (sign: 1 | -1) => `translate3d(${-100 * sign}%, 0, 0)`;

/** Reads the drawer's current horizontal translation in CSS pixels from its
 *  computed matrix (or inline transform fallback in JSDOM), so catching a
 *  mid-flight CSS transition freezes right at the visual frame under the finger. */
const readTranslateX = (drawer: HTMLElement): number => {
  const computed = window.getComputedStyle(drawer).transform;
  const value = computed && computed !== 'none' ? computed : drawer.style.transform;
  if (!value || value === 'none') {
    return 0;
  }
  const matrix3d = value.match(/^matrix3d\(([^)]+)\)$/);
  if (matrix3d) {
    const tx = parseFloat(matrix3d[1].split(',')[12]);
    return Number.isFinite(tx) ? tx : 0;
  }
  const matrix = value.match(/^matrix\(([^)]+)\)$/);
  if (matrix) {
    const tx = parseFloat(matrix[1].split(',')[4]);
    return Number.isFinite(tx) ? tx : 0;
  }
  const translate = value.match(/translate(?:3d|X)\(\s*([-+]?\d*\.?\d+)(px|%)/);
  if (translate) {
    const num = parseFloat(translate[1]);
    if (!Number.isFinite(num)) {
      return 0;
    }
    if (translate[2] === '%') {
      return (num / 100) * (drawer.clientWidth || window.innerWidth);
    }
    return num;
  }
  return 0;
};

const settledScrimTransition = (): string =>
  window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ? ''
    : `opacity ${TRANSITION_MS}ms ${EASING}`;

/** Same kick as the drawer transforms: the scrim must not wait for the
 *  Recoil commit, which a large conversation can delay past the slide. */
const setScrimOpacity = (open: boolean) => {
  const scrim = document.getElementById(MOBILE_SCRIM_ID);
  if (scrim == null) {
    return;
  }
  scrim.style.transition = settledScrimTransition();
  scrim.style.opacity = open ? '1' : '0';
  /** Recoil still has expanded=false during an open kick, so the class
   *  pointer-events-none would leave the fading-in scrim click-through. Every
   *  close hands capture back to the expanded/isSliding classes, which hold it
   *  for exactly the slide; keeping the override would outlive them by the
   *  settle buffer and swallow taps on the strip. */
  scrim.style.pointerEvents = open ? 'auto' : '';
};

/**
 * A close whose open never committed — a second toggle retargets the slide
 * inside the deferred flip, or an open drag falls short and snaps back — moves
 * the drawer without `expanded` ever changing, so the dismiss guard has no state
 * transition to arm from. The slide reports itself here instead.
 */
let slideListener: ((next: boolean) => void) | null = null;
let catchListener: (() => void) | null = null;

export function setDrawerSlideListener(listener: ((next: boolean) => void) | null): void {
  slideListener = listener;
}

export function notifyDrawerSlide(next: boolean): void {
  slideListener?.(next);
}

/** Lets the dismiss guard pause its `isSliding` timer when a finger catches a
 *  slide mid-flight so neither the drawer visibility nor the scrim unmounts
 *  underneath the active drag. */
export function setDrawerCatchListener(listener: (() => void) | null): void {
  catchListener = listener;
}

export function notifyDrawerCatch(): void {
  catchListener?.();
}

/** Surfaces where a horizontal drag means selection or caret work, never navigation. */
const TEXT_SURFACE_SELECTOR = 'textarea, input, select, [contenteditable="true"]';

let drawerAnimator: ((next: boolean) => void) | null = null;

/** How a kicked toggle was handled: no animator (desktop/logged out — state
 * applied immediately), reduced-motion snap (applied immediately, no slide
 * frames), or a deferred slide. */
export type DrawerKickMode = 'none' | 'snap' | 'slide';

/** Target of a slide whose state flip is still deferred, or null when no
 * flip is pending. Lets rapid toggles invert the LATEST intent instead of
 * the stale committed atom value. */
let pendingFlipTarget: boolean | null = null;

export function getPendingDrawerFlip(): boolean | null {
  return pendingFlipTarget;
}

/** Compositor clock for the in-flight slide, so the close guard can expire
 *  at the animation deadline rather than TRANSITION_MS after a delayed commit. */
let animationStartedAt: number | null = null;

export function markDrawerAnimationStart(at: number | null = performance.now()): void {
  animationStartedAt = at;
}

export function getDrawerAnimationStartedAt(): number | null {
  return animationStartedAt;
}

/**
 * Starts the drawer slide imperatively and owns WHEN the caller's state
 * flip runs. Wrapping the flip in `startTransition` is not enough: Recoil
 * notifies subscribers outside the transition scope, so the commit — which a
 * large conversation stretches to hundreds of ms of context re-renders plus
 * the pane's `inert` recalc — flushes synchronously inside the tap's task and
 * delays the slide's first frame (measured ~250ms on a 60-message thread at
 * 4× throttle).
 *
 * So: start the slide imperatively, then run `applyState` three frames
 * later — the animator writes the target transforms in frame 1, frame 2
 * paints the first interpolated position, and by frame 3 the transform
 * animation is compositor-driven (`willChange` is set in the tap's task), so
 * the commit lands mid-slide without stuttering or delaying it. When the
 * swipe hook is not active — desktop, logged out — `applyState` runs
 * immediately and React animates the layout as before.
 *
 * Returns how the toggle was handled, so callers can keep affordances off
 * the paths where they do not apply — e.g. the desktop focus timer only
 * runs on 'none', and follow-up work defers only on 'slide'.
 */
export function kickDrawerAnimation(next: boolean, applyState: () => void): DrawerKickMode {
  const animator = drawerAnimator;
  if (animator == null) {
    applyState();
    return 'none';
  }
  animator(next);
  /** Reduced motion snaps — there are no slide frames to protect, and
   * deferring would let a slow-frame device outrun the 80ms window that
   * restores transitions, turning the snap back into a full slide. The
   * urgent commit runs inside this same task, which the restore timer
   * cannot preempt. */
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    applyState();
    return 'snap';
  }
  pendingFlipTarget = next;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        /** Applies only while still the LATEST un-superseded intent. A
         * retarget hands the state to its own deferred flip — this one
         * transiently committing the old direction would re-register the
         * animator and get the newer flip judged stale. Teardown and
         * re-registration (breakpoint cross, logout, route change) clear
         * the pending target in the effect cleanup, so stale flips drop
         * out here as well instead of toggling the DESKTOP sidebar or
         * persisting drawer state past logout. */
        if (pendingFlipTarget !== next) {
          return;
        }
        pendingFlipTarget = null;
        applyState();
      });
    });
  });
  return 'slide';
}

/**
 * Walks from `start` up to `boundary` looking for a horizontal scroller that
 * can still consume a pan in `direction` (1 = finger moving right, which
 * reveals content to the left, i.e. needs `scrollLeft > 0`). `direction` is
 * physical on purpose: what a scroller can consume depends on where its
 * content sits on screen, not on which way the drawer opens. A rightward
 * swipe inside a code block only defers to the block while it can actually
 * scroll that way — parked at its edge, the drawer may claim the drag.
 */
export function findHorizontalScrollBlocker(
  start: Element | null,
  boundary: Element,
  direction: 1 | -1,
): Element | null {
  let node: Element | null = start;
  while (node != null) {
    if (node instanceof HTMLElement && node.scrollWidth > node.clientWidth + 1) {
      const style = window.getComputedStyle(node);
      if (style.overflowX === 'auto' || style.overflowX === 'scroll') {
        const maxScroll = node.scrollWidth - node.clientWidth;
        /** RTL scrollers report `scrollLeft` in [-max, 0] with 0 at the right
         * edge; normalize to visual distance-from-left-edge so the finger
         * direction maps the same way in both document directions. */
        const fromLeftEdge =
          style.direction === 'rtl' ? node.scrollLeft + maxScroll : node.scrollLeft;
        const remaining = direction === 1 ? fromLeftEdge : maxScroll - fromLeftEdge;
        if (remaining > 1) {
          return node;
        }
      }
    }
    if (node === boundary) {
      return null;
    }
    node = node.parentElement;
  }
  return null;
}

type DrawerSwipeOptions = {
  /** The stationary chat pane used as the opening gesture surface. */
  paneRef: React.RefObject<HTMLDivElement | null>;
  enabled: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

type Sample = { t: number; x: number };

type Gesture = {
  phase: 'tracking' | 'claimed' | 'dead';
  opening: boolean;
  /** True when the touch interrupted an active CSS slide instead of starting at rest. */
  caught: boolean;
  /** Destination the interrupted slide was heading toward; resumed if the catch never drags. */
  caughtTarget: boolean;
  /** Logical drawer progress [0..width] captured at touchstart (0 = closed, width = open). */
  startProgress: number;
  /** Element bounding horizontal scroll-blocker lookup for non-caught drags. */
  boundary: HTMLElement;
  /** Identifier of the initiating touch: a second finger never becomes it. */
  touchId: number;
  startX: number;
  startY: number;
  /** Logical travel: positive toward open, whichever side the drawer is on. */
  dx: number;
  /** See `drawerSign`; captured at touchstart so one gesture never changes sides. */
  sign: 1 | -1;
  width: number;
  reducedMotion: boolean;
  drawer: HTMLElement;
  prevSample: Sample;
  lastSample: Sample;
  raf: number | null;
  /** Set before scheduling so coalescing holds even if rAF fires synchronously. */
  rafScheduled: boolean;
};

/**
 * The drawer's resting transition. Nothing under reduced motion, where
 * every drawer move snaps: handing an animating value back would leave the
 * element ready to ease the next change.
 */
const settledTransition = (): string =>
  window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'none' : MOBILE_DRAWER_TRANSITION;

/** Returns every transient inline property to what React/classes render for
 * `open`. Width, visibility, and scrim properties are reasserted because React
 * does not restore unchanged style props after an imperative write. */
const releaseInlineStyles = (drawer: HTMLElement, open: boolean) => {
  drawer.style.transform = '';
  drawer.style.willChange = '';
  /** Re-asserted rather than cleared, for the same reason as the width below:
   *  a closed drawer is not painted (see DRAWER_UNPAINTED), React has already
   *  written that value by the time this runs (the travel window closes at
   *  TRANSITION_MS and this runs a buffer later) and clearing the property
   *  would drop it while React believes its unchanged prop is still applied. */
  drawer.style.visibility = open ? '' : DRAWER_UNPAINTED;
  /** The close pins a measured width, and clearing would drop the declarative
   * value with it: React will not re-assert a style prop whose value it has
   * not changed. */
  drawer.style.width = MOBILE_DRAWER_WIDTH;
  drawer.style.transition = settledTransition();
  markDrawerAnimationStart(null);
  const scrim = document.getElementById(MOBILE_SCRIM_ID);
  if (scrim != null) {
    scrim.style.transition = settledScrimTransition();
    scrim.style.opacity = open ? '1' : '0';
    scrim.style.pointerEvents = '';
  }
};

const dragProgress = (gesture: Gesture): number =>
  Math.min(Math.max(gesture.startProgress + gesture.dx, 0), gesture.width);

const dragTransform = (gesture: Gesture): string => {
  const progress = dragProgress(gesture);
  return `translate3d(${(progress - gesture.width) * gesture.sign}px, 0, 0)`;
};

/**
 * Follow-the-finger swipe between the mobile drawer and the chat pane, which
 * stays stationary beneath it. Built on touch events with a
 * selectively non-passive `touchmove` — `touch-action` on the app shell would
 * silently kill every horizontal scroller in the chat (code blocks, tables,
 * carousels), and React's own onTouchMove registers passive, so
 * `preventDefault` there is a no-op. During a drag the drawer gets direct
 * rAF-coalesced transform writes and no React state changes; release animates
 * to the nearest state and only then flips `useSidebarState`.
 *
 * Open listens on the pane (portaled overlays mount to `body`, outside it) and
 * close on the drawer, which carries `touch-pan-y` since it has no horizontal
 * scrollers of its own. On an iOS Safari tab the system back gesture owns the
 * outer edge and is not preventable, which is exactly why activation is the
 * whole pane rather than an edge zone; installed standalone, the edge is ours.
 */
export default function useDrawerSwipe({
  paneRef,
  enabled,
  open,
  onOpenChange,
}: DrawerSwipeOptions) {
  const gestureRef = useRef<Gesture | null>(null);
  /** `id` is null while a kicked settle waits for its staged frame: the
   * release deadline runs on the frame clock, not the wall clock. */
  const settleRef = useRef<{
    id: ReturnType<typeof setTimeout> | null;
    target: boolean;
    drawer: HTMLElement;
    reducedMotion: boolean;
  } | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  /** Reconciles external `open` / `enabled` transitions without tearing down
   *  the touch listeners when a deferred flip lands mid-slide or mid-catch. */
  useEffect(() => {
    const pending = settleRef.current;
    if (pending != null && (!enabled || pending.target !== open)) {
      if (pending.id != null) {
        clearTimeout(pending.id);
      }
      if (pendingFlipTarget === pending.target) {
        pendingFlipTarget = null;
      }
      settleRef.current = null;
      releaseInlineStyles(pending.drawer, enabled && open);
    }

    const active = gestureRef.current;
    if (active != null) {
      const contradicted =
        !enabled || (active.caught ? open !== active.caughtTarget : open === active.opening);
      if (contradicted) {
        if ((active.phase === 'claimed' || active.caught) && !active.reducedMotion) {
          releaseInlineStyles(active.drawer, enabled && open);
        }
        if (active.raf != null) {
          cancelAnimationFrame(active.raf);
        }
        gestureRef.current = null;
      }
    }
  }, [enabled, open]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const pane = paneRef.current;
    const drawer = document.getElementById(MOBILE_DRAWER_ID);
    if (pane == null || drawer == null) {
      return;
    }
    const shell = pane.parentElement;
    const targets: HTMLElement[] =
      shell != null && shell !== document.body && shell.contains(drawer) ? [shell] : [pane, drawer];

    const clearDrag = (gesture: Gesture) => {
      if (gesture.raf != null) {
        cancelAnimationFrame(gesture.raf);
      }
      gestureRef.current = null;
    };

    /** Arms the inline-style handoff: after the shared transition has played
     * out, every transient property returns to what React/classes render. */
    const scheduleRelease = (drawerEl: HTMLElement, next: boolean, reducedMotion = false) => {
      const id = setTimeout(() => {
        settleRef.current = null;
        releaseInlineStyles(drawerEl, next);
      }, TRANSITION_MS + SETTLE_BUFFER_MS);
      settleRef.current = { id, target: next, drawer: drawerEl, reducedMotion };
    };

    /** Animates the drawer to `next`, flips state, then returns ownership
     * of every inline property to what React/classes render for that state. */
    const settle = (gesture: Gesture, next: boolean) => {
      clearDrag(gesture);
      if (gesture.reducedMotion) {
        if (next !== openRef.current) {
          /** Snap: suppress the shared 300ms transition for this state flip,
           * then hand it back once the render has committed. */
          gesture.drawer.style.transition = 'none';
          onOpenChangeRef.current(next);
          const id = setTimeout(() => {
            settleRef.current = null;
            gesture.drawer.style.transition = settledTransition();
          }, SETTLE_BUFFER_MS);
          settleRef.current = { id, target: next, drawer: gesture.drawer, reducedMotion: true };
        }
        return;
      }
      const { drawer: drawerEl } = gesture;
      drawerEl.style.transition = MOBILE_DRAWER_TRANSITION;
      drawerEl.style.transform = next
        ? 'translate3d(0, 0, 0)'
        : closedDrawerTransform(gesture.sign);
      markDrawerAnimationStart();
      notifyDrawerSlide(next);
      setScrimOpacity(next);
      if (next !== openRef.current) {
        onOpenChangeRef.current(next);
      }
      scheduleRelease(drawerEl, next);
    };

    /** Imperative slide for button/keyboard toggles: same transforms and
     * release lifecycle as a gesture settle, but the CALLER owns the state
     * flip so nothing here calls `onOpenChange`. A drag in progress owns the
     * inline styles, so it wins; an in-flight settle already heading to
     * `next` needs no second start. */
    const animateTo = (next: boolean) => {
      /** The committed `open` goes stale while a flip is deferred: a rapid
       * second toggle must compare against the in-flight settle's target or
       * it early-returns and the visual never retargets. */
      const effectiveTarget = settleRef.current?.target ?? openRef.current;
      if (next === effectiveTarget || gestureRef.current != null) {
        return;
      }
      const pending = settleRef.current;
      if (pending != null) {
        if (pending.id != null) {
          clearTimeout(pending.id);
        }
        settleRef.current = null;
      }
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        /** Snap: suppress the shared transition through the state flip the
         * caller is about to make, then hand it back once committed. */
        drawer.style.transition = 'none';
        const id = setTimeout(() => {
          settleRef.current = null;
          drawer.style.transition = settledTransition();
        }, SETTLE_BUFFER_MS);
        settleRef.current = { id, target: next, drawer, reducedMotion: true };
        return;
      }
      drawer.style.willChange = 'transform';
      /** Paint before the deferred state flip, including on a retargeted close. */
      drawer.style.visibility = 'visible';
      /** Armed BEFORE the frame below (id: null, no deadline yet) so the
       * staged write can verify its target is still wanted. A retarget, catch,
       * or reconciliation cancel clears/replaces the settle and voids the write. */
      settleRef.current = { id: null, target: next, drawer, reducedMotion: false };
      requestAnimationFrame(() => {
        const armed = settleRef.current;
        if (armed == null || armed.target !== next || armed.id != null) {
          return;
        }
        drawer.style.transition = MOBILE_DRAWER_TRANSITION;
        /** Pin the closing width so rotation or a strip change cannot retarget
         *  the slide's travel midway. Opening restores the configured width. */
        drawer.style.width = next
          ? MOBILE_DRAWER_WIDTH
          : `${drawer.getBoundingClientRect().width || window.innerWidth}px`;
        drawer.style.transform = next
          ? 'translate3d(0, 0, 0)'
          : closedDrawerTransform(drawerSign(drawer));
        markDrawerAnimationStart();
        notifyDrawerSlide(next);
        setScrimOpacity(next);
        void drawer.getBoundingClientRect();
        armed.id = setTimeout(() => {
          settleRef.current = null;
          releaseInlineStyles(drawer, next);
        }, TRANSITION_MS + SETTLE_BUFFER_MS);
      });
    };
    drawerAnimator = animateTo;

    const onTouchStart = (event: TouchEvent) => {
      if (gestureRef.current != null || event.touches.length !== 1) {
        return;
      }
      const target = event.target as Element | null;
      if (target == null || target.closest(TEXT_SURFACE_SELECTOR) != null) {
        return;
      }
      const touch = event.touches[0];
      const sample = { t: event.timeStamp, x: touch.clientX };
      const sign = drawerSign(drawer);
      const width = drawer.clientWidth || window.innerWidth;
      const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const pending = settleRef.current;

      if (pending != null) {
        if (pending.reducedMotion || reducedMotion) {
          return;
        }
        const scrim = document.getElementById(MOBILE_SCRIM_ID);
        const insideDrawerShell =
          drawer.contains(target) || pane.contains(target) || (scrim?.contains(target) ?? false);
        if (!insideDrawerShell) {
          return;
        }
        const currentX = readTranslateX(drawer);
        const startProgress = Math.min(Math.max(width + currentX * sign, 0), width);
        const targetProgress = pending.target ? width : 0;
        /** The close guard keeps the scrim over the pane a beat after the drawer lands,
         *  and a touch there is outside the pane the resting gesture below needs. Only a
         *  catch holds that guard for the length of a drag, so it is one at rest too. */
        const onGuard = !pending.target && (scrim?.contains(target) ?? false);
        const alreadyAtRest =
          !onGuard && pending.id != null && Math.abs(startProgress - targetProgress) <= 1;

        if (!alreadyAtRest) {
          if (pending.id != null) {
            clearTimeout(pending.id);
          }
          settleRef.current = null;
          if (pendingFlipTarget === pending.target) {
            pendingFlipTarget = null;
          }
          notifyDrawerCatch();
          drawer.style.transition = 'none';
          drawer.style.willChange = 'transform';
          drawer.style.visibility = 'visible';
          drawer.style.transform = `translate3d(${(startProgress - width) * sign}px, 0, 0)`;
          if (scrim != null && width > 0) {
            scrim.style.transition = 'none';
            scrim.style.opacity = String(startProgress / width);
            scrim.style.pointerEvents = 'auto';
          }
          gestureRef.current = {
            phase: 'tracking',
            opening: !pending.target,
            caught: true,
            caughtTarget: pending.target,
            startProgress,
            boundary: shell && shell !== document.body ? shell : pane,
            touchId: touch.identifier,
            startX: touch.clientX,
            startY: touch.clientY,
            dx: 0,
            sign,
            width,
            reducedMotion: false,
            drawer,
            prevSample: sample,
            lastSample: sample,
            raf: null,
            rafScheduled: false,
          };
          return;
        }
        /** The CSS slide already reached its destination inside SETTLE_BUFFER_MS:
         *  finalize inline styles immediately and handle this touch as a resting gesture. */
        if (pending.id != null) {
          clearTimeout(pending.id);
        }
        settleRef.current = null;
        releaseInlineStyles(pending.drawer, pending.target);
      }

      const isOpen = openRef.current;
      const restingSurface = isOpen ? drawer : pane;
      if (!restingSurface.contains(target)) {
        return;
      }
      gestureRef.current = {
        phase: 'tracking',
        opening: !isOpen,
        caught: false,
        caughtTarget: isOpen,
        startProgress: isOpen ? width : 0,
        boundary: restingSurface,
        touchId: touch.identifier,
        startX: touch.clientX,
        startY: touch.clientY,
        dx: 0,
        sign,
        width,
        reducedMotion,
        drawer,
        prevSample: sample,
        lastSample: sample,
        raf: null,
        rafScheduled: false,
      };
    };

    const scheduleDragFrame = (gesture: Gesture) => {
      if (gesture.reducedMotion || gesture.rafScheduled) {
        return;
      }
      gesture.rafScheduled = true;
      gesture.raf = requestAnimationFrame(() => {
        gesture.rafScheduled = false;
        gesture.raf = null;
        gesture.drawer.style.transform = dragTransform(gesture);
        const scrim = document.getElementById(MOBILE_SCRIM_ID);
        if (scrim != null && gesture.width > 0) {
          scrim.style.transition = 'none';
          scrim.style.opacity = String(dragProgress(gesture) / gesture.width);
        }
      });
    };

    const onTouchMove = (event: TouchEvent) => {
      const gesture = gestureRef.current;
      if (gesture == null || gesture.phase === 'dead') {
        return;
      }
      const touch = Array.from(event.touches).find(
        (candidate) => candidate.identifier === gesture.touchId,
      );
      if (event.touches.length !== 1 || touch == null) {
        if (gesture.phase === 'claimed' || gesture.caught) {
          settle(gesture, gesture.caught ? gesture.caughtTarget : openRef.current);
        } else {
          clearDrag(gesture);
        }
        return;
      }
      const physicalDx = touch.clientX - gesture.startX;
      const dx = physicalDx * gesture.sign;
      const dy = touch.clientY - gesture.startY;

      if (gesture.phase === 'tracking') {
        const horizontal = Math.abs(dx) >= ACTIVATION_DISTANCE;
        const wins = Math.abs(dx) >= Math.abs(dy) * AXIS_LOCK_RATIO;
        if (horizontal && wins) {
          if (!gesture.caught) {
            /** Opening travels away from the edge the drawer hides behind (the
             *  inline start), closing travels back toward it. */
            const wrongWay = gesture.opening ? dx <= 0 : dx >= 0;
            const blocker = wrongWay
              ? null
              : findHorizontalScrollBlocker(
                  event.target as Element | null,
                  gesture.boundary,
                  physicalDx > 0 ? 1 : -1,
                );
            if (wrongWay || blocker != null) {
              gesture.phase = 'dead';
              return;
            }
          }
          gesture.phase = 'claimed';
          if (!gesture.reducedMotion) {
            gesture.drawer.style.transition = 'none';
            gesture.drawer.style.willChange = 'transform';
            /** The drag paints the drawer before any state flip: it follows the
             *  finger out of a closed state, which is not painted. */
            gesture.drawer.style.visibility = 'visible';
            if (!gesture.caught) {
              gesture.width = gesture.drawer.clientWidth || window.innerWidth;
              gesture.startProgress = gesture.opening ? 0 : gesture.width;
            }
          }
        } else if (Math.abs(dy) >= ACTIVATION_DISTANCE) {
          if (gesture.caught) {
            settle(gesture, gesture.caughtTarget);
          } else {
            gesture.phase = 'dead';
          }
          return;
        } else {
          return;
        }
      }

      event.preventDefault();
      gesture.dx = dx;
      gesture.prevSample = gesture.lastSample;
      gesture.lastSample = { t: event.timeStamp, x: touch.clientX };
      scheduleDragFrame(gesture);
    };

    const onTouchEnd = (event: TouchEvent) => {
      const gesture = gestureRef.current;
      if (gesture == null) {
        return;
      }
      /** Only the initiating finger's lift ends the gesture; a second finger
       * lifting is not a release. */
      const initiatingEnded = Array.from(event.changedTouches).some(
        (candidate) => candidate.identifier === gesture.touchId,
      );
      if (!initiatingEnded) {
        return;
      }
      if (gesture.phase !== 'claimed') {
        if (gesture.caught) {
          settle(gesture, gesture.caughtTarget);
        } else {
          clearDrag(gesture);
        }
        return;
      }
      /** The initiating finger left while another remains: ambiguous, so
       * revert rather than let the survivor inherit half a gesture. */
      if (event.touches.length > 0) {
        settle(gesture, gesture.caught ? gesture.caughtTarget : openRef.current);
        return;
      }
      const elapsed = gesture.lastSample.t - gesture.prevSample.t;
      /** A flick's momentum expires if the finger holds still before lifting:
       * velocity is only trusted when release follows the last move promptly. */
      const held = event.timeStamp - gesture.lastSample.t > VELOCITY_HOLD_MS;
      const velocity =
        !held && elapsed > 0
          ? ((gesture.lastSample.x - gesture.prevSample.x) * gesture.sign) / elapsed
          : 0;

      if (gesture.caught) {
        const isFlick =
          Math.abs(velocity) >= COMMIT_VELOCITY && Math.abs(gesture.dx) >= FLICK_MIN_DISTANCE;
        const next = isFlick ? velocity > 0 : dragProgress(gesture) >= gesture.width * 0.5;
        settle(gesture, next);
        return;
      }

      const progress = gesture.opening ? gesture.dx : -gesture.dx;
      const towardTarget = gesture.opening ? velocity : -velocity;
      const committed =
        progress >= gesture.width * COMMIT_DISTANCE_RATIO ||
        (towardTarget >= COMMIT_VELOCITY && progress >= FLICK_MIN_DISTANCE);
      settle(gesture, committed ? gesture.opening : openRef.current);
    };

    const onTouchCancel = () => {
      const gesture = gestureRef.current;
      if (gesture == null) {
        return;
      }
      if (gesture.phase === 'claimed' || gesture.caught) {
        settle(gesture, gesture.caught ? gesture.caughtTarget : openRef.current);
      } else {
        clearDrag(gesture);
      }
    };

    for (const target of targets) {
      target.addEventListener('touchstart', onTouchStart, { passive: true });
      target.addEventListener('touchmove', onTouchMove, { passive: false });
      target.addEventListener('touchend', onTouchEnd, { passive: true });
      target.addEventListener('touchcancel', onTouchCancel, { passive: true });
    }
    return () => {
      drawerAnimator = null;
      /** A pending intent from the torn-down world must not leak into the
       * next one: a desktop toggle right after a breakpoint cross has to
       * invert the committed value, and the deferred flip that would have
       * consumed this target now drops out of its superseded check. */
      pendingFlipTarget = null;
      for (const target of targets) {
        target.removeEventListener('touchstart', onTouchStart);
        target.removeEventListener('touchmove', onTouchMove);
        target.removeEventListener('touchend', onTouchEnd);
        target.removeEventListener('touchcancel', onTouchCancel);
      }
      const gesture = gestureRef.current;
      if (gesture?.raf != null) {
        cancelAnimationFrame(gesture.raf);
        gesture.raf = null;
        gesture.rafScheduled = false;
      }
    };
  }, [enabled, paneRef]);

  useEffect(
    () => () => {
      if (settleRef.current?.id != null) {
        clearTimeout(settleRef.current.id);
      }
    },
    [],
  );
}
