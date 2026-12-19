import { useCallback, useEffect, useRef, useState } from 'react';
import type { AnimationEvent } from 'react';
import { useMediaQuery } from '~/hooks';

/** Clears the pulse if `animationend` never arrives (a hidden tab, a missing keyframe). */
const FALLBACK_CLEAR_MS = 260;

export interface UseIconActivateOptions {
  /** Plays the activation one-shot when it turns from false to true after mount. */
  active?: boolean;
  /** Suppresses the one-shot when false. */
  enabled?: boolean;
}

export interface UseIconActivateResult {
  pulsing: boolean;
  onAnimationEnd: (event: AnimationEvent<SVGSVGElement>) => void;
}

function hasRunningKeyframe(svg: SVGSVGElement): boolean {
  if (typeof svg.getAnimations !== 'function') {
    return false;
  }
  return svg
    .getAnimations({ subtree: true })
    .some((animation) => 'animationName' in animation && animation.playState === 'running');
}

/**
 * Marks a sidebar icon for its activation one-shot (`data-sidebar-icon-pulse`, animated by
 * `sidebar.css`) only when its destination becomes the current one: never on mount, so a
 * restored route or an already selected section stays still, and never with reduced motion.
 */
export function useIconActivate({
  active,
  enabled = true,
}: UseIconActivateOptions = {}): UseIconActivateResult {
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [pulsing, setPulsing] = useState(false);
  const previous = useRef(active);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stop = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    setPulsing(false);
  }, []);

  useEffect(() => {
    const was = previous.current;
    previous.current = active;
    if (!enabled || reduced || active !== true) {
      stop();
      return;
    }
    if (was !== false) {
      return;
    }
    setPulsing(true);
    timer.current = setTimeout(stop, FALLBACK_CLEAR_MS);
  }, [active, enabled, reduced, stop]);

  useEffect(() => stop, [stop]);

  const onAnimationEnd = useCallback(
    (event: AnimationEvent<SVGSVGElement>) => {
      if (!hasRunningKeyframe(event.currentTarget)) {
        stop();
      }
    },
    [stop],
  );

  return { pulsing, onAnimationEnd };
}
