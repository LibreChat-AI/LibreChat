import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

/** Nobody answers a question sooner. A key released before that was pressed for something else. */
const SEEN_MS = 500;

/**
 * Keeps the focus in a question of LibreChat about an artifact. A click focuses the artifact, and
 * where that runs in a process of its own the focus arrives after the dialog has taken it. `inert`
 * on the frame does not keep it out, so it is taken back, once the browser is done: during the event
 * the keys would stay with the artifact.
 *
 * An Escape pressed before that goes to the artifact, but its release arrives here. The question
 * then gets the whole key, so that one press is enough.
 */
export default function useOwnFocus<Element extends HTMLElement>(
  isOpen: boolean,
): RefObject<Element> {
  const place = useRef<Element>(null);
  useEffect(() => {
    if (!isOpen) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const takeBack = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (document.activeElement instanceof HTMLIFrameElement) {
          place.current?.focus();
        }
      });
    };
    const openedAt = performance.now();
    let isPressed = false;
    const notePress = ({ key }: KeyboardEvent) => {
      isPressed ||= key === 'Escape';
    };
    const finishPress = ({ key, target }: KeyboardEvent) => {
      if (key !== 'Escape') {
        return;
      }
      if (!isPressed && performance.now() - openedAt > SEEN_MS) {
        /** As a key, so that only the question in front takes it, and only if it may close. */
        target?.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        );
      }
      isPressed = false;
    };
    window.addEventListener('blur', takeBack, true);
    window.addEventListener('keydown', notePress, true);
    window.addEventListener('keyup', finishPress, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('blur', takeBack, true);
      window.removeEventListener('keydown', notePress, true);
      window.removeEventListener('keyup', finishPress, true);
    };
  }, [isOpen]);
  return place;
}
