import { act } from '@testing-library/react';

type Callback = (entries: Array<{ isIntersecting: boolean; target: Element }>) => void;

const observing = new Map<object, { callback: Callback; target: Element }>();

/** jsdom has no layout, so a list's `ScrollSentinel` never comes into view on its own. Install
 *  this before rendering, then call `reachListEnd` where a user would scroll to the end. */
export function installSentinelObserver() {
  observing.clear();
  class SentinelObserver {
    constructor(private readonly callback: Callback) {}
    observe(target: Element) {
      observing.set(this, { callback: this.callback, target });
    }

    unobserve() {
      observing.delete(this);
    }

    disconnect() {
      observing.delete(this);
    }

    takeRecords() {
      return [];
    }
  }
  Object.defineProperty(window, 'IntersectionObserver', {
    writable: true,
    configurable: true,
    value: SentinelObserver,
  });
}

/** Scrolls every mounted sentinel into reach, as reaching the bottom of the list would.
 *  `earlier` holds changes a busy page had not delivered yet, which arrive first. */
export async function reachListEnd(...earlier: boolean[]) {
  await act(async () => {
    for (const { callback, target } of Array.from(observing.values())) {
      callback([...earlier, true].map((isIntersecting) => ({ isIntersecting, target })));
    }
  });
}
