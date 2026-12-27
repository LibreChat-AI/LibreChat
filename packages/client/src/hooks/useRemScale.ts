import { useSyncExternalStore } from 'react';
import { getRemScale, invalidateRemScale } from '~/utils/remScale';

const listeners = new Set<() => void>();
let observer: MutationObserver | undefined;

/**
 * Watches the root element rather than the stored preference, so the value is
 * already correct on the render that follows a scale change, including one that
 * arrives from another tab through a storage event.
 */
const subscribe = (onStoreChange: () => void): (() => void) => {
  if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') {
    return () => undefined;
  }
  if (!observer) {
    observer = new MutationObserver(() => {
      invalidateRemScale();
      listeners.forEach((notify) => notify());
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    // The root may have changed between the first render and subscription.
    invalidateRemScale();
  }
  listeners.add(onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
    if (listeners.size === 0) {
      observer?.disconnect();
      observer = undefined;
      invalidateRemScale();
    }
  };
};

/**
 * Ratio between a rendered rem and the 16px baseline, for layout that cannot be
 * expressed in CSS: virtualized row heights and drag-resized panels.
 */
export default function useRemScale(): number {
  return useSyncExternalStore(subscribe, getRemScale, () => 1);
}
