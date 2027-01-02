import { useCallback, useState } from 'react';
import type { UIEvent } from 'react';
import { cn } from '~/utils';
import './fades.css';

type EdgeFadeSurface = 'page' | 'sidebar';

/** The padding and alpha edge mask a scroller keeps at each end: slightly taller than the fade
 *  zones (`1.25rem` top, `1.75rem` bottom) so content sits clear at rest while both rows and
 *  native/overlay scrollbars fade smoothly into transparency at either edge. */
export const fadeInset = 'pt-6 pb-8 scroll-edge-fade';

/**
 * The edge mask of a scroller whose first row rests close under what is above it: only the end
 * fades while the list is at its start, and both edges once it is scrolled. Spread it on the
 * scroller, which keeps its own padding; `onScroll` is the scroller's own handler.
 */
export function useEdgeFade<T extends HTMLElement>(onScroll?: (event: UIEvent<T>) => void) {
  const [isScrolled, setIsScrolled] = useState(false);
  const handleScroll = useCallback(
    (event: UIEvent<T>) => {
      /* A list scrolled inside this one bubbles its own event up in React. */
      if (event.target === event.currentTarget) {
        setIsScrolled(event.currentTarget.scrollTop > 1);
      }
      onScroll?.(event);
    },
    [onScroll],
  );
  return {
    onScroll: handleScroll,
    'data-edge-fade': isScrolled ? 'both' : 'bottom',
  } as const;
}

/**
 * Decorative geometry markers matching the top (`1.25rem`) and bottom (`1.75rem`) fade zones
 * of a scroll container. The visual fade itself is applied on the scroll container via
 * `.scroll-edge-fade` (`mask-image`) so the scrollbar fades with the content across every
 * theme and scrollbar mode without interfering with scrolling or pointer events.
 */
export default function EdgeFades(_props: { surface: EdgeFadeSurface }) {
  const edge = 'pointer-events-none absolute inset-x-0';
  return (
    <>
      <div aria-hidden="true" className={cn(edge, 'top-0 h-5')} />
      <div aria-hidden="true" className={cn(edge, 'bottom-0 h-7')} />
    </>
  );
}
