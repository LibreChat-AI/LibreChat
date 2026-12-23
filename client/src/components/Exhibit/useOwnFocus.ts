import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

/**
 * Keeps the focus in a question of LibreChat about an artifact. A click focuses the artifact, and
 * where that runs in a process of its own the focus arrives after the dialog has taken it. `inert`
 * on the frame does not keep it out, so it is taken back, once the browser is done: during the event
 * the keys would stay with the artifact.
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
    window.addEventListener('blur', takeBack, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('blur', takeBack, true);
    };
  }, [isOpen]);
  return place;
}
