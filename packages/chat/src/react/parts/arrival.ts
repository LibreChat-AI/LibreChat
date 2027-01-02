import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { isComposerTextarea } from '../../core/composer';
import { isRectVisible } from '../../core/viewport';
import { getChatPane } from '../../core/pane';

/**
 * Focus is nowhere, or in the empty composer that just sent the turn `arriving` belongs to:
 * the composer of the same pane. An empty composer in another pane is the reader at work on
 * another conversation, and is not taken from them.
 */
export function isFocusIdle(arriving: Element | null): boolean {
  const active = document.activeElement;
  if (active == null || active === document.body) {
    return true;
  }
  return (
    isComposerTextarea(active) &&
    active.value.trim().length === 0 &&
    getChatPane(active) === getChatPane(arriving)
  );
}

/** An option that gets the focus because its question just appeared looks as under a pointer: it
 *  shows where the next key lands. The ring of the keyboard comes with the first key. */
export function markArrival(option: HTMLElement): void {
  const clear = () => {
    option.removeAttribute('data-arrived');
    option.removeEventListener('keydown', clear);
    option.removeEventListener('blur', clear);
  };
  option.setAttribute('data-arrived', '');
  option.addEventListener('keydown', clear);
  option.addEventListener('blur', clear);
}

/**
 * Runs `arrive` once, the first moment `targetRef` is on screen after `enabled`
 * turns on. A question card can arrive below a reader who has scrolled up, where
 * focus would land on a control they cannot see: the thread following its tail
 * brings the card on screen at once, a reader scrolled away brings it there by
 * scrolling back. `arrive` decides whether focus is still idle by then.
 *
 * Observer entries can be stale while the thread is still settling, so each one
 * re-measures the target against the viewport and its scroll containers.
 */
export default function useArrivalFocus(
  enabled: boolean,
  targetRef: RefObject<HTMLElement>,
  arrive: () => void,
): void {
  const arriveRef = useRef(arrive);
  arriveRef.current = arrive;
  useEffect(() => {
    if (!enabled) {
      return;
    }
    const target = targetRef.current;
    if (target == null || typeof IntersectionObserver === 'undefined') {
      arriveRef.current();
      return;
    }
    const observer = new IntersectionObserver(() => {
      if (!isRectVisible(target)) {
        return;
      }
      observer.disconnect();
      arriveRef.current();
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [enabled, targetRef]);
}
