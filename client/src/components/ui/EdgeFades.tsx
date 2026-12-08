import { cn } from '~/utils';

const surfaces = {
  page: { top: 'from-surface-primary-alt', bottom: 'from-surface-primary-alt' },
  sidebar: { top: 'from-surface-sidebar', bottom: 'from-surface-sidebar' },
} as const;

/** The padding a scroller keeps at each end, a little more than the fade there is tall, so at
 *  rest the fades lie over empty space and content only passes beneath them once scrolled. */
export const fadeInset = 'pt-6 pb-8';

/**
 * The fades at the edges of a scroll container: the rows meet the header above and the edge
 * below without a hard line. Both are always drawn and never transition, so nothing pops or
 * pulses while scrolling; the scroller's `fadeInset` keeps them off the content at rest. The
 * parent positions them, so it needs `relative`.
 */
export default function EdgeFades({ surface }: { surface: keyof typeof surfaces }) {
  const fade = 'pointer-events-none absolute inset-x-0 to-transparent';
  return (
    <>
      <div
        aria-hidden="true"
        className={cn(fade, 'top-0 h-5 bg-gradient-to-b', surfaces[surface].top)}
      />
      <div
        aria-hidden="true"
        className={cn(fade, 'bottom-0 h-7 bg-gradient-to-t', surfaces[surface].bottom)}
      />
    </>
  );
}
