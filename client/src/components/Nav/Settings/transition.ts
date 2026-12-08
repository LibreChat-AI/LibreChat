import { useLayoutEffect, useState } from 'react';

/** Headless UI marks a transition root and each child it is running with `data-transition`. */
function inFlight(root: HTMLElement): boolean {
  if (root.hasAttribute('data-transition')) {
    return true;
  }
  for (let i = 0; i < root.children.length; i++) {
    if (root.children[i].hasAttribute('data-transition')) {
      return true;
    }
  }
  return false;
}

/**
 * Headless UI reverses a `Transition` in place when `show` flips while it is still entering or
 * leaving. If the reversed classes commit a frame after it samples the running transitions, it
 * waits on the cancelled ones, then finds the reversed ones still running and never finishes:
 * the dialog stays mounted, modal and invisible. This hands `show` over only once the dialog root
 * and its transition children have settled, so a close during the enter plays the rest of the
 * enter and then the leave, and a reopen during the leave plays the rest of the leave and then a
 * fresh enter. Attach the returned ref to the element `Transition` wraps.
 */
export function useSettledShow(show: boolean): [boolean, (node: HTMLElement | null) => void] {
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const [settled, setSettled] = useState(show);

  if (root == null && settled !== show) {
    setSettled(show);
  }

  useLayoutEffect(() => {
    if (root == null || settled === show) {
      return;
    }
    if (!inFlight(root)) {
      setSettled(show);
      return;
    }
    const observer = new MutationObserver(() => {
      if (inFlight(root)) {
        return;
      }
      observer.disconnect();
      setSettled(show);
    });
    observer.observe(root, {
      subtree: true,
      attributes: true,
      attributeFilter: ['data-transition'],
    });
    return () => observer.disconnect();
  }, [root, show, settled]);

  return [settled, setRoot];
}
