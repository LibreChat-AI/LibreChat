import { useLayoutEffect, useRef } from 'react';

/** How far down the screen a page's failed block starts, whatever stands above it. */
const DEPTH = 0.42;

/**
 * Puts the failed block held by the returned ref at the same height on every page, rather than in
 * the middle of whatever box that page gives it. A dialog keeps its own centring.
 */
export default function useAnchor<T extends HTMLElement>(enabled: boolean) {
  const ref = useRef<T>(null);
  /* Without dependencies: what stands above the block can change with any render of its page. */
  useLayoutEffect(() => {
    const block = ref.current?.firstElementChild;
    if (!enabled || !(block instanceof HTMLElement) || block.closest('[role="dialog"]')) {
      return;
    }
    const place = () => {
      const above = Math.round(window.innerHeight * DEPTH - block.getBoundingClientRect().top);
      Object.assign(block.style, {
        height: 'auto',
        minHeight: '0',
        justifyContent: 'flex-start',
        paddingTop: `${Math.max(0, above)}px`,
      });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  });
  return ref;
}
